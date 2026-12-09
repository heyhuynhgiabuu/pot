// The launcher's boot heartbeat (src/sandbox/launcher-vm.ts): newlines on stdout before the daemon's sync line keep
// pi-env's 30 s silence watchdog from cutting a slow VM boot. The first test pins that pi-env behaviour against the real
// `Connection` with a fake clock, so an upgrade that stops counting pre-sync bytes as life fails here. The last test
// boots a real VM; skipped unless PI_BOT_VM_TESTS=1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Connection } from "@earendil-works/pi-env";
import { createSandboxEnv } from "../../src/sandbox/env.ts";
import { acquireDiskLock } from "../../src/sandbox/lib.ts";

const FAKE_DAEMON = fileURLToPath(new URL("../helpers/fake-pi-env.ts", import.meta.url));
const LAUNCHER_VM = fileURLToPath(new URL("../../src/sandbox/launcher-vm.ts", import.meta.url));

/** Starts a fake daemon that answers `hello` at its 8th ping (40 s of fake time) and drives the clock until it settles. */
async function startAfter40s(heartbeat: boolean): Promise<{ ok: boolean; message: string }> {
	let pings = 0;
	const connection = new Connection({
		command: [
			process.execPath,
			FAKE_DAEMON,
			...(heartbeat ? ["--heartbeat"] : []),
			...["--ready-after", "8"],
		],
		onLog: (text) => {
			pings += text.split("\n").filter((line) => line.startsWith("ping ")).length;
		},
	});
	mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	try {
		let outcome: { ok: boolean; message: string } | undefined;
		connection.info().then(
			(info) => {
				outcome = { ok: true, message: `protocol ${info.protocol}` };
			},
			(error: Error) => {
				outcome = { ok: false, message: error.message };
			},
		);
		for (let tick = 1; tick <= 8 && outcome === undefined; tick++) {
			mock.timers.tick(5_000);
			// Real I/O: wait (on setImmediate, which is not mocked) for the daemon to handle this ping and, for a while
			// after, for its stdout bytes, which it writes before its stderr line.
			const deadline = performance.now() + 5_000;
			while (pings < tick && outcome === undefined) {
				assert.ok(
					performance.now() < deadline,
					`pi-env sent no ping ${tick} after 5 s of fake time`,
				);
				await new Promise((r) => setImmediate(r));
			}
			for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
		}
		const deadline = performance.now() + 5_000;
		while (outcome === undefined) {
			assert.ok(performance.now() < deadline, "the start did not settle after 40 s of fake time");
			await new Promise((r) => setImmediate(r));
		}
		return outcome;
	} finally {
		mock.timers.reset();
		connection.close();
	}
}

test("pi-env counts newlines before the sync line as life, so a start may pass 30 s of silence", async () => {
	assert.deepEqual(await startAfter40s(true), { ok: true, message: "protocol 1" });
});

test("without the newlines the same 40 s start is cut by pi-env's 30 s watchdog (the control)", async () => {
	const outcome = await startAfter40s(false);
	assert.equal(outcome.ok, false);
	assert.match(outcome.message, /timed out/);
});

test("the launcher writes only newlines to stdout while it waits: one at once, then one every 5 s", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-heartbeat-"));
	const disk = path.join(dir, "vm", "probe.raw");
	// Held here, so the launcher waits for the disk and never boots a VM.
	const releaseLock = await acquireDiskLock(disk);
	try {
		const child = spawn(
			process.execPath,
			[
				LAUNCHER_VM,
				...["--workspace", path.join(dir, "ws"), "--disk", disk, "--boot-id", "1"],
				...["serve", "--token", "t"],
			],
			{ stdio: ["pipe", "pipe", "ignore"] },
		);
		// Listened for at once: a launcher that exits early must fail the test below, not leave it waiting for `close`.
		const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
		const started = performance.now();
		let stdout = "";
		const arrivals: number[] = [];
		const second = new Promise<void>((resolve) => {
			child.stdout.setEncoding("utf8").on("data", (text: string) => {
				stdout += text;
				for (const _ of text.matchAll(/\n/g)) arrivals.push(performance.now() - started);
				if (arrivals.length >= 2) resolve();
			});
		});
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([
			second,
			closed,
			new Promise((resolve) => {
				timer = setTimeout(resolve, 9_000);
			}),
		]);
		clearTimeout(timer);
		child.stdin.end();
		const code = await closed;
		const [first = Number.NaN, next = Number.NaN] = arrivals;
		assert.ok(
			first < 3_000,
			`the first newline comes at once, not after the interval: ${first} ms`,
		);
		assert.ok(next > 3_000 && next < 9_000, `a second newline follows on the interval: ${next} ms`);
		assert.equal(code, 0);
		assert.match(stdout, /^\n+$/, `stdout: ${JSON.stringify(stdout)}`);
	} finally {
		releaseLock();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the heartbeat stops before the daemon's output: a session outlives two heartbeat intervals in the same VM", {
	skip: process.env.PI_BOT_VM_TESTS === "1" ? false : "set PI_BOT_VM_TESTS=1",
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-heartbeat-vm-"));
	const sandbox = createSandboxEnv({
		botId: "heartbeat",
		dataDir,
		workspace: path.join(dataDir, "ws"),
		allowHosts: [],
	});
	try {
		assert.deepEqual(await sandbox.env.exec("echo x > /tmp/mark", undefined, ctx), {
			ok: true,
			value: { exitCode: 0 },
		});
		await new Promise((resolve) => setTimeout(resolve, 11_000));
		// A newline after the sync line breaks a frame and pi-env quietly starts a new VM, whose /tmp is empty.
		assert.deepEqual(await sandbox.env.exec("test -f /tmp/mark", undefined, ctx), {
			ok: true,
			value: { exitCode: 0 },
		});
	} finally {
		await sandbox.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
