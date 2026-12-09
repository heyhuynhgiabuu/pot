// Unit tests for the Stop scan (P0-7 review), against a fake harness so the properties are pinned exactly:
// no finished task is ever read (one scan per live status; routines come from their docs' pending pointers),
// every task settles against ONE shared deadline (three stuck tasks answer in ~one deadline, not three),
// a question's submission is looked up only after the task settled, and a poll routine that is inside its
// connector call (phase `fire`) is reported as not stoppable.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, TaskId } from "@earendil-works/pi-durable";
import { JobDoc, JobIndexDoc } from "../src/core/job-store.ts";
import { RoutineDoc, RoutineIndexDoc } from "../src/core/routine-store.ts";
import { stopBackground } from "../src/core/stop-all.ts";
import { ASK_REPLY_TASK_KIND, AskWaitDoc, PendingCancelDoc } from "../src/core/team.ts";

const BOT = 1 as unknown as ConversationId;

type FakeTask = {
	id: string;
	kind: string;
	status: string;
	phase?: string;
	input?: Record<string, unknown>;
};

type FakeRoutine = { id: string; name: string; pending: number | null; createdAt: number };

/** A harness that records every query and read; `abortedAll` flips settled asks to terminal, `stuck` never settles. */
function fakeHarness(tasks: FakeTask[], routines: FakeRoutine[] = [], stuck = false) {
	const queries: Array<Record<string, unknown>> = [];
	const reads: string[] = [];
	const aborted: string[] = [];
	const submitLookups: string[] = [];
	const waitDocs = new Map<
		string,
		{ until: number; cancelRequested?: boolean; cancelOutcome?: string }
	>();
	const pendingDoc: { asks: Record<string, unknown> } = { asks: {} };
	let aborts = 0;
	const record = (t: FakeTask) => ({
		id: t.id,
		input: t.input,
		state: { status: t.status, checkpoint: { phase: t.phase, submission: 7 } },
	});
	const self = {
		async commit(run: (tx: unknown) => unknown) {
			return run({
				doc(doc: { definition: { kind: string } }, scope: unknown, key?: unknown) {
					return self.snapshot(doc, scope, key);
				},
				task(id: TaskId) {
					return self.getTask(id);
				},
				scanTasks(query: { kind: string; status?: string }, _limit: number, _cursor?: unknown) {
					queries.push({ ...query });
					return {
						items: tasks
							.filter(
								(t) =>
									t.kind === query.kind &&
									(query.status === undefined || t.status === query.status),
							)
							.map(record),
						next: undefined,
					};
				},
				submissionByRequest(_conversation: unknown, request: string) {
					// Only reachable after the delivery task was aborted and settled (the m3 ordering).
					if (aborts === 0)
						throw new Error("the submission must be looked up after the task settled");
					submitLookups.push(request);
					return { id: 9, status: "placed" };
				},
			});
		},
		async getTask(id: TaskId) {
			reads.push(String(id));
			const t = tasks.find((c) => c.id === String(id));
			if (!t) return undefined;
			if (stuck) return record(t);
			return record(aborts > 0 && aborted.includes(String(id)) ? { ...t, status: "terminal" } : t);
		},
		async abortTask(id: TaskId) {
			aborts += 1;
			aborted.push(String(id));
			const t = tasks.find((c) => c.id === String(id));
			const askRequest = t?.input?.askRequest as string | undefined;
			if (!stuck && t?.kind === ASK_REPLY_TASK_KIND && askRequest) {
				const doc = waitDocs.get(askRequest) ?? { until: 0 };
				doc.cancelOutcome = "stopped";
				waitDocs.set(askRequest, doc);
			}
		},
		async abortSubmission() {
			return "aborted" as const;
		},
		async snapshot(doc: { definition: { kind: string } }, _scope: unknown, key?: unknown) {
			if (doc.definition.kind === PendingCancelDoc.definition.kind) return pendingDoc;
			if (doc.definition.kind === AskWaitDoc.definition.kind) {
				const k = String(key ?? "");
				let entry = waitDocs.get(k);
				if (!entry) {
					entry = { until: 0 };
					waitDocs.set(k, entry);
				}
				return entry;
			}
			if (doc.definition.kind === RoutineIndexDoc.definition.kind)
				return { ids: routines.map((r) => r.id) };
			if (doc.definition.kind === RoutineDoc.definition.kind) {
				const r = routines.find((c) => c.id === key);
				return r === undefined
					? undefined
					: {
							createdAt: 1,
							id: r.id,
							name: r.name,
							pending: r.pending === null ? null : { task: r.pending, at: 0 },
						};
			}
			return undefined;
		},
	};
	return { harness: self as unknown as Harness, queries, reads, aborted, submitLookups, waitDocs };
}

const askTask = (id: string, asker: number, status = "running"): FakeTask => ({
	id,
	kind: ASK_REPLY_TASK_KIND,
	status,
	input: { asker, target: 2, from: "Scribe", askRequest: `req-${id}` },
});

test("Stop never reads finished tasks: asks are scanned per live status, routines via their pending pointers", async () => {
	const tasks = [askTask("t-live", 2), askTask("t-done", 1, "terminal")]; // asker 2 is another bot; t-done is over
	const { harness, queries, reads, aborted } = fakeHarness(tasks, [
		{ id: "r1", name: "Idle", pending: null, createdAt: 1 },
	]);
	const summary = await stopBackground(harness, BOT);
	assert.deepEqual(summary, { stopped: [], notStopped: [] });
	assert.ok(queries.length > 0, "asks were looked for");
	for (const query of queries) {
		assert.ok([ASK_REPLY_TASK_KIND, "pibot.job-run"].includes(query.kind as string));
		if (query.kind === "pibot.job-run") assert.equal(query.conversationId, BOT);
		assert.ok(query.status !== undefined, `scan carries a status filter: ${JSON.stringify(query)}`);
		assert.equal(
			["pending", "running", "waiting", "sleeping"].includes(query.status as string),
			true,
		);
	}
	assert.equal(reads.includes("t-done"), false, "the finished ask task was never read");
	assert.equal(aborted.includes("t-done"), false);
	assert.deepEqual(reads, [], "with no live work of this bot, no task is read at all");
});

test("a marked ask delivery is aborted and reported under stopped when its outcome is stopped", async () => {
	const { harness, waitDocs } = fakeHarness([askTask("t1", 1)]);
	const summary = await stopBackground(harness, BOT);
	assert.deepEqual(summary.stopped, ["reply from Scribe"]);
	assert.deepEqual(summary.notStopped, []);
	assert.equal(waitDocs.get("req-t1")?.cancelRequested, true);
});

test("three stuck tasks share ONE deadline: stop answers in ~one settle window, not three", async () => {
	const routines = ["One", "Two", "Three"].map((name, i) => ({
		id: `r${i + 1}`,
		name,
		pending: 100 + i,
		createdAt: 1,
	}));
	const tasks = routines.map(
		(r): FakeTask => ({
			id: String(r.pending),
			kind: "pibot.routine-fire",
			status: "running",
			phase: "await",
		}),
	);
	const { harness } = fakeHarness(tasks, routines, true);
	const began = Date.now();
	const summary = await stopBackground(harness, BOT, { settleMs: 300 });
	const took = Date.now() - began;
	assert.ok(
		took < 700,
		`three stuck tasks took ${took}ms; one shared deadline means ~300ms, not ~900ms`,
	);
	assert.equal(summary.notStopped.length, 3);
	for (const name of ["One", "Two", "Three"])
		assert.ok(
			summary.notStopped.some((line) => line.includes(`routine ${name} (it did not stop in time)`)),
		);
});

test("a poll routine inside its connector call is reported as not stoppable; a sleeping one is not touched", async () => {
	const routines = [
		{ id: "poll", name: "Poll", pending: 200, createdAt: 1 },
		{ id: "timer", name: "Timer", pending: 300, createdAt: 1 },
	];
	const tasks: FakeTask[] = [
		{ id: "200", kind: "pibot.routine-fire", status: "running", phase: "fire" },
		{ id: "300", kind: "pibot.routine-fire", status: "sleeping", phase: "wait" },
	];
	const { harness, aborted } = fakeHarness(tasks, routines, true);
	const summary = await stopBackground(harness, BOT, { settleMs: 150 });
	assert.deepEqual(summary.stopped, []);
	assert.deepEqual(summary.notStopped, [
		"routine Poll is checking its app right now and cannot be stopped",
	]);
	assert.deepEqual(aborted, [], "neither the poll nor the sleeping routine task was aborted");
});

test("Stop ends the turn before scanning outgoing asks, even while a poll is checking its app", async () => {
	const tasks: FakeTask[] = [
		{ id: "200", kind: "pibot.routine-fire", status: "running", phase: "fire" },
	];
	const routines = [{ id: "poll", name: "Poll", pending: 200, createdAt: 1 }];
	const { harness, queries, reads, aborted } = fakeHarness(tasks, routines);
	const summary = await stopBackground(harness, BOT, {
		settleMs: 150,
		stopTurn: async () => {
			assert.ok(queries.length > 0, "incoming asks were scanned");
			assert.ok(
				queries.every((query) => query.conversationId === BOT),
				"outgoing asks have not been scanned",
			);
			assert.deepEqual(reads, ["200"], "Stop aborts the turn before waiting on the connector");
			tasks.push(askTask("late", 1));
		},
	});
	assert.deepEqual(aborted, ["late"]);
	assert.deepEqual(summary.stopped, ["reply from Scribe"]);
	assert.deepEqual(summary.notStopped, [
		"routine Poll is checking its app right now and cannot be stopped",
	]);
});

test("job Stop cancels timed-out waiters, survives one broken job and closes without unhandled rejection", async () => {
	const base = fakeHarness([]).harness;
	const unhandled: unknown[] = [];
	const signals: AbortSignal[] = [];
	const waiters = new Set<(error: Error) => void>();
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	const harness = {
		...base,
		async snapshot(doc: { definition: { kind: string } }, scope: ConversationId, key?: string) {
			if (doc.definition.kind === JobIndexDoc.definition.kind)
				return { activeIds: ["stuck", "good", "broken", "abort-reject", "wait-reject"] };
			if (doc.definition.kind === JobDoc.definition.kind) {
				if (key === "broken") throw new Error("cannot read this job");
				const tasks: Record<string, number> = {
					stuck: 501,
					good: 502,
					"abort-reject": 503,
					"wait-reject": 504,
				};
				return { bot: "pi", title: key, task: tasks[key ?? ""] };
			}
			return base.snapshot(doc as typeof RoutineIndexDoc, scope, BACKGROUND_CONTEXT);
		},
		async abortTask(id: TaskId, context: Context) {
			assert.ok(context.abortSignal);
			signals.push(context.abortSignal);
			if (Number(id) === 503) throw new Error("abort failed");
		},
		async waitForTask(id: TaskId, context: Context) {
			assert.ok(context.abortSignal);
			if (Number(id) === 502) return;
			if (Number(id) === 504) throw new Error("wait failed");
			const signal = context.abortSignal;
			await new Promise<void>((_resolve, reject) => {
				const failed = (reason: Error) => {
					signal.removeEventListener("abort", aborted);
					waiters.delete(failed);
					reject(reason);
				};
				const aborted = () => failed(new Error("wait cancelled"));
				waiters.add(failed);
				signal.addEventListener("abort", aborted, { once: true });
			});
		},
		async close() {
			for (const reject of [...waiters]) reject(new Error("harness closed"));
		},
	} as unknown as Harness;
	process.on("unhandledRejection", onUnhandled);
	try {
		const summary = await stopBackground(harness, BOT, { settleMs: 25 });
		assert.deepEqual(summary.stopped, ["job good"]);
		assert.ok(summary.notStopped.includes("job stuck (it did not stop in time)"));
		assert.ok(summary.notStopped.includes("job broken (could not check)"));
		assert.ok(summary.notStopped.includes("job abort-reject (could not check)"));
		assert.ok(summary.notStopped.includes("job wait-reject (could not check)"));
		assert.equal(summary.notStopped.length, 4);
		assert.equal(signals.length, 4);
		assert.ok(signals.every((signal) => signal.aborted));
		assert.equal(waiters.size, 0, "timed-out observers were detached");
		await harness.close(BACKGROUND_CONTEXT);
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("Stop propagates a rejecting stopTurn instead of reporting an outgoing-ask failure", async () => {
	const { harness } = fakeHarness([]);
	const error = new Error("turn could not stop");
	await assert.rejects(
		stopBackground(harness, BOT, {
			stopTurn: async () => {
				throw error;
			},
		}),
		(caught) => caught === error,
	);
});
