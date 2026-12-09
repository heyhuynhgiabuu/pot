// "Mark as unread" in a bot's menu (docs/grok-parity-plan.md S27, P2). Unread is client-side: the sidebar compares a bot's
// newest activity with the last time this browser looked (`Seen`, sidebar.ts, localStorage). Marking a bot unread sets its
// "last seen" just before its newest activity, so the sidebar's existing indicator shows; opening the chat runs the usual
// `markSeen`, which sets it to the newest activity again — that is the whole "cleared when read". Per browser, no server
// state. Pure: no React, no DOM.
import type { BotInfo } from "./api.ts";
import type { Seen } from "./sidebar.ts";

/** `seen` with `bot` due as unread; returns `seen` itself when it already is. */
export function markUnread(seen: Seen, bot: BotInfo): Seen {
	const before = bot.lastActivityAt - 1;
	const lastSeen = seen[bot.slug];
	if (lastSeen !== undefined && lastSeen <= before) return seen;
	return Object.assign(Object.create(null) as Seen, seen, { [bot.slug]: before });
}

/** Can the menu offer "Mark as unread"? Not for the chat that is open: it is being read right now. */
export function canMarkUnread(slug: string, selected: string | undefined): boolean {
	return slug !== selected;
}
