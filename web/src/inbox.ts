// The "Needs you" inbox (issue 29, phase 2 of the assistant-style chat; docs/design.md "Needs you inbox"), pure: no React,
// no DOM. The rows come from `GET /api/needs-you` (already oldest first); this file owns the words, the row keys, the
// undo window and the live-region announcement. Every word a card needs already exists in approvals.ts — the inbox
// reuses it, so the same ask reads the same everywhere.
import type { ApprovalInfo, NeedsYouItem, NeedsYouList, SnoozedNeedsYou } from "./api.ts";
import {
	approvalLine,
	approvalPlain,
	approvalReasonLine,
	approvalRuleLine,
	approvalTitle,
	approvalUrl,
} from "./approvals.ts";
import { tr, trPlural } from "./i18n.ts";
import { dayLabel } from "./rooms.ts";

/** How long an inbox decision can still be undone (docs/design.md "Needs you inbox"): the decision is only SENT after this. */
export const UNDO_WINDOW_MS = 5_000;

/** The row's stable key: an approval card is `conversation:id` (unique per conversation), a job its `j`-id per bot. */
export function itemKey(item: NeedsYouItem): string {
	return item.kind === "approval"
		? `approval:${item.approval.bot}:${item.approval.conversation}:${item.approval.id}`
		: `job:${item.job.bot}:${item.job.id}`;
}

/** Decision state stays live for any undecided request, including snoozed requests. */
export function liveInboxKeys({ items, snoozed }: NeedsYouList): ReadonlySet<string> {
	return new Set([...items.map(itemKey), ...snoozed.map(({ item }) => itemKey(item))]);
}

/** The bot a row belongs to (the slug; the view turns it into the display name). */
export function itemBot(item: NeedsYouItem): string {
	return item.kind === "approval" ? item.approval.bot : item.job.bot;
}

/** Where the ask came from, in plain words: a group chat wins over the card's own origin. */
export function originWords(item: NeedsYouItem): string {
	if (item.kind === "job") return tr("Background job");
	if (item.room) return tr("Group chat");
	switch (item.approval.origin) {
		case "routine":
			return tr("Routine");
		case "bot":
			return tr("Another bot");
		default:
			return tr("Chat");
	}
}

/** The row's main line: the same question the card asks (approvals.ts owns the words). */
export function itemTitle(item: NeedsYouItem, botName: string): string {
	if (item.kind === "job") return item.job.title;
	return approvalTitle(botName, item.approval);
}

/** The row's quiet second line: the card's plain line, or what a needs-you job waits for. */
export function itemPlain(item: NeedsYouItem): string {
	if (item.kind === "job") return tr("A background job is paused until you answer.");
	return approvalPlain(item.approval);
}

/** The row's meta line: when it was raised, where from, and the job a card belongs to. */
export function itemMeta(item: NeedsYouItem, now: number): string {
	const parts = [dayLabel(item.at, now), originWords(item)];
	if (item.kind === "approval" && item.approval.jobTitle !== undefined)
		parts.push(tr("job “{title}”", { title: item.approval.jobTitle }));
	return parts.join(" · ");
}

/** The decision button's words: the card's own rule (a login card says "Allow", or chat host grant). */
export function decisionWords(
	decision: "allow" | "deny",
	approval: ApprovalInfo,
	scope?: "once" | "chat",
): string {
	if (approval.kind === "bot") return decision === "deny" ? tr("Not now") : tr("Make bot");
	if (decision === "deny") return tr("Deny");
	if (scope === "chat") return tr("Allow {host} in this chat", { host: approval.host });
	return approval.kind === "login" ? tr("Allow") : tr("Allow once");
}

/** A decision clicked in the inbox and not yet sent: the undo window runs from `at`. */
export type PendingDecision = {
	key: string;
	decision: "allow" | "deny";
	scope?: "once" | "chat";
	approval: ApprovalInfo;
	at: number;
};

/** Milliseconds left in the undo window (0 once it is over — the decision is being sent, Undo is gone). */
export function undoLeft(decision: PendingDecision, now: number): number {
	return Math.max(0, decision.at + UNDO_WINDOW_MS - now);
}

/** The live region's words when the count changes: announced once per change, never on every poll. */
export function announceText(count: number): string {
	if (count === 0) return "";
	return trPlural(count, "{n} thing needs you", "{n} things need you");
}

/** What the SIDEBAR's live region says when the pending count just became `count` after `before` (docs/design.md "Needs you v2"
 *  › Sidebar section): only a rise after the first read (`before` undefined) is announced, and never while the inbox page
 *  is open (`quiet`: that page has its own region). "" says nothing — it also clears the region, so the same words can be
 *  announced again later. */
export function announceRise(
	before: number | undefined,
	count: number | undefined,
	quiet: boolean,
): string {
	if (before === undefined || count === undefined || quiet || count <= before) return "";
	return announceText(count);
}

/** The approval a row can be decided on (a job row without a card has nothing to decide here). */
export function rowApproval(item: NeedsYouItem): ApprovalInfo | undefined {
	return item.kind === "approval" ? item.approval : undefined;
}

/** The full address a web card wants to open, on the row itself (P0-6: the URL is what the user judges). A web card
 *  with no address says so, exactly like the card does; other kinds have no address line. */
export function itemUrl(item: NeedsYouItem): string | undefined {
	if (item.kind !== "approval") return undefined;
	const url = approvalUrl(item.approval);
	if (url !== undefined) return url;
	return item.approval.kind === "web" ? tr("(no address)") : undefined;
}

/** The rule line the card carries (the matched rule or the "couldn't check" note), on the row too. */
export function itemRule(item: NeedsYouItem): string | undefined {
	if (item.kind !== "approval") return undefined;
	return approvalRuleLine(item.approval);
}

/** The safety-guard reason line the card carries when a built-in guard paused the action, on the row too. */
export function itemReason(item: NeedsYouItem): string | undefined {
	if (item.kind !== "approval") return undefined;
	return approvalReasonLine(item.approval);
}

/** What the focused card's k/N keys do with one key press; undefined = not ours. Pure, so the guard is testable without a DOM. */
export type NeedsYouKey = "next" | "prev";

/**
 * The focused card's keyboard guard (issue 31): j/k and the arrows move between items, but never while the owner types,
 * never with Ctrl/Meta/Alt (⌘K must reach Search), and the ARROWS stay with a scrollable preview (`pre`) or an open menu
 * — j/k still work there. `target` describes the event target; omit it when unknown.
 */
export function needsYouKey(
	key: string,
	mods: { ctrl: boolean; meta: boolean; alt: boolean },
	target:
		| { tagName: string; isContentEditable: boolean; inPre: boolean; inMenu: boolean }
		| undefined,
): NeedsYouKey | undefined {
	if (mods.ctrl || mods.meta || mods.alt) return undefined;
	if (target !== undefined) {
		if (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)
			return undefined;
		if ((key === "ArrowDown" || key === "ArrowUp") && (target.inPre || target.inMenu))
			return undefined;
	}
	if (key === "ArrowDown" || key === "j") return "next";
	if (key === "ArrowUp" || key === "k") return "prev";
	return undefined;
}

/** The toast after a reply that cancelled waiting cards of the chat it went to (issue 31); undefined when none were. */
export function replyCancelledNotice(cancelled: number): string | undefined {
	if (cancelled === 0) return undefined;
	return trPlural(
		cancelled,
		"Sent — {n} waiting request in this chat was cancelled.",
		"Sent — {n} waiting requests in this chat were cancelled.",
	);
}

/** Whether Allow can happen on the row: only kinds whose flattened one-line ask is the whole ask — `computer`, `skill` and any future kind are decided on the card (Deny is always on the row). */
const DECIDABLE_KINDS: ReadonlySet<string> = new Set(["egress", "tool", "web", "login"]);
export function canDecide(item: NeedsYouItem): boolean {
	if (item.kind !== "approval") return false;
	return DECIDABLE_KINDS.has(item.approval.kind);
}

/** What a sent row says: "Sent" when the server recorded the decision that was asked for; otherwise the card's own
 *  words for what it actually holds — another tab may have decided the same card first, and the row must not claim
 *  an outcome the server did not record. */
export function sentLabel(after: ApprovalInfo, decision: "allow" | "deny"): string {
	const expected = decision === "allow" ? "allowed" : "denied";
	if (after.status === expected) return tr("Sent");
	return approvalLine(after) || after.status;
}

/** The words for waiting decisions cancelled before they could be sent (logout, an expired session, opening Settings);
 *  undefined when none were waiting, so no notice appears for nothing. */
export function cancelledNotice(cancelled: number): string | undefined {
	if (cancelled === 0) return undefined;
	return trPlural(
		cancelled,
		"{n} waiting decision was cancelled — nothing was sent.",
		"{n} waiting decisions were cancelled — nothing was sent.",
	);
}

/** What the undo window hands to the view: the decisions still waiting, and cancel by row key. */
export type UndoQueue = {
	/** Begin the window for a decision; false when the row already has one open. */
	start: (decision: PendingDecision) => boolean;
	/** Cancel the window: the decision is never sent. */
	undo: (key: string) => void;
	/** The decisions still inside their window (the ones already sent are gone). */
	pending: () => readonly PendingDecision[];
};

/**
 * The undo window's timers (docs/design.md "Needs you inbox"): a decision joins `waiting` and `commit` runs only when the
 * window ends; `undo` clears the timer, so an undone decision is never sent — nothing is ever reversed after the fact.
 * One window per row key: a second click while one is open changes nothing.
 */
export function createUndoQueue(
	commit: (decision: PendingDecision) => void,
	windowMs: number = UNDO_WINDOW_MS,
): UndoQueue {
	const waiting = new Map<string, PendingDecision>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	return {
		start(decision) {
			if (waiting.has(decision.key)) return false;
			waiting.set(decision.key, decision);
			timers.set(
				decision.key,
				setTimeout(() => {
					waiting.delete(decision.key);
					timers.delete(decision.key);
					commit(decision);
				}, windowMs),
			);
			return true;
		},
		undo(key) {
			const timer = timers.get(key);
			if (timer !== undefined) clearTimeout(timer);
			timers.delete(key);
			waiting.delete(key);
		},
		pending: () => [...waiting.values()],
	};
}

/** One snooze choice of the focused card (issue 31): `until` epoch ms; none of them decides the card. */
export type SnoozeOption = {
	id: "hour" | "tomorrow";
	until: number;
	words: string;
};

/** Wall-clock parts of `at` in `timeZone` (IANA name), as a UTC timestamp of those same numbers — the offset-free read. */
function wallInZone(at: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(new Date(at));
	const get = (type: string): number =>
		Number(parts.find((part) => part.type === type)?.value ?? 0);
	return Date.UTC(
		get("year"),
		get("month") - 1,
		get("day"),
		get("hour"),
		get("minute"),
		get("second"),
	);
}

/** 9:00 (or h:m) on a given day IN `timeZone`, as epoch ms. Two offset passes settle the zone's UTC offset at that
 * wall time; the second pass catches a DST transition between the guess and the answer. */
function zonedEpoch(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
): number {
	const guess = Date.UTC(year, month - 1, day, hour, minute);
	const first = guess - (wallInZone(guess, timeZone) - guess);
	const second = guess - (wallInZone(first, timeZone) - first);
	return second;
}

/** The snooze menu (issue 31): 1 hour or tomorrow 9:00 — neither decides the card. "Tomorrow" is
 * the OWNER's day: `timeZone` is the install's timezone (GET /api/settings/timezone, the one routines use), so a bot
 * in another zone and a laptop abroad still snooze to the owner's morning. Without a zone, the browser's local day. */
export function snoozeOptions(now: number, timeZone?: string): SnoozeOption[] {
	let tomorrow: number;
	if (timeZone === undefined) {
		const date = new Date(now);
		date.setDate(date.getDate() + 1);
		date.setHours(9, 0, 0, 0);
		tomorrow = date.getTime();
	} else {
		const today = wallInZone(now, timeZone);
		const next = new Date(
			Date.UTC(
				new Date(today).getUTCFullYear(),
				new Date(today).getUTCMonth(),
				new Date(today).getUTCDate() + 1,
			),
		);
		tomorrow = zonedEpoch(
			next.getUTCFullYear(),
			next.getUTCMonth() + 1,
			next.getUTCDate(),
			9,
			0,
			timeZone,
		);
	}
	return [
		{ id: "hour", until: now + 3_600_000, words: tr("1 hour") },
		{ id: "tomorrow", until: tomorrow, words: tr("Tomorrow 9:00") },
	];
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/** The inbox poll's next delay (issue 31 Minor): the usual cadence, or sooner when a snooze is about to end — the row
 * must come back when its time does, not up to one poll late. */
export function snoozeWakeDelay(
	snoozed: readonly SnoozedNeedsYou[],
	now: number,
	pollMs: number,
): number {
	let next = Number.POSITIVE_INFINITY;
	for (const entry of snoozed) {
		if (entry.until !== null) next = Math.min(next, entry.until);
	}
	if (next === Number.POSITIVE_INFINITY) return pollMs;
	return Math.min(pollMs, Math.max(1_000, next - now + 250));
}

/** Next one-shot wake delay for snooze and approval expiries (`undefined` = no timer needed while sync stream is live). */
export function inboxWakeDelay(
	data: NeedsYouList | undefined,
	now: number,
	maxPollMs?: number,
): number | undefined {
	let next = Number.POSITIVE_INFINITY;
	const consider = (at: number | null | undefined): void => {
		if (typeof at === "number" && Number.isFinite(at) && at > 0) next = Math.min(next, at);
	};
	for (const entry of data?.snoozed ?? []) {
		consider(entry.until);
		if (entry.item.kind === "approval") consider(entry.item.approval.expiresAt);
	}
	for (const item of data?.items ?? []) {
		if (item.kind === "approval") consider(item.approval.expiresAt);
	}
	if (next === Number.POSITIVE_INFINITY) return maxPollMs;
	const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, next - now + 250));
	return maxPollMs === undefined ? delay : Math.min(maxPollMs, delay);
}

/** When a snoozed item comes back, in plain words for its row. `null` is a snooze with no end, saved while the menu still had
 *  "Until I unsnooze" (since removed): stored data keeps it, and the row still reads until the owner brings the ask back. */
export function snoozeWords(until: number | null, now: number): string {
	return until === null
		? tr("Snoozed until you unsnooze")
		: tr("Snoozed until {when}", { when: dayLabel(until, now) });
}

/** Whether `at` falls on the same local day as `now` (the "resolved today" group, issue 31). */
export function sameDay(at: number, now: number): boolean {
	const a = new Date(at);
	const b = new Date(now);
	return (
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate()
	);
}

/** A resolved card's meta line: when it left the pending list, where the ask came from, which bot, and who decided it. */
export function resolvedMeta(
	approval: Pick<ApprovalInfo, "origin" | "decidedBy">,
	at: number,
	now: number,
	botName: string,
): string {
	const origin =
		approval.origin === "routine"
			? tr("Routine")
			: approval.origin === "bot"
				? tr("Another bot")
				: tr("Chat");
	const parts = [dayLabel(at, now), origin, botName];
	if (approval.decidedBy !== "")
		// "system" is the safety rail (approvals.ts auto-deny), not a person: plain words, per design.md §10.
		parts.push(
			approval.decidedBy === "user"
				? tr("you")
				: approval.decidedBy === "system"
					? tr("Safety checks")
					: approval.decidedBy === "auto-review"
						? tr("Auto-review")
						: approval.decidedBy,
		);
	return parts.join(" · ");
}

/** The resolved row's outcome in plain words, from the slim DTO (no body/pathPreview): what happened to the ask. A bot card keeps the chat card's words (approvals.ts `approvalLine`): Made / Not now / Withdrawn. */
export function resolvedOutcome(
	approval: Pick<ApprovalInfo, "kind" | "status"> &
		Partial<Pick<ApprovalInfo, "host" | "grantScope">>,
): string {
	switch (approval.status) {
		case "allowed":
			if (approval.kind === "login") return tr("Signed in");
			if (approval.kind === "web" && approval.grantScope === "chat" && approval.host) {
				return tr("Allowed {host} in this chat", { host: approval.host });
			}
			return approval.kind === "bot" ? tr("Made") : tr("Allowed once");
		case "auto-allowed":
			return tr("Auto-allowed");
		case "denied":
			return approval.kind === "bot" ? tr("Not now") : tr("Denied");
		case "expired":
			return tr("Expired");
		case "cancelled":
			// The proposing bot took its card back: "Withdrawn", as the chat card says (not a user's Cancel).
			return approval.kind === "bot" ? tr("Withdrawn") : tr("Cancelled");
		default:
			return "";
	}
}
