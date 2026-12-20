// Jobs S4 A/D: routine job admission, migration, restart, cancellation and bounded queueing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { defineTask, ToolResultEntry } from "@earendil-works/pi-durable";
import {
	APPROVAL_DECISION_ENTRY_KIND,
	ROUTINE_APPROVAL_TTL_MS,
	ROUTINE_AUTO_DENIED_NOTE,
} from "../src/core/approvals.ts";
import { updateBot } from "../src/core/bots.ts";
import {
	addComputerGrant,
	COMPUTER_GRANT_TTL_MS,
	readComputerGrants,
} from "../src/core/computer-grants.ts";
import { JobDoc, JobMetaDoc, readJob } from "../src/core/job-store.ts";
import { setPermissions } from "../src/core/permissions-store.ts";
import { type ReviewTarget, ROUTINE_SUGGESTION_ENTRY_KIND } from "../src/core/routine-feedback.ts";
import {
	ROUTINE_ENTRY_KIND,
	ROUTINE_MISSED_ENTRY_KIND,
	ROUTINE_TASK_KIND,
	RoutineDoc,
	RoutineIndexDoc,
	readRoutine,
} from "../src/core/routine-store.ts";
import { ROUTINE_QUEUE_MS } from "../src/core/routines.ts";
import { stopBackground } from "../src/core/stop-all.ts";
import { messageText } from "../src/core/text.ts";
import { egressDirFor } from "../src/sandbox/egress.ts";
import { runFoldersProvider, runStorage } from "../src/sandbox/run-folders.ts";
import { startWebServer } from "../src/web/app.ts";
import { approvalDto } from "../src/web/approvals-api.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { type JobFixture, jobFixture } from "./helpers/jobs-fixture.ts";
import { signIn, until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

test("an idle routine job watcher keeps its entry checkpoint without writing on timer ticks", async () => {
	await jobFixture(async (f) => {
		const routine = await create(f);
		await fire(f, routine.pending.at);
		await f.wait(async () => f.calls() === 1);
		const id = routine.pending.task as TaskId;
		await f.wait(async () => {
			const task = await f.bot().harness.getTask(id, ctx);
			return (
				task?.state.status === "running" &&
				(task.state.checkpoint as { heartbeat?: number }).heartbeat === 1
			);
		});
		const before = await f.bot().harness.getTask(id, ctx);
		for (let i = 0; i < 5; i++) await f.timers.advance(1000);
		assert.deepEqual((await f.bot().harness.getTask(id, ctx))?.state, before?.state);
		f.release();
		await f.wait(async () => (await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status === "done");
	});
});

test("routine titles truncate to 120 code units before job admission", async () => {
	await jobFixture(async (f) => {
		const routine = await create(f);
		await f
			.bot()
			.harness.commit(
				(tx) =>
					f
						.bot()
						.routines.ops.update(
							tx,
							f.bot().root.id,
							"r1",
							{ name: "🙂".repeat(80) },
							f.timers.now,
						),
				ctx,
			);
		await fire(f, routine.pending.at);
		await f.wait(async () => f.calls() === 1);
		const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
		assert.equal(job.title.length, 120);
		assert.ok(job.conversation);
		f.release();
		await f.wait(async () => (await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status === "done");
	});
});

test("main chat prompt update clears preauth and its following Test must ask again", async () => {
	await jobFixture(async (f) => {
		await create(f);
		await setPermissions(f.bot().harness, { computer: "ask" });
		await f.bot().harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).preauth = [
				{ kind: "computer", command: "pwd" },
			];
		}, ctx);
		f.bot().faux.setResponses(
			Array.from({ length: 30 }, () => (context, request, options, callContext) => {
				const user = messageText(context.messages.findLast((message) => message.role === "user"));
				if (user.includes("Owner update") || user.includes("Owner test")) {
					if (context.messages.at(-1)?.role === "toolResult")
						return fauxAssistantMessage("Scheduled.");
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"routine",
								user.includes("Owner update")
									? { action: "update", id: "r1", prompt: "Read different files" }
									: { action: "run", id: "r1" },
							),
						],
						{ stopReason: "toolUse" },
					);
				}
				const reply = computerReply();
				assert.ok(typeof reply === "function");
				return reply(context, request, options, callContext);
			}),
		);
		await (await f.bot().root.submit({ type: "input", content: "Owner update" }, ctx)).wait(ctx);
		assert.deepEqual((await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.preauth, []);
		const entries = (await f.bot().root.entries({}, 100, undefined, ctx)).items;
		assert.ok(
			entries.some(
				(entry) =>
					ToolResultEntry.is(entry) &&
					messageText(entry.model?.[0]).includes("cleared its Allowed without asking permissions"),
			),
		);
		await (await f.bot().root.submit({ type: "input", content: "Owner test" }, ctx)).wait(ctx);
		await f.wait(
			async () => (await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status === "needs-you",
		);
		const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
		assert.equal(
			(await f.bot().approvals.list(job.conversation as ConversationId))[0]?.kind,
			"computer",
		);
	});
});

for (const change of ["skill", "remove-skill", "same", "invalid", "empty"] as const)
	test(`routine ${change} edit handles its existing grants safely`, async () => {
		await jobFixture(async (f) => {
			await create(f);
			const grants = [
				{ kind: "computer" as const, command: "pwd" },
				{ kind: "web-get" as const, host: "example.com" },
			];
			await f.bot().harness.commit(async (tx) => {
				const doc = await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1");
				doc.preauth = change === "empty" ? [] : grants;
				if (change === "remove-skill") doc.skill = "old-skill";
			}, ctx);
			const params =
				change === "skill"
					? { skill: "new-skill" }
					: change === "remove-skill"
						? { skill: "" }
						: change === "invalid"
							? { prompt: "Changed", skill: "../invalid" }
							: change === "empty"
								? { prompt: "Changed" }
								: { prompt: "Check the files." };
			const result = await f
				.bot()
				.harness.commit(
					(tx) => f.bot().routines.ops.update(tx, f.bot().root.id, "r1", params, f.timers.now),
					ctx,
				);
			const clears = change === "skill" || change === "remove-skill";
			assert.deepEqual(
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.preauth,
				clears || change === "empty" ? [] : grants,
			);
			assert.equal(result.text.includes("cleared its Allowed without asking permissions"), clears);
		});
	});

for (const kind of ["user", "delegated", "routine"] as const)
	test(`${kind} job cannot use the routine tool`, async () => {
		await jobFixture(async (f) => {
			await create(f);
			f.bot().faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("routine", { action: "update", id: "r1", prompt: "Injected" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Stopped."),
			]);
			const id = await f
				.bot()
				.harness.commit(
					(tx) =>
						f
							.bot()
							.jobs.ops.start(
								tx,
								f.bot().root.id,
								{ title: "No routine access", prompt: "Change routines", kind },
								`routine-floor:${kind}`,
							),
					ctx,
				);
			await f.wait(
				async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.status === "done",
			);
			const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
			assert.ok(job);
			const child = await f.bot().harness.conversation(job.conversation as ConversationId, ctx);
			assert.ok(child);
			const entries = (await child.entries({}, 100, undefined, ctx)).items;
			assert.ok(
				entries.some(
					(entry) =>
						ToolResultEntry.is(entry) &&
						entry.model?.[0]?.role === "toolResult" &&
						entry.model[0].isError,
				),
			);
			assert.equal(
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.prompt,
				"Check the files.",
			);
		});
	});

for (const action of ["pause", "remove", "stop"] as const)
	for (const running of [false, true]) {
		if (action === "stop" && !running) continue;
		test(`missed Run now is cancelled by ${action} ${running ? "after restart while running" : "before admission"}`, async () => {
			await jobFixture(async (f) => {
				await create(f);
				let catchUpTask = 0;
				const change = () =>
					f.bot().harness.commit(async (tx) => {
						const doc = await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1");
						doc.missed = { at: f.timers.now - 60_000 };
						assert.equal(await f.bot().routines.ops.missed(tx, f.bot().root.id, "r1", true), true);
						catchUpTask = doc.catchUpTask ?? 0;
						assert.ok(catchUpTask);
						return running || action === "stop"
							? undefined
							: f.bot().routines.ops[action](tx, f.bot().root.id, "r1");
					}, ctx);
				let result = await change();
				if (running) {
					await f.wait(async () => f.calls() === 1);
					await f.reopen();
					await f.wait(async () => f.calls() === 2);
					assert.equal(
						(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.catchUpTask,
						catchUpTask,
					);
					if (action === "stop") await stopBackground(f.bot().harness, f.bot().root.id);
					else
						result = await f
							.bot()
							.harness.commit((tx) => f.bot().routines.ops[action](tx, f.bot().root.id, "r1"), ctx);
				}
				if (result) {
					assert.ok(result.cancel.includes(catchUpTask));
					await f.bot().routines.cancel(result.cancel);
				}
				await f.wait(
					async () =>
						(await f.bot().harness.getTask(catchUpTask as TaskId, ctx))?.state.status ===
						"terminal",
				);
				const jobs = await f.bot().jobs.ops.list(f.bot().root.id);
				if (running) assert.equal(jobs[0]?.status, "cancelled");
				else assert.equal(jobs.length, 0);
			});
		});
	}

const computerReply =
	(tool: "bash" | "write" = "bash"): FauxResponseStep =>
	(context) =>
		context.messages.at(-1)?.role === "toolResult"
			? fauxAssistantMessage("Finished safely.")
			: fauxAssistantMessage(
					[
						fauxToolCall(
							tool,
							tool === "bash"
								? { command: "pwd" }
								: { path: "routine-approved.txt", content: "owner approved" },
						),
					],
					{ stopReason: "toolUse" },
				);

async function routineCard(f: JobFixture) {
	await setPermissions(f.bot().harness, { computer: "ask" });
	f.bot().faux.setResponses(Array.from({ length: 20 }, () => computerReply("write")));
	const routine = await create(f);
	await fire(f, routine.pending.at);
	await f.wait(
		async () => (await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status === "needs-you",
	);
	const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
	const child = job.conversation as ConversationId;
	const [card] = await f.bot().approvals.list(child);
	return { routine, job, child, card };
}

type LegacyState =
	| {
			phase: "queue";
			delivery: { requestId: string; content: string; name: string; poll: boolean };
	  }
	| { phase: "await"; submission: number; requestId: string; content: string };

const legacyFire = (checkpoint: LegacyState) =>
	defineTask<
		{
			conversation: number;
			routine: string;
			at: number;
			mode: "scheduled";
		},
		LegacyState,
		null
	>({
		name: ROUTINE_TASK_KIND,
		version: 1,
		initial: () => checkpoint,
		phases: {
			queue: async () => {
				throw new Error("fixture definition must not execute");
			},
			await: async () => {
				throw new Error("fixture definition must not execute");
			},
		},
		abort: async () => {
			throw new Error("fixture definition must not execute");
		},
	});

async function create(f: JobFixture) {
	const bot = f.bot();
	const result = await bot.harness.commit(
		(tx) =>
			bot.routines.ops.create(
				tx,
				bot.root.id,
				{
					name: "Daily check",
					prompt: "Check the files.",
					schedule: { kind: "every", minutes: 5 },
				},
				f.timers.now,
				0,
			),
		ctx,
	);
	assert.equal(result.error, undefined, result.text);
	const routine = await readRoutine(bot.harness, bot.root.id, "r1");
	assert.ok(routine?.pending);
	return { ...routine, pending: routine.pending };
}

async function fire(f: JobFixture, at: number) {
	await f.timers.advance(at - f.timers.now);
	f.bot().harness.resume();
	await f.wait(async () =>
		(await f.bot().jobs.ops.list(f.bot().root.id)).some((job) => job.kind === "routine"),
	);
}

test("routine fire runs a job child and writes one passive result, never a routine input in the parent", async () => {
	await jobFixture(async (f) => {
		const routine = await create(f);
		await fire(f, routine.pending.at);
		await f.wait(async () => f.calls() === 1);
		const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
		assert.equal(job.kind, "routine");
		assert.equal(job.routineId, "r1");
		assert.equal(job.title, "Routine: Daily check");
		assert.equal(job.source, `routine:r1:${routine.pending.at}`);
		assert.equal(job.startBy, routine.pending.at + ROUTINE_QUEUE_MS);
		assert.equal(job.deadlineMs, 10 * 60_000);
		const meta = await f
			.bot()
			.harness.snapshot(JobMetaDoc, job.conversation as ConversationId, ctx);
		assert.equal(meta?.kind, "routine");
		assert.equal(meta?.routineId, "r1");
		f.release();
		await f.wait(
			async () =>
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
		);
		const stored = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
		assert.equal(stored?.lastRuns[0].status, "done");
		assert.equal(stored?.lastRuns[0].note, "Finished the job with evidence.");
		const entries = (await f.bot().root.entries({ order: "ascending" }, 100, undefined, ctx)).items;
		assert.deepEqual(
			entries.map((entry) => entry.kind),
			["job-started", "pibot.job-result"],
		);
		assert.equal(
			entries.some((entry) => entry.kind === ROUTINE_ENTRY_KIND),
			false,
		);
	});
});

test("startup fills old routine fields idempotently without replacing its live pending task or history", async () => {
	await jobFixture(async (f) => {
		const original = await create(f);
		await f.bot().harness.commit(async (tx) => {
			const doc = await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1");
			delete doc.preauth;
			delete doc.missedPolicy;
			delete doc.missed;
			doc.lastRuns.push({ at: f.timers.now - 1000, status: "quiet", note: "old history" });
			doc.cursor = "old cursor";
		}, ctx);
		await f.reopen();
		for (let i = 0; i < 2; i++) {
			await f.bot().routines.revive();
			const doc = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
			assert.equal(doc?.missedPolicy, "catch-up");
			assert.deepEqual(doc?.preauth, []);
			assert.equal(doc?.missed, null);
			assert.deepEqual(doc?.pending, original.pending);
			assert.deepEqual(doc?.lastRuns, [
				{ at: f.timers.now - 1000, status: "quiet", note: "old history" },
			]);
			assert.equal(doc?.cursor, "old cursor");
		}
		await fire(f, original.pending.at);
		await f.wait(async () => f.calls() === 1);
		const before = (await f.bot().jobs.ops.list(f.bot().root.id))[0];
		await f.reopen();
		await f.wait(async () => f.calls() === 2);
		f.release();
		await f.wait(
			async () =>
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 2,
		);
		const jobs = await f.bot().jobs.ops.list(f.bot().root.id);
		assert.equal(jobs.length, 1);
		assert.equal(jobs[0].conversation, before.conversation);
		assert.equal(jobs[0].status, "done");
		assert.equal(
			(await f.bot().root.entries({}, 100, undefined, ctx)).items.filter(
				(entry) => entry.kind === "pibot.job-result",
			).length,
			1,
		);
	});
});

for (const phase of ["queue", "await"] as const) {
	test(`legacy ${phase} checkpoint resumes without losing or duplicating its delivery`, async () => {
		await jobFixture(async (f) => {
			const routine = await create(f);
			await f.bot().harness.abortTask(routine.pending.task as TaskId, ctx);
			await f.reopen(async (bot) => {
				await bot.harness.commit(async (tx) => {
					const at = f.timers.now;
					const requestId = `routine:r1:${at}`;
					const content = "Legacy routine instructions.";
					const submission =
						phase === "await"
							? await bot.root.admit(tx, {
									type: "input",
									content,
									requestId,
									entry: {
										kind: ROUTINE_ENTRY_KIND,
										data: { routineId: "r1", name: routine.name, at },
									},
								})
							: undefined;
					const state: LegacyState =
						submission === undefined
							? {
									phase: "queue",
									delivery: { requestId, content, name: routine.name, poll: false },
								}
							: { phase: "await", submission: Number(submission), requestId, content };
					const task = await tx.createTask(
						legacyFire(state),
						{
							conversation: Number(bot.root.id),
							routine: "r1",
							at,
							mode: "scheduled" as const,
						},
						{ ownership: { kind: "conversation" }, conversationId: bot.root.id, background: true },
					);
					(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).pending = { task: Number(task), at };
				}, ctx);
			});
			await f.wait(async () => f.calls() === 1);
			f.release();
			await f.wait(
				async () =>
					(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
			);
			assert.equal(
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns[0].status,
				"done",
			);
			const jobs = await f.bot().jobs.ops.list(f.bot().root.id);
			assert.equal(jobs.length, phase === "queue" ? 1 : 0);
			assert.equal(
				(await f.bot().root.entries({}, 100, undefined, ctx)).items.filter(
					(entry) => entry.kind === ROUTINE_ENTRY_KIND,
				).length,
				phase === "await" ? 1 : 0,
			);
		});
	});
}

const resumedJobFire = (jobId: string, reviewTargets?: ReviewTarget[]) =>
	defineTask<
		{ conversation: number; routine: string; at: number; mode: "scheduled" | "catchup" | "test" },
		{ phase: "job"; jobId: string; reviewTargets?: ReviewTarget[] },
		null
	>({
		name: ROUTINE_TASK_KIND,
		version: 1,
		initial: () => ({ phase: "job", jobId, reviewTargets }),
		phases: {
			job: async () => {
				throw new Error("fixture definition must not execute");
			},
		},
		abort: async () => {
			throw new Error("fixture definition must not execute");
		},
	});

for (const summary of ["Finished the job.", "NOTHING_NEW", "Routine review finished."])
	test(`Stop records an already completed ${summary} job and keeps recurring scheduling alive across restart`, async () => {
		await jobFixture(async (f) => {
			const routine = await create(f);
			f.bot().faux.setResponses([fauxAssistantMessage(summary)]);
			await fire(f, routine.pending.at);
			await f.wait(
				async () =>
					(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
			);
			const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
			assert.equal(job.status, "done");
			const weekly = summary === "Routine review finished.";
			const change = "Check whether new reports arrived.";
			const target: ReviewTarget = {
				id: "r2",
				name: "Daily reports",
				skill: "daily-reports",
				scope: "bot",
				runs: [{ at: f.timers.now, status: "quiet", review: "No new reports arrived." }],
			};
			let interrupted = 0;
			await f.reopen(async (bot) => {
				const current = await readRoutine(bot.harness, bot.root.id, "r1");
				assert.ok(current?.pending);
				await bot.harness.abortTask(current.pending.task as TaskId, ctx);
				interrupted = await bot.harness.commit(async (tx) => {
					if (weekly) {
						const doc = await tx.doc(JobDoc, bot.root.id, job.id, job.id);
						doc.routineReview = true;
						doc.reviewNomination = JSON.stringify({ routineId: target.id, change });
						(await tx.doc(RoutineIndexDoc, bot.root.id)).ids.push(target.id);
						(await tx.doc(RoutineDoc, bot.root.id, target.id, target.id)).skill = target.skill;
					}
					const task = await tx.createTask(
						resumedJobFire(job.id, weekly ? [target] : undefined),
						{
							conversation: Number(bot.root.id),
							routine: "r1",
							at: routine.pending.at,
							mode: "scheduled" as const,
						},
						{ ownership: { kind: "conversation" }, conversationId: bot.root.id, background: true },
					);
					const doc = await tx.doc(RoutineDoc, bot.root.id, "r1", "r1");
					if (weekly) doc.weeklyReview = true;
					doc.pending = { task: Number(task), at: routine.pending.at };
					doc.lastRuns = [];
					return Number(task);
				}, ctx);
				await bot.harness.abortTask(interrupted as TaskId, ctx);
			});
			await f.wait(
				async () =>
					(await f.bot().harness.getTask(interrupted as TaskId, ctx))?.state.status === "terminal",
			);
			const recorded = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
			assert.deepEqual(recorded?.lastRuns, [
				{
					at: routine.pending.at,
					status: summary === "NOTHING_NEW" ? "quiet" : "done",
					note: weekly ? "Suggested a skill change." : summary,
					review:
						summary === "NOTHING_NEW"
							? "Nothing new was reported. The bot did not include a verification check."
							: "The bot did not include a verification check.",
					work: { conversation: job.conversation, startedAt: job.startedAt, endedAt: job.endedAt },
				},
			]);
			if (weekly) {
				const bot = f.bot();
				assert.equal(
					(await readJob(bot.harness, bot.root.id, job.id))?.reviewNomination,
					undefined,
				);
				const suggestions = (await bot.root.entries({}, 100, undefined, ctx)).items.filter(
					(entry) => entry.kind === ROUTINE_SUGGESTION_ENTRY_KIND,
				);
				assert.deepEqual(
					suggestions.map((entry) => entry.data),
					[{ ...target, change, at: f.timers.now }],
				);
			}
			assert.ok(recorded?.pending && recorded.pending.task !== interrupted);
			const next = recorded.pending;
			await f.reopen();
			assert.deepEqual((await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.pending, next);
			assert.equal((await f.bot().jobs.ops.list(f.bot().root.id)).length, 1);
			if (weekly) return;
			await fire(f, next.at);
			await f.wait(async () => f.calls() === 1);
			f.release();
			await f.wait(
				async () =>
					(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 2,
			);
		});
	});

for (const mode of ["catchup", "test"] as const)
	for (const once of [false, true])
		for (const running of [false, true])
			test(`aborted ${once ? "one-shot" : "recurring"} ${mode} records history ${running ? "after running and restart" : "before admission"}`, async () => {
				await jobFixture(async (f) => {
					await f.bot().setOwnerTimezone("UTC");
					await create(f);
					if (once) {
						const updated = await f.bot().harness.commit(
							(tx) =>
								f.bot().routines.ops.update(
									tx,
									f.bot().root.id,
									"r1",
									{
										schedule: {
											kind: "once",
											at: new Date(f.timers.now + 5 * 60_000).toISOString().slice(0, 16),
										},
									},
									f.timers.now,
								),
							ctx,
						);
						assert.equal(updated.error, undefined, updated.text);
						await f.bot().routines.cancel(updated.cancel);
					}
					if (mode === "catchup") {
						await f.bot().harness.commit(async (tx) => {
							(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).missedPolicy = "ask";
						}, ctx);
						await f.timers.advance(70 * 60_000);
						f.bot().harness.resume();
						await f.wait(
							async () => !!(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.missed,
						);
					}
					const before = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
					assert.ok(before);
					const begin = (
						bot: Pick<ReturnType<JobFixture["bot"]>, "harness" | "routines" | "root">,
					) =>
						bot.harness.commit(async (tx) => {
							if (mode === "test") {
								const result = await bot.routines.ops.test(tx, bot.root.id, "r1", f.timers.now);
								assert.ok(result.task, result.text);
								return result.task;
							}
							assert.equal(await bot.routines.ops.missed(tx, bot.root.id, "r1", true), true);
							const task = (await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).catchUpTask;
							assert.ok(task);
							return task;
						}, ctx);
					let task = 0;
					if (running) {
						task = await begin(f.bot());
						await f.wait(async () => f.calls() === 1);
						await f.reopen();
						await f.wait(async () => f.calls() === 2);
						await f.bot().harness.abortTask(task as TaskId, ctx);
					} else
						await f.reopen(async (bot) => {
							task = await begin(bot);
							await bot.harness.abortTask(task as TaskId, ctx);
						});
					await f.wait(
						async () =>
							(await f.bot().harness.getTask(task as TaskId, ctx))?.state.status === "terminal",
					);
					const after = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
					assert.ok(after);
					assert.equal(after.lastRuns.length, before.lastRuns.length + 1);
					assert.equal(after.lastRuns.at(-1)?.status, "skipped");
					assert.match(after.lastRuns.at(-1)?.note ?? "", /stopped before it finished/);
					assert.equal(mode === "test" ? after.testing : after.catchUpTask, null);
					assert.deepEqual(after.pending, before.pending, "the independent schedule stays intact");
					if (once && mode === "catchup") assert.equal(after.done?.status, "skipped");
					else assert.equal(after.done, null);
					const jobs = await f.bot().jobs.ops.list(f.bot().root.id);
					assert.equal(jobs.length, running ? 1 : 0);
					if (running) {
						assert.equal(jobs[0].status, "cancelled");
						assert.equal(
							(await f.bot().harness.getTask(jobs[0].task as TaskId, ctx))?.state.status,
							"terminal",
						);
					}
					await f.reopen();
					assert.deepEqual(
						(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns,
						after.lastRuns,
					);
					assert.deepEqual(
						(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.done,
						after.done,
					);
				});
			});

for (const mode of ["catchup", "test"] as const)
	for (const summary of ["Finished the job.", "NOTHING_NEW"])
		test(`aborted ${mode} preserves its already completed ${summary} result after restart`, async () => {
			await jobFixture(async (f) => {
				const routine = await create(f);
				f.bot().faux.setResponses([fauxAssistantMessage(summary)]);
				await fire(f, routine.pending.at);
				await f.wait(
					async () =>
						(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
				);
				const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
				let interrupted = 0;
				await f.reopen(async (bot) => {
					const current = await readRoutine(bot.harness, bot.root.id, "r1");
					assert.ok(current?.pending);
					await bot.harness.abortTask(current.pending.task as TaskId, ctx);
					interrupted = await bot.harness.commit(async (tx) => {
						const task = await tx.createTask(
							resumedJobFire(job.id),
							{ conversation: Number(bot.root.id), routine: "r1", at: routine.pending.at, mode },
							{
								ownership: { kind: "conversation" },
								conversationId: bot.root.id,
								background: true,
							},
						);
						const doc = await tx.doc(RoutineDoc, bot.root.id, "r1", "r1");
						doc.pending = null;
						doc.enabled = false;
						doc.schedule = { kind: "once", at: "2026-11-21T12:05" };
						doc.lastRuns = [];
						if (mode === "catchup") doc.catchUpTask = Number(task);
						else doc.testing = Number(task);
						return Number(task);
					}, ctx);
					await bot.harness.abortTask(interrupted as TaskId, ctx);
				});
				await f.wait(
					async () =>
						(await f.bot().harness.getTask(interrupted as TaskId, ctx))?.state.status ===
						"terminal",
				);
				const doc = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
				assert.ok(doc);
				const status = mode === "test" ? "test" : summary === "NOTHING_NEW" ? "quiet" : "done";
				assert.equal(doc.lastRuns.length, 1);
				assert.equal(doc.lastRuns[0].status, status);
				assert.ok(doc.lastRuns[0].note.endsWith(summary));
				assert.equal(mode === "test" ? doc.testing : doc.catchUpTask, null);
				if (mode === "catchup") assert.deepEqual(doc.done, { at: routine.pending.at, status });
				else assert.equal(doc.done, null);
				await f.reopen();
				assert.deepEqual(
					(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns,
					doc.lastRuns,
				);
				assert.deepEqual(
					(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.done,
					doc.done,
				);
				assert.equal((await f.bot().jobs.ops.list(f.bot().root.id)).length, 1);
			});
		});

for (const stop of ["job cancel", "Stop everything", "fire abort"] as const) {
	test(`${stop} cancels the routine child and records skipped without disabling its schedule`, async () => {
		await jobFixture(async (f) => {
			const routine = await create(f);
			await fire(f, routine.pending.at);
			await f.wait(async () => f.calls() === 1);
			const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
			if (stop === "Stop everything") {
				const summary = await stopBackground(f.bot().harness, f.bot().root.id);
				assert.deepEqual(summary, { stopped: ["routine Daily check"], notStopped: [] });
				const jobTask = await f.bot().harness.getTask(job.task as TaskId, ctx);
				const fireTask = await f.bot().harness.getTask(routine.pending.task as TaskId, ctx);
				assert.equal(jobTask?.state.status, "terminal");
				assert.equal(fireTask?.state.status, "terminal");
			} else
				await f
					.bot()
					.harness.abortTask(
						(stop === "fire abort" ? routine.pending.task : job.task) as TaskId,
						ctx,
					);
			await f.wait(
				async () =>
					(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
			);
			assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.status, "cancelled");
			const stored = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
			assert.deepEqual(stored?.lastRuns, [
				{
					at: routine.pending.at,
					status: "skipped",
					note: "stopped before it finished",
					review: "The run was skipped, so there was no result to verify.",
					work: {
						conversation: job.conversation,
						startedAt: job.startedAt,
						endedAt: f.timers.now,
					},
				},
			]);
			assert.equal(stored?.enabled, true);
			assert.equal(stored?.consecutiveFailures, 0);
			assert.ok(stored?.pending && stored.pending.at > routine.pending.at);
		});
	});
}

for (const waiting of [false, true]) {
	test(`Jobs Stop endpoint seals a ${waiting ? "needs-you" : "running"} routine and its schedule continues`, async () => {
		await jobFixture(async (f) => {
			const bot = f.bot();
			if (waiting) {
				await setPermissions(bot.harness, { computer: "ask" });
				bot.faux.setResponses([computerReply("write"), fauxAssistantMessage("Waiting")]);
			}
			const routine = await create(f);
			await fire(f, routine.pending.at);
			await f.wait(async () =>
				waiting
					? (await bot.jobs.ops.list(bot.root.id))[0]?.status === "needs-you"
					: f.calls() === 1,
			);
			const [job] = await bot.jobs.ops.list(bot.root.id);
			assert.equal(job.status, waiting ? "needs-you" : "running");
			const child = job.conversation as ConversationId;
			const approvals = await bot.approvals.list(child);
			assert.deepEqual(
				approvals.map((card) => card.status),
				waiting ? ["pending"] : [],
			);
			const provider = runFoldersProvider(runStorage(path.join(f.dir, "state", "vm", "pi.raw")));
			const file = `/r1/${job.id}/progress.txt`;
			const handle = await provider.open(file, "w+");
			try {
				await handle.writeFile("progress");
				const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
				const web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, log: () => {} });
				try {
					const reply = await fetch(`${web.url}/api/bots/pi/jobs/${job.id}/stop`, {
						method: "POST",
						headers: {
							Origin: web.url,
							Cookie: await signIn(web),
							"Content-Type": "application/json",
						},
						body: "{}",
					});
					const result = (await reply.json()) as { job: { status: string } };
					assert.equal(reply.status, 200, JSON.stringify(result));
					assert.equal(result.job.status, "cancelled");
				} finally {
					await web.close();
				}
				await assert.rejects(handle.writeFile("late write"), { code: "EROFS" });
				await assert.rejects(provider.open(file, "a"), { code: "EROFS" });
				assert.deepEqual(
					(await bot.approvals.list(child)).map((card) => card.status),
					waiting ? ["cancelled"] : [],
				);
				await f.wait(
					async () => (await readRoutine(bot.harness, bot.root.id, "r1"))?.lastRuns.length === 1,
				);
				const stored = await readRoutine(bot.harness, bot.root.id, "r1");
				assert.equal(stored?.lastRuns[0]?.status, "skipped");
				assert.equal(stored?.lastRuns[0]?.note, "stopped before it finished");
				assert.equal(stored?.lastRuns[0]?.at, routine.pending.at);
				assert.equal(stored?.enabled, true);
				assert.ok(stored?.pending && stored.pending.at > routine.pending.at);
			} finally {
				await handle.close();
			}
		});
	});
}

for (const action of ["pause", "edit", "delete"] as const)
	test(`${action} during a running routine job waits for cancellation without a bogus skipped run`, async () => {
		await jobFixture(async (f) => {
			const routine = await create(f);
			await fire(f, routine.pending.at);
			await f.wait(async () => f.calls() === 1);
			const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
			const result = await f
				.bot()
				.harness.commit(
					(tx) =>
						action === "pause"
							? f.bot().routines.ops.pause(tx, f.bot().root.id, "r1")
							: action === "delete"
								? f.bot().routines.ops.remove(tx, f.bot().root.id, "r1")
								: f
										.bot()
										.routines.ops.update(
											tx,
											f.bot().root.id,
											"r1",
											{ schedule: { kind: "every", minutes: 10 } },
											f.timers.now,
										),
					ctx,
				);
			await f.bot().routines.cancel(result.cancel);
			assert.equal(
				(await f.bot().harness.getTask(routine.pending.task as TaskId, ctx))?.state.status,
				"terminal",
			);
			assert.equal(
				(await f.bot().harness.getTask(job.task as TaskId, ctx))?.state.status,
				"terminal",
			);
			assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.status, "cancelled");
			const stored = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
			if (action === "delete") assert.equal(stored, undefined);
			else assert.deepEqual(stored?.lastRuns, []);
		});
	});

test("Stop preserves the missed catch-up attribution while recording its one skipped run", async () => {
	await jobFixture(async (f) => {
		const routine = await create(f);
		await fire(f, routine.pending.at + 2 * 60 * 60_000);
		await f.wait(async () => f.calls() === 1);
		const summary = await stopBackground(f.bot().harness, f.bot().root.id);
		assert.deepEqual(summary, { stopped: ["routine Daily check"], notStopped: [] });
		const stored = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
		assert.equal(stored?.catchUpFor, routine.pending.at);
		assert.equal(stored?.lastRuns.length, 1);
		assert.equal(stored?.lastRuns[0].status, "skipped");
		assert.match(stored?.lastRuns[0].note ?? "", /^caught up: missed .*stopped before it finished/);
	});
});

test("a stopped scheduled catch-up fire records its missed slot before admitting a job", async () => {
	await jobFixture(async (f) => {
		const routine = await create(f);
		const at = routine.pending.at;
		await f.bot().harness.abortTask(routine.pending.task as TaskId, ctx);
		await f.timers.advance(at + 2 * 60 * 60_000 - f.timers.now);
		await f.reopen(async (bot) => {
			const stoppedCatchUp = defineTask<
				{ conversation: number; routine: string; at: number; mode: "scheduled" },
				{ phase: "fire"; caughtUpAt: number },
				null
			>({
				name: ROUTINE_TASK_KIND,
				version: 1,
				initial: () => ({ phase: "fire", caughtUpAt: at }),
				phases: {
					fire: async () => {
						throw new Error("fixture definition must not execute");
					},
				},
				abort: async () => {
					throw new Error("fixture definition must not execute");
				},
			});
			await bot.harness.commit(async (tx) => {
				const task = await tx.createTask(
					stoppedCatchUp,
					{ conversation: Number(bot.root.id), routine: "r1", at, mode: "scheduled" as const },
					{ ownership: { kind: "conversation" }, conversationId: bot.root.id, background: true },
				);
				const doc = await tx.doc(RoutineDoc, bot.root.id, "r1", "r1");
				doc.catchUpFor = at;
				doc.pending = { task: Number(task), at };
				doc.stoppedFires = [Number(task)];
			}, ctx);
		});
		await f.wait(
			async () =>
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
		);
		const stored = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
		assert.equal(stored?.lastRuns[0]?.at, at);
		assert.equal(stored?.lastRuns[0]?.status, "skipped");
		assert.match(
			stored?.lastRuns[0]?.note ?? "",
			/^caught up: missed .*stopped before it finished/,
		);
		assert.deepEqual(await f.bot().jobs.ops.list(f.bot().root.id), []);
	});
});

test("a routine job still queued at its planned time plus 30 minutes skips without creating a child, across restart", async () => {
	await jobFixture(async (f) => {
		await f.start();
		await f.wait(async () => f.calls() === 1);
		const routine = await create(f);
		await fire(f, routine.pending.at);
		await f.wait(async () =>
			(await f.bot().jobs.ops.list(f.bot().root.id)).some(
				(job) => job.kind === "routine" && job.status === "queued",
			),
		);
		await f.reopen();
		await f.wait(async () => f.calls() === 2);
		await f.timers.advance(ROUTINE_QUEUE_MS);
		f.bot().harness.resume();
		await f.wait(
			async () =>
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
		);
		const job = (await f.bot().jobs.ops.list(f.bot().root.id)).find(
			(job) => job.kind === "routine",
		);
		assert.equal(job?.status, "failed");
		assert.equal(job?.conversation, 0);
		assert.equal(job?.error, "bot busy too long");
		const result = (await f.bot().root.entries({}, 100, undefined, ctx)).items.find(
			(entry) =>
				entry.kind === "pibot.job-result" && (entry.data as { jobId?: string })?.jobId === job?.id,
		);
		assert.ok(result);
		assert.equal(result.model, undefined, "busy-skips never enter the parent model context");
		assert.deepEqual((await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns, [
			{
				at: routine.pending.at,
				status: "skipped",
				note: "bot busy too long",
				review: "The run was skipped, so there was no result to verify.",
			},
		]);
		f.release();
	});
});

for (const overdue of [false, true])
	test(
		overdue
			? "a routine that waited for a slot expires when its queue poll is overdue on reopen"
			: "a routine that waited for a slot expires across restart after the slot frees",
		async () => {
			await jobFixture(async (f) => {
				const blocker = await f.start();
				await f.wait(async () => f.calls() === 1);
				const routine = await create(f);
				await fire(f, routine.pending.at);
				const readScheduled = async () => {
					const { root, jobs } = f.bot();
					return (await jobs.ops.list(root.id)).find((job) => job.kind === "routine");
				};
				const scheduled = await readScheduled();
				assert.ok(scheduled?.startBy);
				const deadline = scheduled.startBy;
				// Signal-driven queue sleeps on `JobSlotFreedSignal` (bounded by `startBy` / optional `queuePollMs`).
				await f.wait(async () => {
					const task = await f.bot().harness.getTask(scheduled.task as TaskId, ctx);
					return task?.state.status === "sleeping";
				});
				if (overdue) {
					// Advance past deadline while slot is still occupied, then reopen overdue.
					await f.reopen(async () => {
						f.timers.now = deadline + 5 * 60_000;
					});
				} else {
					// Advance near deadline while blocker still holds the slot, reopen, verify routine stays queued,
					// then move past deadline and free the slot: signal wakeup after restart expires it via waitedForSlot.
					await f.timers.advance(deadline - f.timers.now - 100);
					assert.equal((await readScheduled())?.status, "queued");
					await f.reopen();
					await f.wait(async () => f.calls() === 2);
					assert.equal(
						(await readScheduled())?.status,
						"queued",
						"routine stays queued across restart",
					);
					f.timers.now = deadline + 1;
					f.release();
					await f.wait(async () => {
						const { jobs, root } = f.bot();
						return (await jobs.ops.read(root.id, blocker))?.status === "done";
					});
				}
				await f.wait(async () => (await readScheduled())?.status !== "queued");
				const job = await readScheduled();
				assert.equal(job?.conversation, 0, "the overdue routine must not create a child");
				assert.equal(job?.status, "failed");
				assert.equal(job?.error, "bot busy too long");
				await f.wait(
					async () =>
						(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
				);
				assert.deepEqual((await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns, [
					{
						at: routine.pending.at,
						status: "skipped",
						note: "bot busy too long",
						review: "The run was skipped, so there was no result to verify.",
					},
				]);
			});
		},
	);

for (const mode of ["ask", "auto", "allow-all"] as const)
	test(`global ${mode} mode ${mode === "ask" ? "disables" : "allows"} routine computer preauthorization`, async () => {
		await jobFixture(async (f) => {
			await setPermissions(f.bot().harness, { mode });
			f.bot().faux.setResponses(Array.from({ length: 20 }, () => computerReply()));
			const routine = await create(f);
			await f.bot().harness.commit(async (tx) => {
				(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).preauth = [
					{ kind: "computer", command: "pwd" },
				];
			}, ctx);
			await fire(f, routine.pending.at);
			await f.wait(
				async () =>
					(await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status ===
					(mode === "ask" ? "needs-you" : "done"),
			);
			const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
			const cards = await f.bot().approvals.list(job.conversation as ConversationId);
			assert.equal(cards.length, mode === "ask" ? 1 : 0);
			if (mode === "ask") assert.equal(cards[0]?.kind, "computer");
		});
	});

for (const invalid of [false, true])
	test(`routine computer preauthorization ${invalid ? "ignores a forced forbidden kind and still cards" : "allows a safe command without a card"}`, async () => {
		await jobFixture(async (f) => {
			await setPermissions(f.bot().harness, { computer: "ask" });
			f.bot().faux.setResponses(Array.from({ length: 20 }, () => computerReply()));
			const routine = await create(f);
			await f.bot().harness.commit(async (tx) => {
				const doc = await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1");
				doc.preauth = invalid
					? JSON.parse('[{"kind":"egress","command":"pwd"}]')
					: [{ kind: "computer", command: "pwd" }];
			}, ctx);
			await fire(f, routine.pending.at);
			await f.wait(
				async () =>
					(await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status ===
					(invalid ? "needs-you" : "done"),
			);
			const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
			const cards = await f.bot().approvals.list(job.conversation as ConversationId);
			assert.equal(cards.length, invalid ? 1 : 0);
			if (invalid) assert.equal(cards[0]?.kind, "computer");
			else {
				const child = await f.bot().harness.conversation(job.conversation as ConversationId, ctx);
				const entries = (await child?.entries({}, 100, undefined, ctx))?.items;
				assert.ok(
					entries?.some((entry) =>
						entry.model?.some(
							(message) =>
								message.role === "toolResult" &&
								!message.isError &&
								messageText(message).includes(`/pi.raw.runs/files/r1/${job.id}`),
						),
					),
				);
			}
		});
	});

test("a legacy wildcard grant is ignored and a runtime git output flag still requires approval", async () => {
	await jobFixture(async (f) => {
		await setPermissions(f.bot().harness, { computer: "ask" });
		f.bot().faux.setResponses(
			Array.from(
				{ length: 20 },
				() => (context) =>
					context.messages.at(-1)?.role === "toolResult"
						? fauxAssistantMessage("Waiting for approval.")
						: fauxAssistantMessage(
								[fauxToolCall("bash", { command: "git diff --output=flag-output.txt" })],
								{ stopReason: "toolUse" },
							),
			),
		);
		const routine = await create(f);
		await f.bot().harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).preauth = [
				{ kind: "computer", command: "git diff *" },
			];
		}, ctx);
		await fire(f, routine.pending.at);
		await f.wait(
			async () => (await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status === "needs-you",
		);
		const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
		const [card] = await f.bot().approvals.list(job.conversation as ConversationId);
		assert.equal(card.kind, "computer");
		assert.match(card.pathPreview, /git diff --output=flag-output.txt/);
	});
});

test("Allow at exactly expiresAt is denied in its decision commit, including a TTL race", async () => {
	await jobFixture(async (f) => {
		const { card, child } = await routineCard(f);
		f.timers.now = card.expiresAt - 1;
		const harness = f.bot().harness;
		const commit = harness.commit.bind(harness);
		harness.commit = async (operation, context) => {
			harness.commit = commit;
			f.timers.now = card.expiresAt;
			return commit(operation, context);
		};
		const decided = await f.bot().approvals.decide("pi", child, card.id, "allow");
		assert.equal(decided?.status, "denied");
		assert.equal(decided?.autoDenied, true);
		assert.equal(decided?.decidedAt, card.expiresAt);
		assert.equal(decided?.grantWritten, false);
		assert.equal(
			await f
				.bot()
				.harness.commit((tx) => tx.submissionByRequest(child, `approve:${card.id}`), ctx),
			undefined,
		);
	});
});

test("a routine card's final auto-denial drops its unused grant in the job's chat, not the same id of another chat", async () => {
	await jobFixture(async (f) => {
		const { job, child, card } = await routineCard(f);
		const dir = egressDirFor(f.dir, "pi");
		const grant = (conversation: number) => ({
			id: card.id,
			tool: card.method,
			argsHash: card.argsHash,
			expiresAt: card.expiresAt + COMPUTER_GRANT_TTL_MS,
			conversation,
		});
		addComputerGrant(dir, grant(Number(child)));
		addComputerGrant(dir, grant(Number(f.bot().root.id)));
		assert.deepEqual(
			readComputerGrants(dir)
				.map((g) => g.conversation)
				.sort(),
			[Number(child), Number(f.bot().root.id)].sort(),
			"both chats hold a grant before the denial",
		);
		await f.timers.advance(ROUTINE_APPROVAL_TTL_MS);
		await f.wait(
			async () => (await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.status === "failed",
		);
		assert.deepEqual(
			readComputerGrants(dir).map((g) => g.conversation),
			[Number(f.bot().root.id)],
		);
	});
});

test("seven process crashes while needs-you preserve exactly one routine job", {
	timeout: 90000,
}, async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-routine-crashes-"));
	try {
		for (let i = 0; i < 7; i++) {
			const child = spawn(
				process.execPath,
				[new URL("./helpers/routine-crash-child.ts", import.meta.url).pathname, dir],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let output = "";
			let errors = "";
			child.stdout.on("data", (chunk: Buffer) => {
				output += chunk.toString();
			});
			child.stderr.on("data", (chunk: Buffer) => {
				errors += chunk.toString();
			});
			try {
				await until(async () => {
					if (child.exitCode !== null)
						throw new Error(`routine crash helper exited: ${output}\n${errors}`);
					return output.includes("READY");
				}, 15000);
			} finally {
				if (child.exitCode === null && child.signalCode === null) {
					const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
					child.kill("SIGKILL");
					await ended;
				}
			}
		}
		const bot = await openFauxBot(dir, { now: () => 1_800_000_000_000 });
		try {
			await until(async () => (await bot.jobs.ops.list(bot.root.id))[0]?.status === "needs-you");
			const jobs = await bot.jobs.ops.list(bot.root.id);
			assert.equal(jobs.length, 1);
			const routine = await readRoutine(bot.harness, bot.root.id, "r1");
			assert.ok(routine?.pending);
			const fireId = routine.pending.task as TaskId;
			await until(async () => ((await bot.harness.getTask(fireId, ctx))?.restarts ?? 0) === 0);
			const fire = await bot.harness.getTask(routine.pending.task as TaskId, ctx);
			assert.equal(fire?.state.status, "running");
			assert.equal(routine.missed, null);
			assert.equal(routine.lastRuns.length, 0);
			assert.equal(
				(await bot.approvals.list(jobs[0].conversation as ConversationId)).filter(
					(card) => card.status === "pending",
				).length,
				1,
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("revival joins an already admitted job instead of treating its dead fire as missed", async () => {
	await jobFixture(async (f) => {
		await create(f);
		await setPermissions(f.bot().harness, { computer: "ask" });
		const pending = (await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.pending;
		assert.ok(pending);
		await f.bot().harness.abortTask(pending.task as TaskId, ctx);
		await f.bot().harness.waitForTask(pending.task as TaskId, ctx);
		f.timers.now = pending.at + 2 * 60 * 60_000;
		f.bot().faux.setResponses(Array.from({ length: 20 }, () => computerReply()));
		await f.bot().harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).missedPolicy = "ask";
			await f
				.bot()
				.jobs.ops.start(
					tx,
					f.bot().root.id,
					{ title: "Recovered routine", prompt: "Read files", kind: "routine", routineId: "r1" },
					`routine:r1:${pending.at}`,
				);
		}, ctx);
		await f.wait(
			async () => (await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status === "needs-you",
		);
		await f.reopen();
		await f.wait(
			async () =>
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.pending?.task !== pending.task,
		);
		assert.equal((await f.bot().jobs.ops.list(f.bot().root.id)).length, 1);
		const routine = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
		assert.equal(routine?.missed, null);
		assert.equal(routine?.lastRuns.length, 0);
	});
});

test("routine cards auto-deny finally after 24 hours across restart; waiting does not consume the run cap", async () => {
	await jobFixture(async (f) => {
		const { job, child, card } = await routineCard(f);
		assert.equal(card.origin, "routine");
		assert.equal(card.expiresAt, card.at + ROUTINE_APPROVAL_TTL_MS);
		assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.needsYouSince, card.at);
		await f.timers.advance(12 * 60 * 60_000);
		assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.status, "needs-you");
		await f.reopen();
		await f.timers.advance(12 * 60 * 60_000);
		await f.wait(
			async () => (await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.status === "failed",
		);
		const denied = await f.bot().approvals.get(child, card.id);
		assert.equal(denied?.status, "denied");
		assert.equal(denied?.autoDenied, true);
		assert.equal(denied?.decidedAt, f.timers.now);
		assert.equal(denied && approvalDto(denied).note, ROUTINE_AUTO_DENIED_NOTE);
		assert.equal((await f.bot().approvals.decide("pi", child, card.id, "allow"))?.status, "denied");
		assert.equal(
			(await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.error,
			ROUTINE_AUTO_DENIED_NOTE,
		);
		await f.wait(
			async () =>
				(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
		);
		assert.equal(
			(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns[0].note,
			ROUTINE_AUTO_DENIED_NOTE,
		);
		assert.ok(
			(await f.bot().root.entries({}, 100, undefined, ctx)).items.some(
				(entry) =>
					entry.kind === APPROVAL_DECISION_ENTRY_KIND &&
					(entry.data as { status?: string })?.status === "denied",
			),
		);
	});
});

for (const floor of ["ask", "never"] as const)
	test(`computer preauthorization cannot lift a bot's ${floor} floor`, async () => {
		await jobFixture(async (f) => {
			await updateBot(f.bot().harness, "pi", { computer: floor });
			f.bot().faux.setResponses(Array.from({ length: 20 }, () => computerReply()));
			const routine = await create(f);
			await f.bot().harness.commit(async (tx) => {
				(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).preauth = [
					{ kind: "computer", command: "pwd" },
				];
			}, ctx);
			await fire(f, routine.pending.at);
			await f.wait(async () =>
				["done", "needs-you"].includes((await f.bot().jobs.ops.list(f.bot().root.id))[0]?.status),
			);
			const [job] = await f.bot().jobs.ops.list(f.bot().root.id);
			const child = await f.bot().harness.conversation(job.conversation as ConversationId, ctx);
			if (floor === "ask") {
				assert.equal(job.status, "needs-you");
			} else {
				assert.ok(
					(await child?.entries({}, 100, undefined, ctx))?.items.some((entry) =>
						entry.model?.some((message) => message.role === "toolResult" && message.isError),
					),
				);
			}
			assert.equal(
				(await f.bot().approvals.list(job.conversation as ConversationId)).length,
				floor === "ask" ? 1 : 0,
			);
		});
	});

test("Allow after a long routine pause and restart resumes with the remaining execution budget", async () => {
	await jobFixture(async (f) => {
		const { job, child, card } = await routineCard(f);
		await f.timers.advance(12 * 60 * 60_000);
		await f.reopen();
		f.bot().faux.setResponses(Array.from({ length: 20 }, () => computerReply("write")));
		await f.bot().approvals.decide("pi", child, card.id, "allow");
		await f.wait(
			async () => (await f.bot().jobs.ops.read(f.bot().root.id, job.id))?.status === "done",
		);
		const completed = await f.bot().jobs.ops.read(f.bot().root.id, job.id);
		assert.equal(completed?.waitedMs, 12 * 60 * 60_000);
		assert.equal(completed?.needsYouSince, undefined);
	});
});

for (const policy of ["catch-up", "skip", "ask"] as const)
	for (const dead of [false, true]) {
		test(`missed ${policy} policy after restart${dead ? " with a dead pending task" : ""}`, async () => {
			await jobFixture(async (f) => {
				const routine = await create(f);
				await f.bot().harness.commit(async (tx) => {
					(await tx.doc(RoutineDoc, f.bot().root.id, "r1", "r1")).missedPolicy = policy;
				}, ctx);
				if (dead) {
					await f.bot().harness.abortTask(routine.pending.task as TaskId, ctx);
					await f.wait(
						async () =>
							(await f.bot().harness.getTask(routine.pending.task as TaskId, ctx))?.state.status ===
							"terminal",
					);
				}
				f.timers.now += 3 * 24 * 60 * 60_000;
				await f.reopen();
				if (policy === "catch-up") {
					await f.wait(async () => f.calls() === 1);
					await f.reopen();
					await f.wait(async () => f.calls() === 2);
					f.release();
				}
				await f.wait(
					async () =>
						(await readRoutine(f.bot().harness, f.bot().root.id, "r1"))?.lastRuns.length === 1,
				);
				const stored = await readRoutine(f.bot().harness, f.bot().root.id, "r1");
				assert.equal(stored?.lastRuns[0].status, policy === "catch-up" ? "done" : "skipped");
				assert.match(
					stored?.lastRuns[0].note ?? "",
					policy === "catch-up"
						? /^caught up: missed .*server was off or asleep/
						: policy === "ask"
							? /waiting for your choice/
							: /skipped by its missed-run setting/,
				);
				assert.deepEqual(stored?.missed, policy === "ask" ? { at: routine.pending.at } : null);
				const entries = (await f.bot().root.entries({}, 100, undefined, ctx)).items;
				assert.equal(
					entries.filter((entry) => entry.kind === ROUTINE_MISSED_ENTRY_KIND).length,
					policy === "ask" ? 1 : 0,
				);
				const jobs = await f.bot().jobs.ops.list(f.bot().root.id);
				assert.equal(jobs.length, policy === "catch-up" ? 1 : 0);
				if (jobs.length) assert.match(jobs[0].source, /^routine:r1:catchup:/);
				assert.ok(stored?.pending && stored.pending.at > f.timers.now);
				await f.bot().routines.revive();
				assert.equal((await f.bot().jobs.ops.list(f.bot().root.id)).length, jobs.length);
			});
		});
	}
