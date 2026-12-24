// Unified seen/unread sync: server-persisted seenEntryId/markedUnread with localStorage fallback only for never-opened chats.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { markSeenRooms, type RoomInfo, roomKey } from "./rooms.ts";
import type { Place } from "./settings.ts";
import { loadSeen, markSeen, type Seen, saveSeen } from "./sidebar.ts";

/** Pending or recently settled optimistic unread toggle guarded by the poll sequence at start/settle. */
export type OptimisticUnreadEntry = {
	value: boolean;
	pending: boolean;
	afterPollId: number;
	opId: number;
};

/** Client-side optimistic seen/unread overlays keyed by bot slug or `room:<id>`. */
export type OptimisticSeenState = {
	seen: Readonly<Record<string, number>>;
	unread: Readonly<Record<string, OptimisticUnreadEntry>>;
};

/** Empty optimistic overlay (stable singleton). */
export const EMPTY_OPTIMISTIC: OptimisticSeenState = {
	seen: Object.create(null) as Record<string, number>,
	unread: Object.create(null) as Record<string, OptimisticUnreadEntry>,
};

function applyItemOverlay<T extends { seenEntryId?: number | null; markedUnread?: boolean }>(
	item: T,
	key: string,
	optimistic: OptimisticSeenState,
): T {
	const optSeen = Object.hasOwn(optimistic.seen, key) ? optimistic.seen[key] : undefined;
	const optUnread = Object.hasOwn(optimistic.unread, key) ? optimistic.unread[key] : undefined;
	const nextSeen =
		optSeen !== undefined ? Math.max(item.seenEntryId ?? 0, optSeen) : item.seenEntryId;
	const nextUnread =
		optUnread !== undefined ? (optUnread.value ? true : undefined) : item.markedUnread;
	if (nextSeen === item.seenEntryId && nextUnread === item.markedUnread) return item;
	const copy = { ...item, seenEntryId: nextSeen };
	if (nextUnread) copy.markedUnread = true;
	else delete copy.markedUnread;
	return copy;
}

/** Apply active optimistic seen/unread overlays onto `items`, returning `items` itself when nothing changed. */
export function applySeenOverlay<T extends { seenEntryId?: number | null; markedUnread?: boolean }>(
	items: T[] | undefined,
	keyOf: (item: T) => string,
	optimistic: OptimisticSeenState,
): T[] | undefined {
	if (!items) return items;
	let out: T[] | undefined;
	for (let i = 0; i < items.length; i++) {
		const item = items[i] as T;
		const next = applyItemOverlay(item, keyOf(item), optimistic);
		if (next !== item) {
			out ??= items.slice();
			out[i] = next;
		}
	}
	return out ?? items;
}

/** Prune settled optimistic entries once a strictly newer poll has landed or a target was removed. */
export function pruneOptimistic(
	state: OptimisticSeenState,
	kind: "bot" | "room",
	items: readonly { key: string; seenEntryId?: number | null }[],
	pollId: number,
): OptimisticSeenState {
	const server = new Map(items.map((item) => [item.key, item.seenEntryId ?? null]));
	const isMine = (key: string) =>
		kind === "room" ? key.startsWith("room:") : !key.startsWith("room:");
	let nextSeen: Record<string, number> | undefined;
	for (const [key, opt] of Object.entries(state.seen)) {
		if (!isMine(key)) continue;
		const s = server.get(key);
		if (!server.has(key) || (s !== null && s !== undefined && s >= opt)) {
			nextSeen ??= Object.assign(Object.create(null) as Record<string, number>, state.seen);
			delete nextSeen[key];
		}
	}
	let nextUnread: Record<string, OptimisticUnreadEntry> | undefined;
	for (const [key, entry] of Object.entries(state.unread)) {
		if (!isMine(key)) continue;
		if (!server.has(key) || (!entry.pending && pollId > entry.afterPollId)) {
			nextUnread ??= Object.assign(
				Object.create(null) as Record<string, OptimisticUnreadEntry>,
				state.unread,
			);
			delete nextUnread[key];
		}
	}
	if (!nextSeen && !nextUnread) return state;
	return { seen: nextSeen ?? state.seen, unread: nextUnread ?? state.unread };
}

/** Track server-authoritative unread state with localStorage fallback only for never-opened chats. */
export function useSeenSync(options: {
	bots: BotInfo[] | undefined;
	botsPollId?: number;
	latestBotsPollId?: () => number;
	selected: string | undefined;
	rooms: RoomInfo[] | undefined;
	roomsPollId?: number;
	latestRoomsPollId?: () => number;
	openRoom: string | undefined;
	page: Place["page"];
	onProblem?: (message: string) => void;
	onUnauthorized?: () => void;
}): {
	seen: Seen;
	bots: BotInfo[] | undefined;
	rooms: RoomInfo[] | undefined;
	markBotUnread: (bot: BotInfo) => void;
	acknowledgeSeen: (target: string, entryId: number) => void;
	acknowledgeUnreadCleared: (target: string) => void;
} {
	const {
		bots,
		botsPollId = 0,
		latestBotsPollId,
		selected,
		rooms,
		roomsPollId = 0,
		latestRoomsPollId,
		openRoom,
		page,
	} = options;
	const [seen, setSeen] = useState<Seen>(() => loadSeen());
	const seenRef = useRef(seen);
	const [optimistic, setOptimistic] = useState<OptimisticSeenState>(EMPTY_OPTIMISTIC);
	const opSeq = useRef(0);
	const latestOp = useRef(new Map<string, number>());
	const callbacks = useRef({
		latestBotsPollId,
		latestRoomsPollId,
		onProblem: options.onProblem,
		onUnauthorized: options.onUnauthorized,
	});
	callbacks.current = {
		latestBotsPollId,
		latestRoomsPollId,
		onProblem: options.onProblem,
		onUnauthorized: options.onUnauthorized,
	};

	// Fallback baseline for rooms with `seenEntryId === null` (never opened on any device yet).
	useEffect(() => {
		if (!rooms || page === "inbox") return;
		const next = markSeenRooms(seenRef.current, rooms, openRoom);
		if (next !== seenRef.current) {
			seenRef.current = next;
			setSeen(next);
			saveSeen(next);
		}
	}, [rooms, openRoom, page]);

	// Fallback baseline for bots with `seenEntryId === null` (never opened on any device yet). Settings is a dialog over
	// the chat, so the open bot still counts as seen; the inbox replaces the chat, so replies keep their unread dot.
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

	useEffect(() => {
		if (!bots) return;
		setOptimistic((prev) =>
			pruneOptimistic(
				prev,
				"bot",
				bots.map((bot) => ({ key: bot.slug, seenEntryId: bot.seenEntryId })),
				botsPollId,
			),
		);
	}, [bots, botsPollId]);

	useEffect(() => {
		if (!rooms) return;
		setOptimistic((prev) =>
			pruneOptimistic(
				prev,
				"room",
				rooms.map((room) => ({ key: roomKey(room.id), seenEntryId: room.seenEntryId })),
				roomsPollId,
			),
		);
	}, [rooms, roomsPollId]);

	const syncedBots = useMemo(
		() => applySeenOverlay(bots, (bot) => bot.slug, optimistic),
		[bots, optimistic],
	);
	const syncedRooms = useMemo(
		() => applySeenOverlay(rooms, (room) => roomKey(room.id), optimistic),
		[rooms, optimistic],
	);

	const markBotUnread = useCallback((bot: BotInfo): void => {
		const slug = bot.slug;
		const opId = ++opSeq.current;
		latestOp.current.set(slug, opId);
		const startedPoll = callbacks.current.latestBotsPollId?.() ?? 0;
		setOptimistic((prev) => ({
			seen: prev.seen,
			unread: Object.assign(
				Object.create(null) as Record<string, OptimisticUnreadEntry>,
				prev.unread,
				{
					[slug]: { value: true, pending: true, afterPollId: startedPoll, opId },
				},
			),
		}));
		api.setUnread(slug, true).then(
			() => {
				const settledPoll = callbacks.current.latestBotsPollId?.() ?? startedPoll;
				setOptimistic((prev) => {
					if (prev.unread[slug]?.opId !== opId) return prev;
					return {
						seen: prev.seen,
						unread: Object.assign(
							Object.create(null) as Record<string, OptimisticUnreadEntry>,
							prev.unread,
							{ [slug]: { value: true, pending: false, afterPollId: settledPoll, opId } },
						),
					};
				});
			},
			(cause: unknown) => {
				if (cause instanceof UnauthorizedError) {
					callbacks.current.onUnauthorized?.();
					return;
				}
				if (latestOp.current.get(slug) !== opId) return;
				setOptimistic((prev) => {
					if (prev.unread[slug]?.opId !== opId) return prev;
					const unread = Object.assign(
						Object.create(null) as Record<string, OptimisticUnreadEntry>,
						prev.unread,
					);
					delete unread[slug];
					return { seen: prev.seen, unread };
				});
				callbacks.current.onProblem?.(
					tr("Couldn't mark {name} as unread.", { name: displayName(bot) }),
				);
			},
		);
	}, []);

	const acknowledgeSeen = useCallback((target: string, entryId: number): void => {
		const opId = ++opSeq.current;
		latestOp.current.set(target, opId);
		const pollId = target.startsWith("room:")
			? (callbacks.current.latestRoomsPollId?.() ?? 0)
			: (callbacks.current.latestBotsPollId?.() ?? 0);
		setOptimistic((prev) => ({
			seen: Object.assign(Object.create(null) as Record<string, number>, prev.seen, {
				[target]: Math.max(prev.seen[target] ?? 0, entryId),
			}),
			unread: Object.assign(
				Object.create(null) as Record<string, OptimisticUnreadEntry>,
				prev.unread,
				{
					[target]: { value: false, pending: false, afterPollId: pollId, opId },
				},
			),
		}));
	}, []);

	const acknowledgeUnreadCleared = useCallback((target: string): void => {
		const opId = ++opSeq.current;
		latestOp.current.set(target, opId);
		const pollId = target.startsWith("room:")
			? (callbacks.current.latestRoomsPollId?.() ?? 0)
			: (callbacks.current.latestBotsPollId?.() ?? 0);
		setOptimistic((prev) => ({
			seen: prev.seen,
			unread: Object.assign(
				Object.create(null) as Record<string, OptimisticUnreadEntry>,
				prev.unread,
				{
					[target]: { value: false, pending: false, afterPollId: pollId, opId },
				},
			),
		}));
	}, []);

	return {
		seen,
		bots: syncedBots,
		rooms: syncedRooms,
		markBotUnread,
		acknowledgeSeen,
		acknowledgeUnreadCleared,
	};
}
