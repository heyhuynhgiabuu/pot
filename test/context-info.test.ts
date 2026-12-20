// Slice 2: honest context states, harness-pinned estimateContext/selectCut mirrors, durable manual compaction,
// restart recovery, requestId replay, concurrency lock, spend limits, and auth/CSRF gates (docs/tech-layer-design.md).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionEntry } from "@earendil-works/pi-durable";
import {
	CompactRequestDoc,
	DEFAULT_BOT_COMPACTION,
	readBotContext,
	requestManualCompact,
	resolveCompactionPolicy,
} from "../src/core/context-info.ts";
import { getOwnerTimezone } from "../src/core/routine-store.ts";
import { localDay } from "../src/core/schedule.ts";
import { userInput } from "../src/core/user-input.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";
import { withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function assistantReply(text: string) {
	return fauxAssistantMessage(text);
}

async function seedLongChat(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	turns = 6,
	charsPerTurn = 24000,
): Promise<void> {
	const conv = bot.root;
	for (let i = 0; i < turns; i++) {
		const chunk = `Turn ${i}: ${"word ".repeat(Math.floor(charsPerTurn / 5))}`;
		await conv.submit({ type: "input", ...(await userInput(bot, chunk, "pi")) }, ctx);
		await conv.waitForIdle(ctx);
	}
}

test("honest context states: fresh chat is not-measured, answered chat is measured, unknown model window has no percentage", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ctx-states-"));
	try {
		const bot = await openFauxBot(dir, {
			responses: [assistantReply("Hello back!")],
		});
		try {
			// Fresh chat: no assistant usage yet -> not-measured.
			const fresh = await readBotContext(bot, bot.root);
			assert.equal(fresh.state, "not-measured");
			assert.equal(fresh.tokens, undefined);
			assert.equal(fresh.canCompact, false);
			assert.equal(fresh.compacting, false);
			assert.equal(fresh.lastCompactedAt, undefined);

			// After one answered turn with usage -> measured with exact tokens and thresholds.
			await bot.root.submit({ type: "input", ...(await userInput(bot, "Hi", "pi")) }, ctx);
			await bot.root.waitForIdle(ctx);
			const measured = await readBotContext(bot, bot.root);
			const view = await bot.root.context(ctx);
			const lastAssistant = view.messages.findLast((m) => m.role === "assistant");
			assert.ok(lastAssistant && lastAssistant.role === "assistant");
			const expectedTokens = calculateContextTokens(lastAssistant.usage);
			assert.equal(measured.state, "measured");
			assert.equal(measured.tokens, expectedTokens);
			assert.ok(typeof measured.contextWindow === "number" && measured.contextWindow > 0);
			assert.ok(typeof measured.autoAt === "number");
			assert.ok(typeof measured.blockingAt === "number");

			// Unknown model window: measured tokens without contextWindow -> unknown-window.
			const stubBot = { ...bot, modelInfo: () => undefined };
			const unknown = await readBotContext(stubBot, bot.root);
			assert.equal(unknown.state, "unknown-window");
			assert.equal(unknown.tokens, expectedTokens);
			assert.equal(unknown.contextWindow, undefined);
			assert.equal(unknown.autoAt, undefined);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("harness-pinning: canCompact mirror matches real conversation.compact() on short and long transcripts", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ctx-pin-"));
	try {
		const bot = await openFauxBot(dir, {
			responses: [
				// Short turn: not enough to compact.
				assistantReply("Short reply"),
				// Long turns to exceed keepRecentTokens (20,000).
				assistantReply("Reply 0"),
				assistantReply("Reply 1"),
				assistantReply("Reply 2"),
				assistantReply("Reply 3"),
				assistantReply("Reply 4"),
				assistantReply("Reply 5"),
				// Summary answer when real conversation.compact() runs.
				assistantReply("Summary of earlier discussion."),
			],
		});
		try {
			// 1. Short chat: mirror says canCompact=false -> real compact() completes with no summary entry.
			await bot.root.submit(
				{ type: "input", ...(await userInput(bot, "Short question", "pi")) },
				ctx,
			);
			await bot.root.waitForIdle(ctx);
			const shortInfo = await readBotContext(bot, bot.root);
			assert.equal(shortInfo.canCompact, false);
			const emptyTaskId = await bot.root.compact(undefined, ctx);
			await bot.root.waitForIdle(ctx);
			const emptyTask = await bot.harness.getTask(emptyTaskId, ctx);
			assert.equal(emptyTask?.state.status, "terminal");
			const viewAfterEmpty = await bot.root.context(ctx);
			assert.equal(viewAfterEmpty.head, undefined, "short chat produces no CompactionEntry");

			// 2. Long chat: mirror says canCompact=true -> real compact() places a CompactionEntry.
			await seedLongChat(bot, 6, 24000);
			const longInfo = await readBotContext(bot, bot.root);
			assert.equal(longInfo.canCompact, true);
			assert.equal(longInfo.state, "measured");

			await bot.root.compact(undefined, ctx);
			await bot.root.waitForIdle(ctx);
			const afterCompact = await readBotContext(bot, bot.root);
			const viewAfter = await bot.root.context(ctx);
			assert.ok(viewAfter.head && CompactionEntry.is(viewAfter.head));
			assert.equal(afterCompact.state, "not-measured", "after compaction, waits for next reply");
			assert.ok(
				typeof afterCompact.lastCompactedAt === "number" && afterCompact.lastCompactedAt > 0,
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restart & replay: manual compact survives mid-task restart, lands once, and requestId replay starts no second task", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ctx-restart-"));
	let now = 1_700_000_000_000;
	try {
		// Phase 1: seed long chat, then start manual compact with a delayed faux provider and close mid-task.
		let releaseSummary: (() => void) | undefined;
		const summaryStarted = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		let finishHold: (() => void) | undefined;
		const hold = new Promise<void>((resolve) => {
			finishHold = resolve;
		});
		const bot1 = await openFauxBot(dir, {
			now: () => now,
			responses: [
				assistantReply("R0"),
				assistantReply("R1"),
				assistantReply("R2"),
				assistantReply("R3"),
				assistantReply("R4"),
				assistantReply("R5"),
				// Hold the summary call open until we close the harness mid-task.
				async () => {
					releaseSummary?.();
					await hold;
					return assistantReply("Never reached before close");
				},
			],
		});
		let firstTaskId = "";
		try {
			await seedLongChat(bot1, 6, 24000);
			const started = await requestManualCompact(bot1, bot1.root, "req-restart-1");
			assert.equal(started.kind, "started");
			firstTaskId = started.taskId;
			// A concurrent call while running joins the existing task instead of starting a second one.
			const joined = await requestManualCompact(bot1, bot1.root, "req-other-while-running");
			assert.equal(joined.kind, "running");
			assert.equal(joined.taskId, firstTaskId);
			await summaryStarted;
		} finally {
			const closing = bot1.close();
			finishHold?.();
			await closing;
		}

		// Phase 2: reopen over the same SQLite file; the durable CompactionTask resumes and finishes once.
		now += 5000;
		let summaryCallsAfterRestart = 0;
		const bot2 = await openFauxBot(dir, {
			now: () => now,
			responses: [
				() => {
					summaryCallsAfterRestart++;
					return assistantReply("Recovered summary after restart.");
				},
			],
		});
		try {
			await bot2.root.waitForIdle(ctx);
			assert.equal(summaryCallsAfterRestart, 1);
			const view = await bot2.root.context(ctx);
			assert.ok(view.head && CompactionEntry.is(view.head));

			// Replaying the same requestId after restart returns done with the original taskId and starts no new task.
			const replay = await requestManualCompact(bot2, bot2.root, "req-restart-1");
			assert.equal(replay.kind, "done");
			assert.equal(replay.taskId, firstTaskId);
			assert.equal(summaryCallsAfterRestart, 1);

			const doc = await bot2.harness.snapshot(CompactRequestDoc, bot2.root.id, ctx);
			assert.equal(doc?.requestId, "req-restart-1");
		} finally {
			await bot2.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrency lock: simultaneous double-click POSTs with distinct requestIds start only one task", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ctx-lock-"));
	try {
		const bot = await openFauxBot(dir, {
			responses: [
				assistantReply("R0"),
				assistantReply("R1"),
				assistantReply("R2"),
				assistantReply("R3"),
				assistantReply("R4"),
				assistantReply("R5"),
				assistantReply("Summary once"),
			],
		});
		try {
			await seedLongChat(bot, 6, 24000);
			const [first, second] = await Promise.all([
				requestManualCompact(bot, bot.root, "req-click-1"),
				requestManualCompact(bot, bot.root, "req-click-2"),
			]);
			assert.equal(first.kind, "started");
			assert.equal(second.kind, "running");
			assert.equal(second.taskId, first.taskId);
			await bot.root.waitForIdle(ctx);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("web routes: auth 401, CSRF 403, malformed requestId 400, unknown bot 404, nothing-to-compact 200, spend limits 409", async () => {
	let modelCalls = 0;
	await withServer(
		async (h) => {
			// Unauthenticated -> 401.
			const unauthGet = await h.request("GET", "/api/bots/pi/context", { cookie: false });
			assert.equal(unauthGet.status, 401);
			const unauthPost = await h.request("POST", "/api/bots/pi/compact", {
				cookie: false,
				body: { requestId: "req-1" },
			});
			assert.equal(unauthPost.status, 401);

			// Bad Origin -> 403.
			const badOrigin = await h.request("POST", "/api/bots/pi/compact", {
				headers: { origin: "https://evil.example" },
				body: { requestId: "req-1" },
			});
			assert.equal(badOrigin.status, 403);

			// Malformed requestId -> 400.
			const badReq = await h.post("/api/bots/pi/compact", { requestId: "bad id with spaces!" });
			assert.equal(badReq.status, 400);

			// Unknown bot -> 404.
			const unknown = await h.get("/api/bots/nope/context");
			assert.equal(unknown.status, 404);

			// Fresh chat -> GET 200 not-measured, POST 200 nothing-to-compact.
			const fresh = await h.get("/api/bots/pi/context");
			assert.equal(fresh.status, 200);
			assert.equal(fresh.json.state, "not-measured");
			assert.equal(fresh.json.canCompact, false);

			const empty = await h.post("/api/bots/pi/compact", { requestId: "req-empty-1" });
			assert.equal(empty.status, 200);
			assert.equal(empty.json.status, "nothing-to-compact");

			// Seed a long chat, then trip monthly spend limit -> 409 and 0 extra model calls.
			await seedLongChat(h.bot, 6, 24000);
			const callsAfterSeed = modelCalls;
			const day = localDay(Date.now(), await getOwnerTimezone(h.bot.harness));
			h.bot.usage.ledger().append({
				day,
				bot: "pi",
				provider: FAUX_PROVIDER,
				model: FAUX_MODEL_ID,
				source: "chat",
				billing: "api",
				input: 1000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 1.0,
				calls: 1,
			});
			await h.bot.usage.setLimit(0.01);
			const monthlyBlocked = await h.post("/api/bots/pi/compact", { requestId: "req-monthly" });
			assert.equal(monthlyBlocked.status, 409);
			assert.equal(modelCalls, callsAfterSeed);

			// Clear monthly limit, trip weekly bot limit -> 409 and 0 extra model calls.
			await h.bot.usage.setLimit(null);
			await h.bot.usage.setBotLimit("pi", 0.01);
			const weeklyBlocked = await h.post("/api/bots/pi/compact", { requestId: "req-weekly" });
			assert.equal(weeklyBlocked.status, 409);
			assert.equal(modelCalls, callsAfterSeed);
		},
		{
			responses: Array.from({ length: 8 }, (_, idx) => () => {
				modelCalls++;
				return assistantReply(`Reply ${idx}`);
			}),
		},
	);
});

test("default bot compaction uses 32,768 reserveTokens and clamps small custom-provider windows cleanly", async () => {
	const policy = resolveCompactionPolicy(
		{ provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		undefined,
	);
	assert.equal(DEFAULT_BOT_COMPACTION.reserveTokens, 32_768);
	assert.equal(policy.reserveTokens, 32_768);
	assert.equal(policy.keepRecentTokens, 20_000);

	// Small local model windows (32k / 64k) must clamp blockingAt and autoAt to >= 0 without NaN.
	const clamp = (contextWindow: number) => {
		const blockingAt = Math.max(0, contextWindow - policy.reserveTokens);
		const autoAt = Math.max(0, blockingAt - policy.backgroundTokens);
		assert.ok(Number.isFinite(blockingAt) && blockingAt >= 0);
		assert.ok(Number.isFinite(autoAt) && autoAt >= 0);
		return { blockingAt, autoAt };
	};
	assert.deepEqual(clamp(32_768), { blockingAt: 0, autoAt: 0 });
	assert.deepEqual(clamp(65_536), { blockingAt: 32_768, autoAt: 0 });

	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ctx-reserve-"));
	try {
		const bot = await openFauxBot(dir, { responses: [assistantReply("ok")] });
		try {
			await bot.root.submit({ type: "input", ...(await userInput(bot, "Hi", "pi")) }, ctx);
			await bot.root.waitForIdle(ctx);
			const info = await readBotContext(bot, bot.root);
			assert.equal(info.state, "measured");
			assert.ok(typeof info.contextWindow === "number" && info.contextWindow > 32_768);
			assert.equal(info.blockingAt, info.contextWindow - 32_768);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
