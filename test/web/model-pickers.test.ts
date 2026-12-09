// M2/M3 model pickers: available models grouped by provider (no secrets), the saved default model (validated, kept across
// a restart, given to new bots), a bot's own model (validated, 409 while busy), and the selects server-rendered.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { type SubscriptionModels, Subscriptions } from "../../src/core/subscriptions.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, signIn, tempDir, until } from "./helpers.ts";

const OTHER = "test-faux-2";

function fakeSubs(): Subscriptions {
	const models = {
		getProviders: () => [],
		getProvider: (id: string) => ({ id, name: "Faux Provider" }),
		checkAuth: async () => undefined,
		getAvailable: async () => [
			{
				provider: FAUX_PROVIDER,
				id: FAUX_MODEL_ID,
				name: "Faux One",
				reasoning: true,
				contextWindow: 1000,
			},
			{
				provider: FAUX_PROVIDER,
				id: OTHER,
				name: "Faux Two",
				reasoning: false,
				contextWindow: 2000,
			},
			{ provider: FAUX_PROVIDER, id: "img", name: "Pic", type: "image" },
		],
		login: async () => undefined,
		logout: async () => undefined,
	};
	return new Subscriptions({
		models: models as unknown as SubscriptionModels,
		credentials: {} as never,
	});
}

async function withApp(
	run: (h: {
		req: (method: string, path: string, body?: unknown) => ReturnType<typeof httpRequest>;
		restart: () => Promise<void>;
	}) => Promise<void>,
) {
	const dataDir = tempDir();
	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	let cookie = "";
	const open = async () => {
		bot = await openFauxBot(dataDir, { slowToolMs: 800 });
		web = await startWebServer({
			bot,
			auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
			host: "127.0.0.1",
			port: 0,
			subscriptions: fakeSubs(),
			log: () => {},
		});
		cookie = await signIn(web);
	};
	const close = async () => {
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
	};
	await open();
	const req = (method: string, p: string, body?: unknown) => {
		const headers: Record<string, string> = { Cookie: cookie };
		let text: string | undefined;
		if (method !== "GET") {
			headers.Origin = (web as { url: string }).url;
			headers["Content-Type"] = "application/json";
			text = body === undefined ? undefined : JSON.stringify(body);
			if (text !== undefined) headers["Content-Length"] = String(Buffer.byteLength(text));
		}
		return httpRequest(`${(web as { url: string }).url}${p}`, method, headers, text);
	};
	try {
		await run({
			req,
			restart: async () => {
				await close();
				await open();
			},
		});
	} finally {
		await close();
	}
}

test("available: chat models grouped by provider with label, reasoning and context window", async () => {
	await withApp(async ({ req }) => {
		const r = await req("GET", "/api/settings/models/available");
		assert.equal(r.status, 200);
		assert.deepEqual(r.json.groups, [
			{
				provider: FAUX_PROVIDER,
				providerLabel: "Faux Provider",
				models: [
					{ id: FAUX_MODEL_ID, name: "Faux One", reasoning: true, contextWindow: 1000 },
					{ id: OTHER, name: "Faux Two", reasoning: false, contextWindow: 2000 },
				],
			},
		]);
	});
});

test("default model: none at first, validated (400), saved, kept across a restart, given to new bots", async () => {
	await withApp(async ({ req, restart }) => {
		assert.deepEqual((await req("GET", "/api/settings/default-model")).json, { model: null });
		for (const body of [
			{},
			{ provider: FAUX_PROVIDER },
			{ provider: FAUX_PROVIDER, modelId: "nope" },
		])
			assert.equal((await req("PUT", "/api/settings/default-model", body)).status, 400);
		assert.equal(
			(await req("PUT", "/api/settings/default-model", { provider: FAUX_PROVIDER, modelId: "img" }))
				.status,
			400,
		);
		const ok = await req("PUT", "/api/settings/default-model", {
			provider: FAUX_PROVIDER,
			modelId: OTHER,
		});
		assert.equal(ok.status, 200);
		await restart();
		assert.deepEqual((await req("GET", "/api/settings/default-model")).json, {
			model: { provider: FAUX_PROVIDER, modelId: OTHER },
		});
		const created = await req("POST", "/api/bots", { name: "Scout" });
		assert.equal(created.status, 201);
		assert.deepEqual(created.json.bot.model, { provider: FAUX_PROVIDER, modelId: OTHER });
		assert.equal(
			(await req("GET", "/api/bots")).json.bots[0].model.modelId,
			FAUX_MODEL_ID,
			"existing bot keeps its model",
		);
	});
});

test("bot model: set (DTO shows it), 400 for an unavailable one, 404 unknown bot, 409 while busy", async () => {
	await withApp(async ({ req }) => {
		const set = await req("PUT", "/api/bots/pi/model", { provider: FAUX_PROVIDER, modelId: OTHER });
		assert.equal(set.status, 200);
		assert.deepEqual(set.json.bot.model, { provider: FAUX_PROVIDER, modelId: OTHER });
		assert.deepEqual((await req("GET", "/api/bots")).json.bots[0].model, {
			provider: FAUX_PROVIDER,
			modelId: OTHER,
		});
		assert.equal(
			(await req("PUT", "/api/bots/pi/model", { provider: "x", modelId: "y" })).status,
			400,
		);
		assert.equal(
			(await req("PUT", "/api/bots/ghost/model", { provider: FAUX_PROVIDER, modelId: OTHER }))
				.status,
			404,
		);
		// The faux provider only knows its own model: go back to it so the run actually starts.
		assert.equal(
			(await req("PUT", "/api/bots/pi/model", { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID }))
				.status,
			200,
		);
		await req("POST", "/api/bots/pi/messages", { text: "work", requestId: "model-busy" });
		await until(async () => (await req("GET", "/api/bots/pi/messages")).json.busy, 5000, "pi busy");
		const busy = await req("PUT", "/api/bots/pi/model", {
			provider: FAUX_PROVIDER,
			modelId: FAUX_MODEL_ID,
		});
		assert.equal(busy.status, 409);
		assert.match(busy.json.error, /busy; change its model when it is idle/);
	});
});

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { BotModelSection, ModelSelect } from "./web/src/ModelSelect.tsx";
const groups = [{ provider: "p", providerLabel: "Prov <b>", models: [{ id: "a/b", name: "Alpha" }, { id: "c", name: "Charlie" }] }];
const noop = () => {};
export const render = (props) => renderToString(createElement(ModelSelect, { id: "m", label: "Default model", groups, empty: "Connect a subscription below", onPick: noop, ...props }));
export const renderBotModel = (props) => renderToString(createElement(BotModelSection, { bot: { slug: "pi", name: "Pi", role: "", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "global", sandboxed: false, primary: true, pinned: false, pinnedAt: null, hidden: false, nextRun: null, model: null }, botName: "Pi", busy: false, groups: [], onChanged: noop, onUnauthorized: noop, ...props }));
export { groups };
`;

test("selects: grouped by provider with the current model chosen, empty state, a lost model still shown", async () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-model-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "model-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const ssr = createRequire(import.meta.url)(outfile) as {
			render(props: Record<string, unknown>): string;
			renderBotModel(props?: Record<string, unknown>): string;
		};
		const clean = (s: string) => s.replaceAll("<!-- -->", "");
		const html = clean(ssr.render({ value: { provider: "p", modelId: "a/b" } }));
		assert.match(html, /<optgroup label="Prov &lt;b&gt;">/);
		assert.match(html, /<option value="p\/a\/b" selected="">Alpha<\/option>/);
		assert.match(html, /Charlie/);
		assert.match(html, /Default model/);
		assert.match(
			clean(ssr.render({ value: null, unset: "Choose a model" })),
			/<option value="" selected="">Choose a model/,
		);
		assert.match(clean(ssr.render({ groups: [], value: null })), /Connect a subscription below/);
		assert.doesNotMatch(clean(ssr.render({ groups: [], value: null })), /<select/);
		assert.match(
			clean(ssr.render({ value: { provider: "gone", modelId: "x" } })),
			/gone\/x \(not connected\)/,
		);
		const emptyBotModel = clean(ssr.renderBotModel());
		assert.match(emptyBotModel, /<a href="#\/settings\/models">Connect an AI account<\/a>/);
		assert.doesNotMatch(emptyBotModel, /Settings › Models/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
