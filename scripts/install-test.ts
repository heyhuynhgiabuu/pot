// CI install test (P7): install the artifact the way an owner does — a fresh clone and that clone's own
// `scripts/install.sh` — then start `npm run serve` on a random port, sign in through the one-time link the server
// prints, check `GET /api/server` names the clone's own commit, and stop it with SIGTERM expecting exit 0.
//
// No VM and no krun: `PI_BOT_SANDBOX=off` runs the tools on the host, which is also what makes install.sh skip the
// ~330 MB guest-image download (src/sandbox/ensure-guest-assets.ts), so a plain CI runner can run this. Nothing is
// piped to a shell: the clone's `sh scripts/install.sh` is spawned directly, and the sign-in link the server prints is
// a one-time credential — it is parsed and used, never echoed (every message goes through `redact`).
//
// Usage: node scripts/install-test.ts [--keep]
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitShortCommit, packageVersion } from "../src/core/version.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The server prints the link last (src/server.ts), so it is safe to signal once it is seen. */
const SIGN_IN_LINE = /Sign in \(one-time link[^)]*\): (http\S+)/;
/** How long the server may take from spawn to printing its sign-in link (build:ui runs first). */
const READY_TIMEOUT_MS = 180_000;
/** How long `npm run serve` may take to exit after the server process is signalled. */
const SHUTDOWN_TIMEOUT_MS = 60_000;

const keep = process.argv.includes("--keep");

/** One spawned command's captured output; `stdout`/`stderr` accumulate as it runs. */
type Run = {
	code: number;
	stdout: string;
	stderr: string;
};

function fail(message: string): never {
	throw new Error(message);
}

/**
 * Masks the one-time sign-in token and the session cookie value, so no message can leak a credential. The real cookie
 * is `pibot_session` (src/web/auth.ts), so the optional `pibot_` prefix is matched before the word boundary rule of
 * `token|session` can miss it: `_` is a word character, so `\bsession` never matches inside `pibot_session`.
 */
function redact(text: string): string {
	return text
		.replace(/([?&](?:token|code)=)[^\s&#"'<>]+/gi, "$1[redacted]")
		.replace(/(signin\?)[^\s"'<>]+/gi, "$1[redacted]")
		.replace(/\b(pibot_)?(token|session)=[^\s;]+/gi, "$1$2=[redacted]");
}

/**
 * Redaction is the only thing between a credential and a CI log, and its regexes are easy to break silently, so the
 * cases that matter are asserted every run: an artifact that forgot to mask the real cookie fails the test.
 */
function assertRedaction(): void {
	const cases: [string, string][] = [
		["Cookie: pibot_session=abc123", "Cookie: pibot_session=[redacted]"],
		[
			"Set-Cookie: pibot_session=v2.1.n.hmac; Path=/",
			"Set-Cookie: pibot_session=[redacted]; Path=/",
		],
		// The whole query of a sign-in link is masked, not just the token.
		["http://h/signin?token=abc", "http://h/signin?[redacted]"],
		["http://127.0.0.1:1234/signin?token=abc.def", "http://127.0.0.1:1234/signin?[redacted]"],
		["session=abc", "session=[redacted]"],
	];
	for (const [input, expected] of cases) {
		const actual = redact(input);
		if (actual !== expected)
			fail(`redact(${JSON.stringify(input)}) is ${JSON.stringify(actual)}, want ${expected}`);
	}
}

/** Runs `command` in `cwd` and returns its exit code and output; `what` names it in an error. */
function run(
	command: string,
	args: string[],
	cwd: string,
	what: string,
	env: NodeJS.ProcessEnv = process.env,
): Run {
	const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 900_000 });
	if (result.error) fail(`${what} could not run: ${result.error.message}`);
	const out = {
		code: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
	if (out.code !== 0) {
		fail(`${what} exited ${out.code}\n${redact(out.stdout)}\n${redact(out.stderr)}`);
	}
	return out;
}

/** GET `url` with an explicit `Host` header (the server checks it) and return the status, headers and body. */
function httpGet(
	url: string,
	headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method: "GET", headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					text: Buffer.concat(chunks).toString("utf8"),
				}),
			);
		});
		req.on("error", reject);
		req.end();
	});
}

/** The pids of `root`'s descendants whose command line contains `needle`, deepest last. */
function descendantsRunning(root: number, needle: string): number[] {
	const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
	if (ps.status !== 0) return [];
	const children = new Map<number, { pid: number; command: string }[]>();
	for (const line of (ps.stdout ?? "").split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!match) continue;
		const [, pid, ppid, command] = match as unknown as [string, string, string, string];
		const list = children.get(Number(ppid)) ?? [];
		list.push({ pid: Number(pid), command });
		children.set(Number(ppid), list);
	}
	const found: number[] = [];
	const walk = (pid: number): void => {
		for (const child of children.get(pid) ?? []) {
			if (child.command.includes(needle)) found.push(child.pid);
			walk(child.pid);
		}
	};
	walk(root);
	return found;
}

/** Waits until `ready()` is true or `ms` passes; rejects with `what` and the captured output on timeout. */
async function until(
	ready: () => boolean,
	ms: number,
	what: string,
	output: () => string,
): Promise<void> {
	const deadline = Date.now() + ms;
	while (!ready()) {
		if (Date.now() > deadline)
			fail(`timed out after ${ms} ms waiting for ${what}\n${redact(output())}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function main(): Promise<void> {
	assertRedaction();
	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-install-test-"));
	const clone = path.join(temp, "pi-bot");
	const dataDir = path.join(temp, "data");
	// A stand-in Tailscale that answers nothing: the server then records "not running" instead of finding (and running)
	// a Tailscale installed on the machine.
	const noTailscale = path.join(temp, "no-tailscale");
	writeFileSync(noTailscale, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	chmodSync(noTailscale, 0o755);
	let child: ReturnType<typeof spawn> | undefined;
	try {
		// 1. The artifact: a clone of this repo at HEAD, exactly what `install.sh` is written for.
		run("git", ["clone", "--quiet", "--no-hardlinks", REPO_ROOT, clone], REPO_ROOT, "git clone");
		const shortSha = gitShortCommit(clone);
		if (!shortSha) fail(`cannot read the clone's commit in ${clone}`);
		const version = packageVersion(clone);
		const expected = `${version} (${shortSha})`;

		// 2. Its own installer. PI_BOT_SANDBOX=off is the documented opt-out from the VM (docs/reference.md "Sandbox"),
		//    and the honest way to skip the guest-image download on a runner that will not boot one.
		const installEnv: NodeJS.ProcessEnv = {
			...process.env,
			PI_BOT_SANDBOX: "off",
			PI_BOT_DATA: dataDir,
			CI: "1",
		};
		const install = run("sh", ["scripts/install.sh"], clone, "scripts/install.sh", installEnv);
		for (const line of ["npm run build:ui", "Install complete."]) {
			if (!install.stdout.includes(line))
				fail(`scripts/install.sh did not reach "${line}"\n${install.stdout}`);
		}

		// 3. `npm run serve` on any free port, from the clone, with its own data directory.
		const serveEnv: NodeJS.ProcessEnv = {
			...installEnv,
			PI_BOT_PORT: "0",
			PI_BOT_TAILSCALE_PATH: noTailscale,
			// No real credentials: a missing file leaves the model unset, and the server still serves.
			PI_BOT_AUTH: path.join(temp, "no-auth.json"),
		};
		child = spawn("npm", ["run", "serve"], {
			cwd: clone,
			env: serveEnv,
			// Its own process group, so a stuck run can be killed whole (never the test's own group).
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
		child.on("exit", (code, signal) => {
			exited = { code, signal };
		});
		const output = (): string => `${stdout}\n${stderr}`;

		await until(
			() => SIGN_IN_LINE.test(stdout) || exited !== undefined,
			READY_TIMEOUT_MS,
			"the server's sign-in link",
			output,
		);
		if (exited)
			fail(
				`npm run serve exited ${JSON.stringify(exited)} before printing a sign-in link\n${output()}`,
			);

		// 4. Sign in through the printed one-time link. It is used, never printed.
		const link = SIGN_IN_LINE.exec(stdout)?.[1];
		if (!link) fail("no sign-in link on stdout");
		const host = new URL(link).host;
		const signedIn = await httpGet(link, { Host: host });
		if (signedIn.status !== 200)
			fail(`sign-in answered ${signedIn.status}: ${redact(signedIn.text)}`);
		const cookie = (signedIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
		if (!/^[^=]+=./.test(cookie)) fail("sign-in set no session cookie");

		// 5. The artifact answers as the commit it was cloned from (src/core/version.ts, src/web/computer-api.ts).
		const api = await httpGet(`http://${host}/api/server`, { Host: host, Cookie: cookie });
		if (api.status !== 200) fail(`GET /api/server answered ${api.status}: ${redact(api.text)}`);
		const body = JSON.parse(api.text) as { version?: string };
		if (body.version !== expected) {
			fail(
				`GET /api/server reported version ${JSON.stringify(body.version)}, the clone is ${expected}`,
			);
		}

		// 6. SIGTERM the server process itself (npm's own child), then npm must report exit 0 within the deadline:
		//    a graceful close, not a kill and not a crash.
		const servers = descendantsRunning(child.pid ?? 0, "src/server.ts");
		const serverPid = servers.at(-1);
		if (serverPid === undefined)
			fail(`cannot find the server process under npm's pid ${child.pid}\n${output()}`);
		process.kill(serverPid, "SIGTERM");
		const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
		while (exited === undefined && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		if (exited === undefined) {
			try {
				process.kill(-(child.pid ?? 0), "SIGKILL");
			} catch {
				// Already gone.
			}
			fail(
				`npm run serve did not exit within ${SHUTDOWN_TIMEOUT_MS} ms after SIGTERM\n${output()}`,
			);
		}
		const end = exited as { code: number | null; signal: NodeJS.Signals | null };
		if (end.code !== 0)
			fail(`npm run serve exited ${JSON.stringify(end)}; a SIGTERM shutdown must exit 0`);
		if (!stderr.includes("SIGTERM"))
			fail(`the server did not report the SIGTERM shutdown\n${output()}`);

		console.log(
			`install test: cloned ${shortSha}, installed, served ${expected}, and SIGTERM exited 0`,
		);
	} finally {
		await new Promise<void>((resolve) => {
			if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
			child.once("exit", () => resolve());
			try {
				process.kill(-(child.pid ?? 0), "SIGKILL");
			} catch {
				resolve();
			}
		});
		if (keep) console.log(`install test: kept ${temp}`);
		else rmSync(temp, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	console.error(
		`install test FAILED: ${redact(error instanceof Error ? error.message : String(error))}`,
	);
	process.exitCode = 1;
}
