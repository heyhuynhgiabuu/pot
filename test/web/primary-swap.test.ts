// The web side of the swappable primary bot (docs/design.md §3, "Replace with a different bot"): every read of the main bot
// follows the server's `primary` flag, never the slug "pi"; the dialog's pure rules; the api call; what stays put on Confirm.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { api, type BotInfo } from "../../web/src/api.ts";
import { PRIMARY_AVATAR, shownAvatar } from "../../web/src/avatar.ts";
import { swapCandidates, swapEnter } from "../../web/src/primary-swap.ts";
import { defaultReplier } from "../../web/src/rooms.ts";
import { navBots } from "../../web/src/settings.ts";
import { shortcutBots } from "../../web/src/shortcuts.ts";
import { layout, menuItems } from "../../web/src/sidebar.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");

const bot = (slug: string, extra: Partial<BotInfo> = {}): BotInfo => ({
	slug,
	name: slug,
	role: "r",
	busy: false,
	failed: false,
	lastActivityAt: 0,
	preview: "",
	hosts: [],
	hostsSource: "global",
	sandboxed: true,
	primary: false,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	...extra,
});

// After a swap: `pi` is an ordinary (pinned) bot, `scout` holds the role.
const SWAPPED = [
	bot("pi", { pinned: true, pinnedAt: 5 }),
	bot("scout", { primary: true }),
	bot("ada"),
	bot("zed", { hidden: true }),
];

test("layout, nav order and ⌘1–9 follow the primary flag, not the slug", () => {
	const shape = layout(SWAPPED);
	assert.equal(shape.primary?.slug, "scout");
	assert.deepEqual(
		shape.pinned.map((b) => b.slug),
		["pi"],
		"the old primary is an ordinary pinned bot",
	);
	assert.deepEqual(
		navBots(SWAPPED).map((b) => b.slug),
		["scout", "pi", "ada", "zed"],
	);
	assert.equal(shortcutBots(SWAPPED)[0]?.slug, "scout", "⌘1 is the flagged bot");
	assert.equal(
		layout([bot("pi"), bot("a")]).primary,
		undefined,
		"no flag: no main bot, whatever the slug",
	);
});

test("avatar: the white circle only for the flagged bot without a stored avatar; a legacy `pi` that gave the role away looks derived", () => {
	assert.deepEqual(shownAvatar(bot("scout", { primary: true })), PRIMARY_AVATAR);
	assert.equal(
		shownAvatar(bot("pi")),
		undefined,
		"non-primary pi, no avatar: the ordinary derived look",
	);
	assert.deepEqual(
		shownAvatar(bot("pi", { primary: true, avatar: { shape: "heart", color: 3 } })),
		{ shape: "heart", color: 3 },
		"a stored avatar wins",
	);
});

test("menus: only the current main bot is offered Replace and has no Delete; after a swap pi has Delete", () => {
	const labels = (b: BotInfo): string[] =>
		menuItems(b.primary ? "primary" : b.pinned ? "pinned" : "shown", b.name, false).map(
			(i) => i.label,
		);
	const [pi, scout] = SWAPPED as [BotInfo, BotInfo];
	assert.deepEqual(labels(scout), ["Rename", "Settings…", "Replace with a different bot"]);
	assert.ok(!labels(scout).includes("Delete"));
	assert.ok(labels(pi).includes("Delete"), "pi is deletable once it has handed the role on");
	assert.ok(!labels(pi).includes("Replace with a different bot"));
	// The menu group and the Settings delete block read the flag (source: no slug is compared with "pi").
	assert.match(source("Sidebar.tsx"), /bot\.primary \? "primary"/);
	assert.match(source("BotPage.tsx"), /bot\.primary \?/);
});

test("a group chat's default answerer follows the primary's slug", () => {
	const members = [
		{ slug: "pi", name: "Pi" },
		{ slug: "scout", name: "Scout" },
	];
	assert.equal(defaultReplier(members, "scout"), "scout");
	assert.equal(defaultReplier(members, "pi"), "pi");
});

test("no web file compares a slug with the main bot's: `PRIMARY` is gone", () => {
	for (const file of [
		"sidebar.ts",
		"App.tsx",
		"Sidebar.tsx",
		"useLongPress.ts",
		"useSidebarPreview.ts",
		"useSidebarRefocus.ts",
		"settings.ts",
		"rooms.ts",
		"BotPage.tsx",
		"icons.tsx",
	])
		assert.doesNotMatch(source(file), /\bPRIMARY\b(?!_)/, file);
});

test("dialog candidates: everyone but the main bot (hidden included), case- and accent-insensitive on name and address", () => {
	const list = [
		bot("pi", { primary: true, name: "Pi Bot" }),
		bot("kho", { name: "Khôi" }),
		bot("cafe", { name: "Café", hidden: true }),
		bot("ada", { name: "Ada" }),
	];
	assert.deepEqual(
		swapCandidates(list, "").map((b) => b.slug),
		["kho", "cafe", "ada"],
	);
	assert.deepEqual(
		swapCandidates(list, "KHOI").map((b) => b.slug),
		["kho"],
	);
	assert.deepEqual(
		swapCandidates(list, "cafe").map((b) => b.slug),
		["cafe"],
	);
	assert.deepEqual(swapCandidates(list, "pi"), [], "the main bot is never offered");
});

test("dialog Enter: picks the highlighted row first, confirms on the picked one", () => {
	assert.equal(swapEnter(undefined, "ada"), "pick");
	assert.equal(swapEnter("kho", "ada"), "pick");
	assert.equal(swapEnter("ada", "ada"), "confirm");
	assert.equal(swapEnter(undefined, undefined), "none");
	assert.equal(
		swapEnter("ada", undefined),
		"confirm",
		"a filter that hides every row keeps the pick",
	);
});

test("api.setPrimary: POST /api/primary { slug }", async () => {
	const calls: { url: string; method?: string; body?: unknown }[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		calls.push({ url, method: init?.method, body: init?.body });
		return new Response(JSON.stringify({ primary: "scout" }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as typeof fetch;
	try {
		assert.deepEqual(await api.setPrimary("scout"), { primary: "scout" });
	} finally {
		globalThis.fetch = real;
	}
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.url, "/api/primary");
	assert.equal(calls[0]?.method, "POST");
	assert.deepEqual(JSON.parse(String(calls[0]?.body)), { slug: "scout" });
});

test("dialog wiring (source): one request in flight, 401 → expired session, the server's sentence inline, no chat switch", () => {
	const dialog = source("ReplacePrimary.tsx");
	assert.match(dialog, /Choose a primary Bot/);
	assert.match(dialog, /sending\.current/, "a second click is not a second request");
	assert.match(dialog, /disabled=\{busy \|\| picked === undefined\}/);
	assert.match(dialog, /UnauthorizedError\) onUnauthorized\(\)/);
	assert.match(dialog, /setProblem\(cause instanceof Error \? cause\.message/);
	assert.match(dialog, /canClose=\{!busy\}/);
	assert.match(dialog, /opener=\{opener\}/, "the menu's opener gets the focus back");
	assert.doesNotMatch(dialog, /onSelect|setSelected/, "Confirm does not open a chat");
	const app = source("App.tsx");
	const start = app.indexOf("const afterPrimaryChanged");
	const handler = app.slice(start, app.indexOf("\treturn (", start));
	assert.match(handler, /setBots\(/);
	assert.doesNotMatch(handler, /setSelected|setOpenRoom|navigate/, "the open chat stays open");
});
