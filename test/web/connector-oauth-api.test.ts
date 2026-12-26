// The app catalog's sign-in routes over REAL HTTP (docs/app-catalog-design.md §5, §9, PR C), against the fake issuer of
// test/helpers/fake-oauth-issuer.ts. The server is plain http on loopback, so a request that must look like it came through
// the secure address carries `Origin: https://<same host:port>` (which `checkOrigin` accepts: same host, https scheme).
// Pins: the callback is the shell without any cookie and echoes nothing; the shell's POST finishes and the vault holds the
// grant; wrong state, another session, expired, replayed, cross-site and http-origin requests are refused; Disconnect deletes
// the grant; and what a provider says never reaches a response, a log or the vault.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, mock, test } from "node:test";
import { buildUi } from "../../scripts/build-ui.ts";
import { OAUTH_ATTEMPT_TTL_MS } from "../../src/core/connector-oauth.ts";
import { SESSION_COOKIE } from "../../src/web/auth.ts";
import { HTML_CSP } from "../../src/web/page.ts";
import { Issuer, json, PUBLIC_DNS } from "../helpers/fake-oauth-issuer.ts";
import { type Harnessed, type Reply, withServer } from "./helpers.ts";

const CANARY = "CANARY-provider-text";
const SERVER = "app-todoist";
const CALLBACK = "/api/connectors/oauth/callback/todoist";

let uiDir = "";
before(async () => {
	uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-oauth-ui-"));
	await buildUi(uiDir);
});
after(() => rmSync(uiDir, { recursive: true, force: true }));

type Rig = { h: Harnessed; issuer: Issuer; clock: { t: number }; secure: string; stderr: string[] };

/** A server whose OAuth traffic goes to the fake issuer; `stderr` collects everything written to it. */
async function withOAuth(run: (rig: Rig) => Promise<void>): Promise<void> {
	const issuer = new Issuer();
	const clock = { t: Date.now() };
	const stderr: string[] = [];
	const spy = mock.method(process.stderr, "write", (chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	});
	try {
		await withServer(
			(h) => run({ h, issuer, clock, secure: h.origin.replace("http:", "https:"), stderr }),
			{
				uiDir,
				now: () => clock.t,
				connectors: { oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS } },
			},
		);
	} finally {
		spy.mock.restore();
	}
}

const start = (r: Rig, headers: Record<string, string | undefined> = { Origin: r.secure }) =>
	r.h.request("POST", "/api/connectors/oauth/start", { body: { presetId: "todoist" }, headers });

/** Start a sign-in as the owner over the secure origin; returns its `state`. */
async function begin(r: Rig): Promise<string> {
	const started = await start(r);
	assert.equal(started.json.kind, "redirect", started.text);
	r.issuer.challenge(started.json.authorizeUrl);
	return new URL(started.json.authorizeUrl).searchParams.get("state") as string;
}

const finish = (
	r: Rig,
	body: Record<string, unknown>,
	options: { headers?: Record<string, string | undefined>; cookie?: boolean | string } = {},
): Promise<Reply> =>
	r.h.request("POST", "/api/connectors/oauth/finish", {
		body: { presetId: "todoist", ...body },
		headers: { Origin: r.secure, ...options.headers },
		...(options.cookie === undefined ? {} : { cookie: options.cookie }),
	});

const grant = async (r: Rig) => (await r.h.bot.connectors.vault.readOAuth(SERVER, "default")).state;
const everything = (r: Rig, ...replies: Reply[]) =>
	[
		...r.stderr,
		...replies.map((reply) => reply.text),
		...Object.values(replies[0]?.headers ?? {}),
	].join("\n");

test("the callback is the shell without any cookie, and nothing the provider sent is echoed, logged or cached", async () => {
	await withOAuth(async (r) => {
		const query = `?code=SECRET-code&state=SECRET-state&iss=x&error_description=${CANARY}`;
		const reply = await r.h.request("GET", `${CALLBACK}${query}`, { cookie: false });
		assert.equal(reply.status, 200);
		assert.match(String(reply.headers["content-type"]), /^text\/html/);
		assert.equal(reply.headers["content-security-policy"], HTML_CSP);
		assert.equal(reply.headers["cache-control"], "no-store");
		assert.equal(reply.headers["set-cookie"], undefined);
		assert.match(reply.text, /<script[^>]*src="\/app\.js"/);
		for (const secret of ["SECRET-code", "SECRET-state", CANARY])
			assert.equal(everything(r, reply).includes(secret), false, `${secret} is not echoed`);
		assert.equal(
			(await r.h.request("GET", "/api/connectors/oauth/callback/nope", { cookie: false })).status,
			401,
			"only the three apps have a shell",
		);
		assert.equal((await r.h.request("POST", CALLBACK, { cookie: false })).status, 405);
		assert.equal(
			r.issuer.tokenCalls.length + r.issuer.registrations,
			0,
			"the query started nothing",
		);
	});
});

test("start builds the redirect from the request's own https Origin; the shell's POST finishes and the vault holds the grant", async () => {
	await withOAuth(async (r) => {
		const started = await start(r);
		assert.equal(started.status, 200);
		const url = new URL(started.json.authorizeUrl);
		assert.equal(url.searchParams.get("redirect_uri"), `${r.secure}${CALLBACK}`);
		assert.equal(typeof started.json.expiresAt, "number");
		assert.equal(
			JSON.stringify(started.json).includes("state="),
			true,
			"the authorize URL carries the state",
		);
		// No body field chooses an address.
		for (const field of ["origin", "redirectUrl", "redirect_uri"]) {
			const refused = await r.h.request("POST", "/api/connectors/oauth/start", {
				body: { presetId: "todoist", [field]: "https://evil.example" },
				headers: { Origin: r.secure },
			});
			assert.equal(refused.status, 400, field);
		}
		r.issuer.challenge(started.json.authorizeUrl);
		const state = url.searchParams.get("state") as string;
		assert.equal(await grant(r), "missing");
		const done = await finish(r, { state, code: "good-code", iss: "https://todoist.com" });
		assert.deepEqual(done.json, { kind: "connected" });
		assert.equal(await grant(r), "present");
		const listed = await r.h.get("/api/connectors/servers");
		assert.equal(
			listed.json.presets.find((p: { id: string }) => p.id === "todoist").connected,
			true,
		);
		assert.equal(listed.text.includes("access-1"), false, "no token in the catalog");
	});
});

test("unavailable over plain http and unauthenticated start and finish are refused", async () => {
	await withOAuth(async (r) => {
		const http = await start(r, { Origin: r.h.origin });
		assert.deepEqual(http.json, { kind: "unavailable" });
		assert.equal(r.issuer.registrations, 0, "nothing was contacted");
		const noCookie = (path: string) =>
			r.h.request("POST", path, {
				cookie: false,
				body: { presetId: "todoist" },
				headers: { Origin: r.secure },
			});
		assert.equal((await noCookie("/api/connectors/oauth/start")).status, 401);
		assert.equal((await noCookie("/api/connectors/oauth/finish")).status, 401);
		assert.equal(
			(
				await r.h.request("DELETE", "/api/connectors/oauth/accounts/todoist/default", {
					cookie: false,
				})
			).status,
			401,
		);
		assert.equal(
			(
				await r.h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "nope" },
					headers: { Origin: r.secure },
				})
			).status,
			400,
		);
	});
});

test("finish refuses a wrong state, another app, another session, an expired attempt and a replay", async () => {
	await withOAuth(async (r) => {
		const state = await begin(r);
		assert.deepEqual((await finish(r, { state: "wrong", code: "good-code" })).json, {
			kind: "expired",
		});
		assert.deepEqual(
			(await finish(r, { state: state, code: "good-code", presetId: "notion" })).json,
			{ kind: "expired" },
		);
		const other = `${SESSION_COOKIE}=${r.h.auth.createSession()}`;
		assert.deepEqual((await finish(r, { state, code: "good-code" }, { cookie: other })).json, {
			kind: "expired",
		});
		assert.equal(r.issuer.tokenCalls.length, 0, "no refusal reached the provider");
		// Those refusals did not burn the attempt: the owner's own session still finishes it, once.
		assert.deepEqual((await finish(r, { state, code: "good-code" })).json, { kind: "connected" });
		assert.deepEqual((await finish(r, { state, code: "good-code" })).json, { kind: "expired" });
		assert.equal(r.issuer.tokenCalls.length, 1, "the replay never reached the provider");

		const late = await begin(r);
		r.clock.t += OAUTH_ATTEMPT_TTL_MS + 1;
		assert.deepEqual((await finish(r, { state: late, code: "good-code" })).json, {
			kind: "expired",
		});
		assert.equal(r.issuer.tokenCalls.length, 1, "an expired code is never exchanged");
	});
});

test("finish refuses a cross-site request, a foreign or missing Origin and an http origin, and keeps the attempt", async () => {
	await withOAuth(async (r) => {
		const state = await begin(r);
		const body = { state, code: "good-code" };
		const refused = [
			await finish(r, body, { headers: { Origin: "https://evil.example" } }),
			await finish(r, body, { headers: { Origin: undefined } }),
			await finish(r, body, { headers: { "Sec-Fetch-Site": "cross-site" } }),
			await finish(r, body, { headers: { "Sec-Fetch-Site": "same-site" } }),
			await finish(r, body, { headers: { Origin: r.h.origin } }), // http, even though it equals Host
		];
		assert.deepEqual(
			refused.map((reply) => reply.status),
			[403, 403, 403, 403, 403],
		);
		assert.equal(r.issuer.tokenCalls.length, 0);
		assert.equal(await grant(r), "missing");
		assert.deepEqual(
			(await finish(r, body)).json,
			{ kind: "connected" },
			"the attempt survived them",
		);
		// Shapes: both or neither of code and error, unknown fields, a code too long to be one.
		const again = await begin(r);
		for (const bad of [
			{ state: again, code: "c", error: "access_denied" },
			{ state: again },
			{ state: again, code: "c", extra: 1 },
			{ state: again, code: "c".repeat(5000) },
		]) {
			const reply = await finish(r, bad);
			assert.equal(reply.status, 400);
			assert.equal(reply.text.includes("ccccc"), false, "a refused value is never echoed");
		}
	});
});

test("a cancelled sign-in is cancelled and burns the attempt; the provider's text is never echoed", async () => {
	await withOAuth(async (r) => {
		const state = await begin(r);
		const cancelled = await finish(r, { state, error: `access_denied ${CANARY}` });
		assert.deepEqual(cancelled.json, { kind: "cancelled" });
		assert.deepEqual((await finish(r, { state, code: "good-code" })).json, { kind: "expired" });
		assert.equal(r.issuer.tokenCalls.length, 0);

		const failing = await begin(r);
		r.issuer.fail = () =>
			json({ error: "invalid_grant", error_description: `${CANARY} description` }, 400);
		const failed = await finish(r, { state: failing, code: `code-${CANARY}` });
		assert.deepEqual(failed.json, { kind: "failed", reason: "provider" });
		assert.equal(await grant(r), "missing", "a failed exchange writes nothing");
		const all = everything(r, failed, cancelled);
		assert.equal(
			all.includes(CANARY),
			false,
			"neither the description nor the code is in a response or a log",
		);
		const vaultFile = path.join(r.h.dataDir, "state", "vault.json");
		assert.equal(existsSync(vaultFile) && readFileSync(vaultFile, "utf8").includes(CANARY), false);
	});
});

test("disconnect deletes the grant through the vault, the catalog says so, and a pending attempt dies with it", async () => {
	await withOAuth(async (r) => {
		assert.deepEqual((await finish(r, { state: await begin(r), code: "good-code" })).json, {
			kind: "connected",
		});
		const pendingState = await begin(r);
		const gone = await r.h.request("DELETE", "/api/connectors/oauth/accounts/todoist/default");
		assert.deepEqual(gone.json, { presetId: "todoist", account: "default", disconnected: true });
		assert.equal(await grant(r), "missing");
		const listed = await r.h.get("/api/connectors/servers");
		assert.equal(
			listed.json.presets.find((p: { id: string }) => p.id === "todoist").connected,
			false,
		);
		assert.deepEqual((await finish(r, { state: pendingState, code: "good-code" })).json, {
			kind: "expired",
		});
		const workGone = await r.h.request("DELETE", "/api/connectors/oauth/accounts/todoist/work");
		assert.equal(workGone.status, 200);
		assert.deepEqual(workGone.json, { presetId: "todoist", account: "work", disconnected: true });
		assert.equal(
			(await r.h.request("DELETE", "/api/connectors/oauth/accounts/todoist/-bad")).status,
			400,
		);
		assert.equal(
			(await r.h.request("DELETE", "/api/connectors/oauth/accounts/nope/default")).status,
			404,
		);
		assert.equal(
			(
				await r.h.request("DELETE", "/api/connectors/oauth/accounts/todoist/default", {
					headers: { Origin: "https://evil.example" },
				})
			).status,
			403,
		);
	});
});
