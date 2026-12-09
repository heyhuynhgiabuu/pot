// Usage & Billing (usage.ts, usage-ledger.ts): every model call is recorded with day, bot, provider, model, source and
// billing; the monthly spend limit for API keys stops chat and routine work (decision D3, hard stop) and starts again
// on the 1st of the owner's month; the ledger and the limit survive a restart. Faux provider, a controllable clock.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { createBot, ensureRoomConversation } from "../src/core/bots.ts";
import { JobMetaDoc } from "../src/core/job-store.ts";
import { readRoutine } from "../src/core/routine-store.ts";
import { routineJitterMs } from "../src/core/routines.ts";
import { messageText } from "../src/core/text.ts";
import {
	buildReport,
	CACHE_MISS_MIN_PROMPT_TOKENS,
	cacheShare,
	isCacheMiss,
	MONTHLY_WARNING_ENTRY_KIND,
	SPEND_LIMIT_ENTRY_KIND,
	SPEND_LIMIT_NOTE,
	WEEKLY_LIMIT_ENTRY_KIND,
	WEEKLY_LIMIT_NOTE,
	WEEKLY_WARNING_ENTRY_KIND,
} from "../src/core/usage.ts";
import {
	addDays,
	nextMonthStart,
	nextWeekStart,
	UsageLedger,
	weekStart,
} from "../src/core/usage-ledger.ts";
import { submitApi } from "../src/web/api.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";
import { openRoomsBot } from "./helpers/rooms-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

const HCM = "Asia/Ho_Chi_Minh"; // +07, no daylight saving
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
/** Sat 21 Nov 2026, 10:00 in Ho Chi Minh. */
const SAT_10 = utc(2026, 11, 21, 3, 0);

class Clock {
	t: number;
	constructor(t: number) {
		this.t = t;
	}
	now = () => this.t;
}

/**
 * The faux provider reports $0 for every answer: this hook (installed before usage's own) gives each answer the price
 * the script names, as a real provider's `usage.cost.total` would.
 */
function pricing(script: Script) {
	return defineExtension({
		name: "test-pricing",
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message) => {
					message.usage.cost.total = script.cost(message);
				},
			}),
		],
	});
}

type Script = {
	requests: string[];
	reply: (text: string) => AssistantMessage;
	cost: (message: AssistantMessage) => number;
};

async function withBot(
	run: (env: {
		bot: Bot;
		clock: Clock;
		script: Script;
		dataDir: string;
		reopen: () => Promise<Bot>;
	}) => Promise<void>,
	start = SAT_10,
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-usage-"));
	const clock = new Clock(start);
	const script: Script = {
		requests: [],
		reply: (text) => fauxAssistantMessage(`answer to ${text}`),
		cost: () => 0.25,
	};
	const open = async () => {
		const bot = await openFauxBot(dataDir, { now: clock.now, extensions: [pricing(script)] });
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			script.requests.push(last?.role === "toolResult" ? `tool:${text}` : text);
			return script.reply(last?.role === "toolResult" ? `tool:${text}` : text);
		};
		bot.faux.setResponses(Array.from({ length: 200 }, () => step));
		return bot;
	};
	let bot = await open();
	try {
		await bot.setOwnerTimezone(HCM);
		await run({
			get bot() {
				return bot;
			},
			clock,
			script,
			dataDir,
			reopen: async () => {
				await bot.close();
				bot = await open();
				return bot;
			},
		});
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

let counter = 0;
const say = (bot: Bot, content: string) =>
	bot.root
		.submit({ type: "input", content, requestId: `usage-test:${++counter}` }, ctx)
		.then((submission) => submission.wait(ctx));

async function entries(bot: Bot, conversationId: ConversationId = bot.root.id) {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId, order: "ascending" }, 500, undefined),
		ctx,
	);
	return page.items;
}

const usageFiles = (dataDir: string) => readdirSync(path.join(dataDir, "state", "usage")).sort();

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────

test("accounting: a chat call is stored with the owner's day, bot, provider, model, source chat and billing api", async () => {
	await withBot(async ({ bot, dataDir }) => {
		assert.equal((await say(bot, "hello")).status, "done");
		const records = bot.usage.ledger().records("2026-11-01", "2026-11-30");
		assert.equal(records.length, 1);
		const tokens = records[0] as NonNullable<(typeof records)[0]>;
		assert.ok(
			tokens.output > 0 && tokens.input + tokens.cacheWrite + tokens.cacheRead > 0,
			"tokens kept",
		);
		assert.deepEqual(
			{ ...records[0], input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			{
				day: "2026-11-21",
				bot: "pi",
				provider: FAUX_PROVIDER,
				model: FAUX_MODEL_ID,
				source: "chat",
				billing: "api",
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0.25,
				calls: 1,
			},
		);
		assert.deepEqual(usageFiles(dataDir), ["2026-11.jsonl"]);
		const report = await bot.usage.report();
		assert.equal(report.from, "2026-11-16");
		assert.equal(report.to, "2026-11-22");
		assert.equal(report.total.cost, 0.25);
		assert.equal(report.apiCost, 0.25);
		assert.deepEqual(
			report.byBot.map((row) => [row.slug, row.cost, row.calls]),
			[["pi", 0.25, 1]],
		);
		assert.equal(report.days.find((day) => day.day === "2026-11-21")?.cost, 0.25);
		assert.equal(report.bySource.chat.calls, 1);
	});
});

test("accounting: explicit attribution wins over job metadata, while implicit calls remain job", async () => {
	await withBot(async ({ bot }) => {
		await bot.harness.commit(async (tx) => {
			const meta = await tx.doc(JobMetaDoc, bot.root.id);
			meta.jobId = "j1";
			meta.parentConversation = bot.root.id;
		}, ctx);
		const message = fauxAssistantMessage("auxiliary response");
		message.usage.cost.total = 0.5;
		await bot.usage.record(message, {
			conversationId: bot.root.id,
			snapshot: bot.harness.snapshot.bind(bot.harness),
			snapshotAsOf: bot.harness.snapshotAsOf.bind(bot.harness),
			source: "helper",
		});
		assert.equal((await say(bot, "ordinary job call")).status, "done");
		assert.deepEqual(
			bot.usage
				.ledger()
				.records("2026-11-21", "2026-11-21")
				.map((record) => record.source),
			["helper", "job"],
		);
	});
});

test("accounting: a routine run's calls are source job", async () => {
	await withBot(async ({ bot, clock }) => {
		const created = await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{
						name: "Digest",
						prompt: "Sum up.",
						schedule: { kind: "daily", time: "11:00" },
					} as never,
					clock.t,
					0,
				),
			ctx,
		);
		await bot.routines.cancel(created.cancel);
		clock.t = utc(2026, 11, 21, 4, 0) + routineJitterMs(bot.root.id, "r1");
		bot.harness.resume();
		await until(
			async () => ((await readRoutine(bot.harness, bot.root.id, "r1"))?.lastRuns.length ?? 0) === 1,
			5000,
			"routine run recorded",
		);
		const records = bot.usage.ledger().records("2026-11-21", "2026-11-21");
		assert.deepEqual(
			records.map((r) => r.source),
			["job"],
		);
	});
});

test("report: groups by bot, model and billing; a subscription's tokens are a plan row and never API spend; $0 with tokens = cost unknown", () => {
	const base = {
		day: "2026-11-17",
		bot: "pi",
		provider: "anthropic",
		model: "claude",
		source: "chat" as const,
		billing: "api" as const,
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 1,
		calls: 1,
	};
	const limit = {
		monthlyUsd: null,
		spent: 0,
		month: "2026-11",
		resetsOn: "2026-12-01",
		warned: false,
		reached: false,
	};
	const report = buildReport(
		[
			base,
			{ ...base, bot: "scout", cost: 2, source: "routine" },
			{ ...base, provider: "openai-codex", model: "gpt", billing: "plan", cost: 0.5 },
			{ ...base, provider: "local", model: "free", cost: 0 },
		],
		{ timezone: HCM, from: "2026-11-16", to: "2026-11-22", today: "2026-11-21", limit },
	);
	assert.equal(report.total.cost, 3.5);
	assert.equal(report.apiCost, 3, "plan calls do not count toward API spend");
	assert.deepEqual(
		report.byBot.map((row) => [row.slug, row.cost]),
		[
			["scout", 2],
			["pi", 1.5],
		],
	);
	assert.deepEqual(
		report.plans.map((row) => [row.provider, row.tokens]),
		[["openai-codex", 15]],
	);
	const free = report.byModel.find((row) => row.model === "free");
	assert.equal(free?.costKnown, false);
	assert.equal(report.byModel.find((row) => row.model === "claude")?.costKnown, true);
	assert.equal(report.bySource.routine.cost, 2);
	const day = report.days[1];
	assert.ok(day);
	assert.deepEqual(day.bySource.chat, { cost: 1.5, tokens: 45 });
	assert.deepEqual(day.bySource.routine, { cost: 2, tokens: 15 });
	assert.deepEqual(day.byBot.pi, { cost: 1.5, tokens: 45 });
	assert.equal(Object.getPrototypeOf(day.byBot), null);
	assert.equal(
		Object.values(day.byBot).reduce((n, row) => n + row.tokens, 0),
		day.tokens,
	);
	assert.equal(
		Object.values(day.bySource).reduce((n, row) => n + row.cost, 0),
		day.cost,
	);
	assert.equal(report.days[0]?.tokens, 0);
	const odd = buildReport([{ ...base, bot: "__proto__" }], {
		timezone: HCM,
		from: "2026-11-16",
		to: "2026-11-22",
		today: "2026-11-21",
		limit,
	});
	assert.deepEqual(Object.entries(odd.days[1]?.byBot ?? {}), [
		["__proto__", { cost: 1, tokens: 15 }],
	]);
});

test("cache share: cacheRead / (input + cacheRead + cacheWrite), with no prompt at all reading as 0", () => {
	assert.equal(cacheShare({ input: 100, cacheRead: 900, cacheWrite: 0 }), 0.9);
	assert.equal(cacheShare({ input: 0, cacheRead: 900, cacheWrite: 100 }), 0.9);
	assert.equal(
		cacheShare({ input: 0, cacheRead: 0, cacheWrite: 7206 }),
		0,
		"a cold prompt caches nothing",
	);
	assert.equal(cacheShare({ input: 0, cacheRead: 0, cacheWrite: 0 }), 0, "no prompt, no share");
	assert.equal(cacheShare({ input: 10, cacheRead: 0, cacheWrite: 0 }), 0);
});

test("cache miss: a prompt of at least 2048 tokens with less than half read from the cache; a small cold call is not a miss", () => {
	assert.equal(CACHE_MISS_MIN_PROMPT_TOKENS, 2048);
	// The prompt is input + cacheRead + cacheWrite, so a cold 2000-token call is under the floor and is not a miss.
	assert.equal(isCacheMiss({ input: 2000, cacheRead: 0, cacheWrite: 0 }), false, "2000 < 2048");
	assert.equal(isCacheMiss({ input: 2048, cacheRead: 0, cacheWrite: 0 }), true);
	assert.equal(
		isCacheMiss({ input: 0, cacheRead: 2048, cacheWrite: 0 }),
		false,
		"all of 2048 read",
	);
	// The exact half edge: prompt 2048 = input 1024 + cacheRead 1024, so cacheRead * 2 === prompt. The rule is
	// `cacheRead * 2 < prompt`, which is false there: exactly half read is NOT a miss. One token less read is.
	assert.equal(
		isCacheMiss({ input: 1024, cacheRead: 1024, cacheWrite: 0 }),
		false,
		"exactly half read is not a miss: `<` stops at the edge",
	);
	assert.equal(
		isCacheMiss({ input: 1025, cacheRead: 1024, cacheWrite: 0 }),
		true,
		"one token less read than half is a miss",
	);
	// The floor edge with the same half rule on both sides: prompt 2047 (under the floor) is no miss, prompt 2048 is.
	assert.equal(
		isCacheMiss({ input: 1024, cacheRead: 1023, cacheWrite: 0 }),
		false,
		"prompt 2047 is under the floor, whatever its share",
	);
	assert.equal(
		isCacheMiss({ input: 1025, cacheRead: 1023, cacheWrite: 0 }),
		true,
		"prompt 2048, one token under half, is a miss",
	);
	assert.equal(isCacheMiss({ input: 100, cacheRead: 900, cacheWrite: 0 }), false, "90% read");
	assert.equal(isCacheMiss({ input: 0, cacheRead: 0, cacheWrite: 7206 }), true, "a cold 7k prompt");
	assert.equal(isCacheMiss({ input: 0, cacheRead: 0, cacheWrite: 0 }), false);
});

test("report: the share and the misses of each bot, model and source come from the ledger's own numbers", () => {
	const base = {
		day: "2026-11-17",
		bot: "pi",
		provider: "anthropic",
		model: "claude",
		source: "chat" as const,
		billing: "api" as const,
		input: 100,
		output: 5,
		cacheRead: 900,
		cacheWrite: 0,
		cost: 1,
		calls: 1,
	};
	const limit = {
		monthlyUsd: null,
		spent: 0,
		month: "2026-11",
		resetsOn: "2026-12-01",
		warned: false,
		reached: false,
	};
	const report = buildReport(
		[
			base, // 0.9 share, not a miss
			{ ...base, input: 2100, cacheRead: 0, output: 0, source: "routine" }, // a miss
			{ ...base, bot: "scout", input: 10, cacheRead: 0, output: 0 }, // below the floor: no miss
		],
		{ timezone: HCM, from: "2026-11-16", to: "2026-11-22", today: "2026-11-21", limit },
	);
	assert.equal(report.total.cacheRead, 900);
	assert.equal(report.total.input, 2210);
	assert.equal(report.total.cacheMisses, 1, "one call of the three missed");
	assert.equal(
		report.total.cacheShare,
		cacheShare({
			input: report.total.input,
			cacheRead: report.total.cacheRead,
			cacheWrite: report.total.cacheWrite,
		}),
		"the week's share is its own tokens' ratio",
	);
	assert.equal(report.byBot.find((row) => row.slug === "pi")?.cacheMisses, 1);
	assert.equal(report.byBot.find((row) => row.slug === "scout")?.cacheMisses, 0);
	assert.equal(report.bySource.chat.cacheMisses, 0, "the 90% chat call is not a miss");
	assert.equal(report.bySource.routine.cacheMisses, 1);
	assert.equal(report.byModel[0]?.cacheMisses, 1);
	// A group's share is filled in on the finished group, never summed across groups.
	const pi = report.byBot.find((row) => row.slug === "pi");
	assert.equal(
		pi?.cacheShare,
		cacheShare({
			input: pi?.input ?? 0,
			cacheRead: pi?.cacheRead ?? 0,
			cacheWrite: pi?.cacheWrite ?? 0,
		}),
	);
	assert.equal(pi?.bySource.chat.cacheShare, 0.9);
	assert.equal(pi?.bySource.routine.cacheShare, 0);
	assert.equal(
		report.days.reduce((n, day) => n + day.tokens, 0),
		report.total.tokens,
		"days carry tokens as before; the share and the misses are not summed per day",
	);
});

test("report: an empty week has a 0 share and no misses; a record with no prompt counts as no miss", () => {
	const limit = {
		monthlyUsd: null,
		spent: 0,
		month: "2026-11",
		resetsOn: "2026-12-01",
		warned: false,
		reached: false,
	};
	const empty = buildReport([], {
		timezone: HCM,
		from: "2026-11-16",
		to: "2026-11-22",
		today: "2026-11-21",
		limit,
	});
	assert.equal(empty.total.cacheMisses, 0);
	assert.equal(empty.total.cacheShare, 0);
	assert.equal(empty.bySource.chat.cacheShare, 0);
	assert.equal(empty.byBot.length, 0);
});

test("report: a folded past month's group counts as one miss when its sum missed, not as many", () => {
	const record = {
		day: "2026-10-02",
		bot: "pi",
		provider: "anthropic",
		model: "claude",
		source: "chat" as const,
		billing: "api" as const,
		input: 8000,
		output: 20,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0.5,
		calls: 7,
	};
	const report = buildReport([record], {
		timezone: HCM,
		from: "2026-11-16",
		to: "2026-11-22",
		today: "2026-11-21",
		limit: {
			monthlyUsd: null,
			spent: 0,
			month: "2026-11",
			resetsOn: "2026-12-01",
			warned: false,
			reached: false,
		},
	});
	assert.equal(report.total.calls, 7);
	assert.equal(
		report.total.cacheMisses,
		1,
		"one folded group, one miss: its per-call numbers are gone",
	);
});

test("cap (chat): once the limit is reached a running turn finishes its step, then stops before the next request; the chat gets one card; a new message is refused", async () => {
	await withBot(async ({ bot, script }) => {
		await bot.usage.setLimit(1);
		// The first step costs $1.20 and calls a tool; the step after it would be the next model request.
		script.reply = (text) =>
			text.startsWith("tool:")
				? fauxAssistantMessage("never sent")
				: fauxAssistantMessage([fauxToolCall("slow", { ms: "10" })], { stopReason: "toolUse" });
		script.cost = () => 1.2;
		const settled = await say(bot, "big job");
		assert.notEqual(settled.status, "done", "the run did not answer");
		assert.deepEqual(script.requests, ["big job"], "no request after the limit was reached");
		const all = await entries(bot);
		assert.ok(
			all.some((entry) => entry.kind === "tool-result" || entry.model?.[0]?.role === "toolResult"),
			"the step's tool call ran",
		);
		await until(async () =>
			(await entries(bot)).some((entry) => entry.kind === SPEND_LIMIT_ENTRY_KIND),
		);
		const state = await bot.usage.limit();
		assert.equal(state.reached, true);
		assert.equal(state.spent, 1.2);
		assert.equal(await bot.usage.blocks(bot.root.id), true);

		await assert.rejects(
			submitApi(bot, "pi", { text: "one more", requestId: "r-1" }, "message"),
			(error: Error & { status?: number }) =>
				error.status === 409 && /spend limit/.test(error.message),
		);
		assert.deepEqual(script.requests, ["big job"], "the refused message reached no model");
		const cards = (await entries(bot)).filter((entry) => entry.kind === SPEND_LIMIT_ENTRY_KIND);
		assert.equal(cards.length, 1, "one card per month and limit");
		assert.deepEqual(
			{ ...(cards[0]?.data as object), at: 0 },
			{ at: 0, limitUsd: 1, spent: 1.2, resetsOn: "2026-12-01" },
		);

		// Raising the limit lets work start again.
		await bot.usage.setLimit(10);
		script.reply = (text) => fauxAssistantMessage(`ok ${text}`);
		script.cost = () => 0.1;
		await submitApi(bot, "pi", { text: "after raise", requestId: "r-2" }, "message");
		await until(
			async () =>
				script.requests.includes("after raise") ||
				script.requests.some((r) => r.includes("after raise")),
		);
	});
});

test("cap (routine): a fire while the limit holds is recorded skipped with the note, nothing is delivered, the next fire is scheduled", async () => {
	await withBot(async ({ bot, clock, script }) => {
		const created = await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{
						name: "Digest",
						prompt: "Sum up.",
						schedule: { kind: "daily", time: "11:00" },
					} as never,
					clock.t,
					0,
				),
			ctx,
		);
		await bot.routines.cancel(created.cancel);
		script.cost = () => 2;
		assert.equal((await say(bot, "spend")).status, "done");
		await bot.usage.setLimit(1);
		script.requests.length = 0;
		clock.t = utc(2026, 11, 21, 4, 0) + routineJitterMs(bot.root.id, "r1");
		bot.harness.resume();
		await until(
			async () => ((await readRoutine(bot.harness, bot.root.id, "r1"))?.lastRuns.length ?? 0) === 1,
			5000,
			"skipped run recorded",
		);
		const routine = await readRoutine(bot.harness, bot.root.id, "r1");
		assert.equal(routine?.lastRuns[0]?.status, "skipped");
		assert.equal(routine?.lastRuns[0]?.note, SPEND_LIMIT_NOTE);
		assert.equal(routine?.consecutiveFailures, 0);
		assert.equal(routine?.enabled, true);
		assert.equal(
			routine?.pending?.at,
			utc(2026, 11, 22, 4, 0) + routineJitterMs(bot.root.id, "r1"),
			"tomorrow's run is scheduled",
		);
		assert.deepEqual(script.requests, [], "no model call");
	});
});

test("cap: ten $0.10 calls reach a $1 limit (no float rounding gap); an amount that rounds to $0.00 is refused", async () => {
	await withBot(async ({ bot }) => {
		for (let i = 0; i < 10; i++)
			bot.usage.ledger().append({
				day: "2026-11-21",
				bot: "pi",
				provider: FAUX_PROVIDER,
				model: FAUX_MODEL_ID,
				source: "chat",
				billing: "api",
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0.1,
				calls: 1,
			});
		await bot.usage.setLimit(1);
		assert.equal((await bot.usage.limit()).reached, true);
		await assert.rejects(bot.usage.setLimit(0.001), /at least \$0\.01/);
		assert.equal((await bot.usage.limit()).monthlyUsd, 1, "the refused amount changed nothing");
	});
});

test("reset boundary: the limit counts the owner's month and starts again at 00:00 on the 1st there", async () => {
	// Mon 30 Nov 2026, 23:30 in Ho Chi Minh = 16:30Z; the new month starts at 17:00Z.
	await withBot(
		async ({ bot, clock, script, dataDir, reopen }) => {
			script.cost = () => 3;
			assert.equal((await say(bot, "late in November")).status, "done");
			await bot.usage.setLimit(2);
			assert.equal((await bot.usage.limit()).reached, true);
			assert.equal((await bot.usage.limit()).resetsOn, "2026-12-01");
			clock.t = utc(2026, 11, 30, 16, 59);
			assert.equal((await bot.usage.limit()).reached, true, "one minute before midnight there");
			clock.t = utc(2026, 11, 30, 17, 0);
			const december = await bot.usage.limit();
			assert.equal(december.month, "2026-12");
			assert.equal(december.spent, 0);
			assert.equal(december.reached, false);
			assert.equal(december.resetsOn, "2027-01-01");
			assert.equal(await bot.usage.blocks(bot.root.id), false);
			// The first call of December goes into December's file; November is folded at the next open.
			assert.equal((await say(bot, "first of December")).status, "done");
			assert.deepEqual(usageFiles(dataDir), ["2026-11.jsonl", "2026-12.jsonl"]);
			await reopen();
		},
		utc(2026, 11, 30, 16, 30),
	);
});

test("persistence: calls and the limit survive a restart; a finished month is folded to one line per group; a torn line is skipped", async () => {
	await withBot(async ({ bot, clock, dataDir, reopen }) => {
		await say(bot, "one");
		await say(bot, "two");
		await bot.usage.setLimit(5);
		const file = path.join(dataDir, "state", "usage", "2026-11.jsonl");
		assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2, "one line per call");
		appendFileSync(file, '{"d":"2026-11-2'); // a crash in the middle of a write
		let reopened = await reopen();
		assert.equal((await reopened.usage.limit()).monthlyUsd, 5);
		assert.equal((await reopened.usage.limit()).spent, 0.5);
		clock.t = utc(2026, 12, 2, 3, 0);
		reopened = await reopen();
		const lines = readFileSync(file, "utf8").trim().split("\n");
		assert.equal(lines.length, 1, "November is folded");
		assert.equal(JSON.parse(lines[0] as string).n, 2);
		const november = reopened.usage.ledger().records("2026-11-01", "2026-11-30");
		assert.equal(november[0]?.cost, 0.5);
		assert.equal(november[0]?.calls, 2);
		assert.equal((await reopened.usage.limit()).spent, 0, "December starts from zero");
	});
});

test("ledger helpers: weeks start on Monday, months roll over, day arithmetic crosses years", () => {
	assert.equal(weekStart("2026-11-21"), "2026-11-16");
	assert.equal(weekStart("2026-11-16"), "2026-11-16");
	assert.equal(weekStart("2026-11-22"), "2026-11-16");
	assert.equal(nextMonthStart("2026-12"), "2027-01-01");
	assert.equal(addDays("2026-12-31", 1), "2027-01-01");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ledger-"));
	try {
		const ledger = new UsageLedger(dir, "2026-11");
		ledger.append({
			day: "2026-11-02",
			bot: "pi",
			provider: "p",
			model: "m",
			source: "chat",
			billing: "plan",
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 9,
			calls: 1,
		});
		assert.equal(ledger.apiSpend("2026-11"), 0, "a subscription call is not API spend");
		// A torn last line (a crash mid-write): the next call starts on its own line, so only the torn one is lost.
		appendFileSync(path.join(dir, "2026-11.jsonl"), '{"d":"2026-11-0');
		const call = ledger.records("2026-11-01", "2026-11-30")[0] as NonNullable<
			ReturnType<typeof ledger.records>[0]
		>;
		ledger.append({ ...call, source: "room", billing: "api", cost: 1 });
		assert.equal(ledger.records("2026-11-01", "2026-11-30")[1]?.source, "room");
		appendFileSync(
			path.join(dir, "2026-11.jsonl"),
			`${JSON.stringify({ d: "2026-11-01", s: "unknown" })}\n`,
		);
		assert.equal(ledger.records("2026-11-01", "2026-11-30")[2]?.source, "chat");
		assert.equal(new UsageLedger(dir, "2026-11").records("2026-11-01", "2026-11-30").length, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
test("room turns are recorded separately and survive a harness restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-usage-room-"));
	let bot = await openRoomsBot(dataDir, { now: () => SAT_10 });
	try {
		await bot.setOwnerTimezone(HCM);
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir });
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@pi hello", "usage-room");
		await until(
			async () => (await bot.usage.report()).bySource.room.calls > 0,
			5000,
			"room usage recorded",
		);
		await until(async () => !(await bot.rooms.busy(room)), 5000, "room finished");
		const before = bot.usage.ledger().records("2026-11-21", "2026-11-21");
		assert.ok(before.length > 0);
		assert.ok(before.every((row) => row.source === "room"));
		assert.ok(
			(await bot.usage.report()).byBot.find((row) => row.slug === "pi")?.bySource.room.calls,
		);
		await bot.close();
		bot = await openRoomsBot(dataDir, { now: () => SAT_10 });
		assert.deepEqual(bot.usage.ledger().records("2026-11-21", "2026-11-21"), before);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("weekly cap: off by default, isolated per bot, 80% quiet notice once per week across restart", async () => {
	await withBot(async ({ bot, script, dataDir, reopen }) => {
		const initial = await bot.usage.botLimit("pi");
		assert.equal(initial.weeklyUsd, null);
		assert.equal(initial.warned, false);
		assert.equal(initial.reached, false);
		assert.equal(initial.week, "2026-11-16");
		assert.equal(initial.resetsOn, "2026-11-23");

		const { conversation: scout } = await createBot(bot.harness, {
			slug: "scout",
			role: "Scout.",
			dataDir,
		});
		await bot.usage.setBotLimit("pi", 1);
		// Spending by scout does not count toward pi.
		script.cost = () => 0.9;
		assert.equal(
			(
				await scout
					.submit({ type: "input", content: "scout work", requestId: "w-s1" }, ctx)
					.then((s) => s.wait(ctx))
			).status,
			"done",
		);
		assert.equal((await bot.usage.botLimit("pi")).spent, 0);
		assert.equal((await bot.usage.botLimit("pi")).warned, false);

		// Pi spends $0.80 -> reaches 80% warning once.
		script.cost = () => 0.8;
		assert.equal((await say(bot, "first call")).status, "done");
		const after80 = await bot.usage.botLimit("pi");
		assert.equal(after80.warned, true);
		assert.equal(after80.reached, false);
		let warnings = (await entries(bot)).filter((e) => e.kind === WEEKLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 1);

		// Another call under 100% does NOT emit a second warning.
		script.cost = () => 0.05;
		assert.equal((await say(bot, "second call")).status, "done");
		warnings = (await entries(bot)).filter((e) => e.kind === WEEKLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 1);

		// Restarting over the same SQLite file keeps both limit and warned state (still only 1 warning).
		const reopened = await reopen();
		const persisted = await reopened.usage.botLimit("pi");
		assert.equal(persisted.weeklyUsd, 1);
		assert.ok(Math.abs(persisted.spent - 0.85) < 1e-9);
		assert.equal(persisted.warned, true);
		script.cost = () => 0.05;
		assert.equal((await say(reopened, "third call after restart")).status, "done");
		warnings = (await entries(reopened)).filter((e) => e.kind === WEEKLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 1, "still one 80% warning per bot per week after restart");
	});
});

test("monthly 80% warning: emits once per month, survives restart without duplicating, and skips plan or >=100% jump", async () => {
	await withBot(async ({ bot, script, reopen }) => {
		await bot.usage.setLimit(1);
		assert.equal((await bot.usage.limit()).warned, false);

		// Spend $0.80 -> reaches 80% monthly warning once.
		script.cost = () => 0.8;
		assert.equal((await say(bot, "first monthly call")).status, "done");
		const after80 = await bot.usage.limit();
		assert.equal(after80.warned, true);
		assert.equal(after80.reached, false);
		let warnings = (await entries(bot)).filter((e) => e.kind === MONTHLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 1);

		// Another call under 100% does NOT emit a second monthly warning.
		script.cost = () => 0.05;
		assert.equal((await say(bot, "second monthly call")).status, "done");
		warnings = (await entries(bot)).filter((e) => e.kind === MONTHLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 1);

		// Restarting over the same SQLite file keeps warnedMonth (still only 1 warning).
		const reopened = await reopen();
		const persisted = await reopened.usage.limit();
		assert.equal(persisted.monthlyUsd, 1);
		assert.ok(Math.abs(persisted.spent - 0.85) < 1e-9);
		assert.equal(persisted.warned, true);
		script.cost = () => 0.05;
		assert.equal((await say(reopened, "third monthly call after restart")).status, "done");
		warnings = (await entries(reopened)).filter((e) => e.kind === MONTHLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 1, "still one 80% monthly warning after restart");
	});

	// Jumping straight to >= 100% does not emit the 80% warning (the limit-reached card handles it).
	await withBot(async ({ bot, script }) => {
		await bot.usage.setLimit(1);
		script.cost = () => 1.1;
		await say(bot, "over limit");
		const warnings = (await entries(bot)).filter((e) => e.kind === MONTHLY_WARNING_ENTRY_KIND);
		assert.equal(warnings.length, 0);
	});
});

test("weekly cap (chat): at 100% a running turn finishes its step then stops; one card; 409 refusal; survives restart", async () => {
	await withBot(async ({ bot, script, dataDir, reopen }) => {
		const { conversation: scout } = await createBot(bot.harness, {
			slug: "scout",
			name: "Scout",
			role: "Scout.",
			dataDir,
		});
		await bot.usage.setBotLimit("pi", 1);
		script.reply = (text) =>
			text.startsWith("tool:")
				? fauxAssistantMessage("never sent")
				: fauxAssistantMessage([fauxToolCall("slow", { ms: "10" })], { stopReason: "toolUse" });
		script.cost = () => 1.2;
		const settled = await say(bot, "big job");
		assert.notEqual(settled.status, "done");
		assert.deepEqual(script.requests, ["big job"]);
		await until(async () =>
			(await entries(bot)).some((entry) => entry.kind === WEEKLY_LIMIT_ENTRY_KIND),
		);
		assert.equal(await bot.usage.blocks(bot.root.id), true);
		assert.equal(await bot.usage.blocks(scout.id), false, "other bots are not blocked");

		// Refusal keeps no submission, writes no second card even after restart.
		await assert.rejects(
			submitApi(bot, "pi", { text: "one more", requestId: "w-r1" }, "message"),
			(error: Error & { status?: number }) =>
				error.status === 409 && /weekly spend limit/.test(error.message),
		);
		const reopened = await reopen();
		await assert.rejects(
			submitApi(reopened, "pi", { text: "after restart", requestId: "w-r2" }, "message"),
			(error: Error & { status?: number }) =>
				error.status === 409 && /weekly spend limit/.test(error.message),
		);
		const cards = (await entries(reopened)).filter((e) => e.kind === WEEKLY_LIMIT_ENTRY_KIND);
		assert.equal(cards.length, 1, "one weekly-limit card per week and limit, even across restart");
		assert.deepEqual(
			{ ...(cards[0]?.data as object), at: 0 },
			{ at: 0, bot: "pi", botName: "Pi Bot", limitUsd: 1, spent: 1.2, resetsOn: "2026-11-23" },
		);

		// Raising the limit lets work start again.
		await reopened.usage.setBotLimit("pi", 10);
		script.reply = (text) => fauxAssistantMessage(`ok ${text}`);
		script.cost = () => 0.1;
		await submitApi(reopened, "pi", { text: "after raise", requestId: "w-r3" }, "message");
		await until(async () => script.requests.some((r) => r.includes("after raise")));
	});
});

test("weekly cap (routine): a fire while the weekly limit holds is recorded skipped, nothing delivered, next fire scheduled", async () => {
	await withBot(async ({ bot, clock, script }) => {
		const created = await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{
						name: "Digest",
						prompt: "Sum up.",
						schedule: { kind: "daily", time: "11:00" },
					} as never,
					clock.t,
					0,
				),
			ctx,
		);
		await bot.routines.cancel(created.cancel);
		script.cost = () => 2;
		assert.equal((await say(bot, "spend")).status, "done");
		await bot.usage.setBotLimit("pi", 1);
		script.requests.length = 0;
		clock.t = utc(2026, 11, 21, 4, 0) + routineJitterMs(bot.root.id, "r1");
		bot.harness.resume();
		await until(
			async () => ((await readRoutine(bot.harness, bot.root.id, "r1"))?.lastRuns.length ?? 0) === 1,
			5000,
			"skipped run recorded",
		);
		const routine = await readRoutine(bot.harness, bot.root.id, "r1");
		assert.equal(routine?.lastRuns[0]?.status, "skipped");
		assert.equal(routine?.lastRuns[0]?.note, WEEKLY_LIMIT_NOTE);
		assert.equal(routine?.consecutiveFailures, 0);
		assert.equal(routine?.enabled, true);
		assert.deepEqual(script.requests, [], "no model call");
	});
});

test("weekly cap vs monthly cap: when both trip, monthly wins and writes one card", async () => {
	await withBot(async ({ bot, script }) => {
		script.cost = () => 3;
		assert.equal((await say(bot, "spend")).status, "done");
		await bot.usage.setLimit(2);
		await bot.usage.setBotLimit("pi", 1);
		assert.equal(await bot.usage.blockReason(bot.root.id), "monthly");
		assert.equal(await bot.usage.blockNote(bot.root.id), SPEND_LIMIT_NOTE);
		await assert.rejects(
			submitApi(bot, "pi", { text: "blocked", requestId: "both-1" }, "message"),
			(error: Error & { status?: number }) =>
				error.status === 409 && /monthly spend limit/.test(error.message),
		);
		const all = await entries(bot);
		assert.equal(all.filter((e) => e.kind === SPEND_LIMIT_ENTRY_KIND).length, 1);
		assert.equal(all.filter((e) => e.kind === WEEKLY_LIMIT_ENTRY_KIND).length, 0);
	});
});

test("weekly cap rollover: resets at Monday 00:00 in owner's time zone and spans month boundaries", async () => {
	// Sun 22 Nov 2026, 23:30 in Ho Chi Minh = 16:30Z; Monday starts at 17:00Z.
	await withBot(
		async ({ bot, clock, script }) => {
			script.cost = () => 2;
			assert.equal((await say(bot, "Sunday spend")).status, "done");
			await bot.usage.setBotLimit("pi", 1);
			assert.equal((await bot.usage.botLimit("pi")).reached, true);
			assert.equal((await bot.usage.botLimit("pi")).resetsOn, "2026-11-23");

			clock.t = utc(2026, 11, 22, 16, 59);
			assert.equal((await bot.usage.botLimit("pi")).reached, true, "one minute before Monday");

			clock.t = utc(2026, 11, 22, 17, 0);
			const monday = await bot.usage.botLimit("pi");
			assert.equal(monday.week, "2026-11-23");
			assert.equal(monday.spent, 0);
			assert.equal(monday.warned, false);
			assert.equal(monday.reached, false);
			assert.equal(monday.resetsOn, "2026-11-30");
			assert.equal(await bot.usage.blocks(bot.root.id), false);

			// In the new week, reaching 80% emits a new warning notice once for the new week.
			script.cost = () => 0.85;
			assert.equal((await say(bot, "Monday spend")).status, "done");
			assert.equal(
				(await entries(bot)).filter((e) => e.kind === WEEKLY_WARNING_ENTRY_KIND).length,
				1,
			);

			// Week spanning month boundary: Mon Nov 30, 2026 -> Tue Dec 1, 2026 counts Nov 30 spend,
			// even after ledger.fold("2026-11") clears and reloads across the month boundary.
			clock.t = utc(2026, 11, 30, 3, 0); // Mon 30 Nov 10:00 HCM
			script.cost = () => 0.5;
			assert.equal((await say(bot, "Nov 30 spend")).status, "done");
			// Populate the week cache before month rollover and folding.
			assert.equal((await bot.usage.botLimit("pi")).spent, 0.5);
			clock.t = utc(2026, 12, 1, 3, 0); // Tue 1 Dec 10:00 HCM
			script.cost = () => 0.6;
			assert.equal((await say(bot, "Dec 1 spend")).status, "done"); // triggers fold("2026-11") and clears cache
			const decWeek = await bot.usage.botLimit("pi");
			assert.equal(decWeek.week, "2026-11-30");
			assert.ok(Math.abs(decWeek.spent - 1.1) < 1e-9);
			assert.equal(decWeek.reached, true);
			assert.equal(nextWeekStart("2026-11-30"), "2026-12-07");
			// Calling fold explicitly invalidates the week cache; next Monday resets to 0.
			bot.usage.ledger().fold("2026-12");
			assert.ok(Math.abs((await bot.usage.botLimit("pi")).spent - 1.1) < 1e-9);
			clock.t = utc(2026, 12, 7, 3, 0); // Mon 7 Dec 10:00 HCM
			assert.equal((await bot.usage.botLimit("pi")).spent, 0);
			assert.equal((await bot.usage.botLimit("pi")).reached, false);
		},
		utc(2026, 11, 22, 16, 30),
	);
});

test("weekly cap ignores subscription (plan) calls", async () => {
	await withBot(async ({ bot }) => {
		await bot.usage.setBotLimit("pi", 1);
		bot.usage.ledger().append({
			day: "2026-11-21",
			bot: "pi",
			provider: FAUX_PROVIDER,
			model: FAUX_MODEL_ID,
			source: "chat",
			billing: "plan",
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 5,
			calls: 1,
		});
		const state = await bot.usage.botLimit("pi");
		assert.equal(state.spent, 0);
		assert.equal(state.warned, false);
		assert.equal(state.reached, false);
		assert.equal(await bot.usage.blocks(bot.root.id), false);
	});
});

test("noteLimit race: when neither limit blocks (raised/off/rolled over), noteLimit writes no $0.00 monthly card", async () => {
	await withBot(async ({ bot }) => {
		await bot.usage.setBotLimit("pi", 5);
		await bot.usage.noteLimit(bot.root.id);
		const all = await entries(bot);
		assert.equal(
			all.filter((e) => e.kind === SPEND_LIMIT_ENTRY_KIND || e.kind === WEEKLY_LIMIT_ENTRY_KIND)
				.length,
			0,
		);
	});
});

test("weekly limit card from a room conversation goes to the bot's own chat and dedups via notedKey across restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-usage-room-cap-"));
	let bot = await openRoomsBot(dataDir, { now: () => SAT_10 });
	try {
		await bot.setOwnerTimezone(HCM);
		await bot.usage.setBotLimit("pi", 1);
		bot.usage.ledger().append({
			day: "2026-11-21",
			bot: "pi",
			provider: FAUX_PROVIDER,
			model: FAUX_MODEL_ID,
			source: "room",
			billing: "api",
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 1.5,
			calls: 1,
		});
		const room = await (async () => {
			await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir });
			return bot.rooms.create({ members: ["pi", "scout"] });
		})();
		const piRecord = (await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, "pi", room.id),
			ctx,
		)) as ConversationId;
		await bot.usage.noteLimit(piRecord);
		const roomEntries = (
			await bot.harness.commit(
				(tx) => tx.scanEntries({ conversationId: piRecord, order: "ascending" }, 100, undefined),
				ctx,
			)
		).items;
		assert.equal(roomEntries.filter((e) => e.kind === WEEKLY_LIMIT_ENTRY_KIND).length, 0);
		const piEntries = (
			await bot.harness.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id, order: "ascending" }, 100, undefined),
				ctx,
			)
		).items;
		assert.equal(piEntries.filter((e) => e.kind === WEEKLY_LIMIT_ENTRY_KIND).length, 1);

		// Reopen harness and call noteLimit from the room conversation again -> notedKey dedups it.
		await bot.close();
		bot = await openRoomsBot(dataDir, { now: () => SAT_10 });
		await bot.usage.noteLimit(piRecord);
		const afterRestart = (
			await bot.harness.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id, order: "ascending" }, 100, undefined),
				ctx,
			)
		).items;
		assert.equal(afterRestart.filter((e) => e.kind === WEEKLY_LIMIT_ENTRY_KIND).length, 1);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
