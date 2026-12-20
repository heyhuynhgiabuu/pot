// The "needs you" decision (M7b1, docs/m7-design.md): when a bot finished a run or raised an approval card, wait a few
// minutes and tell the owner only if they have not looked since. Pure: the clock's timers, the seen marker, the
// bot's switch and the card's state are all injected, so a test drives it with a fake clock. Output = one event to a
// `Notifier` (the push sender in core/push.ts); the event carries no message text. Pending deadlines survive a restart.

import type { BlockedKind, PushKind } from "../shared/program-status.ts";

/** What a `Notifier` is told. `entryId` is the conversation log entry (a number as text) the owner has not seen. */
export type NotifyEvent = {
	kind: PushKind;
	/** A bot slug, or a room id. */
	target: string;
	entryId: string;
	blockedKind?: BlockedKind;
};

/** Where an event goes. No-op until the push sender exists (M7b2). */
export interface Notifier {
	notify(event: NotifyEvent): void;
}

/** The notifier used when none is given: drops every event. */
export const noopNotifier: Notifier = { notify: () => {} };

/** Default wait before an unseen entry becomes a notification (3 minutes). */
export const DEFAULT_NOTIFY_DELAY_MS = 3 * 60_000;
/** Default wait before an unseen approval card notifies (15 seconds: approvals block bots waiting on the owner). */
export const DEFAULT_APPROVAL_NOTIFY_DELAY_MS = 15_000;
/** Minimum gap between repeat `"reply"` pushes for the same target while `seen` has not moved (15 minutes). */
export const DEFAULT_REPLY_COOLDOWN_MS = 15 * 60_000;
/** Longest delay the setting accepts (a day): anything above is a typo, not a policy. */
const MAX_NOTIFY_DELAY_MS = 24 * 60 * 60_000;
/** Entries remembered as already notified (oldest dropped). */
const NOTIFIED_KEPT = 500;

function parseDelayEnv(raw: string | undefined, fallback: number, name: string): number {
	const text = raw?.trim();
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isInteger(value) || value < 0 || value > MAX_NOTIFY_DELAY_MS)
		throw new Error(
			`${name} must be a whole number of milliseconds from 0 to ${MAX_NOTIFY_DELAY_MS}, got ${JSON.stringify(raw)}`,
		);
	return value;
}

/** `PI_BOT_NOTIFY_DELAY_MS`: a whole number of milliseconds from 0 to a day; unset or blank = the default. */
export function parseNotifyDelayMs(raw: string | undefined): number {
	return parseDelayEnv(raw, DEFAULT_NOTIFY_DELAY_MS, "PI_BOT_NOTIFY_DELAY_MS");
}

/** `PI_BOT_APPROVAL_NOTIFY_DELAY_MS`: wait before an unseen approval card notifies (default 15 seconds). */
export function parseApprovalNotifyDelayMs(raw: string | undefined): number {
	return parseDelayEnv(raw, DEFAULT_APPROVAL_NOTIFY_DELAY_MS, "PI_BOT_APPROVAL_NOTIFY_DELAY_MS");
}

/** An entry that may need the owner: the event plus, for a card, a check that it is still waiting for a decision. */
export type NotifyCandidate = NotifyEvent & {
	approval?: { conversation: number; id: string };
	stillPending?: () => boolean | Promise<boolean>;
};

/** The restartable part of a notification wait. */
export type PendingNotify = Omit<NotifyCandidate, "stillPending"> & {
	deadline: number;
	deferred?: true;
};

/** Persistence for pending waits, notified dedupe keys, and reply cooldowns. */
export type PendingNotifyStore = {
	load(): PendingNotify[];
	save(rows: PendingNotify[]): void;
	hasNotified?(key: string): boolean;
	markNotified?(key: string, target: string, now: number, maxKept: number): void;
	getReplyCooldown?(target: string): { at: number; seen: number } | undefined;
	setReplyCooldown?(target: string, at: number, seen: number): void;
	forgetTarget?(target: string): void;
	close?(): void;
};

export type NotifyPolicyOptions = {
	delayMs: number;
	/** Wait before an unseen approval card notifies (defaults to `delayMs`). */
	approvalDelayMs?: number;
	/** Suppress repeat `"reply"` pushes for the same target within this window while `seen` has not moved (0 = off). */
	replyCooldownMs?: number;
	notifier: Notifier;
	/** The newest entry id the owner has seen in `target` (0/undefined = none). */
	seen: (target: string) => number | undefined;
	/** The target's notification switch, read when the timer fires (so turning it off in the meantime counts). */
	enabled: (target: string) => boolean | Promise<boolean>;
	approvalPending?: (approval: NonNullable<NotifyCandidate["approval"]>) => Promise<boolean>;
	/** Epoch ms when active quiet hours end at `at`, or undefined when external pings may send now. */
	quietUntil?: (at: number) => number | undefined | Promise<number | undefined>;
	now?: () => number;
	store?: PendingNotifyStore;
	/** Injectable timer (default `setTimeout`, unref'd); returns a cancel function. */
	setTimer?: (fn: () => void, ms: number) => () => void;
};

export type NotifyPolicy = {
	/** Rearm saved deadlines once the harness can resolve switches and approvals. */
	restore(): void;
	/** Start the wait for one entry. The same entry scheduled twice (a replayed hook) waits once and notifies once. */
	schedule(candidate: NotifyCandidate): void;
	/** Re-evaluate quiet-hours-deferred waits immediately (e.g. after quiet hours or timezone changed). */
	refresh(): void;
	/** Forget a deleted bot or room: cancel its waits and its notified marks, and void any decision already in flight. */
	forget(target: string): void;
	/** Cancel every wait (shutdown); nothing schedules or notifies afterwards. */
	close(): void;
};

function defaultSetTimer(fn: () => void, ms: number): () => void {
	const timer = setTimeout(fn, ms);
	timer.unref();
	return () => clearTimeout(timer);
}

/** The policy: notify when the timer fires and ALL of unseen, switch on, card still pending, not notified before hold. */
export function createNotifyPolicy(options: NotifyPolicyOptions): NotifyPolicy {
	const setTimer = options.setTimer ?? defaultSetTimer;
	const now = options.now ?? Date.now;
	const approvalDelayMs = options.approvalDelayMs ?? options.delayMs;
	const replyCooldownMs = Math.max(0, options.replyCooldownMs ?? 0);
	const waiting = new Map<
		string,
		{ cancel: () => void; row: PendingNotify; decide: () => Promise<void> }
	>();
	const notified = new Set<string>();
	const lastReply = new Map<string, { at: number; seen: number }>();
	let closed = false;

	const save = (): void => options.store?.save([...waiting.values()].map(({ row }) => row));
	const isNotified = (key: string): boolean =>
		notified.has(key) || (options.store?.hasNotified?.(key) ?? false);
	const recordNotified = (key: string, target: string): void => {
		notified.add(key);
		if (notified.size > NOTIFIED_KEPT) notified.delete(notified.values().next().value as string);
		options.store?.markNotified?.(key, target, now(), NOTIFIED_KEPT);
	};
	const readReplyCooldown = (target: string): { at: number; seen: number } | undefined =>
		lastReply.get(target) ?? options.store?.getReplyCooldown?.(target);
	const writeReplyCooldown = (target: string, at: number, seen: number): void => {
		lastReply.set(target, { at, seen });
		options.store?.setReplyCooldown?.(target, at, seen);
	};

	/**
	 * Coalesce deferred `"reply"` waits for the same `target` so waking from Quiet Hours sends at most one `"reply"`
	 * (the newest `entryId`). Returns false when a strictly newer deferred `"reply"` for `target` already exists.
	 */
	const coalesceDeferredReplies = (
		target: string,
		keepKey: string,
		keepEntryNum: number,
	): boolean => {
		for (const [otherKey, other] of waiting) {
			if (otherKey === keepKey) continue;
			if (other.row.kind !== "reply" || other.row.target !== target || !other.row.deferred)
				continue;
			if (Number(other.row.entryId) > keepEntryNum) return false;
		}
		for (const [otherKey, other] of [...waiting.entries()]) {
			if (otherKey === keepKey) continue;
			if (other.row.kind !== "reply" || other.row.target !== target || !other.row.deferred)
				continue;
			if (Number(other.row.entryId) < keepEntryNum) {
				other.cancel();
				waiting.delete(otherKey);
			}
		}
		return true;
	};

	const arm = (row: PendingNotify, stillPending?: NotifyCandidate["stillPending"]): boolean => {
		const { kind, target, entryId, deadline, approval, blockedKind } = row;
		const key = `${kind}:${target}:${entryId}`;
		if (closed || waiting.has(key) || isNotified(key)) return false;
		if (
			kind === "reply" &&
			row.deferred &&
			!coalesceDeferredReplies(target, key, Number(entryId))
		) {
			return false;
		}
		const current = () => !closed && waiting.get(key)?.row === row;
		const unseen = () => (options.seen(target) ?? 0) < Number(entryId);
		const decide = async (): Promise<void> => {
			let rearmed = false;
			try {
				if (!current() || !unseen() || !(await options.enabled(target)) || !current()) return;
				if (approval && !(await options.approvalPending?.(approval))) return;
				if (stillPending && !(await stillPending())) return;
				if (!current() || !unseen() || isNotified(key)) return;
				const deferTo = options.quietUntil ? await options.quietUntil(now()) : undefined;
				if (options.quietUntil && (!current() || !unseen() || isNotified(key))) return;
				if (deferTo !== undefined && deferTo > now()) {
					if (kind === "reply" && !coalesceDeferredReplies(target, key, Number(entryId))) {
						return;
					}
					row.deadline = deferTo;
					row.deferred = true;
					const cancel = setTimer(
						() => {
							void decide().catch(() => {});
						},
						Math.max(0, deferTo - now()),
					);
					if (current()) {
						wait.cancel = cancel;
						save();
						rearmed = true;
					} else {
						cancel();
					}
					return;
				}
				if (kind === "reply") {
					const entryNum = Number(entryId);
					const currentNow = now();
					// If a strictly newer `"reply"` for the same target is already due now, let only the newest emit.
					for (const [otherKey, other] of waiting) {
						if (otherKey === key) continue;
						if (
							other.row.kind === "reply" &&
							other.row.target === target &&
							Number(other.row.entryId) > entryNum &&
							other.row.deadline <= currentNow
						) {
							recordNotified(key, target);
							return;
						}
					}
					const currentSeen = options.seen(target) ?? 0;
					if (replyCooldownMs > 0) {
						const prev = readReplyCooldown(target);
						if (
							prev !== undefined &&
							currentSeen <= prev.seen &&
							currentNow - prev.at < replyCooldownMs
						) {
							recordNotified(key, target);
							return;
						}
					}
					writeReplyCooldown(target, currentNow, currentSeen);
				}
				recordNotified(key, target);
				options.notifier.notify({
					kind,
					target,
					entryId,
					...(blockedKind !== undefined ? { blockedKind } : {}),
				});
			} finally {
				if (!rearmed && current()) {
					waiting.delete(key);
					save();
				}
			}
		};
		const wait = { cancel: () => {}, row, decide };
		waiting.set(key, wait);
		const cancel = setTimer(
			() => {
				void decide().catch(() => {});
			},
			Math.max(0, deadline - now()),
		);
		if (current()) wait.cancel = cancel;
		else cancel();
		return true;
	};

	return {
		restore() {
			const before = options.store?.load() ?? [];
			for (const row of before) arm(row);
			if (before.length > waiting.size) save();
		},
		schedule({ stillPending, ...candidate }) {
			const waitMs = candidate.kind === "approval" ? approvalDelayMs : options.delayMs;
			if (arm({ ...candidate, deadline: now() + waitMs }, stillPending)) save();
		},
		refresh() {
			if (closed) return;
			for (const wait of [...waiting.values()]) {
				if (!wait.row.deferred) continue;
				wait.cancel();
				delete wait.row.deferred;
				wait.row.deadline = now();
				void wait.decide().catch(() => {});
			}
		},
		forget(target) {
			if (closed) return;
			let changed = false;
			for (const [key, wait] of waiting) {
				if (wait.row.target !== target) continue;
				wait.cancel();
				waiting.delete(key);
				changed = true;
			}
			if (changed) save();
			for (const key of notified)
				if (key.split(":").slice(1, -1).join(":") === target) notified.delete(key);
			lastReply.delete(target);
			options.store?.forgetTarget?.(target);
		},
		close() {
			closed = true;
			for (const wait of waiting.values()) wait.cancel();
			waiting.clear();
			lastReply.clear();
			options.store?.close?.();
		},
	};
}
