// M2.6 bot menu, the web side: the sidebar layout (main bot, Pinned, status sections, Hidden), the menu's items per bot
// kind, and what the views render (roles, names, the "⋯" button). Views are server-rendered through esbuild like
// test/web/design.test.ts. Node has no DOM here: the interaction (arrow keys, Esc, focus return, outside click, right-click,
// ContextMenu / Shift+F10) is checked as source text only — see the last tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotInfo } from "../../web/src/api.ts";
import { clampMenuPosition, menuViewport } from "../../web/src/menu-root.ts";
import { NAME_MAX, NAME_TAKEN, nameProblem } from "../../web/src/newbot.ts";
import {
	focusAfterChange,
	hiddenStatus,
	layout,
	type Moves,
	menuItems,
	movesOf,
	positionsOf,
	scrollClosesMenu,
	withMove,
	withPositions,
} from "../../web/src/sidebar.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");

const PLAIN: BotInfo = {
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
const botOf = (extra: Partial<BotInfo>): BotInfo => ({
	...PLAIN,
	primary: extra.slug === "pi",
	...extra,
});
const slugs = (list: readonly BotInfo[]) => list.map((bot) => bot.slug);

// ───────────────────────────── logic ─────────────────────────────

test("layout: the main bot on top, then Pinned, then the list, then Hidden — each in the server's position order, whatever the array order", () => {
	// The response array is creation order; `position` is the manual order (null = no stored position: the fallback).
	const bots = [
		botOf({ slug: "a", position: 5 }),
		botOf({ slug: "late", pinned: true, pinnedAt: 30, position: 1 }),
		botOf({ slug: "pi", name: "Pi", position: null }),
		botOf({ slug: "early", pinned: true, pinnedAt: 10, position: 3 }),
		botOf({ slug: "b", failed: true, position: 0 }),
		botOf({ slug: "c", busy: true, pinned: true, pinnedAt: 5, position: 2 }),
		botOf({ slug: "gone", hidden: true, failed: true, position: 6 }),
		botOf({ slug: "both", hidden: true, pinned: true, pinnedAt: 1, position: 4 }),
	];
	const result = layout(bots);
	assert.equal(result.primary?.slug, "pi");
	assert.deepEqual(slugs(result.pinned), ["late", "c", "early"], "pin dates no longer decide");
	assert.deepEqual(
		slugs(result.list),
		["b", "a"],
		"one flat list: a failed bot is not floated, a pinned working bot stays in Pinned",
	);
	assert.deepEqual(
		slugs(result.hidden),
		["both", "gone"],
		"hidden wins over pinned; it follows the order",
	);
	// Busy and waiting do not move a row.
	assert.deepEqual(slugs(layout(bots, (bot) => bot.slug === "a", new Set(["a"])).list), ["b", "a"]);
	// No positions (an older server): the fallback — pinned by pin date, unpinned in list order.
	const bare = [
		botOf({ slug: "old" }),
		botOf({ slug: "p2", pinned: true, pinnedAt: 20 }),
		botOf({ slug: "mid" }),
		botOf({ slug: "p1", pinned: true, pinnedAt: 10 }),
		botOf({ slug: "new" }),
	];
	assert.deepEqual(slugs(layout(bare).pinned), ["p1", "p2"]);
	assert.deepEqual(slugs(layout(bare).list), ["old", "mid", "new"]);
	// A position wins over the fallback; positionless bots come after.
	assert.deepEqual(slugs(layout([botOf({ slug: "x" }), botOf({ slug: "y", position: 9 })]).list), [
		"y",
		"x",
	]);
	// Nothing pinned or hidden: no empty groups. Flags on the main bot are ignored (it is always on top).
	const plain = layout([botOf({ slug: "pi", pinned: true, hidden: true }), botOf({ slug: "q" })]);
	assert.equal(plain.primary?.slug, "pi");
	assert.deepEqual(plain.pinned, []);
	assert.deepEqual(plain.hidden, []);
	assert.deepEqual(layout([]), { primary: undefined, pinned: [], list: [], hidden: [] });
});

test("movesOf: the neighbour above/below in the same group; none across groups, for the main bot or hidden bots; the ends and a lone bot", () => {
	const bots = [
		botOf({ slug: "pi", position: null }),
		botOf({ slug: "p1", pinned: true, pinnedAt: 1, position: 0 }),
		botOf({ slug: "p2", pinned: true, pinnedAt: 2, position: 1 }),
		botOf({ slug: "a", position: 2 }),
		botOf({ slug: "h", hidden: true, position: 3 }),
		botOf({ slug: "b", position: 4 }),
		botOf({ slug: "c", position: 5 }),
	];
	const shape = layout(bots);
	assert.deepEqual(
		movesOf(shape, "p1"),
		{ forward: { before: null, pinned: true } },
		"top of Pinned",
	);
	assert.deepEqual(
		movesOf(shape, "p2"),
		{ back: { before: "p1", pinned: true } },
		"bottom of Pinned: not into the list",
	);
	assert.deepEqual(
		movesOf(shape, "a"),
		{ forward: { before: "c", pinned: false } },
		"top of the list: not into Pinned; hidden is skipped",
	);
	assert.deepEqual(movesOf(shape, "b"), {
		back: { before: "a", pinned: false },
		forward: { before: null, pinned: false },
	});
	assert.deepEqual(movesOf(shape, "c"), { back: { before: "b", pinned: false } });
	assert.deepEqual(movesOf(shape, "pi"), {});
	assert.deepEqual(movesOf(shape, "h"), {});
	assert.deepEqual(movesOf(shape, "nobody"), {});
	assert.deepEqual(
		movesOf(layout([botOf({ slug: "pi" }), botOf({ slug: "solo", position: 0 })]), "solo"),
		{},
	);
	// Moving down past the neighbour names the bot after it.
	const four = layout(["a", "b", "c", "d"].map((slug, position) => botOf({ slug, position })));
	assert.deepEqual(movesOf(four, "a").forward, { before: "c", pinned: false });
	assert.deepEqual(movesOf(four, "c").forward, { before: null, pinned: false });
});

test("menu items: Move up / Move down follow Pin; Move left / Move right on a tile; only the moves that exist", () => {
	const labels = (group: Parameters<typeof menuItems>[0], moves: Moves) =>
		menuItems(group, "Scout", false, false, moves).map((item) => item.label);
	const both: Moves = {
		back: { before: "x", pinned: false },
		forward: { before: null, pinned: false },
	};
	assert.deepEqual(labels("shown", both), [
		"Rename",
		"Settings…",
		"Pin",
		"Move up",
		"Move down",
		"Hide from sidebar",
		"Delete",
	]);
	assert.deepEqual(labels("pinned", both), [
		"Rename",
		"Settings…",
		"Unpin",
		"Move left",
		"Move right",
		"Hide from sidebar",
		"Delete",
	]);
	assert.deepEqual(labels("shown", { forward: both.forward }), [
		"Rename",
		"Settings…",
		"Pin",
		"Move down",
		"Hide from sidebar",
		"Delete",
	]);
	assert.deepEqual(labels("shown", {}), [
		"Rename",
		"Settings…",
		"Pin",
		"Hide from sidebar",
		"Delete",
	]);
	// Never on the main bot or a hidden bot, whatever is passed.
	assert.deepEqual(labels("primary", both), [
		"Rename",
		"Settings…",
		"Replace with a different bot",
	]);
	assert.deepEqual(labels("hidden", both), ["Rename", "Settings…", "Show in sidebar", "Delete"]);
});

test("withMove: the optimistic list moves the row at once, inside its group; positions are renumbered; the array order stays", () => {
	const bots = [
		botOf({ slug: "pi", position: null }),
		botOf({ slug: "a", position: 0 }),
		botOf({ slug: "p", pinned: true, pinnedAt: 1, position: 1 }),
		botOf({ slug: "h", hidden: true, position: 2 }),
		botOf({ slug: "b", position: 3 }),
		botOf({ slug: "c", position: 4 }),
	];
	// Up: in front of the neighbour.
	const up = withMove(bots, "c", "b");
	assert.deepEqual(slugs(up), slugs(bots), "the array order is untouched");
	assert.deepEqual(slugs(layout(up).list), ["a", "c", "b"]);
	// Down to the end of the group: before null, after the last unpinned shown bot (the hidden one keeps its place).
	assert.deepEqual(slugs(layout(withMove(bots, "a", null)).list), ["b", "c", "a"]);
	assert.deepEqual(slugs(layout(withMove(bots, "a", "c")).list), ["b", "a", "c"]);
	assert.equal(up.find((bot) => bot.slug === "pi")?.position, null, "the main bot has none");
	assert.deepEqual(
		positionsOf(up),
		new Map([
			["a", 0],
			["p", 1],
			["h", 2],
			["c", 3],
			["b", 4],
		]),
	);
	// An unknown bot changes nothing. A bot with no position gets one (everything is renumbered).
	assert.deepEqual(withMove(bots, "ghost", null), bots);
	const bare = withMove([botOf({ slug: "x" }), botOf({ slug: "y" })], "y", null);
	assert.deepEqual(
		positionsOf(bare),
		new Map([
			["x", 0],
			["y", 1],
		]),
	);
	// withPositions: a stale list gets the optimistic positions back, others stay.
	const stale = bots.map((bot) => ({ ...bot }));
	assert.deepEqual(slugs(layout(withPositions(stale, positionsOf(up))).list), ["a", "c", "b"]);
	assert.deepEqual(withPositions(stale, new Map()), stale);
});

test("menu items: every bot Rename and Settings…; the main bot only adds Replace with a different bot (last); others Pin/Unpin, Hide from sidebar, then a separated danger Delete; hidden ones Show in sidebar", () => {
	const labels = (group: Parameters<typeof menuItems>[0], working = false) =>
		menuItems(group, "Scout", working).map((item) => item.label);
	assert.deepEqual(labels("primary"), ["Rename", "Settings…", "Replace with a different bot"]);
	assert.deepEqual(labels("shown"), ["Rename", "Settings…", "Pin", "Hide from sidebar", "Delete"]);
	assert.deepEqual(labels("pinned"), [
		"Rename",
		"Settings…",
		"Unpin",
		"Hide from sidebar",
		"Delete",
	]);
	assert.deepEqual(labels("hidden"), ["Rename", "Settings…", "Show in sidebar", "Delete"]);
	assert.deepEqual(
		menuItems("shown", "Scout", false).map((item) => item.action),
		["rename", "settings", "pin", "hide", "delete"],
	);
	const remove = menuItems("shown", "Scout", false).at(-1);
	assert.deepEqual(remove, { action: "delete", label: "Delete", danger: true, separated: true });
	assert.equal(menuItems("shown", "Scout", false).filter((item) => item.separated).length, 1);
	// A working bot cannot be deleted: the item stays, disabled, with the reason in plain words.
	assert.deepEqual(menuItems("shown", "Scout", true).at(-1), {
		...remove,
		disabled: true,
		reason: "Stop Scout first.",
	});
	assert.equal(
		menuItems("primary", "Pi", true).some((item) => item.disabled),
		false,
	);
});

test("name rules (Rename and New bot): trimmed, 1–120 characters, not another bot's name", () => {
	assert.equal(nameProblem("Quill", ["Scribe"]), undefined);
	assert.equal(nameProblem("  Quill  ", ["Scribe"]), undefined);
	assert.equal(nameProblem("", []), "Give it a name.");
	assert.equal(nameProblem("   ", []), "Give it a name.");
	assert.equal(nameProblem("n".repeat(NAME_MAX), []), undefined);
	assert.match(nameProblem("n".repeat(NAME_MAX + 1), []) ?? "", /at most 120 characters/);
	assert.equal(nameProblem(" scribe ", ["Scribe"]), NAME_TAKEN);
	assert.equal(NAME_TAKEN, "Another bot already uses this name.");
});

// ───────────────────────────── server-rendered views ─────────────────────────────

const entry = `
import { renderToString as renderRaw } from "react-dom/server";
import { PrimaryContext as PrimaryAvatarContext } from "./web/src/icons.tsx";
// The app provides the primary's slug to every avatar; these renders stand in for it ("pi" holds the role in the fixtures).
const renderToString = (element) => renderRaw(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, element));
import { createElement } from "react";
import { BotMenu } from "./web/src/BotMenu.tsx";
import { DeleteBotFlow } from "./web/src/DeleteBot.tsx";
import { RenameBotDialog } from "./web/src/RenameBot.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { accountItems, menuItems } from "./web/src/sidebar.ts";

const noop = () => {};
const base = { slug: "pi", name: "Pi", role: "r", busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: [], hostsSource: "global", sandboxed: true, pinned: false, pinnedAt: null, hidden: false };
const bot = (extra) => ({ ...base, primary: (extra.slug ?? "pi") === "pi", ...extra });
export const BOTS = [
	bot({}),
	bot({ slug: "zed", name: "Zed", pinned: true, pinnedAt: 2000 }),
	bot({ slug: "amy", name: "Amy", pinned: true, pinnedAt: 1000 }),
	bot({ slug: "ada", name: "Ada" }),
	bot({ slug: "<b>x", name: "<b>Evil</b>" }),
	bot({ slug: "hid", name: "Hid", hidden: true }),
	bot({ slug: "hid2", name: "", hidden: true }),
];
export function renderSidebar(bots, selected) {
	return renderToString(createElement(Sidebar, { bots: bots ?? BOTS, selected: selected ?? "pi", busyOf: (b) => b.busy, seen: {}, now: 5000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop }));
}
export function renderMenu(group, name, working) {
	return renderToString(createElement(BotMenu, { label: "Options for " + name, items: menuItems(group, name, working), x: 10, y: 10, onClose: noop, onChoose: noop }));
}
export function renderAccountMenu() {
	return renderToString(createElement(BotMenu, { label: "Account", items: accountItems(), x: 10, y: 10, above: true, onClose: noop, onChoose: noop }));
}
export function renderDelete() {
	return renderToString(createElement(DeleteBotFlow, { slug: "scout", name: "Scout", onDeleted: noop, onUnauthorized: noop, onClose: noop }));
}
export function renderRename(target) {
	return renderToString(createElement(RenameBotDialog, { bot: target, bots: BOTS, onClose: noop, onRenamed: noop, onUnauthorized: noop }));
}
`;

type Ssr = {
	renderSidebar(bots?: unknown[], selected?: string): string;
	renderMenu(group: string, name: string, working: boolean): string;
	renderAccountMenu(): string;
	renderDelete(): string;
	renderRename(target: unknown): string;
	BOTS: { slug: string }[];
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-menu-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "menu-entry.ts" },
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

const clean = (html: string) => html.replaceAll("<!-- -->", "");

test("sidebar (SSR): main bot in π Dock, then Pinned in pin order, then More bots list, then collapsed Hidden (N) group; every row and dock slot has a 'More options for <name>' button", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderSidebar());
		const at = (text: string) => {
			const found = html.indexOf(text);
			assert.ok(found >= 0, `${text} is rendered`);
			return found;
		};
		// Order: π Dock opens with Pi's slot, divider, pinned slots (Amy before Zed: pin time), More bots list (Ada, Evil), Hidden.
		assert.ok(at('<div class="pi-dock">') < at('<span class="dock-name">Pi</span>'));
		assert.ok(at('<span class="dock-name">Pi</span>') < at('<span class="pi-dock-divider"'));
		assert.ok(at('<span class="pi-dock-divider"') < at('<span class="dock-name">Amy</span>'));
		assert.ok(at('<span class="dock-name">Amy</span>') < at('<span class="dock-name">Zed</span>'));
		assert.ok(
			at('<span class="dock-name">Zed</span>') < at('<h2 class="section-head">More bots</h2>'),
		);
		assert.ok(
			at('<h2 class="section-head">More bots</h2>') < at('<span class="row-name">Ada</span>'),
		);
		assert.ok(at('<span class="row-name">Ada</span>') < at("<details"));
		assert.match(html, /<ul class="pi-dock-pinned" aria-label="Pinned bots" data-drop="pinned">/);
		assert.equal(
			[...html.matchAll(/<li class="dock-item(?:\s+dock-main)?"(?: data-slug="[^"]*")?>/g)].length,
			3,
			"the main bot's slot, then one per pinned bot",
		);
		assert.doesNotMatch(html, /id="sec-pinned"/);
		assert.doesNotMatch(html, /sec-failed|sec-working/);
		// The flat list has only the shown, unpinned bots; the hidden ones are only in the Hidden group.
		const flat = html.slice(at('<span class="dock-name">Zed</span>'), at("<details"));
		assert.match(flat, /<ul class="rows" aria-label="Bots" data-drop="list">/);
		assert.doesNotMatch(flat.slice(flat.indexOf('<ul class="rows"')), /Hid|Amy|Zed/);
		// Hidden: collapsed (no `open`), a count, its rows; the nameless one shows its slug with a capital.
		const hidden = html.slice(at("<details"));
		assert.doesNotMatch(hidden.slice(0, hidden.indexOf(">")), /\bopen\b/, "collapsed by default");
		assert.match(hidden, /<summary>.*Hidden <span class="count tnum">\(2\)<\/span>/);
		assert.match(hidden, /<span class="row-name">Hid<\/span>/);
		assert.match(hidden, /<span class="row-name">Hid2<\/span>/);
		// Every row and dock slot has a "More options for <name>" button; names are escaped.
		for (const name of ["Pi", "Amy", "Zed", "Ada", "Hid", "Hid2"]) {
			assert.match(
				html,
				new RegExp(
					`<button type="button" class="ghost icon-btn (?:row|dock)-more" aria-label="More options for ${name}" aria-haspopup="menu" aria-expanded="false">`,
				),
				name,
			);
		}
		assert.match(html, /aria-label="More options for &lt;b&gt;Evil&lt;\/b&gt;"/);
		assert.doesNotMatch(html, /<b>Evil/);
		assert.equal(
			[...html.matchAll(/class="ghost icon-btn row-more/g)].length,
			4,
			"four rows (ada, evil and the two hidden ones)",
		);
		assert.equal(
			[...html.matchAll(/class="ghost icon-btn dock-more/g)].length,
			3,
			"three dock slots (pi, amy, zed)",
		);
		assert.doesNotMatch(html, /role="menu"/, "no menu is open until asked for");
		assert.match(
			html,
			/<li class="dock-item dock-main"><button type="button" class="dock-slot selected" aria-current="true">/,
		);
		// Nothing pinned or hidden: the π Dock holds the primary's slot and an empty pinned drop zone, and no Hidden group is drawn.
		const plain = clean(ssr.renderSidebar([ssr.BOTS[0], ssr.BOTS[3]]));
		const dock = plain.slice(
			plain.indexOf('<div class="pi-dock">'),
			plain.indexOf('data-drop="list"'),
		);
		assert.match(dock, /class="dock-slot selected"/);
		assert.doesNotMatch(dock, /data-slug=/);
		assert.doesNotMatch(plain, /<details/);
	});
});

test("menu (SSR): role=menu with a name, menuitem buttons in order, a separator, Delete in the danger colour; the main bot has Rename, Settings… and Replace with a different bot", async () => {
	await withSsr((ssr) => {
		const others = clean(ssr.renderMenu("shown", "Scout", false));
		assert.match(others, /^<div class="menu" role="menu" aria-label="Options for Scout">/);
		const items = [
			...others.matchAll(
				/<button type="button" role="menuitem" tabindex="-1" class="([^"]*)"[^>]*>([^<]*)<\/button>/g,
			),
		].map((match) => [match[2], match[1]]);
		assert.deepEqual(items, [
			["Rename", "menu-item"],
			["Settings…", "menu-item"],
			["Pin", "menu-item"],
			["Hide from sidebar", "menu-item"],
			["Delete", "menu-item danger-item"],
		]);
		assert.equal([...others.matchAll(/<hr class="menu-sep"\/>/g)].length, 1);
		assert.ok(
			others.indexOf("<hr") > others.indexOf("Hide from sidebar") &&
				others.indexOf("<hr") < others.indexOf(">Delete<"),
			"a line above Delete",
		);
		assert.doesNotMatch(others, /aria-disabled/);

		const pinned = clean(ssr.renderMenu("pinned", "Scout", false));
		assert.match(pinned, />Unpin</);
		assert.doesNotMatch(pinned, />Pin</);
		const hidden = clean(ssr.renderMenu("hidden", "Scout", false));
		assert.match(hidden, />Show in sidebar</);
		assert.doesNotMatch(hidden, /Hide from sidebar|>Pin</);

		const primary = clean(ssr.renderMenu("primary", "Pi", false));
		assert.deepEqual(
			[...primary.matchAll(/role="menuitem"[^>]*>([^<]*)</g)].map((m) => m[1]),
			["Rename", "Settings…", "Replace with a different bot"],
		);
		assert.doesNotMatch(primary, /<hr|Delete|Pin|Hide/);

		// Working: Delete is there but not usable, and says why.
		const working = clean(ssr.renderMenu("shown", "Scout", true));
		assert.match(working, /aria-disabled="true" title="Stop Scout first\."[^>]*>Delete</);

		// Plain words, no jargon.
		assert.doesNotMatch(others + pinned + hidden, /\b(slug|conversation|hidden flag|pinnedAt)\b/i);
	});
});

test("Delete from the menu opens the existing confirm dialog (same words, Cancel first, danger Delete)", async () => {
	await withSsr((ssr) => {
		const dialog = clean(ssr.renderDelete());
		// A native confirmation dialog: the modality is the element's, not an attribute.
		assert.match(dialog, /^<dialog class="modal" aria-labelledby="delete-bot-title"/);
		assert.doesNotMatch(dialog, /aria-modal|role="alertdialog"|modal-backdrop/);
		assert.match(dialog, /<h2 id="delete-bot-title">Delete Scout\?<\/h2>/);
		assert.ok(dialog.indexOf(">Cancel<") < dialog.indexOf(">Delete<"));
		assert.match(dialog, /<button type="button" class="danger">Delete<\/button>/);
		// The sidebar menu uses that very flow (not a second copy of the dialog).
		const sidebar = source("Sidebar.tsx");
		assert.match(
			sidebar,
			/import \{ DeleteBotFlow \} from "\.\/DeleteBot\.tsx"|import\("\.\/DeleteBot\.tsx"\)[\s\S]*DeleteBotFlow/,
		);
		assert.match(sidebar, /action === "delete"\) setDeleting\(bot\.slug\)/);
		assert.match(sidebar, /<DeleteBotFlow/);
		assert.match(source("DeleteBot.tsx"), /<DeleteBotFlow/, "About's Delete bot uses it too");
	});
});

test("Rename dialog (SSR): a labelled Name field with the current name, the 120-character cap, Cancel and Save, in plain words", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderRename({ slug: "ada", name: "Ada", role: "r" }));
		assert.match(html, /^<dialog class="modal" aria-labelledby="rename-bot-title">/);
		assert.doesNotMatch(html, /aria-modal|role="dialog"|modal-backdrop/);
		assert.match(html, /<h2 id="rename-bot-title">Rename bot<\/h2>/);
		assert.match(html, /<label for="rename-bot-name">Name<\/label>/);
		assert.match(
			html,
			/<input id="rename-bot-name" value="Ada" maxLength="120"|<input id="rename-bot-name" maxLength="120"[^>]*value="Ada"|value="Ada"[^>]*maxLength="120"/,
		);
		assert.match(html, /class="ghost">Cancel<\/button>/);
		assert.match(html, /<button type="submit" class="primary">Save<\/button>/);
		assert.doesNotMatch(
			html,
			/slug|address|conversation/i,
			"only the name can change, and the dialog says nothing else",
		);
		// A nameless bot starts from the name the sidebar shows.
		assert.match(
			clean(ssr.renderRename({ slug: "newbie", name: "", role: "r" })),
			/value="Newbie"/,
		);
	});
});

// ───────────────────────────── source-text checks (no DOM here) ─────────────────────────────

test("menu behaviour (source text only, not run in a browser): right-click, ContextMenu key and Shift+F10 open it; arrows, Home/End, Esc, Tab and outside click are handled; focus goes back", () => {
	const sidebar = source("Sidebar.tsx");
	assert.match(sidebar, /onContextMenu=\{keys\.onContextMenu\}/, "a row and a tile both");
	// The rail avatar too (user 2026-11-19): collapsed is not mute — right-click opens the same menu, no "⋯" button.
	assert.match(
		sidebar,
		/<li onContextMenu=\{keys\.onContextMenu\} onKeyDown=\{keys\.onKeyDown\} \{\.\.\.hold\}>/,
	);
	assert.match(
		source("useLongPress.ts"),
		/event\.pointerType !== "touch"/,
		"a long press is touch only",
	);
	assert.match(
		sidebar.slice(
			sidebar.indexOf("function RailBot"),
			sidebar.indexOf("function RoomStack") > 0 ? sidebar.indexOf("function RoomStack") : undefined,
		),
		/menuHandlers\(main, props\.onMenu\)/,
	);
	assert.match(
		sidebar,
		/event\.preventDefault\(\);\s*onMenu\(\{ x: event\.clientX, y: event\.clientY \}/,
	);
	assert.match(
		sidebar,
		/event\.key !== "ContextMenu" && !\(event\.shiftKey && event\.key === "F10"\)/,
	);
	assert.match(
		sidebar,
		/aria-label=\{`More options for \$\{name\}`|aria-label=\{tr\("More options for \{name\}", \{ name \}\)\}/,
	);
	assert.match(sidebar, /aria-haspopup="menu"/);
	assert.match(sidebar, /aria-expanded=\{menuOpen\}/);
	assert.match(
		sidebar,
		/menu\.opener\?\.focus\(\);\s*setMenu\(undefined\)/,
		"a choice returns the focus first",
	);
	assert.match(sidebar, /if \(restoreFocus\) menu\.opener\?\.focus\(\)/);

	const menu = source("BotMenu.tsx");
	assert.match(menu, /role="menu"/);
	assert.match(menu, /role="menuitem"/);
	for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "Escape", "Tab"]) {
		assert.match(menu, new RegExp(`"${key}"`), key);
	}
	assert.match(menu, /event\.key === "Escape" \|\| event\.key === "Tab"[\s\S]*onClose\(true\)/);
	assert.match(
		menu,
		/addEventListener\("pointerdown", outside, true\)/,
		"a click elsewhere closes it",
	);
	assert.match(
		menu,
		/closest\(\s*"\.row-more, \.dock-more, \.library-more, \.account-button, \.composer-plus, \.share-btn",\s*\)/,
		"the ⋯ buttons, the account button and the composer's + toggle their own menu",
	);
	assert.match(menu, /\[role="menuitem"\]'\)\?\.focus\(\)/, "the first item takes the focus");
	assert.match(menu, /style\.setProperty\("--menu-x"/);
	assert.match(menu, /createPortal\(/);
	for (const name of [
		"BotMenu.tsx",
		"Sidebar.tsx",
		"useLongPress.ts",
		"useSidebarPreview.ts",
		"useSidebarRefocus.ts",
		"RenameBot.tsx",
	]) {
		assert.doesNotMatch(source(name), /style=\{|innerHTML/, name);
	}

	const rename = source("RenameBot.tsx");
	// The native modal answers Esc (its `cancel` event) and gives the focus back; no hand-built Esc or Tab wrap.
	assert.match(rename, /<Modal labelledBy="rename-bot-title" onClose=\{onClose\}>/);
	assert.doesNotMatch(rename, /trapTab|aria-modal|role="dialog"/, "no hand-built modal left");
	assert.match(rename, /field\.current\?\.focus\(\)/, "the name field takes the focus");
	assert.match(rename, /api\.patchBot\(bot\.slug, \{ name: name\.trim\(\) \}\)/);
});

test("css: the ⋯ button shows on hover, focus and while open, always on touch / narrow screens; the menu is placed by custom properties", () => {
	assert.match(css, /\.row-more \{[^}]*opacity: 0;/);
	assert.match(css, /button\.icon-btn\.dock-more \{[^}]*opacity: 0;/);
	assert.match(
		css,
		/\.row-wrap:hover \.row-more,\s*\.row-wrap:focus-within \.row-more,\s*\.row-wrap\.menu-open \.row-more,\s*\.row-more\.open \{\s*opacity: 1;/,
	);
	assert.match(
		css,
		/\.dock-item:hover button\.icon-btn\.dock-more,\s*\.dock-item:focus-within button\.icon-btn\.dock-more,\s*\.dock-item\.menu-open button\.icon-btn\.dock-more,\s*button\.icon-btn\.dock-more\.open \{\s*opacity: 1;/,
	);
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 767px\) \{\s*\.row-more \{\s*opacity: 1;/,
	);
	assert.match(
		css,
		/\.menu \{[^}]*position: fixed;[^}]*left: var\(--menu-x, 0\);[^}]*top: var\(--menu-y, 0\);/,
	);
	assert.match(css, /\.menu-item\.danger-item \{\s*color: var\(--bad\);/);
});

// ───────────────────────────── review fixes: Hidden group status, focus, scroll, rename alert ─────────────────────────────

test("hiddenStatus: counts hidden bots that wait, work or did not finish, in plain words (a working bot is not also 'failed')", () => {
	const none = hiddenStatus([botOf({ slug: "a" }), botOf({ slug: "b" })]);
	assert.deepEqual(none, { waiting: 0, working: 0, failed: 0, text: "" });
	// A hidden bot with a pending card is not invisible: the group says so.
	const waiting = hiddenStatus([botOf({ slug: "h" })], undefined, new Set(["h"]));
	assert.deepEqual(waiting, { waiting: 1, working: 0, failed: 0, text: "waiting for your OK" });
	assert.equal(hiddenStatus([botOf({ failed: true })]).text, "1 needs attention");
	assert.equal(
		hiddenStatus([botOf({ failed: true }), botOf({ failed: true })]).text,
		"2 need attention",
	);
	assert.equal(hiddenStatus([botOf({ busy: true })]).text, "1 working");
	assert.equal(
		hiddenStatus([botOf({ busy: true, failed: true }), botOf({ failed: true })]).text,
		"1 needs attention, 1 working",
	);
	// The open bot's live busy flag decides, as in the sections.
	assert.equal(hiddenStatus([botOf({ slug: "q" })], (bot) => bot.slug === "q").text, "1 working");
});

test("hidden group (SSR): a mark on the summary when a hidden bot failed or works; open when the open bot is hidden", async () => {
	await withSsr((ssr) => {
		const base = (ssr.BOTS as unknown as BotInfo[]).filter((bot) => !bot.hidden);
		const hiddenOf = (extra: Partial<BotInfo>) =>
			botOf({ slug: "hid", name: "Hid", hidden: true, ...extra });
		const summary = (html: string) => /<summary>.*?<\/summary>/.exec(clean(html))?.[0] ?? "";

		// Nothing to report: no dot, no extra words.
		const calm = summary(ssr.renderSidebar([...base, hiddenOf({})]));
		assert.match(calm, /Hidden <span class="count tnum">\(1\)<\/span>/);
		assert.doesNotMatch(calm, /status-dot|sr-only/);
		// Failed: the ring dot and the words (dot hidden from assistive tech, words visually hidden).
		const failed = summary(ssr.renderSidebar([...base, hiddenOf({ failed: true })]));
		assert.match(failed, /<span class="status-dot failed inline" aria-hidden="true"><\/span>/);
		assert.match(failed, /<span class="sr-only">, 1 needs attention<\/span>/);
		// Working: the green dot.
		const working = summary(ssr.renderSidebar([...base, hiddenOf({ busy: true })]));
		assert.match(working, /status-dot working inline/);
		assert.match(working, /<span class="sr-only">, 1 working<\/span>/);
		// Both.
		const both = summary(
			ssr.renderSidebar([
				...base,
				hiddenOf({ failed: true }),
				hiddenOf({ slug: "h2", name: "H2", busy: true }),
			]),
		);
		assert.match(both, /status-dot failed inline[\s\S]*status-dot working inline/);
		assert.match(both, /, 1 needs attention, 1 working/);

		// Collapsed unless the open bot is hidden.
		const closed = clean(ssr.renderSidebar([...base, hiddenOf({})], "pi"));
		assert.match(closed, /<details class="section hidden-group">/);
		const open = clean(ssr.renderSidebar([...base, hiddenOf({})], "hid"));
		assert.match(open, /<details class="section hidden-group" open="">/);
		assert.match(open, /<span class="row-name">Hid<\/span>/);
	});
});

test("focusAfterChange: the moved row's button when it is visible, the Hidden summary when that group is shut", () => {
	const bots = [
		botOf({ slug: "pi" }),
		botOf({ slug: "p", pinned: true, pinnedAt: 1 }),
		botOf({ slug: "s" }),
		botOf({ slug: "h", hidden: true }),
	];
	const shape = layout(bots);
	assert.equal(focusAfterChange("p", shape, false), "row", "pinned");
	assert.equal(focusAfterChange("s", shape, false), "row", "in a status section");
	assert.equal(focusAfterChange("h", shape, true), "row", "hidden, group open");
	assert.equal(focusAfterChange("h", shape, false), "hidden-summary", "hidden, group shut");
	assert.equal(focusAfterChange("ghost", shape, true), "none");
	// Wired in: set after the server answered, used after the render that moved the row.
	const sidebar = source("Sidebar.tsx");
	const sidebarRefocus = source("useSidebarRefocus.ts");
	assert.match(sidebar, /refocus\.current = bot\.slug;\s*props\.onChanged\?\.\(changed\)/);
	assert.match(sidebarRefocus, /focusAfterChange\(slug, shape, hiddenOpen\)/);
	assert.match(
		sidebarRefocus,
		/target === "row" \? moreButtons\.current\.get\(slug\) : hiddenSummary\.current\)\?\.focus\(\)/,
	);
});

test("scrollClosesMenu: the page or a list holding the opener closes the menu; the chat scrolling by itself does not", () => {
	const opener = {};
	const list = { nodeType: 1, contains: (node: unknown) => node === opener };
	const chat = { nodeType: 1, contains: () => false };
	const document = { nodeType: 9 };
	assert.equal(scrollClosesMenu(list, opener), true, "the sidebar list scrolled under the menu");
	assert.equal(scrollClosesMenu(document, opener), true, "the whole page moved");
	assert.equal(scrollClosesMenu(chat, opener), false, "a streaming chat keeps scrolling");
	assert.equal(scrollClosesMenu(null, opener), false);
	assert.equal(
		scrollClosesMenu(list, undefined),
		false,
		"no known opener: only the page closes it",
	);
	assert.equal(scrollClosesMenu(document, undefined), true);
	// Wired in (source text: no DOM here): the capturing document listener asks it, nothing else closes on scroll.
	const menu = source("BotMenu.tsx");
	assert.match(menu, /scrollClosesMenu\(event\.target as Node \| null, from\.current\)/);
	assert.match(menu, /addEventListener\("scroll", scrolled, true\)/);
	assert.doesNotMatch(menu, /addEventListener\("scroll", away/);
	assert.match(source("Sidebar.tsx"), /opener=\{menu\.opener\}/);
});

test("Rename dialog: a refusal is announced (role=alert) and tied to the field", async () => {
	await withSsr((ssr) => {
		// "Amy" is taken by another bot: the error shows at once.
		const html = clean(ssr.renderRename({ slug: "x", name: "Amy", role: "r" }));
		assert.match(
			html,
			/<span class="field-error" id="rename-bot-error" role="alert">Another bot already uses this name\.<\/span>/,
		);
		assert.match(html, /aria-invalid="true"/);
		assert.match(html, /aria-describedby="rename-bot-error"/);
		// Nothing wrong: no message in the DOM.
		assert.doesNotMatch(
			clean(ssr.renderRename({ slug: "ada", name: "Ada", role: "r" })),
			/role="alert"/,
		);
		// A failed save shows the Alert component, which is live as well.
		assert.match(
			source("RenameBot.tsx"),
			/<Alert message=(?:"Couldn't rename it\."|\{tr\("Couldn't rename it\."\)\}) details=\{general\} live \/>/,
		);
	});
});

test("css: a message's hover group waits for hover or focus on its message, and always shows on touch / narrow screens", () => {
	// P3a replaced the turn-foot copy button with the message group: its rules are gone.
	assert.doesNotMatch(css, /\.turn-foot button\.copy/);
	assert.match(css, /\.msg-actions \{[^}]*opacity: 0;/);
	assert.match(
		css,
		/\.msg-actions:focus-within,\s*\.msg:hover \.msg-actions,\s*\.msg:focus-within \.msg-actions \{\s*opacity: 1;\s*pointer-events: auto;/,
	);
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 1023px\) \{[^@]*?\.msg-actions \{\s*position: static;\s*margin: 0;\s*opacity: 1;/s,
	);
	// Outside the bubble, on the right of the bot's answers and the left of the user's own.
	assert.match(
		css,
		/\.msg-inner\.bot \.msg-actions,\s*\.msg-inner\.ask \.msg-actions \{\s*left: 100%;/,
	);
	assert.match(css, /\.msg-inner\.user \.msg-actions \{\s*right: 100%;/);
});

test("css: a dock item and a rail avatar suppress the iOS callout and text selection so a long press can open the menu", () => {
	assert.match(
		css,
		/\.dock-item,\s*\.rail-bot \{[^}]*-webkit-touch-callout: none;[^}]*user-select: none/,
	);
});

test("menuViewport and clampMenuPosition keep floating menus inside visualViewport", () => {
	assert.deepEqual(
		menuViewport({
			innerWidth: 390,
			innerHeight: 844,
			visualViewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 20, scale: 1 },
		}),
		{ width: 390, height: 500, offsetLeft: 0, offsetTop: 20 },
	);
	assert.deepEqual(
		menuViewport({
			innerWidth: 390,
			innerHeight: 844,
			visualViewport: { width: 390, height: 500, offsetLeft: -10, offsetTop: -12, scale: 1 },
		}),
		{ width: 390, height: 500, offsetLeft: 0, offsetTop: 0 },
		"negative bounce offsets clamp at 0",
	);
	assert.deepEqual(
		menuViewport({
			innerWidth: 390,
			innerHeight: 844,
			visualViewport: { width: 200, height: 400, offsetLeft: 50, offsetTop: 80, scale: 1.5 },
		}),
		{ width: 390, height: 844, offsetLeft: 0, offsetTop: 0 },
		"pinch-zoomed visualViewport falls back to layout viewport",
	);
	assert.deepEqual(
		clampMenuPosition({
			x: 350,
			y: 480,
			width: 180,
			height: 200,
			viewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 0 },
		}),
		{ left: 202, top: 292 },
		"shrunk soft-keyboard height pulls menu upward",
	);
	assert.deepEqual(
		clampMenuPosition({
			x: 4,
			y: 10,
			width: 180,
			height: 200,
			viewport: { width: 390, height: 500, offsetLeft: 10, offsetTop: 40 },
		}),
		{ left: 18, top: 48 },
		"offsetTop/offsetLeft shift minimum bounds",
	);
	assert.deepEqual(
		clampMenuPosition({
			x: 20,
			y: 400,
			width: 180,
			height: 600,
			viewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 20 },
		}),
		{ left: 20, top: 28 },
		"menu taller than viewport pins to top edge + gap",
	);
	assert.deepEqual(
		clampMenuPosition({
			x: 20,
			y: 300,
			width: 180,
			height: 150,
			above: true,
			viewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 0 },
		}),
		{ left: 20, top: 150 },
		"above places bottom edge at y",
	);
});
