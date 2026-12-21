// Background job model selection, provider-aware spend limits, custom-provider cleanup, and SQLite restart persistence.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
	AgentDoc,
	defineExtension,
	GenerationTask,
	hook,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { botBySlug, clearDeletedProviderModels, setBotJobModel } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { readJob } from "../src/core/job-store.ts";
import { createBotModels } from "../src/core/models.ts";
import { listRoutines } from "../src/core/routine-store.ts";
import { Subscriptions } from "../src/core/subscriptions.ts";
import { messageText } from "../src/core/text.ts";
import { SPEND_LIMIT_ENTRY_KIND, SPEND_LIMIT_NOTE } from "../src/core/usage.ts";
import { setBotJobModelApi } from "../src/web/models-api.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function pricing(
	costPerCall: number,
	onRequest?: (model: { provider: string; id: string }) => void,
) {
	return defineExtension({
		name: "test-job-model-pricing",
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message) => {
					message.usage.cost.total = costPerCall;
					onRequest?.({ provider: message.provider, id: message.model });
				},
			}),
		],
	});
}

import type { Provider } from "@earendil-works/pi-ai";

function withOAuthAuth(provider: Provider): Provider {
	return {
		...provider,
		auth: {
			oauth: {
				name: "OAuth",
				isSubscription: true,
				login: async () => ({
					type: "oauth",
					access: "tok",
					refresh: "ref",
					expires: Date.now() + 3_600_000,
				}),
				refresh: async (credential) => credential,
				toAuth: async (credential) => ({ apiKey: credential.access }),
			},
		},
	};
}

async function withDir(run: (dataDir: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-job-model-"));
	try {
		await run(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

test("job model selection: bot.jobModel default, explicit override, validation errors, and clearDeletedProviderModels", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const mainProv = fauxProvider({
			provider: "main-prov",
			models: [{ id: "main-model" }, { id: "shared-id" }],
		});
		const cheapProv = fauxProvider({
			provider: "cheap-prov",
			models: [{ id: "cheap-model" }, { id: "shared-id" }],
		});
		const models = createBotModels(credentials);
		models.setProvider(mainProv.provider);
		models.setProvider(cheapProv.provider);
		await credentials.modify("main-prov", async () => ({ type: "api_key", key: "k1" }));
		await credentials.modify("cheap-prov", async () => ({ type: "api_key", key: "k2" }));

		const seenModels: string[] = [];
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "main-prov", modelId: "main-model" },
			sandbox: false,
			extraExtensions: [pricing(0, (m) => seenModels.push(`${m.provider}/${m.id}`))],
		});
		try {
			const subs = new Subscriptions({ models, credentials });
			// 1. Set default background job model via API handler
			const resSet = await setBotJobModelApi(bot, subs, "pi", {
				provider: "cheap-prov",
				modelId: "cheap-model",
			});
			assert.equal(resSet.status, 200);
			assert.deepEqual((resSet.json as { bot: { jobModel?: unknown } }).bot.jobModel, {
				provider: "cheap-prov",
				modelId: "cheap-model",
			});
			assert.deepEqual((await botBySlug(bot.harness, "pi"))?.jobModel, {
				provider: "cheap-prov",
				modelId: "cheap-model",
			});

			// 2. Job without explicit model inherits bot.jobModel
			mainProv.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("job", { action: "start", title: "Inherit model", input: "Do work." })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Started job."),
				fauxAssistantMessage("Done reporting."),
			]);
			cheapProv.setResponses([fauxAssistantMessage("Cheap job result.")]);
			await (
				await bot.root.submit({ type: "input", content: "run bg", requestId: "jm-1" }, ctx)
			).wait(ctx);
			await until(async () => (await readJob(bot.harness, bot.root.id, "j1"))?.status === "done");
			assert.deepEqual((await readJob(bot.harness, bot.root.id, "j1"))?.model, {
				provider: "cheap-prov",
				modelId: "cheap-model",
			});
			assert.ok(seenModels.includes("cheap-prov/cheap-model"));

			// 3. Explicit unknown and ambiguous models return tool errors without starting jobs
			mainProv.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("job", {
							action: "start",
							title: "Bad",
							input: "x",
							model: "missing-prov/nope",
						}),
						fauxToolCall("job", {
							action: "start",
							title: "Ambiguous",
							input: "x",
							model: "shared-id",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Got errors."),
			]);
			await (
				await bot.root.submit({ type: "input", content: "try bad", requestId: "jm-2" }, ctx)
			).wait(ctx);
			const page = await bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 100, undefined),
				ctx,
			);
			const toolErrors = page.items
				.filter((e) => ToolResultEntry.is(e))
				.map((e) => e.model?.[0])
				.filter((m) => m?.role === "toolResult" && m.isError);
			assert.equal(toolErrors.length, 2);
			const errTexts = toolErrors.map((err) => messageText(err));
			assert.ok(
				errTexts.some((t) => /not available/.test(t)),
				`expected not-available error, got: ${errTexts.join(" | ")}`,
			);
			assert.ok(
				errTexts.some((t) => /multiple connected providers/.test(t)),
				`expected ambiguous error, got: ${errTexts.join(" | ")}`,
			);
			assert.equal(await readJob(bot.harness, bot.root.id, "j2"), undefined);

			// 4. Explicit provider/modelId overrides bot.jobModel
			mainProv.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("job", {
							action: "start",
							title: "Override",
							input: "Do override work.",
							model: "main-prov/shared-id",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Started override."),
				fauxAssistantMessage("Done reporting override."),
			]);
			mainProv.appendResponses([fauxAssistantMessage("Override result.")]);
			await (
				await bot.root.submit({ type: "input", content: "override", requestId: "jm-3" }, ctx)
			).wait(ctx);
			await until(async () => (await readJob(bot.harness, bot.root.id, "j2"))?.status === "done");
			assert.deepEqual((await readJob(bot.harness, bot.root.id, "j2"))?.model, {
				provider: "main-prov",
				modelId: "shared-id",
			});

			// 5. clearDeletedProviderModels clears entry.jobModel
			await clearDeletedProviderModels(bot.harness, bot.root, "cheap-prov");
			assert.equal((await botBySlug(bot.harness, "pi"))?.jobModel, undefined);

			// 6. Clearing via API handler works
			await setBotJobModel(bot.harness, "pi", { provider: "cheap-prov", modelId: "cheap-model" });
			const resClear = await setBotJobModelApi(bot, subs, "pi", { model: null });
			assert.equal(resClear.status, 200);
			assert.equal((resClear.json as { bot: { jobModel?: unknown } }).bot.jobModel, undefined);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("job model fails cleanly on setup if provider is disconnected (no silent fallback)", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const mainProv = fauxProvider({ provider: "main-prov", models: [{ id: "main-model" }] });
		const cheapProv = fauxProvider({ provider: "cheap-prov", models: [{ id: "cheap-model" }] });
		const models = createBotModels(credentials);
		models.setProvider(mainProv.provider);
		models.setProvider(cheapProv.provider);
		await credentials.modify("main-prov", async () => ({ type: "api_key", key: "k1" }));
		await credentials.modify("cheap-prov", async () => ({ type: "api_key", key: "k2" }));

		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "main-prov", modelId: "main-model" },
			sandbox: false,
		});
		try {
			await setBotJobModel(bot.harness, "pi", { provider: "cheap-prov", modelId: "cheap-model" });
			// Remove cheap-prov (fauxProvider always resolves auth, so deleteProvider models a disconnected provider).
			models.deleteProvider("cheap-prov");
			await credentials.delete("cheap-prov");
			await bot.harness.commit(
				(tx) =>
					bot.jobs.ops.start(
						tx,
						bot.root.id,
						{
							title: "Will disconnect",
							prompt: "Do work.",
						},
						"disc-1",
					),
				ctx,
			);
			await until(async () => (await readJob(bot.harness, bot.root.id, "j1"))?.status === "failed");
			const job = await readJob(bot.harness, bot.root.id, "j1");
			assert.match(job?.error ?? "", /cheap-prov\/cheap-model is no longer available/);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("restart preserves queued job.model and runs on that model", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const mainProv = fauxProvider({ provider: "main-prov", models: [{ id: "main-model" }] });
		const cheapProv = fauxProvider({ provider: "cheap-prov", models: [{ id: "cheap-model" }] });
		const models = createBotModels(credentials);
		models.setProvider(mainProv.provider);
		models.setProvider(cheapProv.provider);
		await credentials.modify("main-prov", async () => ({ type: "api_key", key: "k1" }));
		await credentials.modify("cheap-prov", async () => ({ type: "api_key", key: "k2" }));

		const first = await openBotHarness({
			models,
			dataDir,
			model: { provider: "main-prov", modelId: "main-model" },
			sandbox: false,
		});
		await first.harness.commit(
			(tx) =>
				first.jobs.ops.start(
					tx,
					first.root.id,
					{
						title: "Restarted job",
						prompt: "Work after restart.",
						model: { provider: "cheap-prov", modelId: "cheap-model" },
					},
					"restart-jm-1",
				),
			ctx,
		);
		await first.close();

		cheapProv.setResponses([fauxAssistantMessage("Ran on cheap model.")]);
		mainProv.setResponses([fauxAssistantMessage("Reported.")]);
		const second = await openBotHarness({
			models,
			dataDir,
			model: { provider: "main-prov", modelId: "main-model" },
			sandbox: false,
		});
		try {
			await until(
				async () => (await readJob(second.harness, second.root.id, "j1"))?.status === "done",
			);
			const job = await readJob(second.harness, second.root.id, "j1");
			assert.ok(job && job.conversation > 0);
			assert.deepEqual(job.model, { provider: "cheap-prov", modelId: "cheap-model" });
			const childAgent = await second.harness.snapshot(
				AgentDoc,
				job.conversation as ConversationId,
				ctx,
			);
			assert.deepEqual(childAgent?.model, { provider: "cheap-prov", modelId: "cheap-model" });
		} finally {
			await second.close().catch(() => {});
		}
	});
});

test("OAuth parent + API-key job override enforces monthly spend limit AND posts card to parent chat", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const oauthProv = fauxProvider({ provider: "oauth-prov", models: [{ id: "plan-model" }] });
		const apiProv = fauxProvider({ provider: "api-prov", models: [{ id: "paid-model" }] });
		const models = createBotModels(credentials);
		models.setProvider(withOAuthAuth(oauthProv.provider));
		models.setProvider(apiProv.provider);
		await credentials.modify("oauth-prov", async () => ({
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 3_600_000,
		}));
		await credentials.modify("api-prov", async () => ({ type: "api_key", key: "paid-key" }));

		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "oauth-prov", modelId: "plan-model" },
			sandbox: false,
			extraExtensions: [pricing(2.0)],
		});
		try {
			await bot.usage.setLimit(1.0);
			// Record an existing $1.50 spend on api-prov so the monthly limit is already reached.
			const prior = {
				...fauxAssistantMessage("prior"),
				provider: "api-prov",
				model: "paid-model",
				usage: {
					input: 100,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 110,
					cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5 },
				},
			};
			await bot.usage.record(prior, {
				conversationId: bot.root.id,
				snapshot: bot.harness.snapshot.bind(bot.harness),
				snapshotAsOf: bot.harness.snapshotAsOf.bind(bot.harness),
				source: "job",
			});
			await bot.harness.commit(
				(tx) =>
					bot.jobs.ops.start(
						tx,
						bot.root.id,
						{
							title: "Paid job under OAuth parent",
							prompt: "Should be blocked.",
							model: { provider: "api-prov", modelId: "paid-model" },
						},
						"spend-1",
					),
				ctx,
			);
			await until(async () => (await readJob(bot.harness, bot.root.id, "j1"))?.status === "failed");
			const job = await readJob(bot.harness, bot.root.id, "j1");
			assert.equal(job?.error, SPEND_LIMIT_NOTE);
			const entries = await bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 100, undefined),
				ctx,
			);
			assert.ok(
				entries.items.some((e) => e.kind === SPEND_LIMIT_ENTRY_KIND),
				"expected spend-limit card in parent chat even though parent uses OAuth",
			);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("OAuth parent + API-key job override aborted by floor posts spend-limit card to parent chat", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const oauthProv = fauxProvider({ provider: "oauth-prov", models: [{ id: "plan-model" }] });
		const apiProv = fauxProvider({ provider: "api-prov", models: [{ id: "paid-model" }] });
		const models = createBotModels(credentials);
		models.setProvider(withOAuthAuth(oauthProv.provider));
		models.setProvider(apiProv.provider);
		await credentials.modify("oauth-prov", async () => ({
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 3_600_000,
		}));
		await credentials.modify("api-prov", async () => ({ type: "api_key", key: "paid-key" }));

		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "oauth-prov", modelId: "plan-model" },
			sandbox: false,
			extraExtensions: [pricing(2.0)],
		});
		try {
			await bot.usage.setLimit(1.0);
			apiProv.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "printf step1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Should never run after floor."),
			]);
			oauthProv.setResponses([fauxAssistantMessage("Notified.")]);
			await bot.harness.commit(
				(tx) =>
					bot.jobs.ops.start(
						tx,
						bot.root.id,
						{
							title: "Floor job under OAuth parent",
							prompt: "Run two steps.",
							model: { provider: "api-prov", modelId: "paid-model" },
						},
						"floor-spend-1",
					),
				ctx,
			);
			await until(async () => (await readJob(bot.harness, bot.root.id, "j1"))?.status === "failed");
			await until(
				async () => {
					const entries = await bot.root.commit(
						(tx) => tx.scanEntries({ conversationId: bot.root.id }, 100, undefined),
						ctx,
					);
					return entries.items.some((e) => e.kind === SPEND_LIMIT_ENTRY_KIND);
				},
				5000,
				"spend-limit card posted by floor",
			);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("mixed OAuth/API-key jobModel on routines and strict setBotJobModelApi shape validation", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const oauthProv = fauxProvider({ provider: "oauth-prov", models: [{ id: "plan-model" }] });
		const apiProv = fauxProvider({ provider: "api-prov", models: [{ id: "paid-model" }] });
		const models = createBotModels(credentials);
		models.setProvider(withOAuthAuth(oauthProv.provider));
		models.setProvider(apiProv.provider);
		await credentials.modify("oauth-prov", async () => ({
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 3_600_000,
		}));
		await credentials.modify("api-prov", async () => ({ type: "api_key", key: "paid-key" }));

		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "api-prov", modelId: "paid-model" },
			sandbox: false,
		});
		try {
			const subs = new Subscriptions({ models, credentials });
			// Mixed clear payloads must be rejected with 400.
			for (const bad of [
				{ model: null, provider: "api-prov", modelId: "paid-model" },
				{ provider: null },
				{ provider: null, modelId: "paid-model" },
			]) {
				await assert.rejects(
					() => setBotJobModelApi(bot, subs, "pi", bad),
					(err: unknown) => err instanceof Error && /provider|modelId/.test(err.message),
				);
			}
			// Spend limit reached on API-key main model, but routine uses OAuth jobModel -> still runs!
			await bot.usage.setLimit(1.0);
			await bot.usage.record(
				{
					...fauxAssistantMessage("prior"),
					provider: "api-prov",
					model: "paid-model",
					usage: {
						input: 100,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 110,
						cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5 },
					},
				},
				{
					conversationId: bot.root.id,
					snapshot: bot.harness.snapshot.bind(bot.harness),
					snapshotAsOf: bot.harness.snapshotAsOf.bind(bot.harness),
					source: "job",
				},
			);
			await setBotJobModel(bot.harness, "pi", { provider: "oauth-prov", modelId: "plan-model" });
			const now = Date.now();
			await bot.harness.commit(
				(tx) =>
					bot.routines.ops.create(
						tx,
						bot.root.id,
						{
							name: "OAuth routine",
							prompt: "Run on OAuth.",
							schedule: { kind: "daily", time: "09:00" },
						},
						now,
						0,
					),
				ctx,
			);
			const r1 = (await listRoutines(bot.harness, bot.root.id)).find(
				(r) => r.name === "OAuth routine",
			)?.id;
			assert.ok(r1);
			oauthProv.setResponses([fauxAssistantMessage("OAuth routine done.")]);
			await bot.harness.commit((tx) => bot.routines.ops.test(tx, bot.root.id, r1, now), ctx);
			await until(async () => {
				const jobs = await bot.jobs.ops.list(bot.root.id);
				return jobs.some((j) => j.routineId === r1 && j.status === "done");
			}, 5000);
			const doneJob = (await bot.jobs.ops.list(bot.root.id)).find((j) => j.routineId === r1);
			assert.deepEqual(doneJob?.model, { provider: "oauth-prov", modelId: "plan-model" });

			// Now flip: OAuth main + API-key jobModel -> routine pre-fire skips before starting a job!
			const { setBotModel } = await import("../src/core/bots.ts");
			await setBotModel(bot.harness, "pi", { provider: "oauth-prov", modelId: "plan-model" });
			await setBotJobModel(bot.harness, "pi", { provider: "api-prov", modelId: "paid-model" });
			await bot.harness.commit(
				(tx) =>
					bot.routines.ops.create(
						tx,
						bot.root.id,
						{
							name: "Paid routine",
							prompt: "Should skip.",
							schedule: { kind: "daily", time: "10:00" },
						},
						now,
						0,
					),
				ctx,
			);
			const r2 = (await listRoutines(bot.harness, bot.root.id)).find(
				(r) => r.name === "Paid routine",
			)?.id;
			assert.ok(r2);
			await bot.harness.commit((tx) => bot.routines.ops.test(tx, bot.root.id, r2, now), ctx);
			await until(async () => {
				const list = await listRoutines(bot.harness, bot.root.id);
				const found = list.find((r) => r.id === r2);
				return (found?.lastRuns?.length ?? 0) > 0;
			}, 5000);
			const skippedRoutine = (await listRoutines(bot.harness, bot.root.id)).find(
				(r) => r.id === r2,
			);
			assert.equal(skippedRoutine?.lastRuns?.[0]?.status, "skipped");
			assert.equal(skippedRoutine?.lastRuns?.[0]?.note, SPEND_LIMIT_NOTE);
			assert.equal(
				(await bot.jobs.ops.list(bot.root.id)).some((j) => j.routineId === r2),
				false,
				"skipped routine must not start a job",
			);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("queued job snapshots bot.jobModel at start() so clearDeletedProviderModels cannot silently fall back", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(path.join(dataDir, "state", "model-auth.json"));
		const mainProv = fauxProvider({ provider: "main-prov", models: [{ id: "main-model" }] });
		const cheapProv = fauxProvider({ provider: "cheap-prov", models: [{ id: "cheap-model" }] });
		const models = createBotModels(credentials);
		models.setProvider(mainProv.provider);
		models.setProvider(cheapProv.provider);
		await credentials.modify("main-prov", async () => ({ type: "api_key", key: "k1" }));
		await credentials.modify("cheap-prov", async () => ({ type: "api_key", key: "k2" }));

		let releaseBlocker!: () => void;
		const blockerPromise = new Promise<void>((resolve) => {
			releaseBlocker = resolve;
		});
		mainProv.setResponses([
			async () => {
				await blockerPromise;
				return fauxAssistantMessage("Blocker done.");
			},
		]);

		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: "main-prov", modelId: "main-model" },
			sandbox: false,
		});
		try {
			// Hold the bot's single job slot with j1 on main-prov.
			await bot.harness.commit(
				(tx) => bot.jobs.ops.start(tx, bot.root.id, { title: "Blocker", prompt: "Wait." }, "blk-1"),
				ctx,
			);
			await until(
				async () => (await readJob(bot.harness, bot.root.id, "j1"))?.status === "running",
			);
			// Set bot.jobModel to cheap-prov and enqueue j2 while j1 holds the slot.
			await setBotJobModel(bot.harness, "pi", { provider: "cheap-prov", modelId: "cheap-model" });
			await bot.harness.commit(
				(tx) =>
					bot.jobs.ops.start(tx, bot.root.id, { title: "Snapshotted", prompt: "Work." }, "snp-1"),
				ctx,
			);
			const queued = await readJob(bot.harness, bot.root.id, "j2");
			assert.equal(queued?.status, "queued");
			assert.deepEqual(queued?.model, { provider: "cheap-prov", modelId: "cheap-model" });
			// Delete cheap-prov while j2 is still queued.
			await clearDeletedProviderModels(bot.harness, bot.root, "cheap-prov");
			models.deleteProvider("cheap-prov");
			assert.equal((await botBySlug(bot.harness, "pi"))?.jobModel, undefined);
			// Release blocker so j2 enters setup and fails cleanly instead of falling back to main-prov.
			releaseBlocker();
			await until(
				async () => (await readJob(bot.harness, bot.root.id, "j2"))?.status === "failed",
				5000,
			);
			const failed = await readJob(bot.harness, bot.root.id, "j2");
			assert.match(failed?.error ?? "", /cheap-prov\/cheap-model is no longer available/);
		} finally {
			releaseBlocker();
			await bot.close().catch(() => {});
		}
	});
});
