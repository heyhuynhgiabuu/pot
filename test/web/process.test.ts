// M2a process-level behavior: bind policy, the single-writer lock, and `src/server.ts` end to end
// (sign-in, API, SIGTERM shutdown). The server child has no credentials and gets no model request.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { startWebServer } from "../../src/web/app.ts";
import { Auth } from "../../src/web/auth.ts";
import { assertBindAllowed, isLoopbackHost, loadWebConfig } from "../../src/web/config.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, noTailscale, tempDir, until } from "./helpers.ts";

const SERVER = path.resolve("src/server.ts");
const CLI = path.resolve("src/cli.ts");

test("bind policy: loopback by default, remote only with PI_BOT_ALLOW_REMOTE=1", () => {
	assert.deepEqual(loadWebConfig({}), {
		host: "127.0.0.1",
		port: 8787,
		allowRemote: false,
		allowedHosts: [],
		trustProxy: false,
		trustCfConnectingIp: false,
		public: { host: "127.0.0.1", port: 8788, trustProxy: false },
	});
	for (const host of ["127.0.0.1", "127.9.9.9", "localhost", "::1", "[::1]"])
		assert.equal(isLoopbackHost(host), true, host);
	for (const host of ["0.0.0.0", "::", "192.168.1.5", "example.com", "127.evil.com"]) {
		assert.equal(isLoopbackHost(host), false, host);
		assert.throws(() => loadWebConfig({ PI_BOT_HOST: host }), /PI_BOT_ALLOW_REMOTE=1/);
		assert.throws(
			() => loadWebConfig({ PI_BOT_HOST: host, PI_BOT_ALLOW_REMOTE: "true" }),
			/PI_BOT_ALLOW_REMOTE=1/,
		);
		assert.throws(() => assertBindAllowed(host, false), /refusing to bind/);
	}
	const remote = loadWebConfig({
		PI_BOT_HOST: "0.0.0.0",
		PI_BOT_PORT: "9000",
		PI_BOT_ALLOW_REMOTE: "1",
		PI_BOT_ALLOWED_HOSTS: "Bots.Example.com, other.example",
	});
	assert.deepEqual(remote, {
		host: "0.0.0.0",
		port: 9000,
		allowRemote: true,
		allowedHosts: ["bots.example.com", "other.example"],
		trustProxy: false,
		trustCfConnectingIp: false,
		public: { host: "0.0.0.0", port: 8788, trustProxy: false },
	});
	assert.equal(loadWebConfig({ PI_BOT_TRUST_PROXY: "1" }).trustProxy, true);
	assert.equal(loadWebConfig({ PI_BOT_TRUST_PROXY: "true" }).trustProxy, false);
	assert.equal(loadWebConfig({ PI_BOT_TRUST_CF_CONNECTING_IP: "1" }).trustCfConnectingIp, true);
	assert.equal(loadWebConfig({ PI_BOT_TRUST_CF_CONNECTING_IP: "true" }).trustCfConnectingIp, false);
	assert.throws(() => loadWebConfig({ PI_BOT_PORT: "70000" }), /PI_BOT_PORT/);
	assert.throws(() => loadWebConfig({ PI_BOT_PORT: "abc" }), /PI_BOT_PORT/);
});

test("startWebServer refuses a non-loopback host without the opt-in and never listens", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	try {
		const auth = new Auth(Buffer.alloc(32, 3), new SessionStore(bot.stateDir));
		await assert.rejects(
			startWebServer({ bot, auth, host: "0.0.0.0", port: 0 }),
			/refusing to bind/,
		);
		// Opted in: binds, Secure cookie because the cookie would cross a network.
		const web = await startWebServer({
			bot,
			auth,
			host: "0.0.0.0",
			port: 0,
			allowRemote: true,
			log: () => {},
		});
		try {
			const reply = await httpRequest(web.signinUrl(), "GET", { Host: `127.0.0.1:${web.port}` });
			assert.equal(reply.status, 200);
			assert.match(reply.headers["set-cookie"]?.[0] ?? "", /; Secure/);
			const foreign = await httpRequest(`http://127.0.0.1:${web.port}/`, "GET", {
				Host: "evil.example",
			});
			assert.equal(foreign.status, 403, "unlisted Host names are refused on a remote bind");
		} finally {
			await web.close();
		}
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("single writer: a second exclusive open on the same data dir is refused until the first closes", async () => {
	const dir = tempDir();
	try {
		const first = await openFauxBot(dir, { exclusive: true });
		assert.ok(existsSync(path.join(dir, "state", "pibot.sqlite.lock")));
		await assert.rejects(
			openFauxBot(dir, { exclusive: true }),
			/another pi-bot process is using .*lock held by live pid \d+/,
		);
		await first.close();
		assert.equal(
			existsSync(path.join(dir, "state", "pibot.sqlite.lock")),
			false,
			"released on close",
		);
		const second = await openFauxBot(dir, { exclusive: true });
		await second.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function startServerChild(dataDir: string, extra: Record<string, string> = {}) {
	const env: Record<string, string> = {};
	for (const name of ["PATH", "TMPDIR", "LANG"])
		if (process.env[name]) env[name] = process.env[name] as string;
	Object.assign(env, {
		PI_BOT_DATA: dataDir,
		PI_BOT_SANDBOX: "off",
		PI_BOT_PORT: "0",
		HOME: dataDir,
		PI_BOT_AUTH: path.join(dataDir, "no-auth.json"), // no credentials: no model, no model request
		// Secure access reads the Tailscale state at start; a configured path ends the search for the program, so one
		// installed on the test machine is never found, or run.
		PI_BOT_TAILSCALE_PATH: noTailscale(dataDir),
		...extra,
	});
	const child = spawn(process.execPath, [SERVER], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.on("exit", (code, signal) => resolve({ code, signal }));
	});
	return { child, exited, out: () => stdout, err: () => stderr };
}

test("npm run serve: non-loopback host without PI_BOT_ALLOW_REMOTE=1 exits 1 before opening storage", async () => {
	const dir = tempDir();
	try {
		const run = startServerChild(dir, { PI_BOT_HOST: "0.0.0.0" });
		const { code } = await run.exited;
		assert.equal(code, 1);
		assert.match(run.err(), /PI_BOT_ALLOW_REMOTE=1/);
		assert.equal(existsSync(path.join(dir, "state")), false, "storage untouched");
		assert.equal(run.out(), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("npm run serve: sign-in URL on stdout, API works, second server is refused, SIGTERM exits cleanly", async () => {
	const dir = tempDir();
	try {
		const run = startServerChild(dir);
		await until(
			() => /Sign in .*: (http\S+)/.test(run.out()),
			15_000,
			`sign-in URL (stderr: ${run.err()})`,
		);
		const signin = /Sign in .*: (http\S+)/.exec(run.out())?.[1] as string;
		assert.match(signin, /^http:\/\/127\.0\.0\.1:\d+\/signin\?token=[A-Za-z0-9_-]{43}$/);
		assert.match(run.err(), /no model available.*Settings › AI accounts/);
		assert.doesNotMatch(
			run.out() + run.err(),
			/owner\.key|[0-9a-f]{64}/,
			"no secret material is printed",
		);
		const host = new URL(signin).host;

		const signedIn = await httpRequest(signin, "GET", { Host: host });
		assert.equal(signedIn.status, 200);
		const cookie = (signedIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
		const bots = await httpRequest(`http://${host}/api/bots`, "GET", {
			Host: host,
			Cookie: cookie,
		});
		assert.equal(bots.status, 200);
		assert.deepEqual(
			bots.json.bots.map((b: { slug: string }) => b.slug),
			["pi"],
		);
		assert.equal(
			(await httpRequest(signin, "GET", { Host: host })).status,
			401,
			"link already used",
		);
		assert.equal(
			(await httpRequest(`http://${host}/api/bots`, "GET", { Host: host })).status,
			401,
			"no cookie",
		);

		// A second server (or CLI with the lock) on the same data dir must not start.
		const second = startServerChild(dir);
		const secondExit = await second.exited;
		assert.equal(secondExit.code, 1);
		assert.match(second.err(), /another pi-bot process is using/);

		// An open stream is ended by shutdown; the process exits 0 and releases the lock + owner key stays.
		const { openSse } = await import("./helpers.ts");
		const stream = await openSse(`http://${host}/api/bots/pi/stream`, { Cookie: cookie });
		await stream.waitFor((events) => events.length >= 1);
		run.child.kill("SIGTERM");
		const end = await run.exited;
		assert.equal(end.code, 0, `stderr: ${run.err()}`);
		await stream.ended;
		assert.equal(stream.events.at(-1)?.event, "end");
		assert.equal(existsSync(path.join(dir, "state", "pibot.sqlite.lock")), false, "lock released");
		assert.ok(existsSync(path.join(dir, "state", "owner.key")));

		// After a clean stop the data dir is usable again (and the old cookie survives a restart: same owner key).
		const again = startServerChild(dir);
		await until(() => /Sign in .*: (http\S+)/.test(again.out()), 15_000, "restart sign-in URL");
		const host2 = new URL(/Sign in .*: (http\S+)/.exec(again.out())?.[1] as string).host;
		const reuse = await httpRequest(`http://${host2}/api/bots`, "GET", {
			Host: host2,
			Cookie: cookie,
		});
		assert.equal(reuse.status, 200, "session cookie is signed with the persistent owner key");
		again.child.kill("SIGINT");
		assert.equal((await again.exited).code, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a crashed server's stale lock does not block the next start", async () => {
	const dir = tempDir();
	try {
		const run = startServerChild(dir);
		await until(() => /Sign in .*: (http\S+)/.test(run.out()), 15_000, "sign-in URL");
		run.child.kill("SIGKILL");
		await run.exited;
		assert.ok(
			existsSync(path.join(dir, "state", "pibot.sqlite.lock")),
			"SIGKILL leaves the lock behind",
		);
		const next = startServerChild(dir);
		await until(
			() => /Sign in .*: (http\S+)/.test(next.out()),
			15_000,
			`restart after crash (stderr: ${next.err()})`,
		);
		next.child.kill("SIGTERM");
		assert.equal((await next.exited).code, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("npm start (CLI): missing model credentials exit 1 and name Settings › AI accounts", async () => {
	const dir = tempDir();
	try {
		const env: Record<string, string> = {};
		for (const name of ["PATH", "TMPDIR", "LANG"])
			if (process.env[name]) env[name] = process.env[name] as string;
		Object.assign(env, {
			PI_BOT_DATA: dir,
			PI_BOT_SANDBOX: "off",
			HOME: dir,
			PI_BOT_AUTH: path.join(dir, "no-auth.json"),
		});
		const child = spawn(process.execPath, [CLI], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const code = await new Promise<number | null>((resolve) => {
			child.on("exit", (exitCode) => resolve(exitCode));
		});
		assert.equal(code, 1);
		assert.match(stderr, /no model available\. Connect an AI account in Settings › AI accounts/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
