// P5 end-to-end: `src/server.ts` main() as a real process over one data dir, through a model round-trip driven by the
// faux provider. Sign in, send a chat message, let the faux model run a slow `bash` command, SIGKILL the server
// mid-command, start a new server over the same data dir: the answer lands exactly once, `bash` (not replay-safe) is
// not run again and its call is recorded as interrupted, and the original submission is resumed, never resubmitted.
// Then SIGTERM: exit code 0 and the single-writer lock is released. The child is the dev-server shape
// (test/helpers/server-process-child.ts, `main({ createModels })` like scripts/dev-server.ts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { FAUX_ANSWER } from "../helpers/faux-bot.ts";
import { httpRequest, noTailscale, tempDir, until } from "./helpers.ts";

const CHILD = path.resolve("test/helpers/server-process-child.ts");

type Entry = { id: number; kind: string; text?: string; name?: string; ok?: boolean };
type Page = { busy: boolean; entries: Entry[] };

type Child = {
	child: ReturnType<typeof spawn>;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	out: () => string;
	err: () => string;
};

/** A server process over `dataDir`, whose faux model runs `command` once and then answers. */
function startServer(dataDir: string, command: string): Child {
	const env: Record<string, string> = {};
	for (const name of ["PATH", "TMPDIR", "LANG"])
		if (process.env[name]) env[name] = process.env[name] as string;
	Object.assign(env, {
		PI_BOT_DATA: dataDir,
		PI_BOT_SANDBOX: "off",
		PI_BOT_PORT: "0",
		HOME: dataDir,
		// No real credentials: the child's model registry holds only the faux provider (test/helpers/faux-bot.ts).
		PI_BOT_AUTH: path.join(dataDir, "no-auth.json"),
		// Secure access reads the Tailscale state at start; a configured path ends the search for the program, so one
		// installed on this machine is never found or run.
		PI_BOT_TAILSCALE_PATH: noTailscale(dataDir),
	});
	const child = spawn(process.execPath, [CHILD, command], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.on("exit", (code, signal) => resolve({ code, signal }));
	});
	return { child, exited, out: () => stdout, err: () => stderr };
}

/** Sign in through the one-time link on stdout (printed last, so signalling is safe after it). */
async function signIn(run: Child): Promise<{ host: string; cookie: string }> {
	await until(
		() => /Sign in \(one-time link[^)]*\): http\S+/.test(run.out()),
		30_000,
		`sign-in URL (stderr: ${run.err()})`,
	);
	const url = /Sign in \(one-time link[^)]*\): (http\S+)/.exec(run.out())?.[1] as string;
	const host = new URL(url).host;
	const reply = await httpRequest(url, "GET", { Host: host });
	assert.equal(reply.status, 200, reply.text);
	const cookie = (reply.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
	assert.match(cookie, /^[^=]+=./, "a session cookie");
	return { host, cookie };
}

/**
 * The child's exit, but never longer than `ms`: a shutdown that regresses must fail this test instead of hanging the
 * file, so the deadline SIGKILLs the child and rejects. `SIGKILL` cannot be caught, so its exit always follows.
 */
function exitedWithin(run: Child, ms: number, what: string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			run.child.kill("SIGKILL");
			reject(new Error(`${what}: still running after ${ms} ms; sent SIGKILL`));
		}, ms);
	});
	return Promise.race([run.exited, deadline]).finally(() => clearTimeout(timer));
}

/** GET one transcript page of bot `pi`. */
async function page(host: string, cookie: string): Promise<Page> {
	const reply = await httpRequest(`http://${host}/api/bots/pi/messages`, "GET", {
		Host: host,
		Cookie: cookie,
	});
	assert.equal(reply.status, 200, reply.text);
	return reply.json as Page;
}

test("main() round-trip: SIGKILL mid-command, the restart answers once and never reruns bash, SIGTERM exits 0 and releases the lock", {
	timeout: 90_000,
}, async () => {
	const dataDir = tempDir();
	const marker = path.join(dataDir, "bash-runs.log");
	// The marker line is written before the sleep, so seeing it proves the call's "execute" checkpoint committed
	// (pi-durable commits the intent before running) while the command is still in flight.
	const command = `printf 'run %s\\n' "$$" >> '${marker}'; sleep 5`;
	/** Command executions recorded so far. */
	const runs = () => {
		if (!existsSync(marker)) return 0;
		return readFileSync(marker, "utf8").split("\n").filter(Boolean).length;
	};
	let first: Child | undefined;
	let second: Child | undefined;
	try {
		// 1. First server: sign in and send a chat message; the faux model then calls bash.
		first = startServer(dataDir, command);
		const one = await signIn(first);
		assert.doesNotMatch(first.out() + first.err(), /owner\.key|[0-9a-f]{64}/, "no secret printed");
		const sent = await httpRequest(
			`http://${one.host}/api/bots/pi/messages`,
			"POST",
			{
				Host: one.host,
				Cookie: one.cookie,
				Origin: `http://${one.host}`,
				"Content-Type": "application/json",
			},
			JSON.stringify({ text: "run the slow command", requestId: "p5-server-process" }),
		);
		assert.equal(sent.status, 202, sent.text);
		await until(() => runs() === 1, 30_000, `bash to start (stderr: ${first.err()})`);
		// The kill lands mid-turn: the tool call is committed and running, and no answer exists yet.
		const started = await page(one.host, one.cookie);
		assert.equal(started.busy, true, JSON.stringify(started.entries));
		assert.deepEqual(
			started.entries.map((e) => e.kind),
			["user", "assistant"],
		);
		assert.equal(
			started.entries.some((e) => e.text === FAUX_ANSWER),
			false,
		);

		// 2. SIGKILL mid-command: the process dies, so its lock file is left behind.
		first.child.kill("SIGKILL");
		const killed = await exitedWithin(first, 10_000, "the killed server");
		assert.equal(killed.signal, "SIGKILL");
		assert.ok(
			existsSync(path.join(dataDir, "state", "pibot.sqlite.lock")),
			"SIGKILL leaves the lock behind",
		);

		// 3. A second server over the same data dir resumes the run: the stale lock does not block it, and the old
		// session cookie still works because the owner key is persistent.
		second = startServer(dataDir, command);
		const two = await signIn(second);
		// Only `resume()` continues the interrupted run: without it the transcript stays at the user input and its
		// tool call, so this wait is what fails first.
		await until(
			async () =>
				(await page(two.host, two.cookie)).entries.some(
					(e) => e.kind === "assistant" && e.text === FAUX_ANSWER,
				),
			20_000,
			`the resumed answer (stderr: ${second.err()})`,
		);
		// The first process's session cookie is still valid: the owner key is persistent, not per process.
		assert.equal((await page(two.host, one.cookie)).entries.length, 4);
		const transcript = await page(two.host, two.cookie);
		// One user input, its tool call, the interrupted result, then the answer — the original submission resumed,
		// never resubmitted, and the faux answer committed once.
		assert.deepEqual(
			transcript.entries.map((e) => e.kind),
			["user", "assistant", "tool", "assistant"],
		);
		assert.equal(
			transcript.entries.filter((e) => e.kind === "assistant" && e.text === FAUX_ANSWER).length,
			1,
		);
		assert.equal(transcript.busy, false);
		// `bash` is not replay-safe, so the restart records its call as interrupted instead of running it again.
		const tool = transcript.entries.find((e) => e.kind === "tool" && e.name === "bash");
		assert.ok(tool, JSON.stringify(transcript.entries));
		assert.equal(tool.ok, false);
		assert.match(tool.text ?? "", /interrupted.*may have partially run/);
		assert.equal(runs(), 1, "bash ran once in total: the restart did not rerun it");

		// 4. SIGTERM: a clean stop, exit code 0, and the lock file released. A shutdown that hangs SIGKILLs and fails
		// here, so the finally below still runs.
		second.child.kill("SIGTERM");
		const stopped = await exitedWithin(second, 10_000, "SIGTERM shutdown");
		assert.equal(stopped.code, 0, second.err());
		assert.equal(
			existsSync(path.join(dataDir, "state", "pibot.sqlite.lock")),
			false,
			"lock released",
		);
	} finally {
		for (const run of [first, second]) {
			if (!run || run.child.exitCode !== null || run.child.signalCode !== null) continue;
			run.child.kill("SIGKILL");
			// Bounded too: no await in cleanup may hang the file. SIGKILL cannot be caught, so this only guards the wait.
			await exitedWithin(run, 5_000, "cleanup").catch(() => {});
		}
		rmSync(dataDir, { recursive: true, force: true });
	}
});
