// M2.7 Settings page (docs/settings-design.md): hash routing, the nav and every page (server-rendered through esbuild like
// test/web/design.test.ts), the account menu, the ⌘, / Esc shortcuts, the per-bot usage rows and the Test button's 409
// fix. Node has no DOM and there is no browser here: the interaction wired in App.tsx / Sidebar.tsx / Settings.tsx (hash
// listeners, focus on the h1, history) is checked as source text only — the last tests say so.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { ApiError, type BotInfo, type ModelGroup } from "../../web/src/api.ts";
import { startTest } from "../../web/src/routines.ts";
import {
	formatPlace,
	type KeyLike,
	NARROW_QUERY,
	navBots,
	type Place,
	parsePlace,
	samePlace,
	settingsShortcut,
} from "../../web/src/settings.ts";
import { BUILT_IN_HINT, BUILT_IN_LABEL, BUILT_IN_OPTION } from "../../web/src/settings-words.ts";
import { zoneChoices } from "../../web/src/timezone.ts";
import { usageSeries } from "../../web/src/usage-words.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");
const clean = (html: string) => html.replaceAll("<!-- -->", "");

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

// ───────────────────────────── hash routing ─────────────────────────────

test("hash routing: every place formats to its URL and parses back; anything else is the chat or the index", () => {
	const places: [Place, string][] = [
		[{ page: "chat" }, ""],
		[{ page: "index" }, "#/settings"],
		[{ page: "general" }, "#/settings/general"],
		[{ page: "computer" }, "#/settings/computer"],
		[{ page: "permissions" }, "#/settings/permissions"],
		[{ page: "usage" }, "#/settings/usage"],
		[{ page: "vault" }, "#/settings/vault"],
		[{ page: "skills" }, "#/settings/skills"],
		[{ page: "skills", bot: "pi", skill: "inbox-triage" }, "#/settings/skills/pi/inbox-triage"],
		[{ page: "models" }, "#/settings/models"],
		[{ page: "bot", slug: "scout" }, "#/settings/bots/scout"],
		[{ page: "bot", slug: "a b/c?" }, "#/settings/bots/a%20b%2Fc%3F"],
	];
	for (const [place, hash] of places) {
		assert.equal(formatPlace(place), hash, JSON.stringify(place));
		assert.deepEqual(parsePlace(hash), place, hash || "(empty)");
	}
	// Not a settings URL: the chat.
	for (const hash of ["", "#", "#/", "#/chat", "#/settingsx", "#/settings-x/general", "#general"])
		assert.deepEqual(parsePlace(hash), { page: "chat" }, hash);
	// A settings URL nobody knows (or a half one) is the index, never a crash.
	for (const hash of [
		"#/settings/",
		"#/settings/nope",
		"#/settings/bots",
		"#/settings/bots/",
		"#/settings/bots/a/b",
		"#/settings/general/extra",
		"#/settings/bots/%E0%A4%A", // malformed escape
	])
		assert.deepEqual(parsePlace(hash), { page: "index" }, hash);
	// A trailing slash and a missing "#" are fine.
	assert.deepEqual(parsePlace("#/settings/usage/"), { page: "usage" });
	assert.deepEqual(parsePlace("/settings/bots/pi"), { page: "bot", slug: "pi" });
	assert.equal(samePlace({ page: "bot", slug: "a" }, { page: "bot", slug: "a" }), true);
	assert.equal(samePlace({ page: "bot", slug: "a" }, { page: "bot", slug: "b" }), false);
	assert.equal(samePlace({ page: "chat" }, { page: "index" }), false);
	// The narrow query of the logic is the one the CSS uses.
	assert.equal(NARROW_QUERY, "(max-width: 767px)");
	assert.match(
		css,
		/@media \(max-width: 767px\) \{\s*\.settings \{\s*grid-template-columns: minmax\(0, 1fr\);/,
	);
});

test("nav order: the main bot first, then the pinned ones, then everything else (hidden bots too), each in the server's position order", () => {
	const list = [
		botOf({ slug: "a", position: 4 }),
		botOf({ slug: "late", pinned: true, pinnedAt: 30, position: 0 }),
		botOf({ slug: "pi", position: null }),
		botOf({ slug: "early", pinned: true, pinnedAt: 10, position: 1 }),
		botOf({ slug: "gone", hidden: true, pinned: true, pinnedAt: 1, position: 3 }),
		botOf({ slug: "b", position: 2 }),
	];
	assert.deepEqual(
		navBots(list).map((bot) => bot.slug),
		["pi", "late", "early", "b", "gone", "a"],
		"pin dates and the array order no longer decide",
	);
	assert.deepEqual(navBots([]), []);
});

// ───────────────────────────── shortcuts ─────────────────────────────

const key = (init: Partial<KeyLike> & { key: string }): KeyLike => ({
	metaKey: false,
	ctrlKey: false,
	altKey: false,
	shiftKey: false,
	defaultPrevented: false,
	target: { tagName: "DIV" },
	...init,
});
const chat = { inSettings: false, overlayOpen: false };
const page = { inSettings: true, overlayOpen: false };

test("⌘, / Ctrl+, opens Settings from the chat; plain comma, other modifiers and an open Settings do nothing", () => {
	assert.equal(settingsShortcut(key({ key: ",", metaKey: true }), chat), "open");
	assert.equal(settingsShortcut(key({ key: ",", ctrlKey: true }), chat), "open");
	// Typing in the composer: the shortcut still works (a comma with ⌘/Ctrl is not text).
	assert.equal(
		settingsShortcut(key({ key: ",", metaKey: true, target: { tagName: "TEXTAREA" } }), chat),
		"open",
	);
	assert.equal(settingsShortcut(key({ key: "," }), chat), undefined, "a comma is a comma");
	assert.equal(settingsShortcut(key({ key: ",", metaKey: true, shiftKey: true }), chat), undefined);
	assert.equal(settingsShortcut(key({ key: ",", ctrlKey: true, altKey: true }), chat), undefined);
	assert.equal(settingsShortcut(key({ key: ".", metaKey: true }), chat), undefined);
	// A dialog or menu is open: Settings must not open behind it.
	assert.equal(
		settingsShortcut(key({ key: ",", metaKey: true }), { inSettings: false, overlayOpen: true }),
		undefined,
	);
	assert.equal(
		settingsShortcut(key({ key: ",", metaKey: true }), page),
		undefined,
		"already there",
	);
	assert.equal(
		settingsShortcut(key({ key: ",", metaKey: true, defaultPrevented: true }), chat),
		undefined,
	);
});

test("Esc leaves Settings — but not from the chat, not while a menu or dialog is open, not while typing in a field, not mid-composition", () => {
	assert.equal(settingsShortcut(key({ key: "Escape" }), page), "leave");
	assert.equal(settingsShortcut(key({ key: "Escape" }), chat), undefined);
	assert.equal(
		settingsShortcut(key({ key: "Escape" }), { inSettings: true, overlayOpen: true }),
		undefined,
		"Esc closes the menu or dialog first",
	);
	for (const tagName of ["INPUT", "TEXTAREA", "SELECT", "input"])
		assert.equal(
			settingsShortcut(key({ key: "Escape", target: { tagName } }), page),
			undefined,
			tagName,
		);
	assert.equal(
		settingsShortcut(
			key({ key: "Escape", target: { tagName: "DIV", isContentEditable: true } }),
			page,
		),
		undefined,
	);
	assert.equal(settingsShortcut(key({ key: "Escape", isComposing: true }), page), undefined);
	assert.equal(settingsShortcut(key({ key: "Escape", defaultPrevented: true }), page), undefined);
	assert.equal(settingsShortcut(key({ key: "Escape", metaKey: true }), page), undefined);
	// A button or link focused on the page: Esc still leaves.
	assert.equal(
		settingsShortcut(key({ key: "Escape", target: { tagName: "BUTTON" } }), page),
		"leave",
	);
	assert.equal(settingsShortcut(key({ key: "Escape", target: null }), page), "leave");
});

// ───────────────────────────── the Test button (review fix) ─────────────────────────────

test("Routines Test: a 409 (a test is already running) reloads the row so it shows Testing… and polls; other errors still show", async () => {
	let reloads = 0;
	const reload = () => {
		reloads++;
	};
	assert.equal(await startTest(async () => ({ ok: true }), reload), "started");
	assert.equal(reloads, 1, "a started test reloads too");
	assert.equal(
		await startTest(async () => {
			throw new ApiError(409, "A test of this routine is already running.");
		}, reload),
		"already-running",
	);
	assert.equal(reloads, 2, "the 409 reloaded the row");
	for (const status of [404, 500]) {
		await assert.rejects(
			startTest(async () => {
				throw new ApiError(status, "no");
			}, reload),
			(error: unknown) => error instanceof ApiError && error.status === status,
		);
	}
	await assert.rejects(
		startTest(async () => {
			throw new Error("offline");
		}, reload),
		/offline/,
	);
	assert.equal(reloads, 2, "other errors reload nothing and are thrown to the row's alert");
	const routines = source("Routines.tsx");
	assert.match(routines, /startTest\(\(\) => api\.testRoutine\(slug, routine\.id\), onChanged\)/);
});

// ───────────────────────────── server-rendered views ─────────────────────────────

const entry = `
import { renderToString as renderRaw } from "react-dom/server";
import { PrimaryContext as PrimaryAvatarContext } from "./web/src/icons.tsx";
// The app provides the primary's slug to every avatar; these renders stand in for it ("pi" holds the role in the fixtures).
const renderToString = (element) => renderRaw(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, element));
import { createElement } from "react";
import { BotMenu } from "./web/src/BotMenu.tsx";
import { SettingsView } from "./web/src/Settings.tsx";
import { showConnectAiAccountBanner, UsageView } from "./web/src/SettingsPages.tsx";
export { showConnectAiAccountBanner };
import { UsageCharts } from "./web/src/UsageCharts.tsx";
import { BotUsage, DollarLimitForm } from "./web/src/Panels.tsx";
import { WeeklyLimitCard } from "./web/src/SpendLimitCard.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { TimeZonePicker } from "./web/src/TimeZonePicker.tsx";
import { accountItems } from "./web/src/sidebar.ts";

const noop = () => {};
const base = { slug: "pi", name: "Pi", role: "You are Pi, the primary teammate.", busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: ["example.com"], hostsSource: "bot", sandboxed: true, pinned: false, pinnedAt: null, hidden: false, nextRun: null };
const bot = (extra) => ({ ...base, primary: (extra.slug ?? "pi") === "pi", ...extra });
export const BOTS = [
	bot({}),
	bot({ slug: "scout", name: "Scout" }),
	bot({ slug: "zed", name: "Zed", pinned: true, pinnedAt: 5 }),
	bot({ slug: "<b>x", name: "<b>Evil</b>" }),
	bot({ slug: "newbie", name: "" }),
];
export function renderSettings(place, narrow, bots, pushStatus, pushState, initialModelGroups, initialModelsError) {
	return renderToString(createElement(SettingsView, { place, bots: bots === undefined ? BOTS : bots === null ? undefined : bots, narrow: narrow === true, busyOf: () => false, detail: "simple", onDetail: noop, onBack: noop, onReplace: noop, onChanged: noop, onDeleted: noop, onUnauthorized: noop, onSignOutEverywhere: () => Promise.resolve(), focusSites: 0, onFocusedSites: noop, ...(pushStatus === undefined ? {} : { pushStatus }), ...(pushState === undefined ? {} : { pushState }), ...(initialModelGroups === undefined ? {} : { initialModelGroups }), ...(initialModelsError === undefined ? {} : { initialModelsError }) }));
}
export function renderCharts(report, split) { return renderToString(createElement(UsageCharts, {report, split, nameOf: slug => slug})); }
export function renderBotUsage(state, limitControl) {
	return renderToString(createElement(BotUsage, {
		slug: "pi",
		botName: "Pi",
		state: { reload: noop, loading: false, ...state },
		...(limitControl ? { limitControl } : {}),
	}));
}
export function renderBotUsageWithForm(report) {
	const limit = report.botLimits?.pi;
	return renderBotUsage(
		{ data: report },
		createElement(DollarLimitForm, {
			legend: "Weekly spend limit for Pi",
			radioName: "weekly-limit-pi",
			currentUsd: limit?.weeklyUsd ?? null,
			onSave: () => Promise.resolve(),
			onSaved: noop,
			onUnauthorized: noop,
		}),
	);
}
export function renderWeeklyLimitCard() {
	return renderToString(createElement(WeeklyLimitCard, { bot: "pi", botName: "Pi", limitUsd: 5, resetsOn: "2026-11-23" }));
}
export function renderUsage(report, providers) {
	return renderToString(createElement(UsageView, { report, bots: BOTS, providers }));
}
/** The time zone row's control with the popover open, at a fixed clock: Mon 18 Nov 2026, 01:50 UTC. */
export function renderPicker(extra) {
	return renderToString(createElement(TimeZonePicker, { zone: "Asia/Ho_Chi_Minh", autoDetected: false, detected: "Asia/Saigon", onSaved: noop, onUnauthorized: noop, now: Date.UTC(2026, 10, 18, 1, 50), defaultOpen: true, ...extra }));
}
export function renderAccountMenu() {
	return renderToString(createElement(BotMenu, { label: "Account", items: accountItems(), x: 10, y: 10, above: true, onClose: noop, onChoose: noop }));
}
export function renderSidebar(settingsOpen) {
	return renderToString(createElement(Sidebar, { bots: BOTS, selected: "scout", settingsOpen, busyOf: () => false, seen: {}, now: 5000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop, onOpenSettings: noop }));
}
`;

type Ssr = {
	BOTS: BotInfo[];
	showConnectAiAccountBanner(groups: ModelGroup[] | undefined, error: string | undefined): boolean;
	renderSettings(
		place: Place,
		narrow?: boolean,
		bots?: BotInfo[] | null,
		pushStatus?: string,
		pushState?: { iosInstall: boolean; secure: boolean },
		initialModelGroups?: ModelGroup[],
		initialModelsError?: string,
	): string;
	renderUsage(report: unknown, providers?: unknown): string;
	renderCharts(report: unknown, split: string): string;
	renderBotUsage(state: unknown): string;
	renderBotUsageWithForm(report: unknown): string;
	renderWeeklyLimitCard(): string;
	renderPicker(extra?: Record<string, unknown>): string;
	renderAccountMenu(): string;
	renderSidebar(settingsOpen?: boolean): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-settings-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "settings-entry.ts" },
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

/** The nav links as [href, text, aria-current]. */
function links(html: string): [string, string, string | undefined][] {
	const nav = /<nav class="settings-nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
	return [...nav.matchAll(/<a href="([^"]*)"(?: aria-current="(\w+)")?>(.*?)<\/a>/g)].map(
		(match) => [match[1] as string, (match[3] ?? "").replace(/<[^>]*>/g, ""), match[2]],
	);
}

test("bot usage (loaded SSR): unknown sources show tokens and requests, priced sources show dollars", async () => {
	await withSsr((ssr) => {
		const part = { cost: 0, tokens: 100, calls: 1, costKnown: false };
		const row = {
			slug: "pi",
			...part,
			cost: 0.01,
			bySource: {
				chat: part,
				routine: { ...part, cost: 0.01, costKnown: true },
				room: { ...part, calls: 0 },
				helper: { ...part, calls: 0 },
				job: { ...part, calls: 0 },
			},
		};
		const report = { from: "2026-11-16", to: "2026-11-22", byBot: [row] };
		const html = clean(ssr.renderBotUsage({ data: report }));
		assert.match(html, /<p>\$0\.01 · 100 tokens · 1 request<\/p>/);
		assert.match(html, /You: 100 tokens · 1 request/);
		assert.match(html, /Routines: \$0\.01 · 100 tokens · 1 request/);
		assert.match(html, /Some models don(&#x27;|')t report a price/);
		const paid = clean(ssr.renderBotUsage({ data: { ...report, byBot: [{ ...row, cost: 2 }] } }));
		assert.match(paid, /<p>\$2\.00 · 100 tokens · 1 request/);
		assert.match(ssr.renderBotUsage({ data: { ...report, byBot: [] } }), /No usage this week/);
		assert.match(ssr.renderBotUsage({ error: "offline" }), /Couldn.*load the usage/);
		assert.match(ssr.renderBotUsage({}), /skeleton line/);
	});
});

test("bot weekly limit (SSR): off by default, subscriptions note, 80% warning, 100% reached, form, and chat card", async () => {
	await withSsr((ssr) => {
		const baseReport = {
			from: "2026-11-16",
			to: "2026-11-22",
			byBot: [],
		};
		const offHtml = clean(
			ssr.renderBotUsageWithForm({
				...baseReport,
				botLimits: {
					pi: {
						weeklyUsd: null,
						spent: 0,
						week: "2026-11-16",
						resetsOn: "2026-11-23",
						warned: false,
						reached: false,
					},
				},
			}),
		);
		assert.match(offHtml, /Weekly spend limit/);
		assert.match(offHtml, /For API keys only\. Bots on subscriptions are not limited\./);
		assert.match(offHtml, /Spent this week: \$0\.00\. No limit is set\./);
		assert.match(offHtml, /type="radio" name="weekly-limit-pi" checked=""/);
		assert.doesNotMatch(offHtml, /limit-warning|limit-reached/);

		const warnHtml = clean(
			ssr.renderBotUsageWithForm({
				...baseReport,
				botLimits: {
					pi: {
						weeklyUsd: 5,
						spent: 4.2,
						week: "2026-11-16",
						resetsOn: "2026-11-23",
						warned: true,
						reached: false,
					},
				},
			}),
		);
		assert.match(warnHtml, /Spent this week: \$4\.20 of \$5\.00\. Starts again on November 23\./);
		assert.match(
			warnHtml,
			/<p class="limit-warning" role="status">Warning: Pi has used 80% of this week&#x27;s limit \(\$4\.20 of \$5\.00\)\.<\/p>/,
		);
		assert.match(warnHtml, /aria-label="Limit in dollars"[^>]*value="5"/);

		const reachedHtml = clean(
			ssr.renderBotUsageWithForm({
				...baseReport,
				botLimits: {
					pi: {
						weeklyUsd: 5,
						spent: 5.2,
						week: "2026-11-16",
						resetsOn: "2026-11-23",
						warned: true,
						reached: true,
					},
				},
			}),
		);
		assert.match(
			reachedHtml,
			/<p class="limit-reached" role="status">Limit reached\. Pi doesn&#x27;t start new API key work until November 23\./,
		);
		assert.doesNotMatch(reachedHtml, /limit-warning/);

		const cardHtml = clean(ssr.renderWeeklyLimitCard());
		assert.match(cardHtml, /Weekly limit reached for Pi/);
		assert.match(cardHtml, /Open Usage settings/);
	});
});

test("nav (SSR): links with distinct icons — General, Computer, Permissions, Vault, Usage, AI accounts, then Bots group at the end — aria-current=page on the open one only; one h1", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderSettings({ page: "bot", slug: "scout" }));
		assert.match(html, /<nav class="settings-nav" aria-label="Settings">/);
		// The nav items carry a thin-line icon (Grok Bot S35); the close × is the dialog's, not the nav's.
		assert.match(html, /<a href="#\/settings\/general"><svg class="icon"[^>]*aria-hidden="true">/);
		assert.match(html, /<a href="#\/settings\/permissions"><svg class="icon"/);
		assert.match(html, /<a href="#\/settings\/usage"><svg class="icon"/);
		assert.doesNotMatch(html, /back-to-chat|Back to chat/);
		assert.deepEqual(links(html), [
			["#/settings/general", "General", undefined],
			["#/settings/computer", "Computer", undefined],
			["#/settings/permissions", "Permissions", undefined],
			["#/settings/vault", "Vault", undefined],
			["#/settings/skills", "Skills", undefined],
			["#/settings/usage", "Usage", undefined],
			["#/settings/models", "AI accounts", undefined],
			["#/settings/bots/pi", "Pi", undefined], // the main bot first…
			["#/settings/bots/zed", "Zed", undefined], // …then the pinned…
			["#/settings/bots/scout", "Scout", "page"], // …then the rest, in list order
			["#/settings/bots/%3Cb%3Ex", "&lt;b&gt;Evil&lt;/b&gt;", undefined],
			["#/settings/bots/newbie", "Newbie", undefined],
		]);
		assert.equal([...html.matchAll(/aria-current="page"/g)].length, 1, "exactly one current link");
		assert.match(
			html,
			/<div class="nav-group" role="group" aria-labelledby="settings-nav-bots"><span class="nav-label" id="settings-nav-bots"><svg class="icon"[^>]*aria-hidden="true">.*?<\/svg><span>Bots<\/span><\/span><ul class="settings-links" aria-labelledby="settings-nav-bots">/,
		);
		assert.ok(
			html.indexOf('href="#/settings/models"') < html.indexOf('id="settings-nav-bots"'),
			"Bots group sits at the end after AI accounts",
		);
		// Every top Settings nav entry has its own distinct icon.
		const nav = /<nav class="settings-nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
		const topNav = nav.slice(0, nav.indexOf('class="nav-group"'));
		const topSvgs = [...topNav.matchAll(/<svg[^>]*>.*?<\/svg>/g)].map((m) => m[0]);
		assert.equal(topSvgs.length, 7);
		assert.equal(new Set(topSvgs).size, 7, "every Settings nav page has its own distinct icon");
		// Hostile names are text, never markup.
		assert.doesNotMatch(html, /<b>Evil/);
		assert.match(html, /<h1 id="settings-page-title" tabindex="-1">Scout<\/h1>/);
		assert.equal([...html.matchAll(/<h1[ >]/g)].length, 1, "one h1 per page");

		for (const [place, label] of [
			[{ page: "general" }, "General"],
			[{ page: "computer" }, "Computer"],
			[{ page: "permissions" }, "Permissions"],
			[{ page: "vault" }, "Vault"],
			[{ page: "skills" }, "Skills"],
			[{ page: "usage" }, "Usage"],
			[{ page: "models" }, "AI accounts"],
		] as const) {
			const text = clean(ssr.renderSettings(place));
			assert.deepEqual(
				links(text).filter((link) => link[2] === "page"),
				[[`#/settings/${place.page}`, label, "page"]],
				label,
			);
			assert.match(
				text,
				new RegExp(`<h1 id="settings-page-title" tabindex="-1">${label}</h1>`),
				label,
			);
			assert.equal([...text.matchAll(/<h1[ >]/g)].length, 1, `${label}: one h1`);
		}
		// `#/settings` alone on a wide screen is General.
		const index = clean(ssr.renderSettings({ page: "index" }));
		assert.deepEqual(
			links(index).filter((link) => link[2] === "page"),
			[["#/settings/general", "General", "page"]],
		);
		assert.match(index, /<h1 id="settings-page-title" tabindex="-1">General<\/h1>/);
		// Loading: the bot list is a skeleton, the page says who it is by its address; an unknown bot says so.
		const loading = clean(ssr.renderSettings({ page: "bot", slug: "scout" }, false, null));
		assert.match(loading, /<h1 id="settings-page-title" tabindex="-1">Scout<\/h1>/);
		assert.match(loading, /class="skeleton line"/);
		const gone = clean(ssr.renderSettings({ page: "bot", slug: "ghost" }));
		assert.match(gone, /<h1 id="settings-page-title" tabindex="-1">Bot not found<\/h1>/);
		assert.match(
			gone,
			/That bot isn&#x27;t here any more\. <a href="#\/settings\/general">Go to General<\/a>/,
		);
		assert.doesNotMatch(gone, /id="about"/);
	});
});

test("General (SSR): Connect an AI account banner shows only when available models loaded with zero groups and no error", async () => {
	const oneGroup: ModelGroup = {
		provider: "anthropic",
		providerLabel: "Anthropic",
		models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
	};
	assert.match(source("SettingsPages.tsx"), /api\.availableModels\(\)/);

	await withSsr((ssr) => {
		assert.equal(ssr.showConnectAiAccountBanner(undefined, undefined), false);
		assert.equal(ssr.showConnectAiAccountBanner([], undefined), true);
		assert.equal(ssr.showConnectAiAccountBanner([oneGroup], undefined), false);
		assert.equal(ssr.showConnectAiAccountBanner(undefined, "offline"), false);
		assert.equal(ssr.showConnectAiAccountBanner([], "offline"), false);

		const loadingHtml = clean(ssr.renderSettings({ page: "general" }));
		assert.doesNotMatch(loadingHtml, /Connect an AI account/);

		const noneHtml = clean(
			ssr.renderSettings({ page: "general" }, false, undefined, undefined, undefined, []),
		);
		assert.match(
			noneHtml,
			/<div class="alert warn-tone" role="status">[\s\S]*?<a href="#\/settings\/models">Connect an AI account<\/a>/,
		);
		assert.ok(
			noneHtml.indexOf("Connect an AI account") < noneHtml.indexOf('id="appearance-title"'),
			"banner sits at the top of General",
		);

		const connectedHtml = clean(
			ssr.renderSettings({ page: "general" }, false, undefined, undefined, undefined, [oneGroup]),
		);
		assert.doesNotMatch(connectedHtml, /Connect an AI account/);

		const errorHtml = clean(
			ssr.renderSettings(
				{ page: "general" },
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				"Couldn't load models",
			),
		);
		assert.doesNotMatch(errorHtml, /Connect an AI account/);
	});
});

test("BotPage (SSR) & served CSS: Computer access is the styled menu (OptionMenu) in Safety, with one Permissions link outside any label", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderSettings({ page: "bot", slug: "pi" }));
		const row =
			/<div class="role-row"><h4 id="([^"]+)">Computer access<\/h4>[\s\S]*?<\/div><p class="hint">Same as your setting follows[\s\S]*?<\/p><\/div>/.exec(
				html,
			);
		assert.ok(row, "the Computer access row is there");
		const [whole, titleId] = row;
		assert.match(
			whole,
			new RegExp(
				`<button type="button" id="[^"]+" class="perm-mode-btn" aria-haspopup="menu" aria-expanded="false" aria-labelledby="${titleId} [^"]+-value" aria-describedby="[^"]+"[^>]*><span id="[^"]+-value">Same as your setting</span>`,
			),
			"named by its heading, showing the saved value",
		);
		assert.doesNotMatch(whole, /<select|<label/, "no native select, no label to nest a link in");
		assert.equal(
			(whole.match(/<a href="#\/settings\/permissions">Permissions<\/a>/g) ?? []).length,
			1,
			"one link to Permissions",
		);
		assert.ok(
			html.indexOf('id="safety"') < html.indexOf(titleId) &&
				html.indexOf(titleId) < html.indexOf('id="sites"') &&
				html.indexOf('id="sites"') < html.indexOf('id="usage"'),
			"Computer access and Websites sit together in Safety",
		);
	});
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-settings-css-"));
	try {
		const outfile = path.join(dir, "app.css");
		await buildUiCss(outfile);
		const servedCss = readFileSync(outfile, "utf8");
		assert.match(servedCss, /\.role-row \.perm-mode-wrap\s*\{[^}]*align-self:\s*flex-start;/);
		assert.doesNotMatch(servedCss, /\.role-row select/, "the native select's styling is gone");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("General (SSR): appearance, bots, phone, about and account in clean order without duplicates; Secure access and Web search moved out", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderSettings({ page: "general" }));
		assert.deepEqual(
			[...html.matchAll(/<section class="setting-group" aria-labelledby="([\w-]+)-title">/g)].map(
				(match) => match[1],
			),
			["appearance", "bots", "phone", "about", "account"],
		);
		assert.match(
			html,
			/<h2 id="account-title">Account<\/h2><div class="setting-card"><div class="setting-row"><span class="setting-label">Sign out everywhere<\/span><div class="setting-control"><button type="button" class="ghost small">Sign out<\/button><\/div><\/div><p class="hint">Signs out this browser and every other phone or computer\.<\/p>/,
		);
		assert.doesNotMatch(html, />Sign out everywhere<\/button>/, "no duplicate Sign out everywhere");
		assert.match(html, /<h2 id="appearance-title">Appearance<\/h2>/);
		assert.match(html, /<h2 id="bots-title">Bots<\/h2><div class="setting-card">/);
		assert.match(html, /<h2 id="phone-title">On your phone<\/h2>/);
		assert.match(html, /<h2 id="about-title">About<\/h2>/);
		assert.doesNotMatch(html, /<h2 id="import-memory-title">|telegram/i);
		assert.doesNotMatch(html, /secure-access|web-search/);
		assert.match(
			html,
			/<details class="notify-details"><summary>Why it might not arrive<\/summary>/,
			"long notification text folds behind native details, closed by default",
		);
		// Rows: the label on the left, the control on the right.
		assert.match(
			html,
			/<div class="setting-row"><span class="setting-label">Timezone<\/span><div class="setting-control">/,
		);
		assert.match(
			html,
			/<span class="setting-label">Theme<\/span><div class="setting-control"><select aria-label="Theme"><option value="system" selected="">Follow System<\/option><option value="light">Light<\/option><option value="dark">Dark<\/option>/,
		);
		assert.match(
			html,
			/<select aria-label="Accent"><option value="bot" selected="">Bot color<\/option>.*<option value="7">Blue<\/option>/,
		);
		assert.match(
			html,
			/<span class="setting-label">Your data stays on this computer\.<\/span><\/div>/,
		);
		assert.match(
			html,
			/role="switch" class="switch on bare" aria-checked="true" aria-label="Check spelling while typing"><span class="switch-track" aria-hidden="true"><span class="switch-knob"><\/span><\/span><\/button>/,
		);
		assert.match(
			html,
			/role="switch" class="switch bare" aria-checked="false" aria-label="Reduce animations"><span class="switch-track" aria-hidden="true"><span class="switch-knob"><\/span><\/span><\/button>/,
		);
		assert.match(
			html,
			/<span class="setting-label">Context &amp; quota indicator<\/span><div class="setting-control"><fieldset class="segmented"><legend class="sr-only">Context &amp; quota indicator<\/legend>/,
		);
		assert.match(html, /aria-pressed="true">Auto<\/button>/);
		assert.match(html, /Auto shows the ring once chat length reaches 50% or usage reaches 70%\./);
		assert.match(
			html,
			/<span class="setting-label">Import Memory<\/span>.*>Start Import<\/button>/,
		);
		assert.match(
			html,
			/<span class="setting-label">Version<\/span>.*<span class="setting-value">\d+\.\d+\.\d+<\/span>/,
		);
		// The zone is loading here (the request runs in the browser); its row holds the skeleton, nothing else.
		assert.match(
			html,
			/<span class="setting-label">Timezone<\/span><div class="setting-control"><div class="skeleton line"><\/div>/,
		);
		// The bot's Routines section only names the zone and links here.
		const botPage = clean(ssr.renderSettings({ page: "bot", slug: "pi" }));
		assert.doesNotMatch(botPage, /Change time zone<\/button>|Routines run on/);
	});
});

test("General (SSR): Version includes the short git commit when __PI_BOT_COMMIT__ is defined", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-settings-commit-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "settings-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			define: { __PI_BOT_COMMIT__: '"abc1234"' },
			outfile,
			logLevel: "silent",
		});
		const ssr = createRequire(import.meta.url)(outfile) as Ssr;
		const html = clean(ssr.renderSettings({ page: "general" }));
		assert.match(
			html,
			/<span class="setting-label">Version<\/span>.*<span class="setting-value">\d+\.\d+\.\d+ \(abc1234\)<\/span>/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Web search with no service set: plain words — no model vendor's name, and what the choice means (Devin QA 2026-11-23)", () => {
	// The row used to read "Built-in for Anthropic models" and the hint "Anthropic models use built-in search": a vendor's
	// name is jargon to an owner (docs/design.md §10). What stays is what it does and what to do about it.
	assert.equal(BUILT_IN_LABEL, "Built in (models that can search the web do it on their own)");
	assert.equal(BUILT_IN_OPTION, "Built in");
	assert.match(
		BUILT_IN_HINT,
		/^Some models can search the web on their own and keep doing so; others can't search until you choose a search service here\./,
	);
	assert.match(BUILT_IN_HINT, /removes any search key you saved before\.$/);
	for (const words of [BUILT_IN_LABEL, BUILT_IN_OPTION, BUILT_IN_HINT]) {
		assert.doesNotMatch(
			words,
			/Anthropic|OpenAI|\bAPI\b|\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/i,
			words,
		);
	}
	// The row shows the words from that file and nothing about the vendor.
	const row = source("WebSearchRow.tsx");
	assert.match(row, /: (?:tr\()?BUILT_IN_LABEL\)?\}/);
	assert.match(row, /<option value="built-in">\{(?:tr\()?BUILT_IN_OPTION\)?\}<\/option>/);
	assert.match(row, /<p className="hint">\{(?:tr\()?BUILT_IN_HINT\)?\}<\/p>/);
	assert.doesNotMatch(row, /Anthropic/, "no model vendor's name on screen");
});

test("Send with ⌘↵ row (SSR): a role=switch in Appearance, off by default, labelled with this platform's chord, and the sentence under it", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderSettings({ page: "general" }));
		assert.match(
			html,
			/<div class="setting-row"><span class="setting-label">Send with Ctrl\+Enter<\/span><div class="setting-control"><button type="button" role="switch" class="switch bare" aria-checked="false" aria-label="Send with Ctrl\+Enter"><span class="switch-track" aria-hidden="true"><span class="switch-knob"><\/span><\/span><\/button><\/div><\/div><p class="hint">Press Ctrl\+Enter to send your message\. Enter starts a new line\.<\/p>/,
			"the switch, without On/Off text, and the hint with the chord",
		);
		// A server-side render has no platform, so it says Ctrl+Enter (web/src/send-key.ts `macBrowser`); the label is the
		// row's, so the two never disagree.
		assert.equal(
			[...html.matchAll(/role="switch"/g)].length,
			3,
			"spelling, reduce-animations, and send-key switches",
		);
		assert.doesNotMatch(html, /Send with ⌘↵/, "no Mac chord without a Mac");
		assert.doesNotMatch(
			html,
			/aria-checked="true" aria-label="Send with Ctrl\+Enter"/,
			"off until the user turns it on",
		);
		// Nothing about the choice reaches the server: it is this browser's own (localStorage).
		assert.match(
			source("SettingsPages.tsx"),
			/saveSendKey\(next\);\s*setPref\(next\);/,
			"a click stores the choice and shows it at once",
		);
		assert.doesNotMatch(source("SettingsPages.tsx"), /api\.\w+\([^)]*[Ss]endKey/);
	});
});

test("time zone row (SSR): a button `Auto-detect (Asia/Saigon) ▾` that opens a popover — a Search timezone field, then Auto-detect and every zone A–Z, each with the time there now and a ✓ on the chosen one", async () => {
	await withSsr((ssr) => {
		const closed = ssr.renderPicker({ defaultOpen: false }).replaceAll("<!-- -->", "");
		assert.match(
			closed,
			/<button type="button" class="tz-button" aria-haspopup="listbox" aria-expanded="false" aria-busy="false"><span>Asia\/Ho_Chi_Minh<\/span><svg class="icon"/,
		);
		assert.doesNotMatch(closed, /tz-popover|role="listbox"/, "the list waits for the click");
		assert.match(
			ssr.renderPicker({ defaultOpen: false, autoDetected: true }).replaceAll("<!-- -->", ""),
			/<span>Auto-detect \(Asia\/Saigon\)<\/span>/,
			"nobody chose one: the button says so",
		);

		// Open: the search field (combobox) over the list (listbox), at a fixed clock — 01:50 UTC on Mon 18 Nov 2026.
		const html = ssr.renderPicker().replaceAll("<!-- -->", "");
		assert.match(html, /<div class="tz-popover">/);
		assert.match(html, /<div class="tz-search"><svg class="icon"/, "the field has a search icon");
		assert.match(
			html,
			/<input role="combobox" aria-expanded="true" aria-controls="tz-listbox" aria-activedescendant="tz-option-0" aria-autocomplete="list" aria-label="Search timezone" placeholder="Search timezone"/,
		);
		assert.match(
			html,
			/<div class="tz-list" id="tz-listbox" role="listbox" aria-label="Time zones">/,
		);
		// Row 0 is Auto-detect, then every zone A–Z.
		const options = [
			...html.matchAll(
				/<button type="button" id="tz-option-(\d+)" role="option" tabindex="-1" aria-selected="(true|false)"[^>]*>(.*?)<\/button>/g,
			),
		];
		assert.equal(options.length, zoneChoices("Asia/Ho_Chi_Minh", "Asia/Saigon").length + 1);
		assert.match(
			options[0]?.[3] ?? "",
			/^<span class="tz-name">Auto-detect \(Asia\/Saigon\)<\/span>/,
		);
		const names = options
			.slice(1)
			.map((match) => /<span class="tz-name">([^<]*)<\/span>/.exec(match[3] ?? "")?.[1] ?? "");
		assert.deepEqual(names, zoneChoices("Asia/Ho_Chi_Minh", "Asia/Saigon"), "A–Z, nothing missing");
		// Every row says the time there now; the chosen one carries the ✓ (and only it).
		for (const match of options) {
			assert.match(
				match[3] ?? "",
				/<span class="tz-time tnum">\d{1,2}:\d{2} (AM|PM)<\/span>/,
				match[1],
			);
		}
		assert.match(
			html,
			/<button type="button" id="tz-option-1" role="option" tabindex="-1" aria-selected="false" class="tz-option"><span class="tz-name">Africa\/Abidjan<\/span><span class="tz-time tnum">1:50 AM<\/span><\/button>/,
		);
		const checked = options.filter((match) => match[2] === "true");
		assert.equal(checked.length, 1, "one ✓");
		assert.match(
			checked[0]?.[3] ?? "",
			/<span class="tz-name">Asia\/Ho_Chi_Minh<\/span><span class="tz-time tnum">8:50 AM<\/span><svg class="icon"/,
		);
		assert.equal(
			[...html.matchAll(/M3 8\.5l3\.5 3\.5L13 4\.5/g)].length,
			1,
			"the check mark, once",
		);

		// Typing filters the list (case and `_`/spaces do not matter) and offers a way to clear the search.
		const found = ssr.renderPicker({ defaultQuery: "ho chi" }).replaceAll("<!-- -->", "");
		assert.deepEqual(
			[...found.matchAll(/<span class="tz-name">([^<]*)<\/span>/g)].map((match) => match[1]),
			["Auto-detect (Asia/Saigon)", "Asia/Ho_Chi_Minh"],
			"Auto-detect stays first; the search keeps the one zone",
		);
		assert.match(
			found,
			/<button type="button" class="ghost icon-btn tz-clear" aria-label="Clear search"><svg class="icon"/,
		);
		assert.match(
			found,
			/id="tz-option-1"[^>]*data-active="true"/,
			"matching query activates first match",
		);
		assert.doesNotMatch(html, /tz-clear/, "nothing to clear on an empty search");

		// Nothing matches: the list is only Auto-detect (the field is still the way back).
		const none = ssr.renderPicker({ defaultQuery: "zzzz" }).replaceAll("<!-- -->", "");
		assert.equal([...none.matchAll(/role="option"/g)].length, 1);
		assert.match(none, /id="tz-option-0"[^>]*data-active="true"/, "no match activates Auto-detect");

		const pickerSource = source("TimeZonePicker.tsx");
		const pickerHookSource = source("useTimeZonePicker.ts");
		for (const file of [pickerSource, pickerHookSource]) {
			assert.doesNotMatch(file, /useEffect\(\s*\(\)\s*=>\s*setActive\(/);
			assert.doesNotMatch(file, /a new query starts again at the first row/);
		}
		assert.match(
			pickerSource,
			/const updateQuery = \(next: string\): void => \{\s*setQuery\(next\);\s*setActive\(firstActive\(next,/,
		);
		assert.match(pickerSource, /onChange=\{\(event\) => updateQuery\(event\.target\.value\)\}/);
		assert.match(pickerSource, /updateQuery\(""\)/);
	});
});

test("Permissions (SSR): the rule, no placeholder, no switch (the page itself is test/web/permissions.test.ts)", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderSettings({ page: "permissions" }));
		assert.match(html, /Global Approvals mode is a fixed rule/);
		assert.match(html, /App tools set to Auto-review also use your default model/);
		assert.match(html, /Opening an address found in untrusted text still asks in every mode/);
		assert.doesNotMatch(html, /Coming soon/);
		assert.doesNotMatch(html, /<section class="card"|role="switch"|type="checkbox"/);
	});
});

test("Usage (SSR): this week with its range and total, by bot (every bot, nav order, a deleted one by its slug), by model with how it is paid, subscriptions, then the monthly limit", async () => {
	await withSsr((ssr) => {
		const totals = (cost: number, tokens: number, calls = 1, costKnown = true) => ({
			input: tokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			tokens,
			cost,
			calls,
			costKnown,
			cacheMisses: 0,
			cacheShare: 0,
		});
		const days = ["16", "17", "18", "19", "20", "21", "22"].map((d) => ({
			day: `2026-11-${d}`,
			cost: d === "21" ? 2.5 : 0,
			tokens: d === "21" ? 1500 : 0,
			bySource: {
				chat: totals(d === "21" ? 2 : 0, d === "21" ? 1000 : 0),
				routine: totals(d === "21" ? 0.5 : 0, d === "21" ? 500 : 0),
				room: totals(0, 0),
				helper: totals(0, 0),
				job: totals(0, 0),
			},
			byBot: {},
		}));
		const report = {
			timezone: "Asia/Ho_Chi_Minh",
			from: "2026-11-16",
			to: "2026-11-22",
			today: "2026-11-21",
			total: totals(2.5, 1500, 4, false),
			apiCost: 2.5,
			days,
			byBot: [
				{ slug: "pi", ...totals(2, 1000, 2) },
				{ slug: "gone", ...totals(0.5, 500, 2) },
			],
			byModel: [
				{ provider: "anthropic", model: "claude", billing: "api", ...totals(2.5, 1000, 2) },
				{ provider: "openai-codex", model: "gpt", billing: "plan", ...totals(0, 400, 1) },
				{ provider: "local", model: "free", billing: "api", ...totals(0, 100, 1, false) },
			],
			bySource: {
				room: totals(0, 0),
				chat: totals(2, 1000),
				routine: totals(0.5, 500),
				helper: totals(0, 0, 0),
				job: totals(0, 0, 0),
			},
			plans: [{ provider: "openai-codex", ...totals(0, 400, 1) }],
			limit: { monthlyUsd: 2, spent: 2.5, month: "2026-11", resetsOn: "2026-12-01", reached: true },
			names: { pi: "Pi" },
		};
		const html = clean(
			ssr.renderUsage(report, [
				{
					id: "openai-codex",
					label: "ChatGPT Plus/Pro",
					kind: "subscription",
					connected: true,
					models: 3,
				},
			]),
		);
		const ids = [...html.matchAll(/<section class="card" id="([\w-]+)"/g)].map((match) => match[1]);
		assert.deepEqual(
			ids,
			["usage-plans", "usage-limit", "usage-week", "usage-by-bot", "usage-by-model"],
			"Subscriptions, the limit, the chart, then the tables",
		);
		const fold = html.match(/<details id="usage-details"[^>]*>/)?.[0] ?? "";
		assert.ok(fold && !/\sopen/.test(fold), "the detail tables are one native fold, closed");
		assert.ok(
			html.indexOf('id="usage-by-bot"') > html.indexOf(fold) &&
				html.indexOf('id="usage-by-model"') < html.indexOf("</details>"),
			"both tables sit inside that fold",
		);
		assert.ok(
			html.indexOf('id="usage-week"') < html.indexOf(fold),
			"the chart is not inside the fold",
		);
		assert.match(html, /\$2\.50.*Nov 16 – Nov 22/, "the week's total and its range");
		assert.match(html, /aria-pressed="true">By source/);
		assert.match(html, /aria-pressed="false">By bot/);
		assert.match(html, /class="usage-stack"/);
		assert.match(html, /You<\/span><span>\$2\.00<\/span><span>80%/);
		assert.match(html, /Group chats/);
		assert.match(html, /Jobs/);
		assert.match(html, /class="usage-chart"[^>]*aria-hidden="true"/);
		assert.match(html, /<table class="sr-only"><caption>Daily usage by source/);
		assert.match(
			html,
			/<th>Nov 21<\/th><td>\$2\.00<\/td><td>\$0\.50<\/td><td>\$0\.00<\/td><td>\$0\.00<\/td><td>\$2\.50/,
		);
		const chart = html.slice(
			html.indexOf('class="usage-chart"'),
			html.indexOf("Reported API key spend"),
		);
		assert.equal([...chart.matchAll(/class="usage-hit"/g)].length, 6);
		assert.match(chart, /Nov 22/);
		assert.doesNotMatch(chart, /<th>Nov 22/);
		const points = chart.match(/<polygon[^>]*points="([^"]*)"/)?.[1]?.split(" ") ?? [];
		assert.equal(points.length, 12);
		assert.ok(points.every((point) => Number(point.split(",")[0]) <= 320));
		assert.match(html, /Some models don(&#x27;|')t report a price/);
		const warnedHtml = clean(
			ssr.renderUsage(
				{
					...report,
					limit: {
						monthlyUsd: 10,
						spent: 8.5,
						month: "2026-11",
						resetsOn: "2026-12-01",
						warned: true,
						reached: false,
					},
				},
				[],
			),
		);
		assert.match(
			warnedHtml,
			/class="limit-warning"[^>]*>Warning: You have used 80% of this month(&#x27;|')s limit \(\$8\.50 of \$10\.00\)\./,
		);
		const byBot = html.slice(
			html.indexOf('id="usage-by-bot"'),
			html.indexOf('id="usage-by-model"'),
		);
		const names = [...byBot.matchAll(/<tr><td>(.*?)<\/td>/g)].map((match) => match[1]);
		assert.deepEqual(names, [
			"Pi",
			"Zed",
			"Scout",
			"&lt;b&gt;Evil&lt;/b&gt;",
			"Newbie",
			"gone (deleted)",
		]);
		assert.match(byBot, /<td>Pi<\/td><td>1000<\/td><td>2<\/td><td>\$2\.00<\/td>/);
		const byModel = html.slice(html.indexOf('id="usage-by-model"'), html.indexOf("</details>"));
		assert.match(byModel, /anthropic\/claude<\/td><td>API key<\/td>/);
		assert.match(
			byModel,
			/openai-codex\/gpt<\/td><td>Subscription<\/td><td>400<\/td><td>1<\/td><td>In your plan/,
		);
		assert.match(
			byModel,
			/local\/free<\/td><td>API key<\/td><td>100<\/td><td>1<\/td><td>Unknown/,
			"tokens, no made-up dollars",
		);
		assert.match(
			html,
			/ChatGPT Plus\/Pro.*This week: 400 tokens · 1 request.*Included in your plan/,
		);
		assert.match(html, /Spent this month: \$2\.50 of \$2\.00\. Starts again on December 1\./);
		const past = clean(ssr.renderUsage({ ...report, from: "2026-11-09", to: "2026-11-15" }));
		assert.match(past, /Nov 9 – Nov 15: 400 tokens · 1 request/);
		assert.doesNotMatch(past, /This week: 400 tokens/);
		assert.match(html, /role="status"[^>]*>Limit reached\./);
		const tokenReport = {
			...report,
			total: totals(0, 1500),
			bySource: {
				...report.bySource,
				chat: totals(0, 1000),
				routine: totals(0, 0),
				helper: totals(0, 500),
			},
			byBot: Array.from({ length: 7 }, (_, i) => ({
				slug: `bot-${i}`,
				...totals(0, (7 - i) * 10),
			})),
			days: days.map((day) => ({
				...day,
				byBot: Object.fromEntries(
					Array.from({ length: 7 }, (_, i) => [`bot-${i}`, { cost: 0, tokens: 7 - i }]),
				),
			})),
		};
		const tokenHtml = clean(ssr.renderUsage(tokenReport));
		assert.match(tokenHtml, /1500 tokens/);
		assert.match(tokenHtml, /Bots asking bots/);
		const botChart = clean(ssr.renderCharts(tokenReport, "bot"));
		assert.match(botChart, /Other bots/);
		assert.match(botChart, /Daily usage by bot/);
		assert.match(botChart, /<th>Nov 21<\/th><td>7 tokens/);
		assert.doesNotMatch(botChart, />bot-5</);
		const namedReport = {
			...tokenReport,
			byBot: tokenReport.byBot.map((row, i) => ({
				...row,
				slug: i === 0 ? "Other bots" : row.slug,
			})),
		};
		const namedSeries = usageSeries(namedReport, (slug) => slug, "bot");
		assert.equal(new Set(namedSeries.map((row) => row.id)).size, 6);
		assert.deepEqual(
			namedSeries.filter((row) => row.name === "Other bots").map((row) => [row.id, row.total]),
			[
				["bot:Other bots", 70],
				["__other", 30],
			],
		);
		assert.deepEqual(
			usageSeries({ ...namedReport, byBot: [] }, (slug) => slug, "bot"),
			[],
		);
		const namedChart = clean(ssr.renderCharts(namedReport, "bot"));
		assert.equal([...namedChart.matchAll(/<span>Other bots<\/span>/g)].length, 2);
		assert.equal([...namedChart.matchAll(/<polygon class="usage-s[0-5]"/g)].length, 6);
		const empty = clean(
			ssr.renderUsage({
				...report,
				total: totals(0, 0, 0),
				byBot: [],
				plans: [],
				days: days.map((day) => ({ ...day, cost: 0, tokens: 0 })),
				bySource: {
					chat: totals(0, 0),
					routine: totals(0, 0),
					room: totals(0, 0),
					helper: totals(0, 0),
					job: totals(0, 0),
				},
			}),
		);
		assert.match(empty, /No usage this week/);
		assert.doesNotMatch(
			empty,
			/usage-empty|usage-chart|usage-stack|usage-toggle/,
			"no empty chart",
		);
		assert.match(html, /class="usage-chart"/, "the chart shows when there is data");
		assert.doesNotMatch(empty, /Bots asking bots/);
	});
});

test("narrow: the dialog fills the screen and the nav is the first screen (its own h1); a page opens full width with a back arrow and no nav", async () => {
	await withSsr((ssr) => {
		const nav = clean(ssr.renderSettings({ page: "index" }, true));
		assert.match(
			nav,
			/^<dialog id="settings-dialog" class="settings-modal narrow" aria-labelledby="settings-nav-title">/,
		);
		assert.match(nav, /<div class="settings narrow">/);
		assert.match(nav, /<h1 id="settings-nav-title" tabindex="-1">Settings<\/h1>/);
		assert.equal([...nav.matchAll(/<h1[ >]/g)].length, 1);
		assert.doesNotMatch(nav, /class="settings-page"/, "no page next to the nav");
		assert.equal(links(nav).length, 12);
		assert.equal(links(nav).filter((link) => link[2] === "page").length, 0, "nothing is open yet");
		assert.doesNotMatch(nav, /back-to-chat|Back to chat/, "the close × is the way out");

		const opened = clean(ssr.renderSettings({ page: "bot", slug: "scout" }, true));
		assert.doesNotMatch(opened, /<nav/, "the page is the whole screen");
		assert.match(
			opened,
			/<a class="back-arrow" href="#\/settings"><svg[^>]*>.*<\/svg><span class="sr-only">All settings<\/span><\/a>/,
		);
		assert.match(opened, /<h1 id="settings-page-title" tabindex="-1">Scout<\/h1>/);
		assert.equal([...opened.matchAll(/<h1[ >]/g)].length, 1);
		assert.match(opened, /id="about"/);
		// The dialog names the page it shows, and the close × is there on both screens.
		assert.match(opened, /aria-labelledby="settings-page-title"/);
		assert.match(
			opened,
			/<button type="button" class="ghost icon-btn" aria-label="Close settings">/,
		);

		const wide = clean(ssr.renderSettings({ page: "bot", slug: "scout" }, false));
		assert.doesNotMatch(wide, /back-arrow/, "wide: the nav is beside the page, no arrow");
		assert.match(wide, /^<dialog id="settings-dialog" class="settings-modal" aria-labelledby=/);
		assert.doesNotMatch(wide, /aria-modal|role="dialog"|settings-backdrop/, "a native modal only");
	});
});

test("every Settings view: no style attribute, no <style>, no raw HTML from names", async () => {
	await withSsr((ssr) => {
		const views = [
			ssr.renderSettings({ page: "general" }),
			ssr.renderSettings({ page: "permissions" }),
			ssr.renderSettings({ page: "usage" }),
			ssr.renderSettings({ page: "bot", slug: "<b>x" }),
			ssr.renderSettings({ page: "index" }, true),
			ssr.renderAccountMenu(),
			ssr.renderSidebar(),
		];
		for (const html of views) {
			assert.doesNotMatch(html.replaceAll(' style="--blob-dot:#1c1a17"', ""), /\sstyle="/);
			assert.doesNotMatch(html, /<style[\s>]/);
			assert.doesNotMatch(html, /<b>Evil|<b>x/);
		}
		const evil = clean(ssr.renderSettings({ page: "bot", slug: "<b>x" }));
		assert.match(evil, /<h1 id="settings-page-title" tabindex="-1">&lt;b&gt;Evil&lt;\/b&gt;<\/h1>/);
	});
});

test("account menu (SSR): weekly usage, Settings, Install app and Log out; account button stays at the bottom", async () => {
	await withSsr((ssr) => {
		const menu = clean(ssr.renderAccountMenu());
		assert.match(menu, /^<div class="menu" role="menu" aria-label="Account">/);
		assert.match(
			menu,
			/<span class="menu-label">Usage this week<\/span><span class="menu-hint">Loading…<\/span>/,
		);
		assert.deepEqual(
			[
				...menu.matchAll(
					/<button type="button" role="menuitem" tabindex="-1" class="menu-item(?: sep)?">(?:<svg[^>]*>.*?<\/svg>)?<span>([^<]*)<\/span><\/button>/g,
				),
			].map((m) => m[1]),
			["Settings", "Install app", "Log out"],
		);
		assert.equal([...menu.matchAll(/<svg[^>]*aria-hidden="true"/g)].length, 4, "one icon each");
		assert.match(menu, /<hr class="menu-sep"\/>/, "a line before Log out");
		assert.doesNotMatch(menu, /Upgrade|Add account/);
		const chat = clean(ssr.renderSidebar(false));
		// P1c (Grok Bot S37): the footer is one row — the account avatar, then the Connect apps pill with its words.
		assert.match(
			chat,
			/<div class="sidebar-foot"><button type="button" class="ghost side-btn account-button" aria-haspopup="menu" aria-expanded="false"><span class="account-disc" aria-hidden="true"><svg[^>]*>.*<\/svg><\/span><span class="sr-only">Account<\/span><span class="side-tip" aria-hidden="true">Account<\/span><\/button><button type="button" class="ghost connect-pill">Connect apps<\/button><\/div>/,
		);
		assert.doesNotMatch(chat, /Log out/, "Log out is in the menu, not in the sidebar");
		assert.doesNotMatch(chat, /role="menu"/, "closed until asked for");
		assert.match(chat, /<button type="button" class="row selected" aria-current="true">/);
		const settings = clean(ssr.renderSidebar(true));
		assert.doesNotMatch(
			settings,
			/class="row selected"|aria-current="true"/,
			"the chat is not what is open",
		);
	});
});

// ───────────────────────────── wiring (source text: no DOM here) ─────────────────────────────

test("wiring (source text only, not run in a browser): ⌘, and Esc listener, hash and popstate sync, three ways in, the dialog over an inert chat, the focus in and back out", () => {
	const app = source("App.tsx");
	const shortcuts = source("useKeyboardShortcuts.ts");
	const hashRoute = source("useHashRoute.ts");
	const seenSync = source("useSeenSync.ts");
	// Keyboard: one window listener, the pure rule decides; menus and dialogs count as overlays.
	assert.match(shortcuts, /window\.addEventListener\("keydown", onKey\)/);
	assert.match(shortcuts, /settingsShortcut\(event, \{ inSettings: settingsOpen, overlayOpen \}\)/);
	// A menu or another modal counts as an overlay by its own selectors: a native `<dialog>[open]` and the Settings dialog
	// itself is not one (its own Esc is the one being decided here).
	assert.match(
		shortcuts,
		/querySelector\(\s*'\[role="menu"\], \[role="dialog"\], \[role="alertdialog"\], dialog\[open\]:not\(#settings-dialog\)',?\s*\)/,
	);
	assert.match(shortcuts, /if \(action === "open"\) openSettings\(\);\s*else leaveSettings\(\);/);
	// The address bar is the place: reload parses it, Back and links change it.
	assert.match(hashRoute, /useState<Place>\(placeNow\)/);
	assert.match(hashRoute, /parsePlace\(window\.location\.hash\)/);
	assert.match(hashRoute, /addEventListener\("hashchange", sync\)/);
	assert.match(hashRoute, /addEventListener\("popstate", sync\)/);
	assert.match(hashRoute, /window\.history\.pushState\(null, "", url\)/);
	assert.match(hashRoute, /window\.history\.replaceState\(null, "", url\)/);
	assert.match(
		hashRoute,
		/window\.location\.pathname \+ window\.location\.search/,
		"the chat URL has no hash",
	);
	// Ways in: the account menu (Settings and Usage) and the bot menu (Sidebar), an error action's "Edit websites".
	assert.match(app, /onOpenSettings=\{openSettings\}/);
	assert.match(app, /onOpenUsage=\{\(\) => \{\s*navigate\(\{ page: "usage" \}\);/);
	assert.doesNotMatch(app, /onOpenAbout/, "the header's About button is gone (P1a)");
	assert.match(app, /setSitesAsk\(\(count\) => count \+ 1\);\s*openSettings\(current\.slug\)/);
	// Settings is a dialog over the chat: the chat stays on screen (its draft, scroll and live stream are untouched) but
	// is inert for the keyboard and a screen reader, and the dialog is drawn beside it, not inside it.
	assert.match(
		app,
		/<div\s+ref=\{shell\}\s+className=\{\["app", compact \? "rail" : "", navOpen \? "nav-open" : ""\][\s\S]*inert=\{settingsOpen\}/,
	);
	assert.doesNotMatch(app, /workspace away|\baway\b/, "the chat is dimmed, not hidden");
	assert.match(app, /\{settingsOpen \? \(\s*<Settings/);
	assert.ok(
		app.indexOf("<Settings") > app.indexOf("</main>"),
		"the dialog is a sibling of the shell, over it",
	);
	assert.match(app, /onBack=\{leaveSettings\}/);
	// Back in the chat: focus goes to the bot's name (from the dialog, which is what closes — see Settings.tsx below).
	assert.doesNotMatch(
		app,
		/querySelector<HTMLElement>\("\.chat-head h1"\)/,
		"the dialog gives it back",
	);
	assert.doesNotMatch(
		hashRoute,
		/querySelector<HTMLElement>\("\.chat-head h1"\)/,
		"the dialog gives it back",
	);
	assert.doesNotMatch(
		shortcuts,
		/querySelector<HTMLElement>\("\.chat-head h1"\)/,
		"the dialog gives it back",
	);
	// The open bot still counts as seen while the dialog is over it (its replies raise no unread dot there).
	assert.match(
		seenSync,
		/const lookingAt = selected;\s*useEffect\(\(\) => \{\s*if \(!bots \|\| page === "inbox"\) return;\s*const next = markSeen\(seenRef\.current, bots, lookingAt\);/,
	);
	// A deleted bot's page gives way to General.
	assert.match(app, /place\.page === "bot" && place\.slug === slug/);

	const sidebar = source("Sidebar.tsx");
	assert.match(
		sidebar,
		/action === "settings"\) props\.onOpenSettings\?\.\(bot\.slug\)/,
		"bot menu: Settings…",
	);
	assert.match(
		sidebar,
		/if \(action === "settings"\) props\.onOpenSettings\?\.\(\);\s*else if \(action === "usage"\) props\.onOpenUsage\?\.\(\);\s*else if \(action === "install"\) \{[\s\S]*?\} else if \(action === "logout"\) props\.onLogout\(\)/,
	);
	assert.match(sidebar, /aria-haspopup="menu"/);
	assert.match(sidebar, /<AccountMenu\b/);
	assert.match(source("AccountMenu.tsx"), /label=(?:"Account"|\{tr\("Account"\)\})/);
	assert.match(sidebar, /\babove\b/, "the account menu opens upward");

	// The header's "About <bot>" button is gone (P1a): the bot's page is still reached from its menu, the account menu
	// and ⌘, — asserted above and below — and the header is the pill alone. The pill is the info pane's toggle: a button
	// inside the h1 (the h1 stays focusable: dialog.ts falls back to it), not a div (docs/info-pane-plan.md).
	const chatSource = source("Chat.tsx");
	for (const name of [
		"Chat.tsx",
		"useChatApprovals.ts",
		"useChatAvatar.ts",
		"useComposeFill.ts",
		"useChatScroll.ts",
	]) {
		assert.doesNotMatch(source(name), /onOpenAbout|About \$\{name\}/, name);
		assert.doesNotMatch(source(name), /<div className="bot-pill">/, name);
	}
	assert.match(
		chatSource,
		/<h1 tabIndex=\{-1\}>\s*<button\s*type="button"\s*className="bot-pill"\s*aria-expanded=\{props\.infoOpen\}\s*aria-controls="info-pane"\s*onClick=\{props\.onToggleInfo\}\s*>/,
	);
	const roomSource = source("RoomChat.tsx");
	assert.doesNotMatch(roomSource, /<div className="bot-pill">/);
	assert.match(
		roomSource,
		/<h1 tabIndex=\{-1\}>\s*<button\s*type="button"\s*className="bot-pill"\s*aria-expanded=\{props\.infoOpen\}\s*aria-controls="info-pane"\s*onClick=\{props\.onToggleInfo\}\s*>/,
	);

	// The Websites request is taken on arrival and reset, so coming back to the page later does not focus again.
	const sites = source("Sites.tsx");
	assert.match(
		sites,
		/if \(focusRequest === 0\) return;\s*input\.current\?\.scrollIntoView\?\.\(\{ block: "center" \}\);\s*input\.current\?\.focus\(\);\s*onFocused\?\.\(\);/,
	);
	assert.match(app, /onFocusedSites=\{\(\) => setSitesAsk\(0\)\}/);

	// Connect apps' "Open Secure access" goes to Computer (not General) and closes the narrow nav.
	assert.match(
		app,
		/onOpenSecureAccess=\{\(\) => \{\s*setConnectApps\(undefined\);\s*navigate\(\{ page: "computer" \}\);\s*setNavOpen\(false\);\s*\}\}/,
	);
	// The bot page's Computer access hint points at Permissions, where the rule now lives: one link, outside the label.
	const computerRow = source("ComputerRow.tsx");
	assert.equal((computerRow.match(/<a href=/g) ?? []).length, 1);
	assert.match(
		computerRow,
		/<p className="hint">\s*(?:\{tr\(')?Same as your setting follows "Run commands and change files" in(?:'\)\})?\{" "\}\s*<a href=\{formatPlace\(\{ page: "permissions" \}\)\}>(?:\{tr\(")?Permissions(?:"\)\})?<\/a>\./,
	);
	assert.doesNotMatch(
		computerRow,
		/<label[^>]*>[\s\S]*?<a href=[\s\S]*?<\/label>/,
		"no link inside the label",
	);

	const settings = source("Settings.tsx");
	// The shared native modal, named by the page's h1 (or the nav's on a narrow screen), closed by the × and by the app's
	// own Esc rule (so the native request is swallowed here rather than closing it twice).
	assert.match(
		settings,
		/<Modal\s+id="settings-dialog"\s+className=\{narrow \? "settings-modal narrow" : "settings-modal"\}\s+labelledBy=\{shown \? "settings-page-title" : "settings-nav-title"\}\s+onClose=\{onBack\}\s+escapeCloses=\{false\}/,
	);
	assert.doesNotMatch(settings, /aria-modal|role="dialog"|settings-backdrop/);
	assert.match(
		settings,
		/<button\s*type="button"\s*className="ghost icon-btn"\s*aria-label=(?:"Close settings"|\{tr\("Close settings"\)\})\s*onClick=\{onBack\}\s*>/,
	);
	assert.match(
		settings,
		/<h1 id="settings-page-title" ref=\{heading\} tabIndex=\{-1\}>/,
		"the h1 can take the focus",
	);
	assert.match(settings, /<h1 id="settings-nav-title" ref=\{props\.headingRef\} tabIndex=\{-1\}>/);
	assert.match(
		settings,
		/useEffect\(\(\) => \{\s*if \(websites\.current && shown\?\.page === "bot"\) return;[\s\S]*heading\.current\?\.focus\(\);\s*\}, \[where\]\)/,
	);
	// Tab containment and the focus return are the native modal's now; the app keeps its own opener fallback for the narrow
	// drawer, which Modal.tsx calls through dialog.ts (P1b, docs/grok-parity-plan.md §6).
	assert.match(settings, /import \{ restoreFocus \} from "\.\/dialog\.ts";/);
	assert.match(settings, /return \(\) => restoreFocus\(opener\)/);
	assert.doesNotMatch(settings, /trapTab/);
	const dialog = readFileSync(path.join(root, "web/src/dialog.ts"), "utf8");
	assert.match(dialog, /if \(event\.key !== "Tab" \|\| !container\) return;/);
	assert.match(dialog, /const target = tabTarget\(items\.length, active, event\.shiftKey\);/);
	assert.match(
		dialog,
		/else document\.querySelector<HTMLElement>\("\.chat-head h1"\)\?\.focus\(\);/,
		"a reload has no opener: the chat's name takes the focus",
	);
	assert.match(settings, /window\.matchMedia\(NARROW_QUERY\)/);
	assert.match(settings, /aria-current=\{props\.current \? "page" : undefined\}/);
});

test("the old right panel is gone and the info pane replaced it (user's 2026-11-18 reversal, docs/info-pane-plan.md): no BotPanel or its state, an InfoPane inside the shell, and the web sources keep the no-style, no-innerHTML rules", () => {
	assert.equal(existsSync(path.join(root, "web/src/BotPanel.tsx")), false);
	assert.equal(
		existsSync(path.join(root, "web/src/BotPage.tsx")),
		true,
		"its sections moved to the bot's page",
	);
	assert.equal(existsSync(path.join(root, "web/src/InfoPane.tsx")), true, "the new pane");
	for (const name of [
		"App.tsx",
		"Chat.tsx",
		"useChatApprovals.ts",
		"useChatAvatar.ts",
		"useComposeFill.ts",
		"useChatScroll.ts",
		"RoomChat.tsx",
		"Sidebar.tsx",
		"useLongPress.ts",
		"useSidebarPreview.ts",
		"useSidebarRefocus.ts",
		"Settings.tsx",
		"BotPage.tsx",
		"InfoPane.tsx",
		"useWide.ts",
		"useInfoPaneModal.ts",
		"useComputer.ts",
		"useLibraryHover.ts",
		"useLibrary.ts",
		"AvatarEditor.tsx",
		"AvatarPick.tsx",
	]) {
		const text = source(name);
		assert.doesNotMatch(
			text,
			/BotPanel|PanelState|panelOpen|onOpenPanel|panel-slot|panel-scrim|aria-controls="bot-panel"/,
			name,
		);
		assert.doesNotMatch(text, /style=\{|innerHTML/, name);
	}
	// The pane sits beside the chat inside the shell that goes inert under Settings (it is not a sibling of <Settings>), and
	// Settings stays a dialog.
	const app = source("App.tsx");
	assert.match(app, /<BotInfoPane\s+bot=\{bot\}/);
	assert.match(app, /<RoomInfoPane\s+room=\{room\}/);
	assert.ok(
		app.indexOf("<Workspace") < app.lastIndexOf("</main>") &&
			app.lastIndexOf("</main>") < app.indexOf("<Settings"),
		"the workspaces (which hold the pane) are inside the inert shell, Settings outside",
	);
	assert.match(app, /inert=\{settingsOpen\}/);
	const pane = source("InfoPane.tsx");
	assert.match(pane, /<aside\s+id="info-pane"/);
	assert.match(pane, /aria-label=\{label\}/);
	assert.match(pane, /label=\{`About \$\{name\}`|label=\{tr\("About \{name\}", \{ name \}\)\}/);
	// Settings › bot page keeps the avatar display-only: no second editor.
	assert.doesNotMatch(source("BotPage.tsx"), /AvatarEditor|AvatarPickers|patchBot\([^)]*avatar/);
	assert.doesNotMatch(css, /\.panel(?:-slot|-scrim|-top)?\b|open-panel/);
	assert.match(css, /\.info-pane \{[^}]*width: 330px;/, "a 330px column beside the chat");
	assert.match(css, /\.settings-column \{[^}]*max-width: 720px;/);
	// The chat is dimmed by the dialog's backdrop, not hidden: no "away" state left anywhere.
	assert.doesNotMatch(css, /\.workspace\.away|\baway\b/);
	assert.match(css, /dialog::backdrop \{[^}]*background: var\(--scrim\);/);
});
