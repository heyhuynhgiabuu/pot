// Custom Pot VM image config, precedence resolution, buildId/checksum staleness, and cloneOrCopyFile tests (Slice 1c).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { GuestAssets } from "@earendil-works/gondolin";
import { installGuestImage } from "../../scripts/build-vm-image.ts";
import { cloneOrCopyFile } from "../../src/sandbox/lib.ts";
import {
	buildPotImageConfig,
	ensurePinnedPotImage,
	getPotImageInstallDir,
	hasActiveGuestImageSync,
	inspectActiveGuestImage,
	POT_CUSTOM_IMAGE_RELEASE_TAG,
	POT_CUSTOM_IMAGE_RELEASES,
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

type UstarEntry = {
	name: string;
	type: "0" | "1" | "2" | "5" | "6";
	data?: Buffer;
	linkname?: string;
};

function buildUstarTarGz(entries: readonly UstarEntry[]): Buffer {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const data = entry.type === "0" ? (entry.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
		const header = Buffer.alloc(512);
		header.write(entry.name, 0, 100, "utf8");
		header.write(entry.type === "5" ? "0000755\0" : "0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header.write(entry.type, 156, 1, "ascii");
		if (entry.linkname) header.write(entry.linkname, 157, 100, "utf8");
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += header[i] as number;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		chunks.push(header);
		if (data.length > 0) {
			chunks.push(data);
			const rem = data.length % 512;
			if (rem !== 0) chunks.push(Buffer.alloc(512 - rem));
		}
	}
	chunks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(chunks));
}

function sha256Hex(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function makeFakeImageTarGz(buildId: string, arch: string): Buffer {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-fake-tar-"));
	try {
		const src = path.join(root, "src");
		const archive = path.join(root, "image.tar.gz");
		mkdirSync(src, { recursive: true });
		const kernel = Buffer.from("kernel-bytes");
		const initrd = Buffer.from("initrd-bytes");
		const rootfs = Buffer.from("rootfs-bytes");
		writeFileSync(path.join(src, "vmlinuz-virt"), kernel);
		writeFileSync(path.join(src, "initramfs.cpio.lz4"), initrd);
		writeFileSync(path.join(src, "rootfs.ext4"), rootfs);
		writeFileSync(
			path.join(src, "manifest.json"),
			JSON.stringify({
				version: 1,
				buildId,
				config: { arch },
				assets: {
					kernel: "vmlinuz-virt",
					initramfs: "initramfs.cpio.lz4",
					rootfs: "rootfs.ext4",
				},
				checksums: {
					kernel: sha256Hex(kernel),
					initramfs: sha256Hex(initrd),
					rootfs: sha256Hex(rootfs),
				},
			}),
		);
		execFileSync("tar", ["-czf", archive, "-C", src, "."]);
		return readFileSync(archive);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function withArchiveServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
	run: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	try {
		await run(`http://127.0.0.1:${addr.port}`);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("POT_CUSTOM_IMAGE_RELEASES pins both x86_64 and aarch64 under vm-image-v0.15.0-1", () => {
	assert.equal(POT_CUSTOM_IMAGE_RELEASE_TAG, "vm-image-v0.15.0-1");
	for (const arch of ["x86_64", "aarch64"] as const) {
		const release = POT_CUSTOM_IMAGE_RELEASES[arch];
		assert.ok(release, `missing pinned release for ${arch}`);
		assert.match(release.buildId, /^[0-9a-f-]{36}$/);
		assert.match(release.sha256, /^[0-9a-f]{64}$/);
		assert.equal(
			release.url,
			`https://github.com/heyhuynhgiabuu/pot/releases/download/${POT_CUSTOM_IMAGE_RELEASE_TAG}/pot-alpine-${arch}.tar.gz`,
		);
	}
});

test("cache precedence prefers current over pinned buildId, and pinned buildId over stock", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-img-precedence-"));
	try {
		const cacheDir = path.join(root, "cache");
		const currentDir = path.join(cacheDir, "current");
		const pinnedId = "pinned-build-123";
		const pinnedDir = path.join(cacheDir, pinnedId);
		const stockDir = path.join(root, "stock");
		writeManifest(currentDir, "local-current-1", "aaa111", "aarch64");
		writeManifest(pinnedDir, pinnedId, "bbb222", "aarch64");
		writeManifest(stockDir, "stock-1", "ccc333", "aarch64");

		const releases = {
			aarch64: {
				buildId: pinnedId,
				url: "https://example.invalid/pot-alpine-aarch64.tar.gz",
				sha256: "0".repeat(64),
			},
		};
		const baseDeps = {
			env: {},
			arch: "aarch64" as const,
			cacheDir,
			releases,
			verifyAssets: () => true,
			loadGuestAssets: (dir: string) => fakeAssets(dir),
			hasGuestAssets: () => true,
			getAssetDirectory: () => stockDir,
			ensureGuestAssets: async () => fakeAssets(stockDir),
		};

		// current wins over pinned.
		assert.equal((await resolveGuestImage(baseDeps)).buildId, "local-current-1");
		assert.equal((await inspectActiveGuestImage(baseDeps))?.buildId, "local-current-1");
		assert.equal(
			hasActiveGuestImageSync({
				...baseDeps,
				hasGuestAssets: () => false,
				loadGuestAssets: (dir) => {
					writeFileSync(path.join(dir, "vmlinuz-virt"), "k");
					writeFileSync(path.join(dir, "initramfs.cpio.lz4"), "i");
					return fakeAssets(dir);
				},
			}),
			true,
		);

		// When current is corrupt or missing, pinned buildId wins over stock.
		const corruptCurrentDeps = {
			...baseDeps,
			verifyAssets: (dir: string) => dir !== currentDir,
		};
		assert.equal((await resolveGuestImage(corruptCurrentDeps)).buildId, pinnedId);
		assert.equal((await inspectActiveGuestImage(corruptCurrentDeps))?.buildId, pinnedId);

		rmSync(currentDir, { recursive: true, force: true });
		assert.equal((await resolveGuestImage(baseDeps)).imagePath, pinnedDir);
		assert.equal((await inspectActiveGuestImage(baseDeps))?.imagePath, pinnedDir);
		assert.equal(
			hasActiveGuestImageSync({
				...baseDeps,
				hasGuestAssets: () => false,
				loadGuestAssets: (dir) => {
					writeFileSync(path.join(dir, "vmlinuz-virt"), "k");
					writeFileSync(path.join(dir, "initramfs.cpio.lz4"), "i");
					return fakeAssets(dir);
				},
			}),
			true,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ensurePinnedPotImage downloads over redirect, verifies sha256/manifest, skips repeat, and replaces corrupt target", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-img-download-"));
	try {
		const cacheDir = path.join(root, "cache");
		const buildId = "test-build-001";
		const archive = makeFakeImageTarGz(buildId, "aarch64");
		const sha256 = sha256Hex(archive);
		let hits = 0;

		await withArchiveServer(
			(req, res) => {
				hits += 1;
				if (req.url === "/start") {
					res.writeHead(302, { Location: "/archive.tar.gz" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"Content-Type": "application/gzip",
					"Content-Length": String(archive.length),
				});
				res.end(archive);
			},
			async (baseUrl) => {
				const releases = {
					aarch64: { buildId, url: `${baseUrl}/start`, sha256 },
				};
				const first = await ensurePinnedPotImage({
					env: {},
					arch: "aarch64",
					cacheDir,
					releases,
				});
				assert.ok(first);
				assert.equal(first.downloaded, true);
				assert.equal(first.buildId, buildId);
				assert.equal(first.imagePath, path.join(cacheDir, buildId));
				assert.equal(hits, 2);
				assert.deepEqual(readdirSync(cacheDir), [buildId]);

				// Second call skips download entirely.
				const second = await ensurePinnedPotImage({
					env: {},
					arch: "aarch64",
					cacheDir,
					releases,
				});
				assert.ok(second);
				assert.equal(second.downloaded, false);
				assert.equal(hits, 2);

				// Corrupt existing directory is atomically replaced on fresh download.
				writeFileSync(path.join(cacheDir, buildId, "rootfs.ext4"), "corrupted");
				const repaired = await ensurePinnedPotImage({
					env: {},
					arch: "aarch64",
					cacheDir,
					releases,
				});
				assert.ok(repaired);
				assert.equal(repaired.downloaded, true);
				assert.equal(
					readFileSync(path.join(cacheDir, buildId, "rootfs.ext4"), "utf8"),
					"rootfs-bytes",
				);
				// Empty `{}` manifest.json (where Gondolin's verifyAssets throws TypeError) is repaired cleanly.
				writeFileSync(path.join(cacheDir, buildId, "manifest.json"), "{}");
				assert.equal(
					hasActiveGuestImageSync({
						arch: "aarch64",
						env: { POT_VM_IMAGE_DIR: path.join(cacheDir, buildId) },
						loadGuestAssets: (dir) => fakeAssets(dir),
						hasGuestAssets: () => false,
					}),
					false,
				);
				const repairedEmptyManifest = await ensurePinnedPotImage({
					env: {},
					arch: "aarch64",
					cacheDir,
					releases,
				});
				assert.ok(repairedEmptyManifest);
				assert.equal(repairedEmptyManifest.downloaded, true);
				assert.deepEqual(readdirSync(cacheDir), [buildId]);
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ensurePinnedPotImage rejects sha256 mismatch, malicious tar entries, manifest mismatch, downgrade, and oversize", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-img-reject-"));
	try {
		const validBuildId = "reject-build-1";
		const validArchive = makeFakeImageTarGz(validBuildId, "aarch64");
		const wrongBuildArchive = makeFakeImageTarGz("other-build", "aarch64");
		const wrongArchArchive = makeFakeImageTarGz(validBuildId, "x86_64");
		const manifestEntry: UstarEntry = {
			name: "./manifest.json",
			type: "0",
			data: Buffer.from(
				JSON.stringify({ version: 1, buildId: validBuildId, config: { arch: "aarch64" } }),
			),
		};
		const badArchives: { label: string; buf: Buffer; pattern: RegExp }[] = [
			{
				label: "symlink",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "./link", type: "2", linkname: "/etc/passwd" },
				]),
				pattern: /Disallowed tar entry type|Disallowed link/,
			},
			{
				label: "hardlink",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "./hard", type: "1", linkname: "./manifest.json" },
				]),
				pattern: /Disallowed tar entry type|Disallowed link/,
			},
			{
				label: "traversal",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "../escape.txt", type: "0", data: Buffer.from("nope") },
				]),
				pattern: /Disallowed tar entry name/,
			},
			{
				label: "nested-dir",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "./sub/file.txt", type: "0", data: Buffer.from("nope") },
				]),
				pattern: /Disallowed tar entry name/,
			},
			{
				label: "duplicate",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "manifest.json", type: "0", data: Buffer.from("{}") },
				]),
				pattern: /Duplicate tar entry/,
			},
			{
				label: "leading-dot",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "./.hidden", type: "0", data: Buffer.from("nope") },
				]),
				pattern: /Disallowed tar entry name/,
			},
			{
				label: "absolute",
				buf: buildUstarTarGz([
					manifestEntry,
					{ name: "/etc/passwd", type: "0", data: Buffer.from("nope") },
				]),
				pattern: /Disallowed tar entry path/,
			},
			{
				label: "fifo",
				buf: buildUstarTarGz([manifestEntry, { name: "./pipe", type: "6" }]),
				pattern: /Disallowed tar entry type/,
			},
		];

		let served = validArchive;
		let omitLength = false;
		await withArchiveServer(
			(_req, res) => {
				if (omitLength) {
					res.writeHead(200, { "Content-Type": "application/gzip" });
					res.write(served.subarray(0, 64));
					res.end(served.subarray(64));
					return;
				}
				res.writeHead(200, {
					"Content-Type": "application/gzip",
					"Content-Length": String(served.length),
				});
				res.end(served);
			},
			async (baseUrl) => {
				const cacheDir = path.join(root, "cache");
				// SHA-256 mismatch
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							releases: {
								aarch64: { buildId: validBuildId, url: `${baseUrl}/a`, sha256: "f".repeat(64) },
							},
						}),
					/SHA-256 mismatch/,
				);
				assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], []);

				// Malicious tar archives (each rejected before extraction)
				for (const item of badArchives) {
					served = item.buf;
					await assert.rejects(
						() =>
							ensurePinnedPotImage({
								env: {},
								arch: "aarch64",
								cacheDir,
								verifyAssets: () => true,
								releases: {
									aarch64: {
										buildId: validBuildId,
										url: `${baseUrl}/${item.label}`,
										sha256: sha256Hex(item.buf),
									},
								},
							}),
						item.pattern,
						item.label,
					);
					assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], [], item.label);
				}

				// Manifest buildId mismatch
				served = wrongBuildArchive;
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							releases: {
								aarch64: {
									buildId: validBuildId,
									url: `${baseUrl}/wrong-build`,
									sha256: sha256Hex(wrongBuildArchive),
								},
							},
						}),
					/manifest mismatch/,
				);
				assert.deepEqual(readdirSync(cacheDir), []);

				// Manifest arch mismatch
				served = wrongArchArchive;
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							releases: {
								aarch64: {
									buildId: validBuildId,
									url: `${baseUrl}/wrong-arch`,
									sha256: sha256Hex(wrongArchArchive),
								},
							},
						}),
					/manifest mismatch/,
				);
				assert.deepEqual(readdirSync(cacheDir), []);

				// Over-cap maxArchiveBytes (declared header and chunked stream without Content-Length)
				served = validArchive;
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							maxArchiveBytes: 32,
							releases: {
								aarch64: {
									buildId: validBuildId,
									url: `${baseUrl}/oversize`,
									sha256: sha256Hex(validArchive),
								},
							},
						}),
					/exceeds 32 bytes/,
				);
				assert.deepEqual(readdirSync(cacheDir), []);

				omitLength = true;
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							maxArchiveBytes: 32,
							releases: {
								aarch64: {
									buildId: validBuildId,
									url: `${baseUrl}/oversize-stream`,
									sha256: sha256Hex(validArchive),
								},
							},
						}),
					/exceeds 32 bytes/,
				);
				omitLength = false;
				assert.deepEqual(readdirSync(cacheDir), []);

				// Timeout abort cleans up temp files
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							timeoutMs: 30,
							releases: {
								aarch64: {
									buildId: validBuildId,
									url: "https://example.invalid/slow.tar.gz",
									sha256: sha256Hex(validArchive),
								},
							},
							fetch: async (_url, init) =>
								new Promise<Response>((_resolve, reject) => {
									init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
										once: true,
									});
								}),
						}),
					/abort/i,
				);
				assert.deepEqual(readdirSync(cacheDir), []);

				// HTTPS -> HTTP redirect downgrade rejected
				await assert.rejects(
					() =>
						ensurePinnedPotImage({
							env: {},
							arch: "aarch64",
							cacheDir,
							releases: {
								aarch64: {
									buildId: validBuildId,
									url: "https://example.invalid/pot-alpine-aarch64.tar.gz",
									sha256: sha256Hex(validArchive),
								},
							},
							fetch: async () =>
								new Response(null, {
									status: 302,
									headers: { Location: "http://example.invalid/downgrade.tar.gz" },
								}),
						}),
					/disallowed URL/,
				);
				assert.deepEqual(readdirSync(cacheDir), []);
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
