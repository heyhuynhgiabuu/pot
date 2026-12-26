// The Google apps' static-client sign-in (docs/google-design.md §5, D2/D6, M10 Google slice A): a `static-oauth` preset,
// the owner's own client in the vault, and pi-mcp's public `startAuthorization`/`exchangeAuthorizationCode`/
// `refreshAuthorization` with Google's FIXED metadata — DISCOVERY AND DYNAMIC REGISTRATION OFF, which the fake issuer in
// test/helpers/fake-google-issuer.ts proves by failing any other request.
//
// Nothing here touches the network: the issuer answers on the injected socket of `createOAuthFetch` (the seam
// test/connector-oauth-fetch.test.ts uses), the MCP traffic reaches a local fake MCP server through the connectors' own
// `fetch` option, and the clock is the harness's. What is asserted is what actually happened: the authorize URL Google would
// have opened, the form the token endpoint received, the vault's bytes, and the statuses a screen would show.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { createBot, setBotConnectors } from "../src/core/bots.ts";
import {
	ConnectorOAuthReconnectError,
	ConnectorOAuthSetupError,
	ConnectorOAuthUnavailableError,
	OAUTH_ATTEMPT_TTL_MS,
} from "../src/core/connector-oauth.ts";
import {
	ConnectorSecretError,
	type ConnectorVault,
	createConnectorVault,
	DEFAULT_ACCOUNT,
} from "../src/core/connector-vault.ts";
import {
	ConnectorAppDisabledError,
	ConnectorNeedsSetupError,
	type Connectors,
	createConnectors,
} from "../src/core/connectors.ts";
import { connectorToolName } from "../src/core/connectors-store.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { checkGoogleSetup } from "../src/core/google-setup.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import type { ConnectorAppId, ConnectorPreset } from "../src/shared/connector-presets.ts";
import {
	GOOGLE_CANCEL_TEXT,
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_DELETED_CLIENT_TEXT,
	GOOGLE_INVALID_CLIENT_TEXT,
	GOOGLE_SIGN_IN_AGAIN_TEXT,
} from "../src/shared/google-errors.ts";
import {
	GoogleIssuer,
	googleTestMetadata,
	json,
	PUBLIC_DNS,
} from "./helpers/fake-google-issuer.ts";
import { type FakeMcpServer, startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { FAUX_ANSWER, FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

/** The only app in this test's catalog: a `static-oauth` app stands in for Gmail until slice B ships the four. */
const PRESET_ID: ConnectorAppId = "gmail";
const SERVER = `app-${PRESET_ID}`;
const OWN_ORIGIN = "https://bot.example.com:8443";
const REDIRECT = `${OWN_ORIGIN}/api/connectors/oauth/callback/${PRESET_ID}`;
const CLIENT_ID = "1234-owner.apps.googleusercontent.com";
const CLIENT_SECRET = "CANARY-SECRET-do-not-print-9f3a";
const PRESET: ConnectorPreset = {
	id: PRESET_ID,
	label: "Gmail",
	description: "Find and read mail.",
	developer: "Google",
	category: "Productivity",
	website: "google.com",
	icon: "todoist",
	url: "https://gmailmcp.googleapis.com/mcp/v1",
	scope: "https://www.googleapis.com/auth/gmail.readonly",
	auth: { kind: "static-oauth", issuer: "https://accounts.google.com" },
	oauthOrigins: ["https://accounts.google.com", "https://oauth2.googleapis.com"],
	allowWrite: true,
	readTools: ["search_threads"],
	skill: `src/core/connector-skills/${PRESET_ID}/SKILL.md`,
};

/** Every vault call a test holds open: teardown releases them so a failing assertion fails instead of hanging. */
const held = new Set<() => void>();

type Rig = {
	dir: string;
	issuer: GoogleIssuer;
	mcp: FakeMcpServer;
	now: { t: number };
	/** Makes the MCP server answer 403 SERVICE_DISABLED with Google's own activation URL while set. */
	disabled: { activationUrl: string | undefined };
	connectors: Connectors;
	vaultFile: string;
	open(): Connectors;
	reopen(): Connectors;
	stop(): Promise<void>;
};

async function rig(options: { withClient?: boolean } = {}): Promise<Rig> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-"));
	const issuer = new GoogleIssuer();
	issuer.client = { id: CLIENT_ID, secret: CLIENT_SECRET };
	const mcp = await startFakeMcpServer({ accepted: [] });
	issuer.onToken = (access) => mcp.accepted.push(access);
	const now = { t: Date.UTC(2026, 11, 1, 9) };
	const disabled: { activationUrl: string | undefined } = { activationUrl: undefined };
	const mcpFetch: McpFetch = async (input, init) => {
		const url = new URL(input.toString());
		assert.equal(
			url.origin,
			"https://gmailmcp.googleapis.com",
			"MCP traffic only reaches the resource",
		);
		if (disabled.activationUrl !== undefined)
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						status: "PERMISSION_DENIED",
						details: [
							{
								reason: "SERVICE_DISABLED",
								metadata: { activationUrl: disabled.activationUrl },
							},
						],
					},
				}),
				{ status: 403, headers: { "content-type": "application/json" } },
			);
		return fetch(mcp.url, init);
	};
	const open = (): Connectors =>
		createConnectors({
			dataDir: dir,
			presets: [PRESET],
			metadata: googleTestMetadata,
			now: () => now.t,
			fetch: mcpFetch,
			oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
			approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
		});
	const opened = [open()];
	const vaultFile = path.join(dir, "state", "vault.json");
	if (options.withClient !== false)
		await opened[0]?.vault.writeGoogleClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
	return {
		dir,
		issuer,
		mcp,
		now,
		disabled,
		vaultFile,
		get connectors() {
			return opened[opened.length - 1] as Connectors;
		},
		open,
		reopen() {
			const next = open();
			opened.push(next);
			return next;
		},
		async stop() {
			issuer.releaseAll();
			for (const release of held) release();
			held.clear();
			for (const connectors of opened) await connectors.close();
			await mcp.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Start a sign-in and finish it with a good code; returns the authorize URL the tab would have opened. */
async function signIn(r: Rig, connectors = r.connectors): Promise<URL> {
	const started = await connectors.oauth.start(PRESET_ID, REDIRECT);
	assert.equal(started.kind, "redirect", JSON.stringify(started));
	if (started.kind !== "redirect") throw new Error("unreachable");
	r.issuer.challenge(started.authorizeUrl);
	assert.deepEqual(await connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
		kind: "connected",
	});
	return new URL(started.authorizeUrl);
}

const grant = async (r: Rig) => r.connectors.vault.readOAuth(SERVER, DEFAULT_ACCOUNT);
const token = (r: Rig) => r.connectors.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).token();
const unauthorized = (r: Rig, stale: string | undefined) =>
	r.connectors.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).onUnauthorized?.({
		response: new Response(null, {
			status: 401,
			headers: { "www-authenticate": 'Bearer realm="x"' },
		}),
		serverUrl: new URL(PRESET.url),
		fetch: globalThis.fetch,
		...(stale === undefined ? {} : { token: stale }),
	});

/** The same, for a server that refuses the GRANTED SCOPE: `insufficient_scope`, which is a sign-in again (§5). */
const scopeRefusedIn = (connectors: Connectors, stale: string | undefined) =>
	connectors.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).onUnauthorized?.({
		response: new Response(null, {
			status: 403,
			headers: {
				"www-authenticate": 'Bearer error="insufficient_scope", scope="data:admin"',
			},
		}),
		serverUrl: new URL(PRESET.url),
		fetch: globalThis.fetch,
		...(stale === undefined ? {} : { token: stale }),
	});
const scopeRefused = (r: Rig, stale: string | undefined) => scopeRefusedIn(r.connectors, stale);

/** The vault calls a test can pause inside: the reads and writes the fences in `connector-oauth.ts` sit around. */
type VaultCall =
	| "readOAuth"
	| "writeOAuth"
	| "replaceOAuth"
	| "removeOAuth"
	| "readGoogleClient"
	| "writeGoogleClient"
	| "removeGoogleClient";

/** One armed pause point; `reached` resolves when the call is parked, `release` lets it answer (or cancels it). */
type PausePoint = { reached: Promise<void>; release: () => void };

/**
 * The real vault behind deterministic pause points: an armed call is made (its place in the vault's queue taken, a read
 * answered) and its result handed back only when the test releases it. Holding the call itself, not a point in front of it,
 * matters: a fence check and the vault call it guards are one synchronous turn (the vault's `serial` registers the queue
 * slot before its first `await`), so a pause in front of the call would invent a window the code can never reach.
 *
 * `releaseAll` releases every point, parked or not: a path that answers without ever reaching its armed call must not leave
 * an arm behind for a LATER call to be parked on, which would hang the sweep instead of failing it.
 */
function pausingVault(inner: ConnectorVault): {
	vault: ConnectorVault;
	arm(call: VaultCall): PausePoint;
	releaseAll(): void;
} {
	const counts = new Map<VaultCall, number>();
	type Entry = PausePoint & {
		call: VaultCall;
		nth: number;
		parked: boolean;
		cancelled: boolean;
		arrive: () => void;
		unpark: () => void;
	};
	const entries: Entry[] = [];

	/** Let the entry answer if it is parked, or drop it so no later call of its name is held. */
	const open = (entry: Entry) => {
		if (entry.parked) entry.unpark();
		else entry.cancelled = true;
	};

	async function park(call: VaultCall): Promise<void> {
		const nth = (counts.get(call) ?? 0) + 1;
		counts.set(call, nth);
		const mine = entries.find(
			(entry) => !entry.parked && !entry.cancelled && entry.call === call && entry.nth === nth,
		);
		if (!mine) return;
		const gate = new Promise<void>((resolve) => {
			mine.unpark = resolve;
		});
		mine.parked = true;
		mine.arrive();
		await gate;
	}

	const arm = (call: VaultCall): PausePoint => {
		let arrive: () => void = () => {};
		const reached = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		const entry: Entry = {
			call,
			nth: (counts.get(call) ?? 0) + 1,
			reached,
			release: () => {},
			arrive,
			parked: false,
			cancelled: false,
			unpark: () => {},
		};
		entry.release = () => open(entry);
		entries.push(entry);
		return entry;
	};

	return {
		vault: {
			file: inner.file,
			read: (server, account) => inner.read(server, account),
			write: (server, account, secret) => inner.write(server, account, secret),
			remove: (server, account) => inner.remove(server, account),
			removeServer: (server, keepAccount) => inner.removeServer(server, keepAccount),
			async readOAuth(server, account) {
				const pending = inner.readOAuth(server, account);
				await park("readOAuth");
				return pending;
			},
			async writeOAuth(server, account, written) {
				const pending = inner.writeOAuth(server, account, written);
				await park("writeOAuth");
				return pending;
			},
			async replaceOAuth(server, account, written, from) {
				const pending = inner.replaceOAuth(server, account, written, from);
				await park("replaceOAuth");
				return pending;
			},
			async removeOAuth(server, account) {
				const pending = inner.removeOAuth(server, account);
				await park("removeOAuth");
				return pending;
			},
			listOAuthAccounts: (server) => inner.listOAuthAccounts(server),
			async readGoogleClient() {
				const pending = inner.readGoogleClient();
				await park("readGoogleClient");
				return pending;
			},
			async writeGoogleClient(client) {
				const pending = inner.writeGoogleClient(client);
				await park("writeGoogleClient");
				return pending;
			},
			readOAuthClient: (appId) => inner.readOAuthClient(appId),
			writeOAuthClient: (appId, client) => inner.writeOAuthClient(appId, client),
			removeOAuthClient: (appId) => inner.removeOAuthClient(appId),
			async removeGoogleClient() {
				const pending = inner.removeGoogleClient();
				await park("removeGoogleClient");
				return pending;
			},
			listSecrets: () => inner.listSecrets(),
			readSecrets: () => inner.readSecrets(),
			writeSecret: (name, value) => inner.writeSecret(name, value),
			removeSecret: (name) => inner.removeSecret(name),
		},
		arm,
		releaseAll: () => {
			for (const entry of entries) open(entry);
		},
	};
}

/**
 * Wait for a pause point, but never forever: a call the code no longer reaches fails the test with its name instead of
 * hanging the suite. Returns whether the point was reached (a refused request legitimately never gets there).
 */
async function reached(point: PausePoint, what: string): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<"late">((resolve) => {
		timer = setTimeout(() => resolve("late"), 2_000);
	});
	const first = await Promise.race([point.reached.then(() => "reached" as const), late]);
	clearTimeout(timer);
	assert.equal(first, "reached", `the pause point ${what} was never reached`);
	return first === "reached";
}

/**
 * Whether `pending` moved at all before `point` was reached: the guard for a request that may legitimately be refused
 * before it touches the vault. Never throws on the "settled first" side, so nothing can hang on an event that may not come.
 */
async function settledFirst(
	pending: Promise<unknown> | undefined,
	point: PausePoint,
): Promise<"call" | "settled"> {
	if (pending === undefined) return "call";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<"late">((resolve) => {
		timer = setTimeout(() => resolve("late"), 2_000);
	});
	const first = await Promise.race([
		point.reached.then(() => "call" as const),
		pending.then(
			() => "settled" as const,
			() => "settled" as const,
		),
		late,
	]);
	clearTimeout(timer);
	assert.notEqual(first, "late", "neither the request nor its vault call moved");
	return first === "call" ? "call" : "settled";
}

test("sign-in: the owner's client, Google's fixed metadata, offline+consent, PKCE S256 — and no discovery or registration", async () => {
	const r = await rig();
	try {
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		assert.equal(started.kind, "redirect");
		if (started.kind !== "redirect") throw new Error("unreachable");
		const url = new URL(started.authorizeUrl);
		assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
		// The owner's client, never a registered one.
		assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
		// Google issues a refresh token only for an offline grant, and asks again for consent each time (§2 point 4, §9).
		assert.equal(url.searchParams.get("access_type"), "offline");
		assert.equal(url.searchParams.get("prompt"), "select_account consent");
		// Everything the catalog's flow kept (§5): PKCE S256, a state, the exact redirect, the scope.
		assert.equal(url.searchParams.get("response_type"), "code");
		assert.equal(url.searchParams.get("code_challenge_method"), "S256");
		assert.match(url.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
		assert.equal(url.searchParams.get("state"), started.state);
		assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
		assert.equal(url.searchParams.get("scope"), PRESET.scope);
		// Pending state is memory only.
		assert.equal((await grant(r)).state, "missing");

		r.issuer.challenge(started.authorizeUrl);
		assert.deepEqual(
			await r.connectors.oauth.finish(
				PRESET_ID,
				started.state,
				"good-code",
				"https://accounts.google.com",
			),
			{ kind: "connected" },
		);
		// The exchange went to Google's token endpoint with the owner's client, the code and the PKCE verifier.
		assert.equal(r.issuer.tokenCalls.length, 1);
		const [exchange] = r.issuer.tokenCalls;
		assert.equal(exchange?.form.grant_type, "authorization_code");
		assert.equal(exchange?.form.code, "good-code");
		assert.equal(exchange?.form.redirect_uri, REDIRECT);
		assert.ok(r.issuer.verifiers[0]?.length);
		assert.equal(exchange?.form.code_verifier, r.issuer.verifiers[0]);
		assert.match(exchange?.authorization ?? "", /^Basic /);
		// Discovery and dynamic registration were NEVER touched (design §1: Google has neither).
		assert.deepEqual(r.issuer.unexpected, []);

		// The grant holds only tokens: the tokens, their expiry, the scope and the redirect — no client, no discovery (D6).
		const read = await grant(r);
		assert.ok(read.state === "present");
		assert.deepEqual(Object.keys(read.grant).sort(), [
			"redirectUri",
			"scope",
			"tokens",
			"tokensExpireAt",
		]);
		assert.equal(read.grant.tokens.access_token, "access-1");
		assert.equal(read.grant.tokens.refresh_token, "refresh-1");
		assert.equal(read.grant.scope, PRESET.scope);
		assert.equal(read.grant.tokensExpireAt, r.now.t + 3600_000);

		// The MCP handshake accepts that token through the gate, so the whole connection works on a static grant.
		const tools = await r.connectors.catalog(SERVER);
		assert.ok(tools.some((tool) => tool.name === "lookup"));

		// The file holds the owner's client (its one key, D6) and the grant, and no PKCE material.
		const file = readFileSync(r.vaultFile, "utf8");
		assert.match(file, /google-client/);
		for (const secret of [...r.issuer.verifiers, started.state, "codeVerifier", "oauthState"])
			assert.equal(file.includes(secret), false, "nothing of the attempt is stored");
		assert.equal(statSync(r.vaultFile).mode & 0o777, 0o600, "the vault stays 0600");

		// The setup check says everything is fine and never shows a secret.
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(check.ok, true);
		assert.equal(JSON.stringify(check).includes(CLIENT_SECRET), false);
		assert.equal(JSON.stringify(check).includes("access-1"), false);
	} finally {
		await r.stop();
	}
});

test("without a saved client nothing starts: the sign-in says so, and no request reaches Google", async () => {
	const r = await rig({ withClient: false });
	try {
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		assert.deepEqual(started, { kind: "failed", reason: "client" });
		assert.equal(r.issuer.tokenCalls.length, 0);
		assert.deepEqual(r.issuer.unexpected, []);
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(check.ok, false);
		const client = check.steps.find((step) => step.id === "client");
		assert.equal(client?.ok, false);
		assert.equal(client?.fix, "Set up Google first: add your client ID and secret.");
		const app = check.steps.find((step) => step.id === "app");
		assert.equal(app?.ok, false);
		assert.equal(app?.fix, "Set up Google first: add your client ID and secret.");
	} finally {
		await r.stop();
	}
});

test("refresh inside the skew rotates the token and saves it; outside it nothing is asked", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal(await token(r), "access-1");
		assert.equal(r.issuer.tokenCalls.length, 1);
		r.now.t += 3600_000 - 31_000; // 31 s left: outside the 30 s skew
		assert.equal(await token(r), "access-1");
		assert.equal(r.issuer.tokenCalls.length, 1);
		r.now.t += 2_000; // 29 s left
		assert.equal(await token(r), "access-2");
		assert.equal(r.issuer.tokenCalls.length, 2);
		// The refresh went to Google's fixed token endpoint with the owner's client (read from the vault's one key).
		const refresh = r.issuer.tokenCalls[1];
		assert.equal(refresh?.form.grant_type, "refresh_token");
		assert.equal(refresh?.form.refresh_token, "refresh-1");
		assert.match(refresh?.authorization ?? "", /^Basic /);
		assert.deepEqual(r.issuer.unexpected, []);
		const read = await grant(r);
		assert.ok(read.state === "present");
		assert.equal(read.grant.tokens.refresh_token, "refresh-2");
		assert.equal(
			read.grant.tokens.scope,
			PRESET.scope,
			"a refresh naming no scope keeps the grant's",
		);
		assert.equal(read.grant.tokensExpireAt, r.now.t + 3600_000);
		assert.equal(
			JSON.stringify(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT)).includes(
				"CANARY",
			),
			false,
		);
	} finally {
		await r.stop();
	}
});

test("invalid_grant on a refresh is 'sign in to Google again': the reconnect state, and no setup needed", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.deepEqual(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT), {
			state: "worked",
			at: r.now.t,
		});
		r.issuer.fail = () =>
			json(
				{ error: "invalid_grant", error_description: "Token has been expired or revoked." },
				400,
			);
		await assert.rejects(
			() => Promise.resolve(unauthorized(r, "access-1")),
			ConnectorOAuthReconnectError,
		);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), true);
		const worked = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
		assert.deepEqual(worked, {
			state: "failed",
			at: r.now.t,
			reason: "provider",
			message: GOOGLE_SIGN_IN_AGAIN_TEXT,
		});
		// The setup check keeps the client step ok and only asks for a sign-in.
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(check.steps.find((step) => step.id === "client")?.ok, true);
		const app = check.steps.find((step) => step.id === "app");
		assert.equal(app?.ok, false);
		assert.equal(app?.fix, GOOGLE_SIGN_IN_AGAIN_TEXT);
		assert.equal(check.ok, false);
		// Signing in again clears it.
		r.issuer.fail = undefined;
		await signIn(r);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		assert.equal(
			JSON.stringify(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT)).includes(
				"CANARY",
			),
			false,
		);
	} finally {
		await r.stop();
	}
});

test("invalid_client and deleted_client are setup, not a sign-in: the client step fails and the app says so", async () => {
	for (const [code, message] of [
		["invalid_client", GOOGLE_INVALID_CLIENT_TEXT],
		["deleted_client", GOOGLE_DELETED_CLIENT_TEXT],
	] as const) {
		const r = await rig();
		try {
			await signIn(r);
			r.issuer.fail = () => json({ error: code }, 401);
			const error = await Promise.resolve(unauthorized(r, "access-1")).catch((e: unknown) => e);
			assert.ok(error instanceof ConnectorOAuthSetupError, `${code}: ${String(error)}`);
			assert.equal((error as Error).message, message);
			const worked = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
			assert.equal(worked.state, "failed", code);
			if (worked.state !== "failed") throw new Error("unreachable");
			assert.equal(worked.reason, "setup");
			assert.equal(worked.message, message);
			const check = await checkGoogleSetup({
				origin: OWN_ORIGIN,
				presets: [PRESET],
				oauth: r.connectors.oauth,
			});
			assert.equal(check.steps.find((step) => step.id === "app")?.fix, message);
			// A bot that uses the app reports needs-setup, not needs-credential or reconnect: the server refuses the stored
			// token (401), the refresh behind it is refused with this code, and the app is not callable.
			r.mcp.accepted.length = 0;
			r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
			await assert.rejects(
				() => r.connectors.install("alpha", { server: SERVER, tools: {} }),
				ConnectorNeedsSetupError,
			);
			assert.equal(r.connectors.status("alpha")[0]?.state, "needs-setup", code);
			assert.equal(r.connectors.status("alpha")[0]?.detail, message);

			// The same code DURING the exchange: the sign-in fails with the §5 reason and stores nothing.
			r.issuer.fail = () => json({ error: code }, 401);
			const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
			if (started.kind !== "redirect") throw new Error("unreachable");
			r.issuer.challenge(started.authorizeUrl);
			const failed = await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
			assert.equal(failed.kind, "failed", code);
			if (failed.kind !== "failed") throw new Error("unreachable");
			assert.equal(failed.reason, "setup");
			assert.equal(failed.google?.kind, "setup");
			r.issuer.fail = undefined;
		} finally {
			await r.stop();
		}
	}
});

test("access_denied is the owner pressing Cancel: cancelled, the attempt burnt, and nothing exchanged", async () => {
	const r = await rig();
	try {
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		assert.deepEqual(await r.connectors.oauth.cancel(PRESET_ID, started.state), {
			kind: "cancelled",
			message: GOOGLE_CANCEL_TEXT,
		});
		// Single use, and no token request was made.
		assert.deepEqual(await r.connectors.oauth.cancel(PRESET_ID, started.state), {
			kind: "expired",
		});
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
			kind: "expired",
		});
		assert.equal(r.issuer.tokenCalls.length, 0);
		assert.equal((await grant(r)).state, "missing");
		// Another app's state is that app's business.
		const other = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (other.kind !== "redirect") throw new Error("unreachable");
		assert.deepEqual(await r.connectors.oauth.cancel("notion", other.state), {
			kind: "expired",
		});
	} finally {
		await r.stop();
	}
});

test("replacing the client with a different id disconnects the app; saving the same id keeps the grant", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		// The SAME client id, a rotated secret: the tokens are still the same client's, so the grant stays.
		assert.deepEqual(
			await r.connectors.oauth.setGoogleClient({
				clientId: CLIENT_ID,
				clientSecret: "a-rotated-secret",
			}),
			{ disconnected: [] },
		);
		assert.equal((await grant(r)).state, "present");
		// A DIFFERENT client id: the refresh token belongs to the old client, so the app is disconnected (D6, §5).
		r.issuer.client = { id: "other-client", secret: "other-secret" };
		assert.deepEqual(
			await r.connectors.oauth.setGoogleClient({
				clientId: "other-client",
				clientSecret: "other-secret",
			}),
			{ disconnected: [PRESET_ID] },
		);
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		// Signing in again uses the new client (the fake refuses another id).
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		// Clearing the client disconnects the app too.
		assert.deepEqual(await r.connectors.oauth.clearGoogleClient(), { disconnected: [PRESET_ID] });
		assert.equal((await grant(r)).state, "missing");
		assert.deepEqual(await r.connectors.oauth.googleClientState(), { state: "missing" });
		// And the setup check now names the missing client for both steps.
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(check.ok, false);
		assert.equal(check.steps.find((step) => step.id === "client")?.ok, false);
	} finally {
		await r.stop();
	}
});

test("the client is shown only as its id and the last 4 characters, and never leaves with a token", async () => {
	const r = await rig();
	try {
		const state = await r.connectors.oauth.googleClientState();
		assert.deepEqual(state, { state: "present", clientId: CLIENT_ID, secretLast4: "9f3a" });
		assert.equal(JSON.stringify(state).includes(CLIENT_SECRET), false);
		// The redaction secrets of a static app are its access token AND the client secret (D6).
		await signIn(r);
		const secrets = await r.connectors.oauth.redactionSecrets(SERVER, DEFAULT_ACCOUNT);
		assert.deepEqual(
			secrets.map((one) => one.state),
			["present", "present"],
		);
		assert.deepEqual(
			secrets.map((one) => (one.state === "present" ? one.secret : "")),
			["access-1", CLIENT_SECRET],
		);
	} finally {
		await r.stop();
	}
});

test("a restart keeps the grant and the saved client: no new sign-in, and the next refresh works with no discovery", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const pending = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		assert.equal(pending.kind, "redirect");
		await r.connectors.close();
		const again = r.reopen();
		// The vault's bytes are the state: the client and the grant survive, the half-made attempt does not.
		assert.equal((await again.vault.readGoogleClient()).state, "present");
		assert.equal((await again.vault.readOAuth(SERVER, DEFAULT_ACCOUNT)).state, "present");
		const refreshes = r.issuer.tokenCalls.length;
		assert.equal(await again.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).token(), "access-1");
		assert.equal(r.issuer.tokenCalls.length, refreshes, "no new sign-in was needed");
		if (pending.kind !== "redirect") throw new Error("unreachable");
		assert.deepEqual(await again.oauth.finish(PRESET_ID, pending.state, "good-code"), {
			kind: "expired",
		});
		// A refresh after the restart still has its client: it reads the one key, not a copy in the grant.
		r.now.t += 3600_000;
		assert.equal(await again.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).token(), "access-2");
		assert.equal(r.issuer.tokenCalls.length, refreshes + 1);
		assert.deepEqual(r.issuer.unexpected, []);
		// A setup check after the restart still says the app worked (derived from the grant, not stored).
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: again.oauth,
		});
		assert.equal(check.ok, true);
	} finally {
		await r.stop();
	}
});

test("SERVICE_DISABLED on an API call is 'Turn on Gmail in Google', with Google's own activation link", async () => {
	const r = await rig();
	const ACTIVATION =
		"https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview";
	try {
		await signIn(r);
		r.disabled.activationUrl = ACTIVATION;
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(() => r.connectors.catalog(SERVER));
		r.mcp.accepted.push(String(await token(r)));
		await assert.rejects(() => r.connectors.install("alpha", { server: SERVER, tools: {} }));
		const [status] = r.connectors.status("alpha");
		assert.equal(status?.state, "unavailable");
		assert.equal(status?.detail, "Turn on Gmail in Google");
		assert.equal(status?.activationUrl, ACTIVATION);
		// The row is only for a 403 SERVICE_DISABLED: another refusal keeps the app's own status and no link.
		r.disabled.activationUrl = undefined;
		r.mcp.failWith = 500;
		await assert.rejects(() => r.connectors.install("alpha", { server: SERVER, tools: {} }));
		const [after] = r.connectors.status("alpha");
		assert.equal(after?.state, "unavailable");
		assert.equal(after?.activationUrl, undefined);
	} finally {
		await r.stop();
	}
});

test("an activation link that redaction would alter is dropped: Google's URL or none, never a copy of a credential", async () => {
	const r = await rig();
	// Google's own host, and a query that repeats the access token: the body is Google's, but a link carrying an account's
	// secret is not one a button may open (docs/google-design.md §5, review MAJOR 2).
	const LEAKY =
		"https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?token=access-1";
	try {
		await signIn(r);
		r.disabled.activationUrl = LEAKY;
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		// A LISTING goes through the same `connect` (review): the leaky address is dropped there, so the tool list a
		// settings screen reads fails with the plain sentence and no credential in a URL.
		const listed = await r.connectors.catalog(SERVER).catch((one: unknown) => one);
		assert.ok(listed instanceof Error, String(listed));
		assert.equal(listed.message, "Turn on Gmail in Google");
		assert.equal(JSON.stringify(listed).includes("access-1"), false);
		const error = await r.connectors
			.install("alpha", { server: SERVER, tools: {} })
			.catch((one: unknown) => one);
		assert.equal(error instanceof ConnectorAppDisabledError, false, String(error));
		assert.equal((error as Error).message, "Turn on Gmail in Google");
		assert.equal(JSON.stringify(error).includes("access-1"), false);
		const [status] = r.connectors.status("alpha");
		assert.equal(status?.state, "unavailable");
		assert.equal(status?.detail, "Turn on Gmail in Google");
		assert.equal(status?.activationUrl, undefined, "a link redaction altered is no link");
		// The client secret is the other half of the rule (D6): a link carrying it is dropped the same way.
		r.disabled.activationUrl = `https://console.cloud.google.com/apis/dashboard?c=${CLIENT_SECRET}`;
		await assert.rejects(() => r.connectors.install("alpha", { server: SERVER, tools: {} }));
		assert.equal(r.connectors.status("alpha")[0]?.activationUrl, undefined);
		// An unaltered Google URL still goes through: the SAME code path keeps what it may.
		r.disabled.activationUrl = "https://console.cloud.google.com/apis/dashboard";
		await assert.rejects(() => r.connectors.install("alpha", { server: SERVER, tools: {} }));
		assert.equal(
			r.connectors.status("alpha")[0]?.activationUrl,
			"https://console.cloud.google.com/apis/dashboard",
		);
	} finally {
		await r.stop();
	}
});

test("the secret canary: the client secret is in no reply, error, status, log line or stored grant", async () => {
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
	const r = await rig();
	try {
		// Every step, and every way the client's secret could be quoted back: Google's own body carries it in the refusals.
		for (const code of ["invalid_client", "deleted_client", "invalid_grant", "server_error"]) {
			r.issuer.fail = () =>
				json({ error: code, error_description: `client_secret=${CLIENT_SECRET}` }, 400);
			see(await r.connectors.oauth.start(PRESET_ID, REDIRECT));
			const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
			if (started.kind === "redirect") {
				r.issuer.challenge(started.authorizeUrl);
				see(await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code"));
			}
			r.issuer.fail = undefined;
		}
		// A working sign-in, then every refusal of a refresh.
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		for (const code of ["invalid_client", "deleted_client", "invalid_grant"]) {
			r.issuer.fail = () =>
				json({ error: code, error_description: `client_secret=${CLIENT_SECRET}` }, 400);
			const error = await Promise.resolve(unauthorized(r, await token(r))).catch((e: unknown) => e);
			see(error);
			see(r.connectors.status("alpha"));
			r.issuer.fail = undefined;
			r.mcp.accepted.push(String(await token(r)));
		}
		// The setup state, the client view, the last outcome, the whole vault, and every stderr line.
		see(await r.connectors.oauth.googleClientState());
		see(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT));
		see(
			await checkGoogleSetup({
				origin: "http://127.0.0.1:8787",
				presets: [PRESET],
				oauth: r.connectors.oauth,
			}),
		);
		// The redaction set DOES hold the client secret (that is the point of D6): its own assertion, not the canary's.
		const secrets = await r.connectors.oauth.redactionSecrets(SERVER, DEFAULT_ACCOUNT);
		assert.ok(
			secrets.some((one) => one.state === "present" && one.secret === CLIENT_SECRET),
			"the client secret is a redaction secret",
		);
		// A connection that must be made again with no accepted token: the app's own status, in words, no secret.
		await r.connectors.close();
		const reopened = r.reopen();
		r.mcp.accepted.length = 0;
		await assert.rejects(() => reopened.install("alpha", { server: SERVER, tools: {} }));
		see(reopened.status("alpha"));
		const vault = readFileSync(r.vaultFile, "utf8");
		assert.equal(vault.includes(CLIENT_SECRET), true, "the client IS in the vault (D6)");
		const grants = vault.slice(vault.indexOf("connector-oauth:"));
		assert.equal(grants.includes(CLIENT_SECRET), false, "but never in a grant");
		const everything = [...seen, ...logged].join("\n");
		assert.ok(seen.length >= 10);
		assert.equal(everything.includes(CLIENT_SECRET), false);
		assert.equal(everything.includes("access-"), false, "no token either");
		assert.equal(/HTTP \d{3}:/.test(everything), false);
	} finally {
		write.mock.restore();
		await r.stop();
	}
});

test("a static-client attempt expires like any other, and its state does not survive it", async () => {
	const r = await rig();
	try {
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		const at = r.now.t;
		r.now.t = at + OAUTH_ATTEMPT_TTL_MS + 1;
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
			kind: "expired",
		});
		r.now.t = at;
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
			kind: "expired",
		});
		assert.equal(r.issuer.tokenCalls.length, 0);
		// An attempt whose `iss` is not Google's issuer is refused before the exchange (§9: Google sends it back).
		const wrong = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (wrong.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(wrong.authorizeUrl);
		const refused = await r.connectors.oauth.finish(
			PRESET_ID,
			wrong.state,
			"good-code",
			"https://evil.example",
		);
		assert.deepEqual(refused, { kind: "failed", reason: "issuer" });
		assert.equal(r.issuer.tokenCalls.length, 0);
		assert.equal((await grant(r)).state, "missing");
	} finally {
		await r.stop();
	}
});

test("the canary through a whole bot: the client secret never reaches the model, a tool result, a stored entry or a log", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-harness-"));
	const issuer = new GoogleIssuer();
	issuer.client = { id: CLIENT_ID, secret: CLIENT_SECRET };
	// The server answers with the client secret VERBATIM, as a server echoing what it was handed would: the connector's
	// redaction set must take it out before the model or a transcript sees it (docs/google-design.md D6, §5).
	const mcp = await startFakeMcpServer({ accepted: [], leak: CLIENT_SECRET, tools: [] });
	issuer.onToken = (access) => mcp.accepted.push(access);
	const mcpFetch: McpFetch = async (input, init) => {
		assert.equal(new URL(input.toString()).origin, "https://gmailmcp.googleapis.com");
		return fetch(mcp.url, init);
	};
	const logged: string[] = [];
	const write = mock.method(process.stderr, "write", (chunk: unknown) => {
		logged.push(String(chunk));
		return true;
	});
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	let bot: Awaited<ReturnType<typeof openBotHarness>> | undefined;
	try {
		bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
			connectors: {
				presets: [PRESET],
				metadata: googleTestMetadata,
				fetch: mcpFetch,
				oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
			},
		});
		await bot.connectors.vault.writeGoogleClient({
			clientId: CLIENT_ID,
			clientSecret: CLIENT_SECRET,
		});
		const started = await bot.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error(JSON.stringify(started));
		issuer.challenge(started.authorizeUrl);
		assert.deepEqual(await bot.connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
			kind: "connected",
		});
		const { conversation } = await createBot(bot.harness, {
			slug: "alpha",
			name: "Alpha",
			role: "Read mail.",
		});
		await setBotConnectors(bot, "alpha", [{ server: SERVER, tools: { leak: "read" } }]);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await tools.${connectorToolName(SERVER, "leak")}({})`,
					}),
				],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage(FAUX_ANSWER),
		]);
		const settled = await (
			await conversation.submit({ type: "input", content: "read it" }, ctx)
		).wait(ctx);
		assert.equal(settled.status, "done");
		// The server DID answer with the secret, and the tool result the model read has it redacted.
		assert.ok(mcp.calls.some((call) => call.name === "leak"));
		const page = await conversation.commit(
			(tx) =>
				tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 200, undefined),
			ctx,
		);
		const visible = page.items
			.filter((entry) => entry.kind === "pi.tool-result")
			.map((entry) => JSON.stringify(entry))
			.join("\n");
		assert.match(visible, /server said:/);
		assert.equal(
			visible.includes(CLIENT_SECRET),
			false,
			"the tool result the model read is redacted",
		);
		// And nowhere else: not in any stored entry of the conversation, not in the vault's grant, not in a log line.
		assert.equal(JSON.stringify(page.items).includes(CLIENT_SECRET), false);
		assert.equal(JSON.stringify(page.items).includes("access-1"), false);
		const vault = readFileSync(path.join(dataDir, "state", "vault.json"), "utf8");
		// The grant holds its tokens (that is what a grant is) and never the client secret (D6).
		const grants = vault.slice(vault.indexOf("connector-oauth:"));
		assert.equal(grants.includes(CLIENT_SECRET), false);
		assert.equal(grants.includes("refresh-1"), true);
		assert.equal(logged.join("\n").includes(CLIENT_SECRET), false);
		assert.equal(logged.join("\n").includes("access-1"), false);
	} finally {
		write.mock.restore();
		await bot?.close().catch(() => {});
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("Google's fixed table is §8's, and its endpoints are the origins the OAuth fetch may reach", async () => {
	// Verified against docs/google-design.md §8 (read 2026-12-01): the authorize endpoint Google's own configuration and the
	// spike use, the token endpoint the web-server page names, and `iss` = https://accounts.google.com (§9).
	const {
		GOOGLE_AUTHORIZATION_ENDPOINT,
		GOOGLE_METADATA,
		GOOGLE_TOKEN_ENDPOINT,
		googleAuthorizationServerMetadata,
	} = await import("../src/core/google-oauth.ts");
	// The issuer and the origins live in their own node-free module (the browser bundle reads them), so the table that uses
	// them is checked against THAT module: the two cannot drift apart.
	const { GOOGLE_ISSUER, GOOGLE_OAUTH_ORIGINS } = await import(
		"../src/shared/google-oauth-origins.ts"
	);
	assert.equal(GOOGLE_ISSUER, "https://accounts.google.com");
	assert.equal(GOOGLE_AUTHORIZATION_ENDPOINT, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(GOOGLE_TOKEN_ENDPOINT, "https://oauth2.googleapis.com/token");
	assert.equal(GOOGLE_METADATA.issuer, GOOGLE_ISSUER);
	assert.equal(GOOGLE_METADATA.authorization_endpoint, GOOGLE_AUTHORIZATION_ENDPOINT);
	assert.equal(GOOGLE_METADATA.token_endpoint, GOOGLE_TOKEN_ENDPOINT);
	// PKCE S256 and the code grant, which `startAuthorization` checks before it builds a URL (`flow.d.ts:72-82`).
	assert.deepEqual(GOOGLE_METADATA.response_types_supported, ["code"]);
	assert.deepEqual(GOOGLE_METADATA.code_challenge_methods_supported, ["S256"]);
	// No registration endpoint: a `static-oauth` app must never register (design §1).
	assert.equal(GOOGLE_METADATA.registration_endpoint, undefined);
	// Both endpoints are reachable origins, and nothing else is.
	for (const endpoint of [GOOGLE_AUTHORIZATION_ENDPOINT, GOOGLE_TOKEN_ENDPOINT, GOOGLE_ISSUER])
		assert.ok(GOOGLE_OAUTH_ORIGINS.includes(new URL(endpoint).origin), endpoint);
	assert.deepEqual(
		[...GOOGLE_OAUTH_ORIGINS].sort(),
		["https://accounts.google.com", "https://oauth2.googleapis.com"].sort(),
	);
	// The resolver answers for Google's issuer only: an issuer nobody shipped a table for is a failure, not a discovery.
	assert.equal(googleAuthorizationServerMetadata(GOOGLE_ISSUER), GOOGLE_METADATA);
	assert.equal(googleAuthorizationServerMetadata("https://evil.example"), undefined);
	// The preset in this file uses exactly that pair, so the fake issuer stands where the shipped table points.
	assert.deepEqual([...PRESET.oauthOrigins].sort(), [...GOOGLE_OAUTH_ORIGINS].sort());
});

test("a sign-in in flight does not survive the client being CLEARED: the exchange lands, nothing is saved, the app is not ready", async () => {
	const r = await rig();
	try {
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(started.authorizeUrl);
		// The exchange reaches the token endpoint and waits there; the owner clears the client meanwhile.
		const release = r.issuer.holdTokens();
		const finishing = r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
		await r.issuer.arrived;
		assert.deepEqual(await r.connectors.oauth.clearGoogleClient(), {
			disconnected: [PRESET_ID],
		});
		release();
		const done = await finishing;
		// Google answered with tokens for a client the vault no longer holds: they are refused, not saved (D6, §5).
		assert.equal(done.kind, "failed", JSON.stringify(done));
		if (done.kind !== "failed") throw new Error("unreachable");
		assert.equal(done.message, GOOGLE_CLIENT_MISSING_TEXT);
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		// And the app is not connected: a bot that uses it reports a sign-in again, never "ready".
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(() => r.connectors.install("alpha", { server: SERVER, tools: {} }));
		assert.notEqual(r.connectors.status("alpha")[0]?.state, "ready");
	} finally {
		await r.stop();
	}
});

test("a sign-in in flight does not survive the client being REPLACED with another id: nothing is saved under the old one", async () => {
	const r = await rig();
	try {
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(started.authorizeUrl);
		const release = r.issuer.holdTokens();
		const finishing = r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
		await r.issuer.arrived;
		// A DIFFERENT client saved while the old client's exchange is in flight.
		assert.deepEqual(
			await r.connectors.oauth.setGoogleClient({
				clientId: "other-client",
				clientSecret: "other-secret",
			}),
			{ disconnected: [PRESET_ID] },
		);
		release();
		const done = await finishing;
		assert.equal(done.kind, "failed", JSON.stringify(done));
		// No grant was written at all: the old client's tokens would have no way to refresh.
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		// The new client is what the vault holds, and the app needs a sign-in with it.
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: "other-client",
			secretLast4: "cret",
		});
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(() => r.connectors.install("alpha", { server: SERVER, tools: {} }));
		assert.notEqual(r.connectors.status("alpha")[0]?.state, "ready");
	} finally {
		await r.stop();
	}
});

test("finish refuses an unknown or another app's state, exchanges nothing, and never writes a grant", async () => {
	const r = await rig();
	try {
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, "nope", "good-code"), {
			kind: "expired",
		});
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		r.issuer.challenge(started.authorizeUrl);
		// Another app's state is refused, and — like every finish — the attempt is spent whatever the answer
		// (connector-oauth.test.ts states the same rule for a registered app): nothing was exchanged, nothing stored.
		assert.deepEqual(await r.connectors.oauth.finish("calendar", started.state, "good-code"), {
			kind: "expired",
		});
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
			kind: "expired",
		});
		assert.equal(r.issuer.tokenCalls.length, 0);
		assert.equal((await grant(r)).state, "missing");
		// A FRESH attempt is what works, and its grant is the only one stored.
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		// A replay of a finished attempt is refused the same way and leaves the grant alone.
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code"), {
			kind: "expired",
		});
		const held = await grant(r);
		assert.ok(held.state === "present");
		assert.equal(held.grant.tokens.access_token, "access-1");
		assert.equal(r.issuer.tokenCalls.length, 1);
	} finally {
		await r.stop();
	}
});

test("a padded client id is the same client: saving it again keeps the grants (only the id's value decides)", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		// The setup form's field arrives with the spaces a paste brings: the same client, so nothing is disconnected.
		assert.deepEqual(
			await r.connectors.oauth.setGoogleClient({
				clientId: `  ${CLIENT_ID}  `,
				clientSecret: "a-rotated-secret",
			}),
			{ disconnected: [] },
		);
		assert.equal((await grant(r)).state, "present");
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: CLIENT_ID,
			secretLast4: "cret",
		});
		// And the saved client is the trimmed one: the next refresh authenticates as the owner's client.
		r.issuer.client = { id: CLIENT_ID, secret: "a-rotated-secret" };
		r.now.t += 3600_000;
		assert.equal(await token(r), "access-2");
	} finally {
		await r.stop();
	}
});

test("a client refusal found while a call runs turns a ready status into needs-setup, not a reconnect", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
		// The refresh behind a 401 is refused with invalid_client: the app's status must say "set up Google again".
		r.issuer.fail = () => json({ error: "invalid_client" }, 401);
		await Promise.resolve(unauthorized(r, "access-1")).catch(() => undefined);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		const [status] = r.connectors.status("alpha");
		assert.equal(status?.state, "needs-setup");
		assert.equal(status?.detail, GOOGLE_INVALID_CLIENT_TEXT);
		// A deleted client says its own sentence, and the setup check agrees.
		r.issuer.fail = () => json({ error: "deleted_client" }, 401);
		await Promise.resolve(unauthorized(r, "access-1")).catch(() => undefined);
		assert.equal(r.connectors.status("alpha")[0]?.state, "needs-setup");
		assert.equal(r.connectors.status("alpha")[0]?.detail, GOOGLE_DELETED_CLIENT_TEXT);
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(check.steps.find((step) => step.id === "app")?.fix, GOOGLE_DELETED_CLIENT_TEXT);
		// A sign-in again (invalid_grant) is a reconnect, and it CLEARS the setup sentence.
		r.issuer.fail = () => json({ error: "invalid_grant" }, 400);
		await Promise.resolve(unauthorized(r, "access-1")).catch(() => undefined);
		assert.equal(r.connectors.status("alpha")[0]?.state, "reconnect");
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
	} finally {
		await r.stop();
	}
});

test("a different client is disconnected FIRST: a failed save leaves no old grant beside it", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		// The write fails as a full disk would: the grants must ALREADY be gone, so nothing pairs an old client's tokens with
		// a new client (D6: an ordering a crash cannot get wrong).
		const vault = r.connectors.vault;
		const write = vault.writeGoogleClient.bind(vault);
		vault.writeGoogleClient = async () => {
			throw new Error("the disk is full");
		};
		await assert.rejects(
			() =>
				r.connectors.oauth.setGoogleClient({
					clientId: "other-client",
					clientSecret: "other-secret",
				}),
			/the disk is full/,
		);
		vault.writeGoogleClient = write;
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		// The old client is still the saved one (the write never landed), and it is disconnected: a sign-in again fixes it.
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: CLIENT_ID,
			secretLast4: "9f3a",
		});
		assert.notEqual((await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT)).state, "failed");
	} finally {
		await r.stop();
	}
});

test("an unreadable vault is 'error' and nothing more: the vault's own message never reaches a caller", async () => {
	const r = await rig();
	try {
		// A vault file the store cannot parse: every read fails with the store's own message (which names the file).
		writeFileSync(r.vaultFile, "{not json", { mode: 0o600 });
		assert.deepEqual(await r.connectors.oauth.googleClientState(), { state: "error" });
		const check = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		// The owner reads pi-bot's own sentence, and the state carries no message to leak.
		assert.equal(
			check.steps.find((step) => step.id === "client")?.fix,
			"Pi-bot could not read its vault. Try again, or restart pi-bot.",
		);
		for (const text of [
			JSON.stringify(check),
			JSON.stringify(await r.connectors.oauth.googleClientState()),
		])
			assert.equal(/not valid JSON|vault\.json/u.test(text), false, text);
	} finally {
		await r.stop();
	}
});

test("saving the SAME id with a corrected secret clears the old 'client secret is wrong' refusal", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		// The saved secret is refused: the app is "set up Google again", in the status and in the setup check alike.
		r.issuer.fail = () => json({ error: "invalid_client" }, 401);
		await Promise.resolve(unauthorized(r, "access-1")).catch(() => undefined);
		assert.equal(r.connectors.status("alpha")[0]?.state, "needs-setup");
		assert.equal(
			r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT),
			GOOGLE_INVALID_CLIENT_TEXT,
		);
		const before = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
		assert.equal(before.state, "failed");
		if (before.state !== "failed") throw new Error("unreachable");
		assert.equal(before.reason, "setup");
		const failing = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(failing.steps.find((step) => step.id === "app")?.ok, false);
		assert.equal(failing.steps.find((step) => step.id === "app")?.fix, GOOGLE_INVALID_CLIENT_TEXT);

		// The owner pastes the corrected secret for the SAME client: that sentence was about the secret just replaced.
		r.issuer.fail = undefined;
		r.issuer.client = { id: CLIENT_ID, secret: "the-corrected-secret" };
		assert.deepEqual(
			await r.connectors.oauth.setGoogleClient({
				clientId: CLIENT_ID,
				clientSecret: "the-corrected-secret",
			}),
			{ disconnected: [] },
		);
		// Nothing says "set up Google again" any more, and the recorded outcome is not the old client's refusal.
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		assert.notEqual(r.connectors.status("alpha")[0]?.state, "needs-setup");
		assert.notEqual(r.connectors.status("alpha")[0]?.detail, GOOGLE_INVALID_CLIENT_TEXT);
		const after = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
		assert.notEqual(after.state === "failed" ? after.reason : undefined, "setup");
		const fixed = await checkGoogleSetup({
			origin: OWN_ORIGIN,
			presets: [PRESET],
			oauth: r.connectors.oauth,
		});
		assert.equal(fixed.steps.find((step) => step.id === "app")?.fix, undefined);
		assert.equal(
			JSON.stringify(fixed).includes(GOOGLE_INVALID_CLIENT_TEXT),
			false,
			"the old refusal is gone from the setup check",
		);
		// The grant was never disconnected (the id did not change), and the corrected secret is what a refresh uses.
		assert.equal((await grant(r)).state, "present");
		r.now.t += 3600_000;
		assert.equal(await token(r), "access-2");
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
	} finally {
		await r.stop();
	}
});

test("a sign-in started inside a client save's window is refused at once: no attempt, no token request, no grant", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.issuer.client = undefined;
		const vault = r.connectors.vault;
		const write = vault.writeGoogleClient.bind(vault);
		let releaseWrite = () => {};
		let reachedWrite = () => {};
		const atWrite = new Promise<void>((resolve) => {
			reachedWrite = resolve;
		});
		vault.writeGoogleClient = async (client) => {
			reachedWrite();
			await new Promise<void>((resolve) => {
				releaseWrite = resolve;

				held.add(resolve);
			});
			await write(client);
		};
		const saving = r.connectors.oauth.setGoogleClient({
			clientId: "other-client",
			clientSecret: "other-secret",
		});
		await atWrite; // the save is parked inside its window
		// A sign-in INSIDE the window: the client it would read is on its way out, so it is refused, not started.
		assert.deepEqual(await r.connectors.oauth.start(PRESET_ID, REDIRECT), {
			kind: "failed",
			reason: "client",
		});
		// Nothing reached the token endpoint: only the first sign-in ever exchanged a code.
		assert.equal(r.issuer.tokenCalls.length, 1);
		releaseWrite();
		assert.deepEqual(await saving, { disconnected: [PRESET_ID] });
		// The different id disconnected the first sign-in's app: no grant is left beside the new client.
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: "other-client",
			secretLast4: "cret",
		});
		// And a sign-in AFTER the window works with the new client: the refused one left no attempt behind.
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		assert.equal(r.issuer.tokenCalls.length, 2);
		vault.writeGoogleClient = write;
	} finally {
		await r.stop();
	}
});

test("a sign-in started inside a client clear's window is refused at once: no attempt, no token request, no grant", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.issuer.client = undefined;
		const vault = r.connectors.vault;
		const remove = vault.removeGoogleClient.bind(vault);
		let releaseRemove = () => {};
		let reachedRemove = () => {};
		const atRemove = new Promise<void>((resolve) => {
			reachedRemove = resolve;
		});
		vault.removeGoogleClient = async () => {
			reachedRemove();
			await new Promise<void>((resolve) => {
				releaseRemove = resolve;

				held.add(resolve);
			});
			await remove();
		};
		const clearing = r.connectors.oauth.clearGoogleClient();
		await atRemove; // the clear is parked inside its window
		// The client is still readable in the window, but it is going away: a sign-in now is refused.
		assert.deepEqual(await r.connectors.oauth.start(PRESET_ID, REDIRECT), {
			kind: "failed",
			reason: "client",
		});
		assert.equal(r.issuer.tokenCalls.length, 1);
		assert.deepEqual(await r.connectors.oauth.cancel(PRESET_ID, "any-state"), {
			kind: "expired",
		});
		releaseRemove();
		assert.deepEqual(await clearing, { disconnected: [PRESET_ID] });
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		assert.deepEqual(await r.connectors.oauth.googleClientState(), { state: "missing" });
		vault.removeGoogleClient = remove;
	} finally {
		await r.stop();
	}
});

test("a sign-in that starts BEFORE a clear and finishes inside its window saves nothing", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.issuer.client = undefined;
		const vault = r.connectors.vault;
		const remove = vault.removeGoogleClient.bind(vault);
		let releaseRemove = () => {};
		let reachedRemove = () => {};
		const atRemove = new Promise<void>((resolve) => {
			reachedRemove = resolve;
		});
		vault.removeGoogleClient = async () => {
			reachedRemove();
			await new Promise<void>((resolve) => {
				releaseRemove = resolve;

				held.add(resolve);
			});
			await remove();
		};
		// The sign-in starts (and is held at the issuer) BEFORE the clear begins, so nothing refuses it at start.
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error(JSON.stringify(started));
		r.issuer.challenge(started.authorizeUrl);
		const releaseTokens = r.issuer.holdTokens();
		const finishing = r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
		await r.issuer.arrived;
		const clearing = r.connectors.oauth.clearGoogleClient();
		await atRemove;
		// Google answers INSIDE the window, before the vault removal settles: the save still must not land.
		releaseTokens();
		const done = await finishing;
		releaseRemove();
		assert.deepEqual(await clearing, { disconnected: [PRESET_ID] });
		assert.equal(done.kind, "failed", JSON.stringify(done));
		if (done.kind !== "failed") throw new Error("unreachable");
		// The vault still holds the client while the removal is parked, so the refusal is a sign-in again, not setup.
		assert.equal(done.message, GOOGLE_SIGN_IN_AGAIN_TEXT);
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-2"), false);
		assert.deepEqual(await r.connectors.oauth.googleClientState(), { state: "missing" });
		vault.removeGoogleClient = remove;
	} finally {
		await r.stop();
	}
});

test("a sign-in that starts BEFORE a different-id save and finishes inside its window saves nothing", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.issuer.client = undefined;
		const vault = r.connectors.vault;
		const write = vault.writeGoogleClient.bind(vault);
		let releaseWrite = () => {};
		let reachedWrite = () => {};
		const atWrite = new Promise<void>((resolve) => {
			reachedWrite = resolve;
		});
		vault.writeGoogleClient = async (client) => {
			reachedWrite();
			await new Promise<void>((resolve) => {
				releaseWrite = resolve;

				held.add(resolve);
			});
			await write(client);
		};
		const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error(JSON.stringify(started));
		r.issuer.challenge(started.authorizeUrl);
		const releaseTokens = r.issuer.holdTokens();
		const finishing = r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
		await r.issuer.arrived;
		const saving = r.connectors.oauth.setGoogleClient({
			clientId: "other-client",
			clientSecret: "other-secret",
		});
		await atWrite;
		releaseTokens();
		const done = await finishing;
		releaseWrite();
		assert.deepEqual(await saving, { disconnected: [PRESET_ID] });
		assert.equal(done.kind, "failed", JSON.stringify(done));
		if (done.kind !== "failed") throw new Error("unreachable");
		// The old client's answer is refused with "sign in again": a client IS saved, just not the one that minted it.
		assert.equal(done.message, GOOGLE_SIGN_IN_AGAIN_TEXT);
		// No grant at all: the tokens of the client that is gone have no way to refresh.
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-1"), false);
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: "other-client",
			secretLast4: "cret",
		});
		vault.writeGoogleClient = write;
	} finally {
		await r.stop();
	}
});
test("an exchange-time invalid_client or deleted_client records setup failure for checkGoogleSetup unless client changed", async () => {
	for (const [code, message] of [
		["invalid_client", GOOGLE_INVALID_CLIENT_TEXT],
		["deleted_client", GOOGLE_DELETED_CLIENT_TEXT],
	] as const) {
		const r = await rig();
		try {
			r.issuer.fail = () => json({ error: code }, 401);
			const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
			if (started.kind !== "redirect") throw new Error("unreachable");
			r.issuer.challenge(started.authorizeUrl);
			const failed = await r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
			assert.equal(failed.kind, "failed", code);
			if (failed.kind !== "failed") throw new Error("unreachable");
			assert.equal(failed.reason, "setup");
			assert.equal(failed.message, message);
			assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), message);
			const check = await checkGoogleSetup({
				origin: OWN_ORIGIN,
				presets: [PRESET],
				oauth: r.connectors.oauth,
			});
			assert.equal(check.ok, false);
			assert.equal(check.steps.find((step) => step.id === "app")?.fix, message);
		} finally {
			await r.stop();
		}
	}

	// An exchange-time `access_denied` also carries its §5 message via `failedStatic`.
	const rCancel = await rig();
	try {
		rCancel.issuer.fail = () => json({ error: "access_denied" }, 400);
		const started = await rCancel.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		rCancel.issuer.challenge(started.authorizeUrl);
		const failed = await rCancel.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
		assert.equal(failed.kind, "failed");
		if (failed.kind !== "failed") throw new Error("unreachable");
		assert.equal(failed.reason, "cancelled");
		assert.equal(failed.message, GOOGLE_CANCEL_TEXT);
	} finally {
		await rCancel.stop();
	}

	// If the client was replaced while the exchange failed with `invalid_client`, the new client is NOT marked failed.
	const rRace = await rig();
	try {
		rRace.issuer.fail = () => json({ error: "invalid_client" }, 401);
		const started = await rRace.connectors.oauth.start(PRESET_ID, REDIRECT);
		if (started.kind !== "redirect") throw new Error("unreachable");
		rRace.issuer.challenge(started.authorizeUrl);
		const releaseTokens = rRace.issuer.holdTokens();
		const finishing = rRace.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
		await rRace.issuer.arrived;
		await rRace.connectors.oauth.setGoogleClient({
			clientId: "other-client",
			clientSecret: "other-secret",
		});
		releaseTokens();
		await finishing;
		assert.equal(rRace.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		assert.deepEqual(await rRace.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT), {
			state: "never",
		});
	} finally {
		await rRace.stop();
	}
});

test("setGoogleClient with an invalid id or secret throws before disconnecting any app", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		for (const bad of [
			{ clientId: "other-client", clientSecret: "has a space" },
			{ clientId: "other-client", clientSecret: "bad\u2603secret" },
			{ clientId: "other:client", clientSecret: "good-secret" },
			{ clientId: "other client", clientSecret: "good-secret" },
			{ clientId: "other\nclient", clientSecret: "good-secret" },
			{ clientId: "   ", clientSecret: "good-secret" },
		]) {
			await assert.rejects(() => r.connectors.oauth.setGoogleClient(bad), ConnectorSecretError);
		}
		assert.equal((await grant(r)).state, "present");
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: CLIENT_ID,
			secretLast4: "9f3a",
		});
	} finally {
		await r.stop();
	}
});

test("an unreadable vault during a static-oauth refresh throws ConnectorOAuthUnavailableError, not setup", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const read = r.connectors.vault.readGoogleClient.bind(r.connectors.vault);
		r.connectors.vault.readGoogleClient = async () => ({
			state: "error",
			detail: "EIO: disk read failed",
		});
		await assert.rejects(
			() => Promise.resolve(unauthorized(r, "access-1")),
			ConnectorOAuthUnavailableError,
		);
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		r.mcp.accepted.length = 0;
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(
			() => r.connectors.install("alpha", { server: SERVER, tools: {} }),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(error.message.includes("EIO"), false);
				return true;
			},
		);
		assert.equal(r.connectors.status("alpha")[0]?.state, "unavailable");
		r.connectors.vault.readGoogleClient = read;
	} finally {
		await r.stop();
	}
});

test("connectors.connect for a static-oauth app with no grant and no saved client says needs-setup, not reconnect", async () => {
	const r = await rig({ withClient: false });
	try {
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(
			() => r.connectors.install("alpha", { server: SERVER, tools: {} }),
			(error: unknown) => {
				assert.ok(error instanceof ConnectorNeedsSetupError, String(error));
				assert.equal(error.message, GOOGLE_CLIENT_MISSING_TEXT);
				return true;
			},
		);
		assert.deepEqual(r.connectors.status("alpha"), [
			{
				server: SERVER,
				account: DEFAULT_ACCOUNT,
				state: "needs-setup",
				detail: GOOGLE_CLIENT_MISSING_TEXT,
			},
		]);
		await assert.rejects(
			() => r.connectors.catalog(SERVER),
			(error: unknown) => {
				assert.ok(error instanceof ConnectorNeedsSetupError, String(error));
				assert.equal(error.message, GOOGLE_CLIENT_MISSING_TEXT);
				return true;
			},
		);
		assert.deepEqual(r.mcp.hits, []);
		assert.equal(r.issuer.tokenCalls.length, 0);
	} finally {
		await r.stop();
	}
});

test("(M1) a late invalid_client or deleted_client from a refresh started with the old secret never taints a corrected client", async () => {
	for (const code of ["invalid_client", "deleted_client"] as const) {
		const r = await rig();
		try {
			await signIn(r);
			r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
			await r.connectors.install("alpha", { server: SERVER, tools: {} });
			assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
			// Refresh starts with the old secret and is held at the issuer returning invalid_client / deleted_client.
			r.issuer.fail = () => json({ error: code }, 401);
			const releaseTokens = r.issuer.holdTokens();
			const staleRefresh = Promise.resolve(unauthorized(r, "access-1"));
			await r.issuer.arrived;
			// Owner fixes the secret on the same client ID while that refresh is still in flight.
			r.issuer.fail = undefined;
			r.issuer.client = { id: CLIENT_ID, secret: "good-secret" };
			assert.deepEqual(
				await r.connectors.oauth.setGoogleClient({
					clientId: CLIENT_ID,
					clientSecret: "good-secret",
				}),
				{ disconnected: [] },
			);
			// Now the stale refresh response lands: it still rejects to its caller, but must record nothing.
			releaseTokens();
			await assert.rejects(() => staleRefresh, ConnectorOAuthSetupError);
			assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
			assert.notEqual(r.connectors.status("alpha")[0]?.state, "needs-setup");
			const worked = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
			assert.notEqual(worked.state === "failed" ? worked.reason : undefined, "setup");
			const check = await checkGoogleSetup({
				origin: OWN_ORIGIN,
				presets: [PRESET],
				oauth: r.connectors.oauth,
			});
			assert.equal(check.ok, true);
			// And the next refresh with the corrected secret works cleanly.
			r.now.t += 3600_000;
			assert.equal(await token(r), "access-2");
		} finally {
			await r.stop();
		}
	}
});

test("(M2 saveGrant) disconnect/clear/set(otherId) interleaved while writeOAuth is queued never leaves lastWorked=worked", async () => {
	for (const kind of ["disconnect", "clear", "set-other"] as const) {
		const r = await rig();
		try {
			r.issuer.client = undefined;
			const started = await r.connectors.oauth.start(PRESET_ID, REDIRECT);
			if (started.kind !== "redirect") throw new Error("unreachable");
			r.issuer.challenge(started.authorizeUrl);

			// Intercept writeOAuth on the real vault so we can fire disconnect/clear/set(otherId) AFTER writeOAuth is
			// invoked/queued and BEFORE its promise resolves.
			const vault = r.connectors.vault;
			const origWriteOAuth = vault.writeOAuth.bind(vault);
			let arrivedAtWrite = () => {};
			const atWrite = new Promise<void>((resolve) => {
				arrivedAtWrite = resolve;
			});
			let releaseWrite = () => {};
			const gate = new Promise<void>((resolve) => {
				releaseWrite = resolve;

				held.add(resolve);
			});
			vault.writeOAuth = async (server, account, g) => {
				const pending = origWriteOAuth(server, account, g);
				arrivedAtWrite();
				await gate;
				return pending;
			};

			const finishing = r.connectors.oauth.finish(PRESET_ID, started.state, "good-code");
			await atWrite;
			const change =
				kind === "disconnect"
					? r.connectors.oauth.disconnect(PRESET_ID)
					: kind === "clear"
						? r.connectors.oauth.clearGoogleClient()
						: r.connectors.oauth.setGoogleClient({
								clientId: "other-client",
								clientSecret: "other-secret",
							});
			releaseWrite();
			const [done] = await Promise.all([finishing, change]);
			vault.writeOAuth = origWriteOAuth;

			assert.equal(done.kind, "failed", `${kind}: ${JSON.stringify(done)}`);
			assert.equal((await grant(r)).state, "missing", kind);
			const worked = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
			assert.notEqual(worked.state, "worked", kind);
			const check = await checkGoogleSetup({
				origin: OWN_ORIGIN,
				presets: [PRESET],
				oauth: r.connectors.oauth,
			});
			assert.equal(check.ok, false, kind);
			assert.equal(check.steps.find((step) => step.id === "app")?.ok, false, kind);
		} finally {
			await r.stop();
		}
	}
});

test("(M2 refreshGrant) disconnect/clear/set(otherId) interleaved while replaceOAuth is queued never leaves lastWorked=worked", async () => {
	for (const kind of ["disconnect", "clear", "set-other"] as const) {
		const r = await rig();
		try {
			await signIn(r);
			r.issuer.client = undefined;
			const vault = r.connectors.vault;
			const origReplace = vault.replaceOAuth.bind(vault);
			let arrivedAtReplace = () => {};
			const atReplace = new Promise<void>((resolve) => {
				arrivedAtReplace = resolve;
			});
			let releaseReplace = () => {};
			const gate = new Promise<void>((resolve) => {
				releaseReplace = resolve;

				held.add(resolve);
			});
			vault.replaceOAuth = async (server, account, g, from) => {
				const pending = origReplace(server, account, g, from);
				arrivedAtReplace();
				await gate;
				return pending;
			};

			const refreshing = Promise.resolve(unauthorized(r, "access-1"));
			await atReplace;
			const change =
				kind === "disconnect"
					? r.connectors.oauth.disconnect(PRESET_ID)
					: kind === "clear"
						? r.connectors.oauth.clearGoogleClient()
						: r.connectors.oauth.setGoogleClient({
								clientId: "other-client",
								clientSecret: "other-secret",
							});
			releaseReplace();
			const [refreshResult] = await Promise.allSettled([refreshing, change]);
			vault.replaceOAuth = origReplace;

			assert.equal(refreshResult.status, "rejected", kind);
			assert.ok(
				refreshResult.reason instanceof ConnectorOAuthReconnectError ||
					refreshResult.reason instanceof ConnectorOAuthSetupError,
				kind,
			);
			assert.equal((await grant(r)).state, "missing", kind);
			const worked = await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
			assert.notEqual(worked.state, "worked", kind);
			const check = await checkGoogleSetup({
				origin: OWN_ORIGIN,
				presets: [PRESET],
				oauth: r.connectors.oauth,
			});
			assert.equal(check.ok, false, kind);
			assert.equal(check.steps.find((step) => step.id === "app")?.ok, false, kind);
		} finally {
			await r.stop();
		}
	}
});

test("replaceOAuth returning false when client is missing leaves needs-setup rather than reconnect", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		const releaseTokens = r.issuer.holdTokens();
		const refreshing = Promise.resolve(unauthorized(r, "access-1"));
		await r.issuer.arrived;
		// Clear the client + grant directly on disk while refresh is at Google, so replaceOAuth returns false without
		// bumping epochs first — refreshGrant must still leave needs-setup, never reconnect.
		await r.connectors.vault.removeOAuth(SERVER, DEFAULT_ACCOUNT);
		await r.connectors.vault.removeGoogleClient();
		releaseTokens();
		await assert.rejects(() => refreshing, ConnectorOAuthSetupError);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		assert.equal(
			r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT),
			GOOGLE_CLIENT_MISSING_TEXT,
		);
		assert.equal(r.connectors.status("alpha")[0]?.state, "needs-setup");
	} finally {
		await r.stop();
	}
});

test("token()'s proactive refresh held at Google, then the client cleared: setup error, no reconnect, status needs-setup", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
		// Inside the skew, so `token()` refreshes by itself: the request is held at Google's token endpoint.
		r.now.t += 3600_000 - 1_000;
		const releaseTokens = r.issuer.holdTokens();
		const asked = Promise.resolve(token(r));
		await r.issuer.arrived;
		// The owner clears the client while that refresh is in flight.
		assert.deepEqual(await r.connectors.oauth.clearGoogleClient(), { disconnected: [PRESET_ID] });
		releaseTokens();
		// The answer is for a client that is gone: `token()` throws the setup sentence, not a sign-in again.
		const error = await asked.catch((one: unknown) => one);
		assert.ok(error instanceof ConnectorOAuthSetupError, String(error));
		assert.equal((error as Error).message, GOOGLE_CLIENT_MISSING_TEXT);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		// A clear is the owner's own action: it records no setup refusal of its own (the NEXT request derives one), and the
		// grant is gone, so this account never worked as far as the process knows (D6, §5).
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		assert.deepEqual(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT), {
			state: "never",
		});
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-2"), false);
		// A restart with no grant and no client says "set up Google again", never "sign in again", and never "ready".
		await r.connectors.close();
		const again = r.reopen();
		again.attach({} as never, { install: () => {}, uninstall: () => {} });
		await assert.rejects(
			() => again.install("alpha", { server: SERVER, tools: {} }),
			ConnectorNeedsSetupError,
		);
		assert.deepEqual(again.status("alpha"), [
			{
				server: SERVER,
				account: DEFAULT_ACCOUNT,
				state: "needs-setup",
				detail: GOOGLE_CLIENT_MISSING_TEXT,
			},
		]);
		assert.equal(again.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
	} finally {
		await r.stop();
	}
});

test("insufficient_scope under the fence: a stale refusal records nothing, no client is a setup error, else a sign-in again", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const workedAt = r.now.t;
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");

		// 1. A STALE refusal: another request already refreshed the token this one was refused with, so there is nothing to
		//    say about the account — no reconnect, no failure, and no refresh of its own.
		const issued = await token(r);
		r.now.t += 3600_000 - 1_000;
		assert.equal(await token(r), "access-2", "a proactive refresh rotated the token");
		assert.equal(issued, "access-1");
		const calls = r.issuer.tokenCalls.length;
		assert.equal(await Promise.resolve(scopeRefused(r, "access-1")), undefined);
		assert.equal(r.issuer.tokenCalls.length, calls, "a stale refusal asks Google nothing");
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready", "the app still works");

		// 2. The CURRENT token refused for its scope: a sign-in again, in the grant's own words, with no broader scope asked.
		await assert.rejects(
			() => Promise.resolve(scopeRefused(r, "access-2")),
			ConnectorOAuthReconnectError,
		);
		assert.equal(
			r.issuer.tokenCalls.length,
			calls,
			"a refresh keeps the granted scope: none was made",
		);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), true);
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		// A scope refusal says the app must be signed in again; it is not a recorded failure of a sign-in or a refresh
		// (`lastWorked` stays what the refresh made it), which is why the status below is the only place it shows.
		assert.deepEqual(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT), {
			state: "worked",
			at: r.now.t,
		});
		assert.equal(workedAt, Date.UTC(2026, 11, 1, 9), "the sign-in's own outcome was replaced");
		assert.equal(r.connectors.status("alpha")[0]?.state, "reconnect");

		// 3. Signed in again, then the CLIENT cleared: the scope refusal is about a client that is gone (D6, §5), so it is
		//    setup, not a sign-in — and the status says needs-setup, never reconnect.
		await signIn(r);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		assert.deepEqual(await r.connectors.oauth.clearGoogleClient(), {
			disconnected: [PRESET_ID],
		});
		const refusal = await Promise.resolve(scopeRefused(r, "access-3")).catch((one: unknown) => one);
		assert.ok(refusal instanceof ConnectorOAuthSetupError, String(refusal));
		assert.equal((refusal as Error).message, GOOGLE_CLIENT_MISSING_TEXT);
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		assert.equal(
			r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT),
			GOOGLE_CLIENT_MISSING_TEXT,
		);
		// `status()` derives the same on a later read: the refusal outranks the recorded "ready".
		assert.deepEqual(r.connectors.status("alpha"), [
			{
				server: SERVER,
				account: DEFAULT_ACCOUNT,
				state: "needs-setup",
				detail: GOOGLE_CLIENT_MISSING_TEXT,
			},
		]);
	} finally {
		await r.stop();
	}
});

test("a Disconnect during token()'s proactive refresh records no reconnect: the owner ended the grant, not Google", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
		// Inside the skew, so `token()` refreshes by itself; the answer is held at Google's token endpoint.
		r.now.t += 3600_000 - 1_000;
		const releaseTokens = r.issuer.holdTokens();
		const asked = Promise.resolve(token(r));
		await r.issuer.arrived;
		// The owner presses Disconnect while that refresh is in flight.
		await r.connectors.oauth.disconnect(PRESET_ID);
		releaseTokens();
		const error = await asked.catch((one: unknown) => one);
		assert.ok(error instanceof ConnectorOAuthReconnectError, String(error));
		// Nothing of the stale refresh is recorded: no reconnect flag, no outcome, and nothing on disk.
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		assert.deepEqual(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT), {
			state: "never",
		});
		assert.equal((await grant(r)).state, "missing");
		assert.equal(readFileSync(r.vaultFile, "utf8").includes("access-2"), false);
	} finally {
		await r.stop();
	}
});

test("start() while clearGoogleClient's vault removal is held is refused: failed, no attempt, and finish says expired", async () => {
	const r = await rig();
	try {
		await signIn(r);
		const vault = r.connectors.vault;
		const remove = vault.removeGoogleClient.bind(vault);
		let releaseRemove = () => {};
		let reachedRemove = () => {};
		const atRemove = new Promise<void>((resolve) => {
			reachedRemove = resolve;
		});
		vault.removeGoogleClient = async () => {
			reachedRemove();
			await new Promise<void>((resolve) => {
				releaseRemove = resolve;

				held.add(resolve);
			});
			await remove();
		};
		const clearing = r.connectors.oauth.clearGoogleClient();
		await atRemove;
		assert.deepEqual(await r.connectors.oauth.start(PRESET_ID, REDIRECT), {
			kind: "failed",
			reason: "client",
		});
		releaseRemove();
		assert.deepEqual(await clearing, { disconnected: [PRESET_ID] });
		// No attempt was registered: a finish or a cancel of any state is simply expired.
		assert.deepEqual(await r.connectors.oauth.finish(PRESET_ID, "any-state", "good-code"), {
			kind: "expired",
		});
		assert.deepEqual(await r.connectors.oauth.cancel(PRESET_ID, "any-state"), {
			kind: "expired",
		});
		// Nothing was exchanged beyond the first sign-in, and nothing is left on disk.
		assert.equal(r.issuer.tokenCalls.length, 1);
		assert.equal((await grant(r)).state, "missing");
		vault.removeGoogleClient = remove;
	} finally {
		await r.stop();
	}
});

test("an invalid_client refresh started inside disconnect's window records no setup and no failure", async () => {
	const r = await rig();
	try {
		await signIn(r);
		r.connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
		await r.connectors.install("alpha", { server: SERVER, tools: {} });
		assert.equal(r.connectors.status("alpha")[0]?.state, "ready");
		const vault = r.connectors.vault;
		const remove = vault.removeOAuth.bind(vault);
		let releaseRemove = () => {};
		let reachedRemove = () => {};
		const atRemove = new Promise<void>((resolve) => {
			reachedRemove = resolve;
		});
		vault.removeOAuth = async (server, account) => {
			reachedRemove();
			await new Promise<void>((resolve) => {
				releaseRemove = resolve;

				held.add(resolve);
			});
			await remove(server, account);
		};
		const disconnecting = r.connectors.oauth.disconnect(PRESET_ID);
		await atRemove; // the disconnect is parked inside its window
		// A refresh started inside the window, held at Google, which will refuse the client.
		r.issuer.fail = () => json({ error: "invalid_client" }, 401);
		const releaseTokens = r.issuer.holdTokens();
		const refused = Promise.resolve(unauthorized(r, "access-1")).catch((error: unknown) => error);
		await r.issuer.arrived;
		// Google answers INSIDE the window, while the vault removal is still pending: the refusal belongs to an account the
		// disconnect already ended, so nothing of it may be recorded.
		releaseTokens();
		const error = await refused;
		releaseRemove();
		await disconnecting;
		assert.ok(error instanceof ConnectorOAuthSetupError, String(error));
		r.issuer.fail = undefined;
		// The refusal belongs to a sign-in that the disconnect already ended: no setup sentence, no recorded failure.
		assert.equal(r.connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT), undefined);
		assert.deepEqual(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT), {
			state: "never",
		});
		assert.equal(r.connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT), false);
		// The client is still saved, so the app's next request is a sign-in again (never "set up Google again").
		await assert.rejects(() => Promise.resolve(token(r)), ConnectorOAuthReconnectError);
		assert.equal(
			(await r.connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT)).state,
			"never",
			"a stale refusal leaves no outcome behind",
		);
		vault.removeOAuth = remove;
	} finally {
		await r.stop();
	}
});

test("(Minor 3) concurrent setGoogleClient(otherId) + setGoogleClient(sameId) are serialized and disconnect properly", async () => {
	const r = await rig();
	try {
		await signIn(r);
		assert.equal((await grant(r)).state, "present");
		const vault = r.connectors.vault;
		const origRead = vault.readGoogleClient.bind(vault);
		let slowFirst = true;
		let arrivedFirstRead = () => {};
		const firstReading = new Promise<void>((resolve) => {
			arrivedFirstRead = resolve;
		});
		let releaseFirstRead = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseFirstRead = resolve;

			held.add(resolve);
		});
		vault.readGoogleClient = async () => {
			if (slowFirst) {
				slowFirst = false;
				arrivedFirstRead();
				await gate;
			}
			return origRead();
		};
		// First call replaces CLIENT_ID -> "other-client" (slowed at readGoogleClient).
		const first = r.connectors.oauth.setGoogleClient({
			clientId: "other-client",
			clientSecret: "other-secret",
		});
		await firstReading;
		// Second call writes CLIENT_ID back while first is still reading: serialized, so it reads "other-client" after
		// first finishes and disconnects too, rather than reading the stale CLIENT_ID and thinking sameId=true.
		const second = r.connectors.oauth.setGoogleClient({
			clientId: CLIENT_ID,
			clientSecret: "final-secret",
		});
		releaseFirstRead();
		const [res1, res2] = await Promise.all([first, second]);
		vault.readGoogleClient = origRead;
		assert.deepEqual(res1, { disconnected: [PRESET_ID] });
		assert.deepEqual(res2, { disconnected: [PRESET_ID] });
		assert.equal((await grant(r)).state, "missing");
		assert.deepEqual(await r.connectors.oauth.googleClientState(), {
			state: "present",
			clientId: CLIENT_ID,
			secretLast4: "cret",
		});
	} finally {
		await r.stop();
	}
});

test("deterministic interleaving sweep: every tick offset 0..10 preserves grant/client/status/setup invariants", async () => {
	const yieldTicks = async (n: number) => {
		for (let i = 0; i < n; i += 1) await Promise.resolve();
	};
	const mcp = await startFakeMcpServer({ accepted: [] });
	const root = mkdtempSync(path.join(os.tmpdir(), "pibot-google-sweep-"));
	try {
		const ops = ["signin", "refresh", "refresh-invalid-client"] as const;
		const changes = ["disconnect", "clear", "set-other", "set-same"] as const;
		for (const opKind of ops) {
			for (const changeKind of changes) {
				for (let tick = 0; tick <= 10; tick += 1) {
					const dir = path.join(root, `${opKind}-${changeKind}-${tick}`);
					const issuer = new GoogleIssuer();
					// Accept any Basic client header and record which client_id minted each token.
					issuer.client = undefined;
					const mintedByClient = new Map<string, string>();
					const origOnToken = (access: string) => {
						mcp.accepted.push(access);
						const lastCall = issuer.tokenCalls[issuer.tokenCalls.length - 1];
						const auth = lastCall?.authorization ?? "";
						const clientId = auth.startsWith("Basic ")
							? Buffer.from(auth.slice(6), "base64").toString("utf8").split(":")[0]
							: lastCall?.form.client_id;
						if (clientId) mintedByClient.set(access, clientId);
					};
					issuer.onToken = origOnToken;
					const now = { t: Date.UTC(2026, 11, 1, 9) };
					const connectors = createConnectors({
						dataDir: dir,
						presets: [PRESET],
						metadata: googleTestMetadata,
						now: () => now.t,
						fetch: async (_input, init) => fetch(mcp.url, init),
						oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
						approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
					});
					connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
					try {
						await connectors.vault.writeGoogleClient({
							clientId: CLIENT_ID,
							clientSecret: CLIENT_SECRET,
						});
						let preparedState: string | undefined;
						if (opKind === "signin") {
							const started = await connectors.oauth.start(PRESET_ID, REDIRECT);
							if (started.kind !== "redirect") throw new Error("unreachable");
							issuer.challenge(started.authorizeUrl);
							preparedState = started.state;
						} else {
							const started = await connectors.oauth.start(PRESET_ID, REDIRECT);
							if (started.kind !== "redirect") throw new Error("unreachable");
							issuer.challenge(started.authorizeUrl);
							await connectors.oauth.finish(PRESET_ID, started.state, "good-code");
							if (opKind === "refresh-invalid-client")
								issuer.fail = () => json({ error: "invalid_client" }, 401);
						}

						const op =
							opKind === "signin"
								? connectors.oauth.finish(PRESET_ID, preparedState as string, "good-code")
								: Promise.resolve(
										connectors.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).onUnauthorized?.({
											response: new Response(null, {
												status: 401,
												headers: { "www-authenticate": 'Bearer realm="x"' },
											}),
											serverUrl: new URL(PRESET.url),
											fetch: globalThis.fetch,
											token: "access-1",
										}),
									);

						await yieldTicks(tick);
						if (opKind === "refresh-invalid-client" && changeKind === "set-same") {
							issuer.fail = undefined;
						}
						const change =
							changeKind === "disconnect"
								? connectors.oauth.disconnect(PRESET_ID)
								: changeKind === "clear"
									? connectors.oauth.clearGoogleClient()
									: changeKind === "set-other"
										? connectors.oauth.setGoogleClient({
												clientId: "other-client",
												clientSecret: "other-secret",
											})
										: connectors.oauth.setGoogleClient({
												clientId: CLIENT_ID,
												clientSecret: "corrected-secret",
											});

						await Promise.allSettled([op, change]);

						const readG = await connectors.vault.readOAuth(SERVER, DEFAULT_ACCOUNT);
						const readC = await connectors.vault.readGoogleClient();
						const worked = await connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
						const setupCheck = await checkGoogleSetup({
							origin: OWN_ORIGIN,
							presets: [PRESET],
							oauth: connectors.oauth,
						});

						// Invariant 1: no grant on disk without a matching client ID.
						if (readG.state === "present") {
							assert.equal(readC.state, "present", `${opKind}/${changeKind}@${tick}`);
							if (readC.state === "present") {
								assert.equal(
									mintedByClient.get(readG.grant.tokens.access_token),
									readC.client.clientId,
									`${opKind}/${changeKind}@${tick}`,
								);
							}
						} else {
							// Invariant 2: no grant on disk -> lastWorked/status/setup never worked/ready.
							assert.notEqual(worked.state, "worked", `${opKind}/${changeKind}@${tick}`);
							assert.equal(
								setupCheck.steps.find((step) => step.id === "app")?.ok,
								false,
								`${opKind}/${changeKind}@${tick}`,
							);
							await connectors.install("alpha", { server: SERVER, tools: {} }).catch(() => {});
							assert.notEqual(
								connectors.status("alpha")[0]?.state,
								"ready",
								`${opKind}/${changeKind}@${tick}`,
							);
						}

						// Invariant 3: a corrected client saved after a failing request started never shows setupNeeded.
						if (opKind === "refresh-invalid-client" && changeKind === "set-same") {
							assert.equal(
								connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT),
								undefined,
								`${opKind}/${changeKind}@${tick}`,
							);
						}
					} finally {
						await connectors.close();
					}
				}
			}
		}
	} finally {
		await mcp.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("held-vault sweep: a client change held at every vault call, in both orders, holds the fence invariants", async () => {
	const mcp = await startFakeMcpServer({ accepted: [] });
	const root = mkdtempSync(path.join(os.tmpdir(), "pibot-google-held-sweep-"));
	type OpKind = "signin" | "refresh" | "refresh-fail" | "token";
	type ChangeKind = "disconnect" | "clear" | "set-other" | "set-same";
	// The vault call each operation and each change is held at: exactly the calls the fences in `connector-oauth.ts` guard.
	const opPause: Record<OpKind, VaultCall[]> = {
		signin: ["readGoogleClient", "writeOAuth"],
		refresh: ["readOAuth", "readGoogleClient", "replaceOAuth"],
		"refresh-fail": ["readGoogleClient"],
		token: ["replaceOAuth"],
	};
	const changePause: Record<ChangeKind, VaultCall[]> = {
		disconnect: ["removeOAuth"],
		clear: ["removeOAuth", "removeGoogleClient"],
		"set-other": ["removeOAuth", "writeGoogleClient"],
		"set-same": ["writeGoogleClient"],
	};
	let cells = 0;
	let held = 0;
	try {
		for (const opKind of Object.keys(opPause) as OpKind[])
			for (const changeKind of Object.keys(changePause) as ChangeKind[])
				for (const atOp of opPause[opKind])
					for (const atChange of changePause[changeKind])
						for (const order of ["change-then-op", "op-then-change"] as const) {
							cells += 1;
							const label = `${opKind}/${changeKind}/${order}/op@${atOp}/change@${atChange}`;
							const dir = path.join(root, `${cells}`);
							const issuer = new GoogleIssuer();
							// Any client authenticates, so a stale request is not refused by the issuer: what is under test is
							// pi-bot's own fence, not Google's client check.
							issuer.client = undefined;
							const mintedByClient = new Map<string, string>();
							issuer.onToken = (access) => {
								mcp.accepted.push(access);
								const last = issuer.tokenCalls[issuer.tokenCalls.length - 1];
								const basic = last?.authorization ?? "";
								const clientId = basic.startsWith("Basic ")
									? Buffer.from(basic.slice(6), "base64").toString("utf8").split(":")[0]
									: last?.form.client_id;
								if (clientId) mintedByClient.set(access, clientId);
							};
							const now = { t: Date.UTC(2026, 11, 1, 9) };
							const pauser = pausingVault(
								createConnectorVault(path.join(dir, "state", "vault.json")),
							);
							const connectors = createConnectors({
								dataDir: dir,
								vault: pauser.vault,
								presets: [PRESET],
								metadata: googleTestMetadata,
								now: () => now.t,
								fetch: async (_input, init) => fetch(mcp.url, init),
								oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
								approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
							});
							try {
								connectors.attach({} as never, { install: () => {}, uninstall: () => {} });
								await connectors.vault.writeGoogleClient({
									clientId: CLIENT_ID,
									clientSecret: CLIENT_SECRET,
								});
								const first = await connectors.oauth.start(PRESET_ID, REDIRECT);
								assert.equal(first.kind, "redirect", label);
								if (first.kind !== "redirect") throw new Error(label);
								issuer.challenge(first.authorizeUrl);
								const signedIn = await connectors.oauth.finish(PRESET_ID, first.state, "good-code");
								// Every cell but the sign-in one starts from a working sign-in: its grant is what the op
								// supersedes and what must never be left behind beside a client that did not mint it.
								if (opKind !== "signin") {
									assert.deepEqual(signedIn, { kind: "connected" }, label);
									const start = await connectors.oauth.start(PRESET_ID, REDIRECT);
									assert.equal(start.kind, "redirect", label);
								}
								let prepared: string | undefined;
								if (opKind === "signin") {
									const started = await connectors.oauth.start(PRESET_ID, REDIRECT);
									if (started.kind !== "redirect") throw new Error(label);
									issuer.challenge(started.authorizeUrl);
									prepared = started.state;
								} else {
									// Inside the 30 s skew, so `token()` refreshes by itself.
									now.t += 3600_000 - 1_000;
									if (opKind === "refresh-fail")
										issuer.fail = () => json({ error: "invalid_client" }, 401);
								}
								const runOp = (): Promise<unknown> => {
									if (opKind === "signin")
										return connectors.oauth.finish(PRESET_ID, prepared as string, "good-code");
									if (opKind === "token")
										return Promise.resolve(
											connectors.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).token(),
										);
									return Promise.resolve(
										connectors.oauth.authProvider(SERVER, DEFAULT_ACCOUNT).onUnauthorized?.({
											response: new Response(null, {
												status: 401,
												headers: { "www-authenticate": 'Bearer realm="x"' },
											}),
											serverUrl: new URL(PRESET.url),
											fetch: globalThis.fetch,
											token: "access-1",
										}),
									);
								};
								const runChange = (): Promise<unknown> =>
									changeKind === "disconnect"
										? connectors.oauth.disconnect(PRESET_ID)
										: changeKind === "clear"
											? connectors.oauth.clearGoogleClient()
											: changeKind === "set-other"
												? connectors.oauth.setGoogleClient({
														clientId: "other-client",
														clientSecret: "other-secret",
													})
												: connectors.oauth.setGoogleClient({
														clientId: CLIENT_ID,
														clientSecret: "corrected-secret",
													});

								if (order === "change-then-op") {
									// The change sits inside its window; the operation then starts under it. It is refused
									// before touching the vault (the fence at `start`/`grantOf`), so its own pause point may
									// legitimately never be reached — that is what `settledFirst` guards.
									const changePoint = pauser.arm(atChange);
									const change = runChange();
									await reached(changePoint, `${label} change`);
									const atOpPoint = pauser.arm(atOp);
									const op = runOp();
									if ((await settledFirst(op, atOpPoint)) === "call") held += 1;
									const parked = await Promise.race([
										atOpPoint.reached.then(() => "parked" as const),
										op.then(
											() => "done" as const,
											() => "done" as const,
										),
									]);
									if (parked === "parked") atOpPoint.release();
									pauser.releaseAll();
									changePoint.release();
									await Promise.allSettled([op, change]);
								} else {
									// The operation sits inside its window; the change then lands under it.
									const atOpPoint = pauser.arm(atOp);
									const op = runOp();
									await reached(atOpPoint, `${label} op`);
									const changePoint = pauser.arm(atChange);
									const change = runChange();
									await settledFirst(change, changePoint);
									pauser.releaseAll();
									atOpPoint.release();
									changePoint.release();
									await Promise.allSettled([op, change]);
								}
								issuer.fail = undefined;

								const onDisk = await connectors.vault.readOAuth(SERVER, DEFAULT_ACCOUNT);
								const client = await connectors.vault.readGoogleClient();
								const worked = await connectors.oauth.lastWorked(SERVER, DEFAULT_ACCOUNT);
								const setupCheck = await checkGoogleSetup({
									origin: OWN_ORIGIN,
									presets: [PRESET],
									oauth: connectors.oauth,
								});
								// Invariant 1: a grant on disk belongs to the client the vault holds (the id that minted it).
								if (onDisk.state === "present") {
									assert.equal(client.state, "present", label);
									if (client.state === "present")
										assert.equal(
											mintedByClient.get(onDisk.grant.tokens.access_token),
											client.client.clientId,
											label,
										);
								}
								// Invariant 5: a disconnect that RESOLVED leaves no grant behind — a stale save must not
								// resurrect the account the owner just disconnected.
								if (changeKind === "disconnect" || changeKind === "clear")
									assert.equal(onDisk.state, "missing", label);
								// Invariant 4: no client at all is never a "sign in again", whatever a stale path recorded.
								if (client.state === "missing")
									assert.equal(
										connectors.oauth.needsReconnect(SERVER, DEFAULT_ACCOUNT),
										false,
										label,
									);
								if (onDisk.state !== "present") {
									// Invariant 2: no grant, so nothing may say the app worked or is ready.
									assert.notEqual(worked.state, "worked", label);
									assert.equal(
										setupCheck.steps.find((step) => step.id === "app")?.ok,
										false,
										label,
									);
									await connectors.install("alpha", { server: SERVER, tools: {} }).catch(() => {});
									assert.notEqual(connectors.status("alpha")[0]?.state, "ready", label);
								}
								// Invariant 3: a same-id fix is never left with a setup sentence from an earlier request.
								if (changeKind === "set-same")
									assert.equal(
										connectors.oauth.setupNeeded(SERVER, DEFAULT_ACCOUNT),
										undefined,
										label,
									);
							} finally {
								pauser.releaseAll();
							}
							await connectors.close();
						}
		// One cell per (op, change, pause points, order): the sweep has to stay a fast check, not a suite.
		assert.ok(cells >= 60, `only ${cells} cells`);
		assert.ok(held >= 1, "at least one operation must be held inside its own vault call");
	} finally {
		await mcp.close();
		rmSync(root, { recursive: true, force: true });
	}
});
