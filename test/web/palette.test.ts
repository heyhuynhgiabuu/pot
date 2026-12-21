// The ⌘K palette's pure half (web/src/palette.ts, docs/grok-parity-plan.md §4 decision 5, §5 P1c, docs/design.md §3; Grok Bot
// S7/S38): the accent- and case-insensitive filter, the groups (every bot, then the actions), the flat order the arrow keys
// walk, the keys, and the shortcut. Node has no DOM and there is no browser here: the view is checked server-rendered in
// test/web/design.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { BotInfo } from "../../web/src/api.ts";
import {
	fold,
	paletteActions,
	paletteBots,
	paletteGroups,
	paletteKey,
	paletteOptions,
	paletteShortcut,
} from "../../web/src/palette.ts";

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

/** The main bot, two pinned ones (in pin order), a shown one, a failed one, and a hidden one. */
const BOTS = [
	bot({ slug: "pi", name: "Pi", preview: "Here is the answer" }),
	bot({ slug: "late", name: "Late", pinned: true, pinnedAt: 30, position: 1 }),
	bot({ slug: "early", name: "Early", pinned: true, pinnedAt: 10, position: 0 }),
	bot({ slug: "ada", name: "Ada", position: 3, preview: "Ready when you are" }),
	bot({ slug: "rex", name: "Rex", failed: true, position: 2, preview: "old answer" }),
	bot({ slug: "hid", name: "Hid", hidden: true, position: 4, preview: "quiet" }),
];

const names = (items: readonly { kind: string; name?: string; label?: string }[]): string[] =>
	items.map((item) => (item.kind === "bot" ? (item.name ?? "") : (item.label ?? "")));

test("palette filter: case and accents do not matter — Vietnamese included — so 'khoi' finds Khôi and 'cafe' finds Café", () => {
	assert.equal(fold("Khôi"), "khoi");
	assert.equal(fold("Đà Nẵng"), "da nang");
	assert.equal(fold("Café"), "cafe");
	assert.equal(fold("  SCOUT  "), "  scout  ", "fold does not trim: the caller does");
	assert.equal(fold(""), "");
	// A name that only differs in accents or case still matches.
	const bots = [bot({ slug: "khoi", name: "Khôi" }), bot({ slug: "cafe", name: "Café" })];
	assert.deepEqual(
		names(paletteGroups(bots, "khoi")[0]?.items ?? []),
		["Khôi"],
		"no accents typed, accented name found",
	);
	assert.deepEqual(
		names(paletteGroups(bots, "CAFÉ")[0]?.items ?? []),
		["Café"],
		"accents typed, any case",
	);
	assert.deepEqual(names(paletteGroups(bots, "  kh ")[0]?.items ?? []), ["Khôi"], "trimmed");
});

test("palette bots: the main bot first, then the pinned, then the rest, then the hidden ones — each by position (the failed Rex is not floated; the array lists Ada first)", () => {
	assert.deepEqual(
		paletteBots(BOTS).map((entry) => entry.slug),
		["pi", "early", "late", "rex", "ada", "hid"],
		"the sidebar's order, hidden bots included",
	);
	assert.deepEqual(paletteBots([]), []);
});

test("palette groups: Bots (every bot, the hidden one marked) then Actions (New bot, Settings, each page, each bot's page)", () => {
	const groups = paletteGroups(BOTS, "");
	assert.deepEqual(
		groups.map((group) => group.label),
		["Bots", "Actions"],
	);
	const bots = groups[0]?.items ?? [];
	assert.deepEqual(names(bots), ["Pi", "Early", "Late", "Rex", "Ada", "Hid"]);
	const first = bots[0];
	assert.deepEqual(
		first,
		{
			kind: "bot",
			slug: "pi",
			name: "Pi",
			role: "r",
			sentence: "Here is the answer",
			hidden: false,
		},
		"a row carries the name and the row's sentence",
	);
	assert.deepEqual(
		bots.map((item) => item.kind === "bot" && item.hidden),
		[false, false, false, false, false, true],
		"only the hidden bot is marked",
	);
	assert.deepEqual(names(groups[1]?.items ?? []), [
		"New bot",
		"Settings",
		"General",
		"Computer",
		"Permissions",
		"Vault",
		"Usage",
		"AI accounts",
		"Keyboard shortcuts",
		"Pi settings",
		"Early settings",
		"Late settings",
		"Rex settings",
		"Ada settings",
		"Hid settings",
	]);
	const settingsPages = (groups[1]?.items ?? []).filter(
		(item) =>
			item.kind === "action" && item.action.kind === "settings" && item.label !== "Settings",
	);
	assert.deepEqual(
		settingsPages.map((item) =>
			item.kind === "action" && item.action.kind === "settings"
				? [item.label, item.icon, item.action.place.page]
				: [],
		),
		[
			["General", "settings", "general"],
			["Computer", "monitor", "computer"],
			["Permissions", "shield", "permissions"],
			["Vault", "lock", "vault"],
			["Usage", "usage", "usage"],
			["AI accounts", "sparkle", "models"],
			["Pi settings", "bot", "bot"],
			["Early settings", "bot", "bot"],
			["Late settings", "bot", "bot"],
			["Rex settings", "bot", "bot"],
			["Ada settings", "bot", "bot"],
			["Hid settings", "bot", "bot"],
		],
	);
	const topPageIcons = settingsPages
		.filter(
			(item) =>
				item.kind === "action" &&
				item.action.kind === "settings" &&
				item.action.place.page !== "bot",
		)
		.map((item) => (item.kind === "action" ? item.icon : ""));
	assert.equal(new Set(topPageIcons).size, 6, "every Settings page has a distinct icon in ⌘K");
	assert.deepEqual(paletteActions(BOTS)[0], {
		kind: "action",
		label: "New bot",
		icon: "plus",
		action: { kind: "new-bot" },
	});
	const actionOf = (at: number) => {
		const item = paletteActions(BOTS)[at];
		return item?.kind === "action" ? item.action : undefined;
	};
	assert.deepEqual(actionOf(1), { kind: "settings", place: { page: "index" } });
	assert.deepEqual(
		actionOf(paletteActions(BOTS).length - 1),
		{ kind: "settings", place: { page: "bot", slug: "hid" } },
		"a hidden bot still has a page",
	);
});

test("palette filter: a bot by name, an action by label; a group with no match is left out; nothing matching gives no rows", () => {
	const botsOnly = paletteGroups(BOTS, "rex");
	assert.deepEqual(
		botsOnly.map((group) => group.label),
		["Bots", "Actions"],
		"Rex is a bot and has a settings row",
	);
	assert.deepEqual(names(botsOnly[0]?.items ?? []), ["Rex"]);
	assert.deepEqual(names(botsOnly[1]?.items ?? []), ["Rex settings"]);

	const actionsOnly = paletteGroups(BOTS, "perm");
	assert.deepEqual(
		actionsOnly.map((group) => group.label),
		["Actions"],
		"no bot matches: the Bots group is not drawn",
	);
	assert.deepEqual(names(actionsOnly[0]?.items ?? []), ["Permissions"]);

	assert.deepEqual(names(paletteGroups(BOTS, "computer")[0]?.items ?? []), ["Computer"]);
	assert.deepEqual(names(paletteGroups(BOTS, "vault")[0]?.items ?? []), ["Vault"]);
	assert.deepEqual(names(paletteGroups(BOTS, "ai accounts")[0]?.items ?? []), ["AI accounts"]);

	assert.deepEqual(paletteGroups(BOTS, "zzz"), [], "no results at all");
	assert.deepEqual(paletteOptions([]), []);
	assert.equal(paletteGroups([], "").length, 1, "no bots: the actions are still offered");
	assert.deepEqual(
		paletteGroups([], "").map((group) => group.label),
		["Actions"],
	);
});

test("palette rows: one flat list across both groups, the group labels skipped, bots before actions", () => {
	const options = paletteOptions(paletteGroups(BOTS, ""));
	assert.equal(options.length, 6 + 15, "six bots and fifteen actions");
	assert.deepEqual(names(options.slice(0, 6)), ["Pi", "Early", "Late", "Rex", "Ada", "Hid"]);
	assert.deepEqual(names(options.slice(6, 9)), ["New bot", "Settings", "General"]);
});

test("palette keys: ↑/↓ move one row and stop at the ends, Home/End jump across both groups, Enter runs, Esc closes", () => {
	assert.deepEqual(paletteKey("ArrowDown", 0, 5), { kind: "move", active: 1 });
	assert.deepEqual(
		paletteKey("ArrowDown", 4, 5),
		{ kind: "move", active: 4 },
		"stops at the last row",
	);
	assert.deepEqual(paletteKey("ArrowUp", 3, 5), { kind: "move", active: 2 });
	assert.deepEqual(
		paletteKey("ArrowUp", 0, 5),
		{ kind: "move", active: 0 },
		"stops at the first row",
	);
	assert.deepEqual(paletteKey("Home", 3, 5), { kind: "move", active: 0 });
	assert.deepEqual(paletteKey("End", 0, 5), { kind: "move", active: 4 });
	assert.deepEqual(paletteKey("Enter", 2, 5), { kind: "choose" });
	assert.deepEqual(paletteKey("Escape", 2, 5), { kind: "close" });
	for (const other of ["a", "Tab", " ", "PageDown", "ArrowLeft", "K"])
		assert.equal(paletteKey(other, 0, 5), undefined, other);
	assert.deepEqual(
		paletteKey("Escape", 0, 0),
		{ kind: "close" },
		"nothing matches: Esc still closes",
	);
	assert.equal(paletteKey("Enter", 0, 0), undefined, "nothing to run");
	assert.deepEqual(
		paletteKey("ArrowDown", 9, 5),
		{ kind: "move", active: 4 },
		"an index past the end",
	);
});

const key = (extra: Partial<Parameters<typeof paletteShortcut>[0]>) => ({
	key: "k",
	metaKey: false,
	ctrlKey: false,
	altKey: false,
	shiftKey: false,
	defaultPrevented: false,
	...extra,
});

test("⌘K / Ctrl+K opens the palette from anywhere, the composer included; another key, another modifier or a handled event does not", () => {
	assert.equal(paletteShortcut(key({ metaKey: true }), { overlayOpen: false }), true);
	assert.equal(paletteShortcut(key({ ctrlKey: true }), { overlayOpen: false }), true);
	assert.equal(paletteShortcut(key({ metaKey: true, key: "K" }), { overlayOpen: false }), true);
	for (const other of [
		key({ key: "j", metaKey: true }),
		key({}),
		key({ key: ",", metaKey: true }),
		key({ metaKey: true, shiftKey: true }),
		key({ metaKey: true, altKey: true }),
		key({ metaKey: true, ctrlKey: true }),
		key({ metaKey: true, defaultPrevented: true }),
		key({ metaKey: true, isComposing: true }),
	])
		assert.equal(paletteShortcut(other, { overlayOpen: false }), false, JSON.stringify(other));
});

test("⌘K never opens over a menu or another dialog (the palette is an overlay itself, and ⌘B/⌘, stay out of its way)", () => {
	assert.equal(paletteShortcut(key({ metaKey: true }), { overlayOpen: true }), false);
	assert.equal(paletteShortcut(key({ ctrlKey: true }), { overlayOpen: true }), false);
});

test("CommandPalette resets active row in the query event handler without a setter-only effect", () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const src = readFileSync(path.join(root, "web", "src", "CommandPalette.tsx"), "utf8");
	assert.doesNotMatch(src, /useEffect\(\s*\(\)\s*=>\s*setActive\(/);
	assert.doesNotMatch(src, /a new query starts again at the first row/);
	assert.match(
		src,
		/const updateQuery = \(next: string\): void => \{\s*setQuery\(next\);\s*setActive\(0\);/,
	);
	assert.match(src, /onChange=\{\(event\) => updateQuery\(event\.target\.value\)\}/);
});

test("findEntryTarget matches #entry-, merged data-entry-ids, #ask-, and #job-card-; nextEntryJumpStep returns too-far at maxPages", async () => {
	const { findEntryTarget, nextEntryJumpStep } = await import("../../web/src/desk.ts");
	const queried: string[] = [];
	const target = { id: "hit" };
	const hit = findEntryTarget(
		{
			querySelector(sel: string) {
				queried.push(sel);
				return sel.includes("#entry-42") ? target : null;
			},
		},
		{ id: 42 },
	);
	assert.equal(hit, target);
	assert.equal(queried[0], '#entry-42, [data-entry-ids~="42"], #ask-42, #job-card-42');
	assert.deepEqual(
		nextEntryJumpStep({
			nonce: 1,
			loaded: true,
			needsRefetch: false,
			settledNonce: undefined,
			triedLoadNonce: 1,
			found: false,
			loadingOlder: false,
			error: undefined,
			nextBefore: 100,
			pagesLoaded: 20,
			maxPages: 20,
		}),
		{ kind: "too-far" },
	);

	// Whitespace-only edits on a settled or errored query keep the current state (never stick on "loading").
	const { nextMessageSearchState } = await import("../../web/src/palette.ts");
	const doneState = { status: "done" as const, query: "chot", results: [] };
	const errState = { status: "error" as const, query: "chot" };
	assert.equal(nextMessageSearchState(doneState, "chot", "chot ", true), doneState);
	assert.equal(nextMessageSearchState(doneState, "chot ", "  chot", true), doneState);
	assert.equal(nextMessageSearchState(errState, "chot", "chot ", true), errState);
	assert.deepEqual(nextMessageSearchState(doneState, "chot", "chot gia", true), {
		status: "loading",
		query: "chot gia",
	});
	assert.deepEqual(nextMessageSearchState(doneState, "chot", "c", true), { status: "idle" });
	assert.deepEqual(nextMessageSearchState(doneState, "chot", "chot", false), { status: "idle" });

	// Verify wiring: effect depends on hasMessageSearch, Modal honours skipRestoreFocus, and RoomChat passes log.needsRefetch.
	const root = path.resolve(import.meta.dirname, "../..");
	const paletteSrc = readFileSync(path.join(root, "web", "src", "CommandPalette.tsx"), "utf8");
	assert.match(paletteSrc, /\[trimmedQuery, hasMessageSearch\]/);
	assert.match(paletteSrc, /skipRestoreFocus=\{skipRestoreFocus\}/);
	assert.match(paletteSrc, /hit\.kind === "bot" && item\.hit\.authorKind === "bot" \? null/);
	const modalSrc = readFileSync(path.join(root, "web", "src", "Modal.tsx"), "utf8");
	assert.match(modalSrc, /if \(!skipRestore\.current\?\.current\) restoreFocus\(opener\.current\)/);
	const roomHookSrc = readFileSync(path.join(root, "web", "src", "useRoomOpenCard.ts"), "utf8");
	assert.match(roomHookSrc, /needsRefetch,\s*settledNonce:/);
	const roomChatSrc = readFileSync(path.join(root, "web", "src", "RoomChat.tsx"), "utf8");
	assert.match(roomChatSrc, /needsRefetch: log\.needsRefetch,/);
});
