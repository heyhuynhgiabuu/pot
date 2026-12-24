// Jobs S5: exercise the same scheduler as the Jobs UI using a hand-driven clock and tab.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { type ApprovalInfo, UnauthorizedError } from "../../web/src/api.ts";
import { APPROVALS_POLL_MS } from "../../web/src/approvals.ts";
import {
	activeJobsFell,
	type JobPollMode,
	type JobSnapshot,
	jobEntriesChanged,
	watchJobs,
} from "../../web/src/job-poll.ts";
import type { EntryDto } from "../../web/src/state.ts";

const listMode: JobPollMode<number[]> = { kind: "jobs", active: (data) => Boolean(data?.length) };

function rig(mode = listMode, initiallyVisible = true) {
	let visible = initiallyVisible;
	let visibilityListener: (() => void) | undefined;
	let timer: { run: () => void; ms: number } | undefined;
	let unauthorized = 0;
	const snapshots: JobSnapshot<number[]>[] = [];
	const requests: PromiseWithResolvers<number[]>[] = [];
	const poll = watchJobs(
		{
			read: () => {
				const reply = Promise.withResolvers<number[]>();
				requests.push(reply);
				return reply.promise;
			},
			publish: (snapshot) => snapshots.push(snapshot),
			onUnauthorized: () => {
				unauthorized++;
			},
			visible: () => visible,
			onVisibility: (listener) => {
				visibilityListener = listener;
				return () => {
					visibilityListener = undefined;
				};
			},
			after: (run, ms) => {
				timer = { run, ms };
				return () => {
					timer = undefined;
				};
			},
		},
		mode,
	);
	return {
		...poll,
		requests,
		snapshots,
		delay: () => timer?.ms,
		tick: () => timer?.run(),
		show: (value: boolean) => {
			visible = value;
			visibilityListener?.();
		},
		listening: () => visibilityListener !== undefined,
		unauthorized: () => unauthorized,
		async answer(data: number[]) {
			requests.at(-1)?.resolve(data);
			await Promise.resolve();
		},
		async fail(error: Error) {
			requests.at(-1)?.reject(error);
			await Promise.resolve();
		},
	};
}

test("poll deduplicates equal snapshots and coalesces refreshes without going back to loading", async () => {
	const r = rig();
	assert.equal(r.requests.length, 1);
	assert.deepEqual(r.snapshots, []);
	await r.answer([1]);
	assert.deepEqual(r.snapshots, [{ data: [1], loading: false }]);
	r.reload();
	r.reload();
	r.reload();
	assert.equal(r.requests.length, 2, "only one request at a time");
	assert.deepEqual(r.snapshots, [{ data: [1], loading: false }]);
	await r.answer([1]);
	assert.equal(r.requests.length, 3, "one fresh read follows the in-flight request");
	assert.equal(r.snapshots.length, 1, "a different array with identical contents is unchanged");
	await r.answer([2]);
	assert.deepEqual(r.snapshots, [
		{ data: [1], loading: false },
		{ data: [2], loading: false },
	]);
});

test("poll runs every 3 seconds for active work, backs off to 30 seconds when idle and speeds up on refresh", async () => {
	const r = rig();
	await r.answer([1]);
	assert.equal(r.delay(), 3_000);
	r.tick();
	await r.answer([]);
	assert.equal(r.delay(), 30_000);
	r.reload();
	assert.equal(r.delay(), undefined, "an event preempts the idle timer");
	assert.equal(r.requests.length, 3);
	await r.answer([2]);
	assert.equal(r.delay(), 3_000);
});

test("fixed interval polling uses its own delay and pauses while hidden", async () => {
	const r = rig({ kind: "every", ms: 12_000 }, false);
	assert.equal(r.requests.length, 0);
	r.show(true);
	assert.equal(r.requests.length, 1);
	await r.answer([]);
	assert.equal(r.delay(), 12_000);
	r.tick();
	assert.equal(r.requests.length, 2);
	await r.answer([1]);
	assert.equal(r.delay(), 12_000);
	r.show(false);
	assert.equal(r.delay(), undefined);
	r.tick();
	r.reload();
	assert.equal(r.requests.length, 2);
	r.show(true);
	assert.equal(r.requests.length, 3);
	await r.answer([]);
	assert.equal(r.delay(), 12_000);
});

test("hidden tabs pause requests and timers, and resume with an immediate refresh", async () => {
	const r = rig(listMode, false);
	r.reload();
	assert.equal(r.requests.length, 0);
	assert.equal(r.delay(), undefined);
	r.show(true);
	assert.equal(r.requests.length, 1);
	await r.answer([1]);
	assert.equal(r.delay(), 3_000);
	r.show(false);
	assert.equal(r.delay(), undefined);
	r.tick();
	r.reload();
	assert.equal(r.requests.length, 1);
	r.show(true);
	assert.equal(r.requests.length, 2);
	r.show(false);
	await r.answer([2]);
	assert.equal(r.delay(), undefined, "a reply in a hidden tab cannot restart polling");
});

test("data-dependent polling recalculates its delay and waits for the tab to be visible", async () => {
	const r = rig({ kind: "dynamic", ms: (data) => data?.[0] ?? 12_000, retryMs: 12_000 });
	await r.answer([450]);
	assert.equal(r.delay(), 450);
	r.show(false);
	assert.equal(r.delay(), undefined);
	r.tick();
	assert.equal(r.requests.length, 1);
	r.show(true);
	assert.equal(r.requests.length, 2);
	await r.answer([]);
	assert.equal(r.delay(), 12_000);
});

test("data-dependent polling uses the normal cadence after reads fail and resumes after success", async () => {
	const r = rig({ kind: "dynamic", ms: (data) => data?.[0] ?? 12_000, retryMs: 12_000 });
	await r.answer([1_000]);
	assert.equal(r.delay(), 1_000);
	r.tick();
	await r.fail(new Error("Server unavailable"));
	assert.deepEqual(r.snapshots.at(-1)?.data, [1_000]);
	assert.equal(r.delay(), 12_000);
	r.tick();
	await r.fail(new Error("Still unavailable"));
	assert.equal(r.delay(), 12_000);
	r.tick();
	await r.answer([600]);
	assert.equal(r.delay(), 600);
});

test("an open receipt takes one final reading after termination, even during a hidden in-flight read", async () => {
	const r = rig({ kind: "receipt", active: true });
	await r.answer([1]);
	assert.equal(r.delay(), 3_000);
	r.tick();
	r.show(false);
	r.setReceiptActive(false);
	r.setReceiptActive(false);
	assert.equal(r.requests.length, 2);
	await r.answer([2]);
	assert.equal(r.requests.length, 2);
	r.show(true);
	assert.equal(r.requests.length, 3);
	await r.answer([3]);
	assert.deepEqual(r.snapshots.at(-1), { data: [3], loading: false });
	assert.equal(r.delay(), undefined);
	r.setReceiptActive(false);
	r.show(false);
	r.show(true);
	assert.equal(r.requests.length, 3, "the terminal receipt stays settled");
});

test("poll preserves loaded data on errors and stops on unauthorized or cleanup", async () => {
	const r = rig();
	await r.answer([1]);
	r.tick();
	await r.fail(new Error("Server unavailable"));
	assert.deepEqual(r.snapshots.at(-1), {
		data: [1],
		error: "Server unavailable",
		loading: false,
	});
	r.tick();
	r.reload();
	await r.fail(new UnauthorizedError());
	assert.equal(r.unauthorized(), 1);
	assert.equal(r.listening(), false);
	assert.equal(r.delay(), undefined);
	r.reload();
	assert.equal(r.requests.length, 3);
	const replaced = rig();
	replaced.stop();
	await replaced.answer([1]);
	assert.deepEqual(replaced.snapshots, []);
	assert.equal(replaced.listening(), false);
});

test("a failed final receipt refresh keeps the last receipt and can be retried", async () => {
	const r = rig({ kind: "receipt", active: true });
	await r.answer([1]);
	r.setReceiptActive(false);
	await r.fail(new Error("Server unavailable"));
	assert.deepEqual(r.snapshots.at(-1), {
		data: [1],
		error: "Server unavailable",
		loading: false,
	});
	assert.equal(r.delay(), undefined);
	r.reload();
	assert.equal(r.requests.length, 3);
	await r.answer([2]);
	assert.deepEqual(r.snapshots.at(-1), { data: [2], loading: false });
	assert.equal(r.delay(), undefined);
});

test("job SSE matching includes starts, results and job approvals only", () => {
	const approval: ApprovalInfo = {
		id: "a1",
		bot: "pi",
		conversation: 3,
		origin: "chat",
		kind: "web",
		method: "GET",
		host: "example.test",
		pathPreview: "/",
		status: "pending",
		decidedBy: "",
		decidedAt: null,
		createdAt: 0,
		expiresAt: null,
	};
	const unrelated: EntryDto[] = [
		{ id: 1, kind: "user", text: "Hello" },
		{ id: 2, kind: "approval", approval },
		{ id: 3, kind: "approval-update", approval },
	];
	assert.equal(jobEntriesChanged([]), false);
	assert.equal(jobEntriesChanged(unrelated), false);
	for (const entry of [
		{ id: 4, kind: "job-started", jobId: "j1", title: "Run", routine: true },
		{
			id: 5,
			kind: "job-result",
			jobId: "j1",
			title: "Run",
			status: "done",
			summary: "",
			quiet: true,
		},
		{ id: 6, kind: "approval", approval: { ...approval, jobId: "j1" } },
		{ id: 7, kind: "approval-update", approval: { ...approval, jobId: "j1", status: "cancelled" } },
	] satisfies EntryDto[]) {
		assert.equal(jobEntriesChanged([...unrelated, entry]), true, entry.kind);
	}
});

test("Desk polling reloads on 30 s cadence and when active-job count falls", async () => {
	const r = rig({ kind: "every", ms: APPROVALS_POLL_MS }, true);
	await r.answer([1]);
	assert.equal(r.delay(), 30_000);
	r.tick();
	assert.equal(r.requests.length, 2);
	await r.answer([2]);

	// Active-job count fall detection: only drops trigger reload (initial undefined or rises do not).
	assert.equal(activeJobsFell(undefined, 2), false);
	assert.equal(activeJobsFell(2, 3), false);
	assert.equal(activeJobsFell(3, 3), false);
	assert.equal(activeJobsFell(3, undefined), false);
	assert.equal(activeJobsFell(3, 2), true);
	assert.equal(activeJobsFell(1, 0), true);

	// Verify useInboxPolling wiring for Desk polling and activeJobsFell reload.
	const root = path.resolve(import.meta.dirname, "../..");
	const polling = readFileSync(path.join(root, "web/src/useInboxPolling.ts"), "utf8");
	assert.match(polling, /const desk = useJobResource<DeskList>\(/);
	assert.match(polling, /\{\s*kind:\s*"every",\s*ms:\s*APPROVALS_POLL_MS\s*\}/);
	assert.match(polling, /if \(activeJobsFell\(previous, activeJobsData\)\) desk\.reload\(\);/);
});

test("setPolling(false) suppresses steady-state timers while preserving error retryMs", async () => {
	const r = rig({ kind: "every", ms: APPROVALS_POLL_MS }, true);
	await r.answer([1]);
	assert.equal(r.delay(), 30_000);
	r.setPolling(false);
	assert.equal(r.delay(), undefined, "steady-state timer cancelled when sync stream is live");

	// Triggering a manual reload that fails must still schedule retryMs.
	r.reload();
	await r.fail(new Error("offline"));
	assert.equal(r.delay(), 30_000, "retry timer stays active after fetch failure");

	// Re-enabling polling schedules fallback timer again after recovery.
	r.reload();
	await r.answer([2]);
	assert.equal(r.delay(), undefined);

	// Wake from hidden with polling disabled does not issue a duplicate reload (sync onReset owns wake).
	const beforeWake = r.requests.length;
	r.show(false);
	r.show(true);
	assert.equal(r.requests.length, beforeWake);

	r.setPolling(true);
	assert.equal(r.delay(), 30_000);
});
