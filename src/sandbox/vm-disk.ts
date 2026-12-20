// Bot VM disk base-image version stamping, staleness detection, and fail-closed reset (`pot vm status`, `pot vm reset`).
// Implements PLAN.md security note ("A bot's VM disk has no base-image version check and no reset command yet").
// Public gondolin APIs used: `getAssetVersion`, `GuestAssets`
// (node_modules/@earendil-works/gondolin/dist/src/assets.d.ts:92-141).
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { type GuestAssets, getAssetVersion } from "@earendil-works/gondolin";
import { acquireDiskLock, diskLockHeld } from "./lib.ts";
import {
	type GuestImageSource,
	type ImageManifestIdentity,
	inspectActiveGuestImage,
} from "./pot-image.ts";

/** Sidecar metadata suffix stored beside `<slug>.raw` at mode `0600`. */
export const VM_META_SUFFIX = ".meta.json";

const SAFE_SLUG = /^[a-zA-Z0-9._-]+$/;

/** Fingerprint of the base Gondolin guest image used to create a bot's raw disk. */
export type BaseImageStamp = {
	assetVersion: string;
	rootfsSize: number;
	rootfsMtimeMs: number;
	buildId?: string;
	rootfsSha256?: string;
	imageSource?: GuestImageSource;
};

/** Persisted metadata written to `<slug>.raw.meta.json` when a bot VM disk is created. */
export type VmDiskMeta = {
	version: 1;
	assetVersion: string;
	rootfsSize: number;
	rootfsMtimeMs: number;
	createdAt: string;
	buildId?: string;
	rootfsSha256?: string;
	imageSource?: GuestImageSource;
};

/** Status of one bot VM disk relative to the currently installed base guest image. */
export type VmDiskStatus =
	| { status: "missing" }
	| { status: "current"; meta: VmDiskMeta; running: boolean }
	| { status: "untracked"; running: boolean }
	| {
			status: "stale";
			meta: VmDiskMeta;
			current: BaseImageStamp;
			reason: string;
			running: boolean;
	  };

/** One discovered VM disk under `<dataDir>/state/vm/`. */
export type VmDiskEntry = {
	slug: string;
	diskPath: string;
	sizeBytes: number;
	state: VmDiskStatus;
};

/** Result of resetting a single bot's VM disk. */
export type ResetVmDiskResult = {
	slug: string;
	diskPath: string;
	removed: boolean;
};

/** Path to the sidecar metadata file for a VM disk (`<disk>.meta.json`). */
export function vmDiskMetaPath(disk: string): string {
	return `${disk}${VM_META_SUFFIX}`;
}

/** Build a base-image stamp from resolved Gondolin `GuestAssets` (O(1) stat + optional manifest identity). */
export function stampFromAssets(
	assets: Pick<GuestAssets, "rootfsPath">,
	assetVersion: string = getAssetVersion(),
	extra?: ImageManifestIdentity & { source?: GuestImageSource },
): BaseImageStamp {
	const stat = statSync(assets.rootfsPath);
	return {
		assetVersion,
		rootfsSize: stat.size,
		rootfsMtimeMs: Math.trunc(stat.mtimeMs),
		...(extra?.buildId ? { buildId: extra.buildId } : {}),
		...(extra?.rootfsSha256 ? { rootfsSha256: extra.rootfsSha256 } : {}),
		...(extra?.source ? { imageSource: extra.source } : {}),
	};
}

/** Resolve the currently installed base-image stamp without triggering any network download. */
export async function currentBaseImageStamp(): Promise<BaseImageStamp | undefined> {
	const resolved = await inspectActiveGuestImage();
	if (!resolved) return undefined;
	try {
		return stampFromAssets(resolved.assets, getAssetVersion(), resolved);
	} catch {
		return undefined;
	}
}

/** Atomically write `<disk>.meta.json` (mode `0600`) recording the base image used to create `disk`. */
export function writeVmDiskMeta(
	disk: string,
	stamp: BaseImageStamp,
	now: () => number = Date.now,
): void {
	const metaPath = vmDiskMetaPath(disk);
	const dir = path.dirname(metaPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const meta: VmDiskMeta = {
		version: 1,
		assetVersion: stamp.assetVersion,
		rootfsSize: stamp.rootfsSize,
		rootfsMtimeMs: stamp.rootfsMtimeMs,
		createdAt: new Date(now()).toISOString(),
		...(stamp.buildId ? { buildId: stamp.buildId } : {}),
		...(stamp.rootfsSha256 ? { rootfsSha256: stamp.rootfsSha256 } : {}),
		...(stamp.imageSource ? { imageSource: stamp.imageSource } : {}),
	};
	const tmp = `${metaPath}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, metaPath);
}

/** Read and validate `<disk>.meta.json`; returns `undefined` for missing or malformed files. */
export function readVmDiskMeta(disk: string): VmDiskMeta | undefined {
	const metaPath = vmDiskMetaPath(disk);
	if (!existsSync(metaPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
		if (
			parsed?.version !== 1 ||
			typeof parsed.assetVersion !== "string" ||
			parsed.assetVersion === "" ||
			typeof parsed.rootfsSize !== "number" ||
			!Number.isFinite(parsed.rootfsSize) ||
			typeof parsed.rootfsMtimeMs !== "number" ||
			!Number.isFinite(parsed.rootfsMtimeMs) ||
			typeof parsed.createdAt !== "string"
		) {
			return undefined;
		}
		const buildId =
			typeof parsed.buildId === "string" && parsed.buildId.length > 0 ? parsed.buildId : undefined;
		const rootfsSha256 =
			typeof parsed.rootfsSha256 === "string" && parsed.rootfsSha256.length > 0
				? parsed.rootfsSha256
				: undefined;
		const imageSource =
			parsed.imageSource === "env" ||
			parsed.imageSource === "pot-custom" ||
			parsed.imageSource === "gondolin-stock"
				? parsed.imageSource
				: undefined;
		return {
			version: 1,
			assetVersion: parsed.assetVersion,
			rootfsSize: parsed.rootfsSize,
			rootfsMtimeMs: parsed.rootfsMtimeMs,
			createdAt: parsed.createdAt,
			...(buildId ? { buildId } : {}),
			...(rootfsSha256 ? { rootfsSha256 } : {}),
			...(imageSource ? { imageSource } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Inspect a bot's VM disk status against the currently installed base image stamp. */
export function inspectVmDisk(disk: string, current?: BaseImageStamp): VmDiskStatus {
	if (!existsSync(disk)) return { status: "missing" };
	const running = diskLockHeld(disk);
	const meta = readVmDiskMeta(disk);
	if (!meta) return { status: "untracked", running };
	if (!current) return { status: "current", meta, running };
	if (meta.buildId && current.buildId && meta.buildId !== current.buildId) {
		return {
			status: "stale",
			meta,
			current,
			reason: `base image build changed (${meta.buildId} -> ${current.buildId})`,
			running,
		};
	}
	if (meta.rootfsSha256 && current.rootfsSha256 && meta.rootfsSha256 !== current.rootfsSha256) {
		return {
			status: "stale",
			meta,
			current,
			reason: "base rootfs checksum changed",
			running,
		};
	}
	if (meta.assetVersion !== current.assetVersion) {
		return {
			status: "stale",
			meta,
			current,
			reason: `base image version changed (${meta.assetVersion} -> ${current.assetVersion})`,
			running,
		};
	}
	if (meta.rootfsSize !== current.rootfsSize || meta.rootfsMtimeMs !== current.rootfsMtimeMs) {
		return {
			status: "stale",
			meta,
			current,
			reason: "base rootfs image updated on disk",
			running,
		};
	}
	return { status: "current", meta, running };
}

/** List all bot VM disks (`*.raw`) under `<dataDir>/state/vm/` sorted by slug. */
export function listVmDisks(dataDir: string, current?: BaseImageStamp): VmDiskEntry[] {
	const vmDir = path.join(path.resolve(dataDir), "state", "vm");
	if (!existsSync(vmDir)) return [];
	const entries: VmDiskEntry[] = [];
	for (const entry of readdirSync(vmDir, { withFileTypes: true })) {
		if (!entry.name.endsWith(".raw")) continue;
		const diskPath = path.join(vmDir, entry.name);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(diskPath);
		} catch {
			continue;
		}
		if (!stat.isFile() || stat.isSymbolicLink()) continue;
		const slug = entry.name.slice(0, -".raw".length);
		entries.push({
			slug,
			diskPath,
			sizeBytes: stat.size,
			state: inspectVmDisk(diskPath, current),
		});
	}
	entries.sort((a, b) => a.slug.localeCompare(b.slug));
	return entries;
}

/**
 * Reset one bot's VM rootfs disk (`<slug>.raw` and `<slug>.raw.meta.json`), failing closed if the VM is running.
 * Preserves `<slug>.raw.runs/` (job/routine outputs), `workspace/<slug>`, chat history, and memory.
 */
export async function resetVmDisk(dataDir: string, slug: string): Promise<ResetVmDiskResult> {
	assertSafeVmSlug(slug);
	const vmDir = path.join(path.resolve(dataDir), "state", "vm");
	const diskPath = path.join(vmDir, `${slug}.raw`);
	const metaPath = vmDiskMetaPath(diskPath);
	const lockPath = `${diskPath}.lock`;

	if (!existsSync(diskPath) && !existsSync(metaPath) && !existsSync(lockPath)) {
		return { slug, diskPath, removed: false };
	}

	const release = await lockVmForReset(diskPath, slug);
	try {
		const removed = removeDiskArtifacts(vmDir, slug, diskPath, metaPath);
		return { slug, diskPath, removed };
	} finally {
		release();
	}
}

/**
 * Reset every bot VM disk under `<dataDir>/state/vm/`, acquiring all locks up front so a running VM aborts
 * cleanly without partially deleting other bots' disks.
 */
export async function resetAllVmDisks(dataDir: string): Promise<ResetVmDiskResult[]> {
	const vmDir = path.join(path.resolve(dataDir), "state", "vm");
	if (!existsSync(vmDir)) return [];
	const disks = listVmDisks(dataDir);
	if (disks.length === 0) return [];

	const releases: Array<() => void> = [];
	const releaseAll = (): void => {
		while (releases.length > 0) {
			try {
				releases.pop()?.();
			} catch {
				// Best-effort unlock cleanup.
			}
		}
	};

	try {
		for (const entry of disks) {
			releases.push(await lockVmForReset(entry.diskPath, entry.slug));
		}
		return disks.map((entry) => ({
			slug: entry.slug,
			diskPath: entry.diskPath,
			removed: removeDiskArtifacts(
				vmDir,
				entry.slug,
				entry.diskPath,
				vmDiskMetaPath(entry.diskPath),
			),
		}));
	} finally {
		releaseAll();
	}
}

function assertSafeVmSlug(slug: string): void {
	if (!slug || slug === "." || slug === ".." || !SAFE_SLUG.test(slug)) {
		throw new Error(`Invalid bot slug: "${slug}"`);
	}
}

async function lockVmForReset(diskPath: string, slug: string): Promise<() => void> {
	try {
		return await acquireDiskLock(diskPath, { waitMs: 0 });
	} catch {
		throw new Error(
			`Bot "${slug}" VM is currently running. Stop Pot before resetting its VM disk.`,
		);
	}
}

function removeDiskArtifacts(
	vmDir: string,
	slug: string,
	diskPath: string,
	metaPath: string,
): boolean {
	let removed = false;
	if (existsSync(diskPath)) {
		rmSync(diskPath, { force: true });
		removed = true;
	}
	if (existsSync(metaPath)) {
		rmSync(metaPath, { force: true });
		removed = true;
	}
	const tmpPrefix = `${slug}.raw.tmp-`;
	const metaTmpPrefix = `${slug}.raw${VM_META_SUFFIX}.tmp-`;
	if (existsSync(vmDir)) {
		for (const entry of readdirSync(vmDir)) {
			if (entry.startsWith(tmpPrefix) || entry.startsWith(metaTmpPrefix)) {
				rmSync(path.join(vmDir, entry), { force: true });
			}
		}
	}
	return removed;
}
