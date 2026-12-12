// Custom AI providers (src/core/custom-providers.ts & src/web/custom-providers-api.ts): URL/IP SSRF guards,
// atomic 0600 storage, keyless auth + Subscriptions.list skip, DNS-pinned discovery, native-search guard,
// backup/restore inclusion, and busy-check + reference cleanup on delete/update.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { createBackup, restoreBackup } from "../src/core/backup.ts";
import { setBotModel } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import {
	CustomProviderError,
	CustomProviderStore,
	customProvidersPath,
	discoverCustomProviderModels,
	isBlockedCustomProviderIp,
	validateCustomProviderBaseUrl,
	validateCustomProviderId,
	validateCustomProviderInput,
} from "../src/core/custom-providers.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { createRooms } from "../src/core/rooms.ts";
import { getDefaultModel, saveDefaultModel } from "../src/core/routine-store.ts";
import { Subscriptions } from "../src/core/subscriptions.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { slugifyProviderName } from "../src/shared/custom-providers.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { signIn } from "./web/helpers.ts";

function tmpDataDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "pot-custom-prov-"));
}

test("slugifyProviderName and validateCustomProviderId enforce strict safe IDs without shadowing", () => {
	assert.equal(slugifyProviderName("Ollama Local"), "ollama-local");
	assert.equal(slugifyProviderName("123 Server!"), "p-123-server");
	assert.equal(slugifyProviderName("!!!"), "");

	assert.equal(validateCustomProviderId("my-ollama-1"), "my-ollama-1");
	for (const blocked of [
		"openai",
		"anthropic",
		"radius",
		"google-ai-ultra",
		"discover",
		"foo/bar",
		"1bad",
		"",
	]) {
		assert.throws(() => validateCustomProviderId(blocked), CustomProviderError);
	}
});

test("validateCustomProviderBaseUrl & isBlockedCustomProviderIp allow local/LAN/Tailscale while blocking metadata", () => {
	for (const allowed of [
		"http://127.0.0.1:11434/v1/",
		"http://[::1]:11434/v1",
		"http://localhost:1234/v1",
		"http://192.168.1.42:11434/v1",
		"http://10.0.0.8:8080/v1",
		"http://100.64.5.6:11434/v1",
		"https://llm.example.com/v1/",
	]) {
		const clean = validateCustomProviderBaseUrl(allowed);
		assert.equal(clean.endsWith("/"), false, `trailing slash stripped for ${allowed}`);
	}

	for (const bad of [
		"http://169.254.169.254/latest/meta-data",
		"http://[::ffff:169.254.169.254]/v1",
		"http://[::ffff:a9fe:a9fe]/v1",
		"http://[::169.254.169.254]/v1",
		"http://[2002:a9fe:a9fe::1]/v1",
		"http://[64:ff9b::a9fe:a9fe]/v1",
		"http://[fe80::1]:11434/v1",
		"http://[fd00:ec2::254]/v1",
		"http://0.0.0.0:11434/v1",
		"http://metadata.google.internal/computeMetadata/v1",
		"file:///etc/passwd",
		"http://user:pass@127.0.0.1:11434/v1",
		"http://127.0.0.1:11434/v1?foo=bar",
		"http://127.0.0.1:11434/v1#frag",
	]) {
		assert.throws(
			() => validateCustomProviderBaseUrl(bad),
			CustomProviderError,
			`should block ${bad}`,
		);
	}

	assert.equal(isBlockedCustomProviderIp("127.0.0.1"), false);
	assert.equal(isBlockedCustomProviderIp("::1"), false);
	assert.equal(isBlockedCustomProviderIp("192.168.1.1"), false);
	assert.equal(isBlockedCustomProviderIp("100.100.1.1"), false);
	assert.equal(isBlockedCustomProviderIp("169.254.169.254"), true);
	assert.equal(isBlockedCustomProviderIp("fe80::1%en0"), true);
	assert.equal(isBlockedCustomProviderIp("::ffff:169.254.169.254"), true);
});

test("validateCustomProviderInput rejects Claude OAuth tokens on custom anthropic-messages", () => {
	assert.throws(
		() =>
			validateCustomProviderInput({
				id: "local-claude",
				name: "Local Claude",
				api: "anthropic-messages",
				baseUrl: "http://127.0.0.1:11434",
				apiKey: "sk-ant-oat01-fake-token",
				models: [{ id: "qwen2.5" }],
			}),
		CustomProviderError,
	);
});

test("CustomProviderStore + buildCustomProvider persist 0600, keep keys separate, resolve no-key, and skip Subscriptions.list", async () => {
	const dataDir = tmpDataDir();
	try {
		const stateDir = path.join(dataDir, "state");
		const store = new CustomProviderStore(stateDir);
		const credentials = fileCredentialStore(path.join(stateDir, "model-auth.json"));

		await store.upsert({
			id: "ollama",
			name: "Ollama",
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:11434/v1",
			models: [{ id: "llama3.2", name: "Llama 3.2" }],
		});
		await store.upsert({
			id: "local-anthropic",
			name: "Local Anthropic",
			api: "anthropic-messages",
			baseUrl: "http://127.0.0.1:8080",
			models: [{ id: "claude-proxy" }],
		});
		await credentials.modify("local-anthropic", async () => ({
			type: "api_key",
			key: "secret-custom-key",
		}));

		const configPath = customProvidersPath(stateDir);
		assert.equal(existsSync(configPath), true);
		assert.equal(statSync(configPath).mode & 0o777, 0o600);
		assert.equal(readFileSync(configPath, "utf8").includes("secret-custom-key"), false);

		// Reopen fresh store + createBotModels to verify restart durability.
		const reopened = new CustomProviderStore(stateDir);
		const models = createBotModels(credentials, { customProviders: reopened.list() });

		const ollamaAuth = await models.getAuth("ollama");
		assert.equal(ollamaAuth?.auth.apiKey, "no-key");
		const proxyAuth = await models.getAuth("local-anthropic");
		assert.equal(proxyAuth?.auth.apiKey, "secret-custom-key");

		const available = await models.getAvailable();
		assert.equal(
			available.some((m) => m.provider === "ollama" && m.id === "llama3.2"),
			true,
		);
		assert.equal(
			available.some((m) => m.provider === "local-anthropic" && m.id === "claude-proxy"),
			true,
		);

		const subscriptions = new Subscriptions({ models, credentials });
		const rows = await subscriptions.list();
		assert.equal(
			rows.some((r) => r.id === "ollama"),
			false,
		);
		assert.equal(
			rows.some((r) => r.id === "local-anthropic"),
			false,
		);
		const groups = await subscriptions.availableModels();
		assert.equal(
			groups.some((g) => g.provider === "ollama"),
			true,
		);
		assert.equal(
			groups.some((g) => g.provider === "local-anthropic"),
			true,
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("createNativeSearch skips web_search_20250305 injection for custom anthropic-messages providers", async () => {
	const dataDir = tmpDataDir();
	try {
		const stateDir = path.join(dataDir, "state");
		const store = new CustomProviderStore(stateDir);
		await store.upsert({
			id: "local-anth",
			name: "Local Anth",
			api: "anthropic-messages",
			baseUrl: "http://127.0.0.1:9999",
			models: [{ id: "qwen-anth" }],
		});
		const credentials = fileCredentialStore(path.join(stateDir, "model-auth.json"));
		const faux = fauxProvider({
			provider: "local-anth",
			api: "anthropic-messages",
			models: [{ id: "qwen-anth" }],
		});
		let sentTools: unknown[] | undefined;
		faux.setResponses([
			async (_context, options) => {
				const customSearch = { type: "custom", name: "web_search" };
				const body = (await options?.onPayload?.(
					{ model: "qwen-anth", tools: [customSearch] },
					undefined as never,
				)) as { tools?: unknown[] } | undefined;
				sentTools = body?.tools ?? [customSearch];
				return fauxAssistantMessage("ok");
			},
		]);
		const models = createBotModels(credentials);
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "local-anth", modelId: "qwen-anth" },
			sandbox: false,
		});
		try {
			const conv = await bot.harness.conversation(
				bot.initialPrimary.conversation.id,
				BACKGROUND_CONTEXT,
			);
			assert.ok(conv);
			const sub = await bot.approvals.submitUserMessage(conv, {
				type: "input",
				content: "hi",
				entry: { kind: USER_ENTRY_KIND, data: { text: "hi", at: Date.now(), zone: "UTC" } },
			});
			await sub.wait(BACKGROUND_CONTEXT);
			await conv.waitForIdle(BACKGROUND_CONTEXT);
			assert.deepEqual(sentTools, [{ type: "custom", name: "web_search" }]);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("discoverCustomProviderModels probes OpenAI/Anthropic endpoints, enforces 302 block, size cap, and blocked DNS", async () => {
	const seenHeaders: Record<string, string | undefined>[] = [];
	const srv = createServer((req, res) => {
		seenHeaders.push({
			url: req.url,
			auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
			xApiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
		});
		if (req.url === "/v1/models" && req.headers.authorization === "Bearer openai-tok") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "qwen2.5" }, { id: "llama3.2" }] }));
			return;
		}
		if (req.url === "/anth/v1/models" && req.headers["x-api-key"] === "anth-tok") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "custom-sonnet", display_name: "Custom Sonnet" }] }));
			return;
		}
		if (req.url === "/redir/models") {
			res.writeHead(302, { Location: "http://169.254.169.254/latest" });
			res.end();
			return;
		}
		if (req.url === "/huge/models") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("x".repeat(300 * 1024));
			return;
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const port = (srv.address() as AddressInfo).port;
	try {
		const oai = await discoverCustomProviderModels({
			api: "openai-completions",
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: "openai-tok",
		});
		assert.deepEqual(
			oai.map((m) => m.id),
			["llama3.2", "qwen2.5"],
		);

		const anth = await discoverCustomProviderModels({
			api: "anthropic-messages",
			baseUrl: `http://127.0.0.1:${port}/anth`,
			apiKey: "anth-tok",
		});
		assert.deepEqual(anth, [{ id: "custom-sonnet", name: "Custom Sonnet" }]);

		await assert.rejects(
			() =>
				discoverCustomProviderModels({
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${port}/redir`,
				}),
			/redirect/,
		);
		await assert.rejects(
			() =>
				discoverCustomProviderModels({
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${port}/huge`,
				}),
			/size limit/,
		);
		await assert.rejects(
			() =>
				discoverCustomProviderModels(
					{
						api: "openai-completions",
						baseUrl: "http://rebind.example.com/v1",
					},
					{ resolveHost: (async () => [{ address: "169.254.169.254", family: 4 }]) as never },
				),
			/blocked network address/,
		);
	} finally {
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
});

test("backup and restore include custom-providers.json", async () => {
	const dataDir = tmpDataDir();
	const backupDir = tmpDataDir();
	const restoredDir = tmpDataDir();
	try {
		const bot = await openFauxBot(dataDir);
		const store = new CustomProviderStore(bot.stateDir);
		await store.upsert({
			id: "ollama",
			name: "Ollama",
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:11434/v1",
			models: [{ id: "llama3.2" }],
		});
		await bot.close();

		const exported = await createBackup({ dataDir, destDir: path.join(backupDir, "snap") });
		assert.equal(exported.manifest.files.includes("state/custom-providers.json"), true);

		await restoreBackup({ backupDir: exported.destDir, targetDir: restoredDir });
		const restoredStore = new CustomProviderStore(path.join(restoredDir, "state"));
		assert.deepEqual(restoredStore.list(), [
			{
				id: "ollama",
				name: "Ollama",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:11434/v1",
				models: [{ id: "llama3.2" }],
			},
		]);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(backupDir, { recursive: true, force: true });
		rmSync(restoredDir, { recursive: true, force: true });
	}
});

test("HTTP custom providers API: CRUD, origin-scoped discover key reuse, busy 409, and reference cleanup", async () => {
	const dataDir = tmpDataDir();
	const seenAuth: (string | undefined)[] = [];
	let onChatRequest: (() => void) | undefined;
	const chatStarted = new Promise<void>((resolve) => {
		onChatRequest = resolve;
	});
	const pendingChatResponses: import("node:http").ServerResponse[] = [];
	const mockApi = createServer((req, res) => {
		if (req.url?.includes("/chat/completions")) {
			seenAuth.push(req.headers.authorization);
			pendingChatResponses.push(res);
			onChatRequest?.();
			return;
		}
		seenAuth.push(req.headers.authorization);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "m1" }] }));
	});
	await new Promise<void>((resolve) => mockApi.listen(0, resolve));
	const mockPort = (mockApi.address() as AddressInfo).port;

	const stateDir = path.join(dataDir, "state");
	const credentials = fileCredentialStore(path.join(stateDir, "model-auth.json"));
	const store = new CustomProviderStore(stateDir);
	const models = createBotModels(credentials);
	const rooms = createRooms();
	const bot = await openBotHarness({
		models,
		dataDir,
		sandbox: false,
		extraExtensions: [rooms.extension],
		beforeResume: (opened) =>
			rooms.attach(opened.harness, () => {}, opened.connectors, opened.approvals),
	});
	const subscriptions = new Subscriptions({ models, credentials });
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		rooms,
		subscriptions,
		customProviders: { store, models, credentials },
		host: "127.0.0.1",
		port: 0,
		log: () => {},
	});
	const cookie = await signIn(web);
	const callApi = async (method: string, reqPath: string, body?: unknown) => {
		const res = await fetch(`${web.url}${reqPath}`, {
			method,
			headers: {
				Cookie: cookie,
				...(method !== "GET" ? { Origin: web.url, "Content-Type": "application/json" } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: res.status, json: (await res.json()) as Record<string, unknown> };
	};

	try {
		const createRes = await callApi("POST", "/api/settings/models/custom", {
			id: "my-local",
			name: "My Local",
			api: "openai-completions",
			baseUrl: `http://127.0.0.1:${mockPort}/v1`,
			apiKey: "secret-123",
			models: [{ id: "m1" }, { id: "m2" }],
		});
		assert.equal(createRes.status, 201);
		assert.equal((createRes.json.provider as { hasKey: boolean }).hasKey, true);
		assert.equal(JSON.stringify(createRes.json).includes("secret-123"), false);
		assert.ok(models.getProvider("my-local"));

		// First connected provider fills OwnerDoc.defaultModel when unset.
		assert.deepEqual(await getDefaultModel(bot.harness), { provider: "my-local", modelId: "m1" });

		// Same origin reuses stored key on discover; changed origin never receives stored key.
		seenAuth.length = 0;
		const sameOrigin = await callApi("POST", "/api/settings/models/custom/discover", {
			api: "openai-completions",
			baseUrl: `http://127.0.0.1:${mockPort}/v1`,
			providerId: "my-local",
		});
		assert.equal(sameOrigin.status, 200);
		assert.equal(seenAuth[0], "Bearer secret-123");

		seenAuth.length = 0;
		const otherOrigin = await callApi("POST", "/api/settings/models/custom/discover", {
			api: "openai-completions",
			baseUrl: `http://localhost:${mockPort}/v1`,
			providerId: "my-local",
		});
		assert.equal(otherOrigin.status, 200);
		assert.equal(seenAuth[0], undefined);

		// Assign bot model to my-local/m2, start busy run -> DELETE must refuse 409.
		await setBotModel(bot.harness, bot.initialPrimary.slug, {
			provider: "my-local",
			modelId: "m2",
		});
		await saveDefaultModel(bot.harness, { provider: "my-local", modelId: "m1" });
		const submitted = await callApi("POST", `/api/bots/${bot.initialPrimary.slug}/messages`, {
			text: "hi",
			requestId: "busy-del-1",
		});
		assert.equal(submitted.status, 202);
		await Promise.race([
			chatStarted,
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("timed out waiting for chat request")), 5000),
			),
		]);

		const busyDel = await callApi("DELETE", "/api/settings/models/custom/my-local");
		assert.equal(busyDel.status, 409);

		// End mocked chat stream and abort run, then verify delete clears defaultModel + bot model + provider + key.
		await callApi("POST", `/api/bots/${bot.initialPrimary.slug}/abort`, {});
		for (const res of pendingChatResponses) {
			if (!res.writableEnded) res.writeHead(200).end();
		}
		let deleted = false;
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			const res = await callApi("DELETE", "/api/settings/models/custom/my-local");
			if (res.status === 200) {
				deleted = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 30));
		}
		assert.equal(deleted, true);

		assert.equal(models.getProvider("my-local"), undefined);
		assert.equal(await getDefaultModel(bot.harness), undefined);
		assert.equal(await credentials.read("my-local"), undefined);

		const remainingModel = await bot.harness.commit(
			async (tx) => (await tx.doc(AgentDoc, bot.initialPrimary.conversation.id)).model,
			BACKGROUND_CONTEXT,
		);
		assert.equal(remainingModel, undefined);
	} finally {
		subscriptions.close();
		await web.close();
		await bot.close();
		for (const res of pendingChatResponses) res.destroy();
		await new Promise<void>((resolve) => mockApi.close(() => resolve()));
		rmSync(dataDir, { recursive: true, force: true });
	}
});
