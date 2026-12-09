// Secure access S1 (src/core/tailscale.ts) against a fake Tailscale binary (test/helpers/fake-tailscale.mjs) through the
// real execFile runner: every state of the design from its fixture, the exact argv of a read, a turn-on and a turn-off,
// nothing but those four argv anywhere in this file, a hung or oversized CLI answered with `error` (the hung child killed),
// a device name with shell metacharacters kept out of argv, a turn-on refused outside `ready-off` without running
// `serve`, success only once the handler reads back, and another app's handler left alone. Environment and discovery
// rules use an injected runner.
import assert from "node:assert/strict";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, type TestContext, test } from "node:test";
import {
	createTailscale,
	execFileRunner,
	type Runner,
	type TailscaleResult,
} from "../src/core/tailscale.ts";
import * as F from "./helpers/tailscale-fixtures.ts";

const FAKE_SOURCE = readFileSync(
	path.join(import.meta.dirname, "helpers", "fake-tailscale.mjs"),
	"utf8",
);
const STATUS = ["status", "--json"];
const SERVE_STATUS = ["serve", "status", "--json"];
const TURN_ON = ["serve", "--bg", "--yes", "--https=443", "--set-path=/", "http://127.0.0.1:8787"];
const TURN_OFF = ["serve", "--https=443", "--set-path=/", "--yes", "off"];
const READS = [STATUS, SERVE_STATUS];
const MAC_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const ON: TailscaleResult = { state: "on", address: `https://${F.NAME}`, canTurnOff: true };
/** Funnel on with pi-bot's own `/` mount served: Turn off would remove it, so it says so. */
const EXPOSED_OURS: TailscaleResult = {
	state: "exposed",
	address: `https://${F.NAME}`,
	canTurnOff: true,
};
const print = (value: unknown) => `@print ${JSON.stringify(value)}`;
/** A fixture is printed; a string that already is a reply directive ("@exit 1 ...") is queued as is. */
const line = (value: unknown) =>
	typeof value === "string" && value.startsWith("@") ? value : print(value);
/** macOS adds __CF_USER_TEXT_ENCODING to every process it launches; it is the OS, not pi-bot's environment. */
const passedEnv = (run: Run) => run.env.filter((key) => !key.startsWith("__CF_"));

type Run = { argv: string[]; pid: number; env: string[] };

/** Every argv every fake or recorder in this file saw; the last test checks there is no fifth kind. */
const everyArgv: string[][] = [];

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-tailscale-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** PATH for the rest of the test, restored after it. */
function usePath(t: TestContext, value: string): void {
	const saved = process.env.PATH;
	process.env.PATH = value;
	t.after(() => {
		if (saved === undefined) delete process.env.PATH;
		else process.env.PATH = saved;
	});
}

/** A fake binary in a temp dir (the shebang names this Node, so PATH may hold anything). */
function fakeBinary(dir: string, name = "tailscale"): string {
	const binary = path.join(dir, name);
	writeFileSync(binary, FAKE_SOURCE.replace(/^#!.*\n/, `#!${process.execPath}\n`));
	chmodSync(binary, 0o755);
	return binary;
}

/** Queue and log for a fake binary that a test moves around: the same files `fake` keeps in its own dir. */
const queue = (dir: string, ...lines: string[]) =>
	appendFileSync(path.join(dir, "replies.jsonl"), `${lines.join("\n")}\n`);
function argvIn(dir: string): string[][] {
	const log = path.join(dir, "argv.log");
	return existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => (JSON.parse(line) as Run).argv)
		: [];
}
/** Kills a fake that may still be hanging (a failed test must not leave it behind). */
function killPidIn(dir: string): void {
	try {
		process.kill(Number(readFileSync(path.join(dir, "pid"), "utf8")), "SIGKILL");
	} catch {
		// no pid file, or already gone
	}
}

/** The real runner with `ms` for the one `serve` write that hangs and the normal long deadline for every read: on a
 * loaded machine a read must not turn into a timeout (that would be `not-running`, another scenario). */
function writeDeadline(ms: number): Runner {
	return (file, args, env) =>
		execFileRunner(args[0] === "serve" && args[1] !== "status" ? ms : 10_000)(file, args, env);
}

/** A fake Tailscale plus the module over it: queue what the next runs answer, then read what ran. `clock` drives the cache. */
function fake(t: TestContext, platform: NodeJS.Platform = "darwin", runner?: Runner) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-tailscale-"));
	const binary = fakeBinary(dir);
	const repliesFile = path.join(dir, "replies.jsonl");
	const log = path.join(dir, "argv.log");
	const runs = (): Run[] =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Run)
			: [];
	t.after(() => {
		everyArgv.push(...runs().map((run) => run.argv));
		rmSync(dir, { recursive: true, force: true });
	});
	const clock = { now: 0 };
	const tailscale = createTailscale({
		binaryPath: binary,
		platform,
		now: () => clock.now,
		runner,
	});
	return {
		dir,
		runs,
		argv: () => runs().map((run) => run.argv),
		tailscale,
		clock,
		/** Queue the answers of the next runs, in order (test/helpers/fake-tailscale.mjs). */
		reply(...lines: string[]) {
			appendFileSync(repliesFile, `${lines.join("\n")}\n`);
		},
	};
}

/** An injected runner that records file, argv and env, answers like a healthy Tailscale, and notices overlapping calls. */
function recorder() {
	const seen: Array<{ file: string; argv: string[]; env: Record<string, string> }> = [];
	let inFlight = 0;
	let overlaps = 0;
	const runner: Runner = async (file, argv, env) => {
		seen.push({ file, argv: [...argv], env: { ...env } });
		everyArgv.push([...argv]);
		inFlight += 1;
		if (inFlight > 1) overlaps += 1;
		await new Promise<void>((resolve) => setImmediate(resolve));
		inFlight -= 1;
		return {
			kind: "ran",
			exit: 0,
			stdout: JSON.stringify(argv[0] === "status" ? F.RUNNING : F.OFF),
			stderr: "",
		};
	};
	return { runner, seen, overlaps: () => overlaps };
}

async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 100; i += 1) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
}

test("state: each fixture pair is one state, in the order the design checks them; canTurnOff only where Turn off has something to remove", async (t) => {
	const f = fake(t);
	const cases: Array<[unknown, unknown, TailscaleResult]> = [
		[F.SIGNED_OUT, F.OFF, { state: "signed-out" }],
		[F.NO_STATE, F.OFF, { state: "signed-out" }],
		[F.NEEDS_APPROVAL, F.OFF, { state: "needs-approval" }],
		[F.PAUSED, F.OFF, { state: "paused" }],
		[F.STARTING, F.OFF, { state: "not-running" }],
		[F.TOO_OLD, F.ON, { state: "too-old" }],
		[F.VERSION_1_9_3, F.ON, { state: "too-old" }],
		[F.VERSION_1_100, F.OFF, { state: "ready-off" }],
		[F.VERSION_1_52, F.ON, ON],
		[F.DEV_VERSION, F.ON, ON],
		[F.HTTPS_OFF, F.OFF, { state: "https-off" }],
		[F.MAGIC_DNS_OFF, F.OFF, { state: "https-off" }],
		[F.UNKNOWN_STATE, F.OFF, { state: "error" }],
		[F.RUNNING, F.OTHER_APP, { state: "address-in-use" }],
		[F.RUNNING, F.OTHER_PORT, { state: "address-in-use" }],
		[F.RUNNING, F.A_TEXT_HANDLER, { state: "address-in-use" }],
		[F.RUNNING, F.OFF, { state: "ready-off" }],
		[F.RUNNING, null, { state: "ready-off" }],
		[F.RUNNING, F.OTHER_HOST, { state: "ready-off" }],
		[F.RUNNING, F.HANDLER_WITHOUT_TCP, { state: "ready-off" }],
		[F.RUNNING, F.API_ONLY, { state: "ready-off" }],
		[F.RUNNING, F.FOREGROUND_ON_443, { state: "address-in-use" }],
		[F.RUNNING, F.FOREGROUND_FORWARD_ON_443, { state: "address-in-use" }],
		[F.RUNNING, F.FOREGROUND_ON_8443, { state: "ready-off" }],
		// The private rest of a real status (names, peers, sign-in URL) changes nothing and never leaves the module.
		[{ ...F.RUNNING, ...F.PRIVATE }, F.ON, ON],
		[F.RUNNING, F.UPPER_CASE_KEY, ON],
		[F.RUNNING, F.TWO_OUR_HANDLERS, ON],
		[F.RUNNING, F.EXPOSED, EXPOSED_OURS],
		// Under Funnel with only a leftover, another app's mount or nothing at the root, Turn off has nothing to remove.
		[F.RUNNING, F.API_EXPOSED, { state: "exposed", address: `https://${F.NAME}` }],
		[F.RUNNING, F.FOREIGN_EXPOSED, { state: "exposed", address: `https://${F.NAME}` }],
		[F.RUNNING, F.NOTHING_EXPOSED, { state: "exposed", address: `https://${F.NAME}` }],
	];
	for (const [status, serve, expected] of cases) {
		f.clock.now += 2000;
		f.reply(line(status), line(serve));
		assert.deepEqual(await f.tailscale.state(8787), expected, JSON.stringify(expected));
	}
});

test("state: a stopped or unreadable Tailscale is not-running or error; no binary at all is not-installed", async (t) => {
	const f = fake(t);
	f.reply("@exit 1 failed to connect to local tailscaled service", "@ok");
	assert.deepEqual(await f.tailscale.state(8787), { state: "not-running" });
	f.clock.now += 2000;
	f.reply("@ok", "@ok");
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" }, "empty status");
	f.clock.now += 2000;
	f.reply(print({ BackendState: "Running" }), "@ok");
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" }, "status without a version");
	f.clock.now += 2000;
	f.reply("@print {not json", "@ok");
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" }, "status is not JSON");
	f.clock.now += 2000;
	f.reply(print(F.RUNNING), "@print [1, 2]");
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" }, "serve status is a list");
	f.clock.now += 2000;
	f.reply(print(F.RUNNING), "@exit 1 permission denied");
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" }, "serve status refused");

	usePath(t, tempDir(t));
	// No candidates: a Tailscale installed on the test machine must not be found, or run.
	const absent = createTailscale({ platform: "linux", candidates: [] });
	assert.deepEqual(await absent.state(8787), { state: "not-installed" });
	assert.deepEqual(await absent.turnOn(8787), { state: "not-installed" });
	assert.deepEqual(await absent.turnOff(8787), { state: "not-installed" });
});

test("execFileRunner: a program that cannot start is a failed run, never a rejection: a missing one is not-found, a file that is no program is not-executable", async (t) => {
	const run = execFileRunner(5000);
	assert.deepEqual(await run("/nowhere/no-such-tailscale", STATUS, {}), {
		kind: "failed",
		failure: "not-found",
		stderr: "",
	});
	// A path containing a NUL byte makes Node's execFile throw synchronously on every platform (ERR_INVALID_ARG_VALUE),
	// pinning the runner's sync-throw catch on Linux CI as well as macOS.
	assert.deepEqual(await run("/nowhere/\0tailscale", STATUS, {}), {
		kind: "failed",
		failure: "other",
		stderr: "",
	});
	// An executable file that is not a program (ENOEXEC): Node throws that out of execFile itself instead of handing it to
	// the callback, so without the runner's catch this would reject.
	const empty = path.join(tempDir(t), "tailscale");
	writeFileSync(empty, "");
	chmodSync(empty, 0o755);
	// Linux's execvp hands an empty executable to /bin/sh, which runs it and exits 0, so only macOS reports ENOEXEC. What
	// holds everywhere is that the call settles with a result.
	const result = await run(empty, STATUS, {});
	if (process.platform === "darwin") {
		assert.deepEqual(result, { kind: "failed", failure: "not-executable", stderr: "" });
	} else {
		assert.ok(result.kind === "ran" || result.kind === "failed");
	}
});

test("argv: a read, a turn-on and a turn-off run exactly these, and nothing else", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await f.tailscale.state(8787), { state: "ready-off" });
	assert.deepEqual(f.argv(), READS);

	f.reply(print(F.RUNNING), print(F.OFF), "@ok", print(F.ON));
	assert.deepEqual(await f.tailscale.turnOn(8787), ON);
	assert.deepEqual(f.argv(), [...READS, ...READS, TURN_ON, SERVE_STATUS]);

	f.reply(print(F.RUNNING), print(F.ON), "@ok", print(F.OFF));
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "ready-off" });
	assert.deepEqual(f.argv(), [
		...READS,
		...READS,
		TURN_ON,
		SERVE_STATUS,
		...READS,
		TURN_OFF,
		SERVE_STATUS,
	]);
});

test("environment: the binary gets PATH and HOME only; the Mac app binary also gets TAILSCALE_BE_CLI=1", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.OFF));
	await f.tailscale.state(8787);
	assert.deepEqual(f.runs().map(passedEnv), [
		["HOME", "PATH"],
		["HOME", "PATH"],
	]);

	const base = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
	const homebrew = recorder();
	await createTailscale({
		runner: homebrew.runner,
		binaryPath: "/opt/homebrew/bin/tailscale",
	}).state(8787);
	assert.deepEqual(homebrew.seen[0].env, base);
	const macApp = recorder();
	await createTailscale({ runner: macApp.runner, binaryPath: MAC_APP }).state(8787);
	assert.deepEqual(macApp.seen[0].env, { ...base, TAILSCALE_BE_CLI: "1" });
	// Only where the app is installed: a dangling link cannot be resolved, and CI has no Tailscale.
	if (existsSync(MAC_APP)) {
		const link = path.join(tempDir(t), "tailscale");
		symlinkSync(MAC_APP, link);
		const viaLink = recorder();
		await createTailscale({ runner: viaLink.runner, binaryPath: link }).state(8787);
		assert.deepEqual(
			viaLink.seen[0].env,
			{ ...base, TAILSCALE_BE_CLI: "1" },
			"a symlink to the app binary",
		);
	}
});

test("discovery: the injected path, else the candidate list, else PATH; then the same binary every time", async (t) => {
	const injected = recorder();
	await createTailscale({ runner: injected.runner, binaryPath: "/elsewhere/tailscale" }).state(
		8787,
	);
	assert.equal(injected.seen[0].file, "/elsewhere/tailscale");

	// A different program sits on PATH as well, so which one is picked shows the order: the candidate wins, wherever it is.
	const onPath = tempDir(t);
	const pathBinary = fakeBinary(onPath);
	usePath(t, onPath);
	const listed = fakeBinary(tempDir(t));
	assert.notEqual(listed, pathBinary);
	const candidates = recorder();
	await createTailscale({
		runner: candidates.runner,
		candidates: ["/nowhere/tailscale", listed],
	}).state(8787);
	assert.deepEqual(
		candidates.seen.map((run) => run.file),
		[listed, listed],
		"the first candidate that exists, before PATH",
	);

	// With no candidate at all (the platform's list replaced by an empty one), PATH is what is used.
	const viaPath = recorder();
	await createTailscale({ runner: viaPath.runner, platform: "linux", candidates: [] }).state(8787);
	assert.deepEqual(
		viaPath.seen.map((run) => run.file),
		[pathBinary, pathBinary],
		"PATH",
	);
});

test("discovery: only an absolute path to a regular file counts, for PATH and for the injected path", async (t) => {
	const dir = tempDir(t);
	fakeBinary(dir);
	// A relative PATH entry would run whatever sits at that spot in the working directory at run time.
	const rel = path.relative(process.cwd(), dir);
	usePath(t, `${rel}:./${rel}`);
	assert.deepEqual(
		await createTailscale({ platform: "linux", candidates: [] }).state(8787),
		{ state: "not-installed" },
		"relative PATH entries",
	);

	const withDirectory = tempDir(t);
	mkdirSync(path.join(withDirectory, "tailscale"));
	process.env.PATH = withDirectory;
	const directory = recorder();
	assert.deepEqual(
		await createTailscale({ runner: directory.runner, platform: "linux", candidates: [] }).state(
			8787,
		),
		{ state: "not-installed" },
		"a directory named tailscale",
	);
	assert.equal(directory.seen.length, 0, "it is not a program");

	const injected = recorder();
	assert.deepEqual(
		await createTailscale({ runner: injected.runner, binaryPath: "tailscale" }).state(8787),
		{ state: "not-installed" },
		"a relative injected path",
	);
	assert.equal(injected.seen.length, 0);
});

test("a moved install, or one that lost its permission, is found again without a restart", async (t) => {
	const old = mkdtempSync(path.join(os.tmpdir(), "pibot-tailscale-"));
	const home = mkdtempSync(path.join(os.tmpdir(), "pibot-tailscale-"));
	const moved = path.join(home, "moved");
	t.after(() => {
		everyArgv.push(...argvIn(moved));
		rmSync(old, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	});
	fakeBinary(old);
	usePath(t, old);
	const clock = { now: 0 };
	// linux for the name `tailscale`; no candidates, so nothing installed on this machine can be picked up instead.
	const tailscale = createTailscale({
		platform: "linux",
		candidates: [],
		now: () => clock.now,
	});
	queue(old, print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await tailscale.state(8787), { state: "ready-off" });

	renameSync(old, moved);
	process.env.PATH = moved;
	clock.now += 2000;
	queue(moved, print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await tailscale.state(8787), { state: "ready-off" }, "found at the new place");

	chmodSync(path.join(moved, "tailscale"), 0o644);
	clock.now += 2000;
	assert.deepEqual(await tailscale.state(8787), { state: "error" }, "it cannot be started");
	chmodSync(path.join(moved, "tailscale"), 0o755);
	clock.now += 2000;
	queue(moved, print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await tailscale.state(8787), { state: "ready-off" }, "permission back");
	assert.deepEqual(argvIn(moved), [...READS, ...READS, ...READS]);
});

test("a hung CLI: error once the deadline passes (300 ms here, 10 s by default), and the child is killed", async (t) => {
	const f = fake(t, "darwin", writeDeadline(300));
	f.reply(print(F.RUNNING), print(F.OFF), "@hang");
	const started = Date.now();
	assert.deepEqual(await f.tailscale.turnOn(8787), { state: "error" });
	assert.ok(Date.now() - started < 8000, "did not sit out the 10 s default");
	const pid = Number(readFileSync(path.join(f.dir, "pid"), "utf8"));
	assert.ok(await gone(pid), "child killed");
});

test("a child that ignores SIGTERM still ends the run in error at the deadline, and the next call works", {
	timeout: 8000,
}, async (t) => {
	let dir = "";
	t.after(() => killPidIn(dir));
	const f = fake(t, "darwin", writeDeadline(300));
	dir = f.dir;
	f.reply(print(F.RUNNING), print(F.OFF), "@stubborn");
	const started = Date.now();
	assert.deepEqual(await f.tailscale.turnOn(8787), { state: "error" });
	assert.ok(Date.now() - started < 8000, "ended by the deadline, not by the child");
	const pid = Number(readFileSync(path.join(f.dir, "pid"), "utf8"));
	assert.ok(await gone(pid), "child killed");
	f.clock.now += 2000;
	f.reply(print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await f.tailscale.state(8787), { state: "ready-off" }, "the queue moves on");
});

test("an oversized answer: error", async (t) => {
	const f = fake(t);
	f.reply("@big");
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" });
});

test("a device name with shell metacharacters is refused as error and never reaches argv", async (t) => {
	const f = fake(t);
	f.reply(print(F.METACHAR_STATUS), print(F.METACHAR_ON));
	assert.deepEqual(await f.tailscale.state(8787), { state: "error" });
	f.reply(print(F.METACHAR_STATUS), print(F.METACHAR_ON));
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "error" }, "nothing to turn off");
	assert.deepEqual(f.argv(), [...READS, ...READS]);
	assert.ok(!JSON.stringify(f.argv()).includes("evil"), "the name is in no argv");
});

test("a device name that is not a plain name is error, however Serve answers", async (t) => {
	const f = fake(t);
	const cases: Array<[string, unknown, unknown]> = [
		["markup and path characters", F.SCRIPT_NAME_STATUS, F.SCRIPT_NAME_ON],
		["empty", F.EMPTY_NAME_STATUS, F.ON],
		["spaces", F.SPACED_NAME_STATUS, F.SPACED_NAME_ON],
	];
	for (const [label, status, serve] of cases) {
		f.clock.now += 2000;
		f.reply(print(status), print(serve));
		assert.deepEqual(await f.tailscale.state(8787), { state: "error" }, label);
	}
});

test("a foreground session holding port 443 owns it: address-in-use, and nothing runs", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.FOREGROUND_ON_443));
	assert.deepEqual(await f.tailscale.state(8787), { state: "address-in-use" });
	f.reply(print(F.RUNNING), print(F.FOREGROUND_ON_443));
	assert.deepEqual(await f.tailscale.turnOn(8787), { state: "address-in-use" });
	f.reply(print(F.RUNNING), print(F.FOREGROUND_ON_443));
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "address-in-use" });
	assert.deepEqual(f.argv(), [...READS, ...READS, ...READS]);
});

test("turn on: refused outside ready-off, and `serve` never runs", async (t) => {
	const f = fake(t);
	const cases: Array<[unknown, unknown, TailscaleResult]> = [
		["@exit 1 failed to connect", "@ok", { state: "not-running" }],
		[F.SIGNED_OUT, F.OFF, { state: "signed-out" }],
		[F.NEEDS_APPROVAL, F.OFF, { state: "needs-approval" }],
		[F.PAUSED, F.OFF, { state: "paused" }],
		[F.TOO_OLD, F.OFF, { state: "too-old" }],
		[F.HTTPS_OFF, F.OFF, { state: "https-off" }],
		[F.RUNNING, F.OTHER_APP, { state: "address-in-use" }],
		[F.RUNNING, F.FOREGROUND_ON_443, { state: "address-in-use" }],
		[F.RUNNING, F.ON, ON],
		[F.RUNNING, F.EXPOSED, EXPOSED_OURS],
		[F.RUNNING, "@print not json", { state: "error" }],
	];
	for (const [status, serve, expected] of cases) {
		f.reply(line(status), line(serve));
		assert.deepEqual(await f.tailscale.turnOn(8787), expected);
	}
	assert.deepEqual(
		f.argv(),
		cases.flatMap(() => READS),
	);
});

test("turn off leaves `/api` behind: the read-back is off, and Turn on recreates `/` without touching `/api`", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.TWO_OUR_HANDLERS), "@ok", print(F.API_ONLY));
	assert.deepEqual(
		await f.tailscale.turnOff(8787),
		{ state: "ready-off" },
		"the root mount is gone",
	);
	f.clock.now += 2000;
	f.reply(print(F.RUNNING), print(F.API_ONLY));
	assert.deepEqual(await f.tailscale.state(8787), { state: "ready-off" }, "and it stays off");
	f.reply(print(F.RUNNING), print(F.API_ONLY), "@ok", print(F.TWO_OUR_HANDLERS));
	assert.deepEqual(await f.tailscale.turnOn(8787), ON, "the root mount is back");
	// Each command names `/` alone: what Tailscale does with `/api` is neither asked nor undone.
	assert.deepEqual(f.argv(), [
		...READS,
		TURN_OFF,
		SERVE_STATUS,
		...READS,
		...READS,
		TURN_ON,
		SERVE_STATUS,
	]);
});

test("Funnel on pi-bot's address is exposed whatever is mounted there, and Turn on sends no command", async (t) => {
	const f = fake(t);
	const exposed = { state: "exposed", address: `https://${F.NAME}` };
	const cases: Array<[string, unknown]> = [
		["only /api is pi-bot's", F.API_EXPOSED],
		["another app's mount", F.FOREIGN_EXPOSED],
		["nothing mounted", F.NOTHING_EXPOSED],
	];
	for (const [label, serve] of cases) {
		f.clock.now += 2000;
		f.reply(print(F.RUNNING), print(serve));
		assert.deepEqual(await f.tailscale.state(8787), exposed, label);
		f.reply(print(F.RUNNING), print(serve));
		assert.deepEqual(await f.tailscale.turnOn(8787), exposed, `${label}: Turn on refused`);
	}
	assert.deepEqual(
		f.argv(),
		cases.flatMap(() => [...READS, ...READS]),
		"reads only, nothing was written",
	);
});

test("Turn off under Funnel: removes pi-bot's own `/` mount only, runs nothing without it, never touches Funnel", async (t) => {
	const f = fake(t);
	const exposed = { state: "exposed", address: `https://${F.NAME}` };
	// pi-bot's `/` mount is the one served: Turn off removes it, and the address is still public afterwards.
	f.reply(print(F.RUNNING), print(F.EXPOSED), "@ok", print(F.API_EXPOSED));
	assert.deepEqual(await f.tailscale.turnOff(8787), exposed, "off ran, Funnel untouched");
	// Nothing of pi-bot's at the root: there is nothing to turn off, and `off` must not touch another app's `/`.
	f.reply(print(F.RUNNING), print(F.API_EXPOSED));
	assert.deepEqual(await f.tailscale.turnOff(8787), exposed, "only /api");
	f.reply(print(F.RUNNING), print(F.FOREIGN_EXPOSED));
	assert.deepEqual(await f.tailscale.turnOff(8787), exposed, "another app's /");
	f.reply(print(F.RUNNING), print(F.NOTHING_EXPOSED));
	assert.deepEqual(await f.tailscale.turnOff(8787), exposed, "nothing mounted");
	assert.deepEqual(f.argv(), [...READS, TURN_OFF, SERVE_STATUS, ...READS, ...READS, ...READS]);
});

test("turn on: exit 0 is not success until pi-bot's own handler reads back", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.OFF), "@ok", print(F.OFF));
	assert.deepEqual(await f.tailscale.turnOn(8787), { state: "ready-off" }, "nothing was written");
	f.reply(print(F.RUNNING), print(F.OFF), "@ok", print(F.OTHER_APP));
	assert.deepEqual(await f.tailscale.turnOn(8787), { state: "address-in-use" }, "another handler");
	f.reply(print(F.RUNNING), print(F.OFF), "@exit 1 something broke", "@ok");
	assert.deepEqual(await f.tailscale.turnOn(8787), { state: "error" }, "non-zero exit");
	assert.equal(
		f.argv().filter((argv) => argv.join(" ") === TURN_ON.join(" ")).length,
		3,
		"the three turn-ons ran; the third was not re-read",
	);
});

test("turn on and off: a port that is not a port number is refused before anything runs", async (t) => {
	const f = fake(t);
	for (const port of [0, 65536, 8787.5, Number.NaN, "8787; rm -rf ~"]) {
		assert.deepEqual(await f.tailscale.turnOn(port as unknown as number), { state: "error" });
		assert.deepEqual(await f.tailscale.turnOff(port as unknown as number), { state: "error" });
	}
	assert.deepEqual(f.argv(), []);
});

test("turn off: another app's handler is left alone; nothing runs when there is nothing to remove; a failed run is not re-read", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.OTHER_APP));
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "address-in-use" });
	f.reply(print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "ready-off" });
	f.reply(print(F.RUNNING), print(F.OTHER_HOST));
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "ready-off" });
	assert.deepEqual(f.argv(), [...READS, ...READS, ...READS]);
	f.reply(print(F.RUNNING), print(F.ON), "@exit 1 something broke");
	assert.deepEqual(await f.tailscale.turnOff(8787), { state: "error" });
	assert.equal(f.argv().length, 9, "no read after a failed turn-off");
});

test("Linux without the operator: needs-permission, kept until a turn-on works; elsewhere the same failure is error", async (t) => {
	// What the Tailscale CLI prints on 1.80.0 when a non-operator writes the Serve config (PR #76 review).
	const refused = "@exit 1 sending serve config: Access denied: serve config denied";
	const linux = fake(t, "linux");
	linux.reply(print(F.RUNNING), print(F.OFF), refused, print(F.RUNNING), print(F.OFF));
	assert.deepEqual(await linux.tailscale.turnOn(8787), { state: "needs-permission" });
	assert.deepEqual(await linux.tailscale.state(8787), { state: "needs-permission" }, "cached");
	linux.clock.now += 2000;
	assert.deepEqual(await linux.tailscale.state(8787), { state: "needs-permission" }, "re-read");
	linux.reply(print(F.RUNNING), print(F.OFF), "@ok", print(F.ON));
	assert.deepEqual(await linux.tailscale.turnOn(8787), ON, "a retry is not refused");
	linux.clock.now += 2000;
	linux.reply(print(F.RUNNING), print(F.ON));
	assert.deepEqual(await linux.tailscale.state(8787), ON, "forgotten after success");
	assert.equal(
		linux.argv().filter((argv) => argv[0] === "serve" && argv[1] !== "status").length,
		2,
	);
	linux.reply(
		print(F.RUNNING),
		print(F.ON),
		refused,
		print(F.RUNNING),
		print(F.ON),
		"@ok",
		print(F.OFF),
	);
	assert.deepEqual(
		await linux.tailscale.turnOff(8787),
		{ state: "needs-permission" },
		"turn-off refused",
	);
	assert.deepEqual(
		await linux.tailscale.turnOff(8787),
		{ state: "ready-off" },
		"then a clean turn-off",
	);
	// The older wording names the operator instead.
	linux.reply(
		print(F.RUNNING),
		print(F.OFF),
		"@exit 1 no \"operator\" user is set for Tailscale; set one with 'tailscale set --operator=$USER'",
	);
	assert.deepEqual(
		await linux.tailscale.turnOn(8787),
		{ state: "needs-permission" },
		"older wording",
	);

	const mac = fake(t, "darwin");
	mac.reply(print(F.RUNNING), print(F.OFF), refused);
	assert.deepEqual(await mac.tailscale.turnOn(8787), { state: "error" });
});

test("reads are reused for 2 s; a turn-on always reads fresh and its result is then the cache", async (t) => {
	const f = fake(t);
	f.reply(print(F.RUNNING), print(F.OFF));
	await f.tailscale.state(8787);
	await f.tailscale.state(8787);
	f.clock.now = 1999;
	await f.tailscale.state(8787);
	assert.deepEqual(f.argv(), READS, "three calls, one read");
	f.clock.now = 2000;
	f.reply(print(F.RUNNING), print(F.ON));
	assert.deepEqual(await f.tailscale.state(8787), ON, "expired");
	assert.deepEqual(f.argv(), [...READS, ...READS]);
	f.reply(print(F.RUNNING), print(F.ON), "@ok", print(F.OFF));
	assert.deepEqual(
		await f.tailscale.turnOff(8787),
		{ state: "ready-off" },
		"fresh read, not the cached on",
	);
	assert.deepEqual(
		await f.tailscale.state(8787),
		{ state: "ready-off" },
		"cached after the turn-off",
	);
	assert.equal(f.argv().length, 8);
});

test("one run at a time, whatever is asked concurrently", async () => {
	const r = recorder();
	const tailscale = createTailscale({ runner: r.runner, binaryPath: "/fake/tailscale" });
	const results = await Promise.all([
		tailscale.state(1),
		tailscale.turnOn(2),
		tailscale.turnOff(3),
	]);
	assert.deepEqual(
		results.map((result) => result.state),
		["ready-off", "ready-off", "ready-off"],
	);
	assert.equal(r.seen.length, 2 + 4 + 2);
	assert.equal(r.overlaps(), 0);
});

test("a runner that throws once does not poison the queue: the next call still resolves", async () => {
	const r = recorder();
	let first = true;
	const runner: Runner = async (file, args, env) => {
		if (first) {
			first = false;
			throw new Error("boom");
		}
		return r.runner(file, args, env);
	};
	const tailscale = createTailscale({ runner, binaryPath: "/fake/tailscale" });
	await assert.rejects(tailscale.state(8787), /boom/);
	assert.deepEqual(await tailscale.state(8787), { state: "ready-off" });
	assert.equal(r.seen.length, 2, "only the second call reached the recorder");
});

after(() => {
	assert.ok(everyArgv.length > 40, "the runs were collected");
	const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
	const known = (argv: string[]) =>
		same(argv, STATUS) ||
		same(argv, SERVE_STATUS) ||
		same(argv, TURN_OFF) ||
		(argv.length === 6 &&
			same(argv.slice(0, 5), TURN_ON.slice(0, 5)) &&
			/^http:\/\/127\.0\.0\.1:\d+$/.test(argv[5]));
	for (const argv of everyArgv) {
		assert.ok(known(argv), `unexpected argv ${JSON.stringify(argv)}`);
		assert.ok(
			!argv.some((arg) => /funnel|reset/i.test(arg)),
			`funnel or reset in ${JSON.stringify(argv)}`,
		);
	}
});
