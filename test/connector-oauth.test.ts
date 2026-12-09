// The app catalog's OAuth core (docs/app-catalog-design.md §3, §6, PR B2): start, finish, refresh and the AuthProvider, run
// through the real `connectors.ts` gate against a fake issuer. No network: the issuer answers on the injected socket of
// `createOAuthFetch` (the seam test/connector-oauth-fetch.test.ts uses) on todoist.com, the resource's metadata comes from
// ai.todoist.net on that same socket, and the MCP traffic (ai.todoist.net/mcp) reaches the local fake MCP server through the
// connectors' own `fetch` option, so the origin gate and the 401 retry are the shipped ones.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import type { McpFetch } from "@earendil-works/pi-mcp";
import {
	ConnectorOAuthReconnectError,
	ConnectorOAuthUnavailableError,
	OAUTH_ATTEMPT_TTL_MS,
} from "../src/core/connector-oauth.ts";
import {
	ConnectorNeedsReconnectError,
	type Connectors,
	createConnectors,
} from "../src/core/connectors.ts";
import { type FakeMcpServer, startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { Issuer, json, MCP_URL, PUBLIC_DNS, REDIRECT } from "./helpers/fake-oauth-issuer.ts";

const SERVER = "app-todoist";
const CANARY = "CANARY-issuer-secret-text";
type Rig = {
	dir: string;
	issuer: Issuer;
	mcp: FakeMcpServer;
	connectors: Connectors;
	now: { t: number };
	/** Makes ai.todoist.net/mcp answer 403 insufficient_scope while true. */
	scopeShort: { on: boolean };
	reopen(): Connectors;
	stop(): Promise<void>;
};

async function rig(): Promise<Rig> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-connector-oauth-"));
	const issuer = new Issuer();
	const mcp = await startFakeMcpServer({ accepted: [] });
	issuer.onToken = (access) => mcp.accepted.push(access);
	const now = { t: Date.UTC(2026, 10, 23, 9) };
	const scopeShort = { on: false };
	const mcpFetch: McpFetch = async (input, init) => {
		const url = new URL(input.toString());
		assert.equal(url.origin, "https://ai.todoist.net", "MCP traffic only reaches the resource");
		if (scopeShort.on)
			return new Response(null, {
				status: 403,
				headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="data:admin"' },
			});
		return fetch(mcp.url, init);
	};
	const open = (): Connectors =>
		createConnectors({
			dataDir: dir,
			servers: [{ name: SERVER, url: MCP_URL, auth: { kind: "mcp-oauth" } }],
			now: () => now.t,
			fetch: mcpFetch,
			oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
			approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
		});
	const opened = [open()];
	return {
		dir,
		issuer,
		mcp,
		now,
		scopeShort,
		get connectors() {
			return opened[opened.length - 1] as Connectors;
		},
		reopen() {
			const next = open();
			opened.push(next);
			return next;
		},
		async stop() {
			for (const connectors of opened) await connectors.close();
			await mcp.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Start and finish a sign-in; returns the state used. */
async function signIn(r: Rig, connectors = r.connectors): Promise<string> {
	const started = await connectors.oauth.start("todoist", REDIRECT);
	assert.equal(started.kind, "redirect");
	if (started.kind !== "redirect") throw new Error("unreachable");
	r.issuer.challenge(started.authorizeUrl);
	assert.deepEqual(await connectors.oauth.finish("todoist", started.state, "good-code"), {
		kind: "connected",
	});
	return started.state;
}

const vaultFile = (r: Rig) => path.join(r.dir, "state", "vault.json");
const token = (r: Rig) => r.connectors.oauth.authProvider(SERVER, "default").token();
const unauthorized = (r: Rig, stale: string | undefined) =>
	r.connectors.oauth.authProvider(SERVER, "default").onUnauthorized?.({
		response: new Response(null, {
			status: 401,
			headers: { "www-authenticate": 'Bearer realm="x"' },
		}),
		serverUrl: new URL(MCP_URL),
		fetch: globalThis.fetch,
		...(stale === undefined ? {} : { token: stale }),
	});

test("start -> finish -> tools/list through the connection gate, with the stored grant and nothing else persisted", async () => {
	const r = await rig();
	try {
		// Not signed in: the gate fails closed as a Reconnect and nothing reaches the server.
		await assert.rejects(() => r.connectors.catalog(SERVER), ConnectorNeedsReconnectError);
		assert.deepEqual(r.mcp.hits, []);

		const started = await r.connectors.oauth.start("todoist", REDIRECT);
		assert.equal(started.kind, "redirect");
		if (started.kind !== "redirect") throw new Error("unreachable");
		const url = new URL(started.authorizeUrl);
		assert.equal(url.origin + url.pathname, "https://todoist.com/oauth/authorize");
		assert.equal(url.searchParams.get("code_challenge_method"), "S256");
		assert.equal(url.searchParams.get("state"), started.state);
		assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
		assert.equal(url.searchParams.get("scope"), "data:read_write");
		assert.equal(url.searchParams.get("resource"), MCP_URL);
		// Pending state is memory only: nothing in the vault yet.
		assert.equal((await r.connectors.vault.readOAuth(SERVER, "default")).state, "missing");

		// A wrong state is expired; a second start replaces the first (one attempt per preset); an attempt finished with
		// another preset is expired AND consumed; a replay of a finished one is expired.
		assert.deepEqual(await r.connectors.oauth.finish("todoist", "nope", "good-code"), {
			kind: "expired",
		});
		const second = await r.connectors.oauth.start("todoist", REDIRECT);
		if (second.kind !== "redirect") throw new Error("unreachable");
		assert.deepEqual(await r.connectors.oauth.finish("todoist", started.state, "good-code"), {
			kind: "expired",
		});
		assert.deepEqual(await r.connectors.oauth.finish("notion", second.state, "good-code"), {
			kind: "expired",
		});
		const third = await r.connectors.oauth.start("todoist", REDIRECT);
		if (third.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(third.authorizeUrl);
		assert.deepEqual(await r.connectors.oauth.finish("todoist", third.state, "good-code"), {
			kind: "connected",
		});
		assert.deepEqual(await r.connectors.oauth.finish("todoist", third.state, "good-code"), {
			kind: "expired",
		});

		const tools = await r.connectors.catalog(SERVER);
		assert.ok(tools.some((tool) => tool.name === "lookup"));
		assert.ok(r.mcp.hits.length > 0);

		// The file holds the grant and never the attempt's verifier or state.
		const file = readFileSync(vaultFile(r), "utf8");
		assert.match(file, /connector-oauth:app-todoist:default/);
		for (const secret of [...r.issuer.verifiers, third.state, "codeVerifier", "oauthState"])
			assert.equal(file.includes(secret), false, secret);
		assert.equal((await r.connectors.vault.readOAuth(SERVER, "default")).state, "present");
	} finally {
		await r.stop();
	}
});

test("a token inside the skew window is refreshed first and the rotated refresh token is saved; outside it nothing is", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal(await token(r), "access-1");
		r.now.t += 3600_000 - 31_000; // 31 s left: outside the 30 s skew
		assert.equal(await token(r), "access-1");
		assert.equal(r.issuer.tokenCalls.length, 1);
		r.now.t += 2_000; // 29 s left
		assert.equal(await token(r), "access-2");
		assert.equal(r.issuer.tokenCalls.length, 2);
		assert.equal(r.issuer.tokenCalls[1]?.grant_type, "refresh_token");
		assert.equal(r.issuer.tokenCalls[1]?.resource, MCP_URL);
		const read = await r.connectors.vault.readOAuth(SERVER, "default");
		assert.ok(read.state === "present");
		assert.equal(read.grant.tokens.refresh_token, "refresh-2");
		assert.equal(
			read.grant.tokens.scope,
			"data:read_write",
			"a refresh naming no scope keeps the grant's",
		);
		assert.equal(read.grant.tokensExpireAt, r.now.t + 3600_000);
		// A refresh the server refuses falls through: the old token goes out and the server's 401 decides.
		r.now.t += 3600_000;
		r.issuer.fail = () => json({ error: "invalid_grant" }, 400);
		assert.equal(await token(r), "access-2");
	} finally {
		await r.stop();
	}
});

test("concurrent 401s trigger exactly one refresh, through the gate and on the provider", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.mcp.accepted.length = 0; // the server forgets access-1: every request is a 401
		r.issuer.onToken = (access) => r.mcp.accepted.push(access);
		// Through the real path: a fresh connection whose handshake is refused, refreshed once, retried and listed.
		await r.connectors.close();
		const tools = await r.connectors.catalog(SERVER);
		assert.ok(tools.length > 0);
		assert.equal(
			r.issuer.tokenCalls.filter((call) => call.grant_type === "refresh_token").length,
			1,
		);
		assert.equal(await token(r), "access-2");
		// Five requests refused with the same token at once, and a late one with it after the refresh: still one refresh.
		const burst = await Promise.all([1, 2, 3, 4, 5].map(() => unauthorized(r, "access-2")));
		assert.equal(burst.length, 5);
		await unauthorized(r, "access-2");
		assert.equal(
			r.issuer.tokenCalls.filter((call) => call.grant_type === "refresh_token").length,
			2,
		);
		assert.equal(await token(r), "access-3");
	} finally {
		await r.stop();
	}
});

test("insufficient_scope is a Reconnect: no refresh, no broader scope asked, and the status says reconnect", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const before = r.issuer.tokenCalls.length;
		r.scopeShort.on = true;
		await r.connectors.close();
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(
			() => r.connectors.install("alpha", { server: SERVER, tools: {} }),
			ConnectorNeedsReconnectError,
		);
		assert.equal(
			r.issuer.tokenCalls.length,
			before,
			"a refresh keeps the granted scope: none was made",
		);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, "default"), true);
		const [status] = r.connectors.status("alpha");
		assert.equal(status?.state, "reconnect");
		assert.equal(status?.detail, "the app-todoist connector needs you to sign in again");
		// Signing in again clears it.
		r.scopeShort.on = false;
		await signIn(r);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, "default"), false);
	} finally {
		await r.stop();
	}
});

test("a refresh that completes after a Disconnect saves nothing", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const release = r.issuer.holdTokens();
		const refreshing = unauthorized(r, "access-1");
		await r.issuer.arrived; // the refresh is at the issuer, its answer not yet back
		await r.connectors.oauth.disconnect("todoist");
		release();
		await assert.rejects(() => Promise.resolve(refreshing), ConnectorOAuthReconnectError);
		assert.equal(
			r.issuer.tokenCalls.length,
			2,
			"the refresh did reach the issuer and was answered",
		);
		assert.equal((await r.connectors.vault.readOAuth(SERVER, "default")).state, "missing");
		assert.equal(readFileSync(vaultFile(r), "utf8").includes("access-2"), false);
		await assert.rejects(() => r.connectors.catalog(SERVER), ConnectorNeedsReconnectError);
	} finally {
		await r.stop();
	}
});

test("a restart keeps the grant and loses the pending attempt; Disconnect deletes the grant", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const pending = await r.connectors.oauth.start("todoist", REDIRECT);
		assert.equal(pending.kind, "redirect");
		assert.equal(r.issuer.registrations, 1, "the client registered for this redirect is reused");
		await r.connectors.close();
		const again = r.reopen();
		const refreshes = r.issuer.tokenCalls.length;
		assert.ok(
			(await again.catalog(SERVER)).length > 0,
			"the stored grant connects with no new sign-in",
		);
		assert.equal(r.issuer.tokenCalls.length, refreshes);
		if (pending.kind !== "redirect") throw new Error("unreachable");
		assert.deepEqual(await again.oauth.finish("todoist", pending.state, "good-code"), {
			kind: "expired",
		});

		await again.oauth.disconnect("todoist");
		assert.equal((await again.vault.readOAuth(SERVER, "default")).state, "missing");
		assert.equal(readFileSync(vaultFile(r), "utf8").includes("connector-oauth:"), false);
		await again.close();
		await assert.rejects(() => r.reopen().catalog(SERVER), ConnectorNeedsReconnectError);
	} finally {
		await r.stop();
	}
});

test("a server named for an app but at another address never receives the grant", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const other = createConnectors({
			dataDir: r.dir,
			servers: [{ name: SERVER, url: "https://evil.example/mcp", auth: { kind: "mcp-oauth" } }],
			fetch: async () => {
				throw new Error("must not be reached");
			},
			approvals: {} as never,
		});
		await assert.rejects(() => other.catalog(SERVER), /not the catalog app/);
		await other.close();
	} finally {
		await r.stop();
	}
});

test("redaction: nothing the issuer says reaches a thrown message, a status, a log or the vault", async () => {
	const r = await rig();
	const logged: string[] = [];
	const write = mock.method(process.stderr, "write", (chunk: unknown) => {
		logged.push(String(chunk));
		return true;
	});
	const seen: string[] = [];
	const see = (value: unknown) => {
		seen.push(
			value instanceof Error
				? `${value.name} ${value.message} ${value.stack} ${String(value.cause)}`
				: JSON.stringify(value),
		);
	};
	const bodies = [
		() => json({ error: "invalid_grant", error_description: `${CANARY} description` }, 400),
		() => new Response(`${CANARY} body`, { status: 500 }),
		() => json({ error: "server_error", error_description: `${CANARY} again` }, 503),
	];
	try {
		// Start: the registration is refused with a body that names the canary.
		for (const body of bodies) {
			r.issuer.fail = body;
			see(await r.connectors.oauth.start("todoist", REDIRECT));
		}
		r.issuer.fail = undefined;
		// Finish: the code exchange is refused.
		for (const body of bodies) {
			const started = await r.connectors.oauth.start("todoist", REDIRECT);
			if (started.kind !== "redirect") throw new Error("unreachable");
			r.issuer.challenge(started.authorizeUrl);
			r.issuer.fail = body;
			const finished = await r.connectors.oauth.finish("todoist", started.state, "good-code");
			assert.equal(finished.kind, "failed");
			see(finished);
			r.issuer.fail = undefined;
		}
		await signIn(r);
		// Refresh: refused (a Reconnect) or faulting (unavailable), on the provider and through the gate with its status.
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		for (const [index, body] of bodies.entries()) {
			r.issuer.fail = body;
			const error = await Promise.resolve(unauthorized(r, await token(r))).catch((e: unknown) => e);
			assert.ok(
				error instanceof
					(index === 0 ? ConnectorOAuthReconnectError : ConnectorOAuthUnavailableError),
				String(error),
			);
			see(error);
			await r.connectors.close();
			r.mcp.accepted.length = 0;
			await assert.rejects(
				() => r.connectors.install("alpha", { server: SERVER, tools: {} }),
				(e: unknown) => {
					see(e);
					return true;
				},
			);
			see(r.connectors.status("alpha"));
			r.issuer.fail = undefined;
			r.mcp.accepted.push(String(await token(r)));
		}
		const everything = [...seen, ...logged].join("\n");
		assert.ok(seen.length >= 9);
		assert.equal(everything.includes(CANARY), false);
		assert.equal(/HTTP \d{3}:/.test(everything), false);
		assert.equal(readFileSync(vaultFile(r), "utf8").includes(CANARY), false);
	} finally {
		write.mock.restore();
		await r.stop();
	}
});

test("a refresh that started from the old grant does not overwrite a sign-in that finished while it was in flight", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const next = await r.connectors.oauth.start("todoist", REDIRECT);
		if (next.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(next.authorizeUrl);
		const release = r.issuer.holdTokens();
		const refreshing = unauthorized(r, "access-1");
		await r.issuer.arrived; // minted access-2 from the old grant; its answer is held
		assert.deepEqual(await r.connectors.oauth.finish("todoist", next.state, "good-code"), {
			kind: "connected",
		});
		release();
		await refreshing; // superseded, not an error: the stored grant is newer
		const read = await r.connectors.vault.readOAuth(SERVER, "default");
		assert.ok(read.state === "present");
		assert.equal(
			read.grant.tokens.access_token,
			"access-3",
			"the finish's grant, not the refresh's access-2",
		);
		assert.equal(read.grant.tokens.refresh_token, "refresh-3");
		assert.equal(await token(r), "access-3");
	} finally {
		await r.stop();
	}
});

test("a refresh that succeeds clears the reconnect flag an earlier refusal set", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		r.issuer.fail = () => json({ error: "invalid_grant" }, 400);
		await assert.rejects(
			() => Promise.resolve(unauthorized(r, "access-1")),
			ConnectorOAuthReconnectError,
		);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, "default"), true);
		r.issuer.fail = undefined;
		await unauthorized(r, "access-1");
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, "default"), false);
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
	} finally {
		await r.stop();
	}
});

test("an attempt finished after its TTL is expired and consumed; starting again keeps only the newest attempt", async () => {
	const r = await rig();
	try {
		const old = await r.connectors.oauth.start("todoist", REDIRECT);
		if (old.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(old.authorizeUrl);
		const start = r.now.t;
		r.now.t = start + OAUTH_ATTEMPT_TTL_MS + 1;
		assert.deepEqual(await r.connectors.oauth.finish("todoist", old.state, "good-code"), {
			kind: "expired",
		});
		r.now.t = start; // the clock back inside the window: the attempt is gone, not merely late
		assert.deepEqual(await r.connectors.oauth.finish("todoist", old.state, "good-code"), {
			kind: "expired",
		});
		assert.equal(r.issuer.tokenCalls.length, 0, "the code was never exchanged");
		// Many starts: each replaces the last (one attempt per app), so only the newest can finish.
		const states: string[] = [];
		let last: Awaited<ReturnType<Connectors["oauth"]["start"]>> = old;
		for (let i = 0; i < 5; i += 1) {
			last = await r.connectors.oauth.start("todoist", REDIRECT);
			if (last.kind !== "redirect") throw new Error("unreachable");
			states.push(last.state);
		}
		for (const state of states.slice(0, -1))
			assert.deepEqual(await r.connectors.oauth.finish("todoist", state, "good-code"), {
				kind: "expired",
			});
		if (last.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(last.authorizeUrl);
		assert.deepEqual(await r.connectors.oauth.finish("todoist", last.state, "good-code"), {
			kind: "connected",
		});
	} finally {
		await r.stop();
	}
});
