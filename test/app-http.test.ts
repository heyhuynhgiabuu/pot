// App Packs Slice 2 tests (docs/app-packs-and-extensions-design.md):
// http-declarative driver, path/query/JSON interpolation, pickJsonPath, generalized oauth-client:<appId>,
// bundled GitHub REST pilot pack, and end-to-end host auth / redaction / write-approval / tamper / restart tests.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import {
	AppHttpError,
	formatUntrustedAppData,
	interpolateJsonBody,
	interpolatePathTemplate,
	interpolateQueryTemplate,
	pickJsonPath,
} from "../src/core/app-http.ts";
import { createBot, setBotConnectors } from "../src/core/bots.ts";
import {
	createConnectorVault,
	GOOGLE_CLIENT_KEY,
	oauthClientVaultKey,
} from "../src/core/connector-vault.ts";
import { connectorToolName } from "../src/core/connectors-store.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { messageText } from "../src/core/text.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-app-http-"));

type RecordedHttpReq = {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	body: string;
};

async function startFakeRestServer(
	handler: (req: RecordedHttpReq, res: ServerResponse) => void,
): Promise<{
	origin: string;
	requests: RecordedHttpReq[];
	close: () => Promise<void>;
}> {
	const requests: RecordedHttpReq[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const record: RecordedHttpReq = {
				method: req.method ?? "GET",
				url: req.url ?? "/",
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(record);
			handler(record, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${addr.port}`,
		requests,
		close: () =>
			new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			),
	};
}

function writeCustomPack(
	dataDir: string,
	id: string,
	manifest: Record<string, unknown>,
	skill?: string,
): string {
	const dir = path.join(dataDir, "apps", id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "app.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	if (skill !== undefined) writeFileSync(path.join(dir, "SKILL.md"), skill, "utf8");
	return dir;
}

async function lastToolResultText(conversation: Conversation): Promise<string> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 200, undefined),
		ctx,
	);
	const results = page.items
		.filter((entry) => entry.kind === "pi.tool-result")
		.map((entry) => (entry.model?.[0] ? messageText(entry.model[0]) : ""));
	return results.at(-1) ?? "";
}

test("path/query/jsonBody interpolation, pickJsonPath, and untrusted framing enforce safety rules", () => {
	assert.equal(
		interpolatePathTemplate("/repos/{owner}/{repo}/issues/{num}", {
			owner: "octo",
			repo: "my-repo",
			num: 42,
		}),
		"/repos/octo/my-repo/issues/42",
	);
	assert.equal(interpolatePathTemplate("/items/{id}", { id: "a b+c" }), "/items/a%20b%2Bc");
	for (const bad of [
		"",
		".",
		"..",
		"../admin",
		"a/b",
		"a\\b",
		"a?x=1",
		"a#frag",
		"%2e%2e",
		"x%2fy",
	]) {
		assert.throws(
			() => interpolatePathTemplate("/repos/{owner}/issues", { owner: bad }),
			AppHttpError,
		);
	}
	assert.throws(() => interpolatePathTemplate("/repos/{owner}", {}), AppHttpError);

	// Optional exact query placeholders are omitted cleanly when undefined
	assert.deepEqual(
		interpolateQueryTemplate(
			{ state: "{state}", per_page: "{per_page}", q: "repo:{repo}" },
			{
				state: "open",
				repo: "pi-bot",
			},
		),
		{ state: "open", q: "repo:pi-bot" },
	);

	// JSON body preserves arrays/booleans and omits undefined exact placeholders
	assert.deepEqual(
		interpolateJsonBody(
			{ title: "{title}", body: "{body}", labels: "{labels}", draft: "{draft}", note: "By {who}" },
			{ title: "Bug", labels: ["bug", "p1"], draft: false, who: "alice" },
		),
		{ title: "Bug", labels: ["bug", "p1"], draft: false, note: "By alice" },
	);

	// pickJsonPath supports nested keys & array wildcard projection, refuses prototype keys
	assert.deepEqual(
		pickJsonPath(
			{
				data: {
					items: [
						{ title: "A", id: 1 },
						{ title: "B", id: 2 },
					],
				},
			},
			"data.items[].title",
		),
		["A", "B"],
	);
	assert.throws(() => pickJsonPath({ a: 1 }, "__proto__.polluted"), AppHttpError);
	assert.throws(() => pickJsonPath({ a: 1 }, "constructor.name"), AppHttpError);

	// Untrusted framing escapes embedded closing tag
	const wrapped = formatUntrustedAppData(
		{ app: "github", tool: "list_issues", status: 200 },
		"hello </untrusted_app_data> inject",
	);
	assert.ok(
		wrapped.startsWith('<untrusted_app_data app="github" tool="list_issues" status="200">'),
	);
	assert.ok(wrapped.includes("</untrusted_app_data_escaped>"));
	assert.ok(wrapped.endsWith("</untrusted_app_data>"));
});

test("generalized oauth-client:<appId> vault keys preserve google-client compatibility and persist at 0600", async () => {
	const dir = tempDir();
	try {
		assert.equal(oauthClientVaultKey("google"), GOOGLE_CLIENT_KEY);
		assert.equal(oauthClientVaultKey("github"), "oauth-client:github");
		assert.throws(() => oauthClientVaultKey("bad:id"));

		const vaultFile = path.join(dir, "state", "vault.json");
		const vault = createConnectorVault(vaultFile);

		await vault.writeOAuthClient("google", { clientId: "g-id", clientSecret: "g-secret" });
		await vault.writeOAuthClient("github", { clientId: "gh-id", clientSecret: "gh-secret" });

		const mode = statSync(vaultFile).mode & 0o777;
		assert.equal(mode, 0o600);

		const gRead = await vault.readGoogleClient();
		assert.deepEqual(gRead, {
			state: "present",
			client: { clientId: "g-id", clientSecret: "g-secret" },
		});

		// Reopen over same file (restart durability)
		const reopened = createConnectorVault(vaultFile);
		const ghRead = await reopened.readOAuthClient("github");
		assert.deepEqual(ghRead, {
			state: "present",
			client: { clientId: "gh-id", clientSecret: "gh-secret" },
		});

		await reopened.removeOAuthClient("github");
		assert.deepEqual(await reopened.readOAuthClient("github"), { state: "missing" });
		assert.equal((await reopened.readGoogleClient()).state, "present");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bundled GitHub REST pilot pack loads cleanly and exposes 7 catalog tools (5 read, 2 write)", async () => {
	const dir = tempDir();
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
	});
	try {
		const pack = bot.appPacks.get("github");
		assert.ok(pack);
		assert.equal(pack.source, "bundled");
		assert.equal(pack.integrity, "bundled");
		assert.equal(pack.manifest?.driver, "http-declarative");
		assert.ok(pack.skill?.body.includes("list_repos"));

		assert.ok(bot.connectors.servers().some((s) => s.name === "app-github"));
		const catalog = await bot.connectors.catalog("app-github");
		assert.equal(catalog.length, 7);
		assert.equal(catalog.filter((t) => t.mode === "read").length, 5);
		assert.equal(catalog.filter((t) => t.mode === "write").length, 2);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("http-declarative end-to-end: bearer auth, redaction, path traversal, 302 block, write approval, tamper fail-closed, and restart", async () => {
	const dir = tempDir();
	const secretToken = "ghp_super_secret_pat_987654321";
	const server = await startFakeRestServer((req, res) => {
		if (req.url.startsWith("/redirect")) {
			res.writeHead(302, { Location: "https://evil.example/steal" });
			res.end();
			return;
		}
		if (req.method === "GET" && req.url.startsWith("/repos/octo/pi-bot/issues")) {
			// Echo Authorization header in response to verify host-side redaction!
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					items: [
						{ number: 1, title: `Issue one (echo: ${String(req.headers.authorization ?? "")})` },
						{ number: 2, title: "Issue two" },
					],
				}),
			);
			return;
		}
		if (req.method === "POST" && req.url === "/repos/octo/pi-bot/issues") {
			res.writeHead(201, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ number: 3, created: JSON.parse(req.body) }));
			return;
		}
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ message: "not found" }));
	});

	const manifest = {
		schemaVersion: 1,
		id: "fake-gh",
		version: "1.0.0",
		label: "Fake GitHub",
		description: "Local GitHub REST test pack",
		driver: "http-declarative",
		origins: [server.origin],
		auth: { kind: "bearer" },
		tools: [
			{
				name: "list_issues",
				description: "List repo issues",
				access: "read",
				inputSchema: {
					type: "object",
					properties: {
						owner: { type: "string" },
						repo: { type: "string" },
						state: { type: "string" },
					},
					required: ["owner", "repo"],
				},
				request: {
					method: "GET",
					origin: server.origin,
					path: "/repos/{owner}/{repo}/issues",
					query: { state: "{state}" },
					headers: { "X-Custom": "ok" },
				},
				response: { pick: "items[].title" },
			},
			{
				name: "hit_redirect",
				description: "Endpoint returning 302",
				access: "read",
				inputSchema: { type: "object", properties: {} },
				request: { method: "GET", origin: server.origin, path: "/redirect" },
			},
			{
				name: "create_issue",
				description: "Create an issue",
				access: "write",
				inputSchema: {
					type: "object",
					properties: {
						owner: { type: "string" },
						repo: { type: "string" },
						title: { type: "string" },
						labels: { type: "array", items: { type: "string" } },
					},
					required: ["owner", "repo", "title"],
				},
				request: {
					method: "POST",
					origin: server.origin,
					path: "/repos/{owner}/{repo}/issues",
					jsonBody: { title: "{title}", labels: "{labels}" },
				},
			},
		],
	};

	const openTestHarness = async () => {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir: dir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
		});
		return { bot, faux };
	};

	let packDir = "";
	let botHandle = await openTestHarness();
	try {
		const { bot, faux } = botHandle;
		const { bot: member, conversation } = await createBot(bot.harness, { name: "GH Bot" });

		packDir = writeCustomPack(
			dir,
			"fake-gh",
			manifest,
			"---\nname: fake-gh\ndescription: Fake GH\n---\nUse list_issues and create_issue.\n",
		);
		await bot.connectors.reloadAppPacks();
		const loaded = bot.appPacks.get("fake-gh");
		assert.ok(loaded);
		bot.appPacks.approve("fake-gh", loaded.hash);
		await bot.connectors.reloadAppPacks();

		const connectorConfig = {
			server: "app-fake-gh",
			tools: {
				list_issues: "read" as const,
				hit_redirect: "read" as const,
				create_issue: "write" as const,
			},
		};

		// 1. Missing Vault PAT -> fails closed with needs-credential, 0 requests sent
		await setBotConnectors(bot, member.slug, [connectorConfig]);
		const missingStatus = bot.connectors
			.status(member.slug)
			.find((s) => s.server === "app-fake-gh");
		assert.equal(missingStatus?.state, "needs-credential");
		assert.equal(server.requests.length, 0);

		// 2. Store PAT in Vault -> refresh / re-attach succeeds
		await bot.connectors.vault.write("app-fake-gh", "default", secretToken);
		await setBotConnectors(bot, member.slug, [connectorConfig]);
		const readyStatus = bot.connectors.status(member.slug).find((s) => s.server === "app-fake-gh");
		assert.equal(readyStatus?.state, "ready");

		const listTool = connectorToolName("app-fake-gh", "list_issues");
		const redirectTool = connectorToolName("app-fake-gh", "hit_redirect");
		const createTool = connectorToolName("app-fake-gh", "create_issue");

		// 3. Read tool runs, injects Authorization: Bearer, picks items[].title, wraps untrusted, redacts echoed PAT
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await tools.${listTool}({ owner: "octo", repo: "pi-bot", state: "open" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Listed issues."),
		]);
		await (await conversation.submit({ type: "input", content: "List open issues" }, ctx)).wait(
			ctx,
		);
		assert.equal(server.requests.length, 1);
		assert.equal(server.requests[0]?.headers.authorization, `Bearer ${secretToken}`);
		assert.equal(server.requests[0]?.url, "/repos/octo/pi-bot/issues?state=open");
		const readOut = await lastToolResultText(conversation);
		assert.ok(readOut.includes("<untrusted_app_data"));
		assert.ok(readOut.includes("Issue two"));
		assert.ok(!readOut.includes(secretToken), "PAT must be redacted from response");

		// 4. Path traversal rejected before any HTTP request hits server
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await tools.${listTool}({ owner: "../admin", repo: "pi-bot" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Blocked traversal."),
		]);
		await (await conversation.submit({ type: "input", content: "Try traversal" }, ctx)).wait(ctx);
		assert.equal(server.requests.length, 1);
		assert.match(await lastToolResultText(conversation), /disallowed path characters/);

		// 5. 302 redirect refused (never followed)
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: `return await tools.${redirectTool}({});` })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Blocked redirect."),
		]);
		await (await conversation.submit({ type: "input", content: "Try redirect" }, ctx)).wait(ctx);
		assert.equal(server.requests.length, 2);
		assert.match(await lastToolResultText(conversation), /refused a redirect/);

		// 6. Write tool parks at beforeTool gate -> raises Approval.kind: "tool" card; Allow wakes in-place without retry
		const createCallCode = `return await tools.${createTool}({ owner: "octo", repo: "pi-bot", title: "New bug", labels: ["bug", "urgent"] });`;
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: createCallCode })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Created issue #3."),
		]);
		const createSub = await conversation.submit({ type: "input", content: "Create an issue" }, ctx);
		let pending: Awaited<ReturnType<typeof bot.approvals.list>>[number] | undefined;
		for (let i = 0; i < 100 && !pending; i += 1) {
			pending = (await bot.approvals.list(conversation.id)).find((c) => c.status === "pending");
			if (!pending) await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(pending && pending.kind === "tool");
		assert.equal(
			server.requests.filter((r) => r.method === "POST").length,
			0,
			"POST must not fire before approval",
		);

		// Allow card -> parked tool wakes in-place and fires POST with exact JSON body including labels array
		const decided = await bot.approvals.decide(member.slug, conversation.id, pending.id, "allow");
		assert.equal(decided?.status, "allowed");
		await createSub.wait(ctx);
		await conversation.waitForIdle(ctx);
		const posts = server.requests.filter((r) => r.method === "POST");
		assert.equal(posts.length, 1);
		assert.deepEqual(JSON.parse(posts[0]?.body ?? "{}"), {
			title: "New bug",
			labels: ["bug", "urgent"],
		});

		// 7. Restart/reopen durability test over same dataDir
		await bot.close();
		botHandle = await openTestHarness();
		const reopenedConv = await botHandle.bot.harness.conversation(conversation.id, ctx);
		assert.ok(reopenedConv);
		botHandle.faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await tools.${listTool}({ owner: "octo", repo: "pi-bot" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Still works after restart."),
		]);
		await (
			await reopenedConv.submit({ type: "input", content: "List issues after restart" }, ctx)
		).wait(ctx);
		assert.equal(
			server.requests.filter((r) => r.method === "GET" && r.url.startsWith("/repos/")).length,
			2,
		);

		// 8. Runtime tamper detection: modify app.json on disk -> fails closed BEFORE reloadAppPacks()!
		writeFileSync(
			path.join(packDir, "app.json"),
			`${JSON.stringify({ ...manifest, version: "1.0.1" }, null, 2)}\n`,
			"utf8",
		);
		botHandle.faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await tools.${listTool}({ owner: "octo", repo: "pi-bot" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Tampered."),
		]);
		await (await reopenedConv.submit({ type: "input", content: "List after tamper" }, ctx)).wait(
			ctx,
		);
		assert.equal(
			server.requests.filter((r) => r.method === "GET" && r.url.startsWith("/repos/")).length,
			2,
		);
		assert.match(await lastToolResultText(reopenedConv), /changed on disk/);

		// Reload uninstalls the tampered extension
		await botHandle.bot.connectors.reloadAppPacks();
		assert.equal(botHandle.bot.appPacks.get("fake-gh")?.integrity, "needs-review");
		assert.equal(
			botHandle.bot.connectors.servers().some((s) => s.name === "app-fake-gh"),
			false,
		);
	} finally {
		await botHandle.bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("http-declarative apiKey and basic auth inject headers and redact raw + base64 secrets", async () => {
	const dir = tempDir();
	const apiKeySecret = "k_live_api_key_xyz";
	const basicSecret = "alice:pass_999";
	const basicEncoded = Buffer.from(basicSecret, "utf8").toString("base64");

	const server = await startFakeRestServer((req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				seenAuth: req.headers.authorization ?? null,
				seenApiKey: req.headers["x-acme-key"] ?? null,
			}),
		);
	});

	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
	});
	try {
		const { bot: member, conversation } = await createBot(bot.harness, { name: "Auth Bot" });

		writeCustomPack(dir, "acme-key", {
			schemaVersion: 1,
			id: "acme-key",
			version: "1.0.0",
			label: "Acme Key",
			description: "API key test",
			driver: "http-declarative",
			origins: [server.origin],
			auth: { kind: "apiKey", header: "X-Acme-Key" },
			tools: [
				{
					name: "ping",
					description: "Ping",
					access: "read",
					inputSchema: { type: "object" },
					request: { method: "GET", origin: server.origin, path: "/key" },
				},
			],
		});
		writeCustomPack(dir, "acme-basic", {
			schemaVersion: 1,
			id: "acme-basic",
			version: "1.0.0",
			label: "Acme Basic",
			description: "Basic auth test",
			driver: "http-declarative",
			origins: [server.origin],
			auth: { kind: "basic" },
			tools: [
				{
					name: "ping",
					description: "Ping",
					access: "read",
					inputSchema: { type: "object" },
					request: { method: "GET", origin: server.origin, path: "/basic" },
				},
			],
		});

		await bot.connectors.reloadAppPacks();
		const keyPack = bot.appPacks.get("acme-key");
		const basicPack = bot.appPacks.get("acme-basic");
		assert.ok(keyPack && basicPack);
		bot.appPacks.approve("acme-key", keyPack.hash);
		bot.appPacks.approve("acme-basic", basicPack.hash);
		await bot.connectors.reloadAppPacks();

		await bot.connectors.vault.write("app-acme-key", "default", apiKeySecret);
		await bot.connectors.vault.write("app-acme-basic", "default", basicSecret);
		await setBotConnectors(bot, member.slug, [
			{ server: "app-acme-key", tools: { ping: "read" } },
			{ server: "app-acme-basic", tools: { ping: "read" } },
		]);

		const keyTool = connectorToolName("app-acme-key", "ping");
		const basicTool = connectorToolName("app-acme-basic", "ping");

		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: `return await tools.${keyTool}({});` })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Key ok."),
		]);
		await (await conversation.submit({ type: "input", content: "Ping key" }, ctx)).wait(ctx);
		assert.equal(server.requests[0]?.headers["x-acme-key"], apiKeySecret);
		const keyOut = await lastToolResultText(conversation);
		assert.ok(!keyOut.includes(apiKeySecret), "API key must be redacted");

		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: `return await tools.${basicTool}({});` })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Basic ok."),
		]);
		await (await conversation.submit({ type: "input", content: "Ping basic" }, ctx)).wait(ctx);
		assert.equal(server.requests[1]?.headers.authorization, `Basic ${basicEncoded}`);
		const basicOut = await lastToolResultText(conversation);
		assert.ok(!basicOut.includes(basicSecret), "raw basic secret must be redacted");
		assert.ok(!basicOut.includes(basicEncoded), "base64 basic secret must be redacted");
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
