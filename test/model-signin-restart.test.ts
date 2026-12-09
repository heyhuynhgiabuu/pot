// Zero-setup first-run OAuth sign-in and restart persistence: starts without credentials (409 on message),
// signs in over HTTP via Subscriptions (persisting 0600 model-auth.json and device.id), auto-assigns default + Pi Bot
// model without restarting, chats immediately, then restarts over the same dataDir and chats again.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
	fileCredentialStore,
	loadOrCreateDeviceId,
	modelAuthPath,
} from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { Subscriptions } from "../src/core/subscriptions.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { assignDefaultModelOnConnect } from "../src/web/models-api.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { httpRequest, signIn, tempDir, until } from "./web/helpers.ts";

const PROVIDER_ID = "faux-oauth";
const CHAT_MODEL_ID = "faux-oauth-chat-1";

function clearEnv(names: readonly string[]): () => void {
	const saved = new Map<string, string | undefined>();
	for (const name of names) {
		saved.set(name, process.env[name]);
		delete process.env[name];
	}
	return () => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
}

function createOAuthFauxApp(dataDir: string) {
	const stateDir = path.join(dataDir, "state");
	const credentials = fileCredentialStore(modelAuthPath(stateDir));
	const core = createFauxCore({
		provider: PROVIDER_ID,
		models: [{ id: CHAT_MODEL_ID, name: "Faux OAuth Chat" }],
	});
	let seenDeviceId: string | undefined;
	const provider = createProvider({
		id: core.provider,
		name: "Faux OAuth",
		auth: {
			oauth: {
				name: "Faux OAuth Subscription",
				isSubscription: true,
				async login(interaction, loginOptions) {
					seenDeviceId = loginOptions?.getDeviceId?.();
					interaction.notify({
						type: "auth_url",
						url: "https://auth.example.test/authorize",
						instructions: "Complete sign-in and paste the code.",
					});
					const code = await interaction.prompt({
						type: "manual_code",
						message: "Paste the authorization code",
					});
					return {
						type: "oauth",
						access: `access-${code}`,
						refresh: `refresh-${code}`,
						expires: Date.now() + 3600_000,
					};
				},
				async refresh(credential) {
					return {
						...credential,
						access: "refreshed-access",
						refresh: "refreshed-token",
						expires: Date.now() + 3600_000,
					};
				},
				async toAuth(credential) {
					return { apiKey: credential.access };
				},
			},
		},
		models: core.models,
		api: {
			stream: core.stream,
			streamSimple: core.streamSimple,
			fetchDeferred: core.fetchDeferred,
			cancelDeferred: core.cancelDeferred,
		},
	});
	const models = createModels({ credentials });
	models.setProvider(provider);
	return {
		stateDir,
		core,
		models,
		credentials,
		seenDeviceId: () => seenDeviceId,
	};
}

test("zero-setup OAuth sign-in auto-assigns model, persists 0600 auth + device.id, chats immediately, and survives restart", async () => {
	const dataDir = tempDir();
	const restoreEnv = clearEnv(["PI_BOT_AUTH", "PI_PROVIDER", "PI_MODEL"]);

	const openInstance = async () => {
		const app = createOAuthFauxApp(dataDir);
		const bot = await openBotHarness({
			models: app.models,
			dataDir,
			sandbox: false,
		});
		const subscriptions = new Subscriptions({
			models: app.models,
			credentials: app.credentials,
			getDeviceId: () => loadOrCreateDeviceId(bot.stateDir),
			onConnected: (providerId) => assignDefaultModelOnConnect(bot, app.models, providerId),
		});
		const web = await startWebServer({
			bot,
			auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
			host: "127.0.0.1",
			port: 0,
			subscriptions,
			log: () => {},
		});
		const cookie = await signIn(web);
		const req = (method: string, route: string, body?: unknown) => {
			const headers: Record<string, string> = { Cookie: cookie };
			let text: string | undefined;
			if (method !== "GET") {
				headers.Origin = web.url;
				headers["Content-Type"] = "application/json";
				text = body === undefined ? undefined : JSON.stringify(body);
				if (text !== undefined) headers["Content-Length"] = String(Buffer.byteLength(text));
			}
			return httpRequest(`${web.url}${route}`, method, headers, text);
		};
		return {
			...app,
			bot,
			subscriptions,
			web,
			req,
			close: async () => {
				subscriptions.close();
				await web.close().catch(() => {});
				await bot.close().catch(() => {});
			},
		};
	};

	let first = await openInstance();
	try {
		// Before sign-in: Pi Bot has model: null and message submission returns 409.
		const initialBots = await first.req("GET", "/api/bots");
		assert.equal(initialBots.status, 200);
		assert.equal(initialBots.json.bots[0].slug, "pi");
		assert.equal(initialBots.json.bots[0].model, null);

		const refused = await first.req("POST", "/api/bots/pi/messages", {
			text: "hello before signin",
			requestId: "before-1",
		});
		assert.equal(refused.status, 409);
		assert.equal(refused.json.error, "Connect an AI account in Settings › AI accounts first.");

		// Sign in over HTTP.
		const started = await first.req("POST", `/api/settings/subscriptions/${PROVIDER_ID}/login`, {});
		assert.equal(started.status, 202);
		const loginPath = `/api/settings/subscriptions/${PROVIDER_ID}/login/${started.json.id}`;
		await until(
			async () => (await first.req("GET", loginPath)).json.status === "needs_input",
			5000,
		);
		const answered = await first.req("POST", `${loginPath}/input`, { value: "CODE-FIRST" });
		assert.equal(answered.status, 200);
		await until(async () => (await first.req("GET", loginPath)).json.status === "done", 5000);

		// Device ID & model-auth.json exist at 0600; getDeviceId() returned the persisted UUID.
		const deviceFile = path.join(first.stateDir, "device.id");
		const authFile = path.join(first.stateDir, "model-auth.json");
		assert.equal(existsSync(deviceFile), true);
		assert.equal(existsSync(authFile), true);
		assert.equal(statSync(deviceFile).mode & 0o777, 0o600);
		assert.equal(statSync(authFile).mode & 0o777, 0o600);
		const deviceId = readFileSync(deviceFile, "utf8").trim();
		assert.match(deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
		assert.equal(first.seenDeviceId(), deviceId);

		// Default model and Pi Bot's model are auto-assigned immediately without restarting.
		const defModel = await first.req("GET", "/api/settings/default-model");
		assert.deepEqual(defModel.json, {
			model: { provider: PROVIDER_ID, modelId: CHAT_MODEL_ID },
		});
		const afterBots = await first.req("GET", "/api/bots");
		assert.deepEqual(afterBots.json.bots[0].model, {
			provider: PROVIDER_ID,
			modelId: CHAT_MODEL_ID,
		});

		// Chat immediately without restarting.
		first.core.setResponses([fauxAssistantMessage("FIRST_RUN_REPLY")]);
		const send1 = await first.req("POST", "/api/bots/pi/messages", {
			text: "hello after signin",
			requestId: "after-1",
		});
		assert.equal(send1.status, 202);
		await until(async () => {
			const page = await first.req("GET", "/api/bots/pi/messages");
			return (
				page.json.busy === false &&
				page.json.entries.some(
					(entry: { kind: string; text?: string }) =>
						entry.kind === "assistant" && entry.text === "FIRST_RUN_REPLY",
				)
			);
		}, 5000);

		// Restart over the same dataDir.
		await first.close();
		const second = await openInstance();
		first = second;

		const subs = await second.req("GET", "/api/settings/subscriptions");
		assert.equal(subs.status, 200);
		assert.equal(
			subs.json.providers.find((p: { id: string }) => p.id === PROVIDER_ID)?.connected,
			true,
		);
		assert.equal(readFileSync(deviceFile, "utf8").trim(), deviceId);

		const restartedBots = await second.req("GET", "/api/bots");
		assert.deepEqual(restartedBots.json.bots[0].model, {
			provider: PROVIDER_ID,
			modelId: CHAT_MODEL_ID,
		});

		second.core.setResponses([fauxAssistantMessage("AFTER_RESTART_REPLY")]);
		const send2 = await second.req("POST", "/api/bots/pi/messages", {
			text: "hello after restart",
			requestId: "after-2",
		});
		assert.equal(send2.status, 202);
		await until(async () => {
			const page = await second.req("GET", "/api/bots/pi/messages");
			return (
				page.json.busy === false &&
				page.json.entries.some(
					(entry: { kind: string; text?: string }) =>
						entry.kind === "assistant" && entry.text === "AFTER_RESTART_REPLY",
				)
			);
		}, 5000);
	} finally {
		await first.close();
		restoreEnv();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
