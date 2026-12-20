// Custom Pot VM image config, precedence resolution, buildId/checksum staleness, and cloneOrCopyFile tests (Slice 1c).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { GuestAssets } from "@earendil-works/gondolin";
import { installGuestImage } from "../../scripts/build-vm-image.ts";
import { cloneOrCopyFile } from "../../src/sandbox/lib.ts";
import {
	buildPotImageConfig,
	getPotImageInstallDir,
	hasActiveGuestImageSync,
	inspectActiveGuestImage,
	POT_IMAGE_EXTRA_PACKAGES,
	readImageManifest,
	resolveGuestImage,
} from "../../src/sandbox/pot-image.ts";
import { inspectVmDisk, readVmDiskMeta, writeVmDiskMeta } from "../../src/sandbox/vm-disk.ts";

function fakeAssets(dir: string): GuestAssets {
	return {
		kernelPath: path.join(dir, "vmlinuz-virt"),
		initrdPath: path.join(dir, "initramfs.cpio.lz4"),
		rootfsPath: path.join(dir, "rootfs.ext4"),
	};
}

function writeManifest(dir: string, buildId: string, rootfsSha256: string, arch?: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		path.join(dir, "manifest.json"),
		JSON.stringify({
			version: 1,
			buildId,
			...(arch ? { config: { arch } } : {}),
			checksums: { rootfs: rootfsSha256 },
		}),
	);
	writeFileSync(path.join(dir, "rootfs.ext4"), "fake-rootfs");
}

test("buildPotImageConfig includes all benchmarked extra packages and optional container mode", () => {
	const cfg = buildPotImageConfig("aarch64", { container: true, runtime: "docker" });
	assert.equal(cfg.arch, "aarch64");
	assert.equal(cfg.container?.force, true);
	assert.equal(cfg.container?.runtime, "docker");
	const pkgs = new Set(cfg.alpine?.rootfsPackages ?? []);
	for (const extra of POT_IMAGE_EXTRA_PACKAGES) {
		assert.ok(pkgs.has(extra), `missing package ${extra}`);
	}
	assert.equal(pkgs.size, (cfg.alpine?.rootfsPackages ?? []).length, "no duplicate packages");
});

test("resolveGuestImage honors GONDOLIN_GUEST_DIR > verified pot-custom > stock fallback and fails closed on bad overrides", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-img-test-"));
	try {
		const envDir = path.join(root, "env-img");
		const cacheDir = path.join(root, "cache");
		const currentDir = path.join(cacheDir, "current");
		const stockDir = path.join(root, "stock");
		writeManifest(envDir, "env-build-1", "aaa111");
		writeManifest(currentDir, "custom-build-1", "bbb222");
		writeManifest(stockDir, "stock-build-1", "ccc333");

		const baseDeps = {
			arch: "aarch64" as const,
			cacheDir,
			verifyAssets: () => true,
			loadGuestAssets: (dir: string) => fakeAssets(dir),
			hasGuestAssets: () => true,
			getAssetDirectory: () => stockDir,
			ensureGuestAssets: async () => fakeAssets(stockDir),
		};

		// 1. GONDOLIN_GUEST_DIR wins over custom and stock.
		const fromEnv = await resolveGuestImage({
			...baseDeps,
			env: { GONDOLIN_GUEST_DIR: envDir },
		});
		assert.equal(fromEnv.source, "env");
		assert.equal(fromEnv.buildId, "env-build-1");
		assert.equal(fromEnv.rootfsSha256, "aaa111");

		// 2. Invalid GONDOLIN_GUEST_DIR fails closed.
		await assert.rejects(
			() =>
				resolveGuestImage({
					...baseDeps,
					env: { GONDOLIN_GUEST_DIR: envDir },
					verifyAssets: () => false,
				}),
			/GONDOLIN_GUEST_DIR/,
		);

		// 3. Verified pot-custom image in cache/current beats stock.
		const fromCustom = await resolveGuestImage({
			...baseDeps,
			env: {},
		});
		assert.equal(fromCustom.source, "pot-custom");
		assert.equal(fromCustom.imagePath, currentDir);
		assert.equal(fromCustom.buildId, "custom-build-1");

		// 4. Corrupt pot-custom image in cache falls back to stock Gondolin.
		const fallbackStock = await resolveGuestImage({
			...baseDeps,
			env: {},
			verifyAssets: (dir) => dir !== currentDir,
		});
		assert.equal(fallbackStock.source, "gondolin-stock");
		assert.equal(fallbackStock.buildId, "stock-build-1");

		// 5. Explicit invalid POT_VM_IMAGE_DIR fails closed.
		await assert.rejects(
			() =>
				resolveGuestImage({
					arch: "aarch64",
					env: { POT_VM_IMAGE_DIR: path.join(root, "missing") },
					verifyAssets: () => false,
					loadGuestAssets: (dir) => fakeAssets(dir),
				}),
			/POT_VM_IMAGE_DIR/,
		);

		// 6. inspectActiveGuestImage returns undefined instead of downloading when stock is absent.
		let downloaded = false;
		const none = await inspectActiveGuestImage({
			arch: "aarch64",
			env: {},
			cacheDir: path.join(root, "empty-cache"),
			hasGuestAssets: () => false,
			ensureGuestAssets: async () => {
				downloaded = true;
				return fakeAssets(stockDir);
			},
		});
		assert.equal(none, undefined);
		assert.equal(downloaded, false);
		const missingOverride = await inspectActiveGuestImage({
			arch: "aarch64",
			env: { POT_VM_IMAGE_DIR: path.join(root, "missing") },
			hasGuestAssets: () => true,
			ensureGuestAssets: async () => fakeAssets(stockDir),
		});
		assert.equal(missingOverride, undefined);
		assert.deepEqual(readImageManifest(path.join(root, "nope")), {});

		// 7. Round-trip installGuestImage -> getPotImageInstallDir -> resolveGuestImage with POT_VM_IMAGE_DIR
		// (even when deps.cacheDir is also set: env.POT_VM_IMAGE_DIR takes precedence).
		const builtDir = path.join(root, "built");
		const overrideTarget = path.join(root, "custom-override");
		writeManifest(builtDir, "installed-build-1", "ddd444", "aarch64");
		writeFileSync(path.join(builtDir, "vmlinuz-virt"), "k");
		writeFileSync(path.join(builtDir, "initramfs.cpio.lz4"), "i");
		assert.equal(getPotImageInstallDir({ POT_VM_IMAGE_DIR: overrideTarget }), overrideTarget);
		installGuestImage(builtDir, overrideTarget, () => true);
		const fromInstalled = await resolveGuestImage({
			...baseDeps,
			env: { POT_VM_IMAGE_DIR: overrideTarget },
		});
		assert.equal(fromInstalled.source, "pot-custom");
		assert.equal(fromInstalled.imagePath, overrideTarget);
		assert.equal(fromInstalled.buildId, "installed-build-1");

		// 7b. hasActiveGuestImageSync accepts valid custom image without stock, and fails closed on bad/wrong-arch override.
		assert.equal(
			hasActiveGuestImageSync({
				arch: "aarch64",
				env: { POT_VM_IMAGE_DIR: overrideTarget },
				loadGuestAssets: (dir) => fakeAssets(dir),
				hasGuestAssets: () => false,
			}),
			true,
		);
		assert.equal(
			hasActiveGuestImageSync({
				arch: "aarch64",
				env: { POT_VM_IMAGE_DIR: path.join(root, "missing") },
				loadGuestAssets: (dir) => fakeAssets(dir),
				hasGuestAssets: () => true,
			}),
			false,
		);
		assert.equal(
			hasActiveGuestImageSync({
				arch: "aarch64",
				env: { POT_VM_IMAGE_DIR: path.join(root, "wrong-arch") },
				loadGuestAssets: (dir) => fakeAssets(dir),
				hasGuestAssets: () => true,
			}),
			false,
		);

		// 8. Staging directory is cleaned up when install verification fails.
		assert.throws(
			() => installGuestImage(builtDir, path.join(root, "failed-target"), () => false),
			/failed verification/,
		);
		const leftover = path.join(root, `.failed-target.tmp-${process.pid}`);
		assert.equal(existsSync(leftover), false);

		// 8b. Corrupt manifest.json fails closed in hasActiveGuestImageSync even if asset files exist.
		const corruptDir = path.join(root, "corrupt-manifest");
		mkdirSync(corruptDir, { recursive: true });
		writeFileSync(path.join(corruptDir, "manifest.json"), "{not-json");
		writeFileSync(path.join(corruptDir, "vmlinuz-virt"), "k");
		writeFileSync(path.join(corruptDir, "initramfs.cpio.lz4"), "i");
		writeFileSync(path.join(corruptDir, "rootfs.ext4"), "r");
		assert.equal(
			hasActiveGuestImageSync({
				arch: "aarch64",
				env: { POT_VM_IMAGE_DIR: corruptDir },
				loadGuestAssets: (dir) => fakeAssets(dir),
				hasGuestAssets: () => true,
			}),
			false,
		);

		// 9. Wrong-architecture manifest is rejected on explicit override and skipped in cache.
		const wrongArchDir = path.join(root, "wrong-arch");
		writeManifest(wrongArchDir, "x86-build", "eee555", "x86_64");
		assert.equal(
			hasActiveGuestImageSync({
				arch: "aarch64",
				env: { POT_VM_IMAGE_DIR: wrongArchDir },
				loadGuestAssets: (dir) => fakeAssets(dir),
				hasGuestAssets: () => true,
			}),
			false,
		);
		assert.equal(
			await inspectActiveGuestImage({
				...baseDeps,
				env: { POT_VM_IMAGE_DIR: wrongArchDir },
			}),
			undefined,
		);
		await assert.rejects(
			() =>
				resolveGuestImage({
					...baseDeps,
					env: { POT_VM_IMAGE_DIR: wrongArchDir },
				}),
			/architecture x86_64 does not match host aarch64/,
		);
		await assert.rejects(
			() =>
				resolveGuestImage({
					...baseDeps,
					env: { GONDOLIN_GUEST_DIR: wrongArchDir },
				}),
			/architecture x86_64 does not match host aarch64/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("vm-disk detects buildId and rootfsSha256 staleness while keeping legacy v1 meta compatible", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-vmdisk-buildid-"));
	try {
		const disk = path.join(root, "pi.raw");
		writeFileSync(disk, "disk");

		writeVmDiskMeta(disk, {
			assetVersion: "v0.15.0",
			rootfsSize: 100,
			rootfsMtimeMs: 1000,
			buildId: "build-a",
			rootfsSha256: "sha-a",
			imageSource: "pot-custom",
		});
		const meta = readVmDiskMeta(disk);
		assert.equal(meta?.buildId, "build-a");
		assert.equal(meta?.rootfsSha256, "sha-a");
		assert.equal(meta?.imageSource, "pot-custom");

		const staleBuild = inspectVmDisk(disk, {
			assetVersion: "v0.15.0",
			rootfsSize: 100,
			rootfsMtimeMs: 1000,
			buildId: "build-b",
			rootfsSha256: "sha-a",
		});
		assert.equal(staleBuild.status, "stale");
		if (staleBuild.status === "stale") {
			assert.match(staleBuild.reason, /build changed/);
		}

		const staleSha = inspectVmDisk(disk, {
			assetVersion: "v0.15.0",
			rootfsSize: 100,
			rootfsMtimeMs: 1000,
			buildId: "build-a",
			rootfsSha256: "sha-b",
		});
		assert.equal(staleSha.status, "stale");
		if (staleSha.status === "stale") {
			assert.match(staleSha.reason, /checksum changed/);
		}

		// Legacy meta without buildId/rootfsSha256 stays current when assetVersion/size/mtime match.
		writeFileSync(
			`${disk}.meta.json`,
			JSON.stringify({
				version: 1,
				assetVersion: "v0.15.0",
				rootfsSize: 100,
				rootfsMtimeMs: 1000,
				createdAt: "2026-12-20T00:00:00.000Z",
			}),
		);
		const legacy = inspectVmDisk(disk, {
			assetVersion: "v0.15.0",
			rootfsSize: 100,
			rootfsMtimeMs: 1000,
			buildId: "build-a",
			rootfsSha256: "sha-a",
		});
		assert.equal(legacy.status, "current");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cloneOrCopyFile copies file contents accurately via reflink or fallback", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-clone-"));
	try {
		const src = path.join(root, "src.bin");
		const dst = path.join(root, "dst.bin");
		const payload = Buffer.from("pot-rootfs-bytes-0123456789");
		writeFileSync(src, payload);
		cloneOrCopyFile(src, dst);
		assert.deepEqual(readFileSync(dst), payload);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
