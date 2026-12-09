// Room storage (milestone G, slice G1): what a group chat looks like on disk, plus the helper bots.ts needs when a bot
// is deleted (it must not import rooms.ts, which imports bots.ts; same split as routine-store.ts).
//
//   - `pibot.room`        session doc family keyed by room id (`r1`, `r2`…): { id, title, members, createdAt,
//                         logConversation, requests, seen, convs } (`convs` is optional, added without a version bump:
//                         member slug → the conversation that bot runs this room's turns in; absent = none yet)
//   - `pibot.rooms`       session doc { ids, next }: the family's index (a family cannot be listed); ids are never reused
//   - `pibot.room-run`    conversation doc on a MEMBER bot's ROOM conversation { submissions, restricted }: the room turns
//                         delivered lately, and those among them NOT started by the user's own request to this bot (a
//                         teammate's hand-off, an open-floor turn); the floor hook (rooms.ts) compares both with the live
//                         run's inputs, like `pibot.routine-run`
//   - the room's LOG conversation (ownerless, never runs a model) holds `pibot.room-msg` and `pibot.room-note` entries
//
// Design: docs/group-chat-design.md §2. Deviations: ids are `r<n>` (the G1 task's choice), `title` is the design's
// `name`, and `defaultBot`/`active`/`chain` are not stored (the default bot is derived from the members, chains are
// tasks of the log conversation).

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, Tx } from "@earendil-works/pi-durable";
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

const ctx = BACKGROUND_CONTEXT;

/** Entry kind of a message in a room's log. `data: { from: "user" | <bot slug>, name?, text, to?, at, trigger? }`. */
export const ROOM_MSG_KIND = "pibot.room-msg";
/** Entry kind of a display-only line in a room's log (stopped, timed out, a bot left). `data: { text, at, slug? }`. */
export const ROOM_NOTE_KIND = "pibot.room-note";
/** Entry kind of a room turn placed in a MEMBER's room conversation. `data: { room, roomName, from, trigger, at }`. */
export const ROOM_ENTRY_KIND = "pibot.room";
/** Task kind of one chain: the bots' answers to one user message. */
export const ROOM_TASK_KIND = "pibot.room-chain";

export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 6;
export const MAX_ROOMS = 20;
/** Longest room title (characters): the same number as a bot's name. */
export const ROOM_TITLE_MAX = 120;
/** Idempotency keys of user messages kept per room (a retry of an older one is not recognised). */
export const REQUESTS_KEPT = 100;
/** How many delivered room inputs the floor remembers per member. */
export const ROOM_RUN_KEPT = 50;

export type Room = {
	id: string;
	/** What the user called it; "" = show the member names joined (`roomTitle`). */
	title: string;
	/** Bot slugs in join order. */
	members: string[];
	/** Epoch ms; 0 = the member was never written (it does not exist). */
	createdAt: number;
	/** The log conversation's id (a number in storage, as in routines.ts). */
	logConversation: number;
	/** Idempotency of user messages: `request` (client id) → the log entry it created. Newest last. */
	requests: { request: string; entry: number }[];
	/** Per member slug: the newest log entry id already delivered to that bot (the delta of its next turn starts after). */
	seen: Record<string, number>;
	/**
	 * Per member slug: the conversation the bot runs this room's turns in (bots.ts `ensureRoomConversation`; docs/
	 * room-conversations-plan.md). Created at the bot's first turn here, kept when it leaves. Absent in old rooms.
	 */
	convs?: Record<string, number>;
};

type IndexValue = { ids: string[]; next: number };
type RunValue = { submissions: number[]; restricted?: number[] };

const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

export const RoomDoc = defineDocFamily<Room, string>({
	kind: "pibot.room",
	version: 1,
	scope: "session",
	family: true,
	initial: (id) => ({
		id,
		title: "",
		members: [],
		createdAt: 0,
		logConversation: 0,
		requests: [],
		seen: {},
	}),
	checkpointWhen,
});

export const RoomIndexDoc = defineDoc<IndexValue>({
	kind: "pibot.rooms",
	version: 1,
	scope: "session",
	initial: () => ({ ids: [], next: 1 }),
	checkpointWhen,
});

export const RoomRunDoc = defineDoc<RunValue>({
	kind: "pibot.room-run",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ submissions: [] }),
	checkpointWhen,
});

/** A room that exists (a family member that was written has a creation time). */
export function exists(room: Readonly<Room> | undefined): room is Readonly<Room> {
	return room !== undefined && room.createdAt > 0;
}

/** One room, or undefined. */
export async function readRoom(
	read: DocumentReader,
	id: string,
): Promise<Readonly<Room> | undefined> {
	const room = await read.snapshot(RoomDoc, id, ctx);
	return exists(room) ? room : undefined;
}

/** Every room, oldest first. */
export async function listRooms(read: DocumentReader): Promise<Readonly<Room>[]> {
	const index = await read.snapshot(RoomIndexDoc, ctx);
	const rooms: Readonly<Room>[] = [];
	for (const id of index?.ids ?? []) {
		const room = await readRoom(read, id);
		if (room) rooms.push(room);
	}
	return rooms;
}

/** The text a room is shown under: its title, else the member names joined with commas. */
export function roomTitle(room: Pick<Room, "title">, memberNames: readonly string[]): string {
	return room.title || memberNames.join(", ");
}

/** A room with no member left cannot take messages ("No bots left in this chat"). */
export const isReadOnly = (room: Pick<Room, "members">): boolean => room.members.length === 0;

/**
 * Inside the commit that deletes bot `slug` (bots.ts): take it out of every room's member list and `convs`, forget what it had
 * seen, and write a note ("<name> was removed from this chat") into each such room's log. A room left with no member
 * is read-only. The bot's earlier messages stay in the log. Chains still waiting for it skip it at their next gate.
 */
export async function removeFromRooms(
	tx: Tx,
	slug: string,
	name: string,
	at: number,
): Promise<void> {
	const index = await tx.doc(RoomIndexDoc);
	for (const id of index.ids) {
		const room = await tx.doc(RoomDoc, id, id);
		// A bot that left earlier kept its conversation here; a deleted bot never comes back, so forget it in every room.
		if (room.convs?.[slug] !== undefined) delete room.convs[slug];
		const position = room.members.indexOf(slug);
		if (position < 0) continue;
		room.members.splice(position, 1);
		delete room.seen[slug];
		await tx.appendEntry(room.logConversation as unknown as ConversationId, {
			kind: ROOM_NOTE_KIND,
			data: { text: `${name} was removed from this chat`, at, slug },
		});
	}
}
