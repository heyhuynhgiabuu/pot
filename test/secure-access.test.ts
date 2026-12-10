// Secure access S2, the core module and the server's keep-fresh (docs/secure-access-design.md §3): the Tailscale name is
// held only while the state is `on` and cleared by every other state (compared whole and lowercased, as the allow-list
// asks); the held state is what every call answers; the server reads at once and again on its timer, which is cleared by
// stop and never keeps the process up; a read that throws is one fixed line, never a crash; nothing to read, nothing runs.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { createSecureAccess } from "../src/core/secure-access.ts";
import type { Runner } from "../src/core/tailscale.ts";
import { keepSecureAccessFresh, SECURE_ACCESS_REFRESH_MS } from "../src/server.ts";
import { loadWebConfig } from "../src/web/config.ts";
import * as F from "./helpers/tailscale-fixtures.ts";

/** A runner that answers like a healthy Tailscale whose Serve configuration is whatever `serve` holds now, or throws.
 * `deps.now` is S1's read clock, advanced 2 s by every look: each read in these tests is fresh, never a reused one. */
function recorder() {
	const seen: string[][] = [];
	let serve: unknown = F.OFF;
	let failing = false;
	let clock = 0;
	const runner: Runner = async (_file, argv) => {
		seen.push([...argv]);
		if (failing) throw new Error("boom");
		return {
			kind: "ran",
			exit: 0,
			stdout: JSON.stringify(argv[0] === "status" ? F.RUNNING : serve),
			stderr: "",
		};
	};
	return {
		seen,
		deps: { port: 8787, runner, binaryPath: "/fake/tailscale", now: () => (clock += 2000) },
		serve: (next: unknown) => {
			serve = next;
		},
		fail: (on = true) => {
			failing = on;
		},
	};
}

/** Polls `condition` every 5 ms until it holds or `ms` passes. */
async function within(ms: number, condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test("has: the Tailscale name only while the state is on; every other read clears it; whole and lowercased", async () => {
	const r = recorder();
	const access = createSecureAccess(r.deps);
	assert.equal(access.has(F.NAME), false, "before the first read");
	assert.equal(access.has(""), false);
	const cases: Array<[unknown, unknown]> = [
		[F.OFF, { state: "ready-off", canTurnOff: false }],
		[F.ON, { state: "on", address: `https://${F.NAME}`, canTurnOff: true }],
		[F.EXPOSED, { state: "exposed", address: `https://${F.NAME}`, canTurnOff: true }],
		[F.API_EXPOSED, { state: "exposed", address: `https://${F.NAME}`, canTurnOff: false }],
		[F.OTHER_APP, { state: "address-in-use", canTurnOff: false }],
		[F.ON, { state: "on", address: `https://${F.NAME}`, canTurnOff: true }],
		[F.OFF, { state: "ready-off", canTurnOff: false }],
	];
	for (const [serve, expected] of cases) {
		r.serve(serve);
		assert.deepEqual(await access.refresh(), expected);
		assert.equal(
			access.has(F.NAME),
			(expected as { state: string }).state === "on",
			JSON.stringify(expected),
		);
		assert.equal(access.has(F.NAME.toUpperCase()), false, "the name is not re-cased for anyone");
		assert.equal(access.has(`${F.NAME}:443`), false, "a port is not part of the name");
		assert.equal(access.has(""), false);
	}
	assert.deepEqual(
		await access.state(),
		{ state: "ready-off", canTurnOff: false },
		"the held state is answered without a read",
	);
	assert.equal(r.seen.length, cases.length * 2);
});

test("PI_BOT_TAILSCALE_PATH: an absolute path to a regular file this user can run, or the server refuses to start", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-tailscale-path-"));
	try {
		const program = path.join(dir, "tailscale");
		writeFileSync(program, "");
		chmodSync(program, 0o755);
		mkdirSync(path.join(dir, "a-directory"));
		assert.equal(loadWebConfig({}).tailscalePath, undefined, "unset");
		assert.equal(loadWebConfig({ PI_BOT_TAILSCALE_PATH: "  " }).tailscalePath, undefined, "blank");
		assert.equal(loadWebConfig({ PI_BOT_TAILSCALE_PATH: ` ${program} ` }).tailscalePath, program);
		assert.throws(
			() => loadWebConfig({ PI_BOT_TAILSCALE_PATH: "tailscale" }),
			/PI_BOT_TAILSCALE_PATH must be an absolute path, got "tailscale"/,
			"relative: it would run whatever sits at that spot in the working directory",
		);
		for (const [label, value] of [
			["a directory", dir],
			["nothing there", path.join(dir, "missing")],
		] as const)
			assert.throws(
				() => loadWebConfig({ PI_BOT_TAILSCALE_PATH: value }),
				/PI_BOT_TAILSCALE_PATH must be a program this user can run/,
				label,
			);
		chmodSync(program, 0o644);
		assert.throws(
			() => loadWebConfig({ PI_BOT_TAILSCALE_PATH: program }),
			/PI_BOT_TAILSCALE_PATH must be a program this user can run/,
			"a regular file without the execute bit",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("keepSecureAccessFresh: a read at once and one per tick, none after stop; five minutes by default", async () => {
	assert.equal(SECURE_ACCESS_REFRESH_MS, 5 * 60_000);
	const r = recorder();
	const access = createSecureAccess(r.deps);
	const stop = keepSecureAccessFresh(access, 20);
	try {
		await within(5000, () => r.seen.length >= 8, "four reads");
		assert.equal(r.seen.length % 2, 0, "each read is both commands");
	} finally {
		stop();
	}
	const atStop = r.seen.length;
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(r.seen.length, atStop, "no read after stop");
});

test("a read or a change that throws holds error, so the name goes; the caller still sees the failure", async () => {
	const r = recorder();
	const access = createSecureAccess(r.deps);
	const onAgain = async () => {
		r.fail(false);
		r.serve(F.ON);
		await access.refresh();
		assert.equal(access.has(F.NAME), true);
		r.fail();
	};
	r.serve(F.ON);
	await access.refresh();
	assert.equal(access.has(F.NAME), true);
	r.fail();
	await assert.rejects(access.refresh(), /boom/);
	assert.equal(access.has(F.NAME), false, "a failed read drops the name");
	const reads = r.seen.length;
	assert.deepEqual(await access.state(), { state: "error", canTurnOff: false }, "error is held");
	assert.equal(r.seen.length, reads, "and answering it needs no read");
	// The same for a change that throws: nothing is known about Serve then either.
	await onAgain();
	await assert.rejects(access.turnOff(), /boom/);
	assert.equal(access.has(F.NAME), false, "after a turn-off that threw");
	await onAgain();
	await assert.rejects(access.turnOn(), /boom/);
	assert.equal(access.has(F.NAME), false, "after a turn-on that threw");
});

test("keepSecureAccessFresh: a read that throws is one fixed line and the timer goes on; with nothing to read nothing runs", async () => {
	const said: string[] = [];
	const spy = mock.method(console, "error", (line: string) => {
		said.push(line);
	});
	try {
		const r = recorder();
		r.fail();
		const access = createSecureAccess(r.deps);
		const stop = keepSecureAccessFresh(access, 10);
		try {
			await within(5000, () => said.length >= 2, "two reports");
		} finally {
			stop();
		}
		assert.deepEqual(
			[...new Set(said)],
			["pi-bot: secure access: could not read the Tailscale state"],
		);
		const none = recorder();
		keepSecureAccessFresh(undefined, 10)();
		assert.deepEqual(none.seen, []);
	} finally {
		spy.mock.restore();
	}
});

test("createSecureAccess: onChange fires on state updates and a throwing listener does not corrupt held state", async () => {
	const r = recorder();
	const seen: Array<{ state: string; address?: string }> = [];
	let shouldThrow = false;
	const access = createSecureAccess({
		...r.deps,
		onChange: (reply) => {
			seen.push({ state: reply.state, address: reply.address });
			if (shouldThrow) throw new Error("listener boom");
		},
	});

	r.serve(F.OFF);
	await access.state();
	assert.deepEqual(seen.at(-1), { state: "ready-off", address: undefined });

	shouldThrow = true;
	r.serve(F.ON);
	await access.refresh();
	assert.equal(access.has(F.NAME), true, "throwing onChange keeps held Tailscale name");
	assert.deepEqual(seen.at(-1), { state: "on", address: `https://${F.NAME}` });
});

test("createSecureAccess.poll: 1-strike grace for transient sleep-wake failure, 0 grace for exposed/ready-off, and keepSecureAccessFresh retries", async () => {
	const r = recorder();
	const access = createSecureAccess(r.deps);
	assert.ok(access.poll);

	// Establish `on` state
	r.serve(F.ON);
	await access.refresh();
	assert.equal(access.has(F.NAME), true);

	// 1st transient failure (error while macOS wakes): keeps `has()` and asks for retry
	r.serve("not-json");
	const first = await access.poll();
	assert.equal(first.retry, true);
	assert.equal(first.droppedFromOn, false);
	assert.equal(access.has(F.NAME), true, "1st transient failure keeps Tailscale name");

	// Recovers on retry -> stays `on` with zero lockout
	r.serve(F.ON);
	const recovered = await access.poll();
	assert.equal(recovered.retry, false);
	assert.equal(recovered.reply.state, "on");
	assert.equal(access.has(F.NAME), true);

	// 2 consecutive transient failures -> drops `has()` fail-closed on 2nd poll and signals droppedFromOn
	r.serve("not-json");
	assert.equal((await access.poll()).retry, true);
	assert.equal(access.has(F.NAME), true);
	const second = await access.poll();
	assert.equal(second.retry, false);
	assert.equal(second.droppedFromOn, true);
	assert.equal(second.reply.state, "error");
	assert.equal(access.has(F.NAME), false, "2nd consecutive transient failure drops name");

	// Authoritative `exposed` (Funnel) or `ready-off` drops `has()` on the 1st poll (zero grace!)
	r.serve(F.ON);
	await access.refresh();
	assert.equal(access.has(F.NAME), true);
	r.serve(F.EXPOSED);
	const exposed = await access.poll();
	assert.equal(exposed.retry, false);
	assert.equal(exposed.reply.state, "exposed");
	assert.equal(access.has(F.NAME), false, "Funnel drops immediately with zero grace");

	// keepSecureAccessFresh schedules fast retry when poll() returns retry: true
	let polls = 0;
	const mockAccess = {
		has: () => true,
		state: async () => ({ state: "on" as const, address: `https://${F.NAME}`, canTurnOff: true }),
		refresh: async () => ({ state: "on" as const, address: `https://${F.NAME}`, canTurnOff: true }),
		poll: async () => {
			polls += 1;
			return {
				reply: { state: "on" as const, address: `https://${F.NAME}`, canTurnOff: true },
				retry: polls === 1,
				droppedFromOn: false,
			};
		},
		turnOn: async () => ({ state: "on" as const, address: `https://${F.NAME}`, canTurnOff: true }),
		turnOff: async () => ({ state: "ready-off" as const, canTurnOff: false }),
	};
	const stop = keepSecureAccessFresh(mockAccess, 60_000, 20);
	try {
		await within(2000, () => polls >= 2, "fast retry after transient poll");
		assert.equal(polls, 2);
	} finally {
		stop();
	}
});
