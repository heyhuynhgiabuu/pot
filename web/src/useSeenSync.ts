// Per-browser unread markers synced as the open bot or group chat updates.
import { useCallback, useEffect, useRef, useState } from "react";
import type { BotInfo } from "./api.ts";
import { markSeenRooms, type RoomInfo } from "./rooms.ts";
import type { Place } from "./settings.ts";
import { loadSeen, markSeen, type Seen, saveSeen } from "./sidebar.ts";
import { markUnread } from "./unread.ts";

/** Track per-browser seen timestamps for bots and group chats, advancing automatically while open. */
export function useSeenSync(options: {
	bots: BotInfo[] | undefined;
	selected: string | undefined;
	rooms: RoomInfo[] | undefined;
	openRoom: string | undefined;
	page: Place["page"];
}): {
	seen: Seen;
	markBotUnread: (bot: BotInfo) => void;
} {
	const { bots, selected, rooms, openRoom, page } = options;
	const [seen, setSeen] = useState<Seen>(() => loadSeen());
	const seenRef = useRef(seen);

	// The open group chat counts as seen up to its newest message (a room never seen starts as seen).
	useEffect(() => {
		if (!rooms || page === "inbox") return;
		const next = markSeenRooms(seenRef.current, rooms, openRoom);
		if (next !== seenRef.current) {
			seenRef.current = next;
			setSeen(next);
			saveSeen(next);
		}
	}, [rooms, openRoom, page]);

	// Looking at a bot marks what it said as seen; a bot never seen before starts as seen. Settings is a dialog over the
	// chat, which stays on screen behind it: the open bot still counts as seen, so its replies raise no unread dot there.
	// The inbox REPLACES the chat: replies arriving while it is open were not seen, so they keep their unread dot.
	const lookingAt = selected;
	useEffect(() => {
		if (!bots || page === "inbox") return;
		const next = markSeen(seenRef.current, bots, lookingAt);
		if (next !== seenRef.current) {
			seenRef.current = next;
			setSeen(next);
			saveSeen(next);
		}
	}, [bots, lookingAt, page]);

	// "Mark as unread" (S27): the bot's last-seen goes just before its newest activity; opening its chat sets it back (markSeen).
	const markBotUnread = useCallback((bot: BotInfo): void => {
		const next = markUnread(seenRef.current, bot);
		if (next === seenRef.current) return;
		seenRef.current = next;
		setSeen(next);
		saveSeen(next);
	}, []);

	return { seen, markBotUnread };
}
