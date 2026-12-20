// Compaction calls in Usage ledger (usage.ts): verifies that `pi-durable` CompactionTask summarization spend is
// recorded via `observeCommits` on `UsageDoc`, generation calls are not double-counted, slash-containing model IDs
// stay intact, spend limits/warnings respond to compaction cost, and restart over the same SQLite file neither
// double-counts pre-existing totals nor misses subsequent compaction deltas.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Usage as PiUsage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	CompactionEntry,
	configure,
	defineExtension,
	GenerationTask,
	hook,
} from "@earendil-works/pi-durable";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { MONTHLY_WARNING_ENTRY_KIND } from "../src/core/usage.ts";
import { userInput } from "../src/core/user-input.ts";

const ctx = BACKGROUND_CONTEXT;
const HCM = "Asia/Ho_Chi_Minh";
const SAT_10 = Date.UTC(2026, 10, 21, 3, 0);

type CompactionOverride = {
	provider?: string;
	model?: string;
	usage: PiUsage;
};

function makeUsage(u: {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	costTotal: number;
}): PiUsage {
	const cacheRead = u.cacheRead ?? 0;
	const cacheWrite = u.cacheWrite ?? 0;
	return {
		input: u.input,
		output: u.output,
		cacheRead,
		cacheWrite,
		totalTokens: u.input + u.output + cacheRead + cacheWrite,
		cost: {
			input: u.costTotal,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: u.costTotal,
		},
	};
}

/**
 * Open a bot harness over a faux provider where generation replies get `genCost` via `afterResponse` (matching
 * `test/usage.test.ts`) and `models.completeSimple` (used by `CompactionTask`) returns explicit provider usage/cost.
 */
async function openPricedBot(
	dataDir: string,
	options: {
		provider?: string;
		modelId?: string;
		responses: AssistantMessage[];
		genCost: () => number;
		compactionOverrides: CompactionOverride[];
	},
) {
	const provider = options.provider ?? "test-faux";
	const modelId = options.modelId ?? "test-faux-1";
	const faux = fauxProvider({ provider, models: [{ id: modelId }] });
	faux.setResponses(options.responses);
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);

	// Intercept `completeSimple` (how `CompactionTask` calls the provider) to inject realistic token/cost usage,
	// since `fauxProvider` always zeroes `cost` and zeroes `input` on cached prompts.
	let compactIdx = 0;
	const origCompleteSimple = models.completeSimple.bind(models);
	models.completeSimple = async (model, context, streamOptions) => {
		const msg = await origCompleteSimple(model, context, streamOptions);
		const override = options.compactionOverrides[compactIdx++];
		if (override) {
			if (override.provider) msg.provider = override.provider;
			if (override.model) msg.model = override.model;
			msg.usage = override.usage;
		}
		return msg;
	};

	const pricing = defineExtension({
		name: "test-pricing",
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message) => {
					message.usage.cost.total = options.genCost();
				},
			}),
		],
	});

	return openBotHarness({
		dataDir,
		models,
		sandbox: false,
		now: () => SAT_10,
		extraExtensions: [pricing],
		beforeResume: async (opened) => {
			await opened.harness.commit(
				(tx) => configure(tx, opened.root.id, { compaction: { enabled: false } }),
				ctx,
			);
		},
	});
}

async function seedLongTurns(
	bot: Awaited<ReturnType<typeof openPricedBot>>,
	turns: number,
	charsPerMessage = 24_000,
): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		const text = `turn ${i}: ${"word ".repeat(Math.floor(charsPerMessage / 5))}`;
		await bot.root.submit({ type: "input", ...(await userInput(bot, text, "pi")) }, ctx);
		await bot.root.waitForIdle(ctx);
	}
}

test("compaction usage is recorded once with exact tokens, cost, and slash-containing model ID without double-counting generation", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-compact-usage-"));
	try {
		const bot = await openPricedBot(dir, {
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-4",
			responses: [
				...Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(`Reply ${i}`)),
				fauxAssistantMessage("Summary of the 6 turns."),
			],
			genCost: () => 0.1,
			compactionOverrides: [
				{
					provider: "openrouter",
					model: "anthropic/claude-sonnet-4",
					usage: makeUsage({
						input: 3000,
						output: 400,
						cacheRead: 200,
						cacheWrite: 100,
						costTotal: 0.45,
					}),
				},
			],
		});
		try {
			await bot.setOwnerTimezone(HCM);
			await seedLongTurns(bot, 6);

			const beforeReport = await bot.usage.report();
			assert.equal(beforeReport.total.calls, 6);
			assert.ok(Math.abs(beforeReport.total.cost - 0.6) < 1e-9);

			await bot.root.compact(undefined, ctx);
			await bot.root.waitForIdle(ctx);
			const view = await bot.root.context(ctx);
			assert.ok(view.head && CompactionEntry.is(view.head), "compaction should commit a summary");

			// `report()` drains pending compaction ledger writes before reading.
			const afterReport = await bot.usage.report();
			assert.equal(afterReport.total.calls, 7, "6 generation turns + 1 compaction call");
			assert.equal(afterReport.total.input - beforeReport.total.input, 3000);
			assert.equal(afterReport.total.output - beforeReport.total.output, 400);
			assert.equal(afterReport.total.cacheRead - beforeReport.total.cacheRead, 200);
			assert.equal(afterReport.total.cacheWrite - beforeReport.total.cacheWrite, 100);
			assert.ok(Math.abs(afterReport.total.cost - 1.05) < 1e-9);

			const modelRow = afterReport.byModel.find(
				(m) => m.provider === "openrouter" && m.model === "anthropic/claude-sonnet-4",
			);
			assert.ok(modelRow, "slash-containing model ID must be preserved intact");
			assert.equal(modelRow.calls, 7);
			assert.ok(Math.abs(modelRow.cost - 1.05) < 1e-9);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("compaction spend triggers 80% monthly warning and enforces monthly hard spend limit", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-compact-limit-"));
	try {
		let turnCount = 0;
		const bot = await openPricedBot(dir, {
			responses: [
				...Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(`Reply ${i}`)),
				fauxAssistantMessage("Summary 1."),
				...Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(`More ${i}`)),
				fauxAssistantMessage("Summary 2."),
			],
			// First 6 turns × $0.10 = $0.60; next 6 turns × $0.01 = $0.06.
			genCost: () => (turnCount++ < 6 ? 0.1 : 0.01),
			compactionOverrides: [
				// Compaction #1 costs $0.25 -> total $0.85 (>= 80% warning, < $1.00 limit)
				{ usage: makeUsage({ input: 1000, output: 200, costTotal: 0.25 }) },
				// Compaction #2 costs $0.20 -> total $1.11 (>= $1.00 hard limit)
				{ usage: makeUsage({ input: 1000, output: 200, costTotal: 0.2 }) },
			],
		});
		try {
			await bot.setOwnerTimezone(HCM);
			await bot.usage.setLimit(1.0);

			await seedLongTurns(bot, 6);
			assert.equal((await bot.usage.limit()).warned, false);
			assert.equal(await bot.usage.blocks(bot.root.id), false);

			await bot.root.compact(undefined, ctx);
			await bot.root.waitForIdle(ctx);
			const midLimit = await bot.usage.limit();
			assert.equal(midLimit.warned, true);
			assert.equal(midLimit.reached, false);
			assert.ok(Math.abs(midLimit.spent - 0.85) < 1e-9);

			const entries = await bot.harness.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 100),
				ctx,
			);
			assert.ok(
				entries.items.some((e) => e.kind === MONTHLY_WARNING_ENTRY_KIND),
				"compaction crossing 80% should write monthly warning entry",
			);

			await seedLongTurns(bot, 6);
			await bot.root.compact(undefined, ctx);
			await bot.root.waitForIdle(ctx);

			const endLimit = await bot.usage.limit();
			assert.equal(endLimit.reached, true);
			assert.ok(Math.abs(endLimit.spent - 1.11) < 1e-9);
			assert.equal(await bot.usage.blocks(bot.root.id), true);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restart durability: reopening over the same SQLite file does not double-count UsageDoc and records post-restart compaction delta", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-compact-restart-"));
	try {
		const first = await openPricedBot(dir, {
			responses: [
				...Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(`Session1 ${i}`)),
				fauxAssistantMessage("Session 1 summary."),
			],
			genCost: () => 0.1,
			compactionOverrides: [{ usage: makeUsage({ input: 2000, output: 300, costTotal: 0.3 }) }],
		});
		let inputAfterFirst = 0;
		let outputAfterFirst = 0;
		try {
			await first.setOwnerTimezone(HCM);
			await seedLongTurns(first, 6);
			await first.root.compact(undefined, ctx);
			await first.root.waitForIdle(ctx);
			const r1 = await first.usage.report();
			assert.equal(r1.total.calls, 7);
			assert.ok(Math.abs(r1.total.cost - 0.9) < 1e-9);
			inputAfterFirst = r1.total.input;
			outputAfterFirst = r1.total.output;
		} finally {
			await first.close();
		}

		const second = await openPricedBot(dir, {
			responses: [
				...Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(`Session2 ${i}`)),
				fauxAssistantMessage("Session 2 summary."),
			],
			genCost: () => 0.05,
			compactionOverrides: [{ usage: makeUsage({ input: 1500, output: 250, costTotal: 0.2 }) }],
		});
		try {
			const onReopen = await second.usage.report();
			assert.equal(onReopen.total.calls, 7, "reopen must not double-count prior usage");
			assert.ok(Math.abs(onReopen.total.cost - 0.9) < 1e-9);

			await seedLongTurns(second, 6);
			const beforeSecondCompact = await second.usage.report();
			assert.equal(beforeSecondCompact.total.calls, 13);

			await second.root.compact(undefined, ctx);
			await second.root.waitForIdle(ctx);

			const afterSecondCompact = await second.usage.report();
			assert.equal(afterSecondCompact.total.calls, 14);
			assert.equal(afterSecondCompact.total.input - beforeSecondCompact.total.input, 1500);
			assert.equal(afterSecondCompact.total.output - beforeSecondCompact.total.output, 250);
			assert.ok(afterSecondCompact.total.input > inputAfterFirst);
			assert.ok(afterSecondCompact.total.output > outputAfterFirst);
			assert.ok(Math.abs(afterSecondCompact.total.cost - 1.4) < 1e-9);
		} finally {
			await second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
