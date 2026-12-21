// Custom Pot Alpine VM image config, cache resolution, and manifest helpers (Slice 1c).
// Precedence: GONDOLIN_GUEST_DIR -> POT_VM_IMAGE_DIR -> verified Pot custom image in cache -> stock Gondolin image.
// Both GONDOLIN_GUEST_DIR and POT_VM_IMAGE_DIR point directly at an image directory containing manifest.json
// (required by Gondolin's verifyAssets()).
// Public gondolin APIs verified in:
// - node_modules/@earendil-works/gondolin/dist/src/assets.d.ts:115,124,132,136
// - node_modules/@earendil-works/gondolin/dist/src/build/config.d.ts:155,159
// - node_modules/@earendil-works/gondolin/dist/src/build/index.d.ts:8,10
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	type Architecture,
	type AssetManifest,
	type BuildConfig,
	ensureGuestAssets,
	type GuestAssets,
	getAssetDirectory,
	getDefaultArch,
	getDefaultBuildConfig,
	hasGuestAssets,
	loadGuestAssets,
	verifyAssets,
} from "@earendil-works/gondolin";

/** Logical image name used for Pot's custom Alpine guest image builds. */
export const POT_IMAGE_NAME = "pot-alpine";

/** Extra Alpine 3.23.7 packages baked into `pot-alpine` (benchmarked in a 1 GiB / 2 vCPU krun VM). */
export const POT_IMAGE_EXTRA_PACKAGES: readonly string[] = [
	"ffmpeg",
	"poppler-utils",
	"font-dejavu",
	"git",
	"ripgrep",
	"jq",
	"sqlite",
	"zip",
	"unzip",
	"file",
];

/** Pinned GitHub Release metadata for one prebuilt `pot-alpine` archive. */
export type PotCustomImageRelease = {
	buildId: string;
	url: string;
	sha256: string;
};

/** Release tag hosting the pinned prebuilt `pot-alpine` archives on GitHub Releases. */
export const POT_CUSTOM_IMAGE_RELEASE_TAG = "vm-image-v0.15.0-1";

/** Pinned prebuilt custom VM image releases by architecture (`.github/workflows/vm-image.yml` run `50669250326`). */
export const POT_CUSTOM_IMAGE_RELEASES: Partial<Record<Architecture, PotCustomImageRelease>> = {
	x86_64: {
		buildId: "4f45fd2b-1734-5961-bf9a-e0cf2654d49f",
		url: `https://github.com/heyhuynhgiabuu/pot/releases/download/${POT_CUSTOM_IMAGE_RELEASE_TAG}/pot-alpine-x86_64.tar.gz`,
		sha256: "d1f5cdb976be13fbad3e559cefe4b6b5bf4a6a94cebbbde5b1a99b571da5b7f3",
	},
	aarch64: {
		buildId: "b0ba4d04-d1ac-578d-8a5f-1efb010a9efb",
		url: `https://github.com/heyhuynhgiabuu/pot/releases/download/${POT_CUSTOM_IMAGE_RELEASE_TAG}/pot-alpine-aarch64.tar.gz`,
		sha256: "bb941b3bf7f6451a6dd3cbb777f3ba3680c96f9fac2369902bd31d73955ce33d",
	},
};

const execFileAsync = promisify(execFile);
const MAX_CUSTOM_IMAGE_ARCHIVE_BYTES = 512 * 1024 * 1024;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;
const MAX_TAR_ENTRIES = 32;
const BUILD_ID_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const TAR_FLAT_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Outcome returned by `ensurePinnedPotImage` when a pinned custom image is available locally. */
export type EnsurePinnedPotImageResult = {
	imagePath: string;
	buildId: string;
	downloaded: boolean;
};

/** Injectable dependencies for testing `ensurePinnedPotImage` offline. */
export type EnsurePinnedPotImageDeps = {
	env?: NodeJS.ProcessEnv;
	arch?: Architecture;
	cacheDir?: string;
	releases?: Partial<Record<Architecture, PotCustomImageRelease>>;
	verifyAssets?: (dir: string) => boolean;
	fetch?: typeof fetch;
	timeoutMs?: number;
	maxArchiveBytes?: number;
	onStatus?: (line: string) => void;
};

/** Origin of the resolved guest VM image. */
export type GuestImageSource = "env" | "pot-custom" | "gondolin-stock";

/** Resolved guest VM image directory, assets, and content-derived manifest identity. */
export type ResolvedGuestImage = {
	source: GuestImageSource;
	imagePath: string;
	assets: GuestAssets;
	buildId?: string;
	rootfsSha256?: string;
};

/** Minimal content identity extracted from a Gondolin image `manifest.json`. */
export type ImageManifestIdentity = {
	buildId?: string;
	rootfsSha256?: string;
	arch?: string;
};

/** Injectable dependencies for testing `resolveGuestImage` and `inspectActiveGuestImage` offline. */
export type GuestImageDeps = {
	env?: NodeJS.ProcessEnv;
	arch?: Architecture;
	cacheDir?: string;
	releases?: Partial<Record<Architecture, PotCustomImageRelease>>;
	verifyAssets?: (dir: string) => boolean;
	loadGuestAssets?: (dir: string) => GuestAssets;
	hasGuestAssets?: () => boolean;
	getAssetDirectory?: () => string;
	ensureGuestAssets?: () => Promise<GuestAssets>;
};

/** Build a Gondolin `BuildConfig` for `pot-alpine` extending the default Alpine config for `arch`. */
export function buildPotImageConfig(
	arch: Architecture = getDefaultArch(),
	options: { container?: boolean; runtime?: "docker" | "podman" } = {},
): BuildConfig {
	const base = getDefaultBuildConfig();
	const basePackages = base.alpine?.rootfsPackages ?? [];
	const rootfsPackages = [...new Set([...basePackages, ...POT_IMAGE_EXTRA_PACKAGES])];
	return {
		...base,
		arch,
		alpine: {
			...base.alpine,
			version: base.alpine?.version ?? "3.23.7",
			rootfsPackages,
		},
		...(options.container
			? {
					container: {
						force: true,
						...(options.runtime ? { runtime: options.runtime } : {}),
					},
				}
			: {}),
	};
}

/** Cache directory storing Pot custom VM images (`$XDG_CACHE_HOME/pot/vm-images` or `~/.cache/pot/vm-images`). */
export function getPotImageCacheDir(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CACHE_HOME?.trim();
	const root = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".cache");
	return path.join(root, "pot", "vm-images");
}

/** Direct install target directory for `build-vm-image.ts --install` (`$POT_VM_IMAGE_DIR` or `<cache>/current`). */
export function getPotImageInstallDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.POT_VM_IMAGE_DIR?.trim();
	if (override) return path.resolve(override);
	return path.join(getPotImageCacheDir(env), "current");
}

function parseImageManifest(imageDir: string): ImageManifestIdentity | undefined {
	const manifestPath = path.join(imageDir, "manifest.json");
	if (!existsSync(manifestPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<AssetManifest>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		if (
			!parsed.checksums ||
			typeof parsed.checksums !== "object" ||
			Array.isArray(parsed.checksums)
		) {
			return undefined;
		}
		const buildId =
			typeof parsed.buildId === "string" && parsed.buildId.length > 0 ? parsed.buildId : undefined;
		const rootfsSha256 =
			typeof parsed.checksums?.rootfs === "string" && parsed.checksums.rootfs.length > 0
				? parsed.checksums.rootfs
				: undefined;
		const arch =
			typeof parsed.config?.arch === "string" && parsed.config.arch.length > 0
				? parsed.config.arch
				: undefined;
		return {
			...(buildId ? { buildId } : {}),
			...(rootfsSha256 ? { rootfsSha256 } : {}),
			...(arch ? { arch } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Read `buildId`, `checksums.rootfs`, and `config.arch` from `<imageDir>/manifest.json` when valid. */
export function readImageManifest(imageDir: string): ImageManifestIdentity {
	return parseImageManifest(imageDir) ?? {};
}

function safeVerify(verify: (dir: string) => boolean, dir: string): boolean {
	try {
		return verify(dir);
	} catch {
		return false;
	}
}

function manifestMatchesArch(identity: ImageManifestIdentity, arch: Architecture): boolean {
	return identity.arch === undefined || identity.arch === arch;
}

function toResolvedImage(
	source: GuestImageSource,
	imagePath: string,
	assets: GuestAssets,
	identity: ImageManifestIdentity,
): ResolvedGuestImage {
	return {
		source,
		imagePath,
		assets,
		...(identity.buildId ? { buildId: identity.buildId } : {}),
		...(identity.rootfsSha256 ? { rootfsSha256: identity.rootfsSha256 } : {}),
	};
}

function isSafeBuildId(buildId: string): boolean {
	return buildId !== "." && buildId !== ".." && BUILD_ID_RE.test(buildId);
}

function candidateCustomDirs(
	cacheDir: string,
	arch: Architecture,
	explicitOverride: boolean,
	releases: Partial<Record<Architecture, PotCustomImageRelease>> = POT_CUSTOM_IMAGE_RELEASES,
): string[] {
	if (explicitOverride) return [cacheDir];
	const dirs: string[] = [path.join(cacheDir, "current")];
	const pinned = releases[arch];
	if (pinned && isSafeBuildId(pinned.buildId)) {
		dirs.push(path.join(cacheDir, pinned.buildId));
	}
	return dirs;
}

/**
 * Lightweight synchronous preflight check matching `resolveGuestImage` precedence without SHA-256 hashing.
 * Fails closed (`false`) when an explicit override (`GONDOLIN_GUEST_DIR` or `POT_VM_IMAGE_DIR`) is missing,
 * incomplete, or built for another architecture.
 */
export function hasActiveGuestImageSync(deps: GuestImageDeps = {}): boolean {
	const env = deps.env ?? process.env;
	const arch = deps.arch ?? getDefaultArch();
	const load = deps.loadGuestAssets ?? loadGuestAssets;

	const envDir = env.GONDOLIN_GUEST_DIR?.trim();
	if (envDir) {
		const resolved = path.resolve(envDir);
		const identity = parseImageManifest(resolved);
		if (!identity || !manifestMatchesArch(identity, arch)) return false;
		try {
			const assets = load(resolved);
			return (
				existsSync(assets.kernelPath) &&
				existsSync(assets.initrdPath) &&
				existsSync(assets.rootfsPath)
			);
		} catch {
			return false;
		}
	}

	const overrideDir = env.POT_VM_IMAGE_DIR?.trim();
	const explicitOverride = Boolean(overrideDir);
	const cacheDir = overrideDir
		? path.resolve(overrideDir)
		: (deps.cacheDir ?? getPotImageCacheDir(env));
	for (const candidate of candidateCustomDirs(cacheDir, arch, explicitOverride, deps.releases)) {
		const identity = parseImageManifest(candidate);
		if (!identity) {
			if (explicitOverride) return false;
			continue;
		}
		if (!manifestMatchesArch(identity, arch)) {
			if (explicitOverride) return false;
			continue;
		}
		try {
			const assets = load(candidate);
			if (
				existsSync(assets.kernelPath) &&
				existsSync(assets.initrdPath) &&
				existsSync(assets.rootfsPath)
			) {
				return true;
			}
			if (explicitOverride) return false;
		} catch {
			if (explicitOverride) return false;
		}
	}

	return (deps.hasGuestAssets ?? hasGuestAssets)();
}

/**
 * Inspect the currently installed guest image without downloading anything (used by `pot vm status`).
 * Returns `undefined` when no valid image is installed locally.
 */
export async function inspectActiveGuestImage(
	deps: GuestImageDeps = {},
): Promise<ResolvedGuestImage | undefined> {
	const env = deps.env ?? process.env;
	const arch = deps.arch ?? getDefaultArch();
	const verify = deps.verifyAssets ?? verifyAssets;
	const load = deps.loadGuestAssets ?? loadGuestAssets;

	const envDir = env.GONDOLIN_GUEST_DIR?.trim();
	if (envDir) {
		const resolved = path.resolve(envDir);
		if (!safeVerify(verify, resolved)) return undefined;
		const identity = readImageManifest(resolved);
		if (!manifestMatchesArch(identity, arch)) return undefined;
		return toResolvedImage("env", resolved, load(resolved), identity);
	}

	const overrideDir = env.POT_VM_IMAGE_DIR?.trim();
	const explicitOverride = Boolean(overrideDir);
	const cacheDir = overrideDir
		? path.resolve(overrideDir)
		: (deps.cacheDir ?? getPotImageCacheDir(env));
	for (const candidate of candidateCustomDirs(cacheDir, arch, explicitOverride, deps.releases)) {
		if (!existsSync(path.join(candidate, "manifest.json"))) {
			if (explicitOverride) return undefined;
			continue;
		}
		if (!safeVerify(verify, candidate)) {
			if (explicitOverride) return undefined;
			continue;
		}
		const identity = readImageManifest(candidate);
		if (!manifestMatchesArch(identity, arch)) {
			if (explicitOverride) return undefined;
			continue;
		}
		return toResolvedImage("pot-custom", candidate, load(candidate), identity);
	}

	const hasStock = deps.hasGuestAssets ?? hasGuestAssets;
	if (!hasStock()) return undefined;
	const stockDir = (deps.getAssetDirectory ?? getAssetDirectory)();
	try {
		const assets = (deps.ensureGuestAssets ?? ensureGuestAssets)();
		const loaded = await assets;
		return {
			source: "gondolin-stock",
			imagePath: path.dirname(loaded.rootfsPath) || stockDir,
			assets: loaded,
			...readImageManifest(path.dirname(loaded.rootfsPath)),
		};
	} catch {
		return undefined;
	}
}

/**
 * Resolve the active guest VM image for booting, downloading the stock Gondolin image only when no
 * explicit override (`GONDOLIN_GUEST_DIR`, `POT_VM_IMAGE_DIR`) or verified local custom image applies.
 */
export async function resolveGuestImage(deps: GuestImageDeps = {}): Promise<ResolvedGuestImage> {
	const env = deps.env ?? process.env;
	const arch = deps.arch ?? getDefaultArch();
	const verify = deps.verifyAssets ?? verifyAssets;
	const load = deps.loadGuestAssets ?? loadGuestAssets;

	const envDir = env.GONDOLIN_GUEST_DIR?.trim();
	if (envDir) {
		const resolved = path.resolve(envDir);
		if (!safeVerify(verify, resolved)) {
			throw new Error(`GONDOLIN_GUEST_DIR (${envDir}) does not hold a valid guest image`);
		}
		const identity = readImageManifest(resolved);
		if (!manifestMatchesArch(identity, arch)) {
			throw new Error(
				`GONDOLIN_GUEST_DIR (${envDir}) architecture ${identity.arch} does not match host ${arch}`,
			);
		}
		return toResolvedImage("env", resolved, load(resolved), identity);
	}

	const overrideDir = env.POT_VM_IMAGE_DIR?.trim();
	const explicitOverride = Boolean(overrideDir);
	const cacheDir = overrideDir
		? path.resolve(overrideDir)
		: (deps.cacheDir ?? getPotImageCacheDir(env));
	for (const candidate of candidateCustomDirs(cacheDir, arch, explicitOverride, deps.releases)) {
		if (!existsSync(path.join(candidate, "manifest.json"))) {
			if (explicitOverride) {
				throw new Error(`POT_VM_IMAGE_DIR (${cacheDir}) does not hold a valid guest image`);
			}
			continue;
		}
		if (!safeVerify(verify, candidate)) {
			if (explicitOverride) {
				throw new Error(`POT_VM_IMAGE_DIR (${cacheDir}) failed manifest checksum verification`);
			}
			continue;
		}
		const identity = readImageManifest(candidate);
		if (!manifestMatchesArch(identity, arch)) {
			if (explicitOverride) {
				throw new Error(
					`POT_VM_IMAGE_DIR (${cacheDir}) architecture ${identity.arch} does not match host ${arch}`,
				);
			}
			continue;
		}
		return toResolvedImage("pot-custom", candidate, load(candidate), identity);
	}

	const assets = await (deps.ensureGuestAssets ?? ensureGuestAssets)();
	const imagePath = path.dirname(assets.rootfsPath);
	return {
		source: "gondolin-stock",
		imagePath,
		assets,
		...readImageManifest(imagePath),
	};
}

function isLoopbackHttpUrl(parsed: URL): boolean {
	return (
		parsed.protocol === "http:" &&
		(parsed.hostname === "127.0.0.1" ||
			parsed.hostname === "localhost" ||
			parsed.hostname === "[::1]")
	);
}

async function fetchWithVerifiedRedirects(
	initialUrl: string,
	fetchImpl: typeof fetch,
	signal: AbortSignal,
): Promise<Response> {
	const initial = new URL(initialUrl);
	let allowLoopbackHttp = isLoopbackHttpUrl(initial);
	if (initial.protocol !== "https:" && !allowLoopbackHttp) {
		throw new Error(`Refusing non-HTTPS custom VM image URL: ${initialUrl}`);
	}
	let currentUrl = initial.toString();
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const res = await fetchImpl(currentUrl, { redirect: "manual", signal });
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => undefined);
			if (hop === MAX_REDIRECTS) {
				throw new Error(`Too many redirects while downloading custom VM image`);
			}
			const location = res.headers.get("location");
			if (!location) {
				throw new Error(`Redirect response ${res.status} missing Location header`);
			}
			const next = new URL(location, currentUrl);
			if (next.protocol === "https:") {
				// Never allow HTTPS -> HTTP downgrade on subsequent hops.
				allowLoopbackHttp = false;
			} else if (!(allowLoopbackHttp && isLoopbackHttpUrl(next))) {
				throw new Error(`Refusing redirect to disallowed URL: ${next.toString()}`);
			}
			currentUrl = next.toString();
			continue;
		}
		if (!res.ok) {
			await res.body?.cancel().catch(() => undefined);
			throw new Error(`Download failed with HTTP ${res.status}`);
		}
		return res;
	}
	throw new Error("Too many redirects while downloading custom VM image");
}

async function writeAll(
	handle: Awaited<ReturnType<typeof open>>,
	data: Buffer,
	startOffset: number,
): Promise<number> {
	let offset = 0;
	while (offset < data.length) {
		const { bytesWritten } = await handle.write(
			data,
			offset,
			data.length - offset,
			startOffset + offset,
		);
		if (bytesWritten === 0) throw new Error("short write returned 0 bytes");
		offset += bytesWritten;
	}
	return startOffset + data.length;
}

async function validateCustomImageArchive(archivePath: string): Promise<void> {
	const listOut = await execFileAsync("tar", ["-tzf", archivePath], {
		maxBuffer: 1024 * 1024,
	});
	const verboseOut = await execFileAsync("tar", ["-tvzf", archivePath], {
		maxBuffer: 1024 * 1024,
	});
	const names = listOut.stdout.split("\n").filter((line) => line.length > 0);
	const verbose = verboseOut.stdout.split("\n").filter((line) => line.length > 0);
	if (names.length === 0 || names.length > MAX_TAR_ENTRIES) {
		throw new Error(`Unexpected tar entry count: ${names.length}`);
	}
	if (names.length !== verbose.length) {
		throw new Error("Tar listing mismatch (possible embedded newline in entry name)");
	}
	const seenFiles = new Set<string>();
	for (let i = 0; i < names.length; i++) {
		const raw = names[i] as string;
		const detail = verbose[i] as string;
		const typeChar = detail[0];
		if (typeChar !== "-" && typeChar !== "d") {
			throw new Error(`Disallowed tar entry type '${typeChar ?? ""}' for ${raw}`);
		}
		if (detail.includes(" -> ") || detail.includes(" link to ")) {
			throw new Error(`Disallowed link entry in tar archive: ${raw}`);
		}
		if (raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) {
			throw new Error(`Disallowed tar entry path: ${raw}`);
		}
		const stripped = raw.startsWith("./") ? raw.slice(2) : raw;
		if (stripped === "" || stripped === ".") {
			if (typeChar !== "d") {
				throw new Error(`Expected directory for root tar entry: ${raw}`);
			}
			continue;
		}
		if (typeChar !== "-") {
			throw new Error(`Disallowed subdirectory entry in tar archive: ${raw}`);
		}
		if (!TAR_FLAT_FILE_RE.test(stripped)) {
			throw new Error(`Disallowed tar entry name: ${raw}`);
		}
		if (seenFiles.has(stripped)) {
			throw new Error(`Duplicate tar entry: ${stripped}`);
		}
		seenFiles.add(stripped);
	}
	if (!seenFiles.has("manifest.json")) {
		throw new Error("Custom VM image archive is missing manifest.json");
	}
}

function hasVerifiedPinnedImage(
	dir: string,
	buildId: string,
	arch: Architecture,
	verify: (dir: string) => boolean,
): boolean {
	if (!existsSync(path.join(dir, "manifest.json")) || !safeVerify(verify, dir)) return false;
	const identity = parseImageManifest(dir);
	return identity?.buildId === buildId && identity.arch === arch;
}

/**
 * Download, SHA-256 verify, inspect, safely extract, and atomically install the pinned `pot-alpine` VM image
 * release into `<cacheDir>/<buildId>`. Intended strictly for install/update (`ensure-guest-assets.ts`), never
 * inside `resolveGuestImage()` on the VM boot path. Returns `undefined` when no release is pinned for `arch`.
 */
export async function ensurePinnedPotImage(
	deps: EnsurePinnedPotImageDeps = {},
): Promise<EnsurePinnedPotImageResult | undefined> {
	const env = deps.env ?? process.env;
	const arch = deps.arch ?? getDefaultArch();
	const releases = deps.releases ?? POT_CUSTOM_IMAGE_RELEASES;
	const release = releases[arch];
	if (!release) return undefined;
	if (!isSafeBuildId(release.buildId)) {
		throw new Error(`Invalid pinned VM image buildId: ${release.buildId}`);
	}
	if (!SHA256_HEX_RE.test(release.sha256)) {
		throw new Error(`Invalid pinned VM image sha256 for ${release.buildId}`);
	}

	const cacheDir = deps.cacheDir ?? getPotImageCacheDir(env);
	const target = path.join(cacheDir, release.buildId);
	const verify = deps.verifyAssets ?? verifyAssets;
	const fetchImpl = deps.fetch ?? fetch;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
	const maxArchiveBytes = deps.maxArchiveBytes ?? MAX_CUSTOM_IMAGE_ARCHIVE_BYTES;

	if (hasVerifiedPinnedImage(target, release.buildId, arch, verify)) {
		return { imagePath: target, buildId: release.buildId, downloaded: false };
	}

	mkdirSync(cacheDir, { recursive: true });
	const nonce = `${process.pid}-${randomBytes(4).toString("hex")}`;
	const archivePath = path.join(
		cacheDir,
		`.${POT_IMAGE_NAME}-${release.buildId}.tar.gz.tmp-${nonce}`,
	);
	const stagingDir = path.join(cacheDir, `.${release.buildId}.tmp-${nonce}`);
	const previousDir = path.join(cacheDir, `.${release.buildId}.prev-${nonce}`);

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref();
	try {
		deps.onStatus?.(`Downloading Pot custom VM image (${arch}, ${release.buildId})...`);
		const res = await fetchWithVerifiedRedirects(release.url, fetchImpl, controller.signal);
		const declaredRaw = res.headers.get("content-length");
		if (declaredRaw !== null) {
			const trimmed = declaredRaw.trim();
			if (/^\d+$/.test(trimmed)) {
				const declared = Number(trimmed);
				if (Number.isSafeInteger(declared) && declared > maxArchiveBytes) {
					await res.body?.cancel().catch(() => undefined);
					throw new Error(
						`Custom VM image archive exceeds ${maxArchiveBytes} bytes (declared ${declared})`,
					);
				}
			}
		}
		if (!res.body) {
			throw new Error("Download response did not include a body stream");
		}
		const hash = createHash("sha256");
		let handle: Awaited<ReturnType<typeof open>>;
		let reader: ReadableStreamDefaultReader<Uint8Array>;
		try {
			handle = await open(
				archivePath,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
				0o600,
			);
			reader = res.body.getReader();
		} catch (error) {
			await res.body.cancel().catch(() => undefined);
			throw error;
		}
		let totalBytes = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value.byteLength === 0) continue;
				if (totalBytes + value.byteLength > maxArchiveBytes) {
					throw new Error(`Custom VM image archive exceeds ${maxArchiveBytes} bytes`);
				}
				const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
				hash.update(buf);
				totalBytes = await writeAll(handle, buf, totalBytes);
			}
		} catch (error) {
			await reader.cancel().catch(() => undefined);
			throw error;
		} finally {
			await handle.close().catch(() => undefined);
		}
		const actualSha = hash.digest("hex");
		const expectedSha = release.sha256.toLowerCase();
		if (actualSha !== expectedSha) {
			throw new Error(`SHA-256 mismatch (expected ${expectedSha}, got ${actualSha})`);
		}

		await validateCustomImageArchive(archivePath);
		mkdirSync(stagingDir, { mode: 0o755 });
		await execFileAsync("tar", [
			"--no-same-owner",
			"--no-same-permissions",
			"-xzf",
			archivePath,
			"-C",
			stagingDir,
		]);
		for (const entry of readdirSync(stagingDir)) {
			const stat = lstatSync(path.join(stagingDir, entry));
			if (!stat.isFile() || stat.isSymbolicLink()) {
				throw new Error(`Extracted archive entry is not a regular file: ${entry}`);
			}
		}
		if (!safeVerify(verify, stagingDir)) {
			throw new Error("Extracted custom VM image failed manifest checksum verification");
		}
		const identity = parseImageManifest(stagingDir);
		if (!identity || identity.buildId !== release.buildId || identity.arch !== arch) {
			throw new Error(
				`Extracted custom VM image manifest mismatch (buildId=${identity?.buildId ?? "missing"}, arch=${identity?.arch ?? "missing"})`,
			);
		}

		if (hasVerifiedPinnedImage(target, release.buildId, arch, verify)) {
			return { imagePath: target, buildId: release.buildId, downloaded: false };
		}
		let movedPrevious = false;
		if (existsSync(target)) {
			try {
				renameSync(target, previousDir);
				movedPrevious = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		try {
			renameSync(stagingDir, target);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (movedPrevious && existsSync(previousDir) && !existsSync(target)) {
				renameSync(previousDir, target);
			}
			if (
				(code === "EEXIST" || code === "ENOTEMPTY") &&
				hasVerifiedPinnedImage(target, release.buildId, arch, verify)
			) {
				return { imagePath: target, buildId: release.buildId, downloaded: false };
			}
			throw error;
		}
		return { imagePath: target, buildId: release.buildId, downloaded: true };
	} finally {
		controller.abort();
		clearTimeout(timer);
		rmSync(archivePath, { force: true });
		rmSync(stagingDir, { recursive: true, force: true });
		rmSync(previousDir, { recursive: true, force: true });
	}
}
