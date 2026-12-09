// P0-7 "stop means stop everything" for one bot: POST /api/bots/:slug/abort also cancels the bot's ask_bot work and
// ends its RUNNING routine runs; it answers { stopped, notStopped }. Faux provider, controllable clock.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { botBySlug, createBot } from "../../src/core/bots.ts";
import { ROUTINE_TASK_KIND, readRoutine } from "../../src/core/routine-store.ts";
import { routineJitterMs } from "../../src/core/routines.ts";
import {
	ASK_ENTRY_KIND,
	ASK_NOTE_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_REPLY_TASK_KIND,
} from "../../src/core/team.ts";
import { messageText } from "../../src/core/text.ts";
import { stopLine } from "../../web/src/stop-line.ts";
import { until, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
const SUNDAY_EVENING = utc(2026, 11, 15, 12, 0);
const MON_7 = utc(2026, 11, 16, 0, 0);
const DAY = 24 * 3_600_000;
const NEWS = {
	name: "Morning mail",
	prompt: "Check the mail.",
	schedule: { kind: "weekdays", time: "07:00" },
};

type Env = Parameters<Parameters<typeof withServer>[0]>[0];

async function createRoutine(h: Env) {
	const result = await h.bot.harness.commit(
		(tx) => h.bot.routines.ops.create(tx, h.bot.root.id, NEWS as never, h.bot.now(), 0),
		ctx,
	);
	assert.equal(result.error, undefined, result.text);
}

async function tasksOf(h: Env, kind: string, conversationId?: ConversationId) {
	const page = await h.bot.harness.commit(
		(tx) => tx.scanTasks({ kind, ...(conversationId ? { conversationId } : {}) }, 100, undefined),
		ctx,
	);
	return page.items;
}

const live = (state: { status: string }) => state.status !== "terminal";

test("stop with a pending ask_bot: the delivery task ends, the question is reported, and no late reply is delivered", async () => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started = false;
	const step: FauxResponseStep = async (context, options) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "ask")
			return fauxAssistantMessage([fauxToolCall("ask_bot", { bot: "scribe", question: "q?" })], {
				stopReason: "toolUse",
			});
		if (text.startsWith("[from bot")) {
			started = true;
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(options?.signal?.reason ?? new Error("aborted"));
				if (options?.signal?.aborted) {
					onAbort();
					return;
				}
				options?.signal?.addEventListener("abort", onAbort, { once: true });
				void gate.then(resolve);
			});
			return fauxAssistantMessage("late answer");
		}
		return fauxAssistantMessage("ok");
	};
	await withServer(
		async (h) => {
			// A failing assertion must not leave the target blocked (the server would never close).
			try {
				h.bot.faux.setResponses(Array.from({ length: 30 }, () => step));
				await createBot(h.bot.harness, { slug: "scribe", name: "Scribe", role: "Scribe." });
				const scribe = await botBySlug(h.bot.harness, "scribe");
				assert.ok(scribe);
				await (
					await h.bot.root.submit({ type: "input", content: "ask", requestId: "stop:ask" }, ctx)
				).wait(ctx);
				await until(async () => started, 5000, "scribe working on the question");
				const before = (await tasksOf(h, ASK_REPLY_TASK_KIND)).filter((t) => live(t.state));
				assert.equal(before.length, 1, "one delivery task waits");

				const stop = await h.post("/api/bots/pi/abort");
				assert.equal(stop.status, 200);
				// Stage B1: Stop cancels Scribe's started ask and reports it under stopped.
				assert.deepEqual(stop.json.stopped, ["reply from Scribe"]);
				assert.deepEqual(stop.json.notStopped, []);
				const after = await h.bot.harness.getTask(before[0].id as TaskId, ctx);
				assert.equal(after?.state.status, "terminal");

				release();
				await h.bot.harness.waitForIdle(ctx);
				await new Promise((resolve) => setTimeout(resolve, 300));
				const page = await h.bot.root.commit(
					(tx) => tx.scanEntries({ conversationId: h.bot.root.id }, 200, undefined),
					ctx,
				);
				assert.equal(
					page.items.filter((entry) => entry.kind === ASK_REPLY_ENTRY_KIND).length,
					0,
					"no late reply reached the asker",
				);
			} finally {
				release();
			}
		},
		{ now: () => SUNDAY_EVENING },
	);
});

test("Stop cancels an incoming queued ask before freeing the target and notifies the asker once", async () => {
	let busy = false;
	let questionsStarted = 0;
	let retry: string | undefined;
	const step: FauxResponseStep = (context, options) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (text === "busy") {
			busy = true;
			return new Promise((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
					once: true,
				});
			});
		}
		if (last?.role === "toolResult" && text.startsWith("you already asked")) retry = text;
		if (text === "ask" || text.startsWith("[no answer from bot scribe]"))
			return fauxAssistantMessage([fauxToolCall("ask_bot", { bot: "scribe", question: "q?" })], {
				stopReason: "toolUse",
			});
		if (text.startsWith("[from bot pi]")) questionsStarted++;
		return fauxAssistantMessage("ok");
	};
	await withServer(async (h) => {
		h.bot.faux.setResponses(Array.from({ length: 30 }, () => step));
		const { conversation: scribe } = await createBot(h.bot.harness, {
			slug: "scribe",
			role: "Scribe.",
		});
		await scribe.submit({ type: "input", content: "busy", requestId: "stop:busy" }, ctx);
		await until(async () => busy, 5000, "scribe's busy turn");
		const started = await (
			await h.bot.root.submit({ type: "input", content: "ask", requestId: "stop:incoming" }, ctx)
		).wait(ctx);
		assert.equal(started.status, "done");
		const [delivery] = await tasksOf(h, ASK_REPLY_TASK_KIND, scribe.id);
		assert.ok(delivery && live(delivery.state));

		const stop = await h.post("/api/bots/scribe/abort");
		assert.equal(stop.status, 200);
		assert.deepEqual(stop.json, { ok: true, stopped: ["question from pi"], notStopped: [] });
		await h.bot.harness.waitForIdle(ctx);
		assert.match(retry ?? "", /you already asked bot scribe this question for this request/);
		assert.equal((await h.bot.harness.getTask(delivery.id, ctx))?.state.status, "terminal");
		const target = await scribe.entries({ order: "descending" }, 30, undefined, ctx);
		assert.equal(
			target.items.some((entry) => entry.kind === ASK_ENTRY_KIND),
			false,
		);
		assert.equal(questionsStarted, 0);
		const asker = await h.bot.root.entries({ order: "descending" }, 30, undefined, ctx);
		const notes = asker.items.filter((entry) => entry.kind === ASK_NOTE_ENTRY_KIND);
		assert.equal(notes.length, 1);
		assert.match(messageText(notes[0].model?.[0]), /stopped before the bot started/);
		const { askRequest } = delivery.input as { askRequest: string };
		const submission = await scribe.commit(
			(tx) => tx.submissionByRequest(scribe.id, askRequest),
			ctx,
		);
		assert.equal(submission, undefined, "Stop never submitted the question");
		await (
			await h.bot.root.submit({ type: "input", content: "ask", requestId: "stop:new-chain" }, ctx)
		).wait(ctx);
		await until(async () => questionsStarted === 1, 5000, "the same question in a new request");
	});
});

test("stop with three stuck ask_bot deliveries answers within ~5 s and reports all three", async () => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const started = new Set<string>();
	const slugs = ["scribe", "painter", "drawer"];
	const step: FauxResponseStep = async (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		const ask = /^ask (scribe|painter|drawer)$/.exec(text);
		if (ask)
			return fauxAssistantMessage(
				[fauxToolCall("ask_bot", { bot: ask[1], question: `${ask[1]}?` })],
				{
					stopReason: "toolUse",
				},
			);
		if (text.startsWith("[from bot")) {
			const who = slugs.find((slug) => text.includes(`${slug}?`));
			if (who) started.add(who);
			await gate;
			return fauxAssistantMessage("late answer");
		}
		return fauxAssistantMessage("ok");
	};
	await withServer(
		async (h) => {
			try {
				h.bot.faux.setResponses(Array.from({ length: 60 }, () => step));
				const targets = [
					["scribe", "Scribe"],
					["painter", "Painter"],
					["drawer", "Drawer"],
				] as const;
				for (const [slug, name] of targets)
					await createBot(h.bot.harness, { slug, name, role: "Works." });
				for (const [slug] of targets) {
					await (
						await h.bot.root.submit(
							{ type: "input", content: `ask ${slug}`, requestId: `stop:3:${slug}` },
							ctx,
						)
					).wait(ctx);
				}
				await until(async () => started.size === 3, 5000, "all three targets are working");

				const began = Date.now();
				const stop = await h.post("/api/bots/pi/abort");
				const took = Date.now() - began;
				assert.equal(stop.status, 200);
				assert.ok(took < 6000, `stop answered in ${took}ms, the budget is ~5 s`);
				assert.equal(stop.json.notStopped.length, 3);
				for (const [slug, name] of targets)
					assert.ok(
						stop.json.notStopped.some((line: string) => line.includes(name)),
						`${slug} is reported`,
					);
			} finally {
				release();
			}
		},
		{ now: () => SUNDAY_EVENING },
	);
});

test("stop during a running routine ends that run (skipped, with a note); the routine stays enabled with its next fire scheduled", async () => {
	let running = false;
	const step: FauxResponseStep = (context, options) => {
		const text = messageText(context.messages.at(-1));
		if (!text.includes('[Routine "')) return fauxAssistantMessage("ok");
		running = true;
		return new Promise((_resolve, reject) => {
			options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
		});
	};
	const clock = { t: SUNDAY_EVENING };
	await withServer(
		async (h) => {
			h.bot.faux.setResponses(Array.from({ length: 30 }, () => step));
			await h.bot.setOwnerTimezone("Asia/Ho_Chi_Minh");
			await createRoutine(h);
			clock.t = MON_7 + routineJitterMs(h.bot.root.id, "r1");
			h.bot.harness.resume();
			await until(async () => running, 5000, "the routine run started");

			const stop = await h.post("/api/bots/pi/abort");
			assert.equal(stop.status, 200);
			assert.equal(stop.json.ok, true);
			assert.deepEqual(stop.json.notStopped, []);
			assert.ok(stop.json.stopped.includes("routine Morning mail"));
			assert.equal(
				stop.json.stopped.filter((name: string) => name.includes("Morning mail")).join("\n"),
				"routine Morning mail",
			);

			await until(
				async () =>
					((await readRoutine(h.bot.harness, h.bot.root.id, "r1"))?.lastRuns ?? []).length === 1,
				5000,
				"the run recorded",
			);
			const routine = await readRoutine(h.bot.harness, h.bot.root.id, "r1");
			assert.equal(routine?.enabled, true);
			assert.equal(routine?.lastRuns[0].status, "skipped");
			assert.match(routine?.lastRuns[0].note ?? "", /stopped/);
			assert.equal(
				routine?.pending?.at,
				MON_7 + DAY + routineJitterMs(h.bot.root.id, "r1"),
				"next fire scheduled",
			);
			await until(
				async () => {
					const task = await h.bot.harness.getTask(routine?.pending?.task as never, ctx);
					return task?.state.status === "sleeping";
				},
				5000,
				"next task sleeping",
			);
		},
		{ now: () => clock.t },
	);
	void clock;
});

test("Stop skips a queued routine before freeing the bot and leaves the next fire scheduled", async () => {
	let running = false;
	const step: FauxResponseStep = (context, options) => {
		if (messageText(context.messages.at(-1)).replace(/^Complete this job[^\n]*\n\n/, "") !== "busy")
			return fauxAssistantMessage("ok");
		running = true;
		return new Promise((_resolve, reject) => {
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
				once: true,
			});
		});
	};
	const clock = { t: SUNDAY_EVENING };
	await withServer(
		async (h) => {
			h.bot.faux.setResponses(Array.from({ length: 10 }, () => step));
			await h.bot.setOwnerTimezone("Asia/Ho_Chi_Minh");
			await createRoutine(h);
			await h.bot.harness.commit(
				(tx) =>
					h.bot.jobs.ops.start(
						tx,
						h.bot.root.id,
						{ title: "Blocker", prompt: "busy", deadlineMs: 2 * DAY },
						"stop:blocker",
					),
				ctx,
			);
			await until(() => running);
			clock.t = MON_7 + routineJitterMs(h.bot.root.id, "r1");
			h.bot.harness.resume();
			await until(async () =>
				(await tasksOf(h, ROUTINE_TASK_KIND, h.bot.root.id)).some(
					({ state }) =>
						"checkpoint" in state && (state.checkpoint as { phase?: string })?.phase === "job",
				),
			);
			const stop = await h.post("/api/bots/pi/abort");
			assert.equal(stop.status, 200);
			assert.equal(stop.json.ok, true);
			assert.deepEqual(stop.json.notStopped, []);
			assert.ok(stop.json.stopped.includes("routine Morning mail"));
			assert.equal(
				stop.json.stopped.filter((name: string) => name.includes("Morning mail")).join("\n"),
				"routine Morning mail",
			);
			const routine = await readRoutine(h.bot.harness, h.bot.root.id, "r1");
			assert.deepEqual(routine?.lastRuns, [
				{
					at: MON_7 + routineJitterMs(h.bot.root.id, "r1"),
					status: "skipped",
					note: "stopped before it finished",
					review: "The run was skipped, so there was no result to verify.",
				},
			]);
			assert.equal(routine?.pending?.at, MON_7 + DAY + routineJitterMs(h.bot.root.id, "r1"));
			const transcript = (await h.get("/api/bots/pi/messages")).json.entries as { kind: string }[];
			assert.equal(
				transcript.some((entry) => entry.kind === "routine"),
				false,
			);
		},
		{ now: () => clock.t },
	);
});

test("a routine that is only waiting for its time is not touched by Stop", async () => {
	await withServer(
		async (h) => {
			await h.bot.setOwnerTimezone("Asia/Ho_Chi_Minh");
			await createRoutine(h);
			const routine = await readRoutine(h.bot.harness, h.bot.root.id, "r1");
			const pending = routine?.pending?.task as never;
			await until(
				async () => (await h.bot.harness.getTask(pending, ctx))?.state.status === "sleeping",
				5000,
				"sleeping",
			);
			const stop = await h.post("/api/bots/pi/abort");
			assert.equal(stop.status, 200);
			assert.deepEqual(stop.json, { ok: true, stopped: [], notStopped: [] });
			const task = await h.bot.harness.getTask(pending, ctx);
			assert.equal(task?.state.status, "sleeping");
			assert.equal(task?.abortRequested, false);
			assert.equal((await readRoutine(h.bot.harness, h.bot.root.id, "r1"))?.enabled, true);
			assert.equal((await tasksOf(h, ROUTINE_TASK_KIND)).filter((t) => live(t.state)).length, 1);
		},
		{ now: () => SUNDAY_EVENING },
	);
});

test("Stop is for the owner only: 401 without the cookie, and nothing is stopped", async () => {
	await withServer(async (h) => {
		const reply = await h.request("POST", "/api/bots/pi/abort", { cookie: false });
		assert.equal(reply.status, 401);
	});
});

test("stopLine: one plain line; nothing when nothing else was stopped", () => {
	assert.equal(
		stopLine({ stopped: ["reply from Researcher", "routine Morning mail"], notStopped: [] }),
		"Stopped: reply from Researcher, routine Morning mail.",
	);
	assert.equal(stopLine({ stopped: [], notStopped: ["routine X"] }), "Could not stop: routine X.");
	assert.equal(stopLine({ stopped: [], notStopped: [] }), undefined);
	assert.equal(stopLine(undefined), undefined);
});
