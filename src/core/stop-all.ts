// "Stop means stop everything" for one bot (P0-7; extended for started teammate asks). The Stop button used to end
// only the current turn. This also:
//  - cancels the `ask_bot` work the bot started: marks `AskWaitDoc.cancelRequested` and `PendingCancelDoc` in one
//    commit, then aborts the reply-delivery tasks (`pibot.ask-reply-deliver`, which live in the TARGET's conversation
//    and run the checkpointed `runAskCancel` state machine), withdrawing queued asks and aborting started single-hop
//    runs along with their ask-scoped approval cards and queued retries. If the target's run is shared with an owner
//    message (`shared-run`), the target is left running for the owner, its cards stay open, and it is reported in
//    `notStopped`.
//  - cancels questions queued for this bot before freeing its current turn, and sends their askers a note.
//  - ends the bot's routine fires queued behind the current turn and runs whose input was already delivered.
//    The routine stays enabled and its next fire stays scheduled (the fire task records the run as skipped and
//    schedules the next one itself); a routine that is only waiting for its time is not touched. Stop marks active
//    fires before freeing the turn and scans asks after the turn stops, when it can no longer make new ones.
//  - aborts job wakes before freeing the turn, then cancels active/queued jobs within the shared deadline. If a job
//    finishes before its abort lands, Stop withdraws only its queued wake or aborts the run still holding that wake,
//    never a newer user turn or the user's queued messages. The job abort handler stops the child.
// The answer is `{ stopped, notStopped }`: plain sentences for the UI, nothing listed that did not really end.
// No task history is read: asks are found with one scan per LIVE status (the storage filters finished tasks out
// server-side) and routines through their own `RoutineDoc.pending` pointers. Every task settles against ONE shared
// deadline, so the caller answers within ~SETTLE_MS no matter how much is running. A poll routine that is inside its
// connector call (its fire task is in the `fire` phase) cannot be stopped and is reported (docs/m3-design.md P0-7).
// pi-durable dist/types.d.ts:501-630 distinguish completed admission from an aborted task's terminal outcome.
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Cursor,
	Harness,
	SubmissionId,
	SubmissionRecord,
	TaskId,
	Tx,
} from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { ApprovalDoc, ApprovalIndexDoc } from "./approval-store.ts";
import { CANCEL_SETTLE_MS } from "./ask-cancel.ts";
import { botForConversation, listBots } from "./bots.ts";
import { type Job, JobIndexDoc, jobTerminal, readJob } from "./job-store.ts";
import { RoutineDoc, RoutineIndexDoc, readRoutine } from "./routine-store.ts";
import { STOPPED_ENTRY_KIND } from "./stopped.ts";
import {
	ASK_REPLY_TASK_KIND,
	AskWaitDoc,
	PendingCancelDoc,
	type ReplyInput,
	stopQueuedAsk,
} from "./team.ts";

const ctx = BACKGROUND_CONTEXT;

export type StopSummary = { stopped: string[]; notStopped: string[] };

/** Approval cancellation hooks registered per harness so Stop cancels pending cards left from finished asks. */
export type StopApprovalHooks = {
	cancelApprovalsForAsk: (
		tx: Tx,
		conversationId: ConversationId,
		askRequest: string,
	) => Promise<{ cancelled: string[]; revoke: string[] }>;
	dropApprovalGrants: (
		botSlug: string,
		conversation: ConversationId,
		ids: readonly string[],
	) => void;
};

const stopApprovalHooks = new WeakMap<Harness, StopApprovalHooks>();

/** Bind approval cancellation hooks to `harness` so `stopBackground` cancels cards left by finished asks. */
export function registerStopApprovals(harness: Harness, hooks: StopApprovalHooks): void {
	stopApprovalHooks.set(harness, hooks);
}

/** How long ALL of a bot's background work gets, together, to reach its ends before it is reported as not stopped. */
export const SETTLE_MS = CANCEL_SETTLE_MS;

/** Every non-terminal task status; terminal and `completing` ones are left out, so a scan per status never reads history. */
const LIVE_STATUSES = ["pending", "running", "waiting", "sleeping"] as const;

type LiveTask = Awaited<ReturnType<Harness["getTask"]>>;

/** Live tasks of one kind: one scan per live status — finished tasks are never read (the storage filters by status). */
async function liveAsks(tx: Tx, conversationId?: ConversationId) {
	const out: NonNullable<LiveTask>[] = [];
	for (const status of LIVE_STATUSES) {
		const query = {
			kind: ASK_REPLY_TASK_KIND,
			status,
			...(conversationId ? { conversationId } : {}),
		};
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanTasks(query, 100, cursor);
			for (const task of page.items) out.push(task);
			cursor = page.next;
		} while (cursor !== undefined);
	}
	return out;
}

/** True once the task is terminal, or `done()` says so; false once the shared deadline has passed. */
async function settles(
	harness: Harness,
	id: TaskId,
	deadline: number,
	done: (state: { status: string; checkpoint?: unknown }) => boolean,
): Promise<boolean> {
	for (;;) {
		const task = await harness.getTask(id, ctx);
		if (!task || done(task.state as { status: string; checkpoint?: unknown })) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const phaseOf = (state: { status: string; checkpoint?: unknown }): string | undefined =>
	(state.checkpoint as { phase?: string } | undefined)?.phase;
const stillLive = (state: { status: string }) =>
	state.status !== "terminal" && state.status !== "completing";

/** Mark incoming queued asks atomically with the scan, then abort their deliveries so they send notes promptly. */
async function markIncomingAsks(harness: Harness, bot: ConversationId) {
	return harness.commit(async (tx) => {
		const marked: { id: TaskId; asker: string }[] = [];
		for (const task of await liveAsks(tx, bot)) {
			const input = task.input as ReplyInput;
			if (input.target === Number(bot) && (await stopQueuedAsk(tx, input)))
				marked.push({ id: task.id, asker: input.askerSlug });
		}
		return marked;
	}, ctx);
}

async function stopIncomingAsks(
	harness: Harness,
	asks: Awaited<ReturnType<typeof markIncomingAsks>>,
	summary: StopSummary,
	deadline: number,
) {
	await Promise.all(
		asks.map(async ({ id, asker }) => {
			const name = `question from ${asker}`;
			void harness.abortTask(id, ctx).catch(() => {});
			try {
				if (await settles(harness, id, deadline, (state) => !stillLive(state)))
					summary.stopped.push(name);
				else summary.notStopped.push(`${name} (it did not stop in time)`);
			} catch {
				summary.notStopped.push(`${name} (could not check)`);
			}
		}),
	);
}

/** Cancel this bot's outgoing `ask_bot` deliveries, including multi-hop descendants (A→B→C). */
async function stopAsks(
	harness: Harness,
	asker: ConversationId,
	summary: StopSummary,
	deadline: number,
) {
	const tasks = await harness.commit(async (tx) => {
		const allLive = await liveAsks(tx);
		const rootId = Number(asker);
		const selected = new Map<string, NonNullable<LiveTask>>();
		const selectedKeys = new Set<string>();
		const keyOf = (conv: number, req: string) => `${conv}:${req}`;
		const add = (task: NonNullable<LiveTask>) => {
			const input = task.input as ReplyInput;
			const key = keyOf(input.asker, input.askRequest);
			if (selectedKeys.has(key)) return false;
			selectedKeys.add(key);
			selected.set(key, task);
			return true;
		};
		for (const task of allLive) {
			const input = task.input as ReplyInput;
			if (
				input.asker === rootId ||
				input.rootAsker === rootId ||
				input.parentAsk?.asker === rootId
			) {
				add(task);
			}
		}
		// Transitive fixed-point expansion over `parentAsk` (handles arbitrary chain depths even if an intermediate hop finished).
		let grew = true;
		while (grew) {
			grew = false;
			for (const task of allLive) {
				const input = task.input as ReplyInput;
				if (
					input.parentAsk !== undefined &&
					selectedKeys.has(keyOf(input.parentAsk.asker, input.parentAsk.askRequest)) &&
					add(task)
				) {
					grew = true;
				}
			}
		}
		const live = [...selected.values()];
		if (live.length === 0) return live;
		const pending = await tx.doc(PendingCancelDoc);
		for (const task of live) {
			const input = task.input as ReplyInput;
			const askOwner = input.asker as unknown as ConversationId;
			const wait = await tx.doc(AskWaitDoc, askOwner, input.askRequest, input.askRequest);
			wait.cancelRequested = true;
			pending.asks[input.askRequest] = {
				taskId: Number(task.id),
				asker: input.asker,
				target: input.target,
				askRequest: input.askRequest,
				from: input.from,
				question: input.question ?? "",
				attempts: 0,
				...(input.parentAsk ? { parentAsk: input.parentAsk } : {}),
				...(input.rootAsker !== undefined ? { rootAsker: input.rootAsker } : {}),
			};
		}
		return live;
	}, ctx);
	await Promise.all(
		tasks.map(async (task) => {
			const input = task.input as ReplyInput;
			const askOwner = input.asker as unknown as ConversationId;
			try {
				const target = await botForConversation(harness, input.target as unknown as ConversationId);
				const name = target?.name || input.from;
				await harness.abortTask(task.id, ctx).catch(() => {});
				if (!(await settles(harness, task.id, deadline, (s) => !stillLive(s)))) {
					summary.notStopped.push(`reply from ${name} (it did not stop in time)`);
					return;
				}
				const wait = await harness.snapshot(AskWaitDoc, askOwner, input.askRequest, ctx);
				const outcome = wait?.cancelOutcome;
				if (outcome === "not-stopped") {
					summary.notStopped.push(`reply from ${name} (it did not stop in time)`);
					return;
				}
				if (outcome === "shared-run") {
					summary.notStopped.push(
						`${name} is also handling another message; its answer will not be delivered`,
					);
					return;
				}
				if (outcome === "stopped" || outcome === "queued-withdrawn" || outcome === "already-done") {
					summary.stopped.push(`reply from ${name}`);
					return;
				}
				// Fallback when `cancelOutcome` was not recorded (legacy/faulted task or unit-test fake harness).
				const asked = await harness.commit(
					(tx) =>
						tx.submissionByRequest(input.target as unknown as ConversationId, input.askRequest),
					ctx,
				);
				if (asked?.status === "queued")
					await harness
						.abortSubmission(asked.id, ctx, input.target as unknown as ConversationId)
						.catch(() => {});
				if (asked?.status === "placed") {
					summary.notStopped.push(
						`${name} is already working on the question; its answer will not be delivered`,
					);
					return;
				}
				summary.stopped.push(`reply from ${name}`);
			} catch {
				summary.notStopped.push(`reply from ${input.from} (could not check)`);
			}
		}),
	);
}

/**
 * Cancel pending approval cards, drop one-shot grants, and abort queued/active retries left behind by asks whose
 * delivery task already became terminal (Stop Slice 2). Preserves `shared-run` safety and skips asks still owned by
 * an active `PendingCancelDoc` entry.
 */
async function stopFinishedAskCards(
	harness: Harness,
	asker: ConversationId,
	summary: StopSummary,
	deadline: number,
): Promise<void> {
	const hooks = stopApprovalHooks.get(harness);
	if (!hooks) return;
	const bots = (await listBots(harness)).filter((b) => b.conversationId !== asker);
	if (bots.length === 0) return;
	const rootId = Number(asker);

	type GroupAction =
		| { sharedRun: true; botName: string }
		| {
				sharedRun: false;
				botSlug: string;
				botName: string;
				targetConv: ConversationId;
				askRequest: string;
				revoke: string[];
				cancelledCount: number;
				queuedRetries: SubmissionId[];
				runTaskIdToAbort?: TaskId;
		  };

	const actions = await harness.commit(async (tx) => {
		const pending = await tx.doc(PendingCancelDoc);
		const inFlight = new Set(Object.keys(pending.asks));

		// Read phase: gather all matching active cards and live runs BEFORE any table write (ReadAfterWrite).
		type Candidate = {
			botSlug: string;
			botName: string;
			targetConv: ConversationId;
			askRequest: string;
			askerConversation: number;
			queuedRetries: SubmissionId[];
			placedRetry?: SubmissionRecord;
			sharedRun: boolean;
			runTaskIdToAbort?: TaskId;
		};
		const groups = new Map<string, Candidate>();
		for (const bot of bots) {
			const targetConv = bot.conversationId;
			if (!(await tx.conversation(targetConv))) continue;
			const index = await tx.doc(ApprovalIndexDoc, targetConv);
			if (index.ids.length === 0) continue;
			const live = await tx.doc(LiveDoc, targetConv);
			const botGroups = new Map<string, Candidate>();
			for (const id of index.ids) {
				const card = await tx.doc(ApprovalDoc, targetConv, id, id);
				if (card.askRequest === undefined || card.askerConversation === undefined) continue;
				if (inFlight.has(card.askRequest)) continue;
				if (card.askerConversation !== rootId && card.rootAskerConversation !== rootId) continue;

				const retrySub =
					card.status === "allowed"
						? await tx.submissionByRequest(targetConv, `approve:${id}`)
						: undefined;
				const actionable =
					card.status === "pending" ||
					(card.status === "allowed" &&
						(retrySub?.status === "queued" ||
							retrySub?.status === "placed" ||
							(retrySub === undefined && !card.grantWritten)));
				if (!actionable) continue;

				const groupKey = `${Number(targetConv)}:${card.askRequest}`;
				let group = botGroups.get(groupKey);
				if (!group) {
					group = {
						botSlug: bot.slug,
						botName: bot.name || bot.slug,
						targetConv,
						askRequest: card.askRequest,
						askerConversation: card.askerConversation,
						queuedRetries: [],
						sharedRun: false,
					};
					botGroups.set(groupKey, group);
					groups.set(groupKey, group);
				}
				if (retrySub?.status === "queued") group.queuedRetries.push(retrySub.id);
				else if (retrySub?.status === "placed") group.placedRetry = retrySub;
			}
			for (const group of botGroups.values()) {
				const asked = await tx.submissionByRequest(targetConv, group.askRequest);
				const activeSub = asked?.status === "placed" ? asked : group.placedRetry;
				if (activeSub && live.run?.inputs.includes(activeSub.id)) {
					if (live.run.inputs.length > 1) {
						group.sharedRun = true;
					} else if (group.placedRetry && live.run.inputs.includes(group.placedRetry.id)) {
						group.runTaskIdToAbort = live.run.taskId as TaskId;
					}
				}
			}
		}

		// Write phase: mutate AskWaitDoc and cancel non-shared approval cards.
		const out: GroupAction[] = [];
		for (const group of groups.values()) {
			if (group.sharedRun) {
				out.push({ sharedRun: true, botName: group.botName });
				continue;
			}
			const wait = await tx.doc(
				AskWaitDoc,
				group.askerConversation as unknown as ConversationId,
				group.askRequest,
				group.askRequest,
			);
			wait.cancelRequested = true;
			const cancelled = await hooks.cancelApprovalsForAsk(tx, group.targetConv, group.askRequest);
			out.push({
				sharedRun: false,
				botSlug: group.botSlug,
				botName: group.botName,
				targetConv: group.targetConv,
				askRequest: group.askRequest,
				revoke: cancelled.revoke,
				cancelledCount: cancelled.cancelled.length,
				queuedRetries: group.queuedRetries,
				...(group.runTaskIdToAbort !== undefined
					? { runTaskIdToAbort: group.runTaskIdToAbort }
					: {}),
			});
		}
		return out;
	}, ctx);

	await Promise.all(
		actions.map(async (action) => {
			if (action.sharedRun) {
				summary.notStopped.push(
					`${action.botName} is also handling another message; its answer will not be delivered`,
				);
				return;
			}
			if (action.revoke.length > 0) {
				hooks.dropApprovalGrants(action.botSlug, action.targetConv, action.revoke);
			}
			let taskToAbort = action.runTaskIdToAbort;
			let promotedShared = false;
			for (const retryId of action.queuedRetries) {
				const res = await harness
					.abortSubmission(retryId, ctx, action.targetConv)
					.catch(() => undefined);
				if (res === "already_placed") {
					const live = await harness.snapshot(LiveDoc, action.targetConv, ctx);
					if (live?.run?.inputs.includes(retryId)) {
						if (live.run.inputs.length > 1) {
							promotedShared = true;
						} else {
							taskToAbort = live.run.taskId as TaskId;
						}
					}
				}
			}
			if (promotedShared && taskToAbort === undefined) {
				summary.notStopped.push(
					`${action.botName} is also handling another message; its answer will not be delivered`,
				);
				return;
			}
			if (taskToAbort !== undefined) {
				await harness.abortTask(taskToAbort, ctx).catch(() => {});
				const settled = await settles(harness, taskToAbort, deadline, (s) => !stillLive(s));
				if (!settled) {
					summary.notStopped.push(`reply from ${action.botName} (it did not stop in time)`);
					return;
				}
				// Post-clean: record `pibot.stopped` if the aborted retry ended cleanly and cancel any late card.
				let lateRevoke: string[] = [];
				await harness.commit(async (tx) => {
					lateRevoke = [];
					const newest = (
						await tx.scanEntries({ conversationId: action.targetConv, order: "descending" }, 1)
					).items[0];
					const live = await tx.doc(LiveDoc, action.targetConv);
					if (
						live.run === undefined &&
						live.runFailure?.reason === "aborted" &&
						newest?.kind !== STOPPED_ENTRY_KIND
					) {
						await tx.appendEntry(action.targetConv, {
							kind: STOPPED_ENTRY_KIND,
							data: { at: Date.now() },
						});
					}
					const late = await hooks.cancelApprovalsForAsk(tx, action.targetConv, action.askRequest);
					lateRevoke = late.revoke;
				}, ctx);
				if (lateRevoke.length > 0) {
					hooks.dropApprovalGrants(action.botSlug, action.targetConv, lateRevoke);
				}
				summary.stopped.push(`reply from ${action.botName}`);
			} else if (action.cancelledCount > 0 || action.queuedRetries.length > 0) {
				summary.stopped.push(`pending approval for ${action.botName}`);
			}
		}),
	);
}

type RoutineFire = { name: string; task: NonNullable<LiveTask> };

/** Block admission for fires already in progress and return their task records for Stop's report. */
async function activeRoutineFires(
	harness: Harness,
	bot: ConversationId,
	summary: StopSummary,
): Promise<RoutineFire[]> {
	return harness
		.commit(async (tx) => {
			const { ids } = await tx.doc(RoutineIndexDoc, bot);
			const fires: RoutineFire[] = [];
			for (const id of ids) {
				const routine = await tx.doc(RoutineDoc, bot, id, id);
				const stoppedFires: number[] = [];
				for (const taskId of [routine.pending?.task, routine.catchUpTask, routine.testing]) {
					if (taskId == null) continue;
					const task = await tx.task(taskId as TaskId);
					if (!task || !stillLive(task.state) || task.state.status === "sleeping") continue;
					const phase = phaseOf(task.state);
					// Admission reads the marker in its own commit. It covers a fire that queues or returns
					// from its connector after this transaction, even if the current turn has already ended.
					if (phase === "fire" || phase === "queue") {
						stoppedFires.push(taskId);
					}
					fires.push({ name: routine.name || id, task });
				}
				if (stoppedFires.length > 0) routine.stoppedFires = stoppedFires;
			}
			return fires;
		}, ctx)
		.catch(() => {
			summary.notStopped.push("routine runs (could not check)");
			return [];
		});
}

/** End the given routine fires within the shared deadline. */
async function stopRoutineRuns(
	harness: Harness,
	bot: ConversationId,
	fires: RoutineFire[],
	summary: StopSummary,
	deadline: number,
) {
	await Promise.all(
		fires.map(async ({ name, task }) => {
			const id = task.id;
			try {
				const phase = phaseOf(task.state);
				if (phase !== "await" && phase !== "queue" && phase !== "job") {
					// Just woken: give it a moment to reach `queue` or `await`. A poll routine that stays in `fire` is inside
					// its connector call right now and cannot be stopped (docs/m3-design.md P0-7).
					const arrived = await settles(
						harness,
						id,
						deadline,
						// Settled, gone back to sleep (it decided not to run), or reached `queue` or `await`.
						(state) =>
							!stillLive(state) || state.status === "sleeping" || phaseOf(state) !== "fire",
					);
					if (!arrived) {
						summary.notStopped.push(
							`routine ${name} is checking its app right now and cannot be stopped`,
						);
						return;
					}
					const current = await harness.getTask(id, ctx);
					if (!current || current.state.status === "sleeping") return;
					if (!stillLive(current.state)) {
						if (current.state.outcome?.status === "aborted")
							summary.stopped.push(`routine ${name}`);
						return;
					}
					task = current;
				}
				const currentPhase = phaseOf(task.state);
				if (currentPhase === "queue" || currentPhase === "job") {
					void harness.abortTask(id, ctx).catch(() => {});
					if (await settles(harness, id, deadline, (state) => !stillLive(state)))
						summary.stopped.push(`routine ${name}`);
					else summary.notStopped.push(`routine ${name} (it did not stop in time)`);
					return;
				}
				if (currentPhase !== "await") return;
				const checkpoint = (task.state as { checkpoint?: { submission?: number } }).checkpoint;
				const submissionId = checkpoint?.submission as number | undefined;
				if (submissionId !== undefined) {
					// Queued behind a turn: withdraw it. Placed: abort the run that holds it (not the user's queued messages).
					const aborted = await harness.abortSubmission(
						submissionId as unknown as SubmissionId,
						ctx,
						bot,
					);
					if (aborted === "already_placed") {
						const liveDoc = await harness.snapshot(LiveDoc, bot, ctx);
						if (liveDoc?.run?.inputs.includes(submissionId as unknown as SubmissionId))
							await harness.abortTask(liveDoc.run.taskId, ctx).catch(() => {});
					}
				}
				// Ended = the fire task left its waiting phase (it records the run and schedules the next one).
				const ended = await settles(
					harness,
					id,
					deadline,
					(state) => !stillLive(state) || phaseOf(state) !== "await",
				);
				if (ended) summary.stopped.push(`routine ${name}`);
				else summary.notStopped.push(`routine ${name} (it did not stop in time)`);
			} catch {
				summary.notStopped.push(`routine ${name} (could not check)`);
			}
		}),
	);
}

/** Cancel the job task, including its child and approvals, within the same deadline as Stop everything. */
export async function stopJob(
	harness: Harness,
	job: Readonly<Job>,
	deadline = Date.now() + SETTLE_MS,
): Promise<"stopped" | "timed-out" | "could-not-check"> {
	if (jobTerminal(job)) {
		const task = await harness.getTask(job.task as TaskId, ctx);
		if (!task || phaseOf(task.state) !== "wake") return "stopped";
	}
	const controller = new AbortController();
	const context = withAbortSignal(controller.signal, ctx);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const task = job.task as TaskId;
		const done = harness
			.abortTask(task, context)
			.then(() => harness.waitForTask(task, context))
			.then(
				() => "stopped" as const,
				() => "could-not-check" as const,
			);
		const expired = new Promise<"timed-out">((resolve) => {
			timer = setTimeout(() => resolve("timed-out"), Math.max(0, deadline - Date.now()));
		});
		return await Promise.race([done, expired]);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

/** Stop a bot's background work, coordinating with the current turn's abort when supplied. */
export async function stopBackground(
	harness: Harness,
	bot: ConversationId,
	options: { settleMs?: number; stopTurn?: () => Promise<void> } = {},
): Promise<StopSummary> {
	const summary: StopSummary = { stopped: [], notStopped: [] };
	// ONE shared deadline for every background task: the caller answers within ~settleMs no matter how much runs.
	const deadline = Date.now() + (options.settleMs ?? SETTLE_MS);
	const guard = (what: string, run: () => Promise<void>) =>
		run().catch(() => {
			summary.notStopped.push(what);
		});
	const stopJobs = async (ids: Set<string>): Promise<void> => {
		await Promise.all(
			[...ids].map(async (id) => {
				let name = `job ${id}`;
				try {
					const job = await readJob(harness, bot, id);
					if (!job) return;
					name = `job ${job.title}`;
					if (job.kind === "routine") {
						const routine = job.routineId
							? await readRoutine(harness, bot, job.routineId)
							: undefined;
						name = `routine ${routine?.name ?? job.title.replace(/^Routine:\s*/, "")}`;
					}
					const result = await stopJob(harness, job, deadline);
					if (result === "stopped") {
						const task = await harness.getTask(job.task as TaskId, ctx);
						if (task?.state.outcome?.status === "completed") {
							const wake = await harness.commit(
								(tx) => tx.submissionByRequest(bot, `job:${id}:wake`),
								ctx,
							);
							if (wake && (await harness.abortSubmission(wake.id, ctx, bot)) === "already_placed") {
								const live = await harness.snapshot(LiveDoc, bot, ctx);
								if (live?.run?.inputs.includes(wake.id))
									await harness.abortTask(live.run.taskId, ctx);
							}
						}
						summary.stopped.push(name);
					} else
						summary.notStopped.push(
							`${name} (${result === "timed-out" ? "it did not stop in time" : "could not check"})`,
						);
				} catch {
					summary.notStopped.push(`${name} (could not check)`);
				}
			}),
		);
	};
	const fires = await activeRoutineFires(harness, bot, summary);
	const incoming = await markIncomingAsks(harness, bot).catch(() => {
		summary.notStopped.push("questions from other bots (could not check)");
		return [];
	});
	const activeIds = new Set<string>();
	await guard("background jobs (could not check)", async () => {
		const wakes = new Set<string>();
		await harness.commit(async (tx) => {
			for (const id of (await tx.doc(JobIndexDoc, bot))?.activeIds ?? []) activeIds.add(id);
			for (const status of LIVE_STATUSES) {
				let cursor: Cursor | undefined;
				do {
					const page = await tx.scanTasks(
						{ kind: "pibot.job-run", conversationId: bot, status },
						100,
						cursor,
					);
					for (const task of page.items)
						if (phaseOf(task.state) === "wake") wakes.add((task.input as { id: string }).id);
					cursor = page.next;
				} while (cursor !== undefined);
			}
		}, ctx);
		await stopJobs(wakes);
	});
	await Promise.all([
		guard("questions from other bots (could not check)", () =>
			stopIncomingAsks(harness, incoming, summary, deadline),
		),
		(async () => {
			await options.stopTurn?.();
			await Promise.all([
				guard("replies from other bots (could not check)", async () => {
					await stopAsks(harness, bot, summary, deadline);
					await stopFinishedAskCards(harness, bot, summary, deadline);
				}),
				guard("background jobs (could not check)", async () => {
					for (const id of (await harness.snapshot(JobIndexDoc, bot, ctx))?.activeIds ?? [])
						activeIds.add(id);
					await stopJobs(activeIds);
				}),
			]);
		})(),
		guard("routine runs (could not check)", () =>
			stopRoutineRuns(harness, bot, fires, summary, deadline),
		),
	]);
	summary.stopped = [...new Set(summary.stopped)];
	summary.notStopped = [...new Set(summary.notStopped)];
	return summary;
}
