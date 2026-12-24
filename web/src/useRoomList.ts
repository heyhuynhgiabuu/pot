// Polled group chats list, active room selection, and optimistic creation cache.
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { api, UnauthorizedError } from "./api.ts";
import type { RoomInfo } from "./rooms.ts";
import type { SyncBus } from "./useSyncStream.ts";

export interface RoomListState {
	rooms: RoomInfo[] | undefined;
	roomsPollId: number;
	latestRoomsPollId: () => number;
	setRooms: Dispatch<SetStateAction<RoomInfo[] | undefined>>;
	openRoom: string | undefined;
	setOpenRoom: Dispatch<SetStateAction<string | undefined>>;
	newRoom: boolean;
	setNewRoom: Dispatch<SetStateAction<boolean>>;
	freshRooms: RefObject<Map<string, { room: RoomInfo; at: number }>>;
	refreshRooms: RefObject<() => void>;
	afterRoomUpdated: (room: RoomInfo) => void;
	afterRoomDeleted: (id: string) => void;
}

/** Sync group chats via `/api/sync/stream` (with 4s polling fallback when offline), preserving fresh local edits. */
export function useRoomList(
	signedOut: "expired" | "logout" | undefined,
	expired: () => void,
	sync?: SyncBus,
): RoomListState {
	/** G1: the group chats (polled with the bots), the open one (instead of a bot's chat) and the dialogs about them. */
	const [rooms, setRooms] = useState<RoomInfo[] | undefined>();
	const [roomsPollId, setRoomsPollId] = useState(0);
	const pollSeq = useRef(0);
	const appliedPoll = useRef(0);
	const latestRoomsPollId = useCallback(() => pollSeq.current, []);
	const [openRoom, setOpenRoom] = useState<string | undefined>();
	const [newRoom, setNewRoom] = useState(false);
	const freshRooms = useRef(new Map<string, { room: RoomInfo; at: number }>());
	const refreshRooms = useRef<() => void>(() => {});

	const syncLive = sync?.live === true;
	const syncSubscribe = sync?.subscribe;

	// The group chats refresh on `/api/sync/stream` invalidations (or every 4s while offline). A group chat just made
	// or updated here may be missing or stale in a fetch that started before it: keep the newer local snapshot for a moment.
	useEffect(() => {
		if (signedOut) return;
		let live = true;
		let inFlight = false;
		let rerun = false;
		const refresh = async (): Promise<void> => {
			if (document.hidden) return;
			if (inFlight) {
				rerun = true;
				return;
			}
			inFlight = true;
			const pollId = ++pollSeq.current;
			const started = Date.now();
			try {
				const list = await api.rooms();
				if (!live || pollId < appliedPoll.current) return;
				appliedPoll.current = pollId;
				const known = new Set(list.map((room) => room.id));
				const merged = list.map((room) => {
					const fresh = freshRooms.current.get(room.id);
					return fresh && fresh.at > started ? fresh.room : room;
				});
				const kept = [...freshRooms.current.values()]
					.filter((fresh) => fresh.at > started && !known.has(fresh.room.id))
					.map((fresh) => fresh.room);
				for (const [id, fresh] of freshRooms.current) {
					if (fresh.at <= started) freshRooms.current.delete(id);
				}
				setRooms([...merged, ...kept]);
				setRoomsPollId(pollId);
				setOpenRoom((current) => {
					if (current === undefined || known.has(current)) return current;
					const fresh = freshRooms.current.get(current);
					return fresh !== undefined && fresh.at > started ? current : undefined;
				});
			} catch (cause) {
				if (!live) return;
				if (cause instanceof UnauthorizedError) expired();
			} finally {
				inFlight = false;
				if (live && rerun) {
					rerun = false;
					void refresh();
				}
			}
		};
		refreshRooms.current = () => void refresh();
		void refresh();
		return () => {
			live = false;
		};
	}, [signedOut, expired]);

	useEffect(() => {
		if (signedOut || !syncSubscribe) return;
		return syncSubscribe("rooms", () => refreshRooms.current());
	}, [signedOut, syncSubscribe]);

	useEffect(() => {
		if (signedOut || syncLive) return;
		const refresh = () => refreshRooms.current();
		const onVisible = (): void => {
			if (!document.hidden) void refresh();
		};
		const timer = setInterval(() => void refresh(), 4000);
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [signedOut, syncLive]);

	const afterRoomUpdated = useCallback((updated: RoomInfo): void => {
		freshRooms.current.set(updated.id, { room: updated, at: Date.now() });
		setRooms((previous) => {
			if (!previous) return [updated];
			return previous.some((room) => room.id === updated.id)
				? previous.map((room) => (room.id === updated.id ? updated : room))
				: [...previous, updated];
		});
	}, []);

	const afterRoomDeleted = useCallback(
		(id: string): void => {
			freshRooms.current.delete(id);
			setRooms((previous) => previous?.filter((room) => room.id !== id));
			// The open group chat is gone: back to a bot's chat (the one that was open before, else the main bot).
			if (id === openRoom) {
				setOpenRoom(undefined);
			}
		},
		[openRoom],
	);

	return {
		rooms,
		roomsPollId,
		latestRoomsPollId,
		setRooms,
		openRoom,
		setOpenRoom,
		newRoom,
		setNewRoom,
		freshRooms,
		refreshRooms,
		afterRoomUpdated,
		afterRoomDeleted,
	};
}
