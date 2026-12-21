// Unit tests for the install-time Gondolin guest image fetcher (M11): injected fakes only, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureGuestAssetsCli } from "../../src/sandbox/ensure-guest-assets.ts";

test("ensureGuestAssetsCli skips when PI_BOT_SANDBOX=off", async () => {
	const lines: string[] = [];
	let ensured = false;
	const code = await ensureGuestAssetsCli(
		{
			sandboxEnv: "off",
			hasGuestAssets: () => false,
			ensureGuestAssets: async () => {
				ensured = true;
				throw new Error("should not download");
			},
			getAssetDirectory: () => "/tmp/gondolin",
		},
		(line) => lines.push(line),
	);
	assert.equal(code, 0);
	assert.equal(ensured, false);
	assert.match(lines[0] ?? "", /PI_BOT_SANDBOX=off/);
});

test("ensureGuestAssetsCli skips download when guest assets are already present", async () => {
	const lines: string[] = [];
	let ensured = false;
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => undefined,
			hasGuestAssets: () => true,
			ensureGuestAssets: async () => {
				ensured = true;
				throw new Error("should not download");
			},
			getAssetDirectory: () => "/tmp/gondolin/cache",
		},
		(line) => lines.push(line),
	);
	assert.equal(code, 0);
	assert.equal(ensured, false);
	assert.match(lines[0] ?? "", /already present at \/tmp\/gondolin\/cache/);
});

test("ensureGuestAssetsCli downloads guest assets when absent and prints destination", async () => {
	const lines: string[] = [];
	let ensured = false;
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => undefined,
			hasGuestAssets: () => false,
			ensureGuestAssets: async () => {
				ensured = true;
				return {
					kernelPath: "/tmp/gondolin/objects/id/vmlinuz-virt",
					initrdPath: "/tmp/gondolin/objects/id/initramfs.cpio.lz4",
					rootfsPath: "/tmp/gondolin/objects/id/rootfs.ext4",
				};
			},
			getAssetDirectory: () => "/tmp/gondolin",
		},
		(line) => lines.push(line),
	);
	assert.equal(code, 0);
	assert.equal(ensured, true);
	assert.match(lines[0] ?? "", /Downloading Gondolin guest VM image.*\/tmp\/gondolin/);
	assert.match(lines[1] ?? "", /ready at \/tmp\/gondolin\/objects\/id/);
});

test("an incomplete GONDOLIN_GUEST_DIR fails without claiming a download", async () => {
	const lines: string[] = [];
	await assert.rejects(
		ensureGuestAssetsCli(
			{
				guestDir: "/tmp/empty-guest",
				hasGuestAssets: () => false,
				ensureGuestAssets: async () => assert.fail("must not try to download"),
				getAssetDirectory: () => "/tmp/empty-guest",
			},
			(line) => lines.push(line),
		),
		/GONDOLIN_GUEST_DIR \(\/tmp\/empty-guest\) does not hold a complete guest image/,
	);
	assert.deepEqual(lines, []);
});

test("an invalid POT_VM_IMAGE_DIR fails closed without downloading stock assets", async () => {
	const lines: string[] = [];
	await assert.rejects(
		ensureGuestAssetsCli(
			{
				potVmImageDir: "/tmp/invalid-pot-image",
				hasCustomImage: async () => undefined,
				hasGuestAssets: () => true,
				ensureGuestAssets: async () => assert.fail("must not try to download"),
				getAssetDirectory: () => "/tmp/gondolin",
			},
			(line) => lines.push(line),
		),
		/POT_VM_IMAGE_DIR \(\/tmp\/invalid-pot-image\) does not hold a valid guest image/,
	);
	assert.deepEqual(lines, []);
});

test("ensureGuestAssetsCli skips stock download when a custom pot image is installed", async () => {
	const lines: string[] = [];
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => ({
				imagePath: "/tmp/pot-custom/current",
				buildId: "build-custom-1",
			}),
			hasGuestAssets: () => false,
			ensureGuestAssets: async () => assert.fail("must not download stock image"),
			getAssetDirectory: () => "/tmp/gondolin",
		},
		(line) => lines.push(line),
	);
	assert.equal(code, 0);
	assert.match(lines[0] ?? "", /Pot custom VM image already present at \/tmp\/pot-custom\/current/);
});

test("ensureGuestAssetsCli ignores process.env.POT_VM_IMAGE_DIR when deps omits potVmImageDir", async () => {
	const emptyCache = mkdtempSync(path.join(os.tmpdir(), "pot-ensure-empty-cache-"));
	const prevOverride = process.env.POT_VM_IMAGE_DIR;
	const prevXdg = process.env.XDG_CACHE_HOME;
	process.env.POT_VM_IMAGE_DIR = path.join(emptyCache, "invalid-override");
	process.env.XDG_CACHE_HOME = emptyCache;
	try {
		const lines: string[] = [];
		const code = await ensureGuestAssetsCli(
			{
				hasGuestAssets: () => true,
				ensureGuestAssets: async () => assert.fail("must not download"),
				getAssetDirectory: () => "/tmp/gondolin",
			},
			(line) => lines.push(line),
		);
		assert.equal(code, 0);
		assert.match(lines[0] ?? "", /already present at \/tmp\/gondolin/);
	} finally {
		if (prevOverride === undefined) delete process.env.POT_VM_IMAGE_DIR;
		else process.env.POT_VM_IMAGE_DIR = prevOverride;
		if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = prevXdg;
		rmSync(emptyCache, { recursive: true, force: true });
	}
});

test("ensureGuestAssetsCli downloads pinned custom image and skips stock download when it succeeds", async () => {
	const lines: string[] = [];
	const errors: string[] = [];
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => undefined,
			ensureCustomImage: async () => ({
				imagePath: "/tmp/pot-custom/build-1",
				buildId: "build-1",
				downloaded: true,
			}),
			hasGuestAssets: () => false,
			ensureGuestAssets: async () => assert.fail("must not download stock image"),
			getAssetDirectory: () => "/tmp/gondolin",
		},
		(line) => lines.push(line),
		(line) => errors.push(line),
	);
	assert.equal(code, 0);
	assert.deepEqual(errors, []);
	assert.match(
		lines[0] ?? "",
		/Pot custom VM image ready at \/tmp\/pot-custom\/build-1 \(build-1\)/,
	);
});

test("ensureGuestAssetsCli warns and returns 0 when custom download fails and stock image is already cached", async () => {
	const lines: string[] = [];
	const errors: string[] = [];
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => undefined,
			ensureCustomImage: async () => {
				throw new Error("network offline");
			},
			hasGuestAssets: () => true,
			ensureGuestAssets: async () => assert.fail("must not download stock image"),
			getAssetDirectory: () => "/tmp/gondolin/cache",
		},
		(line) => lines.push(line),
		(line) => errors.push(line),
	);
	assert.equal(code, 0);
	assert.match(errors[0] ?? "", /Warning: failed to download Pot custom VM image.*network offline/);
	assert.match(lines[0] ?? "", /already present at \/tmp\/gondolin\/cache/);
});

test("ensureGuestAssetsCli warns and downloads stock image when custom download fails and stock is absent", async () => {
	const lines: string[] = [];
	const errors: string[] = [];
	let stockDownloaded = false;
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => undefined,
			ensureCustomImage: async () => {
				throw new Error("HTTP 503");
			},
			hasGuestAssets: () => false,
			ensureGuestAssets: async () => {
				stockDownloaded = true;
				return {
					kernelPath: "/tmp/gondolin/vmlinuz-virt",
					initrdPath: "/tmp/gondolin/initramfs.cpio.lz4",
					rootfsPath: "/tmp/gondolin/rootfs.ext4",
				};
			},
			getAssetDirectory: () => "/tmp/gondolin",
		},
		(line) => lines.push(line),
		(line) => errors.push(line),
	);
	assert.equal(code, 0);
	assert.equal(stockDownloaded, true);
	assert.match(errors[0] ?? "", /Warning: failed to download Pot custom VM image.*HTTP 503/);
	assert.match(lines[0] ?? "", /Downloading Gondolin guest VM image/);
	assert.match(lines[1] ?? "", /ready at \/tmp\/gondolin/);
});

test("ensureGuestAssetsCli silently falls back to stock image when no custom release is pinned", async () => {
	const lines: string[] = [];
	const errors: string[] = [];
	const code = await ensureGuestAssetsCli(
		{
			hasCustomImage: async () => undefined,
			ensureCustomImage: async () => undefined,
			hasGuestAssets: () => true,
			ensureGuestAssets: async () => assert.fail("must not download stock image"),
			getAssetDirectory: () => "/tmp/gondolin/stock",
		},
		(line) => lines.push(line),
		(line) => errors.push(line),
	);
	assert.equal(code, 0);
	assert.deepEqual(errors, []);
	assert.match(lines[0] ?? "", /already present at \/tmp\/gondolin\/stock/);
});
