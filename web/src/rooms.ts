// Group chats ("rooms", milestone G1; docs/group-chat-design.md §7, docs/design.md §3, §4, §6), pure: the wire types
// (mirroring src/web/dto.ts `RoomEntryDto` and src/web/rooms-api.ts; the browser bundle must not import server code), the
// sidebar row's words, the header pill's status line, the unread key, the Members list, the New group chat rules and the
// room's transcript model. No React, no DOM. Everything in the DTOs is bot output: the UI renders it as text only.

import type { ApprovalInfo, BotInfo } from "./api.ts";
import { foldApprovals } from "./approvals.ts";
import { firstSentence } from "./format.ts";
import { dateLocale, tr } from "./i18n.ts";
import { statusWords } from "./rail.ts";
import { MONTHS, type Seen } from "./sidebar.ts";

/** A bot in a room: its address and the name the UI shows (the server resolves the name; a removed bot is not listed). */
export type RoomMember = { slug: string; name: string };

/** One room of `GET /api/rooms`. */
export type RoomInfo = {
	/** `r<n>`. */
	id: string;
	/** The name the user gave it, else the member names joined with commas (the server decides). */
	title: string;
	members: RoomMember[];
	/** Every member bot was deleted: the room keeps its history but takes no new message. */
	readOnly: boolean;
	/** A bot is answering, or answers wait for their turn. */
	busy: boolean;
	/** The newest answer ended without a reply. The server does not send it yet; absent = not known. */
	failed?: boolean;
	/** Epoch ms of the newest message or note (the creation time when empty). */
	lastActivityAt: number;
	/** Entry id corresponding to `lastActivityAt` (`0` when none). */
	lastActivityEntryId?: number;
	/** Server-persisted seen marker (`null` when never opened on any device yet). */
	seenEntryId?: number | null;
	/** True when explicitly marked unread across devices. */
	markedUnread?: boolean;
	/** Plain-text start of the newest message ("Scout: …" for a bot's); "" when none. Bot output: text only. */
	preview: string;
	createdAt: number;
};

/** One entry of a room's log. A bot's `from.name` is its current name, else the name it had, with `removed`. */
export type RoomEntryDto =
	| { id: number; kind: "user"; text: string; to: string[]; at?: number }
	| {
			id: number;
			kind: "bot";
			from: { slug: string; name: string; removed?: true };
			text: string;
			to: string[];
			at?: number;
	  }
	| { id: number; kind: "note"; text: string; slug?: string; at?: number }
	// G4 S2: a card raised in a member's room conversation, at its place in the log; an update is a later decision on it.
	| { id: number; kind: "approval"; approval: ApprovalInfo; at?: number }
	| { id: number; kind: "approval-update"; approval: ApprovalInfo; at?: number };

/** The room stream's frames: log entries; `live` is the (idle) log conversation's, so it carries nothing the UI uses. */
export type RoomSnapshotEvent = {
	entries: RoomEntryDto[];
	live: unknown;
	gap: boolean;
	nextBefore?: number;
};
export type RoomUpdateEvent = { entries: RoomEntryDto[]; live: unknown };
export type RoomMessagesPage = { entries: RoomEntryDto[]; busy: boolean; nextBefore?: number };

/** Most and fewest bots a room has when it is made (the server's limits: 400 outside them). */
export const ROOM_MEMBERS_MIN = 2;
export const ROOM_MEMBERS_MAX = 6;
/** Longest room name (the server's `ROOM_TITLE_MAX`). */
export const ROOM_NAME_MAX = 120;
/** How many avatars a stacked avatar shows before "+N". */
export const STACK_MAX = 3;

/** The unread key of a room: a colon cannot be in a bot's address, so it never meets a bot's key in the same record. */
export function roomKey(id: string): string {
	return `room:${id}`;
}

/** Names as one plain list: "Scout", "Scout and Kairos", "Scout, Kairos and Pi Bot". */
export function listNames(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return tr("{start} and {last}", {
		start: names.slice(0, -1).join(", "),
		last: names.at(-1) ?? "",
	});
}

/** The member names as the palette's sub-line shows them (Grok Bot S38): "Scout, Pi Bot". */
export function memberLine(room: Pick<RoomInfo, "members">): string {
	return room.members.map((member) => member.name).join(", ");
}

/** What the composer's field says in a group chat (Grok: "Message Buu, advisor, Grok Bot"): the members as the palette's sub-line, cut with an ellipsis when long. */
export function roomPlaceholder(room: Pick<RoomInfo, "members">, max = 64): string {
	const line = tr("Message {name}", { name: memberLine(room) });
	return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
}

/** Rooms newest first by their latest message (the sidebar's order, above the bots). Does not change `rooms`. */
export function sortRooms(rooms: readonly RoomInfo[]): RoomInfo[] {
	return [...rooms].sort(
		(a, b) =>
			b.lastActivityAt - a.lastActivityAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id),
	);
}

/** Which avatars a stack draws and how many members are left over for its "+N". */
export function stackOf<T>(members: readonly T[]): { shown: T[]; more: number } {
	return { shown: members.slice(0, STACK_MAX), more: Math.max(0, members.length - STACK_MAX) };
}

/** Is member `slug` working now? Built from the bot list and the live flag of the open bot. */
export function memberBusy(
	bots: readonly BotInfo[] | undefined,
	busyOf: (bot: BotInfo) => boolean,
): (slug: string) => boolean {
	return (slug) => {
		const bot = bots?.find((candidate) => candidate.slug === slug);
		return bot !== undefined && busyOf(bot);
	};
}

/**
 * Whether a group chat may have raised an approval card since the last room-list read: a room that was working is now
 * quiet, or a room has a newer message. A card is stored during a bot's turn, before that turn ends.
 */
export function roomsMayHaveNewCards(
	previous: readonly RoomInfo[] | undefined,
	next: readonly RoomInfo[] | undefined,
): boolean {
	if (previous === undefined || next === undefined) return false;
	const now = new Map(next.map((room) => [room.id, room]));
	return previous.some((before) => {
		const after = now.get(before.id);
		return (
			after !== undefined &&
			((before.busy && !after.busy) || after.lastActivityAt > before.lastActivityAt)
		);
	});
}

/**
 * The members that work now, in the room's order — only while the room itself is busy (a member that is busy with its own
 * chat while the room is quiet is not the room's news). Empty while the room is busy but nobody shows busy yet (an answer
 * is queued, or between two bots).
 */
export function workingMembers(room: RoomInfo, busy: (slug: string) => boolean): string[] {
	return room.busy
		? room.members.filter((member) => busy(member.slug)).map((member) => member.name)
		: [];
}

/** "Scout is working", "Scout and Kairos are working", "3 bots are working"; "Working" when nobody is named. */
export function workingLine(names: readonly string[]): string {
	if (names.length === 0) return tr("Working");
	if (names.length === 1) return tr("{name} is working", { name: names[0] ?? "" });
	if (names.length <= STACK_MAX) return tr("{names} are working", { names: listNames(names) });
	return tr("{n} bots are working", { n: names.length });
}

/** The state of a room in one word, for a screen reader (the rail, the stack has no text of its own). */
export function roomStatusWords(room: RoomInfo, busy: boolean): string {
	if (busy) return tr("working");
	if (room.failed) return tr("didn't finish");
	if (room.readOnly) return tr("no bots left");
	return tr("ready");
}

/** The one plain sentence under a room's title: who works, else that it did not finish, else the newest message. */
export function roomSentence(room: RoomInfo, working: readonly string[]): string {
	if (room.busy) return working.length > 0 ? `${workingLine(working)}…` : tr("Working…");
	if (room.failed) return tr("Couldn't finish the last message");
	if (room.readOnly) return tr("No bots left in this chat");
	return room.preview.trim() || tr("Say hello");
}

/** What a rail avatar is announced with: the title, that it is a group chat, its state, and unread messages. */
export function roomRailLabel(room: RoomInfo, busy: boolean, unread: boolean): string {
	const parts = [room.title, tr("group chat"), roomStatusWords(room, busy)];
	if (unread) parts.push(tr("new messages"));
	return parts.join(", ");
}

// ───────────────────────────── unread ─────────────────────────────

/** `seen` after looking at `rooms`: the open room is seen up to its newest message; a room never seen starts as seen. */
export function markSeenRooms(
	seen: Seen,
	rooms: readonly RoomInfo[],
	selected: string | undefined,
): Seen {
	let next: Seen | undefined;
	for (const room of rooms) {
		const key = roomKey(room.id);
		if ((seen[key] === undefined || room.id === selected) && seen[key] !== room.lastActivityAt) {
			next ??= Object.assign(Object.create(null) as Seen, seen);
			next[key] = room.lastActivityAt;
		}
	}
	return next ?? seen;
}

/** Something newer than what was last seen, while the room is not open and not working (server-authoritative when seenEntryId exists). */
export function isRoomUnread(
	room: RoomInfo,
	seen: Seen,
	selected: string | undefined,
	busy: boolean,
): boolean {
	if (busy || room.id === selected) return false;
	if (room.markedUnread) return true;
	if (room.seenEntryId !== undefined && room.seenEntryId !== null) {
		return (room.lastActivityEntryId ?? 0) > room.seenEntryId;
	}
	const at = seen[roomKey(room.id)];
	return at !== undefined && room.lastActivityAt > at;
}

// ───────────────────────────── the header pill ─────────────────────────────

/** A failure note the server writes for a bot that gave no answer (src/core/rooms.ts: "X couldn't finish that: …"). */
const FAILURE_NOTE = /couldn't finish that|didn't answer in time/;

/**
 * Who did not finish: the failure notes at the very end of the log (a later message or a "Stopped." means the chat has
 * moved on), as member names. Only the open room has its log, so this is the pill's (`GET /api/rooms` sends no `failed`, so a list row never shows it).
 */
export function roomFailures(
	entries: readonly RoomEntryDto[],
	members: readonly RoomMember[],
): string[] {
	const names: string[] = [];
	for (let at = entries.length - 1; at >= 0; at--) {
		const entry = entries[at];
		// A card or its decision can land after the failure note (G4 S2); it does not end the failure.
		if (entry?.kind === "approval" || entry?.kind === "approval-update") continue;
		if (entry?.kind !== "note" || !FAILURE_NOTE.test(entry.text)) break;
		const name = members.find((member) => member.slug === entry.slug)?.name ?? entry.slug;
		if (name !== undefined && !names.includes(name)) names.unshift(name);
	}
	return names;
}

/** The pill's second line, without the seconds: "Scout is working" / "Ready" / "Scout didn't finish" / "Reconnecting…". */
export function pillStatus(state: {
	connection: "live" | "connecting" | "reconnecting";
	busy: boolean;
	working: readonly string[];
	failed: readonly string[];
	readOnly: boolean;
}): string {
	if (state.connection === "reconnecting") return tr("Reconnecting…");
	if (state.busy) return workingLine(state.working);
	if (state.failed.length > 0)
		return tr("{names} didn't finish", { names: listNames(state.failed) });
	if (state.readOnly) return tr("No bots left");
	return tr("Ready");
}

/** When the running answer was asked for: the newest entry's time (a hand-off restarts the count), else undefined. */
export function workingSince(entries: readonly RoomEntryDto[]): number | undefined {
	return entries.findLast((entry) => entry.at !== undefined)?.at;
}

// ───────────────────────────── Members (read-only in G1) ─────────────────────────────

/** Who answers a message with no `@`: the main bot (`primary`, its slug) when it is a member, else the first member (src/core/rooms.ts `defaultBot`). */
export function defaultReplier(
	members: readonly RoomMember[],
	primary: string | undefined,
): string | undefined {
	return members.some((member) => member.slug === primary) ? primary : members[0]?.slug;
}

export type MemberRow = {
	slug: string;
	name: string;
	/** The first sentence of the bot's role (a role is free text: only its start is shown). */
	about: string;
	/** "Working", "Didn't finish" or "Ready". */
	status: string;
	/** Marked "Replies by default". */
	replies: boolean;
	role: string;
};

/** The rows of the Members dialog, in the room's order. A member the bot list does not know shows its name only. */
export function memberRows(
	room: RoomInfo,
	bots: readonly BotInfo[],
	busyOf: (bot: BotInfo) => boolean,
): MemberRow[] {
	const replies = defaultReplier(room.members, bots.find((bot) => bot.primary)?.slug);
	return room.members.map((member) => {
		const bot = bots.find((candidate) => candidate.slug === member.slug);
		const state = bot ? statusWords(bot, busyOf(bot)) : "ready";
		return {
			slug: member.slug,
			name: member.name,
			about: bot ? firstSentence(bot.role) : "",
			status: state.charAt(0).toUpperCase() + state.slice(1),
			replies: member.slug === replies,
			role: bot?.role ?? "",
		};
	});
}

// ───────────────────────────── New group chat ─────────────────────────────

/** Create is possible with 2 to 6 bots ticked. */
export function canCreateRoom(selected: number): boolean {
	return selected >= ROOM_MEMBERS_MIN && selected <= ROOM_MEMBERS_MAX;
}

/** The plain hint under the checklist for `selected` ticked bots. */
export function pickHint(selected: number): string {
	if (selected < ROOM_MEMBERS_MIN)
		return tr("Pick at least {min} bots ({n} picked).", { min: ROOM_MEMBERS_MIN, n: selected });
	if (selected >= ROOM_MEMBERS_MAX)
		return tr("That is the most a group chat holds ({max}).", { max: ROOM_MEMBERS_MAX });
	return tr("{n} bots picked.", { n: selected });
}

// ───────────────────────────── Delete ─────────────────────────────

/** The sentence of the delete confirmation: the bots stay on the team and keep their own chats. */
export function deleteRoomText(names: readonly string[]): string {
	const stays =
		names.length === 0
			? tr("Nothing else is deleted.")
			: names.length === 1
				? tr("{name} stays on your team and keeps its own chat.", { name: names[0] ?? "" })
				: tr("{names} stay on your team and keep their own chats.", { names: listNames(names) });
	return tr("The group chat disappears from Pot. {stays}", { stays });
}

// ───────────────────────────── the transcript ─────────────────────────────

export type RoomItem =
	| { key: number; type: "user"; text: string; at?: number }
	| {
			key: number;
			type: "bot";
			slug: string;
			/** The name to show: the bot's own, with "(removed)" when it was deleted from the team. */
			name: string;
			removed: boolean;
			text: string;
			at?: number;
	  }
	| { key: number; type: "note"; text: string; at?: number }
	/** An approval card with its newest status (`foldApprovals`: keyed by conversation + id, as two bots in one room can both have `a1`). */
	| { key: number; type: "approval"; approval: ApprovalInfo; at: number };

/** Log entries → what the room shows. A bot message with no text shows nothing; a card shows once, with its newest status. */
export function roomTranscript(entries: readonly RoomEntryDto[]): RoomItem[] {
	const items: RoomItem[] = [];
	const cards = foldApprovals(entries);
	for (const entry of entries) {
		if (entry.kind === "approval-update") continue;
		if (entry.kind === "approval") {
			const approval =
				cards.get(`${entry.approval.conversation}:${entry.approval.id}`) ?? entry.approval;
			items.push({ key: entry.id, type: "approval", approval, at: approval.createdAt });
			continue;
		}
		const at = entry.at ? { at: entry.at } : {};
		if (entry.kind === "user") items.push({ key: entry.id, type: "user", text: entry.text, ...at });
		else if (entry.kind === "note")
			items.push({ key: entry.id, type: "note", text: entry.text, ...at });
		else if (entry.text.trim() !== "")
			items.push({
				key: entry.id,
				type: "bot",
				slug: entry.from.slug,
				name: entry.from.removed
					? tr("{name} (removed)", { name: entry.from.name })
					: entry.from.name,
				removed: entry.from.removed === true,
				text: entry.text,
				...at,
			});
	}
	return items;
}

// ───────────────────────────── the day separators ─────────────────────────────

/** The calendar day of `at` in the reader's own clock ("2026-11-18"), the same clock `time()` shows. */
export function dayKey(at: number): string {
	const date = new Date(at);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The separator's words (Grok: "Today 9:33 AM"): "Today", "Yesterday" or "Nov 3" ("Nov 3, 2025" in another year), then the time. */
export function dayLabel(at: number, now: number): string {
	const date = new Date(at);
	const today = new Date(now);
	const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
	const key = dayKey(at);
	const day =
		key === dayKey(now)
			? tr("Today")
			: key === dayKey(yesterday.getTime())
				? tr("Yesterday")
				: `${tr(MONTHS[date.getMonth()] ?? "")} ${date.getDate()}${
						date.getFullYear() === today.getFullYear() ? "" : `, ${date.getFullYear()}`
					}`;
	const clock = date.toLocaleTimeString(dateLocale(), { hour: "numeric", minute: "2-digit" });
	return `${day} ${clock}`;
}

/** A row of the log: a message, or the quiet separator before the first message of a day. */
export type RoomRow = { type: "day"; key: string; at: number } | { type: "item"; item: RoomItem };

/** The items with a day separator in front of the first one of each calendar day (items without a time stay with their day). */
export function roomRows(items: readonly RoomItem[]): RoomRow[] {
	const rows: RoomRow[] = [];
	let day = "";
	for (const item of items) {
		if (item.at !== undefined) {
			const key = dayKey(item.at);
			if (key !== day) {
				day = key;
				rows.push({ type: "day", key: `day-${key}`, at: item.at });
			}
		}
		rows.push({ type: "item", item });
	}
	return rows;
}

/** A member's display name for the avatar and label of a bot message when the bot list has it (else the stored name). */
export function roleOf(bots: readonly BotInfo[] | undefined, slug: string): string {
	return bots?.find((bot) => bot.slug === slug)?.role ?? "";
}
