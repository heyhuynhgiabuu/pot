// Memory upkeep (P4): an optional `until` on a saved note and the durable sweep task that deletes the note after that
// day. Validated at the tool boundary in the owner's time zone, rendered inside the section's byte budget, stored with
// its sweep task in one commit, and swept exactly once across a restart. Faux provider, sandbox off, a controllable
// harness clock ("time passes" = move the clock + `resume()`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, TaskId } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { fileCredentialStore } from "../src/core/credentials.ts";
import type { BotHarness } from "../src/core/harness.ts";
import { openBotHarness } from "../src/core/harness.ts";
import {
	BotMemoryDoc,
	MAX_SECTION_BYTES,
	MEMORY_SWEEP_TASK_KIND,
	MEMORY_TOOL_DESCRIPTION,
	Memory,
	renderMemory,
	sweepDeadline,
	UserMemoryDoc,
} from "../src/core/memory.ts";
import { createBotModels } from "../src/core/models.ts";
import { localDay } from "../src/core/schedule.ts";
import { messageText } from "../src/core/text.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";
import { until as waitUntil } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const HCM = "Asia/Ho_Chi_Minh"; // +07, no daylight saving
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
/** Fri 20 Nov 2026, 10:00 in Ho Chi Minh (03:00Z). */
const START = utc(2026, 11, 20, 3, 0);

class Clock {
	t: number;
	constructor(t: number) {
		this.t = t;
	}
	now = () => this.t;
}

type Opened = BotHarness & {
	/** Queue the faux responses for the next request(s). */
	script(steps: FauxResponseStep[]): void;
	/** The `memory` section as of each model request, in order (undefined = no section). */
	requests: (string | undefined)[];
};

/** A bot harness with the Memory extension over a faux provider that records the memory section per request. */
async function openMemoryBot(dataDir: string, clock: Clock): Promise<Opened> {
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const requests: (string | undefined)[] = [];
	const record = (step: FauxResponseStep): FauxResponseStep => {
		return (context, options, state, model) => {
			const sections: Record<string, string> = {};
			for (const message of context.messages) {
				if (message.role !== "system") continue;
				for (const [key, value] of Object.entries(message.sections ?? {})) {
					if (value === null) delete sections[key];
					else sections[key] = value;
				}
			}
			requests.push(sections.memory);
			return typeof step === "function" ? step(context, options, state, model) : step;
		};
	};
	const script = (steps: FauxResponseStep[]) => faux.setResponses(steps.map(record));
	script([]);
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: clock.now,
	});
	return { ...bot, script, requests };
}

let requestCounter = 0;

/** Run one prompt on `conversation` and return the last tool result of that conversation (text + isError). */
async function callTool(
	bot: Opened,
	conversation: Conversation,
	name: string,
	args: Record<string, string>,
) {
	bot.script([
		fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const submission = await conversation.submit(
		{ type: "input", content: `call ${name}`, requestId: `memory-until:${++requestCounter}` },
		ctx,
	);
	const settled = await submission.wait(ctx);
	assert.equal(settled.status, "done");
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 500, undefined) /* newest first */,
		ctx,
	);
	const results = page.items.filter((entry) => ToolResultEntry.is(entry));
	const message = results.at(0)?.model?.[0];
	assert.equal(message?.role, "toolResult");
	return { text: messageText(message), isError: message?.role === "toolResult" && message.isError };
}

const add = (bot: Opened, args: Record<string, string>) =>
	callTool(bot, bot.root, "memory", { action: "add", ...args });

const remove = (bot: Opened, id: string) =>
	callTool(bot, bot.root, "memory", { action: "remove", id });

/** Live sweep tasks of one conversation (non-terminal and non-completing). */
async function liveSweeps(bot: Opened, conversation = bot.root.id) {
	const page = await bot.harness.commit(
		(tx) =>
			tx.scanTasks({ conversationId: conversation, kind: MEMORY_SWEEP_TASK_KIND }, 100, undefined),
		ctx,
	);
	return page.items.filter(
		(item) => item.state.status !== "terminal" && item.state.status !== "completing",
	);
}

/** The doc's live sweep task, once it is sleeping until `at` (a fresh task is `running`/`pending` first). */
async function sweepSleepingUntil(bot: Opened, at: number, scope: "bot" | "user" = "bot") {
	const docOf = async () =>
		scope === "bot"
			? await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx)
			: await bot.harness.snapshot(UserMemoryDoc, ctx);
	let found: Awaited<ReturnType<typeof liveSweeps>>[number] | undefined;
	await waitUntil(
		async () => {
			const planned = (await docOf())?.sweepTask;
			found = (await liveSweeps(bot)).find((task) => Number(task.id) === planned);
			return found?.state.status === "sleeping" && found.state.until === at;
		},
		5000,
		`sweep sleeping until ${new Date(at).toISOString()}`,
	);
	return found;
}

/** Time passes: move the clock and let the harness wake what is due. */
const advanceTo = (bot: Opened, clock: Clock, at: number) => {
	clock.t = at;
	bot.harness.resume();
};

async function withDir(fn: (dataDir: string) => Promise<void>) {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-memory-until-"));
	try {
		await fn(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

// ── Part 2: the `until` parameter ─────────────────────────────────────────────────────────────────────────────

test("add stores until, renders it inside the note line, and plans one sweep task in the same commit", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			const saved = await add(bot, {
				scope: "bot",
				text: "In Da Nang this week",
				until: "2026-11-27",
			});
			assert.deepEqual(saved, { text: "saved as b1", isError: false });
			const doc = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.equal(doc?.notes[0]?.until, "2026-11-27");
			// The section the next request sees carries the stored day, inside the same line as the note.
			const section = bot.requests.at(-1) ?? "";
			assert.match(
				section,
				/- \[b1\] \(2026-11-20, saved by pi, until 2026-11-27\) In Da Nang this week/,
			);
			// One live sweep task, for the owner's next midnight after that day (HCM: 2026-11-28T00:00 = 17:00Z on the 27th).
			const deadline = sweepDeadline("2026-11-27", HCM);
			assert.equal(deadline, utc(2026, 11, 27, 17, 0));
			assert.equal(doc?.sweepTask !== undefined, true);
			await sweepSleepingUntil(bot, deadline);
			assert.equal(doc?.sweepAt, deadline); // A second expiring note with a later day does not add a task: the existing sweep wakes in time.
			const first = doc?.sweepTask;
			await add(bot, { scope: "bot", text: "Back home after", until: "2026-12-05" });
			const after = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.equal(after?.sweepTask, first);
			assert.equal((await liveSweeps(bot)).length, 1, "one sweep task per list");
			// A note without until adds no expiry and changes no task.
			await add(bot, { scope: "bot", text: "likes tea" });
			const plain = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.equal(plain?.notes[2]?.until, undefined);
			assert.equal(plain?.sweepTask, first);
		} finally {
			await bot.close();
		}
	});
});

test("until is validated at the tool boundary: a real future day in the owner's time zone, nothing stored on a refusal", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START); // 2026-11-20 10:00 in HCM
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			const bad: Record<string, RegExp> = {
				"2026-02-30": /not a date/,
				"2026-13-01": /not a date/,
				"2026-1-5": /not a date/,
				"next friday": /not a date/,
				"2026-11-20": /not in the future/, // today in the owner's zone
				"2026-11-19": /not in the future/,
			};
			for (const [until, pattern] of Object.entries(bad)) {
				const r = await add(bot, { scope: "bot", text: "x", until });
				assert.equal(r.isError, true, until);
				assert.match(r.text, pattern, until);
			}
			// Nothing was saved and no sweep task was created by a refused call.
			assert.equal(
				(await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx))?.notes.length ?? 0,
				0,
			);
			assert.equal((await liveSweeps(bot)).length, 0);
			// The refusal names the day it is in the owner's zone, so the model can correct itself.
			const refused = await add(bot, { scope: "bot", text: "x", until: "2026-11-19" });
			assert.match(refused.text, /2026-11-20 in Asia\/Ho_Chi_Minh/);
			// The owner's zone, not UTC: 2026-11-21 is still "tomorrow" in HCM though it has begun at UTC-12? No —
			// compare against a zone behind UTC: at 03:00Z it is still 2026-11-19 in Los Angeles.
			await bot.setOwnerTimezone("America/Los_Angeles");
			const la = await add(bot, { scope: "user", text: "at a conference", until: "2026-11-20" });
			assert.equal(la.isError, false, la.text);
			const user = await bot.harness.snapshot(UserMemoryDoc, ctx);
			assert.equal(user?.notes[0]?.until, "2026-11-20");
			assert.equal(localDay(clock.t, "America/Los_Angeles"), "2026-11-19");
			// Still refused a day earlier, which is "today" there.
			assert.match(
				(await add(bot, { scope: "user", text: "y", until: "2026-11-19" })).text,
				/2026-11-19 in America\/Los_Angeles/,
			);
		} finally {
			await bot.close();
		}
	});
});

test("an until year past MAX_UNTIL_YEAR is refused at the tool boundary, not by the commit that would sweep it", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			// The largest year a sweep can plan for: its deadline is the owner's midnight after the day, 9999-01-01, which
			// schedule.ts can still spell as YYYY-MM-DD. It must work end-to-end: stored, rendered, and a sweep task asleep.
			const last = await add(bot, { scope: "bot", text: "far off", until: "9998-12-31" });
			assert.deepEqual(last, { text: "saved as b1", isError: false });
			const stored = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.equal(stored?.notes[0]?.until, "9998-12-31");
			assert.match(bot.requests.at(-1) ?? "", /until 9998-12-31/);
			await sweepSleepingUntil(bot, sweepDeadline("9998-12-31", HCM));

			// The first failing year: 9999-12-31 would roll the calendar to year 10000, which the deadline cannot spell.
			// It is refused before anything is stored, so the failure is a clear message, not an opaque commit error.
			const tooFar = await add(bot, { scope: "bot", text: "too far", until: "9999-12-31" });
			assert.equal(tooFar.isError, true);
			assert.match(tooFar.text, /too far ahead: an until date may be at most year 9998/);
			// Any year past the cap is refused the same way, whatever the day.
			assert.match(
				(await add(bot, { scope: "bot", text: "x", until: "9999-01-01" })).text,
				/too far ahead/,
			);
			// Nothing was stored and the one sweep task still covers only the accepted note.
			const after = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.deepEqual(
				after?.notes.map((note) => note.until),
				["9998-12-31"],
			);
			assert.equal(after?.sweepAt, sweepDeadline("9998-12-31", HCM));
			assert.equal((await liveSweeps(bot)).length, 1);
		} finally {
			await bot.close();
		}
	});
});

test("remove re-plans the sweep: deleting the earlier note leaves one task asleep on the later deadline", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			const early = sweepDeadline("2026-11-27", HCM);
			const late = sweepDeadline("2026-12-05", HCM);
			await add(bot, { scope: "bot", text: "earlier", until: "2026-11-27" });
			await add(bot, { scope: "bot", text: "later", until: "2026-12-05" });
			// One task, asleep on the earlier deadline; the later note did not add a second one.
			const first = await sweepSleepingUntil(bot, early);
			assert.equal((await liveSweeps(bot)).length, 1);

			// Removing the earlier note must move the plan to the later one: the tool re-plans from the notes that remain.
			assert.deepEqual(await remove(bot, "b1"), { text: "removed b1", isError: false });
			const replanned = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.deepEqual(
				replanned?.notes.map((note) => note.id),
				["b2"],
			);
			assert.equal(replanned?.sweepAt, late, "the plan follows the note that is left");
			const sleeping = await sweepSleepingUntil(bot, late);
			assert.notEqual(
				sleeping?.id,
				first?.id,
				"a task for the removed deadline no longer owns the list",
			);
			// Exactly one task owns the list, and it wakes on the later deadline.
			const owned = (await liveSweeps(bot)).filter(
				(task) => Number(task.id) === replanned?.sweepTask,
			);
			assert.equal(owned.length, 1);
			const owner = owned[0];
			assert.ok(owner);
			assert.equal((owner.state as { until?: number }).until, late);

			// At the later deadline the remaining note goes and the list is left with no sweep.
			advanceTo(bot, clock, late);
			await waitUntil(
				async () =>
					(await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx))?.notes.length === 0,
				5000,
				"the remaining note is swept",
			);
			const done = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.equal(done?.sweepTask, undefined);
		} finally {
			await bot.close();
		}
	});
});

test("until counts inside the byte budget: a list of expiring notes cannot render past MAX_SECTION_BYTES", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			// Fill the user list with the longest notes, each expiring: the prefix budget rejects before the section grows.
			let rejected = "";
			for (let i = 0; i < 60 && !rejected; i++) {
				const r = await add(bot, {
					scope: "user",
					text: `${i}`.padEnd(500, "z"),
					until: "2026-12-05",
				});
				if (r.isError) rejected = r.text;
			}
			assert.match(rejected, /prompt budget/);
			const doc = await bot.harness.snapshot(UserMemoryDoc, ctx);
			const section = renderMemory([], doc?.notes ?? []) ?? "";
			assert.ok(
				Buffer.byteLength(section) <= MAX_SECTION_BYTES,
				`${Buffer.byteLength(section)} bytes`,
			);
			assert.match(
				section,
				/^Facts about the user \(shared by all bots\): \d+ of 50, \d+\.\d of 4 KB\.$/m,
			);
			// Every stored note's until is shown, so the count the model reads matches the list it sees.
			for (const note of doc?.notes ?? []) assert.match(section, new RegExp(`until ${note.until}`));
		} finally {
			await bot.close();
		}
	});
});

test("the tool description tells the model to use until only for a time-bound fact", () => {
	const description = Memory.tools?.find((tool) => tool.name === "memory")?.description ?? "";
	assert.equal(description, MEMORY_TOOL_DESCRIPTION);
	assert.match(description, /until \(YYYY-MM-DD/);
	assert.match(description, /Use until ONLY when the user states a fact that stops being true/);
	assert.match(description, /this week I am in Da Nang/);
	assert.match(description, /never for a lasting preference/);
	const parameters = Memory.tools?.find((tool) => tool.name === "memory")?.parameters as {
		properties?: Record<string, unknown>;
		required?: string[];
	};
	const until = parameters.properties?.until as { type?: string; description?: string } | undefined;
	assert.equal(until?.type, "string");
	assert.match(until?.description ?? "", /YYYY-MM-DD in the user's time zone/);
	// Optional: the model is not forced to pass it, and the tool set is unchanged (17 tools, no new one).
	assert.deepEqual(parameters.required ?? [], ["action"]);
});

// ── Part 3: the sweep task ────────────────────────────────────────────────────────────────────────────────────

test("the sweep deletes the note after its day, once, and reschedules for the next-earliest until", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			await add(bot, { scope: "bot", text: "In Da Nang", until: "2026-11-27" });
			await add(bot, { scope: "bot", text: "Back home", until: "2026-12-05" });
			const firstDeadline = sweepDeadline("2026-11-27", HCM);
			const firstTask = await sweepSleepingUntil(bot, firstDeadline);

			// One second before the first deadline: nothing is swept.
			advanceTo(bot, clock, firstDeadline - 1000);
			await new Promise((resolve) => setTimeout(resolve, 50));
			const early = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.deepEqual(
				early?.notes.map((note) => note.text),
				["In Da Nang", "Back home"],
			);

			// At the deadline: the expired note goes, the later one stays, and a new task is planned for it.
			advanceTo(bot, clock, firstDeadline);
			await waitUntil(
				async () =>
					(await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx))?.notes.length === 1,
				5000,
				"the expired note is swept",
			);
			const swept = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.deepEqual(
				swept?.notes.map((note) => note.text),
				["Back home"],
			);
			const secondDeadline = sweepDeadline("2026-12-05", HCM);
			await sweepSleepingUntil(bot, secondDeadline);
			const rescheduled = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.notEqual(rescheduled?.sweepTask, firstTask?.id, "a new task owns the next deadline");
			assert.equal(rescheduled?.sweepAt, secondDeadline);
			assert.equal((await liveSweeps(bot)).length, 1, "still exactly one sweep task");
			// The swept note is gone from the next prompt too.
			await add(bot, { scope: "user", text: "a fact" });
			assert.doesNotMatch(bot.requests.at(-1) ?? "", /In Da Nang/);

			// The second deadline: the list is empty and no new task is left behind.
			advanceTo(bot, clock, secondDeadline);
			await waitUntil(
				async () =>
					(await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx))?.notes.length === 0,
				5000,
				"the last expiring note is swept",
			);
			const empty = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.equal(empty?.sweepTask, undefined);
			assert.equal(empty?.sweepAt, undefined);
			await waitUntil(async () => (await liveSweeps(bot)).length === 0, 5000, "no sweep task left");
		} finally {
			await bot.close();
		}
	});
});

test("a sweep whose deadline was overtaken by an earlier note ends without deleting anything", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		const bot = await openMemoryBot(dataDir, clock);
		try {
			await bot.setOwnerTimezone(HCM);
			await add(bot, { scope: "bot", text: "later", until: "2026-12-05" });
			const laterDeadline = sweepDeadline("2026-12-05", HCM);
			const old = await sweepSleepingUntil(bot, laterDeadline);
			// A new note with an earlier day replaces the plan. The sleeping old task is still there until it wakes:
			// it holds an invocation only at its deadline, so it ends then by finding it is no longer `sweepTask`.
			await add(bot, { scope: "bot", text: "earlier", until: "2026-11-27" });
			const earlyDeadline = sweepDeadline("2026-11-27", HCM);
			const current = await sweepSleepingUntil(bot, earlyDeadline);
			assert.notEqual(current?.id, old?.id);
			// At the earlier deadline only the earlier note goes: the overtaken task must not delete the later one early.
			advanceTo(bot, clock, earlyDeadline);
			await waitUntil(
				async () =>
					(await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx))?.notes.length === 1,
				5000,
				"only the earlier note is swept",
			);
			const doc = await bot.harness.snapshot(BotMemoryDoc, bot.root.id, ctx);
			assert.deepEqual(
				doc?.notes.map((note) => note.text),
				["later"],
			);
			// Exactly one sweep task remains: the one planned for the later note (the overtaken one ended).
			await waitUntil(
				async () => (await liveSweeps(bot)).length === 1,
				5000,
				"one sweep task left",
			);
			assert.equal((await liveSweeps(bot))[0]?.id, doc?.sweepTask);
		} finally {
			await bot.close();
		}
	});
});

test("restart: the sweeper survives a close and reopen over the same SQLite file and sweeps the note exactly once", async () => {
	await withDir(async (dataDir) => {
		const clock = new Clock(START);
		let open: Opened | undefined = await openMemoryBot(dataDir, clock);
		try {
			await open.setOwnerTimezone(HCM);
			await add(open, { scope: "user", text: "In Da Nang", until: "2026-11-27" });
			const deadline = sweepDeadline("2026-11-27", HCM);
			const planned = await open.harness.snapshot(UserMemoryDoc, ctx);
			assert.equal(planned?.notes.length, 1);
			const sleeping = await sweepSleepingUntil(open, deadline, "user");
			const taskId = planned?.sweepTask;
			assert.ok(taskId !== undefined);
			assert.equal(Number(sleeping?.id), taskId);
			await open.close();

			// Reopen over the same SQLite file: the note and the same single sweep task are still there, asleep.
			open = await openMemoryBot(dataDir, clock);
			const reopened = await open.harness.snapshot(UserMemoryDoc, ctx);
			assert.equal(reopened?.notes[0]?.text, "In Da Nang");
			assert.equal(reopened?.sweepTask, taskId, "no duplicate task after the restart");
			const live = await liveSweeps(open);
			assert.equal(live.length, 1, "one sweep task, not two");
			const [only] = live;
			assert.ok(only);
			assert.equal(Number(only.id), taskId);
			assert.equal(only.state.status, "sleeping", "still asleep on its stored deadline");
			assert.equal((only.state as { until?: number }).until, deadline);

			// Time passes while the process was down; the reopened harness wakes the stored task once.
			const second = open;
			advanceTo(second, clock, deadline + 60_000);
			await waitUntil(
				async () => (await second.harness.snapshot(UserMemoryDoc, ctx))?.notes.length === 0,
				5000,
				"the note is swept after the restart",
			);
			const after = await second.harness.snapshot(UserMemoryDoc, ctx);
			assert.equal(after?.notes.length, 0);
			assert.equal(after?.sweepTask, undefined);
			await waitUntil(
				async () => (await liveSweeps(second)).length === 0,
				5000,
				"no sweep task left after the restart",
			);
			// Exactly once: the same task is terminal, and nothing was created again for the empty list.
			const task = await second.harness.getTask(taskId as TaskId, ctx);
			assert.equal(task?.state.status, "terminal");
			await second.close();
		} finally {
			await open?.close().catch(() => {});
		}
	});
});
