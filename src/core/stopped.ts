// The chat's "Stopped." marker (web/src/Timeline.tsx `Failure`): a display-only entry pi-bot writes when the owner's Stop
// ended a bot's run, so the line stays under that turn — across later messages and after a reload — as a room's log keeps
// its own "Stopped." note (rooms.ts `stop`). Before it (Devin QA 2026-11-23) the line came from `pi.live.runFailure` alone,
// which the next run removes (pi-durable dist/harness/live.d.ts:176-181) and the timeline gives only to its newest turn.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, Harness, TaskId } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";

const ctx = BACKGROUND_CONTEXT;

/** Entry kind of the marker: the run that was open in this chat was stopped by the owner. Display only (no `model`): the transcript shows it, the model never sees it. */
export const STOPPED_ENTRY_KIND = "pibot.stopped";

/** The run `pi.live` last recorded as ended without an answer, if any: read BEFORE a Stop, to tell the run it ends from an older one. */
export async function lastFailedRun(
	harness: Harness,
	conversationId: ConversationId,
): Promise<TaskId | undefined> {
	return (await harness.snapshot(LiveDoc, conversationId, ctx))?.runFailure?.taskId;
}

/**
 * Write the marker once `Conversation.abort()` has resolved: when the run it ended was aborted and was not the one `before`
 * names (a Stop on an idle bot writes nothing); and only while the newest entry is still the one the abort left, and not
 * a marker already (a message from another tab opened a new turn in the meantime, or two Stops raced). Returns whether it
 * was written; the timeline shows the marker under the turn it follows (web/src/turns.ts `buildTimeline`).
 */
export async function noteStoppedRun(
	harness: Harness,
	conversation: Conversation,
	before: TaskId | undefined,
	at: number,
): Promise<boolean> {
	const conversationId = conversation.id;
	const newest = (await conversation.entries({ order: "descending" }, 1, undefined, ctx)).items[0];
	let written = false;
	await harness.commit(async (tx) => {
		const live = await tx.doc(LiveDoc, conversationId);
		const failure = live.runFailure;
		if (live.run !== undefined || failure?.reason !== "aborted" || failure.taskId === before)
			return;
		const newestNow = (await tx.scanEntries({ conversationId, order: "descending" }, 1)).items[0];
		if (newestNow?.id !== newest?.id || newestNow?.kind === STOPPED_ENTRY_KIND) return;
		await tx.appendEntry(conversationId, { kind: STOPPED_ENTRY_KIND, data: { at } });
		written = true;
	}, ctx);
	return written;
}
