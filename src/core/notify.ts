// Notifications (M7b1, docs/m7-design.md): the seen markers, the policy and the seams that feed it. One object per
// install, built by `openBotHarness` (like `approvals`, `routines`). A bot's finished run is seen by a commit observer
// (`Session.observeCommits`, types.d.ts:1124-1135): when the conversation's `pi.live` doc loses its `run`, the newest entry
// is the answer. An `afterRun` hook would be simpler but it keeps the conversation busy until the hook is done, which
// changes run semantics (a caller that waits for the answer and then deletes the bot would see it busy). Rooms and
// approvals call `reply`/`approval` themselves where they write the entry; a card raised in a group chat calls
// `approval` with its room's target and its pointer entry, so it notifies as a room reply does (G4 S4). Routine job
// results notify from their passive result entry; a scheduled NOTHING_NEW result never starts a notification wait.
// Nothing is sent here: events go to the injected `Notifier` (M7b2 = web push). Nothing here throws into a run.
//
// Targets: a bot is its slug, a room is `room:<id>` (a room id `r1` is also a valid bot slug, so the two must not collide).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	CommitObservation,
	ConversationId,
	EntryRecord,
	Harness,
} from "@earendil-works/pi-durable";
import { AssistantEntry } from "@earendil-works/pi-durable";
import type { BlockedKind } from "../shared/program-status.ts";
import { readApproval } from "./approval-store.ts";
import { botBySlug, botForConversation } from "./bots.ts";
import { openNotifyDb } from "./notify-db.ts";
import {
	createNotifyPolicy,
	DEFAULT_APPROVAL_NOTIFY_DELAY_MS,
	DEFAULT_NOTIFY_DELAY_MS,
	DEFAULT_REPLY_COOLDOWN_MS,
	type Notifier,
	type NotifyCandidate,
	noopNotifier,
} from "./notify-policy.ts";
import { openNotifyStore } from "./notify-store.ts";
import { readRoom } from "./rooms-store.ts";
import { getOwnerTimezone, getQuietHours, ROUTINE_MISSED_ENTRY_KIND } from "./routine-store.ts";
import { isQuietAnswer } from "./routines.ts";
import { quietHoursEnd } from "./schedule.ts";
import { openSeenStore, type SeenStore } from "./seen-store.ts";

const ctx = BACKGROUND_CONTEXT;

/** The target name of a room (`room:r1`). */
export function roomTarget(roomId: string): string {
	return `room:${roomId}`;
}

export type NotificationsOptions = {
	/** Where `notify.sqlite` (and legacy `seen.json`) lives (`<dataDir>/state`). */
	stateDir: string;
	delayMs?: number;
	approvalDelayMs?: number;
	replyCooldownMs?: number;
	notifier?: Notifier;
	setTimer?: (fn: () => void, ms: number) => () => void;
	now?: () => number;
	/** Optional callback invoked when a target (bot or room) is forgotten (e.g. to clear push outbox rows). */
	onForget?: (target: string) => void;
};

export type Notifications = {
	/** Give it the open harness (the switch and the bot of a conversation are read from the registry); starts watching runs end. */
	attach(harness: Harness): void;
	/** The owner's seen markers (`POST /api/seen`). */
	seen: SeenStore;
	/** A bot or room wrote entry `entryId` the owner may need to see. */
	reply(target: string, entryId: number): void;
	/** An approval card was raised as entry `entryId` of `target` (a bot's chat, or a group chat's log). */
	approval(
		target: string,
		entryId: number,
		approval: { conversation: number; id: string },
		blockedKind?: BlockedKind,
	): void;
	/** Re-evaluate quiet-hours-deferred waits (after quiet hours or timezone changes). */
	refresh(): void;
	/** A bot or room was deleted: cancel its waits and forget its seen marker, so a later one with the same name starts clean. */
	forget(target: string): void;
	/** Stop watching and cancel every wait. */
	close(): void;
};

/** Build the notifications of one install. */
export function createNotifications(options: NotificationsOptions): Notifications {
	let harness: Harness | undefined;
	const now = options.now ?? Date.now;
	const notifyDb = openNotifyDb(options.stateDir, now);
	let seen: SeenStore;
	let policy: ReturnType<typeof createNotifyPolicy>;
	// A room has no switch of its own: it notifies when any member bot's switch is on.
	const enabled = async (target: string): Promise<boolean> => {
		if (!harness) return false;
		if (target.startsWith("room:")) {
			const room = await readRoom(harness, target.slice("room:".length));
			if (!room) return false;
			for (const slug of room.members)
				if ((await botBySlug(harness, slug))?.notify === true) return true;
			return false;
		}
		return (await botBySlug(harness, target))?.notify === true;
	};
	const delayMs = options.delayMs ?? DEFAULT_NOTIFY_DELAY_MS;
	try {
		seen = openSeenStore(options.stateDir, notifyDb, now);
		policy = createNotifyPolicy({
			delayMs,
			approvalDelayMs:
				options.approvalDelayMs ?? Math.min(delayMs, DEFAULT_APPROVAL_NOTIFY_DELAY_MS),
			replyCooldownMs: options.replyCooldownMs ?? DEFAULT_REPLY_COOLDOWN_MS,
			notifier: options.notifier ?? noopNotifier,
			seen: (target) => seen.get(target),
			enabled,
			approvalPending: async ({ conversation, id }) => {
				if (!harness) return false;
				const approval = await readApproval(harness, conversation as unknown as ConversationId, id);
				return (
					approval?.status === "pending" && (approval.expiresAt === 0 || approval.expiresAt > now())
				);
			},
			quietUntil: async (at) => {
				if (!harness) return undefined;
				const [quietHours, zone] = await Promise.all([
					getQuietHours(harness),
					getOwnerTimezone(harness),
				]);
				return quietHoursEnd(at, zone, quietHours);
			},
			store: openNotifyStore(options.stateDir, notifyDb),
			now,
			...(options.setTimer ? { setTimer: options.setTimer } : {}),
		});
	} catch (error) {
		notifyDb.close();
		throw error;
	}
	const schedule = (candidate: NotifyCandidate): void => policy.schedule(candidate);
	const routineEntryArrived = async (entry: EntryRecord): Promise<void> => {
		if (!harness) return;
		const data = entry.data as
			| {
					routine?: boolean;
					hideIfQuiet?: boolean;
					routineNotify?: string;
					silent?: boolean;
					status?: string;
					summary?: string;
			  }
			| undefined;
		if (
			entry.kind === "pibot.job-result" &&
			(!data?.routine ||
				data.silent === true ||
				(data.routineNotify === "silent" && data.hideIfQuiet !== false) ||
				(data.hideIfQuiet && data.status === "done" && isQuietAnswer(data.summary ?? "")))
		)
			return;
		const bot = await botForConversation(harness, entry.conversationId);
		if (bot?.conversationId === entry.conversationId)
			schedule({
				kind: data?.status === "failed" ? "error" : "reply",
				target: bot.slug,
				entryId: String(entry.id),
			});
	};

	/**
	 * A run of `conversationId` may just have ended: when the newest entry is a finished text answer or error of the
	 * bot's own chat (not a tool round or an abort), start the wait for it. Idempotent: the same entry waits once.
	 */
	const runMayHaveEnded = async (conversationId: ConversationId): Promise<void> => {
		if (!harness) return;
		const bot = await botForConversation(harness, conversationId);
		if (!bot || bot.conversationId !== conversationId) return; // a room turn is reported by the room
		const conversation = await harness.conversation(conversationId, ctx);
		const newest = (await conversation?.entries({ order: "descending" }, 1, undefined, ctx))
			?.items[0];
		if (!newest || !AssistantEntry.is(newest)) return;
		const stop = (newest.model?.[0] as { stopReason?: string } | undefined)?.stopReason;
		if (stop === "toolUse" || stop === "aborted") return;
		schedule({
			kind: stop === "error" ? "error" : "reply",
			target: bot.slug,
			entryId: String(newest.id),
		});
	};

	let observation: CommitObservation | undefined;

	return {
		attach: (opened) => {
			harness = opened;
			policy.restore();
			observation?.detach();
			observation = opened.observeCommits({
				// Queue reads without holding the synchronous publication.
				advance: (publication) => {
					for (const change of publication.changes) {
						if (
							change.type === "entry" &&
							(change.value.kind === "pibot.job-result" ||
								change.value.kind === ROUTINE_MISSED_ENTRY_KIND)
						) {
							void routineEntryArrived(change.value).catch(() => {});
							continue;
						}
						if (change.type !== "document" || change.kind !== "change") continue;
						if (change.record.kind !== "pi.live" || change.conversationId === undefined) continue;
						if ((change.value as { run?: unknown }).run !== undefined) continue;
						void runMayHaveEnded(change.conversationId).catch(() => {});
					}
				},
				end: () => {},
			});
		},
		seen,
		reply: (target, entryId) => schedule({ kind: "reply", target, entryId: String(entryId) }),
		approval: (target, entryId, approval, blockedKind) =>
			schedule({
				kind: "approval",
				target,
				entryId: String(entryId),
				approval,
				...(blockedKind !== undefined ? { blockedKind } : {}),
			}),
		refresh: () => policy.refresh(),
		forget: (target) => {
			policy.forget(target);
			seen.drop(target);
			options.onForget?.(target);
		},
		close: () => {
			observation?.detach();
			policy.close();
			notifyDb.close();
		},
	};
}
