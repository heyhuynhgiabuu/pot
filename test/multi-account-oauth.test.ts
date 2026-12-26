// Integration, security, and SQLite/vault restart tests for PR 3a multi-account OAuth (1 account per bot).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { listApprovals } from "../src/core/approval-store.ts";
import { botBySlug, createBot, setBotConnectors } from "../src/core/bots.ts";
import {
	addConnectorGrant,
	argsHash,
	connectorGrantDir,
	takeConnectorGrant,
} from "../src/core/connector-grants.ts";
import { createConnectorOAuth } from "../src/core/connector-oauth.ts";
import {
	type ConnectorOAuthGrant,
	createConnectorVault,
	DEFAULT_ACCOUNT,
} from "../src/core/connector-vault.ts";
import { connectorToolName, validateConnectorList } from "../src/core/connectors-store.ts";
import { checkGoogleSetup } from "../src/core/google-setup.ts";
import {
	CONNECTOR_PRESETS,
	type ConnectorPreset,
	presetServerName,
} from "../src/shared/connector-presets.ts";
import { GOOGLE_VAULT_UNREADABLE_TEXT } from "../src/shared/google-errors.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until, withServer } from "./web/helpers.ts";

function tempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGrant(token: string, refreshToken = `ref-${token}`): ConnectorOAuthGrant {
	return {
		tokens: {
			access_token: token,
			token_type: "Bearer",
			refresh_token: refreshToken,
			expires_in: 3600,
			scope: "https://www.googleapis.com/auth/gmail.readonly",
		},
		tokensExpireAt: Date.UTC(2027, 0, 1),
		scope: "https://www.googleapis.com/auth/gmail.readonly",
		redirectUri: "https://pot.example/api/connectors/oauth/callback/gmail",
	};
}

const GMAIL_PRESET = CONNECTOR_PRESETS.find((p) => p.id === "gmail") as ConnectorPreset;
const GOOGLE_PRESETS = CONNECTOR_PRESETS.filter((p) => p.auth.kind === "static-oauth");

function fakeGoogleMetadata(issuer: string) {
	return {
		issuer,
		authorization_endpoint: `${issuer}/authorize`,
		token_endpoint: `${issuer}/token`,
		response_types_supported: ["code"],
	};
}

test("vault listOAuthAccounts sorts default first then ASCII, skips corrupt entries, and throws on corrupt vault file", async () => {
	const dir = tempDir("multi-oauth-vault-");
	const file = path.join(dir, "vault.json");
	try {
		const vault = createConnectorVault(file);
		const server = presetServerName("gmail");
		await vault.writeOAuth(server, "work", makeGrant("tok-work"));
		await vault.writeOAuth(server, "personal", makeGrant("tok-personal"));
		await vault.writeOAuth(server, DEFAULT_ACCOUNT, makeGrant("tok-default"));
		await vault.writeOAuth(presetServerName("google-drive"), "work", makeGrant("tok-drive"));

		assert.deepEqual(await vault.listOAuthAccounts(server), ["default", "personal", "work"]);
		assert.deepEqual(await vault.listOAuthAccounts(presetServerName("google-drive")), ["work"]);
		assert.deepEqual(await vault.listOAuthAccounts(presetServerName("todoist")), []);

		// Corrupt vault file makes listOAuthAccounts throw (fail-closed for disconnectStaticApps).
		writeFileSync(file, "{not-json", { mode: 0o600 });
		await assert.rejects(() => vault.listOAuthAccounts(server));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("connector-oauth isolates in-flight attempts and grants per account, and Google client changes disconnect all accounts", async () => {
	const dir = tempDir("multi-oauth-core-");
	const file = path.join(dir, "vault.json");
	const now = Date.UTC(2026, 11, 26, 10, 0, 0);
	let exchangeCount = 0;
	const fakeFetch = (async () => {
		exchangeCount += 1;
		return new Response(
			JSON.stringify({
				access_token: `access-${exchangeCount}`,
				refresh_token: `refresh-${exchangeCount}`,
				token_type: "Bearer",
				expires_in: 3600,
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as unknown as typeof fetch;

	try {
		const vault = createConnectorVault(file);
		const oauth = createConnectorOAuth({
			vault,
			now: () => now,
			presets: GOOGLE_PRESETS,
			metadata: fakeGoogleMetadata,
			fetch: { fetch: fakeFetch },
		});
		await oauth.setGoogleClient({ clientId: "cid-1", clientSecret: "csec-1" });

		const redirect = "https://pot.example/api/connectors/oauth/callback/gmail";
		const startPersonal = await oauth.start("gmail", redirect, "personal");
		const startWork = await oauth.start("gmail", redirect, "work");
		assert.equal(startPersonal.kind, "redirect");
		assert.equal(startWork.kind, "redirect");

		// Starting `work` did NOT wipe `personal`'s pending attempt, and disconnecting `work` leaves `personal` intact.
		const donePersonal = await oauth.finish("gmail", startPersonal.state, "code-p");
		assert.deepEqual(donePersonal, { kind: "connected", account: "personal" });

		const doneWork = await oauth.finish("gmail", startWork.state, "code-w");
		assert.deepEqual(doneWork, { kind: "connected", account: "work" });

		const server = presetServerName("gmail");
		assert.deepEqual(await vault.listOAuthAccounts(server), ["personal", "work"]);
		assert.equal((await oauth.secret(server, "personal")).state, "present");
		assert.equal((await oauth.secret(server, "work")).state, "present");

		// checkGoogleSetup succeeds when only non-default accounts (`personal`, `work`) are signed in.
		const check1 = await checkGoogleSetup({
			origin: "https://pot.example",
			presets: [GMAIL_PRESET],
			oauth,
		});
		assert.equal(check1.ok, true);
		assert.equal(check1.steps.find((s) => s.id === "app")?.ok, true);

		// Disconnecting `work` leaves `personal` untouched.
		const pendingPersonal = await oauth.start("gmail", redirect, "personal");
		assert.equal(pendingPersonal.kind, "redirect");
		await oauth.disconnect("gmail", "work");
		assert.deepEqual(await vault.listOAuthAccounts(server), ["personal"]);
		// Pending `personal` attempt was NOT wiped by disconnecting `work`.
		const rePersonal = await oauth.finish("gmail", pendingPersonal.state, "code-p2");
		assert.deepEqual(rePersonal, { kind: "connected", account: "personal" });

		// Start a pending `work` attempt AND store a `default` grant, then rotate to a NEW Google client ID:
		// BOTH stored grants (`default`, `personal`) AND the pending `work` attempt must be invalidated.
		await vault.writeOAuth(server, DEFAULT_ACCOUNT, makeGrant("tok-def"));
		const pendingWork = await oauth.start("gmail", redirect, "work");
		assert.equal(pendingWork.kind, "redirect");
		const rotated = await oauth.setGoogleClient({ clientId: "cid-2", clientSecret: "csec-2" });
		assert.ok(rotated.disconnected.includes("gmail"));
		assert.deepEqual(await vault.listOAuthAccounts(server), []);
		assert.deepEqual(await oauth.finish("gmail", pendingWork.state, "code-w2"), {
			kind: "expired",
		});

		// Same client ID with rotated secret leaves grants intact.
		await vault.writeOAuth(server, "work", makeGrant("tok-work-2"));
		const sameId = await oauth.setGoogleClient({ clientId: "cid-2", clientSecret: "csec-2-new" });
		assert.deepEqual(sameId.disconnected, []);
		assert.deepEqual(await vault.listOAuthAccounts(server), ["work"]);

		// clearGoogleClient removes non-default `work` grant too.
		await oauth.clearGoogleClient();
		assert.deepEqual(await vault.listOAuthAccounts(server), []);
	} finally {
		await new Promise((r) => setTimeout(r, 10));
		rmSync(dir, { recursive: true, force: true });
	}
});

test("corrupt vault.json returns VAULT_UNREADABLE in checkGoogleSetup while HTTP /api/connectors/servers and /api/apps stay 200", async () => {
	await withServer(async (h) => {
		writeFileSync(h.bot.connectors.vault.file, "{corrupt-json", { mode: 0o600 });

		const serversRes = await h.get("/api/connectors/servers");
		assert.equal(serversRes.status, 200);
		const gmail = serversRes.json.presets.find((p: { id: string }) => p.id === "gmail");
		assert.equal(gmail.connected, false);
		assert.deepEqual(gmail.accounts, []);

		const appsRes = await h.get("/api/apps");
		assert.equal(appsRes.status, 200);

		const check = await checkGoogleSetup({
			origin: "https://pot.example",
			presets: [GMAIL_PRESET],
			oauth: h.bot.connectors.oauth,
		});
		assert.equal(check.ok, false);
		assert.equal(check.steps.find((s) => s.id === "app")?.fix, GOOGLE_VAULT_UNREADABLE_TEXT);
	});
});

test("ConnectorGrant and Approval account binding prevent cross-account replay when switching a bot from personal to work", async () => {
	const dir = tempDir("multi-oauth-grants-");
	const now = Date.UTC(2026, 11, 26, 12, 0, 0);
	try {
		const grantDir = connectorGrantDir(dir, "pi");
		const hash = argsHash({ to: "boss@acme.test", body: "hi" });

		// Grant approved for `personal` MUST NOT satisfy `work` (or `default`).
		addConnectorGrant(grantDir, {
			id: "a1",
			conversation: 1,
			server: "app-gmail",
			account: "personal",
			tool: "send_email",
			argsHash: hash,
			expiresAt: now + 60_000,
		});
		assert.equal(
			takeConnectorGrant(
				grantDir,
				{ server: "app-gmail", account: "work", tool: "send_email", argsHash: hash },
				now,
			),
			undefined,
		);
		assert.equal(
			takeConnectorGrant(
				grantDir,
				{ server: "app-gmail", account: DEFAULT_ACCOUNT, tool: "send_email", argsHash: hash },
				now,
			),
			undefined,
		);
		const taken = takeConnectorGrant(
			grantDir,
			{ server: "app-gmail", account: "personal", tool: "send_email", argsHash: hash },
			now,
		);
		assert.equal(taken?.id, "a1");

		// Legacy grant (no `account` field) matches ONLY `default`, never `work`.
		addConnectorGrant(grantDir, {
			id: "a2",
			conversation: 1,
			server: "app-gmail",
			tool: "send_email",
			argsHash: hash,
			expiresAt: now + 60_000,
		});
		assert.equal(
			takeConnectorGrant(
				grantDir,
				{ server: "app-gmail", account: "work", tool: "send_email", argsHash: hash },
				now,
			),
			undefined,
		);
		assert.equal(
			takeConnectorGrant(
				grantDir,
				{ server: "app-gmail", account: DEFAULT_ACCOUNT, tool: "send_email", argsHash: hash },
				now,
			)?.id,
			"a2",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("raiseTool dedupes per account and applyAllow writes account-bound grants; validateConnectorList still enforces 1 entry per server per bot", async () => {
	const dir = tempDir("multi-oauth-approvals-");
	const bot = await openFauxBot(dir);
	try {
		// validateConnectorList still rejects 2 accounts of the same server on 1 bot (PR 3b stays deferred).
		assert.throws(
			() =>
				validateConnectorList([
					{ server: "app-gmail", account: "personal", tools: { list_messages: "read" } },
					{ server: "app-gmail", account: "work", tools: { list_messages: "read" } },
				]),
			/listed twice/,
		);

		const pi = await botBySlug(bot.harness, "pi");
		assert.ok(pi);
		const hash = argsHash({ id: "m1" });
		const first = await bot.approvals.raiseTool({
			bot: pi,
			conversationId: pi.conversationId,
			task: 101,
			callId: "c1",
			server: "app-gmail",
			account: "personal",
			tool: "send_email",
			argsText: '{"id":"m1"}',
			argsHash: hash,
		});
		assert.equal(first.kind, "raised");
		assert.equal(first.approval.account, "personal");

		// Same server/tool/argsHash on `work` MUST raise a distinct card (not dedupe onto `personal`).
		const second = await bot.approvals.raiseTool({
			bot: pi,
			conversationId: pi.conversationId,
			task: 102,
			callId: "c2",
			server: "app-gmail",
			account: "work",
			tool: "send_email",
			argsText: '{"id":"m1"}',
			argsHash: hash,
		});
		assert.equal(second.kind, "raised");
		assert.equal(second.approval.account, "work");
		assert.notEqual(second.approval.id, first.approval.id);

		// Allowing `personal`'s card writes a grant scoped strictly to `personal`.
		await bot.approvals.decide(pi.slug, pi.conversationId, first.approval.id, "allow");
		const grantDir = connectorGrantDir(dir, pi.slug);
		assert.equal(
			takeConnectorGrant(
				grantDir,
				{ server: "app-gmail", account: "work", tool: "send_email", argsHash: hash },
				bot.now(),
			),
			undefined,
		);
		assert.equal(
			takeConnectorGrant(
				grantDir,
				{ server: "app-gmail", account: "personal", tool: "send_email", argsHash: hash },
				bot.now(),
			)?.id,
			first.approval.id,
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("two bots bind distinct OAuth accounts (personal vs work), survive SQLite+vault restart, and disconnect is isolated", async () => {
	const dir = tempDir("multi-oauth-restart-");
	let bot = await openFauxBot(dir);
	try {
		const { bot: beta } = await createBot(bot.harness, { name: "Work Bot", role: "Work helper" });
		const server = presetServerName("gmail");
		await bot.connectors.vault.writeGoogleClient({ clientId: "cid-r", clientSecret: "csec-r" });
		await bot.connectors.vault.writeOAuth(server, "personal", makeGrant("tok-p"));
		await bot.connectors.vault.writeOAuth(server, "work", makeGrant("tok-w"));

		await setBotConnectors(bot, "pi", [{ server, account: "personal", tools: {} }]);
		await setBotConnectors(bot, beta.slug, [{ server, account: "work", tools: {} }]);

		// Restart over the exact same dataDir (SQLite + vault.json).
		await bot.close();
		bot = await openFauxBot(dir);

		assert.deepEqual(await bot.connectors.vault.listOAuthAccounts(server), ["personal", "work"]);
		const piAfter = await botBySlug(bot.harness, "pi");
		const betaAfter = await botBySlug(bot.harness, beta.slug);
		assert.equal(piAfter?.connectors?.[0]?.account, "personal");
		assert.equal(betaAfter?.connectors?.[0]?.account, "work");

		// Disconnect `work` only: `personal` stays stored and intact.
		await bot.connectors.oauth.disconnect("gmail", "work");
		assert.deepEqual(await bot.connectors.vault.listOAuthAccounts(server), ["personal"]);
		assert.equal((await bot.connectors.vault.readOAuth(server, "personal")).state, "present");
		assert.equal((await bot.connectors.vault.readOAuth(server, "work")).state, "missing");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("prepareBotConnectors rejects unverified read modes on an offline account and accepts defaultConnectorTools on a connected account", async () => {
	const server = await startFakeMcpServer({ accepted: ["tok-personal", "tok-work"] });
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			await h.request("PUT", "/api/connectors/credentials/notes/personal", {
				body: { secret: "tok-personal" },
			});
			const first = await h.request("PATCH", "/api/bots/pi", {
				body: {
					connectors: [
						{ server: "notes", account: "personal", tools: { lookup: "read", append_note: "off" } },
					],
				},
			});
			assert.equal(first.status, 200, first.text);

			// Switching to offline `work` with `"read"` mode must fail closed with 409 (unverified read on new account).
			const offlineSwitch = await h.request("PATCH", "/api/bots/pi", {
				body: {
					connectors: [
						{ server: "notes", account: "work", tools: { lookup: "read", append_note: "off" } },
					],
				},
			});
			assert.equal(offlineSwitch.status, 409, offlineSwitch.text);

			// Once `work` has a valid credential, switching with defaultConnectorTools (`read` / `off`) succeeds.
			await h.request("PUT", "/api/connectors/credentials/notes/work", {
				body: { secret: "tok-work" },
			});
			const onlineSwitch = await h.request("PATCH", "/api/bots/pi", {
				body: {
					connectors: [
						{ server: "notes", account: "work", tools: { lookup: "read", append_note: "off" } },
					],
				},
			});
			assert.equal(onlineSwitch.status, 200, onlineSwitch.text);
			assert.equal(onlineSwitch.json.bot.connectors[0]?.account, "work");
		});
	} finally {
		await server.close();
	}
});

test("gateHookFor blocks parked-signal replay when bot switches from personal to work while approval is pending", async () => {
	const dir = tempDir("multi-oauth-gate-");
	const server = await startFakeMcpServer({ accepted: ["tok-personal", "tok-work"] });
	const toolName = connectorToolName("notes", "append_note");
	const bot = await openFauxBot(dir, {
		connectors: { servers: [{ name: "notes", url: server.url, auth: { kind: "bearer" } }] },
		responses: [
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await tools.${toolName}({ key: "k1", text: "from-personal" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("blocked cleanly"),
		],
	});
	try {
		await bot.connectors.vault.write("notes", "personal", "tok-personal");
		await bot.connectors.vault.write("notes", "work", "tok-work");
		await setBotConnectors(bot, "pi", [
			{ server: "notes", account: "personal", tools: { lookup: "read", append_note: "write" } },
		]);

		const pi = await botBySlug(bot.harness, "pi");
		assert.ok(pi);
		const submitted = await bot.root.submit(
			{
				type: "input",
				content: "append a note",
				requestId: "multi-acc-gate-1",
			},
			BACKGROUND_CONTEXT,
		);
		const waitPromise = submitted.wait(BACKGROUND_CONTEXT);

		// Wait until the pending approval card for `personal` is raised and parked.
		await until(
			async () => {
				const cards = await listApprovals(bot.harness, pi.conversationId);
				return cards.some((c) => c.kind === "tool" && c.status === "pending");
			},
			10_000,
			"pending tool approval card",
		);

		const [card] = await listApprovals(bot.harness, pi.conversationId);
		assert.ok(card);
		assert.equal(card.account, "personal");

		// Switch the bot's connector to `work` while the card is still pending, then allow the `personal` card.
		await setBotConnectors(bot, "pi", [
			{ server: "notes", account: "work", tools: { lookup: "read", append_note: "write" } },
		]);
		await bot.approvals.decide("pi", pi.conversationId, card.id, "allow");
		await waitPromise;

		// Zero calls may reach the MCP server on `work` (or `personal`): gateHookFor blocked the account mismatch.
		assert.equal(server.calls.length, 0);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
