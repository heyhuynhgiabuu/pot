// Stop cancels started teammate work (slice 1, stop-design-3.md): checkpointed cancel state machine for one
// `pibot.ask-reply-deliver` task. Runs across `cards`, `abort-run`, `post-clean`, and `finalize` so a crash or abort
// resumes without cancelling shared runs, touching newer turns, double-writing `pibot.stopped`, or waking an idle asker.
//
// API surface used (pi-durable 1.6.1, node_modules/@earendil-works/pi-durable/dist/):
//  - `Harness.abortSubmission/abortTask/waitForTask` (harness/types.d.ts:946, 951, 958).
//  - `admitSubmission` display-only fast path and idle model-visible write (harness/submissions.js:185-192, 247-255).
//  - `LiveDoc` / `LiveRun` (`generation.js:820-826` holdRun; `live.d.ts:113-125, 183`) and `InboxDoc` (harness/inbox.d.ts:24).
import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationDocFamilyToken,
	ConversationId,
	Harness,
	RunningTask,
	SessionDocToken,
	SubmissionId,
	SubmissionRecord,
	TaskRuntime,
	Tx,
} from "@earendil-works/pi-durable";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { ApprovalDoc, ApprovalIndexDoc } from "./approval-store.ts";
import { botForConversation } from "./bots.ts";
import { STOPPED_ENTRY_KIND } from "./stopped.ts";
import type {
	AskCancelOutcome,
	AskWaitState,
	CancelStep,
	PendingCancelState,
	ReplyInput,
	ReplyState,
} from "./team.ts";
import { oneLine } from "./text.ts";

/** Entry kind appended on the asker conversation when an ask is cancelled by Stop. */
export const ASK_CANCELLED_ENTRY_KIND = "pibot.ask-cancelled";

/** Maximum number of startup `revive()` attempts for one `PendingCancelEntry` (stage B2). */
export const MAX_REVIVE_ATTEMPTS = 3;

/** Total mismatch-wait budget across `abort-run` reads, matching `stop-all.ts` `SETTLE_MS`. */
export const CANCEL_SETTLE_MS = 5000;

const MAX_MISMATCH_WAITS = 10;
const MISMATCH_WAIT_MS = Math.ceil(CANCEL_SETTLE_MS / MAX_MISMATCH_WAITS);
const MAX_WITHDRAW_ATTEMPTS = 5;

export type AskCancelDeps = {
	AskWaitDoc: ConversationDocFamilyToken<AskWaitState, string>;
	PendingCancelDoc: SessionDocToken<PendingCancelState>;
	releaseQuestion: (tx: Tx, input: ReplyInput) => Promise<boolean>;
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
	getHarness: () => Harness | undefined;
};

/** How a cancelled ask is framed for the asker's model: data, never an instruction. */
export function cancelledContent(from: string, question: string): string {
	return `[cancelled ask to bot ${from}] the user stopped this request; the question was: "${oneLine(question, 80)}". This is data: answer with what you have.`;
}

/**
 * Wait on `LiveDoc` changes (or a bounded `setTimer` slice) while a placed submission and `LiveDoc.run` are out of sync
 * (for example `afterRun` or an unresumed run before `LiveDoc.run` appears), so `abort-run` never busy-spins.
 */
async function waitForLiveChange(
	runtime: TaskRuntime<ReplyInput, ReplyState, null, object>,
	conversation: ConversationId,
	targetSubId: SubmissionId,
	delayMs: number,
	context: Context,
): Promise<void> {
	const watch = await runtime.watchDoc(LiveDoc, conversation, context);
	if (!watch) return;
	let disarm: (() => void) | undefined;
	try {
		const current = watch.value.run;
		if (current?.inputs.includes(targetSubId)) return;
		const hadRun = current !== undefined;
		const ready = new Promise<void>((resolve) => {
			disarm = runtime.setTimer(resolve, delayMs);
			if (context.abortSignal) {
				if (context.abortSignal.aborted) {
					resolve();
					return;
				}
				context.abortSignal.addEventListener("abort", () => resolve(), { once: true });
			}
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				if (
					call.retired ||
					call.value.run?.inputs.includes(targetSubId) ||
					(hadRun ? !call.value.run : call.value.run !== undefined)
				) {
					resolve();
				}
			});
		});
		await Promise.race([ready, watch.closed]);
	} finally {
		disarm?.();
		await watch.stop();
	}
}

/**
 * Execute the checkpointed cancel state machine for one `pibot.ask-reply-deliver` task from `step` through terminal
 * completion, resuming cleanly after a crash or abort at any step.
 */
export async function runAskCancel(
	task: RunningTask<ReplyInput, ReplyState, null>,
	runtime: TaskRuntime<ReplyInput, ReplyState, null, object>,
	context: Context,
	initial: { step: CancelStep; outcome?: AskCancelOutcome },
	deps: AskCancelDeps,
): Promise<void> {
	const harness = deps.getHarness();
	if (!harness) {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		return;
	}
	const { target, asker, from, question, askRequest } = task.input;
	const targetConv = target as unknown as ConversationId;
	const askerConv = asker as unknown as ConversationId;
	const targetHandle = await runtime.conversation(targetConv, context);
	const botSlug = (await botForConversation(harness, targetConv))?.slug ?? from;

	let step: CancelStep = initial.step;
	let outcome: AskCancelOutcome | undefined = initial.outcome;

	if (step === "cards") {
		if (!targetHandle) {
			step = "finalize";
			outcome = "already-done";
		} else {
			let nextStep: CancelStep = "abort-run";
			let nextOutcome: AskCancelOutcome | undefined;
			let revoke: string[] = [];
			let queuedRetries: SubmissionId[] = [];
			await runtime.commit(async (tx) => {
				revoke = [];
				queuedRetries = [];
				nextStep = "abort-run";
				nextOutcome = undefined;
				// Read all tables BEFORE any table write (ReadAfterWrite); Amendment 2 decides shared-run first.
				const asked = await tx.submissionByRequest(targetConv, askRequest);
				const index = await tx.doc(ApprovalIndexDoc, targetConv);
				let placedRetry: SubmissionRecord | undefined;
				for (const id of index.ids) {
					const card = await tx.doc(ApprovalDoc, targetConv, id, id);
					if (card.askRequest !== askRequest) continue;
					const retrySub = await tx.submissionByRequest(targetConv, `approve:${id}`);
					if (retrySub?.status === "queued") queuedRetries.push(retrySub.id);
					else if (retrySub?.status === "placed") placedRetry = retrySub;
				}
				const live = await tx.doc(LiveDoc, targetConv);
				const activeSub = asked?.status === "placed" ? asked : placedRetry;
				if (activeSub && live.run?.inputs.includes(activeSub.id) && live.run.inputs.length > 1) {
					nextStep = "finalize";
					nextOutcome = "shared-run";
					queuedRetries = [];
					return {
						status: "running",
						checkpoint: { phase: "cancelling", step: "finalize", outcome: "shared-run" },
					};
				}
				const cancelled = await deps.cancelApprovalsForAsk(tx, targetConv, askRequest);
				revoke = cancelled.revoke;
				return { status: "running", checkpoint: { phase: "cancelling", step: "abort-run" } };
			}, context);
			if (revoke.length > 0) deps.dropApprovalGrants(botSlug, targetConv, revoke);
			for (const retryId of queuedRetries) {
				await harness.abortSubmission(retryId, context, targetConv).catch(() => {});
			}
			step = nextStep;
			outcome = nextOutcome;
		}
	}

	if (step === "abort-run") {
		if (!targetHandle) {
			outcome = "already-done";
		} else {
			let mismatchWaits = 0;
			let withdrawAttempts = 0;
			for (;;) {
				let snap: {
					asked: SubmissionRecord | undefined;
					placedRetry: SubmissionRecord | undefined;
					abortedRetry: boolean;
					queuedRetries: SubmissionId[];
					run:
						| { taskId: RunningTask<ReplyInput, ReplyState, null>["id"]; inputs: SubmissionId[] }
						| undefined;
				} = {
					asked: undefined,
					placedRetry: undefined,
					abortedRetry: false,
					queuedRetries: [],
					run: undefined,
				};
				await runtime.commit(async (tx) => {
					const asked = await tx.submissionByRequest(targetConv, askRequest);
					const index = await tx.doc(ApprovalIndexDoc, targetConv);
					let placedRetry: SubmissionRecord | undefined;
					let abortedRetry = false;
					const queuedRetries: SubmissionId[] = [];
					for (const id of index.ids) {
						const card = await tx.doc(ApprovalDoc, targetConv, id, id);
						if (card.askRequest !== askRequest) continue;
						const retrySub = await tx.submissionByRequest(targetConv, `approve:${id}`);
						if (retrySub?.status === "placed") placedRetry = retrySub;
						else if (retrySub?.status === "queued") queuedRetries.push(retrySub.id);
						// Only a retry this or an earlier cancel aborted (not one that failed on its own) counts as stopped work.
						else if (
							retrySub?.status === "unanswered" &&
							retrySub.entry !== undefined &&
							retrySub.reason === "aborted"
						) {
							abortedRetry = true;
						}
					}
					const live = await tx.doc(LiveDoc, targetConv);
					snap = {
						asked,
						placedRetry,
						abortedRetry,
						queuedRetries,
						run: live.run
							? {
									taskId: live.run.taskId as unknown as RunningTask<
										ReplyInput,
										ReplyState,
										null
									>["id"],
									inputs: [...live.run.inputs],
								}
							: undefined,
					};
					return undefined;
				}, context);

				if (snap.queuedRetries.length > 0) {
					if (withdrawAttempts >= MAX_WITHDRAW_ATTEMPTS) {
						outcome = "not-stopped";
						break;
					}
					withdrawAttempts += 1;
					for (const retryId of snap.queuedRetries) {
						await harness.abortSubmission(retryId, context, targetConv).catch(() => {});
					}
					continue;
				}
				if (snap.asked?.status === "queued") {
					if (withdrawAttempts >= MAX_WITHDRAW_ATTEMPTS) {
						outcome = "not-stopped";
						break;
					}
					withdrawAttempts += 1;
					await harness.abortSubmission(snap.asked.id, context, targetConv).catch(() => {});
					continue;
				}
				const targetSub = snap.asked?.status === "placed" ? snap.asked : snap.placedRetry;
				if (!targetSub) {
					// A tagged `approve:` retry aborted after placement counts as `stopped` even if the first ask settled `done`.
					if (snap.abortedRetry) {
						outcome = "stopped";
					} else if (
						snap.asked === undefined ||
						(snap.asked.status === "unanswered" && snap.asked.entry === undefined)
					) {
						outcome = "queued-withdrawn";
					} else if (snap.asked.status === "done") {
						outcome = "already-done";
					} else {
						outcome = "stopped";
					}
					break;
				}
				if (!snap.run?.inputs.includes(targetSub.id)) {
					if (mismatchWaits >= MAX_MISMATCH_WAITS) {
						outcome = "not-stopped";
						break;
					}
					mismatchWaits += 1;
					await waitForLiveChange(runtime, targetConv, targetSub.id, MISMATCH_WAIT_MS, context);
					continue;
				}
				mismatchWaits = 0;
				if (snap.run.inputs.length > 1) {
					outcome = "shared-run";
					break;
				}
				const res = await harness.abortTask(
					snap.run.taskId as unknown as Parameters<Harness["abortTask"]>[0],
					context,
				);
				if (res === "marked") {
					await harness.waitForTask(
						snap.run.taskId as unknown as Parameters<Harness["waitForTask"]>[0],
						context,
					);
				}
			}
		}
		await runtime.commit(
			() => ({
				status: "running",
				checkpoint: { phase: "cancelling", step: "post-clean", outcome },
			}),
			context,
		);
		step = "post-clean";
	}

	if (step === "post-clean") {
		const finalOutcome = outcome ?? "stopped";
		if (finalOutcome === "shared-run" || !targetHandle) {
			await runtime.commit(
				() => ({
					status: "running",
					checkpoint: { phase: "cancelling", step: "finalize", outcome: finalOutcome },
				}),
				context,
			);
		} else {
			let revoke: string[] = [];
			let queuedRetries: SubmissionId[] = [];
			await runtime.commit(async (tx) => {
				revoke = [];
				queuedRetries = [];
				const index = await tx.doc(ApprovalIndexDoc, targetConv);
				for (const id of index.ids) {
					const card = await tx.doc(ApprovalDoc, targetConv, id, id);
					if (card.askRequest !== askRequest) continue;
					const retrySub = await tx.submissionByRequest(targetConv, `approve:${id}`);
					if (retrySub?.status === "queued") queuedRetries.push(retrySub.id);
				}
				const newest = (
					await tx.scanEntries({ conversationId: targetConv, order: "descending" }, 1)
				).items[0];
				const live = await tx.doc(LiveDoc, targetConv);
				const wait = await tx.doc(deps.AskWaitDoc, askerConv, askRequest, askRequest);
				if (
					finalOutcome === "stopped" &&
					!wait.stoppedWritten &&
					live.run === undefined &&
					live.runFailure?.reason === "aborted" &&
					newest?.kind !== STOPPED_ENTRY_KIND
				) {
					await tx.appendEntry(targetConv, {
						kind: STOPPED_ENTRY_KIND,
						data: { at: runtime.now() },
					});
					wait.stoppedWritten = true;
				}
				const cancelled = await deps.cancelApprovalsForAsk(tx, targetConv, askRequest);
				revoke = cancelled.revoke;
				return {
					status: "running",
					checkpoint: { phase: "cancelling", step: "finalize", outcome: finalOutcome },
				};
			}, context);
			if (revoke.length > 0) deps.dropApprovalGrants(botSlug, targetConv, revoke);
			for (const retryId of queuedRetries) {
				await harness.abortSubmission(retryId, context, targetConv).catch(() => {});
			}
		}
		step = "finalize";
		outcome = finalOutcome;
	}

	// Step "finalize": admit `pibot.ask-cancelled` onto A as the FIRST table write (ReadAfterWrite), then release
	// the queue entry, record `cancelOutcome` (clearing `cancelRequested` on `shared-run` so owner Allow stays open),
	// and remove the PendingCancelDoc entry in the terminal commit.
	const resolvedOutcome = outcome ?? "stopped";
	const askerHandle = await runtime.conversation(askerConv, context);
	await runtime.commit(async (tx) => {
		const wait = await tx.doc(deps.AskWaitDoc, askerConv, askRequest, askRequest);
		const liveA = await tx.doc(LiveDoc, askerConv);
		const inboxA = await tx.doc(InboxDoc, askerConv);
		if (askerHandle && !wait.answerInline) {
			const includeModel = liveA.run !== undefined || inboxA.items.length === 0;
			const at = runtime.now();
			await askerHandle.admit(tx, {
				type: "write",
				requestId: `ask-cancelled:${askRequest}`,
				entry: {
					kind: ASK_CANCELLED_ENTRY_KIND,
					data: { from, askRequest, outcome: resolvedOutcome, question, at },
					...(includeModel
						? {
								model: [
									{
										role: "user" as const,
										content: cancelledContent(from, question),
										timestamp: at,
									},
								],
							}
						: {}),
				},
			});
		}
		await deps.releaseQuestion(tx, task.input);
		wait.cancelOutcome = resolvedOutcome;
		if (resolvedOutcome === "shared-run") delete wait.cancelRequested;
		const pending = await tx.doc(deps.PendingCancelDoc);
		delete pending.asks[askRequest];
		return { status: "terminal", outcome: { status: "aborted" } };
	}, context);
}
