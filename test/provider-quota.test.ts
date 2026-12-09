// Slice 3 server tests: passive HTTP rate-limit header parsing (Anthropic, Codex/OpenAI, generic, malformed),
// zero secret leakage, Models onResponse wiring, GET /api/bots/:slug/context enrichment, and restart durability.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import {
	createProviderQuota,
	parseQuotaHeaders,
	withQuotaObserver,
} from "../src/core/provider-quota.ts";
import { getOwnerTimezone } from "../src/core/routine-store.ts";
import { localDay } from "../src/core/schedule.ts";
import { userInput } from "../src/core/user-input.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { signIn } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

test("parseQuotaHeaders: Anthropic unified 5h/7d headers normalize and clamp cleanly", () => {
	const now = 1_760_000_000_000;
	const parsed = parseQuotaHeaders(
		{
			"Anthropic-Ratelimit-Unified-Status": "allowed_warning",
			"Anthropic-Ratelimit-Unified-5h-Utilization": "0.64",
			"Anthropic-Ratelimit-Unified-5h-Reset": "1760003600",
			"Anthropic-Ratelimit-Unified-7d-Utilization": "1.2",
			"Anthropic-Ratelimit-Unified-7d-Reset": "2026-12-10T00:00:00Z",
			Authorization: "Bearer sk-ant-secret",
			"x-api-key": "super-secret-key",
		},
		now,
	);
	assert.ok(parsed);
	assert.equal(parsed.status, "allowed_warning");
	assert.deepEqual(parsed.windows, [
		{
			label: "5h",
			usedPercent: 64,
			resetAt: 1_760_003_600_000,
			observedAt: now,
			status: "allowed_warning",
		},
		{
			label: "weekly",
			usedPercent: 100,
			resetAt: Date.parse("2026-12-10T00:00:00Z"),
			observedAt: now,
			status: "allowed_warning",
		},
	]);
	const serialized = JSON.stringify(parsed);
	assert.doesNotMatch(serialized, /sk-ant-secret|super-secret-key|authorization|x-api-key/i);
});

test("parseQuotaHeaders: OpenAI/Codex primary+secondary and generic x-ratelimit headers normalize cleanly", () => {
	const now = 1_760_000_000_000;
	const codex = parseQuotaHeaders(
		{
			"x-codex-primary-used-percent": "35.5",
			"x-codex-primary-reset-after-seconds": "1800",
			"x-codex-secondary-used-percent": "82",
			"x-codex-secondary-reset-at": "1760500000",
		},
		now,
	);
	assert.deepEqual(codex, {
		windows: [
			{ label: "5h", usedPercent: 35.5, resetAt: now + 1_800_000, observedAt: now },
			{ label: "weekly", usedPercent: 82, resetAt: 1_760_500_000_000, observedAt: now },
		],
	});

	const generic = parseQuotaHeaders(
		{
			"x-ratelimit-limit-requests": "100",
			"x-ratelimit-remaining-requests": "25",
			"x-ratelimit-reset-requests": "2m30s",
			"x-ratelimit-limit-tokens": "10000",
			"x-ratelimit-remaining-tokens": "2000",
			"x-ratelimit-reset-tokens": "45s",
		},
		now,
	);
	assert.deepEqual(generic, {
		windows: [
			{ label: "requests", usedPercent: 75, resetAt: now + 150_000, observedAt: now },
			{ label: "tokens", usedPercent: 80, resetAt: now + 45_000, observedAt: now },
		],
	});
});

test("parseQuotaHeaders: malformed, missing, and unknown status values are safely ignored", () => {
	const now = 1_760_000_000_000;
	assert.equal(parseQuotaHeaders({}, now), undefined);
	assert.equal(
		parseQuotaHeaders(
			{
				"anthropic-ratelimit-unified-5h-utilization": "NaN",
				"anthropic-ratelimit-unified-status": "arbitrary-untrusted-string",
				"x-codex-primary-used-percent": "-5",
				"x-ratelimit-limit-requests": "0",
				"x-ratelimit-remaining-requests": "10",
				authorization: "Bearer sk-never-stored",
			},
			now,
		),
		undefined,
	);
	const badReset = parseQuotaHeaders(
		{
			"anthropic-ratelimit-unified-5h-utilization": "0.5",
			"anthropic-ratelimit-unified-5h-reset": "not-a-date",
			"anthropic-ratelimit-unified-status": "arbitrary-text",
		},
		now,
	);
	assert.deepEqual(badReset, {
		windows: [{ label: "5h", usedPercent: 50, observedAt: now }],
	});
});

test("withQuotaObserver preserves caller onResponse and never fails a turn if observer throws", async () => {
	const models = createModels();
	const modelDef = {
		id: "test-model",
		name: "Test Model",
		api: "anthropic-messages" as const,
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
	};
	const streamFn = (
		_model: typeof modelDef,
		_context: unknown,
		options?: {
			onResponse?: (
				res: { status: number; headers: Record<string, string> },
				m: typeof modelDef,
			) => void | Promise<void>;
		},
	) => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(async () => {
			await options?.onResponse?.(
				{
					status: 200,
					headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25" },
				},
				modelDef,
			);
			const msg = fauxAssistantMessage("ok");
			stream.push({ type: "done", reason: "stop", message: msg });
		});
		return stream;
	};
	const provider = createProvider({
		id: "anthropic",
		auth: {
			apiKey: {
				name: "API key",
				resolve: async () => ({ auth: { apiKey: "test" }, source: "test" }),
			},
		},
		models: [modelDef],
		api: {
			"anthropic-messages": {
				stream: streamFn,
				streamSimple: streamFn,
			},
		},
	});
	models.setProvider(provider);

	let callerStatus = 0;
	const wrapped = withQuotaObserver(models, () => {
		throw new Error("observer failure must be swallowed");
	});
	const result = await wrapped.completeSimple(
		modelDef,
		{ messages: [] },
		{
			onResponse: (res) => {
				callerStatus = res.status;
			},
		},
	);
	assert.equal(result.stopReason, "stop");
	assert.equal(callerStatus, 200);
});

test("durable provider-quota: captures onResponse during harness turns, protects 0600 without secrets, and survives restart", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-quota-restart-"));
	try {
		let nowMs = 1_760_000_000_000;
		const makeModels = (headers: Record<string, string>, credDir = dir) => {
			const models = createModels({
				credentials: fileCredentialStore(path.join(credDir, "auth.json")),
			});
			const modelDef = {
				id: "claude-sonnet-4-6",
				name: "Claude Sonnet",
				api: "anthropic-messages" as const,
				provider: "anthropic",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 4096,
			};
			const streamFn = (
				_model: typeof modelDef,
				_context: unknown,
				options?: {
					onResponse?: (
						res: { status: number; headers: Record<string, string> },
						m: typeof modelDef,
					) => void | Promise<void>;
				},
			) => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(async () => {
					await options?.onResponse?.({ status: 200, headers }, modelDef);
					const msg = {
						...fauxAssistantMessage("Hello from plan"),
						provider: "anthropic",
						model: "claude-sonnet-4-6",
						usage: {
							input: 1200,
							output: 300,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 1500,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
					stream.push({ type: "done", reason: "stop", message: msg });
				});
				return stream;
			};
			const provider = createProvider({
				id: "anthropic",
				name: "Anthropic",
				auth: {
					oauth: {
						name: "Claude Pro/Max",
						isSubscription: true,
						login: async () => {
							throw new Error("unused");
						},
						refresh: async (cred) => cred,
						toAuth: async () => ({ apiKey: "oauth-access-secret" }),
					},
				},
				models: [modelDef],
				api: {
					"anthropic-messages": {
						stream: streamFn,
						streamSimple: streamFn,
					},
				},
			});
			models.setProvider(provider);
			return models;
		};

		// Seed OAuth credential so billing resolves to "plan" in both processes.
		writeFileSync(
			path.join(dir, "auth.json"),
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: "oauth-access-secret",
					refresh: "r",
					expires: nowMs + 1e9,
				},
			}),
			{ mode: 0o600 },
		);

		const bot1 = await openBotHarness({
			models: makeModels({
				"anthropic-ratelimit-unified-5h-utilization": "0.42",
				"anthropic-ratelimit-unified-5h-reset": "1760007200",
				"anthropic-ratelimit-unified-7d-utilization": "0.18",
				"anthropic-ratelimit-unified-7d-reset": "1760500000",
				"anthropic-ratelimit-unified-status": "allowed",
				authorization: "Bearer sk-secret-never-persist",
			}),
			dataDir: dir,
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			sandbox: false,
			now: () => nowMs,
		});
		try {
			await bot1.root.submit(
				{ type: "input", ...(await userInput(bot1, "Check quota", "pi")) },
				ctx,
			);
			await bot1.root.waitForIdle(ctx);
			await bot1.quota.idle();

			const snap = bot1.quota.snapshot("anthropic");
			assert.ok(snap);
			assert.equal(snap.windows.length, 2);
			assert.equal(snap.windows[0]?.label, "5h");
			assert.equal(snap.windows[0]?.usedPercent, 42);
			assert.equal(snap.windows[1]?.label, "weekly");
			assert.equal(snap.windows[1]?.usedPercent, 18);

			const quotaFile = path.join(bot1.stateDir, "provider-quota.json");
			const rawDisk = readFileSync(quotaFile, "utf8");
			assert.doesNotMatch(rawDisk, /sk-secret-never-persist|oauth-access-secret|authorization/i);
			if (process.platform !== "win32") {
				assert.equal(statSync(quotaFile).mode & 0o777, 0o600);
			}
		} finally {
			await bot1.close();
		}

		// Reopen harness over the same dataDir (without making another model call) and verify quota + HTTP API survive.
		nowMs += 60_000;
		const bot2 = await openBotHarness({
			models: makeModels({}),
			dataDir: dir,
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
			sandbox: false,
			now: () => nowMs,
		});
		try {
			const restored = bot2.quota.snapshot("anthropic");
			assert.ok(restored);
			assert.equal(restored.windows[0]?.usedPercent, 42);
			assert.equal(restored.windows[1]?.usedPercent, 18);

			const auth = new Auth(loadOwnerKey(bot2.stateDir), new SessionStore(bot2.stateDir));
			const web = await startWebServer({ bot: bot2, auth, port: 0, host: "127.0.0.1" });
			try {
				const cookie = await signIn(web);
				const res = await fetch(`${web.url}/api/bots/pi/context`, {
					headers: { cookie },
				});
				assert.equal(res.status, 200);
				const json = (await res.json()) as {
					billing?: string;
					planLabel?: string;
					quota?: { windows: { label: string; usedPercent: number }[] };
					computerStatus?: string;
				};
				assert.equal(json.billing, "plan");
				assert.equal(json.planLabel, "Claude Pro/Max");
				assert.equal(json.computerStatus, "none");
				assert.equal(json.quota?.windows[0]?.label, "5h");
				assert.equal(json.quota?.windows[0]?.usedPercent, 42);
			} finally {
				await web.close();
			}
		} finally {
			await bot2.close();
		}

		// Also verify corrupt quota file on disk never crashes startup.
		writeFileSync(path.join(dir, "state", "provider-quota.json"), "{not-valid-json", {
			mode: 0o600,
		});
		const quotaCorrupt = createProviderQuota({ stateDir: path.join(dir, "state") });
		assert.deepEqual(quotaCorrupt.all(), {});

		// Verify API billing context response includes spend limits.
		const apiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-quota-api-"));
		try {
			const apiBot = await openBotHarness({
				models: makeModels({}, apiDir),
				dataDir: apiDir,
				model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
				sandbox: false,
			});
			try {
				await apiBot.usage.setLimit(50);
				await apiBot.usage.setBotLimit("pi", 10);
				// Even if the store captured headers for this provider earlier, API billing never leaks plan quota windows.
				await apiBot.quota.observeResponse(
					{
						status: 200,
						headers: {
							"anthropic-ratelimit-unified-5h-utilization": "0.9",
							"anthropic-ratelimit-unified-5h-reset": String(
								Math.floor((Date.now() + 3_600_000) / 1000),
							),
						},
					},
					{ provider: "anthropic" } as never,
				);
				const day = localDay(Date.now(), await getOwnerTimezone(apiBot.harness));
				apiBot.usage.ledger().append({
					day,
					bot: "pi",
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					source: "chat",
					billing: "api",
					input: 500,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 3.5,
					calls: 1,
				});
				const auth = new Auth(loadOwnerKey(apiBot.stateDir), new SessionStore(apiBot.stateDir));
				const web = await startWebServer({ bot: apiBot, auth, port: 0, host: "127.0.0.1" });
				try {
					const cookie = await signIn(web);
					const res = await fetch(`${web.url}/api/bots/pi/context`, {
						headers: { cookie },
					});
					assert.equal(res.status, 200);
					const json = (await res.json()) as {
						billing?: string;
						quota?: unknown;
						spend?: {
							monthly: { monthlyUsd: number | null; spent: number };
							botWeekly: { weeklyUsd: number | null; spent: number };
						};
					};
					assert.equal(json.billing, "api");
					assert.equal(json.quota, undefined);
					assert.equal(json.spend?.monthly.monthlyUsd, 50);
					assert.equal(json.spend?.monthly.spent, 3.5);
					assert.equal(json.spend?.botWeekly.weeklyUsd, 10);
					assert.equal(json.spend?.botWeekly.spent, 3.5);
				} finally {
					await web.close();
				}
				// Expired windows (resetAt <= now) are filtered out of snapshot().
				let expNow = 1_760_000_000_000;
				const expQuota = createProviderQuota({
					stateDir: path.join(apiDir, "exp-state"),
					now: () => expNow,
				});
				await expQuota.observeResponse(
					{
						status: 200,
						headers: {
							"anthropic-ratelimit-unified-5h-utilization": "0.95",
							"anthropic-ratelimit-unified-5h-reset": String(Math.floor((expNow + 60_000) / 1000)),
						},
					},
					{ provider: "anthropic" } as never,
				);
				assert.equal(expQuota.snapshot("anthropic")?.windows.length, 1);
				assert.equal(expQuota.all().anthropic?.windows.length, 1);
				expNow += 120_000;
				assert.equal(expQuota.snapshot("anthropic"), undefined);
				assert.deepEqual(expQuota.all(), {});
			} finally {
				await apiBot.close();
			}
		} finally {
			rmSync(apiDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
