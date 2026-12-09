// Jobs S5: exercise the actual workspace run mount without requiring a guest boot.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	prepareRunFolder,
	runDirectory,
	runFoldersProvider,
	sealRunFolder,
} from "../../src/sandbox/run-folders.ts";

test("run mount creates and seals output folders, retains 20 routine runs, and validates IDs", async () => {
	const storage = mkdtempSync(path.join(os.tmpdir(), "pibot-run-folders-"));
	try {
		const provider = runFoldersProvider(storage);
		const read = async (name: string) => {
			const handle = await provider.open(name, "r");
			try {
				return await handle.readFile("utf8");
			} finally {
				await handle.close();
			}
		};
		assert.equal(prepareRunFolder(storage, "r1", "j1"), undefined);
		assert.equal(runDirectory(storage, "r1", "j1", true), "/workspace/runs/r1/j1");
		const file = await provider.open("/r1/j1/report.txt", "w+");
		try {
			await file.writeFile("previous output");
			sealRunFolder(storage, "r1", "j1");
			assert.equal(prepareRunFolder(storage, "r1", "j2"), "j1");
			assert.equal(await read("/r1/j1/report.txt"), "previous output");
			await assert.rejects(file.writeFile("overwrite"), { code: "EROFS" });
			await assert.rejects(provider.open("/r1/j1/report.txt", "w"), { code: "EROFS" });
			await assert.rejects(provider.rename("/r1/j1/report.txt", "/r1/j2/report.txt"), {
				code: "EROFS",
			});
			await assert.rejects(provider.open("/r1/j2/../j1/report.txt", "w"), { code: "EROFS" });
			await assert.rejects(provider.symlink("/r1/j1", "/r1/j2/link"), { code: "EROFS" });
			const next = await provider.open("/r1/j2/report.txt", "w");
			try {
				await next.writeFile("new output");
			} finally {
				await next.close();
			}
			assert.equal(await read("/r1/j2/report.txt"), "new output");
		} finally {
			await file.close();
		}
		for (let run = 3; run <= 22; run++) prepareRunFolder(storage, "r1", `j${run}`);
		assert.deepEqual(
			new Set(readdirSync(path.join(storage, "files", "r1"))),
			new Set(Array.from({ length: 20 }, (_, i) => `j${i + 3}`)),
		);
		assert.equal(
			prepareRunFolder(storage, "r1", "j22"),
			"j21",
			"retrying setup keeps the same previous run",
		);
		for (const invalid of ["../r1", "/r1", "r1/..", "..", "j1\\j2", "j01", "j1\n"]) {
			assert.throws(() => prepareRunFolder(storage, invalid, "j23"), /Invalid run folder id/);
			assert.throws(() => runDirectory(storage, "r1", invalid, true), /Invalid run folder id/);
		}
	} finally {
		rmSync(storage, { recursive: true, force: true });
	}
});

test("the run mount reports numeric EROFS for sealed output mutations and protects the active directory itself", async () => {
	const storage = mkdtempSync(path.join(os.tmpdir(), "pibot-run-mutations-"));
	try {
		const provider = runFoldersProvider(storage);
		prepareRunFolder(storage, "r1", "j1");
		const prior = "/r1/j1";
		const file = `${prior}/saved`;
		const handle = await provider.open(file, "w+");
		try {
			await handle.writeFile("saved");
			await provider.mkdir(`${prior}/empty`);
			sealRunFolder(storage, "r1", "j1");
			prepareRunFolder(storage, "r1", "j2");
			const current = "/r1/j2";
			const ro = { code: "EROFS", errno: -os.constants.errno.EROFS };
			const mutations = {
				open: () => provider.open(file, "r+"),
				append: () => provider.open(file, "a"),
				create: () => provider.open(`${prior}/new`, "wx"),
				write: () => handle.write(Buffer.from("new"), 0, 3, 0),
				writeFile: () => handle.writeFile("new"),
				handleTruncate: () => handle.truncate(0),
				truncate: () => provider.truncate(file, 0),
				mkdir: () => provider.mkdir(`${prior}/new-dir`),
				rmdir: () => provider.rmdir(`${prior}/empty/`),
				unlink: () => provider.unlink(file),
				chmod: () => provider.chmod(file, 0o777),
				rename: () => provider.rename(file, `${current}/saved`),
				link: () => provider.link(file, `${current}/link`),
				symlink: () => provider.symlink(file, `${current}/link`),
				activeDirChmod: () => provider.chmod(`${current}/`, 0o777),
				activeDirRename: () => provider.rename(`${current}//`, `${current}/new`),
			};
			for (const [name, mutate] of Object.entries(mutations)) {
				await assert.rejects(mutate, ro, name);
			}
			assert.throws(() => provider.chmodSync(`${current}/`, 0o777), ro);
			assert.throws(() => handle.truncateSync(0), ro);
			await provider.mkdir(`${current}/nested/`);
			assert.equal((await provider.stat(file)).size, 5);
		} finally {
			await handle.close();
		}
	} finally {
		rmSync(storage, { recursive: true, force: true });
	}
});

test("standalone retention keeps 50 per bot without pruning either routine or another bot", () => {
	const storage = mkdtempSync(path.join(os.tmpdir(), "pibot-run-retention-"));
	try {
		const pi = path.join(storage, "pi");
		const scout = path.join(storage, "scout");
		prepareRunFolder(scout, "j1", "j1");
		prepareRunFolder(pi, "r1", "j1");
		prepareRunFolder(pi, "r2", "j2");
		for (let n = 3; n <= 54; n++) prepareRunFolder(pi, `j${n}`, `j${n}`);
		assert.deepEqual(
			new Set(readdirSync(path.join(pi, "files"))),
			new Set(["r1", "r2", ...Array.from({ length: 50 }, (_, n) => `j${n + 5}`)]),
		);
		for (let n = 55; n <= 76; n++) prepareRunFolder(pi, "r1", `j${n}`);
		assert.equal(readdirSync(path.join(pi, "files", "r1")).length, 20);
		assert.equal(readdirSync(path.join(pi, "files")).length, 52);
		assert.ok(existsSync(runDirectory(pi, "r2", "j2", false)));
		assert.ok(existsSync(runDirectory(scout, "j1", "j1", false)));
	} finally {
		rmSync(storage, { recursive: true, force: true });
	}
});
