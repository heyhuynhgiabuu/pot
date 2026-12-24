// Group chats in the browser (milestone G1, docs/group-chat-design.md §7 and §17; docs/design.md §3, §4, §6, §12): the
// sidebar row and its stacked avatar, the rail, the header pill, the labelled messages, the `@` chips (with the server's
// parser pinned against the browser copy), the palette, the New group chat and Members dialogs, the unread key, the plain
// words. Views are server-rendered through esbuild like test/web/design.test.ts; everything else is pure functions.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { parseMentions } from "../../src/core/mentions.ts";
import type { BotInfo } from "../../web/src/api.ts";
import {
	insertMention,
	mentionedSlugs,
	mentionMatches,
	mentionQuery,
	splitMentions,
} from "../../web/src/mentions.ts";
import { paletteActions, paletteGroups, pickMatches } from "../../web/src/palette.ts";
import { applyRoomSnapshot, emptyRoom } from "../../web/src/room-state.ts";
import {
	canCreateRoom,
	dayKey,
	dayLabel,
	defaultReplier,
	deleteRoomText,
	isRoomUnread,
	markSeenRooms,
	memberLine,
	memberRows,
	pickHint,
	pillStatus,
	type RoomEntryDto,
	type RoomInfo,
	roomFailures,
	roomKey,
	roomPlaceholder,
	roomRailLabel,
	roomRows,
	roomSentence,
	roomStatusWords,
	roomsMayHaveNewCards,
	roomTranscript,
	sortRooms,
	stackOf,
	workingLine,
	workingMembers,
	workingSince,
} from "../../web/src/rooms.ts";
import { roomMenuItems } from "../../web/src/sidebar.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");

// ───────────────────────────── fixtures ─────────────────────────────

const bot = (extra: Partial<BotInfo>): BotInfo => ({
	slug: "pi",
	name: "Pi Bot",
	role: "You are Pi, the primary teammate. It helps with anything.",
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "",
	hosts: [],
	hostsSource: "bot",
	sandboxed: true,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	primary: (extra.slug ?? "pi") === "pi",
	...extra,
});
const BOTS: BotInfo[] = [
	bot({}),
	bot({
		slug: "scout",
		name: "Scout",
		role: "Finds things on the web. Reads them too.",
		busy: true,
	}),
	bot({ slug: "kairos", name: "Kairos", role: "Keeps the calendar." }),
	bot({ slug: "ada", name: "Ada", role: "Keeps the books tidy." }),
	bot({ slug: "rex", name: "Rex", role: "Watches the home page." }),
];
const member = (slug: string) => {
	const found = BOTS.find((candidate) => candidate.slug === slug);
	return { slug, name: found?.name ?? slug };
};
const room = (extra: Partial<RoomInfo> = {}): RoomInfo => ({
	id: "r1",
	title: "Trip planning",
	members: [member("scout"), member("kairos")],
	readOnly: false,
	busy: false,
	lastActivityAt: 5000,
	preview: "Scout: found three flights",
	createdAt: 100,
	...extra,
});
const FOUR = room({
	id: "r4",
	title: "Everyone",
	members: [member("pi"), member("scout"), member("kairos"), member("ada")],
	lastActivityAt: 9000,
});

// ───────────────────────────── the browser's view of the server's mention rule ─────────────────────────────

const MEMBERS = [
	{ slug: "pi", name: "Pi Bot" },
	{ slug: "scout", name: "Scout" },
	{ slug: "khoi", name: "Khôi" },
	{ slug: "kairos", name: "Kairos Two" },
];

/** One table for both parsers: what the server reads for `to` is what the browser draws as chips. */
const MENTION_FIXTURES: [text: string, slugs: string[]][] = [
	["@scout hi", ["scout"]],
	["hey @SCOUT, and @Pi Bot please", ["scout", "pi"]],
	["@khoi look", ["khoi"]],
	["@Khôi và @khoi", ["khoi"]],
	["@pi bot hello", ["pi"]],
	["@pi hello", ["pi"]],
	["@kairos two now", ["kairos"]],
	["@scout hi @pi and @scout again", ["scout", "pi"]],
	["(@scout) done", ["scout"]],
	["ok,@scout", ["scout"]],
	["@nobody hi", []],
	["mail me at a@scout.com", []],
	["@scouts are here", []],
	["@scout_x and @scout-2", []],
	["use `@scout` literally", []],
	["```\n@scout\n```\nthanks", []],
	["```\n@scout never closed", []],
	["`code` then @scout", ["scout"]],
	["@scout.", ["scout"]],
	["@", []],
	["@@scout", []],
	["@Đ", []],
	["😀 @scout ok", ["scout"]],
	["@scout\n@khoi", ["scout", "khoi"]],
];

test("mentions: the browser rule and the server's parser agree on every fixture", () => {
	for (const [text, slugs] of MENTION_FIXTURES) {
		assert.deepEqual(parseMentions(text, MEMBERS), slugs, `server: ${JSON.stringify(text)}`);
		assert.deepEqual(mentionedSlugs(text, MEMBERS), slugs, `browser: ${JSON.stringify(text)}`);
	}
	assert.deepEqual(mentionedSlugs("@scout", []), []);
});

test("mentions: chips are cut from the text and put back together unchanged", () => {
	const text = "Thanks @Scout, and @Pi Bot — @nobody stays plain.";
	const parts = splitMentions(text, MEMBERS);
	assert.equal(parts.map((part) => part.text).join(""), text);
	assert.deepEqual(
		parts.filter((part) => part.slug !== undefined),
		[
			{ text: "@Scout", slug: "scout" },
			{ text: "@Pi Bot", slug: "pi" },
		],
	);
	assert.deepEqual(splitMentions("no mention here", MEMBERS), [{ text: "no mention here" }]);
	for (const [fixture] of MENTION_FIXTURES) {
		assert.equal(
			splitMentions(fixture, MEMBERS)
				.map((part) => part.text)
				.join(""),
			fixture,
		);
	}
});

/** What a room message draws as chips: every place a member is named, `@` or not, never inside code. */
const CHIP_FIXTURES: [text: string, chips: string[]][] = [
	["Scout said so", ["Scout"]],
	["ask Pi Bot or scout.", ["Pi Bot", "scout"]],
	["Scout's flight, (Scout) and Scout,", ["Scout", "Scout", "Scout"]],
	["@Khôi và Khoi", ["@Khôi", "Khoi"]],
	["@pi bot and @pi", ["@pi bot", "@pi"]],
	["Kairos Two now", ["Kairos Two"]],
	["😀 Scout ok", ["Scout"]],
	// a chip is a whole name: not a longer word, an address, or an address-like @name that is not a member
	["scouts and Scout-2 and Scout_x", []],
	["mail a@scout.com", []],
	["pi is not a name, Pi Bot is", ["Pi Bot"]],
	["@nobody Kairos", []],
	// code is plain text, like the server's rule for @name
	["use `Scout` literally", []],
	["```\nScout\n```\nthen Pi Bot", ["Pi Bot"]],
	["```\nScout never closed", []],
];

test("mentions: a chip for every member named in a message — bare names too — and none inside code", () => {
	for (const [text, chips] of CHIP_FIXTURES) {
		const parts = splitMentions(text, MEMBERS);
		assert.deepEqual(
			parts.filter((part) => part.slug !== undefined).map((part) => part.text),
			chips,
			JSON.stringify(text),
		);
		assert.equal(parts.map((part) => part.text).join(""), text, "put back together");
	}
	// Whoever the server answers with is also drawn as a chip: the display never hides an addressee.
	for (const [text, slugs] of MENTION_FIXTURES) {
		const drawn = splitMentions(text, MEMBERS).flatMap((part) => (part.slug ? [part.slug] : []));
		for (const slug of slugs) assert.ok(drawn.includes(slug), `${slug} in ${JSON.stringify(text)}`);
	}
	assert.deepEqual(splitMentions("Scout", []), [{ text: "Scout" }]);
	assert.deepEqual(splitMentions("Scout said", MEMBERS)[0], { text: "Scout", slug: "scout" });
});

test("mentions: the composer's @ picker finds the half-typed name, lists matches, inserts the full name", () => {
	assert.deepEqual(mentionQuery("hello @sc", 9), { start: 6, query: "sc" });
	assert.deepEqual(mentionQuery("@", 1), { start: 0, query: "" });
	assert.equal(mentionQuery("mail a@sc", 9), undefined, "an address is not a mention");
	assert.equal(mentionQuery("@sc\nmore", 8), undefined, "a line break ends it");
	assert.equal(mentionQuery("no at", 5), undefined);
	assert.deepEqual(
		mentionMatches(MEMBERS, "k").map((m) => m.slug),
		["khoi", "kairos"],
	);
	assert.deepEqual(
		mentionMatches(MEMBERS, "kh").map((m) => m.slug),
		["khoi"],
		"accent- and case-insensitive",
	);
	assert.deepEqual(mentionMatches(MEMBERS, "").length, 4);
	const inserted = insertMention("hello @sc", 6, 9, "Scout");
	assert.deepEqual(inserted, { text: "hello @Scout ", caret: 13 });
	assert.deepEqual(mentionedSlugs(inserted.text, MEMBERS), ["scout"]);
});

// ───────────────────────────── pure room logic ─────────────────────────────

test("rooms: the unread key is room:<id>, marked seen up to the newest message, dot only when not open and not busy", () => {
	assert.equal(roomKey("r1"), "room:r1");
	const rooms = [room(), FOUR];
	const first = markSeenRooms(Object.create(null), rooms, undefined);
	assert.deepEqual({ ...first }, { "room:r1": 5000, "room:r4": 9000 }, "never seen starts as seen");
	assert.equal(isRoomUnread(rooms[0] as RoomInfo, first, undefined, false), false);
	const later = room({ lastActivityAt: 6000 });
	assert.equal(isRoomUnread(later, first, undefined, false), true);
	assert.equal(isRoomUnread(later, first, "r1", false), false, "the open room is read");
	assert.equal(
		isRoomUnread(later, first, undefined, true),
		false,
		"a working room shows its state instead",
	);
	assert.deepEqual({ ...markSeenRooms(first, [later], "r1") }["room:r1"], 6000);
	assert.equal(markSeenRooms(first, rooms, undefined), first, "nothing changed: the same record");
	const withBot = Object.assign(Object.create(null), { pi: 7 });
	assert.equal({ ...markSeenRooms(withBot, [later], undefined) }.pi, 7, "bot keys are left alone");

	// Server-authoritative rules (Approach Y) for rooms.
	assert.equal(
		isRoomUnread(
			room({ lastActivityAt: 9999, lastActivityEntryId: 8, seenEntryId: 8 }),
			{ "room:r1": 1 },
			undefined,
			false,
		),
		false,
	);
	assert.equal(
		isRoomUnread(
			room({ lastActivityAt: 100, lastActivityEntryId: 9, seenEntryId: 8 }),
			{ "room:r1": 9999 },
			undefined,
			false,
		),
		true,
	);
	assert.equal(
		isRoomUnread(
			room({ lastActivityAt: 100, lastActivityEntryId: 8, seenEntryId: 8, markedUnread: true }),
			{ "room:r1": 9999 },
			undefined,
			false,
		),
		true,
	);
	assert.equal(
		isRoomUnread(
			room({ lastActivityAt: 100, lastActivityEntryId: 8, seenEntryId: 8, markedUnread: true }),
			{ "room:r1": 9999 },
			"r1",
			false,
		),
		false,
	);
});

test("rooms: the pending list is read again when any group chat stops working or gets a message, open or not", () => {
	const busy = room({ busy: true });
	assert.equal(
		roomsMayHaveNewCards(undefined, [busy]),
		false,
		"the first read has nothing to compare",
	);
	assert.equal(roomsMayHaveNewCards([busy], [room()]), true, "a turn ended, even a silent pass");
	assert.equal(roomsMayHaveNewCards([room()], [room({ lastActivityAt: 6000 })]), true);
	assert.equal(
		roomsMayHaveNewCards([room()], [busy]),
		false,
		"starting to work raises nothing yet",
	);
	assert.equal(roomsMayHaveNewCards([busy, FOUR], [busy, FOUR]), false, "unchanged");
	assert.equal(roomsMayHaveNewCards([room()], []), false, "a deleted room");
	assert.match(
		source("App.tsx"),
		/if \(roomsMayHaveNewCards\(previous, rooms\)\) onApprovalsChanged\(\);/,
	);
});

test("rooms: newest first by last message, stack of three then +N, member line", () => {
	const old = room({ id: "a", lastActivityAt: 1 });
	const fresh = room({ id: "b", lastActivityAt: 9 });
	assert.deepEqual(
		sortRooms([old, fresh]).map((r) => r.id),
		["b", "a"],
	);
	assert.deepEqual(stackOf([1, 2]), { shown: [1, 2], more: 0 });
	assert.deepEqual(stackOf([1, 2, 3]), { shown: [1, 2, 3], more: 0 });
	assert.deepEqual(stackOf([1, 2, 3, 4, 5]), { shown: [1, 2, 3], more: 2 });
	assert.equal(memberLine(FOUR), "Pi Bot, Scout, Kairos, Ada");
});

test("rooms: header pill statuses — working with names, Ready, didn't finish, reconnecting", () => {
	const base = {
		connection: "live",
		busy: false,
		working: [],
		failed: [],
		readOnly: false,
	} as const;
	assert.equal(pillStatus({ ...base, busy: true, working: ["Scout"] }), "Scout is working");
	assert.equal(
		pillStatus({ ...base, busy: true, working: ["Scout", "Kairos"] }),
		"Scout and Kairos are working",
	);
	assert.equal(
		pillStatus({ ...base, busy: true, working: ["A", "B", "C", "D"] }),
		"4 bots are working",
	);
	assert.equal(pillStatus({ ...base, busy: true }), "Working");
	assert.equal(pillStatus(base), "Ready");
	assert.equal(pillStatus({ ...base, failed: ["Scout"] }), "Scout didn't finish");
	assert.equal(pillStatus({ ...base, connection: "reconnecting" }), "Reconnecting…");
	assert.equal(pillStatus({ ...base, readOnly: true }), "No bots left");
	assert.equal(workingLine(["Scout"]), "Scout is working");
	const notes: RoomEntryDto[] = [
		{ id: 1, kind: "user", text: "hi @Scout", to: ["scout"], at: 1000 },
		{
			id: 2,
			kind: "note",
			text: "Scout couldn't finish that: the model stopped",
			slug: "scout",
			at: 2000,
		},
	];
	assert.deepEqual(roomFailures(notes, room().members), ["Scout"]);
	assert.deepEqual(
		roomFailures([...notes, { id: 3, kind: "note", text: "Stopped.", at: 3000 }], room().members),
		[],
	);
	assert.equal(workingSince(notes), 2000);
	assert.equal(workingSince([]), undefined);
	const busy = (slug: string) => slug === "scout";
	assert.deepEqual(workingMembers(room({ busy: true }), busy), ["Scout"]);
	assert.deepEqual(
		workingMembers(room({ busy: false }), busy),
		[],
		"a quiet room has no one working",
	);
});

test("rooms: rail words for screen readers carry title, kind, state and unread", () => {
	assert.equal(roomRailLabel(room(), false, false), "Trip planning, group chat, ready");
	assert.equal(
		roomRailLabel(room({ busy: true }), true, false),
		"Trip planning, group chat, working",
	);
	assert.equal(
		roomRailLabel(room(), false, true),
		"Trip planning, group chat, ready, new messages",
	);
	assert.equal(roomStatusWords(room({ failed: true }), false), "didn't finish");
	assert.equal(roomStatusWords(room({ readOnly: true }), false), "no bots left");
	assert.equal(roomSentence(room(), []), "Scout: found three flights");
	assert.equal(roomSentence(room({ busy: true }), ["Scout"]), "Scout is working…");
	assert.equal(roomSentence(room({ preview: "" }), []), "Say hello");
});

test("rooms: the transcript — a removed bot keeps its messages marked (removed), notes stay one-line notices", () => {
	const entries: RoomEntryDto[] = [
		{ id: 1, kind: "user", text: "@Scout hi", to: ["scout"], at: 1 },
		{ id: 2, kind: "bot", from: { slug: "scout", name: "Scout" }, text: "Hello!", to: [], at: 2 },
		{
			id: 3,
			kind: "bot",
			from: { slug: "gone", name: "Gone", removed: true },
			text: "Bye",
			to: [],
			at: 3,
		},
		{ id: 4, kind: "note", text: "Gone was removed from this chat", slug: "gone", at: 4 },
		{ id: 5, kind: "bot", from: { slug: "scout", name: "Scout" }, text: "  ", to: [] },
	];
	const items = roomTranscript(entries);
	assert.deepEqual(
		items.map((item) => [item.type, item.type === "bot" ? item.name : undefined]),
		[
			["user", undefined],
			["bot", "Scout"],
			["bot", "Gone (removed)"],
			["note", undefined],
		],
		"an empty bot message shows nothing",
	);
	const log = applyRoomSnapshot(emptyRoom(), { entries, live: null, gap: false }, "5");
	assert.equal(log.loaded, true);
	assert.equal(log.cursor, 5);
});

test("rooms: the day separator — a day key from the time, Today / Yesterday / a date, then the clock", () => {
	const at = (y: number, m: number, d: number, h = 9, min = 33): number =>
		new Date(y, m - 1, d, h, min).getTime();
	assert.equal(dayKey(at(2026, 11, 18)), "2026-11-18");
	assert.equal(dayKey(at(2026, 1, 5, 0, 0)), "2026-01-05");
	assert.equal(dayKey(at(2026, 12, 31, 23, 59)), "2026-12-31");
	assert.notEqual(dayKey(at(2026, 11, 18, 23, 59)), dayKey(at(2026, 11, 19, 0, 1)));
	const now = at(2026, 11, 18, 14, 0);
	assert.match(dayLabel(at(2026, 11, 18), now), /^Today 9[:.]33/);
	assert.match(dayLabel(at(2026, 11, 17, 23, 5), now), /^Yesterday 11[:.]05/);
	assert.match(dayLabel(at(2026, 11, 3), now), /^Nov 3 9[:.]33/);
	assert.match(dayLabel(at(2025, 12, 31), now), /^Dec 31, 2025 9[:.]33/);
	assert.match(dayLabel(at(2026, 3, 1), at(2026, 3, 2)), /^Yesterday/, "across a month's edge");
	assert.match(dayLabel(at(2025, 12, 31), at(2026, 1, 1)), /^Yesterday/, "across a year's edge");

	// One separator before the first message of each day; a note or a message with no time stays with its day.
	const user = (key: number, when: number | undefined) => ({
		key,
		type: "user" as const,
		text: "hi",
		...(when === undefined ? {} : { at: when }),
	});
	const rows = roomRows([
		user(1, at(2026, 11, 17, 8, 0)),
		user(2, at(2026, 11, 17, 8, 5)),
		user(3, undefined),
		user(4, at(2026, 11, 18, 9, 33)),
	]);
	assert.deepEqual(
		rows.map((row) => (row.type === "day" ? row.key : `#${row.item.key}`)),
		["day-2026-11-17", "#1", "#2", "#3", "day-2026-11-18", "#4"],
	);
	assert.deepEqual(roomRows([]), []);
	assert.deepEqual(
		roomRows([user(1, undefined)]).map((row) => row.type),
		["item"],
	);
});

test("rooms: the composer's words name the members like the pill's sub-line, cut when long", () => {
	assert.equal(roomPlaceholder(room()), "Message Scout, Kairos");
	assert.equal(roomPlaceholder(room()), `Message ${memberLine(room())}`);
	const long = roomPlaceholder(
		room({
			members: ["Alexandria", "Bartholomew", "Cunningham", "Dostoevsky", "Eichmann"].map(
				(name) => ({ slug: name.toLowerCase(), name }),
			),
		}),
	);
	assert.ok(long.endsWith("…") && long.length <= 65, long);
});

test("rooms: Members — first sentence of the role, status in words, replies by default (the main bot, else the first)", () => {
	const rows = memberRows(FOUR, BOTS, (b) => b.busy);
	assert.deepEqual(
		rows.map((row) => [row.name, row.about, row.status, row.replies]),
		[
			["Pi Bot", "You are Pi, the primary teammate.", "Ready", true],
			["Scout", "Finds things on the web.", "Working", false],
			["Kairos", "Keeps the calendar.", "Ready", false],
			["Ada", "Keeps the books tidy.", "Ready", false],
		],
	);
	assert.equal(defaultReplier(room().members, "pi"), "scout", "no main bot: the first member");
	assert.equal(defaultReplier(FOUR.members, "pi"), "pi");
	assert.equal(
		defaultReplier(FOUR.members, "ada"),
		"ada",
		"the role moved: the new main bot answers",
	);
	assert.equal(
		defaultReplier(FOUR.members, undefined),
		"pi",
		"no known main bot: the first member",
	);
	assert.equal(defaultReplier([], "pi"), undefined);
});

test("rooms: New group chat needs 2 to 6 bots; the hint is plain; Delete says the bots stay; the menu has Rename, Members, Delete", () => {
	assert.deepEqual([0, 1, 2, 6, 7].map(canCreateRoom), [false, false, true, true, false]);
	assert.match(pickHint(1), /at least 2/);
	assert.match(pickHint(3), /3 bots picked/);
	assert.match(pickHint(6), /most a group chat holds/);
	assert.match(deleteRoomText(["Scout"]), /Scout stays on your team and keeps its own chat\./);
	assert.match(
		deleteRoomText(["Scout", "Kairos"]),
		/Scout and Kairos stay on your team and keep their own chats\./,
	);
	assert.deepEqual(
		roomMenuItems().map((item) => item.label),
		["Rename", "Members", "Delete"],
	);
});

// ───────────────────────────── the palette ─────────────────────────────

test("palette: rooms are a third row kind under Bots (member names as the sub-line); the filter reads title and every member", () => {
	const rooms = { rooms: [room(), FOUR], open: undefined };
	const all = paletteGroups(BOTS, "", (b) => b.busy, rooms);
	const bots = all.find((group) => group.id === "bots")?.items ?? [];
	assert.deepEqual(
		bots.slice(0, 2).map((item) => (item.kind === "room" ? [item.title, item.line] : "other")),
		[
			["Everyone", "Pi Bot, Scout, Kairos, Ada"],
			["Trip planning", "Scout, Kairos"],
		],
		"rooms first in the Bots group, newest first",
	);
	assert.ok(bots.slice(2).every((item) => item.kind === "bot"));
	const titles = (query: string) =>
		(paletteGroups(BOTS, query, (b) => b.busy, rooms).find((g) => g.id === "bots")?.items ?? [])
			.filter((item) => item.kind === "room")
			.map((item) => (item.kind === "room" ? item.title : ""));
	assert.deepEqual(titles("trip"), ["Trip planning"], "the title");
	assert.deepEqual(titles("kairos"), ["Everyone", "Trip planning"], "any member's name");
	assert.deepEqual(titles("ada"), ["Everyone"]);
	assert.deepEqual(titles("zzz"), []);
	assert.deepEqual(
		paletteGroups(BOTS, "", (b) => b.busy)
			.flatMap((group) => group.items)
			.filter((item) => item.kind === "room"),
		[],
		"without rooms the palette is the old one",
	);
});

test("palette: New group chat is always there, Members only while a room is open (Current chat), no ⌘ hints", () => {
	const labels = (open: string | undefined) =>
		paletteActions(BOTS, { rooms: [room()], open }).flatMap((item) =>
			item.kind === "action" ? [item.label] : [],
		);
	assert.ok(labels(undefined).includes("New group chat"));
	assert.ok(!labels(undefined).includes("Members"));
	assert.ok(labels("r1").includes("New group chat"));
	assert.ok(labels("r1").includes("Members"));
	const members = paletteActions(BOTS, { rooms: [room()], open: "r1" }).find(
		(item) => item.kind === "action" && item.label === "Members",
	);
	assert.equal(members?.kind === "action" ? members.tag : "", "Current chat");
	assert.deepEqual(
		paletteActions(BOTS)
			.flatMap((item) => (item.kind === "action" ? [item.label] : []))
			.includes("New group chat"),
		false,
		"the old call is unchanged",
	);
	assert.doesNotMatch(source("CommandPalette.tsx"), /⌘\s*[0-9]|digit/i);
});

// ───────────────────────────── server-rendered views ─────────────────────────────

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { CommandPalette } from "./web/src/CommandPalette.tsx";
import { DeleteRoomDialog } from "./web/src/DeleteRoom.tsx";
import { NewRoom } from "./web/src/NewRoom.tsx";
import { RenameRoomDialog, roomTitleProblem } from "./web/src/RenameRoom.tsx";
import { RoomInfoPane } from "./web/src/InfoPane.tsx";
import { RoomChat } from "./web/src/RoomChat.tsx";
import { MessageActions } from "./web/src/Timeline.tsx";
import { StackedAvatar } from "./web/src/RoomStack.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";

const noop = () => {};
const sidebarProps = (bots, rooms, extra) => ({ bots, rooms, selected: "pi", busyOf: (b) => b.busy, seen: {}, now: 6 * 3600_000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop, onSelectRoom: noop, ...extra });
export function renderSidebar(bots, rooms, extra) {
	return renderToString(createElement(Sidebar, sidebarProps(bots, rooms, extra)));
}
export function renderStack(members, size, status) {
	return renderToString(createElement(StackedAvatar, { members, size, status }));
}
export function renderPalette(bots, rooms, open) {
	return renderToString(createElement(CommandPalette, { bots, rooms, roomOpen: open, busyOf: (b) => b.busy, opener: undefined, onClose: noop, onSelectBot: noop, onNewBot: noop, onOpenSettings: noop }));
}
export function renderNewRoom(bots) {
	return renderToString(createElement(NewRoom, { bots, onCancel: noop, onCreated: noop, onUnauthorized: noop }));
}
export function renderMembers(room, bots) {
	return renderToString(createElement(RoomInfoPane, { room, bots, roles: () => "", busyOf: (b) => b.busy, onClose: noop }));
}
export function renderDelete(room, busy, error) {
	return renderToString(createElement(DeleteRoomDialog, { room, busy, error, onDelete: noop, onCancel: noop }));
}
export function renderRenameRoom(room) {
	return renderToString(createElement(RenameRoomDialog, { room, onClose: noop, onRenamed: noop, onUnauthorized: noop }));
}
export { roomTitleProblem };
export function renderActions(kind, noReact) {
	return renderToString(createElement(MessageActions, { id: 7, text: "hi", kind, what: "this message", reactions: [], onReply: noop, noReact }));
}
export function renderRoom(room, bots, entries, status) {
	const handle = { log: { entries, nextBefore: undefined, cursor: 9, needsRefetch: false, loaded: true }, status: status ?? "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	return renderToString(createElement(RoomChat, { room, bots, busyOf: (b) => b.busy, handle, onUnauthorized: noop, onActivity: noop }));
}
`;

type Ssr = {
	renderSidebar(bots: BotInfo[], rooms: RoomInfo[], extra?: Record<string, unknown>): string;
	renderStack(members: { slug: string; name: string }[], size?: number, status?: string): string;
	renderPalette(bots: BotInfo[], rooms: RoomInfo[], open?: string): string;
	renderNewRoom(bots: BotInfo[]): string;
	renderMembers(room: RoomInfo, bots: BotInfo[]): string;
	renderDelete(
		room: Pick<RoomInfo, "title" | "members">,
		busy: boolean,
		error?: { message: string },
	): string;
	renderRenameRoom(room: Pick<RoomInfo, "id" | "title">): string;
	roomTitleProblem(title: string): string | undefined;
	renderRoom(room: RoomInfo, bots: BotInfo[], entries: RoomEntryDto[], status?: string): string;
	renderActions(kind: "bot" | "user", noReact?: boolean): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-rooms-ui-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "rooms-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** What the page shows as plain text: tags gone, comment markers and the common entities resolved. */
function plain(html: string): string {
	return html
		.replaceAll("<!-- -->", "")
		.replace(/<[^>]*>/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/\s+/g, " ");
}

/** The words of every member chip in `html`, in order (each chip is the tiny avatar, then the text as written). */
function chipTexts(html: string): string[] {
	return [
		...html.matchAll(
			/<span class="mention"><span class="avatar s20 av-\d"[^>]*>(?:<svg[\s\S]*?<\/svg>|[^<]*)<\/span>([^<]*)<\/span>/g,
		),
	].map((match) => (match[1] ?? "").replaceAll("<!-- -->", ""));
}

const MESSAGES: RoomEntryDto[] = [
	{
		id: 1,
		kind: "user",
		text: "@Scout find flights, @Kairos check my diary",
		to: ["scout", "kairos"],
		at: 1_700_000_000_000,
	},
	{
		id: 2,
		kind: "bot",
		from: { slug: "scout", name: "Scout" },
		text: "Three flights **found**.",
		to: [],
		at: 1_700_000_060_000,
	},
	{
		id: 3,
		kind: "bot",
		from: { slug: "gone", name: "Gone", removed: true },
		text: "I left a note.",
		to: [],
		at: 1_700_000_070_000,
	},
	{
		id: 4,
		kind: "note",
		text: "Gone was removed from this chat",
		slug: "gone",
		at: 1_700_000_080_000,
	},
];

test("sidebar: a room row has the stacked avatar (3 at 20px, +N beyond), title, sentence and time; rooms sit above the bots", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebar(BOTS, [room(), FOUR], {});
		assert.match(html, /aria-label="Group chats"/);
		const rows = html.slice(html.indexOf('class="rows room-rows"'));
		assert.ok(rows.indexOf("Everyone") < rows.indexOf("Trip planning"), "newest first");
		assert.match(plain(rows), /Trip planning 5h Scout: found three flights/);
		const stack = ssr.renderStack(FOUR.members);
		assert.equal((stack.match(/class="avatar s20 /g) ?? []).length, 3, "three avatars at 20px");
		assert.match(plain(stack), /\+1/, "the fourth member is +1");
		assert.match(
			stack,
			/class="group-badge s20" aria-hidden="true"><span class="stack s20">.*<span class="group-count tnum">4<\/span><\/span>/,
		);
		const two = ssr.renderStack(room().members);
		assert.doesNotMatch(plain(two), /\+\d/);
		// Rooms come after the pinned tiles and before the plain bot rows.
		const pinned = ssr.renderSidebar(
			[
				BOTS[0] as BotInfo,
				bot({ slug: "amy", name: "Amy", pinned: true, pinnedAt: 1 }),
				...BOTS.slice(1),
			],
			[room()],
			{},
		);
		const at = (needle: string) => pinned.indexOf(needle);
		assert.ok(
			at('aria-label="Pinned bots"') >= 0 &&
				at('aria-label="Pinned bots"') < at('aria-label="Group chats"'),
		);
		assert.ok(at('aria-label="Group chats"') < at("Kairos"), "above the bots");
		assert.doesNotMatch(ssr.renderSidebar(BOTS, [], {}), /Group chats/, "no rooms, no list");
	});
});

test("sidebar: unread dot on a room with newer messages (key room:<id>), a working room says so, the open one is selected", async () => {
	await withSsr((ssr) => {
		const unread = ssr.renderSidebar(BOTS, [room({ lastActivityAt: 6000 })], {
			seen: { "room:r1": 5000 },
		});
		assert.match(unread, /class="unread-dot"[^>]*aria-label="New messages"/);
		const read = ssr.renderSidebar(BOTS, [room({ lastActivityAt: 6000 })], {
			seen: { "room:r1": 6000 },
		});
		assert.doesNotMatch(read, /aria-label="New messages"/);
		const working = ssr.renderSidebar(BOTS, [room({ busy: true })], { seen: {} });
		assert.match(plain(working), /Scout is working…/);
		const open = ssr.renderSidebar(BOTS, [room()], { selected: undefined, selectedRoom: "r1" });
		assert.match(open, /class="row room-row selected" aria-current="true"/);
		assert.match(open, /More options for Trip planning/);
	});
});

test("sidebar rail: one stacked avatar per room, the state in words for a screen reader", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebar(BOTS, [FOUR], {
			rail: true,
			width: 272,
			seen: { "room:r4": 1 },
		});
		const railRoom = html.slice(html.indexOf("rail-room"));
		assert.equal(
			(railRoom.match(/class="group-badge s20" aria-hidden="true"><span class="stack s20"/g) ?? [])
				.length >= 1,
			true,
		);
		assert.match(railRoom, /<span class="group-count tnum">4<\/span>/);
		assert.match(
			plain(railRoom),
			/Everyone, group chat, ready, new messages, Scout: found three flights/,
		);
		assert.match(railRoom, /class="unread-dot rail-dot"/);
		assert.doesNotMatch(html, /class="row room-row/, "no full rows in the rail");
	});
});

test("room chat: header pill (stacked avatar, title, status), user bubbles, labelled bot messages, chips, notices, composer", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderRoom(room({ busy: true }), BOTS, MESSAGES);
		const text = plain(html);
		// The pill is the info pane's button inside the h1 (Pot UI v5 §5); Group badge frame + 2-line stack, working words beside it.
		assert.match(
			html,
			/<h1 tabindex="-1"><button type="button" class="bot-pill" aria-expanded="false" aria-controls="info-pane"><span class="group-badge s32" aria-hidden="true"><span class="stack s32"[\s\S]*<span class="group-count tnum">2<\/span><\/span><span class="sr-only">2 members, <\/span><span class="pill-text"><span class="pill-line1"><span class="pill-name">Trip planning<\/span><span class="pill-dot ok" aria-hidden="true"><\/span><span class="pill-state">working<\/span><\/span><span class="pill-sub">Group chat<\/span><\/span>[\s\S]*<\/button><\/h1><div class="status-words" role="status" title="Scout is working[^"]*">Scout is working/,
		);
		assert.match(
			html,
			/<div class="status-row" aria-hidden="true"><span class="room-status-avatars"><span class="avatar s24 (?:blob-avatar|av-\d+)"[^>]*data-state="thinking"[^>]*>.*<\/span><\/span><span class="live-status-label shimmer">Scout is working…<\/span><\/div>/,
			"working room status row carries 24px live avatar(s) and workingLine",
		);
		const idle = ssr.renderRoom(room(), BOTS, MESSAGES);
		assert.doesNotMatch(idle, /class="status-row"|room-status-avatars/);
		assert.match(idle, /<div class="status-words" role="status"><\/div>/, "idle: no status text");
		assert.match(text, /Scout is working/, "Scout is the busy bot");
		assert.match(html, /placeholder="Message Scout, Kairos"/);
		assert.match(html, /aria-label="Message to the group"/);
		// A user message is a right-aligned bubble; the members named in it are chips with their avatar.
		assert.match(html, /class="bubble-row user msg"/);
		assert.match(html, /class="bubble user"/);
		assert.deepEqual(chipTexts(html), ["@Scout", "@Kairos"]);
		assert.equal(
			(html.match(/<span class="mention"><span class="avatar s20 av-\d"/g) ?? []).length,
			2,
		);
		// A bot's message: its name as a small label, then a left-aligned bubble with the avatar beside it, no time.
		const label = html.slice(html.indexOf('class="bubble-row room-bot msg"'));
		assert.match(
			label,
			/^class="bubble-row room-bot msg" id="entry-\d+" tabindex="-1"><div class="bubble-label">Scout<\/div><div class="msg-inner bot"><div class="room-bot-line"><span class="avatar s20 av-\d"[^>]*>[\s\S]*?<\/span><div class="bubble bot"><div class="md">/,
			"label, then avatar + bubble in one line",
		);
		assert.doesNotMatch(
			label.split('<div class="msg-actions')[0] ?? "",
			/class="time"|\d\d:\d\d/,
			"no time beside a bot's name (only the day separator tells the day)",
		);
		assert.match(plain(label), /Scout .*Three flights found\s?\./);
		// A removed bot keeps its messages; the server's note shows as the one-line notice.
		assert.match(text, /Gone \(removed\)/);
		assert.match(html, /class="notice">Gone was removed from this chat</);
		// The hover group in a room: reply and "⋯", no react (reactions on room messages come with the server's route).
		assert.match(html, /Reply</);
		assert.match(html, /More actions</);
		assert.doesNotMatch(html, /React to|class="tip" aria-hidden="true">React</);
		// The working line appears with the seconds only while working.
		assert.doesNotMatch(plain(ssr.renderRoom(room(), BOTS, MESSAGES)), /is working/);
		assert.doesNotMatch(
			plain(ssr.renderRoom(room(), BOTS, MESSAGES)),
			/Ready/,
			"idle: the pill says nothing (one line, like Grok's)",
		);
		assert.match(
			plain(
				ssr.renderRoom(room(), BOTS, [
					...MESSAGES,
					{
						id: 5,
						kind: "note",
						text: "Kairos couldn't finish that: the model stopped",
						slug: "kairos",
						at: 1,
					},
				]),
			),
			/Kairos didn't finish/,
		);
		assert.match(plain(ssr.renderRoom(room(), BOTS, MESSAGES, "reconnecting")), /Reconnecting…/);
	});
});

test("room chat: a bot's words name the members as chips with their avatar — every name, bare or @, never inside code", async () => {
	await withSsr((ssr) => {
		const said = (text: string): RoomEntryDto => ({
			id: 1,
			kind: "bot",
			from: { slug: "scout", name: "Scout" },
			text,
			to: [],
			at: 1,
		});
		const html = ssr.renderRoom(room(), BOTS, [
			said(
				"Kairos can book it; @Scout found `Scout` flights.\n\n```\nKairos\n```\n\nscouts and Kairos.",
			),
		]);
		assert.deepEqual(chipTexts(html), ["Kairos", "@Scout", "Kairos"]);
		// The chip sits inline in the text flow, in the paragraph, and carries that member's own avatar (colour by address).
		assert.match(
			html,
			/<p>[\s\S]*<span class="mention"><span class="avatar s20 av-\d"[\s\S]*Kairos<\/span> can book it/,
		);
		assert.match(html, /<code>Scout<\/code>/, "code stays plain");
		assert.doesNotMatch(html, /<code><span class="mention"/);
		// Outside a room nothing is chipped: the Markdown renderer without members is the text.
		assert.deepEqual(chipTexts(ssr.renderRoom(room({ members: [] }), BOTS, [said("Kairos")])), []);
		// The user's own words, too.
		const mine = ssr.renderRoom(room(), BOTS, [
			{ id: 2, kind: "user", text: "Scout, then kairos", to: ["scout"], at: 1 },
		]);
		assert.deepEqual(chipTexts(mine), ["Scout", "kairos"]);
	});
});

test("room chat: a quiet day separator before each day's first message — Today, Yesterday, a date", async () => {
	await withSsr((ssr) => {
		const today = new Date();
		const noon = (back: number): number =>
			new Date(today.getFullYear(), today.getMonth(), today.getDate() - back, 12, 5).getTime();
		const say = (id: number, at: number): RoomEntryDto => ({
			id,
			kind: "user",
			text: `m${id}`,
			to: [],
			at,
		});
		const html = ssr.renderRoom(room(), BOTS, [
			say(1, noon(40)),
			say(2, noon(1)),
			say(3, noon(1) + 60_000),
			say(4, noon(0)),
		]);
		const seps = [...html.matchAll(/<div class="day-sep">([^<]*)<\/div>/g)].map((m) => m[1]);
		assert.equal(seps.length, 3, "one per day");
		assert.match(seps[1] ?? "", /^Yesterday 12[:.]05/);
		assert.match(seps[2] ?? "", /^Today 12[:.]05/);
		assert.match(seps[0] ?? "", /^[A-Z][a-z]{2} \d{1,2}(, \d{4})? 12[:.]05/);
		assert.ok(html.indexOf("Yesterday") < html.indexOf("m2"), "the separator comes first");
		assert.doesNotMatch(ssr.renderRoom(room(), BOTS, []), /day-sep/);
		assert.match(plain(html), /Today 12[:.]05( [AP]M)? m4/);
	});
});

test("room chat: the hover group is reply and ⋯ in a room, react + reply + ⋯ in a bot's chat", async () => {
	await withSsr((ssr) => {
		const room_ = ssr.renderActions("bot", true);
		assert.match(room_, /Reply/);
		assert.match(room_, /More actions/);
		assert.doesNotMatch(room_, /React to/);
		const chat = ssr.renderActions("bot");
		assert.match(
			chat,
			/React to this message[\s\S]*Reply[\s\S]*More actions/,
			"the bot chat's order",
		);
	});
	// Wired at the source: the room passes noReact on both kinds of bubble and a reply handler; the bot chat passes neither.
	const room = source("RoomChat.tsx");
	assert.equal((room.match(/noReact/g) ?? []).length, 2);
	assert.equal((room.match(/onReply=\{\(\) =>/g) ?? []).length, 2);
	assert.doesNotMatch(room + source("Timeline.tsx"), /moreOnly/);
	assert.doesNotMatch(source("Timeline.tsx"), /<MessageActions[^>]*noReact/);
	for (const name of [
		"Chat.tsx",
		"useChatApprovals.ts",
		"useChatAvatar.ts",
		"useComposeFill.ts",
		"useChatScroll.ts",
	]) {
		assert.doesNotMatch(source(name), /noReact/, name);
	}
});

test("room chat: Reply puts the quote chip above the composer; a quoted message shows as the chip over its bubble", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderRoom(room(), BOTS, [
			{
				id: 9,
				kind: "user",
				text: "> Three flights found.\n\n@Scout book the first",
				to: ["scout"],
				at: 1,
			},
		]);
		assert.match(
			html,
			/<div class="quote-chip">Three flights found\.<\/div><div class="bubble user">/,
		);
		assert.deepEqual(chipTexts(html), ["@Scout"]);
		assert.doesNotMatch(plain(html), /&gt;|> Three/);
	});
	const chat = source("RoomChat.tsx");
	assert.match(chat, /quote=\{quote\}/);
	assert.match(chat, /onQuote=\{setQuote\}/);
	assert.match(chat, /from: item\.name, fromSlug: item\.slug/);
});

test("room chat: a room with nothing said, and one with no bots left", async () => {
	await withSsr((ssr) => {
		const empty = plain(ssr.renderRoom(room(), BOTS, []));
		assert.match(empty, /Say hello to the group/);
		assert.match(empty, /Type @ to pick who answers\. If you don't, Scout does\./);
		const readOnly = ssr.renderRoom(room({ readOnly: true, members: [] }), BOTS, MESSAGES);
		assert.match(plain(readOnly), /No bots are left in this group chat\./);
		assert.doesNotMatch(readOnly, /<textarea/);
	});
});

test("palette view: room rows under Bots with the member names, the actions, no shortcut hints on them", async () => {
	await withSsr((ssr) => {
		const closed = plain(ssr.renderPalette(BOTS, [room(), FOUR]));
		assert.match(closed, /Everyone Pi Bot, Scout, Kairos, Ada/);
		assert.match(closed, /Trip planning Scout, Kairos/);
		assert.match(closed, /New group chat/);
		assert.doesNotMatch(closed, /Members/);
		const open = plain(ssr.renderPalette(BOTS, [room()], "r1"));
		assert.match(open, /Members Current chat/);
		assert.ok(
			open.indexOf("Trip planning") < open.indexOf("Pi Bot"),
			"rooms above the bots in the Bots group",
		);
		assert.ok(open.indexOf("Pi Bot") < open.indexOf("New group chat"), "the Actions group follows");
		assert.doesNotMatch(open, /⌘\s*\d/);
	});
});

test("new group chat, Grok's flow: the To: bar over the chat — every bot in the dropdown with its name and ⌘N, the composer below", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNewRoom(BOTS);
		assert.match(html, /<label class="to-label" for="to-field">To:<\/label>/);
		assert.match(html, /placeholder="Start a chat with\.\.\."/);
		// One row per bot, name visible (this was the dialog's bug: rows with no names), ⌘N per row.
		assert.equal((html.match(/class="to-option( active)?"/g) ?? []).length, BOTS.length);
		for (const name of ["Pi Bot", "Scout", "Kairos", "Ada", "Rex"]) {
			assert.match(plain(html), new RegExp(name), `the row names ${name}`);
		}
		assert.equal((html.match(/<kbd>\u2318/g) ?? []).length, BOTS.length);
		assert.match(html, /placeholder="Message the group"/);
		assert.match(html, /<span class="sr-only">Cancel the new group chat<\/span>/);
	});
});

test("pickMatches: folded name or slug contains the query (the To: dropdown's filter)", () => {
	const bot = { slug: "kairos", name: "Kairos Two" } as never;
	assert.equal(pickMatches(bot, "kai"), true);
	assert.equal(pickMatches(bot, "KAIROS TWO"), true);
	assert.equal(pickMatches(bot, "two "), true);
	assert.equal(pickMatches(bot, "zzz"), false);
	assert.equal(pickMatches(bot, ""), true, "an empty query shows every bot");
});

test("Members (in the room's info pane): avatar, name, first sentence of the role, status in words, Replies by default", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderMembers(FOUR, BOTS);
		const text = plain(html);
		assert.match(html, /<aside id="info-pane" class="info-pane" aria-label="About Everyone">/);
		assert.match(html, /<h3 id="info-members">Members<\/h3>/);
		assert.match(html, /<ul class="member-list" aria-labelledby="info-members">/);
		assert.doesNotMatch(html, /modal-backdrop/, "the dialog is gone: one members view");
		assert.match(text, /Pi Bot You are Pi, the primary teammate\. Replies by default Ready/);
		assert.match(text, /Scout Finds things on the web\. Working/);
		assert.doesNotMatch(text, /Reads them too/, "only the first sentence");
		assert.equal((text.match(/Replies by default/g) ?? []).length, 1);
		assert.equal((html.match(/<li>/g) ?? []).length, 4, "four member rows");
		const list = /<ul class="member-list".*<\/ul>/s.exec(html)?.[0] ?? "";
		assert.equal((list.match(/class="avatar s32 /g) ?? []).length, 4, "each with its avatar");
		assert.match(html, /class="ghost small info-rename-btn".*Rename/);
		assert.match(html, /class="ghost small member-remove"/);
		assert.match(html, /id="room-add-bot"/);
		const noMain = plain(ssr.renderMembers(room(), BOTS));
		assert.match(noMain, /Scout Finds things on the web\. Replies by default Working/);
	});
});

test("Delete dialog: says the bots stay, Cancel first, plain errors", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderDelete(room({ members: [member("scout")] }), false);
		const text = plain(html);
		// A native confirmation dialog: the modality is the element's, not an attribute.
		assert.match(html, /^<dialog class="modal" aria-labelledby="delete-room-title"/);
		assert.doesNotMatch(html, /aria-modal|role="alertdialog"|modal-backdrop/);
		assert.match(text, /Delete Trip planning\?/);
		assert.match(text, /Scout stays on your team and keeps its own chat\./);
		assert.ok(html.indexOf(">Cancel<") < html.indexOf(">Delete<"));
		assert.match(
			plain(ssr.renderDelete(room(), false, { message: "Couldn't delete Trip planning." })),
			/Couldn't delete Trip planning\./,
		);
	});
});

test("vocabulary: no slug, conversation or chain in anything a group chat shows (docs/design.md §10)", async () => {
	await withSsr((ssr) => {
		const banned = /\b(slug|allowlist|egress|hosts?|conversation|chain|tool calls?|livedoc)s?\b/i;
		const views: Record<string, string> = {
			sidebar: ssr.renderSidebar(BOTS, [room({ busy: true }), FOUR], {}),
			rail: ssr.renderSidebar(BOTS, [room(), FOUR], { rail: true, width: 272 }),
			chat: ssr.renderRoom(room({ busy: true }), BOTS, MESSAGES),
			empty: ssr.renderRoom(room(), BOTS, []),
			"read-only": ssr.renderRoom(room({ readOnly: true, members: [] }), BOTS, MESSAGES),
			palette: ssr.renderPalette(BOTS, [room(), FOUR], "r1"),
			"new group chat": ssr.renderNewRoom(BOTS),
			members: ssr.renderMembers(FOUR, BOTS),
			delete: ssr.renderDelete(room(), false, { message: "Couldn't delete Trip planning." }),
		};
		for (const [name, html] of Object.entries(views)) {
			const attributes = [...html.matchAll(/\s(?:aria-label|placeholder|title|alt)="([^"]*)"/g)]
				.map((m) => m[1])
				.join(" ");
			assert.doesNotMatch(`${plain(html)} ${attributes}`, banned, name);
		}
		const words = [
			pickHint(0),
			pickHint(3),
			pickHint(6),
			deleteRoomText(["Scout"]),
			deleteRoomText(["A", "B"]),
			deleteRoomText([]),
			workingLine([]),
			workingLine(["Scout"]),
			roomSentence(room({ failed: true }), []),
			roomSentence(room({ readOnly: true }), []),
			roomRailLabel(room(), true, true),
			...roomMenuItems().map((item) => item.label),
		].join(" ");
		assert.doesNotMatch(words, banned);
	});
});

// ───────────────────────────── wiring and rules ─────────────────────────────

test("wiring: the client API mirrors the routes, the room stream shares the reconnect machinery", () => {
	const api = source("api.ts");
	assert.match(api, /rooms: async/);
	assert.match(api, /createRoom/);
	assert.match(api, /roomMessages/);
	assert.match(api, /sendRoom/);
	assert.match(api, /stopRoom/);
	assert.match(api, /deleteRoom/);
	assert.match(api, /\/api\/rooms/);
	const stream = source("stream.ts");
	assert.match(stream, /export function openRoomStream/);
	assert.match(
		stream,
		/openStreamAt\(/,
		"both streams run on one implementation (cursor, backoff, 401)",
	);
	assert.match(source("useRoom.ts"), /openRoomStream\(id,/);
	assert.match(source("useRoom.ts"), /applyRoomSnapshot/);
	const app = source("App.tsx");
	const roomList = source("useRoomList.ts");
	const seenSync = source("useSeenSync.ts");
	assert.match(roomList, /api\.rooms\(\)/);
	assert.match(roomList, /setInterval\(\(\) => void refresh\(\), 4000\)/);
	assert.match(seenSync, /markSeenRooms/);
	assert.match(app, /<RoomChat|RoomWorkspace/);
	assert.match(app, /onRoomDeleted=\{afterRoomDeleted\}/);
	assert.match(
		app,
		/<RoomWorkspace[\s\S]*?onActivity=\{\(\) => \{[\s\S]*?onApprovalsChanged\(\);[\s\S]*?\}\}/,
		"new room log entries reload the pending list: the room stream carries no card events",
	);
	assert.match(
		roomList,
		/if \(id === openRoom\) \{\s*setOpenRoom\(undefined\)/,
		"deleting the open room returns to a bot chat",
	);
});

test("composer: takes send/stop callbacks for a group chat; the bot chat still sends through its own routes", () => {
	const composer = source("Composer.tsx");
	assert.match(composer, /props\.send\s*\?/);
	assert.match(composer, /api\.send\(props\.slug/);
	assert.match(composer, /props\.abort\b[\s\S]*api\.abort\(props\.slug\)/);
	assert.match(source("Chat.tsx"), /<Composer\s+slug=\{/);
	assert.match(source("RoomChat.tsx"), /send=\{async \(body, id\) =>/);
	assert.match(source("RoomChat.tsx"), /api\.sendRoom\(room\.id, body, id\)/);
	assert.match(source("RoomChat.tsx"), /api\.stopRoom\(room\.id\)/);
});

test("rules: the new files render text as React children, with no inline styles or raw HTML, and the CSS keeps the design rules", () => {
	const files = [
		"Mentions.tsx",
		"NewRoom.tsx",
		"RoomChat.tsx",
		"InfoPane.tsx",
		"useWide.ts",
		"useInfoPaneModal.ts",
		"useComputer.ts",
		"useLibraryHover.ts",
		"useLibrary.ts",
		"RoomStack.tsx",
		"DeleteRoom.tsx",
		"RenameRoom.tsx",
		"mentions.ts",
		"room-state.ts",
		"rooms.ts",
		"useRoom.ts",
	];
	for (const file of files) {
		const text = source(file);
		assert.doesNotMatch(
			text,
			/style=\{|dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/,
			file,
		);
		assert.match(text.split("\n")[0] ?? "", /^\/\/ /, `${file}: first-line comment`);
		assert.doesNotMatch(text, /:\s*any\b|\bas any\b/, file);
	}
	assert.ok(readdirSync(path.join(root, "web", "src")).includes("RoomChat.tsx"));
	// The ring of the stacked avatar is an outline shadow, never inset; the stack is not a divider.
	assert.match(css, /\.stack-item \{[^}]*box-shadow: 0 0 0 2px var\(--ring\);/);
	assert.doesNotMatch(css, /box-shadow:[^;]*inset/);
	assert.match(css, /\.mention \{[^}]*background: var\(--sunken\)/);
	// Grok's layout: the chip's avatar is 14px, the bot's bubble is the user's colour on the left, the day line is quiet.
	assert.match(css, /\.mention \.avatar\.s20 \{[^}]*width: 14px;[^}]*height: 14px;/);
	assert.match(css, /\.bubble\.bot \{[^}]*background: var\(--user-bubble\)/);
	assert.match(css, /\.day-sep \{[^}]*text-align: center/);
	assert.match(css, /\.room-bot-line \{[^}]*align-items: flex-end/);
});

test("sidebar: a room down to one member keeps the rounded-square group badge frame and '1' count pill so it never resembles a 1:1 bot", async () => {
	await withSsr((ssr) => {
		const solo = room({ id: "r9", title: "Pi Bot", members: [member("scout")] });
		const html = ssr.renderSidebar(BOTS, [solo], {});
		const rows = html.slice(html.indexOf('class="rows room-rows"'));
		assert.match(
			rows,
			/class="group-badge s20" aria-hidden="true"><span class="stack s20">.*<span class="group-count tnum">1<\/span><\/span>/,
		);
		assert.match(
			ssr.renderSidebar(BOTS, [room()], {}),
			/class="group-badge s20" aria-hidden="true"/,
		);
	});
});

test("RoomInfoPane & RenameRoomDialog: rename button, add-bot picker bounds, disabled remove at 1 member, and title rules", async () => {
	await withSsr((ssr) => {
		assert.equal(ssr.roomTitleProblem("  "), "Enter a name.");
		assert.equal(ssr.roomTitleProblem("x".repeat(121)), "Name is too long.");
		assert.equal(ssr.roomTitleProblem("Sprint"), undefined);

		const renameHtml = ssr.renderRenameRoom({ id: "r1", title: "Trip" });
		assert.match(renameHtml, /Rename group chat/);
		assert.match(renameHtml, /value="Trip"/);

		const twoOfThree = ssr.renderMembers(room({ members: [member("pi"), member("scout")] }), BOTS);
		assert.match(twoOfThree, /info-rename-btn[^>]*>.*Rename/);
		assert.match(twoOfThree, /id="room-add-bot"/);
		assert.match(twoOfThree, /<option value="kairos"/);
		assert.match(twoOfThree, /aria-label="Remove Pi Bot"/);
		assert.doesNotMatch(twoOfThree, /A group chat must keep at least 1 bot\./);

		const oneMember = ssr.renderMembers(room({ members: [member("pi")] }), BOTS);
		assert.match(oneMember, /member-remove" aria-label="Remove Pi Bot" disabled=""/);
		assert.match(oneMember, /A group chat must keep at least 1 bot\./);

		const atSix = ssr.renderMembers(
			room({
				members: [
					member("pi"),
					member("scout"),
					member("kairos"),
					member("a1"),
					member("a2"),
					member("a3"),
				],
			}),
			[...BOTS, bot({ slug: "a1" }), bot({ slug: "a2" }), bot({ slug: "a3" }), bot({ slug: "a4" })],
		);
		assert.doesNotMatch(atSix, /id="room-add-bot"/, "Add bot hidden at 6 members");
	});
});
