// Custom Pot Alpine VM image config, cache resolution, and manifest helpers (Slice 1c).
// Precedence: GONDOLIN_GUEST_DIR -> POT_VM_IMAGE_DIR -> verified Pot custom image in cache -> stock Gondolin image.
// Both GONDOLIN_GUEST_DIR and POT_VM_IMAGE_DIR point directly at an image directory containing manifest.json
// (required by Gondolin's verifyAssets()).
// Public gondolin APIs verified in:
// - node_modules/@earendil-works/gondolin/dist/src/assets.d.ts:115,124,132,136
// - node_modules/@earendil-works/gondolin/dist/src/build/config.d.ts:155,159
// - node_modules/@earendil-works/gondolin/dist/src/build/index.d.ts:8,10
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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

/**
 * Pinned prebuilt custom VM image releases by architecture.
 * Empty until the first `.github/workflows/vm-image.yml` release is published; Pot falls back cleanly to stock
 * Gondolin `alpine-base` when no release is pinned and no local custom image is installed.
 */
export const POT_CUSTOM_IMAGE_RELEASES: Partial<Record<Architecture, PotCustomImageRelease>> = {};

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

function candidateCustomDirs(
	cacheDir: string,
	arch: Architecture,
	explicitOverride: boolean,
): string[] {
	if (explicitOverride) return [cacheDir];
	const dirs: string[] = [];
	const pinned = POT_CUSTOM_IMAGE_RELEASES[arch];
	if (pinned) dirs.push(path.join(cacheDir, pinned.buildId));
	dirs.push(path.join(cacheDir, "current"));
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
	for (const candidate of candidateCustomDirs(cacheDir, arch, explicitOverride)) {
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
		if (!verify(resolved)) return undefined;
		const identity = readImageManifest(resolved);
		if (!manifestMatchesArch(identity, arch)) return undefined;
		return toResolvedImage("env", resolved, load(resolved), identity);
	}

	const overrideDir = env.POT_VM_IMAGE_DIR?.trim();
	const explicitOverride = Boolean(overrideDir);
	const cacheDir = overrideDir
		? path.resolve(overrideDir)
		: (deps.cacheDir ?? getPotImageCacheDir(env));
	for (const candidate of candidateCustomDirs(cacheDir, arch, explicitOverride)) {
		if (!existsSync(path.join(candidate, "manifest.json"))) {
			if (explicitOverride) return undefined;
			continue;
		}
		if (!verify(candidate)) {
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
		if (!verify(resolved)) {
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
	for (const candidate of candidateCustomDirs(cacheDir, arch, explicitOverride)) {
		if (!existsSync(path.join(candidate, "manifest.json"))) {
			if (explicitOverride) {
				throw new Error(`POT_VM_IMAGE_DIR (${cacheDir}) does not hold a valid guest image`);
			}
			continue;
		}
		if (!verify(candidate)) {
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
