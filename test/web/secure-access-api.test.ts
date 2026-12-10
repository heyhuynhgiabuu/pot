// Secure access S2 over REAL HTTP (docs/secure-access-design.md §3): `startWebServer` over a Secure access whose Tailscale
// is the fake binary (test/helpers/fake-tailscale.mjs, run through the real runner), signed in on loopback. Pins: the
// Tailscale name gets 403 before Turn on, is answered while on, and is refused again after Turn off and under Funnel (the
// exact name only); Turn on and the hand-off answer only this computer, Turn off any signed-in address; the session, Origin
// and `{}` body rules; the session cookie is Secure on the Tailscale name without X-Forwarded-Proto; the hand-off link
// signs in exactly once and is never logged; a Funnel request is refused on every route; off loopback: `unavailable`, 404s
// and nothing run; the real server reads the state at start; and nothing but S1's four argv ever runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, type TestContext, test } from "node:test";
import type { SecureAccess } from "../../src/core/secure-access.ts";
import { execFileRunner, type Runner } from "../../src/core/tailscale.ts";
import { startWebServer, type WebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { isLoopbackHost } from "../../src/web/config.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import * as F from "../helpers/tailscale-fixtures.ts";
import { httpRequest, type Reply, signIn, tempDir, until } from "./helpers.ts";

const FAKE_SOURCE = readFileSync(
	path.join(import.meta.dirname, "..", "helpers", "fake-tailscale.mjs"),
	"utf8",
);
const SERVER = path.resolve("src/server.ts");
const STATUS = ["status", "--json"];
const SERVE_STATUS = ["serve", "status", "--json"];
const READS = [STATUS, SERVE_STATUS];
const TURN_ON = ["serve", "--bg", "--yes", "--https=443", "--set-path=/"];
const TURN_OFF = ["serve", "--https=443", "--set-path=/", "--yes", "off"];
const ADDRESS = `https://${F.NAME}`;
const ON = { state: "on", address: ADDRESS, canTurnOff: true };
const FROM_THIS_COMPUTER = "this can only be done from this computer's own address";
const FROM_THIS_COMPUTER_OR_TAILNET =
	"this can only be done from this computer or its Tailscale address";
const FUNNEL = { "Tailscale-Funnel-Request": "?" };
const print = (value: unknown) => `@print ${JSON.stringify(value)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** S1's runner with a short deadline for the one `serve` write that hangs, the normal long one for every read. */
const writeDeadline =
	(ms: number): Runner =>
	(file, args, env) =>
		execFileRunner(args[0] === "serve" && args[1] !== "status" ? ms : 10_000)(file, args, env);
/** The turn-on argv for the port this server bound. */
const turnOnFor = (r: Rig) => [...TURN_ON, `http://127.0.0.1:${r.web.port}`];

/** Every argv every fake binary in this file ran; the last test checks there is no fifth kind. */
const everyArgv: string[][] = [];

/** A fake Tailscale in its own temp dir: `reply` queues what the next runs answer, `argv` is what ran. */
function fake(t: TestContext): {
	/** The temp dir of the fake: a hung run writes its pid (`pid`) there. */
	dir: string;
	binary: string;
	argv(): string[][];
	ran(): boolean;
	reply(...lines: string[]): void;
} {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-secure-"));
	const binary = path.join(dir, "tailscale");
	writeFileSync(binary, FAKE_SOURCE.replace(/^#!.*\n/, `#!${process.execPath}\n`));
	chmodSync(binary, 0o755);
	const log = path.join(dir, "argv.log");
	const argv = (): string[][] =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => (JSON.parse(line) as { argv: string[] }).argv)
			: [];
	t.after(() => {
		everyArgv.push(...argv());
		rmSync(dir, { recursive: true, force: true });
	});
	return {
		dir,
		binary,
		argv,
		ran: () => existsSync(log),
		reply: (...lines) => appendFileSync(path.join(dir, "replies.jsonl"), `${lines.join("\n")}\n`),
	};
}

type Rig = {
	web: WebServer;
	cookie: string;
	/** The Tailscale device name of the fixtures: as a `Host`, a request that came through Serve. */
	name: string;
	/** The fake program's temp dir (a hung run writes its pid there). */
	dir: string;
	/** Queues what the next runs answer, in order: a fixture object (printed for the port bound here) or a directive. */
	queue(...items: Array<object | string>): void;
	/** What the fake program ran so far. */
	argv(): string[][];
	ran(): boolean;
	log: string[];
	stderr: string[];
	/** Sign-in tokens minted since the rig's own sign-in: a hand-off that is refused must mint none. */
	minted(): number;
	/** A request as a browser sends it; `host` is the `Host` header and `origin` its `Origin` (default: this computer's). */
	request(
		method: string,
		path: string,
		options?: {
			host?: string;
			origin?: string;
			body?: unknown;
			cookie?: boolean | string;
			headers?: Record<string, string | undefined>;
		},
	): Promise<Reply>;
};

/** A faux bot behind the real server with Secure access over a fake Tailscale, signed in; `host` moves it off loopback. */
async function rig(
	t: TestContext,
	run: (r: Rig) => Promise<void>,
	options: { host?: string; allowedHosts?: string[]; serveDeadlineMs?: number } = {},
): Promise<void> {
	const f = fake(t);
	const dataDir = tempDir();
	const bot = await openFauxBot(dataDir);
	const log: string[] = [];
	const stderr: string[] = [];
	const spy = mock.method(process.stderr, "write", (chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	});
	const host = options.host ?? "127.0.0.1";
	let looks = 0;
	// Every sign-in token the server mints is counted.
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const mint = auth.issueSigninToken.bind(auth);
	let minted = 0;
	const mintedSpy = mock.method(auth, "issueSigninToken", () => {
		minted += 1;
		return mint();
	});
	const web = await startWebServer({
		bot,
		auth,
		host,
		port: 0,
		...(isLoopbackHost(host) ? {} : { allowRemote: true }),
		...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
		tailscale: {
			binaryPath: f.binary,
			// S1 reuses a read for 2 s on its clock; every look here is 2 s later, so every read in these tests is a fresh one.
			now: () => (looks += 2000),
			...(options.serveDeadlineMs ? { runner: writeDeadline(options.serveDeadlineMs) } : {}),
		},
		log: (line) => log.push(line),
	});
	const cookie = await signIn(web);
	minted = 0; // the rig's own sign-in
	// The fixtures name 8787 as pi-bot's handler; this server got a free port, so the same shapes are rewritten for it.
	const forPort = (value: object): unknown =>
		JSON.parse(JSON.stringify(value).replaceAll(F.OURS, `http://127.0.0.1:${web.port}`));
	try {
		await run({
			web,
			cookie,
			name: F.NAME,
			dir: f.dir,
			queue: (...items) =>
				f.reply(...items.map((item) => (typeof item === "string" ? item : print(forPort(item))))),
			argv: f.argv,
			ran: f.ran,
			log,
			stderr,
			minted: () => minted,
			request: (method, requestPath, o = {}) => {
				// As a browser would send it for this bind: `[::1]:<port>` too, not only `127.0.0.1:<port>`.
				const headers: Record<string, string> = { Host: o.host ?? new URL(web.url).host };
				if (o.cookie !== false) headers.Cookie = typeof o.cookie === "string" ? o.cookie : cookie;
				let body: string | undefined;
				if (method !== "GET") {
					headers.Origin = o.origin ?? (o.host === undefined ? web.url : `https://${o.host}`);
					headers["Content-Type"] = "application/json";
					body = JSON.stringify(o.body ?? {});
				}
				for (const [name, value] of Object.entries(o.headers ?? {})) {
					if (value === undefined) delete headers[name];
					else headers[name] = value;
				}
				if (body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(body));
				return httpRequest(`${web.url}${requestPath}`, method, headers, body);
			},
		});
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
		spy.mock.restore();
		mintedSpy.mock.restore();
		rmSync(dataDir, { recursive: true, force: true });
	}
}

const state = (r: Rig) => r.request("GET", "/api/secure-access");
/** Reads the state afresh, as the server does every five minutes. */
const refresh = (r: Rig) => (r.web.secureAccess as SecureAccess).refresh();

test("the Tailscale name: 403 before Turn on, answered while on, 403 again after Turn off and under Funnel; the exact name only", async (t) => {
	await rig(t, async (r) => {
		const viaTailnet = (p: string) => r.request("GET", p, { host: r.name });
		r.queue(F.RUNNING, F.OFF);
		assert.deepEqual(
			(await state(r)).json,
			{ state: "ready-off", canTurnOff: false },
			"read on first ask",
		);
		assert.equal((await viaTailnet("/api/server")).status, 403, "before Turn on");
		assert.equal((await viaTailnet("/")).status, 403, "the page too");

		r.queue(F.RUNNING, F.OFF, "@ok", F.ON);
		assert.deepEqual((await r.request("POST", "/api/secure-access/on")).json, ON);
		assert.equal((await viaTailnet("/api/server")).status, 200, "while on");
		assert.equal(
			(await r.request("GET", "/api/server", { host: `${r.name}:443` })).status,
			200,
			"a port is not part of the name",
		);
		for (const other of [
			`${r.name}.evil.example`,
			`x.${r.name}`,
			`127.0.0.1.${r.name}`,
			`${r.name}.`,
		]) {
			assert.equal((await r.request("GET", "/api/server", { host: other })).status, 403, other);
		}

		r.queue(F.RUNNING, F.ON, "@ok", F.OFF);
		assert.deepEqual((await r.request("POST", "/api/secure-access/off")).json, {
			state: "ready-off",
			canTurnOff: false,
		});
		assert.equal((await viaTailnet("/api/server")).status, 403, "after Turn off");

		// Funnel switched on by something else: the address is public, so pi-bot stops answering on it, whatever is mounted
		// there; `canTurnOff` says whether Turn off has anything to remove.
		const exposed: Array<[object, boolean]> = [
			[F.EXPOSED, true],
			[F.API_EXPOSED, false],
			[F.FOREIGN_EXPOSED, false],
			[F.NOTHING_EXPOSED, false],
		];
		for (const [serve, canTurnOff] of exposed) {
			r.queue(F.RUNNING, serve);
			assert.deepEqual(await refresh(r), { state: "exposed", address: ADDRESS, canTurnOff });
			assert.equal((await viaTailnet("/api/server")).status, 403, "exposed");
			assert.equal((await viaTailnet("/")).status, 403, "the page too");
		}
		// Every run, in order: a turn-on names the port pi-bot actually bound here; a turn-off never does.
		assert.deepEqual(r.argv(), [
			...READS,
			...READS,
			[...TURN_ON, `http://127.0.0.1:${r.web.port}`],
			SERVE_STATUS,
			...READS,
			TURN_OFF,
			SERVE_STATUS,
			...READS,
			...READS,
			...READS,
			...READS,
		]);
	});
});

test("Turn on answers only this computer; hand-off answers loopback or Tailscale Serve (never an external proxy); Turn off answers every signed-in host", async (t) => {
	await rig(
		t,
		async (r) => {
			r.queue(F.RUNNING, F.ON);
			await refresh(r);
			const onThroughServe = await r.request("POST", "/api/secure-access/on", { host: r.name });
			assert.equal(onThroughServe.status, 403, "/api/secure-access/on through Serve");
			assert.equal(onThroughServe.json.error, FROM_THIS_COMPUTER);
			const onViaProxy = await r.request("POST", "/api/secure-access/on", {
				host: "bots.example.com",
			});
			assert.equal(onViaProxy.status, 403, "/api/secure-access/on through external proxy");
			assert.equal(onViaProxy.json.error, FROM_THIS_COMPUTER);

			const handoffViaProxy = await r.request("POST", "/api/secure-access/handoff", {
				host: "bots.example.com",
			});
			assert.equal(
				handoffViaProxy.status,
				403,
				"/api/secure-access/handoff through external proxy",
			);
			assert.equal(handoffViaProxy.json.error, FROM_THIS_COMPUTER_OR_TAILNET);
			assert.deepEqual(r.argv(), READS, "external proxy refused before touching Tailscale CLI");
			assert.equal(r.minted(), 0, "no token minted for external proxy");

			// Hand-off through the verified Tailscale Serve address succeeds and mints a link.
			r.queue(F.RUNNING, F.ON);
			const handoffThroughServe = await r.request("POST", "/api/secure-access/handoff", {
				host: r.name,
				origin: `https://${r.name}`,
			});
			assert.equal(handoffThroughServe.status, 200, handoffThroughServe.text);
			assert.match(handoffThroughServe.json.url, new RegExp(`^${ADDRESS}/signin\\?token=`));
			assert.equal(r.minted(), 1);

			// Turn off from this computer's other name, through Serve, and through the proxy: each one is this owner.
			const from: Array<[string, string | undefined]> = [
				[`localhost:${r.web.port}`, undefined],
				[r.name, `https://${r.name}`],
				["bots.example.com", "https://bots.example.com"],
			];
			for (const [host, origin] of from) {
				r.queue(F.RUNNING, F.ON, "@ok", F.OFF);
				const off = await r.request("POST", "/api/secure-access/off", { host, origin });
				assert.equal(off.status, 200, host);
				assert.deepEqual(off.json, { state: "ready-off", canTurnOff: false }, host);
				r.queue(F.RUNNING, F.OFF, "@ok", F.ON);
				assert.deepEqual((await r.request("POST", "/api/secure-access/on")).json, ON, "back on");
			}
		},
		{ allowedHosts: ["bots.example.com"] },
	);
});

test("every route needs the session, a matching Origin and a JSON body; a body with a field is refused and runs nothing", async (t) => {
	await rig(t, async (r) => {
		const posts = ["/api/secure-access/on", "/api/secure-access/off", "/api/secure-access/handoff"];
		assert.equal((await r.request("GET", "/api/secure-access", { cookie: false })).status, 401);
		for (const p of posts) {
			assert.equal(
				(await r.request("POST", p, { cookie: false })).status,
				401,
				`${p}: not signed in`,
			);
			assert.equal(
				(await r.request("POST", p, { headers: { Origin: undefined } })).status,
				403,
				`${p}: no Origin`,
			);
			assert.equal(
				(await r.request("POST", p, { origin: "https://evil.example" })).status,
				403,
				`${p}: foreign Origin`,
			);
			assert.equal(
				(await r.request("POST", p, { origin: "null" })).status,
				403,
				`${p}: null Origin`,
			);
			assert.equal(
				(await r.request("POST", p, { headers: { "Content-Type": "text/plain" } })).status,
				415,
				`${p}: not JSON`,
			);
			for (const body of [{ port: 8787 }, { binary: "/bin/sh" }, { path: "/api", funnel: true }]) {
				const reply = await r.request("POST", p, { body });
				assert.equal(reply.status, 400, `${p}: ${JSON.stringify(body)}`);
				assert.deepEqual(reply.json, { error: "unknown field" });
			}
		}
		r.queue(F.RUNNING, F.OFF);
		assert.deepEqual((await state(r)).json, { state: "ready-off", canTurnOff: false });
		assert.deepEqual(r.argv(), READS, "a refused request ran nothing");
		assert.equal(r.minted(), 0, "and minted nothing");
	});
});

test("the hand-off: a one-time link on the secure address, a Secure cookie there without X-Forwarded-Proto, never logged", async (t) => {
	await rig(t, async (r) => {
		r.queue(F.RUNNING, F.ON);
		await refresh(r);
		// The hand-off reads the state itself before it mints a link.
		r.queue(F.RUNNING, F.ON);
		const handoff = await r.request("POST", "/api/secure-access/handoff");
		assert.equal(handoff.status, 200, handoff.text);
		assert.equal(r.minted(), 1, "one token, for that one link");
		assert.deepEqual(Object.keys(handoff.json), ["url"]);
		const url = new URL(handoff.json.url);
		assert.equal(url.origin, ADDRESS);
		assert.equal(url.pathname, "/signin");
		const token = url.searchParams.get("token") as string;
		assert.match(token, /^[A-Za-z0-9_-]{43}$/);

		// What Serve forwards: plain http to our loopback with the original Host, and no X-Forwarded-Proto.
		const signedIn = await r.request("GET", `/signin?token=${token}`, {
			host: r.name,
			cookie: false,
		});
		assert.equal(signedIn.status, 200, signedIn.text);
		const setCookie = signedIn.headers["set-cookie"]?.[0] ?? "";
		assert.match(setCookie, /^pibot_session=v2\./);
		assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Lax"));
		assert.ok(setCookie.endsWith("; Secure"), setCookie);
		const tailnetCookie = setCookie.split(";")[0] as string;
		assert.equal(
			(await r.request("GET", "/api/server", { host: r.name, cookie: tailnetCookie })).status,
			200,
			"that session works through Serve",
		);
		const logout = await r.request("POST", "/api/logout", { host: r.name, cookie: tailnetCookie });
		assert.ok(
			logout.headers["set-cookie"]?.[0]?.endsWith("; Secure"),
			"cleared with the same attribute",
		);
		assert.equal(
			(await r.request("GET", `/signin?token=${token}`, { host: r.name, cookie: false })).status,
			401,
			"exactly once",
		);

		// On loopback the rule is unchanged: not Secure without X-Forwarded-Proto, Secure behind the owner's proxy with it.
		const local = { Host: `127.0.0.1:${r.web.port}` };
		assert.doesNotMatch(
			(await httpRequest(r.web.signinUrl(), "GET", local)).headers["set-cookie"]?.[0] ?? "",
			/Secure/,
		);
		const proxied = await httpRequest(r.web.signinUrl(), "GET", {
			...local,
			"X-Forwarded-Proto": "https",
		});
		assert.match(proxied.headers["set-cookie"]?.[0] ?? "", /; Secure/);

		assert.deepEqual(
			[...r.log, ...r.stderr].filter((line) => line.includes(token)),
			[],
			"the token is logged nowhere",
		);
		assert.deepEqual(r.log, [], "and nothing was logged at all");

		// Not on: no link (the hand-off's own read says so).
		r.queue(F.RUNNING, F.OFF);
		await refresh(r);
		r.queue(F.RUNNING, F.OFF);
		// (The cookie checks above minted two tokens of their own through signinUrl.)
		const mintedBefore = r.minted();
		const notOn = await r.request("POST", "/api/secure-access/handoff");
		assert.equal(notOn.status, 409);
		assert.deepEqual(notOn.json, { error: "secure access is not on" });
		assert.equal(r.minted(), mintedBefore, "no token for a refused hand-off");
		assert.equal(
			(await r.request("POST", "/api/secure-access/handoff", { host: r.name })).status,
			403,
			"still only from here",
		);
		assert.equal(r.minted(), mintedBefore, "none for a request refused before any read");
	});
});

test("a request that came through Tailscale Funnel is refused on every route, whatever its Host", async (t) => {
	await rig(t, async (r) => {
		r.queue(F.RUNNING, F.ON);
		await refresh(r);
		const asked: Array<[string, string, Record<string, string | undefined>]> = [
			["GET", "/api/server", {}],
			["GET", "/", {}],
			["GET", "/api/secure-access", {}],
			["POST", "/api/secure-access/off", {}],
			["GET", "/signin?token=x", { cookie: "no" }],
			["GET", "/api/server", { host: r.name }],
			["GET", "/", { host: r.name }],
		];
		for (const [method, p, headers] of asked) {
			const reply = await r.request(method, p, { ...headers, headers: FUNNEL });
			assert.equal(reply.status, 403, `${method} ${p} ${JSON.stringify(headers)}`);
			assert.deepEqual(reply.json, { error: "requests through Tailscale Funnel are refused" });
		}
		assert.equal(
			(await r.request("POST", "/api/secure-access/off")).status,
			200,
			"the same request without the header",
		);
	});
});

test("not on loopback: the state says unavailable, the POSTs do not exist, and no Tailscale program is run", async (t) => {
	await rig(
		t,
		async (r) => {
			assert.deepEqual((await state(r)).json, { state: "unavailable", canTurnOff: false });
			for (const p of [
				"/api/secure-access/on",
				"/api/secure-access/off",
				"/api/secure-access/handoff",
			]) {
				const reply = await r.request("POST", p);
				assert.equal(reply.status, 404, p);
				assert.deepEqual(reply.json, { error: "not found" }, "as if the route did not exist");
			}
			assert.equal(r.web.secureAccess, undefined);
			assert.equal(r.ran(), false, "no Tailscale program was run");
		},
		{ host: "0.0.0.0" },
	);
});

test("GET answers what was read: our handler at the root is on; another app's handler is address-in-use and Turn on runs no serve", async (t) => {
	await rig(t, async (r) => {
		r.queue(F.RUNNING, F.ON);
		assert.deepEqual((await state(r)).json, ON, "read on the first ask");
		assert.deepEqual(r.argv(), READS);
	});
	await rig(t, async (r) => {
		r.queue(F.RUNNING, F.OTHER_APP);
		assert.deepEqual((await state(r)).json, { state: "address-in-use", canTurnOff: false });
		r.queue(F.RUNNING, F.OTHER_APP);
		assert.deepEqual((await r.request("POST", "/api/secure-access/on")).json, {
			state: "address-in-use",
			canTurnOff: false,
		});
		assert.deepEqual(r.argv(), [...READS, ...READS], "reads only: `serve` never ran");
	});
});

test("the real server: on loopback it reads the state at start with the configured program; off loopback it runs nothing", {
	timeout: 90_000,
}, async (t) => {
	const start = (binary: string, extra: Record<string, string>) => {
		const dataDir = tempDir();
		const env: Record<string, string> = {};
		for (const name of ["PATH", "TMPDIR", "LANG"])
			if (process.env[name]) env[name] = process.env[name] as string;
		Object.assign(env, {
			PI_BOT_DATA: dataDir,
			PI_BOT_SANDBOX: "off",
			PI_BOT_PORT: "0",
			HOME: dataDir,
			PI_BOT_AUTH: path.join(dataDir, "no-auth.json"),
			PI_BOT_TAILSCALE_PATH: binary,
			...extra,
		});
		const child = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
		return {
			child,
			exited,
			out: () => out,
			err: () => err,
			cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
		};
	};

	const loopback = fake(t);
	const onLoopback = start(loopback.binary, {});
	try {
		await until(
			() => /Sign in/.test(onLoopback.out()),
			30_000,
			`start (stderr: ${onLoopback.err()})`,
		);
		await until(() => loopback.argv().length >= 2, 15_000, "the boot read");
		onLoopback.child.kill("SIGTERM");
		assert.equal(await onLoopback.exited, 0, onLoopback.err());
		assert.deepEqual(loopback.argv(), READS, "read once at start, nothing else until the stop");
		assert.doesNotMatch(onLoopback.out() + onLoopback.err(), /could not read/);
	} finally {
		onLoopback.child.kill("SIGKILL");
		onLoopback.cleanup();
	}

	const remote = fake(t);
	const offLoopback = start(remote.binary, { PI_BOT_HOST: "0.0.0.0", PI_BOT_ALLOW_REMOTE: "1" });
	try {
		await until(
			() => /Sign in/.test(offLoopback.out()),
			30_000,
			`start (stderr: ${offLoopback.err()})`,
		);
		await sleep(500);
		assert.equal(remote.ran(), false, "no Tailscale program was run");
		offLoopback.child.kill("SIGTERM");
		assert.equal(await offLoopback.exited, 0, offLoopback.err());
	} finally {
		offLoopback.child.kill("SIGKILL");
		offLoopback.cleanup();
	}
});

test("the hand-off re-reads: Serve switched off, or Funnel switched on, outside pi-bot means no link, and the name goes at that read", async (t) => {
	await rig(t, async (r) => {
		r.queue(F.RUNNING, F.OFF, "@ok", F.ON);
		assert.deepEqual((await r.request("POST", "/api/secure-access/on")).json, ON);
		// Changed outside pi-bot: the held state still says on until something reads.
		assert.equal((await r.request("GET", "/api/server", { host: r.name })).status, 200, "held: on");
		r.queue(F.RUNNING, F.OFF);
		const off = await r.request("POST", "/api/secure-access/handoff");
		assert.equal(off.status, 409, off.text);
		assert.deepEqual(off.json, { error: "secure access is not on" });
		assert.equal(r.minted(), 0, "no link, no token");
		assert.equal(r.web.secureAccess?.has(r.name), false, "the name follows the fresh read");
		assert.equal((await r.request("GET", "/api/server", { host: r.name })).status, 403);
		assert.deepEqual((await state(r)).json, { state: "ready-off", canTurnOff: false });
		// Funnel switched on by something else: a public address gets no sign-in link either.
		r.queue(F.RUNNING, F.OFF, "@ok", F.ON);
		await r.request("POST", "/api/secure-access/on");
		r.queue(F.RUNNING, F.FOREIGN_EXPOSED);
		assert.equal((await r.request("POST", "/api/secure-access/handoff")).status, 409);
		assert.equal(r.minted(), 0, "none for a public address either");
		assert.deepEqual((await state(r)).json, {
			state: "exposed",
			address: ADDRESS,
			canTurnOff: false,
		});
		assert.equal((await r.request("GET", "/api/server", { host: r.name })).status, 403);
		// A request refused before the read reads nothing.
		const before = r.argv().length;
		assert.equal(
			(await r.request("POST", "/api/secure-access/handoff", { host: r.name })).status,
			403,
		);
		assert.equal(r.argv().length, before);
		assert.equal(r.minted(), 0, "nothing was minted anywhere in this test");
	});
});

test("a socket bound anywhere but 127.0.0.1 cannot be reached through Serve (::1 here): unavailable, and nothing is run", async (t) => {
	await rig(
		t,
		async (r) => {
			assert.match(r.web.url, /^http:\/\/\[::1\]:\d+$/, "really bound on ::1");
			assert.deepEqual((await state(r)).json, { state: "unavailable", canTurnOff: false });
			assert.equal(r.web.secureAccess, undefined);
			assert.equal(r.ran(), false, "no Tailscale program was run");
			for (const p of [
				"/api/secure-access/on",
				"/api/secure-access/off",
				"/api/secure-access/handoff",
			])
				assert.equal((await r.request("POST", p)).status, 404, p);
		},
		{ host: "::1" },
	);
});

test("a hung turn-on: error once the deadline passes (300 ms here), the name stays refused, and the run is not re-read", async (t) => {
	await rig(
		t,
		async (r) => {
			r.queue(F.RUNNING, F.OFF, "@hang", F.ON);
			const on = await r.request("POST", "/api/secure-access/on");
			assert.deepEqual(on.json, { state: "error", canTurnOff: false }, on.text);
			assert.equal(
				(await r.request("GET", "/api/server", { host: r.name })).status,
				403,
				"never on",
			);
			assert.deepEqual((await state(r)).json, { state: "error", canTurnOff: false });
			assert.deepEqual(r.argv(), [...READS, turnOnFor(r)], "the write ran once, nothing after it");
		},
		{ serveDeadlineMs: 300 },
	);
});

test("an in-flight turn-off: the name is answered only until the run has ended, then refused", async (t) => {
	await rig(
		t,
		async (r) => {
			r.queue(F.RUNNING, F.OFF, "@ok", F.ON);
			await r.request("POST", "/api/secure-access/on");
			// The `off` run hangs: while it is in flight the held state is still `on`.
			r.queue(F.RUNNING, F.ON, "@hang");
			const off = r.request("POST", "/api/secure-access/off");
			await until(() => existsSync(path.join(r.dir, "pid")), 5000, "the hung run");
			assert.equal(
				(await r.request("GET", "/api/server", { host: r.name })).status,
				200,
				"in flight",
			);
			const reply = await off;
			assert.deepEqual(
				reply.json,
				{ state: "error", canTurnOff: false },
				"a hung run is a failed one",
			);
			assert.equal(
				(await r.request("GET", "/api/server", { host: r.name })).status,
				403,
				"once it has ended",
			);
			// A clean run: refused as soon as its read-back says off.
			r.queue(F.RUNNING, F.OFF, "@ok", F.ON);
			await r.request("POST", "/api/secure-access/on");
			r.queue(F.RUNNING, F.ON, "@ok", F.OFF);
			assert.deepEqual((await r.request("POST", "/api/secure-access/off")).json, {
				state: "ready-off",
				canTurnOff: false,
			});
			assert.equal((await r.request("GET", "/api/server", { host: r.name })).status, 403);
		},
		{ serveDeadlineMs: 400 },
	);
});

test("two Turn on at once: `serve` runs once, and both answer on", async (t) => {
	await rig(t, async (r) => {
		// Whichever request S1 takes first does the write; the other reads `on` and writes nothing.
		r.queue(F.RUNNING, F.OFF, "@ok", F.ON, F.RUNNING, F.ON);
		const replies = await Promise.all([
			r.request("POST", "/api/secure-access/on"),
			r.request("POST", "/api/secure-access/on"),
		]);
		assert.deepEqual(
			replies.map((reply) => reply.json),
			[ON, ON],
		);
		assert.equal(r.argv().filter((argv) => argv[1] === "--bg").length, 1, "one `serve`");
		assert.equal(r.argv().length, 6);
	});
});

test("nothing but S1's four argv ran anywhere in this file", () => {
	assert.ok(everyArgv.length > 10, "the runs were collected");
	const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
	const known = (argv: string[]) =>
		same(argv, STATUS) ||
		same(argv, SERVE_STATUS) ||
		same(argv, TURN_OFF) ||
		(argv.length === 6 &&
			same(argv.slice(0, 5), TURN_ON) &&
			/^http:\/\/127\.0\.0\.1:\d+$/.test(argv[5] ?? ""));
	for (const argv of everyArgv) {
		assert.ok(known(argv), `unexpected argv ${JSON.stringify(argv)}`);
		assert.ok(
			!argv.some((arg) => /funnel|reset/i.test(arg)),
			`funnel or reset in ${JSON.stringify(argv)}`,
		);
	}
});

test("the hand-off mints no link for a caller signed out while the state was read", async (t) => {
	await rig(t, async (r) => {
		r.queue(F.RUNNING, F.ON);
		await refresh(r);
		r.queue(F.RUNNING, F.ON);
		const access = r.web.secureAccess as SecureAccess;
		const read = access.refresh.bind(access);
		const slow = t.mock.method(access, "refresh", async () => {
			assert.equal((await r.request("POST", "/api/sessions/revoke-all")).status, 200);
			return read();
		});
		const handoff = await r.request("POST", "/api/secure-access/handoff");
		slow.mock.restore();
		assert.equal(handoff.status, 401, handoff.text);
		assert.equal(r.minted(), 0);
	});
});

test("a WebSocket upgrade carrying Tailscale-Funnel-Request is refused with 403", async (t) => {
	await rig(t, async (r) => {
		const net = await import("node:net");
		const response = await new Promise<string>((resolve, reject) => {
			const socket = net.connect({ host: "127.0.0.1", port: r.web.port });
			let data = "";
			socket.on("connect", () => {
				socket.write(
					[
						"GET /api/voice/live/ws?bot=pi HTTP/1.1",
						`Host: 127.0.0.1:${r.web.port}`,
						`Origin: ${r.web.url}`,
						`Cookie: ${r.cookie}`,
						"Upgrade: websocket",
						"Connection: Upgrade",
						"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
						"Sec-WebSocket-Version: 13",
						"Tailscale-Funnel-Request: ?",
						"",
						"",
					].join("\r\n"),
				);
			});
			socket.on("data", (chunk) => {
				data += chunk.toString("utf8");
			});
			socket.on("end", () => resolve(data));
			socket.on("error", reject);
		});
		assert.match(response, /^HTTP\/1\.1 403 Forbidden/i);
	});
});
