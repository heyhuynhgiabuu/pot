// P2 (docs/grok-parity-plan.md S2, S7, S27): the one shortcut table, the ⌘1–9 / ⌘/ key rules, the bot order ⌘1–9 counts, and
// Mark as unread's state changes. Pure; the real keys and the real page are exercised by a headless Chrome run (see the P2 note
// in the plan).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { BotInfo } from "../../web/src/api.ts";
import { infoPaneShortcut } from "../../web/src/info-pane.ts";
import { paletteBots, paletteShortcut } from "../../web/src/palette.ts";
import { railShortcut } from "../../web/src/rail.ts";
import { shouldClearEmptyUnread } from "../../web/src/seen-report.ts";
import { settingsShortcut } from "../../web/src/settings.ts";
import {
	browserPaneShortcut,
	chordOf,
	keyCaps,
	SHORTCUTS,
	type ShortcutKey,
	shortcutAction,
	shortcutBots,
} from "../../web/src/shortcuts.ts";
import { isUnread, markSeen, menuItems, type Seen } from "../../web/src/sidebar.ts";
import { canMarkUnread, markUnread } from "../../web/src/unread.ts";
import { applySeenOverlay, EMPTY_OPTIMISTIC, pruneOptimistic } from "../../web/src/useSeenSync.ts";

const BOT: BotInfo = {
	slug: "x",
	name: "X",
	role: "r",
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "",
	hosts: [],
	hostsSource: "global",
	sandboxed: true,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	primary: false,
};
// The fixtures keep the old shape: the bot with the address "pi" holds the primary role unless a test says otherwise.
const bot = (extra: Partial<BotInfo>): BotInfo => ({
	...BOT,
	primary: extra.slug === "pi",
	...extra,
});

const key = (extra: Partial<ShortcutKey>): ShortcutKey => ({
	key: "",
	metaKey: true,
	ctrlKey: false,
	altKey: false,
	shiftKey: false,
	defaultPrevented: false,
	...extra,
});
const free = { overlayOpen: false };

test("⌘/ opens the shortcuts, ⌘1–9 pick the n-th bot: ⌘ or Ctrl alone, from anywhere (the composer included)", () => {
	assert.deepEqual(shortcutAction(key({ key: "/" }), free), { kind: "help" });
	assert.deepEqual(shortcutAction(key({ key: "/", metaKey: false, ctrlKey: true }), free), {
		kind: "help",
	});
	assert.deepEqual(shortcutAction(key({ key: "2" }), free), { kind: "bot", index: 1 });
	assert.deepEqual(shortcutAction(key({ key: "9", metaKey: false, ctrlKey: true }), free), {
		kind: "bot",
		index: 8,
	});
	assert.equal(shortcutAction(key({ key: "0" }), free), undefined, "⌘0 is not one of them");
});

test("a plain '/' or digit (no ⌘, no Ctrl) is never a shortcut: typing in the composer is untouched", () => {
	for (const k of ["/", "1", "2", "9"])
		assert.equal(shortcutAction(key({ key: k, metaKey: false }), free), undefined, k);
});

test("not with another modifier, both ⌘ and Ctrl, an IME composition, a handled key, a menu or dialog, or the group chat form's digits", () => {
	// AZERTY: ⌘ + the "1" key reports key "&", code "Digit1" — the physical key counts.
	assert.deepEqual(shortcutAction(key({ key: "&", code: "Digit1" }), free), {
		kind: "bot",
		index: 0,
	});
	assert.equal(shortcutAction(key({ key: "&", code: "Digit0" }), free), undefined);
	assert.equal(shortcutAction(key({ key: "2", shiftKey: true }), free), undefined);
	assert.equal(shortcutAction(key({ key: "2", altKey: true }), free), undefined);
	assert.equal(shortcutAction(key({ key: "/", ctrlKey: true }), free), undefined, "both");
	assert.equal(shortcutAction(key({ key: "2", isComposing: true }), free), undefined);
	assert.equal(shortcutAction(key({ key: "/", defaultPrevented: true }), free), undefined);
	assert.equal(shortcutAction(key({ key: "2" }), { overlayOpen: true }), undefined);
	assert.equal(shortcutAction(key({ key: "/" }), { overlayOpen: true }), undefined);
	assert.equal(shortcutAction(key({ key: "2" }), { overlayOpen: false, blocked: true }), undefined);
	assert.deepEqual(shortcutAction(key({ key: "/" }), { overlayOpen: false, blocked: true }), {
		kind: "help",
	});
});

test("⌘1–9 count the bots in the order the sidebar shows them: main bot, pinned, then the list, all in position order; hidden bots and group chats are not counted", () => {
	const bots = [
		bot({ slug: "ada", name: "Ada", position: 2 }),
		bot({ slug: "hid", name: "Hid", hidden: true, position: 6 }),
		bot({ slug: "late", name: "Late", pinned: true, pinnedAt: 30, position: 1 }),
		bot({ slug: "rex", name: "Rex", failed: true, position: 5 }),
		bot({ slug: "pi", name: "Pi", position: null }),
		bot({ slug: "early", name: "Early", pinned: true, pinnedAt: 10, position: 0 }),
		bot({ slug: "work", name: "Work", busy: true, position: 3 }),
	];
	assert.deepEqual(
		shortcutBots(bots).map((b) => b.slug),
		["pi", "early", "late", "ada", "work", "rex"],
	);
	// It is the palette's bot order without the hidden tail.
	assert.deepEqual(
		shortcutBots(bots).map((b) => b.slug),
		paletteBots(bots)
			.filter((b) => !b.hidden)
			.map((b) => b.slug),
	);
	// Working or waiting moves nothing (the sections are gone).
	assert.deepEqual(
		shortcutBots(bots, (b) => b.slug === "ada", new Set(["rex"])).map((b) => b.slug),
		["pi", "early", "late", "ada", "work", "rex"],
	);
});

test("the table matches the handlers: every row's chord is taken by the handler of that row, on a Mac and elsewhere", () => {
	for (const mac of [true, false]) {
		for (const shortcut of SHORTCUTS) {
			const chord = chordOf(shortcut, mac);
			const event = {
				key: chord.key,
				metaKey: mac,
				ctrlKey: !mac,
				altKey: chord.alt === true,
				shiftKey: chord.shift === true,
				defaultPrevented: false,
				target: null,
			};
			const where = `${shortcut.id} (${mac ? "mac" : "other"})`;
			switch (shortcut.id) {
				case "search":
					assert.ok(paletteShortcut(event, free), where);
					break;
				case "rail":
					assert.ok(railShortcut(event, free), where);
					break;
				case "settings":
					assert.equal(
						settingsShortcut(event, { inSettings: false, overlayOpen: false }),
						"open",
						where,
					);
					break;
				case "info":
					assert.ok(infoPaneShortcut(event, { ...free, workspace: true, mac }), where);
					break;
				case "browser":
					assert.ok(browserPaneShortcut(event, { ...free, workspace: true, mac }), where);
					break;
				case "help":
					assert.deepEqual(shortcutAction(event, free), { kind: "help" }, where);
					break;
				case "bot":
					assert.deepEqual(shortcutAction(event, free), { kind: "bot", index: 0 }, where);
					break;
				default:
					assert.fail(`no handler is checked for ${shortcut.id}`);
			}
		}
	}
});

test("the table lists each shortcut once, never ⌘N (browsers keep it), and shows ⌘ on a Mac and Ctrl elsewhere", () => {
	assert.deepEqual(
		SHORTCUTS.map((s) => s.id),
		["search", "bot", "rail", "info", "browser", "settings", "help"],
	);
	assert.equal(new Set(SHORTCUTS.map((s) => s.id)).size, SHORTCUTS.length);
	assert.ok(!SHORTCUTS.some((s) => chordOf(s, true).key === "n" || chordOf(s, false).key === "n"));
	const row = (id: string) => {
		const found = SHORTCUTS.find((s) => s.id === id);
		if (!found) throw new Error(id);
		return found;
	};
	assert.deepEqual(keyCaps(row("search"), true), ["⌘", "K"]);
	assert.deepEqual(keyCaps(row("search"), false), ["Ctrl", "K"]);
	assert.deepEqual(keyCaps(row("bot"), true), ["⌘", "1–9"]);
	assert.deepEqual(keyCaps(row("info"), true), ["⌘", "⇧", "I"]);
	assert.deepEqual(keyCaps(row("info"), false), ["Ctrl", "Alt", "I"]);
	assert.deepEqual(keyCaps(row("browser"), true), ["⌘", "⌥", "B"]);
	assert.deepEqual(keyCaps(row("browser"), false), ["Ctrl", "Alt", "B"]);
	assert.deepEqual(keyCaps(row("help"), false), ["Ctrl", "/"]);
	// macOS Option+B reports key "∫" with code "KeyB".
	assert.equal(
		browserPaneShortcut(key({ key: "∫", code: "KeyB", altKey: true }), {
			overlayOpen: false,
			workspace: true,
			mac: true,
		}),
		true,
	);
	assert.equal(
		browserPaneShortcut(key({ key: "b", altKey: true }), {
			overlayOpen: false,
			workspace: false,
			mac: true,
		}),
		false,
	);
});

test("the app's own key handler reads the table's matcher and the dialog lists the table (source wiring)", () => {
	const src = (name: string) =>
		readFileSync(path.join(import.meta.dirname, "../../web/src", name), "utf8");
	assert.match(src("useKeyboardShortcuts.ts"), /shortcutAction\(event,/);
	assert.match(src("ShortcutsDialog.tsx"), /SHORTCUTS\.map/);
});

test("Mark as unread: the sidebar's indicator shows, and opening the chat clears it", () => {
	const ada = bot({ slug: "ada", lastActivityAt: 5000 });
	const seen: Seen = { ada: 5000, pi: 5000 };
	assert.equal(isUnread(ada, seen, "pi", false), false, "read");
	const marked = markUnread(seen, ada);
	assert.notEqual(marked, seen, "a new record");
	assert.equal(seen.ada, 5000, "the old record is not changed");
	assert.equal(isUnread(ada, marked, "pi", false), true, "the dot shows");
	assert.equal(markUnread(marked, ada), marked, "marking twice changes nothing");
	// Another bot's chat open: still unread. The bot's own chat open: read again.
	assert.equal(isUnread(ada, markSeen(marked, [ada], "pi"), "pi", false), true);
	const opened = markSeen(marked, [ada], "ada");
	assert.equal(opened.ada, 5000);
	assert.equal(isUnread(ada, opened, "pi", false), false, "opening the chat cleared it");
	// New activity after a mark keeps it unread; a bot never seen is marked too.
	assert.equal(isUnread(bot({ slug: "ada", lastActivityAt: 6000 }), marked, "pi", false), true);
	assert.equal(
		isUnread(
			bot({ slug: "new", lastActivityAt: 0 }),
			markUnread({}, bot({ slug: "new", lastActivityAt: 0 })),
			"pi",
			false,
		),
		true,
	);
});

test("shouldClearEmptyUnread requires loaded, empty, markedUnread, visible, focused, and not yet cleared", () => {
	const base = {
		target: "scout",
		loaded: true,
		newest: 0,
		markedUnread: true,
		visible: true,
		focused: true,
		cleared: false,
	};
	assert.equal(shouldClearEmptyUnread(base), true);
	assert.equal(shouldClearEmptyUnread({ ...base, loaded: false }), false);
	assert.equal(shouldClearEmptyUnread({ ...base, newest: 3 }), false);
	assert.equal(shouldClearEmptyUnread({ ...base, markedUnread: false }), false);
	assert.equal(shouldClearEmptyUnread({ ...base, visible: false }), false);
	assert.equal(shouldClearEmptyUnread({ ...base, focused: false }), false);
	assert.equal(shouldClearEmptyUnread({ ...base, cleared: true }), false);
	assert.equal(shouldClearEmptyUnread({ ...base, target: undefined }), false);
});

test("applySeenOverlay and pruneOptimistic guard optimistic unread against stale in-flight polls", () => {
	const list = [bot({ slug: "ada", lastActivityAt: 1000, seenEntryId: 5 })];
	assert.equal(
		applySeenOverlay(list, (b) => b.slug, EMPTY_OPTIMISTIC),
		list,
	);

	const pending = {
		ada: { seen: 6, unread: true, pending: true, afterPollId: 10, opId: 1 },
	};
	const overlaid = applySeenOverlay(list, (b) => b.slug, pending);
	assert.equal(overlaid?.[0]?.seenEntryId, 6);
	assert.equal(overlaid?.[0]?.markedUnread, true);
	assert.equal(
		pruneOptimistic(pending, "bot", [{ key: "ada", seenEntryId: 5 }], 11),
		pending,
		"pending entry survives newer poll until POST settles",
	);

	const settled = {
		ada: { seen: 6, unread: true, pending: false, afterPollId: 10, opId: 1 },
	};
	assert.equal(
		pruneOptimistic(settled, "bot", [{ key: "ada", seenEntryId: 5 }], 10),
		settled,
		"poll started before settle cannot clobber optimistic unread",
	);
	const unreadPrunedKeepSeen = pruneOptimistic(
		settled,
		"bot",
		[{ key: "ada", seenEntryId: 5 }],
		11,
	);
	assert.deepEqual(
		{ ...unreadPrunedKeepSeen.ada },
		{ seen: 6 },
		"seen survives when unread is pruned independently",
	);
	const afterNewPoll = pruneOptimistic(settled, "bot", [{ key: "ada", seenEntryId: 6 }], 11);
	assert.equal(afterNewPoll.ada, undefined, "server caught up and newer poll clears entry");

	const afterDelete = pruneOptimistic(pending, "bot", [], 10);
	assert.equal(afterDelete.ada, undefined, "deleted bot drops all optimistic entries");

	const ctor = [bot({ slug: "constructor", lastActivityAt: 1000, seenEntryId: 2 })];
	assert.equal(
		applySeenOverlay(ctor, (b) => b.slug, {}),
		ctor,
		"prototype keys on plain records must not affect overlay",
	);
});

test("Mark as unread is in every bot's menu but the open chat's, after Settings…", () => {
	const labels = (group: Parameters<typeof menuItems>[0], markable: boolean) =>
		menuItems(group, "Scout", false, markable).map((i) => i.label);
	assert.deepEqual(labels("primary", true), [
		"Rename",
		"Settings…",
		"Mark as unread",
		"Replace with a different bot",
	]);
	assert.deepEqual(labels("shown", true), [
		"Rename",
		"Settings…",
		"Mark as unread",
		"Pin",
		"Hide from sidebar",
		"Delete",
	]);
	assert.deepEqual(labels("pinned", true).slice(0, 3), ["Rename", "Settings…", "Mark as unread"]);
	assert.deepEqual(labels("hidden", true), [
		"Rename",
		"Settings…",
		"Mark as unread",
		"Show in sidebar",
		"Delete",
	]);
	assert.ok(!labels("shown", false).includes("Mark as unread"));
	assert.equal(canMarkUnread("ada", "pi"), true);
	assert.equal(canMarkUnread("pi", "pi"), false);
});
