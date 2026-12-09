// M3a routines core: storage, the fire task (sleep → deliver → record → reschedule), restart, the missed-run policy,
// busy/quiet/failure handling, pause/resume/update/delete, limits, the safety floor and bot deletion. Faux provider,
// sandbox off, a controllable harness clock (`openBotHarness({ now })`): "time passes" = move the clock + `resume()`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId, TaskId } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { botBySlug, createBot, deleteBot } from "../src/core/bots.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { clipAtLineBoundary } from "../src/core/jobs.ts";
import {
	getOwnerTimezone,
	listRoutines,
	MAX_ROUTINES,
	OwnerDoc,
	QUIET_SENTINEL,
	ROUTINE_PAUSED_ENTRY_KIND,
	ROUTINE_TASK_KIND,
	RoutineDoc,
	readRoutine,
} from "../src/core/routine-store.ts";
import {
	describeRoutine,
	isQuietAnswer,
	ONCE_DONE,
	ROUTINE_JITTER_CAP_MS,
	ROUTINE_QUEUE_MS,
	ROUTINE_RUN_BLOCK,
	routineInput,
	routineJitterMs,
	TEST_RUNNING,
} from "../src/core/routines.ts";
import {
	defaultTimeZone,
	describeSchedule,
	lateWindow,
	MIN_EVERY_MINUTES,
} from "../src/core/schedule.ts";
import { messageText } from "../src/core/text.ts";
import { entryDto, entryDtos, summarizeActivity } from "../src/web/dto.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

const HCM = "Asia/Ho_Chi_Minh"; // +07, no daylight saving: 07:00 local = 00:00Z
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
/** Sun 15 Nov 2026, 19:00 in Ho Chi Minh. The first weekday-07:00 firing is Mon 16 Nov 00:00Z. */
const SUNDAY_EVENING = utc(2026, 11, 15, 12, 0);
const MON_7 = utc(2026, 11, 16, 0, 0);
const R1_JITTER = routineJitterMs(1, "r1");
const R2_JITTER = routineJitterMs(1, "r2");
const R1_MON_7 = MON_7 + R1_JITTER;
const DAY = 24 * 3_600_000;
const MINUTE = 60_000;

class Clock {
	t: number;
	constructor(t: number) {
		this.t = t;
	}
	now = () => this.t;
}

type Script = {
	/** The reply to a routine input (default: some news). */
	routine: (
		content: string,
		signal: AbortSignal | undefined,
	) => AssistantMessage | Promise<AssistantMessage>;
	/** Extra replies by exact user text, before the defaults. */
	chat: Record<string, (signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>>;
};

const call = (name: string, args: Record<string, JsonValue>) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

function newScript(): Script {
	return { routine: () => fauxAssistantMessage("Here is the news."), chat: {} };
}

function install(bot: Bot, script: Script) {
	const step: FauxResponseStep = async (context, options) => {
		const last = context.messages.at(-1);
		const content = messageText(last).replace(/^Complete this job[^\n]*\n\n/, "");
		if (last?.role === "toolResult") return fauxAssistantMessage(`got: ${content}`);
		if (content.includes('[Routine "')) return script.routine(content, options?.signal);
		if (content.startsWith("[from bot")) return fauxAssistantMessage("hello from the other bot");
		const reply = script.chat[content];
		return reply ? reply(options?.signal) : fauxAssistantMessage(`no rule for: ${content}`);
	};
	bot.faux.setResponses(Array.from({ length: 200 }, () => step));
}

async function withBot(
	run: (env: {
		bot: Bot;
		clock: Clock;
		script: Script;
		dataDir: string;
		reopen: () => Promise<Bot>;
	}) => Promise<void>,
	options: { start?: number; routineRunCapMs?: number } = {},
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-routines-"));
	const clock = new Clock(options.start ?? SUNDAY_EVENING);
	const script = newScript();
	const open = async () => {
		const bot = await openFauxBot(dataDir, {
			now: clock.now,
			routineRunCapMs: options.routineRunCapMs,
		});
		install(bot, script);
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
const say = (conversation: Conversation, content: string) =>
	conversation
		.submit({ type: "input", content, requestId: `routines-test:${++counter}` }, ctx)
		.then((submission) => submission.wait(ctx));

const WEEKDAYS_7 = { kind: "weekdays", time: "07:00" };

/** Mon 16 Nov 2026, 15:00 in Ho Chi Minh (08:00Z): "tomorrow at 3" from the Sunday evening above. */
const MON_15 = utc(2026, 11, 16, 8, 0);
const ONCE_3PM = {
	name: "Call the dentist",
	prompt: "Remind the user to call the dentist.",
	schedule: { kind: "once", at: "2026-11-16T15:00" },
};

async function create(
	bot: Bot,
	clock: Clock,
	params: { name: string; prompt: string; schedule: Record<string, unknown> },
	conversationId: ConversationId = bot.root.id,
) {
	const result = await bot.harness.commit(
		(tx) => bot.routines.ops.create(tx, conversationId, params as never, clock.t, 0),
		ctx,
	);
	await bot.routines.cancel(result.cancel);
	return result;
}

const NEWS = {
	name: "Morning news",
	prompt: "Find the news and summarize it.",
	schedule: WEEKDAYS_7,
};

const get = (bot: Bot, id = "r1", conversationId: ConversationId = bot.root.id) =>
	readRoutine(bot.harness, conversationId, id);

async function task(bot: Bot, id: number) {
	const record = await bot.harness.getTask(id as unknown as TaskId, ctx);
	assert.ok(record, `task ${id} exists`);
	return record;
}

/** The routine's pending task must be (soon) sleeping until `at`: a new task is `running` for a moment first. */
async function assertSleepingUntil(bot: Bot, id: string, at: number) {
	const routine = await get(bot, id);
	assert.ok(routine?.pending, "the routine has a pending task");
	assert.equal(routine.pending.at, at, "planned time");
	const pending = routine.pending.task;
	await until(
		async () => {
			const state = (await task(bot, pending)).state;
			return state.status === "sleeping" && state.until === at;
		},
		5000,
		`task ${pending} sleeping until ${new Date(at).toISOString()}`,
	);
}

/** A task that was cancelled: terminal, outcome aborted (soon: the abort handler runs in its own invocation). */
async function assertAborted(bot: Bot, id: number) {
	await until(
		async () => {
			const state = (await task(bot, id)).state;
			return state.status === "terminal" && state.outcome.status === "aborted";
		},
		5000,
		`task ${id} aborted`,
	);
}

async function liveTasks(bot: Bot, conversationId: ConversationId = bot.root.id) {
	const page = await bot.harness.commit(
		(tx) => tx.scanTasks({ conversationId, kind: ROUTINE_TASK_KIND }, 100, undefined),
		ctx,
	);
	return page.items.filter((item) => item.state.status !== "terminal");
}

async function entries(bot: Bot, conversationId: ConversationId = bot.root.id) {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId, order: "ascending" }, 500, undefined),
		ctx,
	);
	const all = [...page.items];
	for (const job of await bot.jobs.ops.list(conversationId)) {
		if (!job.conversation) continue;
		const child = await bot.harness.commit(
			(tx) =>
				tx.scanEntries(
					{ conversationId: job.conversation as ConversationId, order: "ascending" },
					500,
					undefined,
				),
			ctx,
		);
		all.push(...child.items);
	}
	return all.sort((a, b) => Number(a.id) - Number(b.id));
}

const routineEntries = async (bot: Bot, conversationId?: ConversationId) =>
	(await entries(bot, conversationId)).filter(
		(entry) =>
			entry.conversationId !== (conversationId ?? bot.root.id) &&
			entry.model?.[0]?.role === "user" &&
			messageText(entry.model[0]).includes('[Routine "'),
	);

async function toolResultTexts(bot: Bot, conversationId?: ConversationId) {
	return (await entries(bot, conversationId))
		.filter((entry) => ToolResultEntry.is(entry))
		.map((entry) => {
			const message = entry.model?.[0];
			return {
				text: messageText(message),
				isError: message?.role === "toolResult" && message.isError,
			};
		});
}

/** Time passes: move the clock, wake what is due. */
function advanceTo(bot: Bot, clock: Clock, at: number) {
	clock.t = at;
	bot.harness.resume();
}

const runsOf = async (bot: Bot, id = "r1") => (await get(bot, id))?.lastRuns ?? [];

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────

test("create via the tool → stored, next time computed, task sleeping; restart keeps it; fire delivers once with the marker and a request id; the next one is scheduled", async () => {
	await withBot(async (env) => {
		env.script.chat.setup = () =>
			call("routine", {
				action: "create",
				name: NEWS.name,
				prompt: NEWS.prompt,
				trigger: NEWS.schedule,
			});
		assert.equal((await say(env.bot.root, "setup")).status, "done");

		// The tool read the schedule back in plain words.
		const [result] = await toolResultTexts(env.bot);
		assert.equal(result.isError, false);
		assert.match(result.text, /Every weekday at 7:00/);
		assert.match(result.text, /Mon 16 Nov, 7:00/);
		assert.match(result.text, /Asia\/Ho_Chi_Minh/);

		// Stored: a doc on the bot's conversation (the owner zone was chosen by the test's setup).
		const routine = await get(env.bot);
		assert.ok(routine);
		assert.equal(routine.name, "Morning news");
		assert.equal(routine.prompt, NEWS.prompt);
		assert.deepEqual(routine.schedule, { kind: "weekdays", time: "07:00" });
		assert.equal(routine.enabled, true);
		assert.equal(routine.createdAt, SUNDAY_EVENING);
		assert.deepEqual(routine.lastRuns, []);
		assert.equal(routine.consecutiveFailures, 0);
		assert.equal(await getOwnerTimezone(env.bot.harness), HCM);
		await assertSleepingUntil(env.bot, "r1", R1_MON_7);
		assert.equal((await liveTasks(env.bot)).length, 1);
		// A routine sleeping in the background does not make the bot busy.
		await env.bot.root.waitForIdle(ctx);

		// Restart: still exactly one task, still sleeping until the same time.
		const bot = await env.reopen();
		await assertSleepingUntil(bot, "r1", R1_MON_7);
		assert.equal((await liveTasks(bot)).length, 1);

		// Not yet due: nothing happens.
		advanceTo(bot, env.clock, MON_7 - MINUTE);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(await runsOf(bot), []);

		// Due: the prompt is delivered as an input from the routine, once.
		const oldTask = (await get(bot))?.pending?.task ?? 0;
		advanceTo(bot, env.clock, R1_MON_7);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the first run");
		const [run] = await runsOf(bot);
		assert.equal(run.status, "done");
		assert.equal(run.at, R1_MON_7);
		assert.match(run.note, /Here is the news/);

		const marked = await routineEntries(bot);
		assert.equal(marked.length, 1);
		const [job] = await bot.jobs.ops.list(bot.root.id);
		assert.equal(job.kind, "routine");
		assert.equal(job.routineId, "r1");
		assert.equal(job.source, `routine:r1:${R1_MON_7}`);
		const input = messageText(marked[0].model?.[0]);
		assert.match(input, /\[Routine "Morning news": scheduled run at 7:00\]/);
		assert.ok(input.includes(NEWS.prompt));
		assert.ok(input.includes(QUIET_SENTINEL));
		// Idempotent request id: routine:<routineId>:<fireTime>.
		const submission = await bot.harness.commit(
			(tx) => tx.submissionByRequest(job.conversation as ConversationId, `job:${job.id}:step:0`),
			ctx,
		);
		assert.equal(submission?.status, "done");

		// The next firing (Tue 07:00 local) is scheduled by a new task; the fired one is finished.
		await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
		assert.equal((await liveTasks(bot)).length, 1);
		const finished = await task(bot, oldTask);
		assert.equal(finished.state.status, "terminal");
		assert.notEqual((await get(bot))?.pending?.task, oldTask);
	});
});

test("skip policy runs within the late window, then skips missed times and schedules from the wake", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, NEWS);
		await bot.harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).missedPolicy = "skip";
		}, ctx);
		// Before the job admission deadline: the late fire still runs once.
		advanceTo(bot, clock, MON_7 + 29 * MINUTE);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "late-but-ok run");
		assert.equal((await runsOf(bot))[0].status, "done");
		await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY); // counted from the planned time, not from the late wake-up

		// Two days pass while the computer sleeps: ONE skipped record, no backfill, next time from now.
		const wake = MON_7 + DAY + 2 * DAY + 3 * 3_600_000; // Thu 03:00Z = Thu 10:00 local, long past Tue's 07:00
		advanceTo(bot, clock, wake);
		await until(async () => (await runsOf(bot)).length === 2, 5000, "skipped record");
		const skipped = (await runsOf(bot))[1];
		assert.equal(skipped.status, "skipped");
		assert.match(skipped.note, /skipped by its missed-run setting/);
		assert.equal((await routineEntries(bot)).length, 1, "nothing was delivered for the missed run");
		await assertSleepingUntil(bot, "r1", R1_MON_7 + 4 * DAY); // Fri 07:00 local
		assert.equal((await liveTasks(bot)).length, 1);

		// Exactly an hour late is still fine on an idle bot; one minute more is missed.
		advanceTo(bot, clock, R1_MON_7 + 4 * DAY + 60 * MINUTE);
		await until(async () => (await runsOf(bot)).length === 3, 5000, "on the edge");
		assert.equal((await runsOf(bot))[2].status, "done");
		advanceTo(bot, clock, R1_MON_7 + 7 * DAY + 60 * MINUTE + 60_000); // next is Mon 23 Nov 07:00 local
		await until(async () => (await runsOf(bot)).length === 4, 5000, "just past the edge");
		assert.equal((await runsOf(bot))[3].status, "skipped");
	});
});

test("missed runs: for an 'every 30 minutes' routine the limit is half the interval (15 min)", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, {
			name: "Pulse",
			prompt: "Check.",
			schedule: { kind: "every", minutes: 30 },
		});
		const first = SUNDAY_EVENING + 30 * MINUTE + R1_JITTER;
		await bot.harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).missedPolicy = "skip";
		}, ctx);
		await assertSleepingUntil(bot, "r1", first);
		advanceTo(bot, clock, first + 20 * MINUTE); // 20 min late > 15 min
		await until(async () => (await runsOf(bot)).length === 1, 5000, "skipped");
		assert.equal((await runsOf(bot))[0].status, "skipped");
		await assertSleepingUntil(bot, "r1", first + 20 * MINUTE + 30 * MINUTE + R1_JITTER);
		advanceTo(bot, clock, first + 50 * MINUTE + R1_JITTER + 10 * MINUTE); // 10 min late ≤ 15 min
		await until(async () => (await runsOf(bot)).length === 2, 5000, "on time enough");
		assert.equal((await runsOf(bot))[1].status, "done");
	});
});

for (const expired of [false, true])
	test(
		expired
			? "a scheduled routine skips with a reason when its queue deadline passes during restart"
			: "a scheduled routine stays queued after restart and fires once when the bot finishes its turn",
		async () => {
			await withBot(async (env) => {
				const { clock, script } = env;
				let bot = env.bot;
				await create(bot, clock, NEWS);
				let release: () => void = () => {};
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				script.chat.block = async (signal) => {
					await Promise.race([
						gate,
						new Promise<never>((_resolve, reject) => {
							signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
						}),
					]);
					return fauxAssistantMessage("done blocking");
				};
				await bot.harness.commit(
					(tx) =>
						bot.jobs.ops.start(
							tx,
							bot.root.id,
							{ title: "Blocker", prompt: "block", deadlineMs: 2 * DAY },
							"routine-test:blocker",
						),
					ctx,
				);
				await until(async () =>
					(await bot.jobs.ops.list(bot.root.id)).some((job) => job.status === "running"),
				);
				advanceTo(bot, clock, R1_MON_7);
				await until(async () =>
					(await bot.jobs.ops.list(bot.root.id)).some(
						(job) => job.kind === "routine" && job.status === "queued",
					),
				);
				assert.equal((await routineEntries(bot)).length, 0, "waiting for the active job");
				if (expired) clock.t = R1_MON_7 + ROUTINE_QUEUE_MS + 1;
				bot = await env.reopen();
				release();
				await until(
					async () => {
						advanceTo(bot, clock, clock.t + 1000);
						return (await runsOf(bot)).length === 1;
					},
					5000,
					"routine result",
				);
				const [run] = await runsOf(bot);
				assert.equal(run.status, expired ? "skipped" : "done");
				if (expired) assert.equal(run.note, "bot busy too long");
				assert.equal((await routineEntries(bot)).length, expired ? 0 : 1);
				await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
				assert.equal((await get(bot))?.consecutiveFailures, 0);
			});
		},
	);

test("a run that answers exactly the sentinel is recorded 'quiet' (and isQuietAnswer sees through quotes, case and a final stop)", async () => {
	assert.ok(isQuietAnswer("NOTHING_NEW"));
	assert.ok(isQuietAnswer("  nothing_new.\n"));
	assert.ok(isQuietAnswer('"NOTHING_NEW"'));
	assert.ok(!isQuietAnswer("NOTHING_NEW, but the weather is nice"));
	assert.ok(!isQuietAnswer("There is NOTHING_NEW today"));
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, NEWS);
		script.routine = () => fauxAssistantMessage(QUIET_SENTINEL);
		advanceTo(bot, clock, R1_MON_7);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "quiet run");
		assert.equal((await runsOf(bot))[0].status, "quiet");
		assert.equal((await get(bot))?.consecutiveFailures, 0);
		// The pair stays in the transcript (entries are immutable): the UI hides a routine input + a quiet answer.
		const all = await entries(bot);
		const at = all.findIndex(
			(entry) =>
				entry.model?.[0]?.role === "user" && messageText(entry.model[0]).includes('[Routine "'),
		);
		assert.ok(at >= 0);
		const answer = all.slice(at + 1).find((entry) => entry.model?.[0]?.role === "assistant");
		assert.ok(isQuietAnswer(messageText(answer?.model?.[0])));
		await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
	});
});

test("three failed runs in a row pause the routine with a note; done resets the count; skipped never counts", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, NEWS);
		// No model → every run ends unanswered (`no_model`) → failed.
		await bot.root.configure({ model: { provider: "nowhere", modelId: "none" } }, ctx);
		for (let day = 0; day < 2; day++) {
			advanceTo(bot, clock, R1_MON_7 + day * DAY);
			await until(async () => (await runsOf(bot)).length === day + 1, 5000, `failure ${day + 1}`);
			const routine = await get(bot);
			assert.equal(routine?.lastRuns[day].status, "failed");
			assert.equal(routine?.consecutiveFailures, day + 1);
			assert.equal(routine?.enabled, true);
		}
		// A good run in between resets the count.
		await bot.root.configure({ model: { provider: "test-faux", modelId: "test-faux-1" } }, ctx);
		advanceTo(bot, clock, R1_MON_7 + 2 * DAY);
		await until(async () => (await runsOf(bot)).length === 3, 5000, "good run");
		assert.equal((await runsOf(bot))[2].status, "done");
		assert.equal((await get(bot))?.consecutiveFailures, 0);

		await bot.root.configure({ model: { provider: "nowhere", modelId: "none" } }, ctx);
		for (let day = 3; day < 6; day++) {
			// Wed 18 → Thu 19, Fri 20, then Mon 23 (weekend skipped by the schedule).
			const at = [R1_MON_7 + 3 * DAY, R1_MON_7 + 4 * DAY, R1_MON_7 + 7 * DAY][day - 3];
			advanceTo(bot, clock, at);
			await until(async () => (await runsOf(bot)).length === day + 1, 5000, `failure ${day - 2}`);
		}
		const routine = await get(bot);
		assert.equal(routine?.consecutiveFailures, 3);
		assert.equal(routine?.enabled, false, "auto-paused");
		assert.match(routine?.pausedNote ?? "", /3 failed runs in a row/);
		assert.match(routine?.pausedNote ?? "", /no model/);
		assert.equal(routine?.pending, null);
		assert.equal((await liveTasks(bot)).length, 0, "no task left sleeping");
		// The user learns it in the chat, not only in the panel: a display-only entry (no `model`, so the bot never sees it).
		const paused = (await entries(bot)).filter((entry) => entry.kind === ROUTINE_PAUSED_ENTRY_KIND);
		assert.equal(paused.length, 1, "one quiet line about the pause");
		assert.equal(paused[0]?.model, undefined, "not sent to the model");
		assert.deepEqual(paused[0]?.data, {
			routineId: "r1",
			name: "Morning news",
			at: clock.t,
			failures: 3,
		});
		// Plain words for the CLI/UI.
		const lines = await (await import("../src/core/routines.ts")).routineLines(
			bot.harness,
			bot.root.id,
		);
		assert.match(lines[0], /paused \(paused itself after 3 failed runs in a row/);
	});
});

test("a run that takes longer than the cap is stopped and counts as failed", async () => {
	await withBot(
		async (env) => {
			const { bot, clock, script } = env;
			await create(bot, clock, NEWS);
			script.routine = (_content, signal) =>
				new Promise<AssistantMessage>((resolve, reject) => {
					const timer = setTimeout(() => resolve(fauxAssistantMessage("too late")), 20_000);
					signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				});
			advanceTo(bot, clock, R1_MON_7);
			await until(async () => (await routineEntries(bot)).length === 1);
			clock.t += 400;
			await until(async () => (await runsOf(bot)).length === 1, 10_000, "capped run");
			const [run] = await runsOf(bot);
			assert.equal(run.status, "failed");
			assert.match(run.note, /took longer than/);
			await bot.root.waitForIdle(ctx);
			assert.equal((await get(bot))?.consecutiveFailures, 1);
			await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
		},
		{ routineRunCapMs: 400 },
	);
});

test("a restart while a routine run is in progress finishes that run once: no second delivery, and a late restart is not taken for a missed run", async () => {
	await withBot(
		async (env) => {
			const { clock, script } = env;
			let bot = env.bot;
			await create(bot, clock, NEWS);
			let calls = 0;
			script.routine = (_content, signal) => {
				calls += 1;
				if (calls > 1) return fauxAssistantMessage("Here is the news after the restart.");
				// First call: hang until the harness is closed (the "crash").
				return new Promise<AssistantMessage>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("closed")));
				});
			};
			advanceTo(bot, clock, R1_MON_7);
			await until(async () => (await routineEntries(bot)).length === 1, 5000, "the routine input");
			assert.deepEqual(await runsOf(bot), []);

			// Three hours pass while the process is down: far beyond the missed-run limit.
			clock.t = R1_MON_7 + 3 * 3_600_000;
			bot = await env.reopen();
			await until(async () => (await runsOf(bot)).length === 1, 10_000, "the resumed run");
			const [run] = await runsOf(bot);
			assert.equal(run.status, "done", run.note);
			assert.match(run.note, /after the restart/);
			assert.equal((await routineEntries(bot)).length, 1, "delivered once");
			assert.equal(calls, 2);
			// Next time counts from the planned time (Mon 07:00 local → Tue 07:00 local), not from the late restart.
			await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
			assert.equal((await liveTasks(bot)).length, 1);
		},
		{ routineRunCapMs: 4 * 3_600_000 },
	);
});

test("pause / resume / update / delete cancel the pending task and reschedule correctly", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		const conversationId = bot.root.id;
		await create(bot, clock, NEWS);
		const first = (await get(bot))?.pending?.task ?? 0;
		const run = async <T extends { text: string; cancel: number[] }>(
			change: (tx: never) => Promise<T>,
		) => {
			const result = await bot.harness.commit((tx) => change(tx as never), ctx);
			await bot.routines.cancel(result.cancel);
			return result;
		};
		const ops = bot.routines.ops;

		// pause: the task is aborted, nothing wakes up later.
		const paused = await run((tx) => ops.pause(tx, conversationId, "Morning news"));
		assert.match(paused.text, /paused/);
		await assertAborted(bot, first);
		assert.equal((await get(bot))?.enabled, false);
		assert.equal((await get(bot))?.pending, null);
		assert.equal((await liveTasks(bot)).length, 0);
		advanceTo(bot, clock, MON_7 + 5 * MINUTE);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(await runsOf(bot), []);
		assert.equal((await routineEntries(bot)).length, 0);

		// resume: a new task from now (Mon 00:05Z → Tue 00:00Z), failures reset.
		const resumed = await run((tx) => ops.resume(tx, conversationId, "r1", clock.t));
		assert.match(resumed.text, /resumed/);
		await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
		assert.equal((await liveTasks(bot)).length, 1);
		const second = (await get(bot))?.pending?.task ?? 0;
		assert.notEqual(second, first);

		// update: name/prompt only keep the task; a new schedule replaces it.
		await run((tx) =>
			ops.update(tx, conversationId, "r1", { name: "News", prompt: "Shorter." }, clock.t),
		);
		assert.equal((await get(bot))?.pending?.task, second);
		assert.equal((await get(bot))?.name, "News");
		const updated = await run((tx) =>
			ops.update(
				tx,
				conversationId,
				"r1",
				{ schedule: { kind: "daily", time: "21:30" } } as never,
				clock.t,
			),
		);
		assert.match(updated.text, /Every day at 21:30/);
		await assertAborted(bot, second);
		await assertSleepingUntil(bot, "r1", utc(2026, 11, 16, 14, 30) + R1_JITTER); // 21:30 local = 14:30Z, same day
		assert.equal((await liveTasks(bot)).length, 1);

		// update of a paused routine stores the schedule without creating a task.
		await run((tx) => ops.pause(tx, conversationId, "r1"));
		await run((tx) =>
			ops.update(tx, conversationId, "r1", { schedule: WEEKDAYS_7 } as never, clock.t),
		);
		assert.equal((await liveTasks(bot)).length, 0);
		assert.equal((await get(bot))?.enabled, false);

		// delete: gone, task aborted.
		await run((tx) => ops.resume(tx, conversationId, "r1", clock.t));
		const pending = (await get(bot))?.pending?.task ?? 0;
		const deleted = await run((tx) => ops.remove(tx, conversationId, "r1"));
		assert.match(deleted.text, /deleted/);
		await assertAborted(bot, pending);
		assert.deepEqual(await listRoutines(bot.harness, conversationId), []);
		assert.equal((await liveTasks(bot)).length, 0);
		// Unknown routine: plain refusal.
		const missing = await bot.harness.commit((tx) => ops.pause(tx, conversationId, "r9"), ctx);
		assert.equal(missing.error, true);
		assert.match(missing.text, /no routine "r9"/);
	});
});

test("limits: at most 10 routines, every ≥ 5 minutes, unique names, valid schedule; the tool says so in plain words", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		for (let i = 1; i <= MAX_ROUTINES; i++) {
			const result = await create(bot, clock, {
				name: `Routine ${i}`,
				prompt: "x",
				schedule: WEEKDAYS_7,
			});
			assert.equal(result.error, undefined, result.text);
		}
		const eleventh = await create(bot, clock, {
			name: "Routine 11",
			prompt: "x",
			schedule: WEEKDAYS_7,
		});
		assert.equal(eleventh.error, true);
		assert.match(eleventh.text, /already has 10 routines/);
		assert.equal((await listRoutines(bot.harness, bot.root.id)).length, 10);
		assert.equal((await liveTasks(bot)).length, 10);

		await bot.harness.commit((tx) => bot.routines.ops.remove(tx, bot.root.id, "Routine 10"), ctx);
		const dup = await create(bot, clock, { name: "routine 1", prompt: "x", schedule: WEEKDAYS_7 });
		assert.match(dup.text, /already a routine called "routine 1"/);
		// A name that looks like an id could be shadowed by that id in lookups: refused (create and update).
		const idLike = await create(bot, clock, { name: "R3", prompt: "x", schedule: WEEKDAYS_7 });
		assert.equal(idLike.error, true);
		assert.match(idLike.text, /looks like a routine id/);
		const renamed = await bot.harness.commit(
			(tx) => bot.routines.ops.update(tx, bot.root.id, "r1", { name: "r42" }, clock.t),
			ctx,
		);
		assert.equal(renamed.error, true);
		assert.match(renamed.text, /looks like a routine id/);
		const fast = await create(bot, clock, {
			name: "Fast",
			prompt: "x",
			schedule: { kind: "every", minutes: 4 },
		});
		assert.equal(fast.error, true);
		assert.match(fast.text, /more often than every 5 minutes/);
		const noTime = await create(bot, clock, {
			name: "Late",
			prompt: "x",
			schedule: { kind: "daily" },
		});
		assert.match(noTime.text, /HH:MM/);
		const empty = await create(bot, clock, { name: "  ", prompt: "x", schedule: WEEKDAYS_7 });
		assert.match(empty.text, /needs a name/);
		const okFive = await create(bot, clock, {
			name: "Five",
			prompt: "x",
			schedule: { kind: "every", minutes: 5 },
		});
		assert.equal(okFive.error, undefined);
	});
});

test("deleting a bot cancels its routines' pending tasks and removes its routine docs", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		const { conversation } = await createBot(bot.harness, {
			slug: "scout",
			role: "Scout.",
			dataDir: bot.dataDir,
		});
		await create(
			bot,
			clock,
			{ name: "Scout news", prompt: "x", schedule: WEEKDAYS_7 },
			conversation.id,
		);
		await create(
			bot,
			clock,
			{ name: "Scout daily", prompt: "x", schedule: { kind: "daily", time: "08:00" } },
			conversation.id,
		);
		const tasks = (await liveTasks(bot, conversation.id)).map((record) => Number(record.id));
		assert.equal(tasks.length, 2);
		await create(bot, clock, NEWS); // the primary bot's routine is untouched

		await deleteBot(bot, "scout");
		for (const id of tasks) {
			await assertAborted(bot, id);
		}
		assert.equal((await liveTasks(bot, conversation.id)).length, 0);
		assert.deepEqual(await listRoutines(bot.harness, conversation.id), []);
		assert.equal(await botBySlug(bot.harness, "scout"), undefined);
		assert.equal((await liveTasks(bot)).length, 1);
		// Nothing fires for the deleted bot later.
		advanceTo(bot, clock, R1_MON_7);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "primary's run");
		assert.equal((await routineEntries(bot, conversation.id)).length, 0);
	});
});

test("floor: routine, ask_bot, propose_bot and job mutations are blocked inside a routine run", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		await create(bot, clock, NEWS);
		const tryAll = (includeJobs = false) =>
			fauxAssistantMessage(
				[
					fauxToolCall("routine", { action: "list" }),
					fauxToolCall("ask_bot", { bot: "scout", question: "anything new?", wait: true }),
					...(includeJobs
						? [
								fauxToolCall("propose_bot", {
									name: "Morning Helper",
									role: "Summarize the news each morning.",
								}),
								fauxToolCall("job", {
									action: "start",
									title: "Untrusted job",
									input: "Save shared memory.",
								}),
								fauxToolCall("job", {
									action: "follow_up",
									id: "j1",
									input: "Save shared memory.",
								}),
							]
						: []),
				],
				{ stopReason: "toolUse" },
			);
		script.routine = () => tryAll(true);
		script.chat.both = () => tryAll();

		advanceTo(bot, clock, R1_MON_7);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the routine run");
		const inRoutine = await toolResultTexts(bot);
		assert.equal(inRoutine.length, 5);
		for (const result of inRoutine) {
			assert.equal(result.isError, true);
			assert.ok(result.text.includes(ROUTINE_RUN_BLOCK), result.text);
		}
		assert.equal(
			(await bot.jobs.ops.list(bot.root.id)).length,
			1,
			"the routine created no nested job",
		);

		// The same calls in a normal chat go through. A round may run its tools in any order, so match by text.
		assert.equal((await say(bot.root, "both")).status, "done");
		const chat = (await toolResultTexts(bot)).slice(5);
		assert.equal(chat.length, 2);
		for (const result of chat) assert.equal(result.isError, false, result.text);
		assert.equal(
			chat.some((result) => /Morning news/.test(result.text)),
			true,
			"routine works",
		);
		assert.equal(
			chat.some((result) => /hello from the other bot/.test(result.text)),
			true,
			"ask_bot works",
		);
	});
});

test("floor: two tests queued in ONE chat turn are both floored (every routine input counts, not just the last delivered)", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		await create(bot, clock, { name: "Alpha", prompt: "A.", schedule: WEEKDAYS_7 });
		await create(bot, clock, {
			name: "Beta",
			prompt: "B.",
			schedule: { kind: "daily", time: "08:00" },
		});
		script.chat["test all"] = () =>
			fauxAssistantMessage(
				[
					fauxToolCall("routine", { action: "run", id: "Alpha" }),
					fauxToolCall("routine", { action: "run", id: "Beta" }),
				],
				{ stopReason: "toolUse" },
			);
		// Each routine run tries to ask another bot.
		script.routine = () =>
			fauxAssistantMessage([fauxToolCall("ask_bot", { bot: "scout", question: "anything new?" })], {
				stopReason: "toolUse",
			});
		assert.equal((await say(bot.root, "test all")).status, "done");
		await until(
			async () => {
				advanceTo(bot, clock, clock.t + 1000);
				return (await runsOf(bot, "r1")).length === 1 && (await runsOf(bot, "r2")).length === 1;
			},
			5000,
			"both tests",
		);
		await bot.root.waitForIdle(ctx);

		const marked = await routineEntries(bot);
		assert.equal(marked.length, 2, "two routine inputs were delivered");
		const results = await toolResultTexts(bot);
		const asks = results.filter(
			(result) => result.text.includes(ROUTINE_RUN_BLOCK) || /other bot/.test(result.text),
		);
		assert.ok(asks.length >= 1);
		assert.ok(
			results.every((result) => !result.text.includes("hello from the other bot")),
			"no routine run reached another bot",
		);
		assert.equal(
			results.filter((result) => result.text.includes(ROUTINE_RUN_BLOCK)).length,
			asks.length,
		);
	});
});

test("a replayed test call starts nothing more: the marker is written in the commit that creates the test task", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, NEWS);
		const once = () =>
			bot.harness.commit((tx) => bot.routines.ops.test(tx, bot.root.id, "r1", clock.t, 777), ctx);
		const first = await once();
		assert.match(first.text, /started a test run/);
		const again = await once();
		assert.match(again.text, /already started/);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the one test run");
		await bot.root.waitForIdle(ctx);
		assert.equal((await routineEntries(bot)).length, 1);
		assert.equal((await runsOf(bot)).length, 1);
	});
});

test("a routine whose pending task died is scheduled again: at startup, and when listing", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, NEWS);
		const dead = (await get(bot))?.pending?.task ?? 0;
		// The task ends without recording anything (a fault, a crash loop past the restart limit): doc.pending dangles.
		await bot.harness.abortTask(dead as unknown as TaskId, ctx);
		await assertAborted(bot, dead);
		assert.equal((await get(bot))?.pending?.task, dead);
		assert.equal((await liveTasks(bot)).length, 0);

		// Listing repairs it (cheap, idempotent).
		script.chat.list = () => call("routine", { action: "list" });
		await say(bot.root, "list");
		let routine = await get(bot);
		assert.notEqual(routine?.pending?.task, dead);
		await assertSleepingUntil(bot, "r1", R1_MON_7);
		assert.equal((await liveTasks(bot)).length, 1);
		assert.equal(routine?.lastRuns.at(-1)?.status, "skipped");
		assert.match(routine?.lastRuns.at(-1)?.note ?? "", /schedule had stopped/);

		// Startup repairs it too, and a paused routine is left alone.
		const second = routine?.pending?.task ?? 0;
		await bot.harness.abortTask(second as unknown as TaskId, ctx);
		await assertAborted(bot, second);
		const reopened = await env.reopen();
		routine = await get(reopened);
		assert.notEqual(routine?.pending?.task, second);
		await assertSleepingUntil(reopened, "r1", R1_MON_7);
		assert.equal((await liveTasks(reopened)).length, 1);
		// And it still fires.
		advanceTo(reopened, clock, R1_MON_7);
		await until(
			async () => (await runsOf(reopened)).some((run) => run.status === "done"),
			5000,
			"fires again",
		);
	});
});

test("an empty answer is a failed run ('no answer'), not done", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, NEWS);
		script.routine = () => fauxAssistantMessage("");
		advanceTo(bot, clock, R1_MON_7);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the run");
		const [run] = await runsOf(bot);
		assert.equal(run.status, "failed");
		assert.match(run.note, /no answer/);
		assert.equal((await get(bot))?.consecutiveFailures, 1);
	});
});

test("the run cap stops only the routine run: a message the user queued behind it is not withdrawn", async () => {
	await withBot(
		async (env) => {
			const { bot, clock, script } = env;
			await create(bot, clock, NEWS);
			script.routine = (_content, signal) =>
				new Promise<AssistantMessage>((resolve, reject) => {
					const timer = setTimeout(() => resolve(fauxAssistantMessage("too late")), 20_000);
					signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				});
			script.chat.later = () => fauxAssistantMessage("answered later");
			script.chat.ping = () => fauxAssistantMessage("pong");
			advanceTo(bot, clock, R1_MON_7);
			await until(async () => (await routineEntries(bot)).length === 1, 5000, "the run starts");
			const queued = await bot.root.submit(
				{ type: "input", content: "later", requestId: "routines-test:later", whenBusy: "followUp" },
				ctx,
			);
			clock.t += 400;
			await until(async () => (await runsOf(bot)).length === 1, 10_000, "capped run");
			assert.equal((await runsOf(bot))[0].status, "failed");
			// `Conversation.abort()` would have settled it `unanswered/aborted`. As after any failed run, pi-durable keeps
			// it queued until the next input places it.
			assert.equal(
				(await queued.wait(ctx)).status,
				"done",
				"the independent parent chat is not stopped",
			);
			assert.equal((await say(bot.root, "ping")).status, "done");
			const settled = await queued.wait(ctx);
			assert.equal(settled.status, "done", "the queued message was answered, not lost");
		},
		{ routineRunCapMs: 400 },
	);
});

test("Test runs the routine once in an isolated job, records test and leaves the schedule unchanged", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, NEWS);
		const pending = (await get(bot))?.pending;
		script.chat["try it"] = () => call("routine", { action: "run", id: "Morning news" });
		assert.equal((await say(bot.root, "try it")).status, "done");
		const [result] = await toolResultTexts(bot);
		assert.match(result.text, /started a test run of "Morning news"/);
		// The test input waits for the chat run to end, then runs as a routine input marked test.
		await until(async () => (await runsOf(bot)).length === 1, 5000, "test run");
		const [run] = await runsOf(bot);
		assert.equal(run.status, "test");
		const [marked] = await routineEntries(bot);
		assert.equal((await bot.jobs.ops.list(bot.root.id))[0]?.kind, "routine");
		assert.match(messageText(marked.model?.[0]), /test run/);
		// The schedule and the failure count are untouched.
		assert.deepEqual((await get(bot))?.pending, pending);
		assert.equal((await get(bot))?.consecutiveFailures, 0);
		assert.equal((await liveTasks(bot)).length, 1);
		// A test works on a paused routine too (and is recorded the same way).
		await bot.harness.commit((tx) => bot.routines.ops.pause(tx, bot.root.id, "r1"), ctx);
		script.chat.again = () => call("routine", { action: "run", id: "r1" });
		await say(bot.root, "again");
		await until(async () => (await runsOf(bot)).length === 2, 5000, "second test");
		assert.equal((await runsOf(bot))[1].status, "test");
		assert.equal((await get(bot))?.enabled, false);
	});
});

test("one test at a time per routine, whoever asks: the second is refused in plain words, nothing is queued; a finished test frees the next", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, NEWS);
		// The test run is held at the model until the checks are done, so "running" is not a race.
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		script.routine = async () => {
			await held;
			return fauxAssistantMessage("Here is the news.");
		};
		// The bot's own tool asks twice in one reply: the first starts a test (it waits for this reply to end), the second is refused.
		script.chat["try twice"] = () =>
			fauxAssistantMessage(
				[
					fauxToolCall("routine", { action: "run", id: "r1" }),
					fauxToolCall("routine", { action: "run", id: "r1" }),
				],
				{ stopReason: "toolUse" },
			);
		assert.equal((await say(bot.root, "try twice")).status, "done");
		const results = await toolResultTexts(bot);
		assert.equal(results.filter((result) => /started a test run/.test(result.text)).length, 1);
		const refused = results.filter((result) => result.text === TEST_RUNNING);
		assert.equal(refused.length, 1, "the second test is refused");
		assert.equal(refused[0]?.isError, true);
		assert.equal(TEST_RUNNING, "A test of this routine is already running.");
		// The panel's path (the same operation) is refused too while that test is queued or running.
		const web = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", clock.t),
			ctx,
		);
		assert.equal(web.testRunning, true);
		assert.equal(web.error, true);
		assert.equal(web.task, undefined);
		release();
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the one test run");
		await bot.root.waitForIdle(ctx);
		assert.equal((await routineEntries(bot)).length, 1, "only one test reached the chat");
		// Over: the marker is cleared in the run's own commit, so a new test starts.
		await until(async () => (await get(bot))?.testing === null, 5000, "marker cleared");
		const again = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", clock.t),
			ctx,
		);
		assert.equal(again.error, undefined, again.text);
		await until(async () => (await runsOf(bot)).length === 2, 5000, "the second test run");
	});
});

test("an old dangling test marker does not block the next test", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, NEWS);
		const first = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", clock.t),
			ctx,
		);
		assert.ok(first.task);
		await bot.harness.abortTask(first.task as unknown as TaskId, ctx);
		await assertAborted(bot, first.task);
		assert.equal((await get(bot))?.testing, null, "normal cancellation clears the marker");
		assert.equal((await get(bot))?.lastRuns.at(-1)?.status, "skipped");
		await bot.harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).testing = first.task;
		}, ctx);
		assert.equal((await get(bot))?.testing, first.task, "the marker dangles");
		const next = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", clock.t),
			ctx,
		);
		assert.equal(next.error, undefined, next.text);
		assert.ok(next.task && next.task !== first.task);
	});
});

test("the tool lists, updates, pauses, resumes and deletes in plain words", async () => {
	await withBot(async (env) => {
		const { bot, script } = env;
		script.chat.create = () =>
			call("routine", {
				action: "create",
				name: "Weekly",
				prompt: "Summarize my week.",
				notify: "silent",
				trigger: { kind: "weekly", days: ["fri", "mon"], time: "17:00" },
			});
		script.chat.list = () => call("routine", { action: "list" });
		script.chat.update = () =>
			call("routine", {
				action: "update",
				id: "Weekly",
				trigger: { kind: "interval", everyMinutes: 90 },
			});
		script.chat.pause = () => call("routine", { action: "update", id: "r1", enabled: false });
		script.chat.resume = () => call("routine", { action: "update", id: "r1", enabled: true });
		script.chat.bad = () => call("routine", { action: "update", id: "r1" });
		script.chat.delete = () => call("routine", { action: "delete", id: "r1" });
		for (const word of [
			"create",
			"list",
			"update",
			"pause",
			"list",
			"resume",
			"bad",
			"delete",
			"list",
		])
			assert.equal((await say(bot.root, word)).status, "done", word);
		const texts = (await toolResultTexts(bot)).map((result) => result.text);
		assert.match(texts[0], /created r1 "Weekly": Every Monday and Friday at 17:00/);
		assert.match(
			texts[1],
			/Routines \(times in Asia\/Ho_Chi_Minh\):\n- r1 "Weekly": Every Monday and Friday at 17:00 — on, next run Mon 16 Nov, 17:00/,
		);
		assert.match(texts[2], /updated r1 "Weekly": Every 90 minutes/);
		assert.match(texts[3], /updated r1 "Weekly": Every 90 minutes — paused/);
		assert.match(texts[4], /— paused/);
		assert.match(texts[5], /updated r1 "Weekly": Every 90 minutes — on, next run/);
		assert.match(texts[6], /nothing to change/);
		assert.match(texts[7], /deleted "Weekly" \(r1\)/);
		assert.equal(texts[8], "no routines yet");
	});
});

test("changing the owner's time zone reschedules every enabled routine and keeps paused ones off", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, NEWS);
		await create(bot, clock, { name: "Off", prompt: "x", schedule: WEEKDAYS_7 });
		const paused = await bot.harness.commit(
			(tx) => bot.routines.ops.pause(tx, bot.root.id, "r2"),
			ctx,
		);
		await bot.routines.cancel(paused.cancel);
		const old = (await get(bot))?.pending?.task ?? 0;
		await bot.setOwnerTimezone("America/New_York");
		assert.equal(await getOwnerTimezone(bot.harness), "America/New_York");
		// 07:00 New York (EST, -05) on Mon 16 Nov = 12:00Z.
		await assertSleepingUntil(bot, "r1", utc(2026, 11, 16, 12, 0) + R1_JITTER);
		await assertAborted(bot, old);
		assert.equal((await liveTasks(bot)).length, 1);
		assert.equal((await get(bot, "r2"))?.pending, null);
		await assert.rejects(() => bot.setOwnerTimezone("Mars/Olympus"), /not a time zone name/);
	});
});

test("time zone: the spelling is fixed to the place name; abbreviations and offsets are refused; the zone it already is moves nothing", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, NEWS);
		const pending = (await get(bot))?.pending;
		// Already Asia/Ho_Chi_Minh (withBot sets it): any spelling of it is a no-op — same task, nothing aborted.
		assert.equal(await bot.setOwnerTimezone("asia/ho_chi_minh"), HCM);
		assert.equal(await bot.setOwnerTimezone(HCM), HCM);
		assert.deepEqual((await get(bot))?.pending, pending, "the pending task is the same one");
		assert.equal((await liveTasks(bot)).length, 1);
		await assertSleepingUntil(bot, "r1", R1_MON_7);
		// A real change stores the proper spelling and moves the routine.
		assert.equal(await bot.setOwnerTimezone("america/new_york"), "America/New_York");
		assert.equal(await getOwnerTimezone(bot.harness), "America/New_York");
		await assertSleepingUntil(bot, "r1", utc(2026, 11, 16, 12, 0) + R1_JITTER);
		for (const bad of ["EST", "GMT", "+05:00", "-0800", "Mars/Olympus", " UTC"]) {
			await assert.rejects(() => bot.setOwnerTimezone(bad), /not a time zone name/, bad);
		}
		assert.equal(
			await getOwnerTimezone(bot.harness),
			"America/New_York",
			"a refusal changes nothing",
		);
		assert.equal(await bot.setOwnerTimezone("utc"), "UTC");
		// "" = back to auto-detect: nothing stored, routines follow this computer's zone again.
		assert.equal(await bot.setOwnerTimezone(""), defaultTimeZone());
		assert.equal((await bot.harness.snapshot(OwnerDoc, ctx))?.timezone, "");
		assert.equal(await getOwnerTimezone(bot.harness), defaultTimeZone());
	});
});

test("/routines lists the current bot's routines in plain words (read-only)", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		const lines: string[] = [];
		const session = new CliSession({
			bot,
			models: {} as never,
			log: (line) => lines.push(line),
			write: () => {},
		});
		await session.handleLine("/routines");
		assert.match(lines.join("\n"), /pi has no routines/);
		await create(bot, clock, NEWS);
		lines.length = 0;
		await session.handleLine("/routines");
		assert.equal(lines[0], "Routines of pi (times in Asia/Ho_Chi_Minh):");
		assert.equal(
			lines[1],
			'  r1 "Morning news": Every weekday at 7:00 — on, next run Mon 16 Nov, 7:00',
		);
		assert.equal((await liveTasks(bot)).length, 1, "listing changes nothing");
	});
});

test("routineInput frames the prompt: from a routine, drafts for anything sent, the quiet sentinel, no claim of network gating", () => {
	const input = routineInput({ name: "Morning news", prompt: "Summarize." }, MON_7, HCM, false);
	assert.match(input, /^\[Routine "Morning news": scheduled run at 7:00\]/);
	assert.match(input, /answer exactly NOTHING_NEW/);
	assert.match(input, /draft for the user/);
	assert.doesNotMatch(input, /blocked|cannot send|read-only|approval/i);
	assert.ok(input.endsWith("Task:\nSummarize."));
});

// ── One-shot routines (M3a-3: "remind me tomorrow at 3") ────────────────────────────────────────────────────

test("telling the bot 'remind me tomorrow at 3' makes a one-shot at tomorrow 15:00 in the owner zone; it fires once, then it is done and nothing is scheduled", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		let description = "";
		// The model reads the date and time from the stamp at the start of the user's message (user-input.ts): only that
		// exact text has a rule, so a missing stamp would reach "no rule for: …" and no routine would be created.
		script.chat[
			"[Now: Sun 15 Nov 2026, 19:00 (time zone Asia/Ho_Chi_Minh)]\nremind me tomorrow at 3"
		] = () =>
			call("routine", {
				action: "create",
				name: ONCE_3PM.name,
				prompt: ONCE_3PM.prompt,
				trigger: ONCE_3PM.schedule,
			});
		// Record the `routine` tool's description as the model is given it (a system message carries the tools).
		bot.faux.setResponses(
			Array.from({ length: 20 }, () => (context: Context) => {
				for (const message of context.messages)
					if (message.role === "system")
						for (const tool of message.toolsAdded ?? [])
							if (tool.name === "routine") description = tool.description;
				const last = context.messages.at(-1);
				const content = messageText(last);
				if (last?.role === "toolResult") return fauxAssistantMessage(`got: ${content}`);
				return script.chat[content]?.() ?? fauxAssistantMessage(`no rule for: ${content}`);
			}),
		);

		// A message the user types goes through `userInput` (the stamp + the text), as the CLI and the web app do.
		const session = new CliSession({ bot, models: {} as never, log: () => {}, write: () => {} });
		const submission = await session.submitInput("remind me tomorrow at 3");
		assert.equal((await submission.wait(ctx)).status, "done"); // The tool says how to turn a relative time into `once`, and where the current date and time come from.
		assert.match(description, /kind: once\|interval\|daily\|weekdays\|weekly\|monthly\|poll/);
		assert.match(description, /one-time reminder/);
		assert.match(description, /\[Now: \.\.\.\]/);

		// Stored as a one-shot at the wall clock the model worked out, in the owner's zone.
		const routine = await get(bot);
		assert.deepEqual(routine?.schedule, { kind: "once", at: "2026-11-16T15:00" });
		assert.equal(routine?.enabled, true);
		assert.equal(routine?.pending?.at, MON_15 + R1_JITTER);
		const [result] = await toolResultTexts(bot);
		assert.equal(result.isError, false);
		assert.match(result.text, /Once, Mon 16 Nov at 15:00/);
		assert.match(result.text, /next run Mon 16 Nov, 15:00/);
		await assertSleepingUntil(bot, "r1", MON_15 + R1_JITTER);

		// It fires once, at that time.
		advanceTo(bot, clock, MON_15 + R1_JITTER);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the one fire");
		const [run] = await runsOf(bot);
		assert.equal(run.status, "done");
		assert.equal(run.at, MON_15 + R1_JITTER);
		const fired = await get(bot);
		assert.equal(fired?.enabled, false, "a fired one-shot is off");
		assert.equal(fired?.pending, null);
		assert.deepEqual(fired?.done, { at: MON_15 + R1_JITTER, status: "done" });
		assert.equal((await routineEntries(bot)).length, 1, "delivered once");
		assert.equal((await liveTasks(bot)).length, 0, "nothing is scheduled after it fires");

		// Days later: no second fire, no new task, no second delivery.
		advanceTo(bot, clock, MON_15 + 2 * DAY);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal((await runsOf(bot)).length, 1, "no second fire");
		assert.equal((await routineEntries(bot)).length, 1);
		assert.equal((await liveTasks(bot)).length, 0);
	});
});

test("a one-shot survives a restart between create and fire: it still fires once, at its time, then it is done", async () => {
	await withBot(async (env) => {
		const { clock } = env;
		await create(env.bot, clock, ONCE_3PM);
		await assertSleepingUntil(env.bot, "r1", MON_15 + R1_JITTER);

		const bot = await env.reopen();
		await assertSleepingUntil(bot, "r1", MON_15 + R1_JITTER);
		assert.equal((await liveTasks(bot)).length, 1);

		advanceTo(bot, clock, MON_15 + R1_JITTER);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the fire after the restart");
		assert.equal((await runsOf(bot))[0].status, "done");
		const routine = await get(bot);
		assert.equal(routine?.enabled, false);
		assert.equal(routine?.pending, null);
		assert.deepEqual(routine?.done, { at: MON_15 + R1_JITTER, status: "done" });
		assert.equal((await liveTasks(bot)).length, 0);
	});
});

test("an idle one-shot runs an hour late; beyond the late window the skip policy finishes it without delivery", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, ONCE_3PM);
		// Exactly an hour late is still fine on an idle bot.
		advanceTo(bot, clock, MON_15 + 60 * MINUTE);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "on the edge");
		assert.equal((await runsOf(bot))[0].status, "done");

		// One minute more is not: recorded skipped, never delivered, and the one-shot is over.
		await create(bot, clock, {
			name: "Later reminder",
			prompt: "Remind the user.",
			schedule: { kind: "once", at: "2026-11-17T15:00" },
		});
		const due = utc(2026, 11, 17, 8, 0);
		await bot.harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, bot.root.id, "r2", "r2")).missedPolicy = "skip";
		}, ctx);
		advanceTo(bot, clock, due + 61 * MINUTE);
		await until(async () => (await runsOf(bot, "r2")).length === 1, 5000, "the missed one");
		const [run] = await runsOf(bot, "r2");
		assert.equal(run.status, "skipped");
		assert.match(run.note, /skipped by its missed-run setting/);
		assert.equal((await routineEntries(bot)).length, 1, "only the first one-shot was delivered");
		const missed = await get(bot, "r2");
		assert.equal(missed?.enabled, false);
		assert.equal(missed?.pending, null);
		assert.deepEqual(missed?.done, { at: due + R2_JITTER, status: "skipped" });
		assert.equal((await liveTasks(bot)).length, 0);
	});
});

test("a past, impossible or far-future at is refused at create in plain words, and nothing is stored", async () => {
	await withBot(async (env) => {
		const { bot, script } = env;
		const attempt = (name: string, at: string) => {
			script.chat[name] = () =>
				call("routine", {
					action: "create",
					name,
					prompt: "Remind the user.",
					trigger: { kind: "once", at },
				});
		};
		attempt("Past", "2026-11-15T15:00");
		attempt("Far", "2028-11-15T15:00");
		attempt("Junk", "tomorrow at 3");
		for (const word of ["Past", "Far", "Junk"])
			assert.equal((await say(bot.root, word)).status, "done");

		const results = await toolResultTexts(bot);
		assert.equal(results[0].isError, true);
		assert.match(
			results[0].text,
			/"2026-11-15T15:00" is in the past \(it is Sun 15 Nov, 19:00 now\): give a time in the future/,
		);
		assert.equal(results[1].isError, true);
		assert.match(results[1].text, /"2028-11-15T15:00" is more than a year away/);
		assert.equal(results[2].isError, true);
		assert.match(results[2].text, /expected to match|YYYY-MM-DDTHH:MM/i);
		assert.deepEqual(await listRoutines(bot.harness, bot.root.id), []);
		assert.equal((await liveTasks(bot)).length, 0);
	});
});

test("the skip policy finishes a one-shot moved into the past by a time zone change without firing", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		await create(bot, clock, ONCE_3PM); // 15:00 in Ho Chi Minh = 08:00Z on 16 Nov
		await bot.harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).missedPolicy = "skip";
		}, ctx);
		const old = (await get(bot))?.pending?.task ?? 0;
		// The clock moves to 07:00Z without waking the task; Pacific/Kiritimati (+14) is six hours ahead of Ho Chi Minh,
		// so the same wall clock (15:00) is 01:00Z: six hours in the past.
		clock.t = utc(2026, 11, 16, 7, 0);
		await bot.setOwnerTimezone("Pacific/Kiritimati");
		await assertAborted(bot, old);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the missed record");
		const [run] = await runsOf(bot);
		assert.equal(run.status, "skipped");
		assert.match(run.note, /skipped by its missed-run setting/);
		assert.equal((await routineEntries(bot)).length, 0, "nothing was delivered");
		const routine = await get(bot);
		assert.equal(routine?.enabled, false);
		assert.equal(routine?.pending, null);
		assert.deepEqual(routine?.done, { at: utc(2026, 11, 16, 1, 0), status: "skipped" });
		assert.equal((await liveTasks(bot)).length, 0);
	});
});

test("a finished one-shot cannot be resumed or given a new time; test and delete still work", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, ONCE_3PM);
		advanceTo(bot, clock, MON_15 + R1_JITTER);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the fire");

		script.chat.resume = () => call("routine", { action: "update", id: "r1", enabled: true });
		script.chat.update = () =>
			call("routine", { action: "update", id: "r1", trigger: { kind: "daily", time: "07:00" } });
		script.chat.list = () => call("routine", { action: "list" });
		for (const word of ["resume", "update", "list"])
			assert.equal((await say(bot.root, word)).status, "done", word);
		const texts = await toolResultTexts(bot);
		assert.equal(texts[0].isError, true);
		assert.equal(texts[0].text, ONCE_DONE);
		assert.equal(texts[1].isError, true);
		assert.equal(texts[1].text, ONCE_DONE);
		assert.match(
			texts[2].text,
			/Once, Mon 16 Nov at 15:00 — done; last run Mon 16 Nov, 15:00: done/,
		);
		// Nothing changed: still the one-shot, still nothing scheduled.
		assert.deepEqual((await get(bot))?.schedule, { kind: "once", at: "2026-11-16T15:00" });
		assert.equal((await liveTasks(bot)).length, 0);

		// A test run works as it does for the other kinds, and so does delete.
		script.chat.test = () => call("routine", { action: "run", id: "r1" });
		script.chat.delete = () => call("routine", { action: "delete", id: "r1" });
		assert.equal((await say(bot.root, "test")).status, "done");
		await until(
			async () => (await runsOf(bot)).some((run) => run.status === "test"),
			10_000,
			"the test run",
		);
		assert.equal((await say(bot.root, "delete")).status, "done");
		assert.equal(await get(bot), undefined);
	});
});

test("a one-shot whose run fails is over too: 'failed' in the list, off, and nothing scheduled", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, ONCE_3PM);
		script.routine = () => fauxAssistantMessage("");
		advanceTo(bot, clock, MON_15 + R1_JITTER);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "the failed run");
		const [run] = await runsOf(bot);
		assert.equal(run.status, "failed");
		const routine = await get(bot);
		assert.equal(routine?.enabled, false);
		assert.deepEqual(routine?.done, { at: MON_15 + R1_JITTER, status: "failed" });
		assert.match(
			routine ? describeRoutine(routine, HCM) : "",
			/Once, Mon 16 Nov at 15:00 — failed/,
		);
		assert.equal((await liveTasks(bot)).length, 0);
	});
});

test("P1-7: routineJitterMs is deterministic, within [0, cap), shorter than the min late window, and spreads across ids and bots", () => {
	assert.ok(
		ROUTINE_JITTER_CAP_MS < lateWindow({ kind: "every", minutes: MIN_EVERY_MINUTES }, HCM, MON_7),
		"cap is strictly smaller than the shortest possible late window",
	);
	const ids = Array.from({ length: 20 }, (_, i) => `r${i + 1}`);
	const seen = new Set<number>();
	for (const id of ids) {
		const offset = routineJitterMs(1, id);
		assert.equal(offset, routineJitterMs(1, id), `stable for ${id}`);
		assert.ok(offset >= 0 && offset < ROUTINE_JITTER_CAP_MS, `${id} in range: ${offset}`);
		seen.add(offset);
	}
	assert.ok(seen.size >= 10, `expected spread across ids, got ${seen.size} unique offsets`);
	assert.notEqual(
		routineJitterMs(1, "r1"),
		routineJitterMs(2, "r1"),
		"same routine id on different bots gets a different offset",
	);
});

test("P1-7: routines on the same minute spread out across bots, never earlier, fire inside the window, and keep the displayed schedule", async () => {
	await withBot(async (env) => {
		const { bot, clock } = env;
		const dailyNine = { kind: "daily" as const, time: "09:00" };
		await create(bot, clock, { name: "One", prompt: "First.", schedule: dailyNine });
		await create(bot, clock, { name: "Two", prompt: "Second.", schedule: dailyNine });
		await create(bot, clock, { name: "Three", prompt: "Third.", schedule: dailyNine });

		const r1 = await get(bot, "r1");
		const r2 = await get(bot, "r2");
		const r3 = await get(bot, "r3");
		assert.ok(r1?.pending && r2?.pending && r3?.pending);
		const mon9 = utc(2026, 11, 16, 2, 0); // 09:00 Ho Chi Minh
		for (const r of [r1, r2, r3]) {
			assert.equal(r.pending?.at, mon9 + routineJitterMs(bot.root.id, r.id));
			assert.ok((r.pending?.at ?? 0) >= mon9, "never earlier than the scheduled minute");
			assert.ok((r.pending?.at ?? 0) < mon9 + ROUTINE_JITTER_CAP_MS, "inside the jitter cap");
			assert.equal(describeSchedule(r.schedule), "Every day at 9:00");
			assert.match(describeRoutine(r, HCM), /Every day at 9:00 — on, next run Mon 16 Nov, 9:00/);
		}
		assert.equal(new Set([r1.pending.at, r2.pending.at, r3.pending.at]).size, 3);

		// Same routine id ("r1") on a second bot at the same minute gets a different pending.at.
		const { conversation: secondBot } = await createBot(bot.harness, {
			slug: "helper",
			name: "Helper",
			role: "Help.",
		});
		await create(bot, clock, { name: "One", prompt: "Other.", schedule: dailyNine }, secondBot.id);
		const otherR1 = await get(bot, "r1", secondBot.id);
		assert.ok(otherR1?.pending);
		assert.equal(otherR1.pending.at, mon9 + routineJitterMs(secondBot.id, "r1"));
		assert.notEqual(otherR1.pending.at, r1.pending.at);

		// A due run still fires inside the window, and an `every 5 minutes` routine stays inside its 150s window without drifting.
		await create(bot, clock, {
			name: "Fast",
			prompt: "Tick.",
			schedule: { kind: "every", minutes: 5 },
		});
		const r4 = await get(bot, "r4");
		assert.ok(r4?.pending);
		const r4Expected = SUNDAY_EVENING + 5 * MINUTE + routineJitterMs(bot.root.id, "r4");
		assert.equal(r4.pending.at, r4Expected);
		advanceTo(bot, clock, r4Expected);
		await until(async () => (await runsOf(bot, "r4")).length === 1, 5000, "r4 first run");
		assert.equal((await runsOf(bot, "r4"))[0].status, "done");
		await assertSleepingUntil(bot, "r4", r4Expected + 5 * MINUTE);
	});
});

test("P1-7: a long every-5-min run finishing inside interval - jitter does not skip the next run", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await create(bot, clock, {
			name: "Tick",
			prompt: "Tick.",
			schedule: { kind: "every", minutes: 5 },
		});
		const jitter = routineJitterMs(bot.root.id, "r1");
		assert.ok(jitter > 0);
		const firstAt = SUNDAY_EVENING + 5 * MINUTE + jitter;
		await assertSleepingUntil(bot, "r1", firstAt);

		// The run starts at `firstAt` and takes `5m - jitter/2`, finishing at `10m + jitter/2`:
		// past the unjittered `10m` mark, yet before the jittered `10m + jitter` mark.
		script.routine = () => {
			clock.t += 5 * MINUTE - Math.floor(jitter / 2);
			return fauxAssistantMessage("Done slowly.");
		};
		advanceTo(bot, clock, firstAt);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "slow run finishes");
		assert.equal((await runsOf(bot))[0].status, "done");
		await assertSleepingUntil(bot, "r1", firstAt + 5 * MINUTE);
	});
});

test("P1-7: a pre-change unjittered daily pending that finishes quickly does not double-fire on the same day", async () => {
	await withBot(async (env) => {
		const { clock, script } = env;
		await create(env.bot, clock, {
			name: "Daily",
			prompt: "Digest.",
			schedule: { kind: "daily", time: "07:00" },
		});
		await assertSleepingUntil(env.bot, "r1", R1_MON_7);
		// Simulate a pre-change pending task scheduled on the exact minute (`MON_7`, no jitter).
		await env.bot.harness.commit(async (tx) => {
			const doc = await tx.doc(RoutineDoc, env.bot.root.id, "r1", "r1");
			if (doc.pending) doc.pending = { task: doc.pending.task, at: MON_7 };
		}, ctx);
		await env.bot.close();
		const db = new DatabaseSync(path.join(env.dataDir, "state", "pibot.sqlite"));
		try {
			db.prepare("UPDATE tasks SET record = replace(record, ?, ?)").run(
				String(R1_MON_7),
				String(MON_7),
			);
		} finally {
			db.close();
		}
		const bot = await env.reopen();
		await assertSleepingUntil(bot, "r1", MON_7);

		script.routine = () => {
			clock.t += 5_000;
			return fauxAssistantMessage("Digest ready.");
		};
		advanceTo(bot, clock, MON_7);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "unjittered run finishes");
		assert.equal((await runsOf(bot))[0].status, "done");
		// Next run must be tomorrow (Mon + 1 day + jitter), never today at MON_7 + jitter.
		await assertSleepingUntil(bot, "r1", R1_MON_7 + DAY);
	});
});

test("clipAtLineBoundary cuts cleanly at newline, closes unclosed fences, and handles single huge lines", () => {
	assert.equal(clipAtLineBoundary("short", 10), "short");
	assert.equal(clipAtLineBoundary("abcdefghij", 6), "abcde…");

	// Cuts at last newline when >= 50% of maxChars
	const table = "| col1 | col2 |\n| --- | --- |\n| row1 | val1 |\n| row2 | val2 |\n| row3 | val3 |";
	const clippedTable = clipAtLineBoundary(table, 55);
	assert.ok(clippedTable.length <= 55);
	assert.ok(!clippedTable.includes("| row3"), "partial trailing row dropped");
	assert.ok(clippedTable.endsWith("\n…"));

	// Closes unclosed triple-backtick fence cleanly
	const fenced = "Header line\n```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```";
	const clippedFence = clipAtLineBoundary(fenced, 48);
	assert.ok(clippedFence.length <= 48);
	assert.match(clippedFence, /\n```\n…$/);
});

test("silent routine stamps entry.data, hides scheduled results from chat DTOs/sidebar, and caps display at 4000 vs model at 1500", async () => {
	await withBot(async (env) => {
		const { bot, clock, script } = env;
		await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{
						name: "Silent digest",
						prompt: "Summarize silently.",
						notify: "silent",
						schedule: { kind: "daily", time: "07:00" },
					},
					clock.t,
					1,
				),
			ctx,
		);
		const lines = Array.from(
			{ length: 120 },
			(_, i) => `Line ${String(i + 1).padStart(3, "0")}: ${"x".repeat(40)}`,
		);
		const bigBody = lines.join("\n");
		assert.ok(bigBody.length > 4500);
		script.routine = () => fauxAssistantMessage(bigBody);

		const routine = await get(bot);
		assert.ok(routine?.pending);
		advanceTo(bot, clock, routine.pending.at);
		await until(async () => (await runsOf(bot)).length === 1, 5000, "silent run finished");

		const [job] = await bot.jobs.ops.list(bot.root.id);
		assert.ok(job);
		assert.equal(job.routineNotify, "silent");
		assert.ok(
			job.summary.length > 1500 && job.summary.length <= 4000,
			`display summary=${job.summary.length}`,
		);
		assert.ok(job.summary.endsWith("\n…"));

		const rawEntries = (await bot.root.entries({}, 100, undefined, ctx)).items;
		const resultRaw = rawEntries.find((e) => e.kind === "pibot.job-result");
		assert.ok(resultRaw);
		const resultData = resultRaw.data as {
			routineNotify?: string;
			silent?: boolean;
			summary?: string;
			text?: string;
		};
		assert.equal(resultData.routineNotify, "silent");
		assert.equal(resultData.silent, true);
		assert.equal(resultData.summary, job.summary);

		// Model context <untrusted-job-result> stays capped at 1,500 chars
		const inner = /<untrusted-job-result>\n([\s\S]*)\n<\/untrusted-job-result>/.exec(
			resultData.text ?? "",
		)?.[1];
		assert.ok(inner !== undefined);
		assert.ok(inner.length <= 1500, `model result length=${inner.length}`);

		// Chat DTO and sidebar activity skip the silent scheduled routine result
		assert.equal(entryDto(resultRaw), undefined);
		assert.deepEqual(
			entryDtos(rawEntries).filter((dto) => dto.kind === "job-result"),
			[],
		);
		const activity = summarizeActivity(undefined, [...rawEntries].reverse(), 0);
		assert.equal(activity.preview, "");

		// Test run on the same silent routine still surfaces in chat DTOs
		const testStart = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", clock.t),
			ctx,
		);
		assert.equal(testStart.error, undefined);
		await until(async () => (await runsOf(bot)).length === 2, 5000, "test run finished");
		const afterEntries = (await bot.root.entries({}, 100, undefined, ctx)).items;
		const visibleResults = entryDtos(afterEntries).filter((dto) => dto.kind === "job-result");
		assert.equal(visibleResults.length, 1);
		assert.ok(
			visibleResults[0]?.summary.length > 1500 && visibleResults[0]?.summary.length <= 4000,
		);
	});
});
