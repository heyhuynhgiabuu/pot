// The boot queue (src/sandbox/boot-queue.ts): VM boots take turns so pi-env's 60 s start timeout counts one boot
// at a time. The last test boots real VMs together; skipped unless PI_BOT_VM_TESTS=1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Connection } from "@earendil-works/pi-env";
import { BOOT_SLOT_MS, createBootQueue } from "../../src/sandbox/boot-queue.ts";
import {
	assertSandboxSupported,
	bootTurns,
	createLauncherTransport,
	createSandboxEnv,
	readLauncherLog,
} from "../../src/sandbox/env.ts";
import { acquireDiskLock, launcherEndedLine, launcherReadyLine } from "../../src/sandbox/lib.ts";

const LAUNCHER_VM = fileURLToPath(new URL("../../src/sandbox/launcher-vm.ts", import.meta.url));

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the boot queue hands the slot out one holder at a time, in order of asking", async () => {
	const queue = createBootQueue(60_000);
	const order: string[] = [];
	const first = await queue.acquire();
	const second = queue.acquire().then((release) => {
		order.push("second");
		return release;
	});
	const third = queue.acquire().then((release) => {
		order.push("third");
		return release;
	});
	await tick();
	assert.deepEqual(order, [], "nobody else gets in while the first holds the slot");
	first();
	first(); // releasing twice is harmless
	const releaseSecond = await second;
	await tick();
	assert.deepEqual(order, ["second"], "the third still waits for the second");
	releaseSecond();
	(await third)();
	assert.deepEqual(order, ["second", "third"]);
});

test("a holder that never releases is released after the slot time, so a failed boot cannot block the rest", async () => {
	const queue = createBootQueue(50);
	await queue.acquire(); // never released
	const started = Date.now();
	const keepAlive = setInterval(() => {}, 1_000); // the queue's own timer is unref'd, so the test must hold the loop open
	(await queue.acquire())();
	clearInterval(keepAlive);
	const waited = Date.now() - started;
	assert.ok(waited >= 40 && waited < 2_000, `waited ${waited} ms for the timed release`);
});

test("a sandbox asks the queue only at its first tool call, and a refusal fails that call without a VM", async (t) => {
	try {
		assertSandboxSupported();
	} catch {
		t.skip("sandbox is not supported on this machine");
		return;
	}
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-"));
	let asked = 0;
	const sandbox = createSandboxEnv({
		botId: "queue-probe",
		dataDir,
		workspace: dataDir,
		bootQueue: {
			acquire: () => {
				asked++;
				return Promise.reject(new Error("queue closed"));
			},
		},
	});
	try {
		assert.equal(asked, 0, "creating the environment boots nothing and asks for no slot");
		const result = await sandbox.env.exec("echo ok", undefined, ctx);
		assert.equal(result.ok, false, "no slot, no VM, no result");
		assert.equal(asked, 1);
		assert.equal(sandbox.running, false, "no launcher was started");
	} finally {
		await sandbox.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("launcher stderr: a marker is found whole or split across chunks, with its boot id, and counted only once", () => {
	const whole = readLauncherLog("", `boot log\n${launcherReadyLine("1")}`);
	assert.deepEqual(
		[whole.bootIds, whole.text],
		[["1"], "boot log\n"],
		"a whole marker leaves the log",
	);
	const ended = launcherEndedLine("12");
	const cut = ended.length - 5;
	const first = readLauncherLog("", `x${ended.slice(0, cut)}`);
	assert.deepEqual(first.bootIds, []);
	const second = readLauncherLog(first.tail, ended.slice(cut));
	assert.deepEqual(
		second.bootIds,
		["12"],
		"the split marker completes (its two halves stay in the log)",
	);
	// The ready line is shorter than the tail: once counted, it must not count again with the next (newer) chunk.
	const after = readLauncherLog(whole.tail, "daemon says hi\n");
	assert.deepEqual([after.bootIds, after.text], [[], "daemon says hi\n"]);
	const plain = readLauncherLog("", "pi-bot-launcher: something else\n");
	assert.deepEqual([plain.bootIds, plain.text], [[], "pi-bot-launcher: something else\n"]);
});

test("a late line from an older launch does not end the turn of the launch after it", () => {
	const ended: string[] = [];
	const turns = bootTurns();
	const first = turns.begin(() => ended.push("first"));
	const second = turns.begin(() => ended.push("second"));
	turns.end([first]);
	assert.deepEqual(ended, [], "the older launch's line is ignored");
	turns.end([second]);
	assert.deepEqual(ended, ["second"]);
});

test("a launcher killed with SIGKILL before its ready line releases the boot queue immediately instead of stalling 65 s", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-sigkill-"));
	const script = path.join(dir, "hang-launcher.mjs");
	writeFileSync(
		script,
		`process.stderr.write("PID:" + process.pid + "\\n");
setInterval(() => {}, 10_000);
`,
	);
	const queue = createBootQueue(BOOT_SLOT_MS);
	const turns = bootTurns();
	let childPid: number | undefined;
	const conn = new Connection({
		transport: createLauncherTransport({
			queue,
			turns,
			isClosed: () => false,
			command: () => [process.execPath, script],
		}),
		onLog: (chunk) => {
			const match = /PID:(\d+)/.exec(chunk);
			if (match) childPid = Number(match[1]);
		},
	});
	try {
		const startPromise = conn.info();
		startPromise.catch(() => {});
		const deadline = Date.now() + 5_000;
		while (childPid === undefined && Date.now() < deadline) await tick();
		assert.ok(childPid !== undefined, "fake launcher reported its PID");

		const killedAt = Date.now();
		process.kill(childPid, "SIGKILL");
		await assert.rejects(() => startPromise, /signal SIGKILL/);

		const next = await Promise.race([
			queue.acquire(),
			new Promise<undefined>((resolve) => setTimeout(resolve, 2_000, undefined)),
		]);
		assert.ok(next, "next boot acquired the slot immediately after SIGKILL");
		next();
		assert.ok(
			Date.now() - killedAt < 2_000,
			`expected immediate release, waited ${Date.now() - killedAt} ms`,
		);
	} finally {
		conn.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("killing a thin wrapper with SIGKILL closes stdin so a grandchild watching stdin EOF exits and releases the boot slot", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-grandchild-"));
	const grandchild = path.join(dir, "grandchild.mjs");
	const wrapper = path.join(dir, "wrapper.mjs");
	writeFileSync(
		grandchild,
		`process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.stderr.write("CHILD_READY\\n");
setInterval(() => {}, 10_000);
`,
	);
	writeFileSync(
		wrapper,
		`import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: "inherit", detached: true });
process.stderr.write("WRAPPER_PID:" + process.pid + "\\n");
child.on("exit", (code) => process.exit(code ?? 1));
`,
	);
	const queue = createBootQueue(BOOT_SLOT_MS);
	const turns = bootTurns();
	let wrapperPid: number | undefined;
	let childReady = false;
	const conn = new Connection({
		transport: createLauncherTransport({
			queue,
			turns,
			isClosed: () => false,
			command: () => [process.execPath, wrapper],
		}),
		onLog: (chunk) => {
			const m = /WRAPPER_PID:(\d+)/.exec(chunk);
			if (m) wrapperPid = Number(m[1]);
			if (chunk.includes("CHILD_READY")) childReady = true;
		},
	});
	try {
		const startPromise = conn.info();
		startPromise.catch(() => {});
		const deadline = Date.now() + 5_000;
		while ((wrapperPid === undefined || !childReady) && Date.now() < deadline) await tick();
		assert.ok(wrapperPid !== undefined && childReady, "wrapper and grandchild started");

		const killedAt = Date.now();
		process.kill(wrapperPid, "SIGKILL");
		await assert.rejects(() => startPromise, /signal SIGKILL/);

		const next = await Promise.race([
			queue.acquire(),
			new Promise<undefined>((resolve) => setTimeout(resolve, 2_000, undefined)),
		]);
		assert.ok(next, "boot slot released promptly once grandchild received stdin EOF and exited");
		next();
		assert.ok(
			Date.now() - killedAt < 2_000,
			`expected prompt release, waited ${Date.now() - killedAt} ms`,
		);
	} finally {
		conn.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a launcher torn down before its VM is ready says it ended, so the next boot need not wait for the slot timeout", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-ended-"));
	const disk = path.join(dir, "vm", "probe.raw");
	// Held here, so the launcher is still waiting for the disk when pi-env tears it down (as after pi-env's start timeout).
	const releaseLock = await acquireDiskLock(disk);
	try {
		const child = spawn(
			process.execPath,
			[
				LAUNCHER_VM,
				...["--workspace", path.join(dir, "ws"), "--disk", disk, "--boot-id", "7"],
				...["serve", "--token", "t"],
			],
			{ stdio: ["pipe", "ignore", "pipe"] },
		);
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		// pi-env's teardown ends stdin first; an EOF that comes before the launcher listens still reaches it.
		child.stdin.end();
		const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
		assert.equal(code, 0);
		assert.ok(stderr.includes(launcherEndedLine("7")), `stderr: ${JSON.stringify(stderr)}`);
		assert.ok(!stderr.includes(launcherReadyLine("7")));
	} finally {
		releaseLock();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a sandbox whose launcher fails before its VM is ready hands its turn on at once, not after the slot timeout", async (t) => {
	try {
		assertSandboxSupported();
	} catch {
		t.skip("sandbox is not supported on this machine");
		return;
	}
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-fail-"));
	// A file where the VM disk's folder must go: the launcher cannot take the disk lock and exits before any VM.
	writeFileSync(path.join(dataDir, "state"), "");
	mkdirSync(path.join(dataDir, "ws"));
	const queue = createBootQueue(10 * 60_000);
	let released = 0;
	const sandbox = createSandboxEnv({
		botId: "fail-probe",
		dataDir,
		workspace: path.join(dataDir, "ws"),
		bootQueue: {
			acquire: async () => {
				const release = await queue.acquire();
				return () => {
					released++;
					release();
				};
			},
		},
	});
	try {
		const result = await sandbox.env.exec("echo ok", undefined, ctx);
		assert.equal(result.ok, false, "no VM, no result");
		assert.ok(released >= 1, "the turn ended with the launcher, before close()");
		const next = await Promise.race([
			queue.acquire(),
			new Promise<undefined>((resolve) => setTimeout(resolve, 2_000, undefined)),
		]);
		assert.ok(next, "the next boot got the slot without waiting");
		next();
	} finally {
		await sandbox.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("closing a sandbox that waits for its turn gives the turn back and starts no VM", async (t) => {
	try {
		assertSandboxSupported();
	} catch {
		t.skip("sandbox is not supported on this machine");
		return;
	}
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-close-"));
	let grant: () => void = () => {};
	let released = 0;
	let asked = 0;
	const sandbox = createSandboxEnv({
		botId: "close-probe",
		dataDir,
		workspace: dataDir,
		bootQueue: {
			acquire: () => {
				asked++;
				return new Promise<() => void>((resolve) => {
					grant = () => resolve(() => released++);
				});
			},
		},
	});
	try {
		const call = sandbox.env.exec("echo ok", undefined, ctx);
		await tick();
		assert.equal(asked, 1, "the call is waiting for its turn");
		await sandbox.close();
		grant(); // the turn arrives after the close
		assert.equal((await call).ok, false);
		assert.equal(released, 1, "the turn went back at once, not after the slot timeout");
		assert.equal(sandbox.running, false, "no launcher was started");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("three bots starting together all get a working VM (the VPS failed this at 30.1 s before the queue)", {
	timeout: 600_000,
	skip: process.env.PI_BOT_VM_TESTS === "1" ? false : "set PI_BOT_VM_TESTS=1",
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-bootq-vm-"));
	const real = createBootQueue();
	let holding = 0;
	let mostHolding = 0;
	const holds: number[] = [];
	const watched = {
		acquire: async () => {
			const release = await real.acquire();
			const since = performance.now();
			mostHolding = Math.max(mostHolding, ++holding);
			let done = false;
			return () => {
				if (done) return;
				done = true;
				holding--;
				holds.push(performance.now() - since);
				release();
			};
		},
	};
	const sandboxes = [0, 1, 2].map((i) =>
		createSandboxEnv({
			botId: `together-${i}`,
			dataDir,
			workspace: path.join(dataDir, `ws${i}`),
			allowHosts: [],
			bootQueue: watched,
		}),
	);
	try {
		const results = await Promise.all(sandboxes.map((s) => s.env.exec("echo ok", undefined, ctx)));
		for (const [i, result] of results.entries()) {
			assert.equal(result.ok, true, `bot ${i}: ${JSON.stringify(result)}`);
		}
		assert.equal(mostHolding, 1, "boots took turns");
		assert.equal(
			holds.length,
			sandboxes.length,
			"every boot ended its own turn, none by the slot timeout",
		);
		// A turn ended by the launcher's ready line is far shorter than the slot timeout that would end a missed line.
		for (const held of holds)
			assert.ok(held < BOOT_SLOT_MS - 5_000, `a turn lasted ${Math.round(held)} ms`);
	} finally {
		await Promise.all(sandboxes.map((s) => s.close()));
		rmSync(dataDir, { recursive: true, force: true });
	}
});
