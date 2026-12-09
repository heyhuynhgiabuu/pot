// Bot VM disk base-image version stamping, staleness detection, and fail-closed `pot vm reset` (PR A, 2026-12-09).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDiskLock } from "../../src/sandbox/lib.ts";
import {
	type BaseImageStamp,
	inspectVmDisk,
	listVmDisks,
	readVmDiskMeta,
	resetAllVmDisks,
	resetVmDisk,
	stampFromAssets,
	vmDiskMetaPath,
	writeVmDiskMeta,
} from "../../src/sandbox/vm-disk.ts";

function makeTempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("writeVmDiskMeta (0600), readVmDiskMeta, and inspectVmDisk classify missing, untracked, current, and stale", () => {
	const root = makeTempDir("pibot-vmdisk-meta-");
	const vmDir = path.join(root, "state", "vm");
	const disk = path.join(vmDir, "alpha.raw");
	const fakeRootfs = path.join(root, "rootfs.ext4");
	writeFileSync(fakeRootfs, "base-rootfs-v1");

	try {
		assert.deepEqual(inspectVmDisk(disk), { status: "missing" });

		mkdirSync(vmDir, { recursive: true, mode: 0o700 });
		writeFileSync(disk, "bot-disk-bytes");
		assert.deepEqual(inspectVmDisk(disk), { status: "untracked", running: false });

		const stampV1 = stampFromAssets({ rootfsPath: fakeRootfs }, "gondolin-0.14.0");
		writeVmDiskMeta(disk, stampV1, () => Date.parse("2026-12-09T04:00:00Z"));

		const metaPath = vmDiskMetaPath(disk);
		assert.equal(statSync(metaPath).mode & 0o777, 0o600);
		const read = readVmDiskMeta(disk);
		assert.deepEqual(read, {
			version: 1,
			assetVersion: "gondolin-0.14.0",
			rootfsSize: stampV1.rootfsSize,
			rootfsMtimeMs: stampV1.rootfsMtimeMs,
			createdAt: "2026-12-09T04:00:00.000Z",
		});

		const cur = inspectVmDisk(disk, stampV1);
		assert.equal(cur.status, "current");
		assert.equal(cur.running, false);

		// Asset version bump -> stale.
		const stampV2: BaseImageStamp = { ...stampV1, assetVersion: "gondolin-0.15.0" };
		const staleVer = inspectVmDisk(disk, stampV2);
		assert.equal(staleVer.status, "stale");
		assert.match(staleVer.reason, /gondolin-0\.14\.0 -> gondolin-0\.15\.0/);

		// Same version but rebuilt rootfs -> stale.
		const stampRebuilt: BaseImageStamp = { ...stampV1, rootfsSize: stampV1.rootfsSize + 1024 };
		const staleSize = inspectVmDisk(disk, stampRebuilt);
		assert.equal(staleSize.status, "stale");
		assert.match(staleSize.reason, /rootfs image updated/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetVmDisk removes only disk, meta, and tmp files while preserving .raw.runs/ and workspace/", async () => {
	const root = makeTempDir("pibot-vmdisk-reset-");
	const vmDir = path.join(root, "state", "vm");
	const disk = path.join(vmDir, "alpha.raw");
	const runsFile = path.join(vmDir, "alpha.raw.runs", "files", "j1", "j1", "out.md");
	const wsFile = path.join(root, "workspace", "alpha", "notes.md");

	mkdirSync(path.dirname(runsFile), { recursive: true });
	mkdirSync(path.dirname(wsFile), { recursive: true });
	writeFileSync(disk, "vm-disk-data");
	writeFileSync(`${disk}.tmp-1234`, "partial-copy");
	writeVmDiskMeta(disk, { assetVersion: "0.14.0", rootfsSize: 100, rootfsMtimeMs: 1000 });
	writeFileSync(runsFile, "durable job output");
	writeFileSync(wsFile, "durable workspace note");

	try {
		const res = await resetVmDisk(root, "alpha");
		assert.equal(res.removed, true);
		assert.equal(existsSync(disk), false);
		assert.equal(existsSync(vmDiskMetaPath(disk)), false);
		assert.equal(existsSync(`${disk}.tmp-1234`), false);
		assert.equal(existsSync(`${disk}.lock`), false);

		// Durable user/job files must survive untouched.
		assert.equal(readFileSync(runsFile, "utf8"), "durable job output");
		assert.equal(readFileSync(wsFile, "utf8"), "durable workspace note");

		// Resetting a missing disk is a clean no-op.
		const again = await resetVmDisk(root, "alpha");
		assert.equal(again.removed, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resetVmDisk and resetAllVmDisks fail closed when any VM lock is held and reject traversal slugs", async () => {
	const root = makeTempDir("pibot-vmdisk-lock-");
	const vmDir = path.join(root, "state", "vm");
	mkdirSync(vmDir, { recursive: true, mode: 0o700 });
	const alphaDisk = path.join(vmDir, "alpha.raw");
	const betaDisk = path.join(vmDir, "beta.raw");
	writeFileSync(alphaDisk, "alpha-disk");
	writeFileSync(betaDisk, "beta-disk");

	const releaseBeta = await acquireDiskLock(betaDisk, { waitMs: 0 });
	try {
		await assert.rejects(() => resetVmDisk(root, "../evil"), /Invalid bot slug/i);
		await assert.rejects(() => resetVmDisk(root, "a/b"), /Invalid bot slug/i);
		await assert.rejects(() => resetVmDisk(root, ""), /Invalid bot slug/i);

		// Running beta must fail closed and leave beta disk untouched.
		await assert.rejects(() => resetVmDisk(root, "beta"), /currently running/i);
		assert.equal(existsSync(betaDisk), true);

		// resetAllVmDisks must fail atomically and remove ZERO disks while beta is running.
		await assert.rejects(() => resetAllVmDisks(root), /currently running/i);
		assert.equal(existsSync(alphaDisk), true);
		assert.equal(existsSync(betaDisk), true);
	} finally {
		releaseBeta();
	}

	try {
		assert.equal(listVmDisks(root).length, 2);
		const results = await resetAllVmDisks(root);
		assert.equal(results.length, 2);
		assert.equal(existsSync(alphaDisk), false);
		assert.equal(existsSync(betaDisk), false);
		assert.equal(listVmDisks(root).length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pot.sh vm status and vm reset work with relative --data from an outside cwd", () => {
	const root = makeTempDir("pibot-vmdisk-cli-");
	const dataDir = path.join(root, "mydata");
	const vmDir = path.join(dataDir, "state", "vm");
	mkdirSync(vmDir, { recursive: true, mode: 0o700 });
	const disk = path.join(vmDir, "pi.raw");
	writeFileSync(disk, "disk-bytes");
	writeVmDiskMeta(disk, { assetVersion: "0.14.0", rootfsSize: 10, rootfsMtimeMs: 100 });

	const potSh = path.resolve("scripts/pot.sh");
	try {
		const statusOut = execFileSync("sh", [potSh, "vm", "status", "--data", "./mydata"], {
			cwd: root,
			encoding: "utf8",
		});
		assert.match(statusOut, /pi:/);

		const resetOut = execFileSync("sh", [potSh, "vm", "reset", "pi", "--data", "./mydata"], {
			cwd: root,
			encoding: "utf8",
		});
		assert.match(resetOut, /Reset VM disk: pi/);
		assert.equal(existsSync(disk), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
