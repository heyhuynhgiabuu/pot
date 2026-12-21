// Pure view logic for the sidebar's "Done while you were away" section (no React, no DOM).
import type { BotInfo, DeskItem } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { relativeTime } from "./sidebar.ts";

/** Number of rows shown before "Show N more". */
export const DESK_COLLAPSED_MAX = 5;
/** Section heading. */
export const DESK_HEADING = "Done while you were away";
/** Subtitle shown for failed jobs. */
export const DESK_FAILED_TEXT = "Didn't finish";
/** Notice shown when a jumped-to task is no longer in the chat transcript. */
export const DESK_NOT_FOUND_MESSAGE = "That task is no longer in this chat.";
/** Notice shown when a jumped-to task could not be opened because loading older messages failed. */
export const DESK_LOAD_FAILED_MESSAGE = "That task couldn't be opened right now. Try again.";

/** View model for one row in "Done while you were away". */
export type DeskRow = {
	key: string;
	item: DeskItem;
	botSlug: string;
	botName: string;
	timeLabel: string;
	title: string;
	detail: string;
	failed: boolean;
};

/** Frozen section snapshot held while the pointer or keyboard focus is inside the section. */
export type DeskSnapshot = {
	items: readonly DeskItem[];
	now: number;
	expanded: boolean;
};

/** Stable row key for a Desk item. */
export function deskItemKey(item: DeskItem): string {
	return `${item.bot}:${item.jobId}`;
}

/** Items that did not finish first, so the 5-row cap never hides one; each group keeps the server's newest-first order. */
export function orderDeskItems(items: readonly DeskItem[]): DeskItem[] {
	return [
		...items.filter((item) => item.status === "failed"),
		...items.filter((item) => item.status !== "failed"),
	];
}

/** The line under the heading, e.g. "1 didn't finish · 3 done"; a zero part is left out. */
export function deskCountLine(items: readonly DeskItem[]): string {
	const failed = items.filter((item) => item.status === "failed").length;
	const done = items.length - failed;
	const parts: string[] = [];
	if (failed > 0) parts.push(tr("{n} didn't finish", { n: failed }));
	if (done > 0) parts.push(tr("{n} done", { n: done }));
	return parts.join(" · ");
}

/** Build display rows from `GET /api/desk` items, resolving bot display names and relative times. */
export function buildDeskRows(
	items: readonly DeskItem[],
	bots: readonly BotInfo[] | undefined,
	now: number,
): DeskRow[] {
	return orderDeskItems(items).map((item) => {
		const bot = bots?.find((candidate) => candidate.slug === item.bot);
		const botName = bot === undefined ? item.bot : displayName(bot);
		const failed = item.status === "failed";
		return {
			key: deskItemKey(item),
			item,
			botSlug: item.bot,
			botName,
			timeLabel: relativeTime(item.endedAt, now),
			title: item.title,
			detail: failed ? tr(DESK_FAILED_TEXT) : item.summary,
			failed,
		};
	});
}

/** Rows visible under the 5-row cap unless expanded. */
export function deskVisibleRows(rows: readonly DeskRow[], expanded: boolean): readonly DeskRow[] {
	return expanded || rows.length <= DESK_COLLAPSED_MAX ? rows : rows.slice(0, DESK_COLLAPSED_MAX);
}

/** Number of hidden rows when collapsed. */
export function deskMoreCount(total: number): number {
	return Math.max(0, total - DESK_COLLAPSED_MAX);
}

/** Button label for expanding/collapsing the Desk list, or undefined when 5 or fewer rows exist. */
export function deskToggleLabel(total: number, expanded: boolean): string | undefined {
	if (total <= DESK_COLLAPSED_MAX) return undefined;
	return expanded ? tr("Show fewer") : tr("Show {n} more", { n: deskMoreCount(total) });
}

/** Next rendered snapshot: kept frozen while `held` (pointer or focus inside the section), otherwise updated and auto-collapsed at <=5 rows. */
export function nextDeskSnapshot(
	current: DeskSnapshot,
	incoming: { items: readonly DeskItem[]; now: number },
	held: boolean,
): DeskSnapshot {
	if (held) return current;
	return {
		items: incoming.items,
		now: incoming.now,
		expanded: incoming.items.length > DESK_COLLAPSED_MAX ? current.expanded : false,
	};
}

/** Structural selector interface so entry lookup is testable without DOM lib. */
export type QueryTarget<T> = { querySelector(selectors: string): T | null };

/** Find the DOM anchor for `openEntry` (`id` first, then `fallbackId` if present and distinct). */
export function findEntryTarget<T>(
	container: QueryTarget<T> | null | undefined,
	openEntry: { id: number; fallbackId?: number },
): T | null {
	if (!container) return null;
	const selector = (id: number): string =>
		`#entry-${id}, [data-entry-ids~="${id}"], #ask-${id}, #job-card-${id}`;
	const primary = container.querySelector(selector(openEntry.id));
	if (primary) return primary;
	if (openEntry.fallbackId !== undefined && openEntry.fallbackId !== openEntry.id) {
		return container.querySelector(selector(openEntry.fallbackId));
	}
	return null;
}

/** Input for one step of the chat-scroll entry jump state machine. */
export type EntryJumpState = {
	nonce: number;
	loaded: boolean;
	needsRefetch: boolean;
	settledNonce: number | undefined;
	triedLoadNonce: number | undefined;
	found: boolean;
	loadingOlder: boolean;
	error: string | undefined;
	nextBefore: number | undefined;
	pendingTarget?: boolean;
	pendingTargetFailed?: boolean;
	pagesLoaded?: number;
	maxPages?: number;
};

/** Outcome of one step of the chat-scroll entry jump state machine. */
export type EntryJumpAction =
	| { kind: "wait" }
	| { kind: "focus" }
	| { kind: "load-older" }
	| { kind: "load-failed" }
	| { kind: "too-far" }
	| { kind: "not-found" };

/** Decide the next step for a chat entry jump, waiting for reconnect refetch and trying `loadOlder()` once per nonce even over a stale error. */
export function nextEntryJumpStep(state: EntryJumpState): EntryJumpAction {
	if (!state.loaded || state.needsRefetch || state.settledNonce === state.nonce) {
		return { kind: "wait" };
	}
	if (state.found) return { kind: "focus" };
	if (state.pendingTargetFailed) return { kind: "load-failed" };
	if (state.pendingTarget) return { kind: "wait" };
	if (state.loadingOlder) return { kind: "wait" };
	// No more pages means the card is absent: a failed load leaves `nextBefore` alone, so this check comes first.
	if (state.nextBefore === undefined) return { kind: "not-found" };
	if (state.error !== undefined && state.triedLoadNonce === state.nonce) {
		return { kind: "load-failed" };
	}
	if (state.pagesLoaded !== undefined && state.pagesLoaded >= (state.maxPages ?? 20)) {
		return { kind: "too-far" };
	}
	return { kind: "load-older" };
}

/** Clear `openEntry` once its jump settles, unless a newer jump already replaced it. */
export function settleOpenEntry<T extends { nonce: number }>(
	current: T | undefined,
	nonce: number,
): T | undefined {
	return current?.nonce === nonce ? undefined : current;
}
