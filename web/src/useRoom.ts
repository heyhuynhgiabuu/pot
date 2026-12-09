// One room's log in React (G1): the room's SSE stream feeds the pure reducers of room-state.ts, older history is paged in.
// The same shape as useChat.ts, on the same stream/reconnect machinery (stream.ts). The room stream carries log entries only,
// so whether the bots are working comes from the room list the app polls; `onActivity` asks it to look again at once when
// something new reached the log (a message of the user's own or a bot's answer).
import { useCallback, useEffect, useRef, useState } from "react";
import { api, UnauthorizedError } from "./api.ts";
import {
	applyRoomNewestPage,
	applyRoomOlderPage,
	applyRoomRefresh,
	applyRoomSnapshot,
	applyRoomUpdate,
	emptyRoom,
	type RoomLogState,
} from "./room-state.ts";
import { openRoomStream, type StreamStatus } from "./stream.ts";

/** One "load older" click fetches pages until this many new entries arrived (or history ends / MAX_PAGES). */
const WANT_ENTRIES = 20;
const MAX_PAGES = 10;

export type RoomHandle = {
	log: RoomLogState;
	status: StreamStatus;
	error: string | undefined;
	loadingOlder: boolean;
	loadOlder(): Promise<void>;
	/** Read the newest page again and merge it in (a card's new status; the server expires cards on read). */
	refresh(): Promise<void>;
};

export function useRoom(
	id: string,
	onUnauthorized: () => void,
	onActivity: () => void,
): RoomHandle {
	const [log, setLog] = useState<RoomLogState>(emptyRoom);
	const [status, setStatus] = useState<StreamStatus>("connecting");
	const [error, setError] = useState<string | undefined>();
	const [loadingOlder, setLoadingOlder] = useState(false);
	const state = useRef<RoomLogState>(log);
	const epoch = useRef(0);
	const paging = useRef(false);
	const unauthorized = useRef(onUnauthorized);
	unauthorized.current = onUnauthorized;
	const activity = useRef(onActivity);
	activity.current = onActivity;

	const apply = useCallback((change: (previous: RoomLogState) => RoomLogState) => {
		state.current = change(state.current);
		setLog(state.current);
	}, []);

	const fail = useCallback((cause: unknown) => {
		if (cause instanceof UnauthorizedError) unauthorized.current();
		else setError(cause instanceof Error ? cause.message : String(cause));
	}, []);

	useEffect(() => {
		const mine = ++epoch.current;
		apply(() => emptyRoom());
		setError(undefined);
		setStatus("connecting");
		paging.current = false;
		setLoadingOlder(false);

		// A gap (more happened than the stream window holds): the newest page replaces the hole, retried with backoff.
		const refetch = async (): Promise<void> => {
			for (let attempt = 0; epoch.current === mine; attempt++) {
				try {
					const page = await api.roomMessages(id);
					if (epoch.current === mine) apply((previous) => applyRoomNewestPage(previous, page));
					return;
				} catch (cause) {
					if (epoch.current !== mine) return;
					if (cause instanceof UnauthorizedError || attempt >= 4) {
						fail(cause);
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
				}
			}
		};
		const close = openRoomStream(id, {
			cursor: () => state.current.cursor,
			onSnapshot(event, eventId) {
				if (epoch.current !== mine) return;
				apply((previous) => applyRoomSnapshot(previous, event, eventId));
				if (state.current.needsRefetch) void refetch();
			},
			onUpdate(event, eventId) {
				if (epoch.current !== mine) return;
				apply((previous) => applyRoomUpdate(previous, event, eventId));
				if (event.entries.length > 0) activity.current();
			},
			onStatus(next) {
				if (epoch.current === mine) setStatus(next);
			},
			onUnauthorized() {
				if (epoch.current === mine) unauthorized.current();
			},
		});
		return () => {
			epoch.current++;
			close();
		};
	}, [id, apply, fail]);

	const loadOlder = useCallback(async (): Promise<void> => {
		if (paging.current) return;
		const mine = epoch.current;
		paging.current = true;
		setLoadingOlder(true);
		setError(undefined);
		try {
			let added = 0;
			for (let pages = 0; pages < MAX_PAGES; pages++) {
				const before = state.current.nextBefore;
				if (before === undefined) break;
				const page = await api.roomMessages(id, before);
				if (epoch.current !== mine) return;
				const size = state.current.entries.length;
				apply((previous) => applyRoomOlderPage(previous, before, page));
				added += state.current.entries.length - size;
				// A short or empty page with `nextBefore` still set is not the end: keep paging.
				if (added >= WANT_ENTRIES || state.current.nextBefore === before) break;
			}
		} catch (cause) {
			if (epoch.current === mine) fail(cause);
		} finally {
			if (epoch.current === mine) {
				paging.current = false;
				setLoadingOlder(false);
			}
		}
	}, [id, apply, fail]);

	const refresh = useCallback(async (): Promise<void> => {
		const mine = epoch.current;
		try {
			const page = await api.roomMessages(id);
			if (epoch.current === mine) apply((previous) => applyRoomRefresh(previous, page));
		} catch (cause) {
			if (epoch.current === mine && cause instanceof UnauthorizedError) unauthorized.current();
			// Any other failure: the next read, or the stream, brings it.
		}
	}, [id, apply]);

	return { log, status, error, loadingOlder, loadOlder, refresh };
}
