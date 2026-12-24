// Unified seen/unread sync: server-persisted seenEntryId/markedUnread with localStorage fallback only for never-opened chats.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { markSeenRooms, type RoomInfo, roomKey } from "./rooms.ts";
import type { Place } from "./settings.ts";
import { loadSeen, markSeen, type Seen, saveSeen } from "./sidebar.ts";

/** Optimistic seen/unread overlay for one target (bot slug or `room:<id>`). */
export type OptimisticEntry = {
	seen?: number;
	unread?: boolean;
	pending?: boolean;
	afterPollId?: number;
	opId?: number;
};

/** Client-side optimistic seen/unread overlays keyed by bot slug or `room:<id>`. */
export type OptimisticSeenState = Readonly<Record<string, OptimisticEntry>>;

/** Empty optimistic overlay (stable singleton). */
export const EMPTY_OPTIMISTIC: OptimisticSeenState = Object.create(null) as OptimisticSeenState;

function withKey<V>(map: Readonly<Record<string, V>>, key: string, value?: V): Record<string, V> {
	const copy = Object.assign(Object.create(null) as Record<string, V>, map);
	if (value === undefined) delete copy[key];
	else copy[key] = value;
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
		const key = keyOf(item);
		const opt = Object.hasOwn(optimistic, key) ? optimistic[key] : undefined;
		if (!opt) continue;
		const nextSeen =
			opt.seen !== undefined ? Math.max(item.seenEntryId ?? 0, opt.seen) : item.seenEntryId;
		const nextUnread =
			opt.unread !== undefined ? (opt.unread ? true : undefined) : item.markedUnread;
		if (nextSeen === item.seenEntryId && nextUnread === item.markedUnread) continue;
		const copy = { ...item, seenEntryId: nextSeen };
		if (nextUnread) copy.markedUnread = true;
		else delete copy.markedUnread;
		out ??= items.slice();
		out[i] = copy;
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
	let next: Record<string, OptimisticEntry> | undefined;
	for (const [key, opt] of Object.entries(state)) {
		if ((kind === "room") !== key.startsWith("room:")) continue;
		if (!server.has(key)) {
			next = withKey(next ?? state, key);
			continue;
		}
		const s = server.get(key);
		const keepSeen = opt.seen !== undefined && (s === null || s === undefined || s < opt.seen);
		const keepUnread =
			opt.unread !== undefined && (opt.pending === true || pollId <= (opt.afterPollId ?? 0));
		if (!keepSeen && !keepUnread) {
			next = withKey(next ?? state, key);
		} else if (keepSeen !== (opt.seen !== undefined) || keepUnread !== (opt.unread !== undefined)) {
			next = withKey(next ?? state, key, {
				...(keepSeen ? { seen: opt.seen } : {}),
				...(keepUnread
					? {
							unread: opt.unread,
							pending: opt.pending,
							afterPollId: opt.afterPollId,
							opId: opt.opId,
						}
					: {}),
			});
		}
	}
	return next ?? state;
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
	acknowledgeSeen: (target: string, entryId?: number) => void;
} {
	const { bots, botsPollId = 0, selected, rooms, roomsPollId = 0, openRoom, page } = options;
	const [seen, setSeen] = useState<Seen>(() => loadSeen());
	const seenRef = useRef(seen);
	const [optimistic, setOptimistic] = useState<OptimisticSeenState>(EMPTY_OPTIMISTIC);
	const opSeq = useRef(0);
	const latestOp = useRef(new Map<string, number>());
	const opts = useRef(options);
	opts.current = options;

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

	// Fallback baseline for bots with `seenEntryId === null` (never opened on any device yet).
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
		if (bots)
			setOptimistic((p) =>
				pruneOptimistic(
					p,
					"bot",
					bots.map((b) => ({ key: b.slug, seenEntryId: b.seenEntryId })),
					botsPollId,
				),
			);
	}, [bots, botsPollId]);

	useEffect(() => {
		if (rooms)
			setOptimistic((p) =>
				pruneOptimistic(
					p,
					"room",
					rooms.map((r) => ({ key: roomKey(r.id), seenEntryId: r.seenEntryId })),
					roomsPollId,
				),
			);
	}, [rooms, roomsPollId]);

	const syncedBots = useMemo(
		() => applySeenOverlay(bots, (b) => b.slug, optimistic),
		[bots, optimistic],
	);
	const syncedRooms = useMemo(
		() => applySeenOverlay(rooms, (r) => roomKey(r.id), optimistic),
		[rooms, optimistic],
	);

	const markBotUnread = useCallback((bot: BotInfo): void => {
		const slug = bot.slug;
		const opId = ++opSeq.current;
		latestOp.current.set(slug, opId);
		const put = (pending: boolean) => {
			const afterPollId = opts.current.latestBotsPollId?.() ?? 0;
			setOptimistic((prev) => {
				const cur = Object.hasOwn(prev, slug) ? prev[slug] : undefined;
				if (!pending && cur?.opId !== opId) return prev;
				return withKey(prev, slug, {
					...(cur?.seen !== undefined ? { seen: cur.seen } : {}),
					unread: true,
					pending,
					afterPollId,
					opId,
				});
			});
		};
		put(true);
		api.setUnread(slug, true).then(
			() => put(false),
			(cause: unknown) => {
				if (cause instanceof UnauthorizedError) {
					opts.current.onUnauthorized?.();
					return;
				}
				if (latestOp.current.get(slug) !== opId) return;
				setOptimistic((prev) => {
					const cur = Object.hasOwn(prev, slug) ? prev[slug] : undefined;
					if (cur?.opId !== opId) return prev;
					return withKey(prev, slug, cur.seen !== undefined ? { seen: cur.seen } : undefined);
				});
				opts.current.onProblem?.(tr("Couldn't mark {name} as unread.", { name: displayName(bot) }));
			},
		);
	}, []);

	const acknowledgeSeen = useCallback((target: string, entryId?: number): void => {
		const opId = ++opSeq.current;
		latestOp.current.set(target, opId);
		const afterPollId =
			(target.startsWith("room:")
				? opts.current.latestRoomsPollId?.()
				: opts.current.latestBotsPollId?.()) ?? 0;
		setOptimistic((prev) => {
			const cur = Object.hasOwn(prev, target) ? prev[target] : undefined;
			const seenVal = entryId !== undefined ? Math.max(cur?.seen ?? 0, entryId) : cur?.seen;
			return withKey(prev, target, {
				...(seenVal !== undefined ? { seen: seenVal } : {}),
				unread: false,
				pending: false,
				afterPollId,
				opId,
			});
		});
	}, []);

	return { seen, bots: syncedBots, rooms: syncedRooms, markBotUnread, acknowledgeSeen };
}
