// M1 subscriptions API over a fake Models + credential store (no network): list, login (auth_url → manual_code →
// done), headless auto-select, abort, timeout, key save, sign out, no secret in any response, session/Origin rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthInteraction, Credential, CredentialStore } from "@earendil-works/pi-ai";
import { type SubscriptionModels, Subscriptions } from "../../src/core/subscriptions.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, signIn, tempDir } from "./helpers.ts";

const SECRET = "sk-SECRET-VALUE-123";
const TOKEN = "oauth-ACCESS-TOKEN-xyz";

function fakeStore() {
	const data = new Map<string, Credential>();
	const store: CredentialStore = {
		read: async (id) => data.get(id),
		list: async () => [...data].map(([providerId, c]) => ({ providerId, type: c.type })),
		modify: async (id, fn) => {
			const next = await fn(data.get(id));
			if (next) data.set(id, next);
			return next;
		},
		delete: async (id) => {
			data.delete(id);
		},
	};
	return { data, store };
}

function fakeModels(store: CredentialStore, loginImpl?: SubscriptionModels["login"]) {
	const providers = [
		{
			id: "anthropic",
			name: "Anthropic",
			auth: {
				oauth: { name: "Anthropic (Claude Pro/Max)", isSubscription: true },
				apiKey: { name: "Anthropic API key", login: () => {} },
			},
		},
		{
			id: "github-copilot",
			name: "GitHub Copilot",
			auth: { oauth: { name: "GitHub Copilot", isSubscription: true } },
		},
		{ id: "openai", name: "OpenAI", auth: { apiKey: { name: "OpenAI API key", login: () => {} } } },
		{ id: "ambient", name: "Ambient", auth: { apiKey: { name: "Ambient" } } },
	];
	const models = {
		getProviders: () => providers,
		getProvider: (id: string) => providers.find((p) => p.id === id),
		checkAuth: async (id: string) => {
			const c = await store.read(id);
			return c ? { type: c.type } : undefined;
		},
		getAvailable: async (id?: string) =>
			(await store.read(id ?? "")) ? [{ id: "m1" }, { id: "m2" }] : [],
		login:
			loginImpl ??
			(async (id: string, _type: string, interaction: AuthInteraction) => {
				interaction.notify({
					type: "auth_url",
					url: "https://example.test/auth?x=1",
					instructions: "Open it",
				});
				const code = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
				const credential: Credential = {
					type: "oauth",
					access: TOKEN,
					refresh: `r-${code}`,
					expires: 1,
				};
				await store.modify(id, async () => credential);
				return credential;
			}),
		logout: async (id: string) => store.delete(id),
	};
	return models as unknown as SubscriptionModels;
}

async function withSubs(
	run: (h: {
		req: (
			method: string,
			path: string,
			body?: unknown,
			opts?: { cookie?: boolean; origin?: boolean },
		) => ReturnType<typeof httpRequest>;
		data: Map<string, Credential>;
		subs: Subscriptions;
	}) => Promise<void>,
	options: { login?: SubscriptionModels["login"]; timeoutMs?: number } = {},
) {
	const bot = await openFauxBot(tempDir());
	const { data, store } = fakeStore();
	const subs = new Subscriptions({
		models: fakeModels(store, options.login),
		credentials: store,
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
	});
	const web = await startWebServer({
		bot,
		auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
		host: "127.0.0.1",
		port: 0,
		subscriptions: subs,
		log: () => {},
	});
	const cookie = await signIn(web);
	const req = (
		method: string,
		path: string,
		body?: unknown,
		opts: { cookie?: boolean; origin?: boolean } = {},
	) => {
		const headers: Record<string, string> = {};
		if (opts.cookie !== false) headers.Cookie = cookie;
		let text: string | undefined;
		if (method !== "GET") {
			if (opts.origin !== false) headers.Origin = web.url;
			headers["Content-Type"] = "application/json";
			text = body === undefined ? undefined : JSON.stringify(body);
			if (text !== undefined) headers["Content-Length"] = String(Buffer.byteLength(text));
		}
		return httpRequest(`${web.url}${path}`, method, headers, text);
	};
	try {
		await run({ req, data, subs });
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
	}
}

async function pollUntil(get: () => ReturnType<typeof httpRequest>, status: string) {
	for (let i = 0; i < 100; i++) {
		const r = await get();
		if (r.json.status === status) return r;
		await new Promise((r2) => setTimeout(r2, 10));
	}
	throw new Error(`never reached ${status}`);
}

const BASE = "/api/settings/subscriptions";

test("list: discovered providers with kind, connected and model count; no credential values", async () => {
	await withSubs(async ({ req, data }) => {
		data.set("openai", { type: "api_key", key: SECRET });
		const reply = await req("GET", BASE);
		assert.equal(reply.status, 200);
		const rows = reply.json.providers;
		assert.deepEqual(
			rows.map((r: { id: string; kind: string; connected: boolean; models: number }) => [
				r.id,
				r.kind,
				r.connected,
				r.models,
			]),
			[
				["anthropic", "subscription", false, 0],
				["anthropic", "api_key", false, 0],
				["github-copilot", "subscription", false, 0],
				["openai", "api_key", true, 2],
			],
		);
		assert.equal(rows[0].label, "Anthropic (Claude Pro/Max)");
		assert.ok(!reply.text.includes(SECRET));
	});
});

test("login happy path: auth_url → needs_input (manual_code) → input → done; connected afterwards; no secret leaks", async () => {
	await withSubs(async ({ req, data }) => {
		const start = await req("POST", `${BASE}/anthropic/login`, {});
		assert.equal(start.status, 202);
		const { id } = start.json;
		const path = `${BASE}/anthropic/login/${id}`;
		const waiting = await pollUntil(() => req("GET", path), "needs_input");
		assert.equal(waiting.json.url, "https://example.test/auth?x=1");
		assert.equal(waiting.json.instructions, "Open it");
		assert.deepEqual(waiting.json.prompt, { type: "manual_code", message: "Paste the code" });
		const sent = await req("POST", `${path}/input`, { value: "CODE42" });
		assert.equal(sent.status, 200);
		const done = await pollUntil(() => req("GET", path), "done");
		assert.equal(done.json.prompt, undefined);
		assert.equal(data.get("anthropic")?.type, "oauth");
		const list = await req("GET", BASE);
		assert.equal(list.json.providers[0].connected, true);
		for (const text of [start.text, waiting.text, sent.text, done.text, list.text]) {
			assert.ok(!text.includes(TOKEN) && !text.includes("r-CODE42"));
		}
		assert.equal((await req("POST", `${path}/input`, { value: "x" })).status, 409);
	});
});

test("a select between browser and copy_code is answered with copy_code (browser may be remote)", async () => {
	let chosen: string | undefined;
	await withSubs(
		async ({ req }) => {
			const { json } = await req("POST", `${BASE}/anthropic/login`, {});
			const done = await pollUntil(() => req("GET", `${BASE}/anthropic/login/${json.id}`), "done");
			assert.equal(chosen, "copy_code");
			assert.match(done.json.message, /another machine/);
		},
		{
			login: (async (_id: string, _t: string, i: AuthInteraction) => {
				chosen = await i.prompt({
					type: "select",
					message: "method",
					options: [
						{ id: "browser", label: "Browser login (default)" },
						{ id: "copy_code", label: "Copy code login (headless)" },
					],
				});
				return { type: "oauth", access: "a", refresh: "r", expires: 1 };
			}) as SubscriptionModels["login"],
		},
	);
});

test("device_code and progress notifications become state; an unknown select is shown to the client", async () => {
	await withSubs(
		async ({ req }) => {
			const { json } = await req("POST", `${BASE}/github-copilot/login`, {});
			const path = `${BASE}/github-copilot/login/${json.id}`;
			const s = await pollUntil(() => req("GET", path), "needs_input");
			assert.equal(s.json.userCode, "ABCD-1234");
			assert.equal(s.json.verificationUri, "https://example.test/device");
			assert.equal(s.json.message, "waiting");
			assert.equal(s.json.prompt.options.length, 2);
			assert.equal((await req("POST", `${path}/input`, { value: "nope" })).status, 400);
			assert.equal((await req("POST", `${path}/input`, { value: "b" })).status, 200);
			await pollUntil(() => req("GET", path), "done");
		},
		{
			login: (async (_id: string, _t: string, i: AuthInteraction) => {
				i.notify({
					type: "device_code",
					userCode: "ABCD-1234",
					verificationUri: "https://example.test/device",
				});
				i.notify({ type: "progress", message: "waiting" });
				await i.prompt({
					type: "select",
					message: "which",
					options: [
						{ id: "a", label: "A" },
						{ id: "b", label: "B" },
					],
				});
				return { type: "oauth", access: "a", refresh: "r", expires: 1 };
			}) as SubscriptionModels["login"],
		},
	);
});

test("DELETE aborts the in-flight login; a new login replaces; unknown ids are 404", async () => {
	await withSubs(async ({ req, data }) => {
		const { json } = await req("POST", `${BASE}/anthropic/login`, {});
		const path = `${BASE}/anthropic/login/${json.id}`;
		await pollUntil(() => req("GET", path), "needs_input");
		const aborted = await req("DELETE", path);
		assert.equal(aborted.status, 200);
		assert.equal(aborted.json.status, "failed");
		assert.equal(aborted.json.error, "login cancelled");
		assert.equal(data.size, 0);
		assert.equal((await req("GET", `${BASE}/anthropic/login/nope`)).status, 404);
		assert.equal((await req("POST", `${BASE}/nope/login`, {})).status, 404);
		assert.equal(
			(await req("POST", `${BASE}/github-copilot/login`, { kind: "api_key" })).status,
			400,
		);
		const again = await req("POST", `${BASE}/anthropic/login`, {});
		assert.notEqual(again.json.id, json.id);
		assert.equal((await req("GET", path)).status, 404);
		await req("DELETE", `${BASE}/anthropic/login/${again.json.id}`);
	});
});

test("a login that outlives the timeout fails", async () => {
	await withSubs(
		async ({ req }) => {
			const { json } = await req("POST", `${BASE}/anthropic/login`, {});
			const s = await pollUntil(() => req("GET", `${BASE}/anthropic/login/${json.id}`), "failed");
			assert.equal(s.json.error, "login timed out");
		},
		{ timeoutMs: 50 },
	);
});

test("key save and sign out; the key is never echoed; bad keys refused", async () => {
	await withSubs(async ({ req, data }) => {
		const saved = await req("PUT", `${BASE}/openai/key`, { key: `  ${SECRET}  ` });
		assert.equal(saved.status, 200);
		assert.deepEqual(saved.json, { ok: true });
		assert.deepEqual(data.get("openai"), { type: "api_key", key: SECRET });
		const list = await req("GET", BASE);
		assert.ok(!list.text.includes(SECRET));
		assert.equal(
			list.json.providers.find((r: { id: string }) => r.id === "openai").connected,
			true,
		);
		for (const key of ["", "   ", 5, undefined])
			assert.equal((await req("PUT", `${BASE}/openai/key`, { key })).status, 400);
		assert.equal((await req("PUT", `${BASE}/github-copilot/key`, { key: "k" })).status, 400);
		assert.equal((await req("PUT", `${BASE}/nope/key`, { key: "k" })).status, 404);
		const out = await req("DELETE", `${BASE}/openai`);
		assert.equal(out.status, 200);
		assert.equal(data.has("openai"), false);
		assert.equal((await req("DELETE", `${BASE}/nope`)).status, 404);
	});
});

test("owner only: no cookie → 401; mutations need the same Origin", async () => {
	await withSubs(async ({ req, data }) => {
		assert.equal((await req("GET", BASE, undefined, { cookie: false })).status, 401);
		assert.equal((await req("POST", `${BASE}/anthropic/login`, {}, { cookie: false })).status, 401);
		assert.equal(
			(await req("PUT", `${BASE}/openai/key`, { key: "k" }, { cookie: false })).status,
			401,
		);
		assert.equal((await req("DELETE", `${BASE}/openai`, undefined, { cookie: false })).status, 401);
		assert.equal(
			(await req("PUT", `${BASE}/openai/key`, { key: "k" }, { origin: false })).status,
			403,
		);
		assert.equal((await req("POST", `${BASE}/anthropic/login`, {}, { origin: false })).status, 403);
		assert.equal(data.size, 0);
	});
});

test("a provider error message (raw token JSON) is never forwarded to the client", async () => {
	await withSubs(
		async ({ req }) => {
			const start = await req("POST", `${BASE}/anthropic/login`, {});
			const path = `${BASE}/anthropic/login/${start.json.id}`;
			const failed = await pollUntil(() => req("GET", path), "failed");
			assert.equal(failed.json.error, "Sign-in failed. Try again.");
			const list = await req("GET", BASE);
			for (const text of [start.text, failed.text, list.text]) assert.ok(!text.includes(TOKEN));
		},
		{
			login: (async () => {
				throw new Error(JSON.stringify({ access_token: TOKEN }));
			}) as SubscriptionModels["login"],
		},
	);
});

test("saving a key aborts the in-flight login; an OAuth credential needs replace: true", async () => {
	await withSubs(async ({ req, data }) => {
		const { json } = await req("POST", `${BASE}/anthropic/login`, {});
		const path = `${BASE}/anthropic/login/${json.id}`;
		await pollUntil(() => req("GET", path), "needs_input");
		assert.equal((await req("PUT", `${BASE}/anthropic/key`, { key: SECRET })).status, 200);
		assert.equal((await req("GET", path)).status, 404);
		assert.deepEqual(data.get("anthropic"), { type: "api_key", key: SECRET });

		data.set("anthropic", { type: "oauth", access: TOKEN, refresh: "r", expires: 1 });
		const refused = await req("PUT", `${BASE}/anthropic/key`, { key: SECRET });
		assert.equal(refused.status, 409);
		assert.equal(data.get("anthropic")?.type, "oauth");
		assert.equal(
			(await req("PUT", `${BASE}/anthropic/key`, { key: SECRET, replace: true })).status,
			200,
		);
		assert.equal(data.get("anthropic")?.type, "api_key");
	});
});

test("keys with control characters, or for a provider without apiKey.login, are 400", async () => {
	await withSubs(async ({ req, data }) => {
		for (const key of ["a\nb", "a\u0000b", "a\u007fb"])
			assert.equal((await req("PUT", `${BASE}/openai/key`, { key })).status, 400);
		assert.equal((await req("PUT", `${BASE}/ambient/key`, { key: "k" })).status, 400);
		assert.equal(data.size, 0);
	});
});

test("two providers with one label get their provider names added (Cloudflare, Moonshot AI, OpenCode)", async () => {
	const { store } = fakeStore();
	const providers = [
		{
			id: "cloudflare-ai-gateway",
			name: "Cloudflare AI Gateway",
			auth: { apiKey: { name: "Cloudflare API key", login: () => {} } },
		},
		{
			id: "cloudflare-workers-ai",
			name: "Cloudflare Workers AI",
			auth: { apiKey: { name: "Cloudflare API key", login: () => {} } },
		},
		{ id: "groq", name: "Groq", auth: { apiKey: { name: "Groq API key", login: () => {} } } },
	];
	const models = {
		getProviders: () => providers,
		getProvider: (id: string) => providers.find((p) => p.id === id),
		checkAuth: async () => undefined,
		getAvailable: async () => [],
	} as unknown as SubscriptionModels;
	const subs = new Subscriptions({ models, credentials: store, log: () => {} });
	assert.deepEqual(
		(await subs.list()).map((row) => row.label),
		[
			"Cloudflare API key (Cloudflare AI Gateway)",
			"Cloudflare API key (Cloudflare Workers AI)",
			"Groq API key",
		],
	);
});

test("Subscriptions.close() aborts in-flight logins cleanly and clears timers", async () => {
	let aborted = false;
	await withSubs(
		async ({ req, subs }) => {
			const { json } = await req("POST", `${BASE}/anthropic/login`, {});
			const path = `${BASE}/anthropic/login/${json.id}`;
			await pollUntil(() => req("GET", path), "needs_input");
			subs.close();
			assert.equal(aborted, true);
			const state = subs.state("anthropic", json.id);
			assert.equal(state.status, "failed");
			assert.equal(state.error, "login cancelled");
		},
		{
			timeoutMs: 60_000,
			login: (async (_id: string, _t: string, interaction: AuthInteraction) => {
				interaction.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				await interaction.prompt({ type: "manual_code", message: "Code" });
				return { type: "oauth", access: "a", refresh: "r", expires: 1 };
			}) as SubscriptionModels["login"],
		},
	);
});

test("non-https auth_url, verificationUri, and info links are rejected/omitted", async () => {
	await withSubs(
		async ({ req }) => {
			const { json } = await req("POST", `${BASE}/anthropic/login`, {});
			const path = `${BASE}/anthropic/login/${json.id}`;
			const waiting = await pollUntil(() => req("GET", path), "needs_input");
			assert.equal(waiting.json.url, undefined);
			assert.equal(waiting.json.verificationUri, undefined);
			assert.deepEqual(waiting.json.links, [{ url: "https://safe.example/docs", label: "Safe" }]);
			await req("DELETE", path);
		},
		{
			login: (async (_id: string, _t: string, interaction: AuthInteraction) => {
				interaction.notify({
					type: "auth_url",
					url: "http://insecure.example/auth",
					instructions: "Ignored URL",
				});
				interaction.notify({
					type: "device_code",
					userCode: "CODE-123",
					verificationUri: "javascript:alert(1)",
				});
				interaction.notify({
					type: "info",
					message: "Links",
					links: [
						{ url: "javascript:alert(1)", label: "Evil" },
						{ url: "http://plain.example/x", label: "Plain" },
						{ url: "https://safe.example/docs", label: "Safe" },
					],
				});
				await interaction.prompt({ type: "manual_code", message: "Code" });
				return { type: "oauth", access: "a", refresh: "r", expires: 1 };
			}) as SubscriptionModels["login"],
		},
	);
});

test("failed login logs sanitized diagnostic detail without leaking OAuth tokens or secrets", async () => {
	const { store } = fakeStore();
	const runFailure = async (thrown: unknown) => {
		const logs: string[] = [];
		let onLogged!: () => void;
		const logged = new Promise<void>((resolve) => {
			onLogged = resolve;
		});
		const models = fakeModels(store, (async () => {
			throw thrown;
		}) as SubscriptionModels["login"]);
		const subs = new Subscriptions({
			models,
			credentials: store,
			log: (line) => {
				logs.push(line);
				onLogged();
			},
		});
		try {
			const started = subs.start("anthropic", "subscription");
			await logged;
			assert.equal(subs.state("anthropic", started.id).status, "failed");
			assert.equal(subs.state("anthropic", started.id).error, "Sign-in failed. Try again.");
			assert.equal(logs.length, 1);
			assert.ok(!logs[0].includes("\n"), `log must be single-line: ${logs[0]}`);
			return logs[0];
		} finally {
			subs.close();
		}
	};

	const diagnostic = await runFailure(
		new Error('OpenAI OAuth token request failed (400): {"error":"invalid_grant"}'),
	);
	assert.match(diagnostic, /OpenAI OAuth token request failed \(400\)/);
	assert.match(diagnostic, /invalid_grant/);

	for (const [sample, secret] of [
		[
			new Error(
				'OpenAI OAuth token request failed (400): {"access_token":"eyJ-SECRET-123","refresh_token":"rt-SECRET-456"}',
			),
			"eyJ-SECRET-123",
		],
		[
			new Error(
				'Invalid OpenAI Codex device auth token response: {"authorization_code":"ac-SECRET-789"}',
			),
			"ac-SECRET-789",
		],
		[
			new Error(
				"Callback failed at http://127.0.0.1:1455/auth/callback?code=cb-SECRET-321&state=ok",
			),
			"cb-SECRET-321",
		],
		[
			new Error("Credential store modify failed for openai", {
				cause: new Error('Bearer secret-cause-token-999 and {"refresh_token":"rt-CAUSE-999"}'),
			}),
			"rt-CAUSE-999",
		],
		["sk-raw-non-error-secret-000", "sk-raw-non-error-secret-000"],
	] as const) {
		const line = await runFailure(sample);
		assert.ok(!line.includes(secret), `leaked ${secret}: ${line}`);
	}

	const withCause = await runFailure(
		new Error("Credential store modify failed for openai", {
			cause: new Error("EACCES: permission denied"),
		}),
	);
	assert.match(
		withCause,
		/Credential store modify failed for openai; cause: EACCES: permission denied/,
	);

	const agg = new AggregateError([new Error("connect ECONNREFUSED 127.0.0.1:443")], "");
	Object.assign(agg, { code: "ECONNREFUSED" });
	const withAgg = await runFailure(new TypeError("fetch failed", { cause: agg }));
	assert.match(withAgg, /fetch failed; cause: ECONNREFUSED: connect ECONNREFUSED/);
});

test("list metadata: providerName, usesSubscription, and saved reflect registry and stored vs env credentials without secrets", async () => {
	const { data, store } = fakeStore();
	data.set("anthropic", { type: "oauth", access: TOKEN, refresh: "r1", expires: 1 });
	const providers = [
		{
			id: "anthropic",
			name: "Anthropic",
			auth: {
				oauth: { name: "Anthropic (Claude Pro/Max)", isSubscription: true },
				apiKey: { name: "Anthropic API key", login: () => {} },
			},
		},
		{
			id: "openrouter",
			name: "OpenRouter",
			auth: {
				oauth: { name: "OpenRouter OAuth" },
				apiKey: { name: "OpenRouter API key", login: () => {} },
			},
		},
		{
			id: "google",
			name: "Google",
			auth: {
				apiKey: { name: "Gemini API key", login: () => {} },
			},
		},
	];
	const models = {
		getProviders: () => providers,
		getProvider: (id: string) => providers.find((p) => p.id === id),
		checkAuth: async (id: string) => {
			if (id === "google") return { type: "api_key" as const };
			const c = await store.read(id);
			return c ? { type: c.type } : undefined;
		},
		getAvailable: async (id?: string) =>
			id === "anthropic" || id === "google" ? [{ id: "m1" }] : [],
	} as unknown as SubscriptionModels;
	const subs = new Subscriptions({ models, credentials: store, log: () => {} });
	const bot = await openFauxBot(tempDir());
	const web = await startWebServer({
		bot,
		auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
		host: "127.0.0.1",
		port: 0,
		subscriptions: subs,
		log: () => {},
	});
	try {
		const cookie = await signIn(web);
		const reply = await httpRequest(`${web.url}${BASE}`, "GET", { Cookie: cookie });
		assert.equal(reply.status, 200);
		assert.ok(!reply.text.includes(TOKEN));
		assert.ok(!reply.text.includes(SECRET));
		assert.deepEqual(reply.json.providers, [
			{
				id: "anthropic",
				label: "Anthropic (Claude Pro/Max)",
				kind: "subscription",
				connected: true,
				models: 1,
				providerName: "Anthropic",
				usesSubscription: true,
				saved: true,
			},
			{
				id: "anthropic",
				label: "Anthropic API key",
				kind: "api_key",
				connected: false,
				models: 1,
				providerName: "Anthropic",
				saved: false,
			},
			{
				id: "openrouter",
				label: "OpenRouter OAuth",
				kind: "subscription",
				connected: false,
				models: 0,
				providerName: "OpenRouter",
				usesSubscription: false,
				saved: false,
			},
			{
				id: "openrouter",
				label: "OpenRouter API key",
				kind: "api_key",
				connected: false,
				models: 0,
				providerName: "OpenRouter",
				saved: false,
			},
			{
				id: "google",
				label: "Gemini API key",
				kind: "api_key",
				connected: true,
				models: 1,
				providerName: "Google",
				saved: false,
			},
		]);
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
	}
});
