// A room's log in the browser (pure, no React): applies the room stream's `snapshot` / `update` frames and merged `/messages`
// pages, as state.ts does for one bot. Entries are deduped by id and kept ascending. The room stream carries log entries only
// (no live tool map: `busy` comes from `GET /api/rooms` and `GET /api/rooms/:id/messages`), so there is no `live` here.
import type {
	RoomEntryDto,
	RoomMessagesPage,
	RoomSnapshotEvent,
	RoomUpdateEvent,
} from "./rooms.ts";

export type RoomLogState = {
	/** Unique ids, ascending. */
	entries: RoomEntryDto[];
	/** Older entries exist: pass this as `before`. Undefined = the start of the history is loaded. */
	nextBefore: number | undefined;
	/** Highest entry id seen (or sent as the event id): the `lastEventId` for a reconnect. */
	cursor: number;
	/** A gap snapshot arrived: fetch the newest page and call `applyRoomNewestPage`. */
	needsRefetch: boolean;
	/** A snapshot has been applied (false: still connecting). */
	loaded: boolean;
};

export function emptyRoom(): RoomLogState {
	return { entries: [], nextBefore: undefined, cursor: 0, needsRefetch: false, loaded: false };
}

/** Union by entry id (an incoming entry replaces one with the same id), sorted ascending. */
export function mergeRoomEntries(
	existing: readonly RoomEntryDto[],
	incoming: readonly RoomEntryDto[],
): RoomEntryDto[] {
	if (incoming.length === 0) return existing.slice();
	const byId = new Map<number, RoomEntryDto>();
	for (const entry of existing) byId.set(entry.id, entry);
	for (const entry of incoming) byId.set(entry.id, entry);
	return [...byId.values()].sort((a, b) => a.id - b.id);
}

function cursorOf(state: RoomLogState, entries: readonly RoomEntryDto[], eventId?: string): number {
	let cursor = Math.max(state.cursor, entries.at(-1)?.id ?? 0);
	if (eventId && /^\d{1,15}$/.test(eventId)) cursor = Math.max(cursor, Number(eventId));
	return cursor;
}

/** The first frame of a connection; after a gap the old entries are dropped (a hole would sit between them and it). */
export function applyRoomSnapshot(
	state: RoomLogState,
	event: RoomSnapshotEvent,
	eventId?: string,
): RoomLogState {
	const entries = event.gap
		? mergeRoomEntries([], event.entries)
		: mergeRoomEntries(state.entries, event.entries);
	const keepBefore = state.entries.length > 0 && !event.gap;
	return {
		entries,
		nextBefore: event.gap ? undefined : keepBefore ? state.nextBefore : event.nextBefore,
		cursor: cursorOf(event.gap ? { ...state, cursor: 0 } : state, entries, eventId),
		needsRefetch: event.gap,
		loaded: true,
	};
}

export function applyRoomUpdate(
	state: RoomLogState,
	event: RoomUpdateEvent,
	eventId?: string,
): RoomLogState {
	const entries = mergeRoomEntries(state.entries, event.entries);
	return { ...state, entries, cursor: cursorOf(state, entries, eventId) };
}

/** The newest page, fetched after a gap: merged in, and it defines where older history starts. */
export function applyRoomNewestPage(state: RoomLogState, page: RoomMessagesPage): RoomLogState {
	const entries = mergeRoomEntries(state.entries, page.entries);
	return {
		...state,
		entries,
		nextBefore: page.nextBefore,
		cursor: cursorOf(state, entries),
		needsRefetch: false,
	};
}

/** A page of older entries requested with `before`; a stale answer (the boundary moved meanwhile) is ignored. */
export function applyRoomOlderPage(
	state: RoomLogState,
	before: number,
	page: RoomMessagesPage,
): RoomLogState {
	if (state.nextBefore !== before) return state;
	return {
		...state,
		entries: mergeRoomEntries(state.entries, page.entries),
		nextBefore: page.nextBefore,
	};
}

/**
 * The newest page read again (a card's `expiresAt` passed: the server expires on read): entries merged in, a card's new
 * status replacing the old, while the paging boundary and the cursor stay where they are.
 */
export function applyRoomRefresh(state: RoomLogState, page: RoomMessagesPage): RoomLogState {
	return { ...state, entries: mergeRoomEntries(state.entries, page.entries) };
}
