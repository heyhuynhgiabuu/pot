// A group chat's approval cards in the browser (G4 S2): the room's reducer keeps the log entries, and the transcript
// shows one item per card keyed by conversation + id, with the newest status. Two bots in one room can both have `a1`.
import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalInfo } from "../../web/src/api.ts";
import { nextExpiry } from "../../web/src/approvals.ts";
import { announcedBase, expiryWait, pendingCards } from "../../web/src/room-cards.ts";
import {
	applyRoomOlderPage,
	applyRoomRefresh,
	applyRoomSnapshot,
	applyRoomUpdate,
	emptyRoom,
} from "../../web/src/room-state.ts";
import { type RoomEntryDto, roomFailures, roomTranscript } from "../../web/src/rooms.ts";

const card = (bot: string, conversation: number, status: ApprovalInfo["status"]): ApprovalInfo => ({
	id: "a1",
	bot,
	conversation,
	origin: "chat",
	kind: "egress",
	method: "POST",
	host: "site.test",
	pathPreview: "/x",
	status,
	decidedBy: "",
	decidedAt: null,
	createdAt: 1000,
	expiresAt: 5000,
	room: "r1",
});

const user: RoomEntryDto = { id: 1, kind: "user", text: "do it", to: [], at: 900 };
const placed = (id: number, bot: string, conversation: number): RoomEntryDto => ({
	id,
	kind: "approval",
	approval: card(bot, conversation, "pending"),
});
const update = (
	id: number,
	bot: string,
	conversation: number,
	status: ApprovalInfo["status"],
): RoomEntryDto => ({ id, kind: "approval-update", approval: card(bot, conversation, status) });

test("a decision on one bot's a1 does not touch the other bot's a1", () => {
	let state = applyRoomSnapshot(
		emptyRoom(),
		{ entries: [user, placed(2, "scout", 11), placed(3, "kairos", 12)], live: null, gap: false },
		"3",
	);
	state = applyRoomUpdate(state, { entries: [update(4, "kairos", 12, "denied")], live: null }, "4");
	const cards = roomTranscript(state.entries).flatMap((item) =>
		item.type === "approval" ? [[item.approval.bot, item.approval.status]] : [],
	);
	assert.deepEqual(cards, [
		["scout", "pending"],
		["kairos", "denied"],
	]);
	assert.equal(state.cursor, 4);
});

test("the card shows once at its place with the newest status; a replayed update changes nothing", () => {
	let state = applyRoomSnapshot(
		emptyRoom(),
		{ entries: [user, placed(2, "scout", 11)], live: null, gap: false },
		"2",
	);
	const decided = { entries: [update(3, "scout", 11, "allowed")], live: null };
	state = applyRoomUpdate(state, decided, "3");
	const again = applyRoomUpdate(state, decided, "3");
	assert.deepEqual(again.entries, state.entries);
	const items = roomTranscript(again.entries);
	assert.deepEqual(
		items.map((item) => item.type),
		["user", "approval"],
	);
	assert.equal(items[1]?.type === "approval" && items[1].approval.status, "allowed");
});

test("an update whose card is not loaded (an older page) shows nothing; a refresh brings the card's current status and keeps the paging boundary", () => {
	let state = applyRoomSnapshot(
		emptyRoom(),
		{ entries: [user], live: null, gap: false, nextBefore: 1 },
		"1",
	);
	state = applyRoomUpdate(state, { entries: [update(5, "scout", 11, "denied")], live: null }, "5");
	assert.deepEqual(
		roomTranscript(state.entries).map((item) => item.type),
		["user"],
	);
	const page = { entries: [placed(2, "scout", 11)], busy: false, nextBefore: 99 };
	const refreshed = applyRoomRefresh(state, page);
	assert.equal(refreshed.nextBefore, 1, "the boundary stays");
	const shown = roomTranscript(refreshed.entries).find((item) => item.type === "approval");
	assert.equal(shown?.type === "approval" && shown.approval.status, "denied");
});

test("a card or its decision after a failure note keeps the failure in the pill", () => {
	const members = [{ slug: "scout", name: "Scout" }];
	const failed: RoomEntryDto = {
		id: 2,
		kind: "note",
		text: "Scout couldn't finish that: the model stopped",
		slug: "scout",
		at: 2000,
	};
	assert.deepEqual(roomFailures([user, failed, placed(3, "scout", 7)], members), ["Scout"]);
	assert.deepEqual(roomFailures([user, failed, update(4, "scout", 7, "allowed")], members), [
		"Scout",
	]);
});

/** A card with its own id, deadline and conversation (two cards of one bot on different pages). */
const cardAt = (id: string, conversation: number, expiresAt: number, status = "pending") => ({
	...card("scout", conversation, status as ApprovalInfo["status"]),
	id,
	expiresAt,
});
const placedAt = (entry: number, approval: ApprovalInfo): RoomEntryDto => ({
	id: entry,
	kind: "approval",
	approval,
});
const updateOf = (entry: number, approval: ApprovalInfo): RoomEntryDto => ({
	id: entry,
	kind: "approval-update",
	approval,
});

test("an older loaded card that expires before a newer one: the server's updates settle both and the next deadline follows", () => {
	const older = cardAt("a1", 11, 5000);
	const newer = cardAt("a2", 11, 9000);
	// The newest page holds the newer card; the older one was loaded with "load older".
	let state = applyRoomSnapshot(
		emptyRoom(),
		{ entries: [placedAt(10, newer)], live: null, gap: false, nextBefore: 10 },
		"10",
	);
	state = applyRoomOlderPage(state, 10, { entries: [user, placedAt(2, older)], busy: false });
	const view = () => pendingCards(roomTranscript(state.entries));
	assert.equal(nextExpiry(view()), 5000, "the older card's deadline comes first");

	// At 5000 the client reads the room again; that read makes the server expire every due card of the room and append an
	// approval-update for each to the log, and the open stream carries them (the page itself never holds updates).
	state = applyRoomUpdate(
		state,
		{ entries: [updateOf(11, { ...older, status: "expired" })], live: null },
		"11",
	);
	const shown = roomTranscript(state.entries).flatMap((item) =>
		item.type === "approval" ? [[item.approval.id, item.approval.status]] : [],
	);
	assert.deepEqual(shown, [
		["a1", "expired"],
		["a2", "pending"],
	]);
	assert.equal(nextExpiry(view()), 9000, "the timer re-arms for the next deadline");

	state = applyRoomUpdate(
		state,
		{ entries: [updateOf(12, { ...newer, status: "expired" })], live: null },
		"12",
	);
	assert.equal(nextExpiry(view()), undefined);
});

test("a pending card that arrives by loading older history is not announced as live; one above the loaded history is", () => {
	const older = cardAt("a1", 11, 5000);
	const live = cardAt("a2", 12, 9000);
	let state = applyRoomSnapshot(
		emptyRoom(),
		{ entries: [{ ...user, id: 20 }], live: null, gap: false, nextBefore: 20 },
		"20",
	);
	const first = roomTranscript(state.entries);
	const known = new Set<string>();
	const oldest = first[0]?.key ?? 0;

	state = applyRoomOlderPage(state, 20, { entries: [user, placedAt(2, older)], busy: false });
	const afterOlder = roomTranscript(state.entries);
	const fresh = (base: Set<string> | undefined) =>
		pendingCards(afterOlder).filter(
			(c) => base !== undefined && !base.has(`${c.conversation}:${c.id}`),
		);
	assert.deepEqual(
		fresh(announcedBase(afterOlder, known, oldest)),
		[],
		"older history is not live",
	);

	state = applyRoomUpdate(state, { entries: [placedAt(21, live)], live: null }, "21");
	const afterLive = roomTranscript(state.entries);
	const base = announcedBase(afterLive, new Set(["11:a1"]), 2);
	assert.deepEqual(
		pendingCards(afterLive)
			.filter((c) => !(base ?? new Set()).has(`${c.conversation}:${c.id}`))
			.map((c) => c.id),
		["a2"],
	);
	assert.equal(
		announcedBase(afterLive, undefined, 0),
		undefined,
		"the first read announces nothing",
	);
});

test("the wait for a deadline: the deadline plus a second; a deadline the server has not applied is asked again, later each time", () => {
	assert.equal(expiryWait(10_000, 4_000, 0), 7_000);
	assert.equal(expiryWait(10_000, 10_500, 1), 10_000);
	assert.equal(expiryWait(10_000, 10_500, 2), 20_000);
	assert.equal(expiryWait(10_000, 10_500, 30), 300_000, "capped");
});
