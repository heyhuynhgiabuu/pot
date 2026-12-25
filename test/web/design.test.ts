// docs/design.md, the mechanical rules (M2.2b): token contrast (§2, §11), vocabulary (§10), no inline styles or raw
// HTML, no divider borders between areas, the slash guard (§7), and the pure logic behind the sidebar (§3), avatars
// (§11) and the new-bot form (§12). Views are server-rendered through esbuild like test/web/render.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	AVATAR_COLORS,
	PRIMARY_SLUG,
	RESERVED_SLUGS,
	AVATAR_SHAPES as SERVER_AVATAR_SHAPES,
	slugFromName as serverSlugFromName,
} from "../../src/core/bots.ts";
import { MAX_NAME_CHARS, MAX_ROLE_CHARS } from "../../src/web/api.ts";
import { SIGN_IN_FAILED_HTML, SIGN_IN_REQUIRED_HTML, SIGNED_IN_HTML } from "../../src/web/page.ts";
import type { BotInfo } from "../../web/src/api.ts";
import {
	AVATAR_COLOURS,
	AVATAR_PALETTE,
	AVATAR_SHAPES,
	accentClass,
	avatarGlyph,
	avatarIndex,
	avatarInitial,
	BLOB_EYES,
	defaultAvatar,
	displayName,
	GLYPH_IDS,
	PI_WALKER_DOT_Y,
	PI_WALKER_EYES,
	PI_WALKER_PATH,
	PRIMARY_AVATAR,
	ROLE_TITLE_MAX,
	roleTitle,
	SHAPE_NAMES,
	storedAvatar,
} from "../../web/src/avatar.ts";
import { guardSlash, messagePlaceholder } from "../../web/src/composer.ts";
import { firstSentence } from "../../web/src/format.ts";
import {
	NAME_MAX,
	nameTaken,
	parseSites,
	RESERVED_ADDRESSES,
	ROLE_MAX,
	roleProblem,
	siteLabel,
	slugFromName,
} from "../../web/src/newbot.ts";
import {
	isUnread,
	layout,
	loadSeen,
	markSeen,
	parseSeen,
	relativeTime,
	rowSentence,
	SEEN_KEY,
	saveSeen,
	sectionOf,
} from "../../web/src/sidebar.ts";
import type { EntryDto, LiveDto } from "../../web/src/state.ts";
import { uiCss } from "../helpers/ui-css.ts";
import { readConnectAppsSources } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();

test("Appearance switches have a visible track and knob in forced colors in either state", () => {
	const rules = [...css.matchAll(/@media \(forced-colors: active\) \{([\s\S]*?)\n\}/g)]
		.map((block) => block[1])
		.join("\n");
	assert.match(
		rules,
		/\.setting-group\[aria-labelledby="appearance-title"\] \.switch \.switch-track \{\s*padding: 1px;\s*border: 1px solid ButtonText;/,
	);
	assert.match(
		rules,
		/\.setting-group\[aria-labelledby="appearance-title"\] \.switch \.switch-knob \{\s*border: 2px solid ButtonText;/,
	);
	assert.match(css, /\.switch\.on \.switch-knob \{\s*transform: translateX\(14px\);/);
});

// ───────────────────────────── tokens and contrast ─────────────────────────────

type Tokens = Record<string, string>;

function declarations(block: string): Tokens {
	const out: Tokens = {};
	for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
		out[match[1] as string] = (match[2] as string).trim();
	}
	return out;
}

/** The light tokens (first `:root` block) and the dark overrides (by effective theme). */
function themes(): { light: Tokens; dark: Tokens } {
	const lightBlock = /:root\s*\{([^}]*)\}/.exec(css)?.[1];
	const darkBlock = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)?.[1];
	assert.ok(lightBlock, "light token block");
	assert.ok(darkBlock, "dark token block");
	const light = declarations(lightBlock);
	return { light, dark: { ...light, ...declarations(darkBlock) } };
}

function luminance(hex: string): number {
	assert.match(hex, /^#[0-9a-f]{6}$/i, `a 6-digit hex colour, got ${hex}`);
	const channels = [1, 3, 5].map((index) => {
		const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
		return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	});
	return (
		0.2126 * (channels[0] as number) +
		0.7152 * (channels[1] as number) +
		0.0722 * (channels[2] as number)
	);
}

function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
}

test("design tokens: the CSS-only system dark fallback matches the explicit dark theme", () => {
	const fallbackBlock =
		/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{([^}]*)\}/.exec(
			css,
		)?.[1];
	assert.ok(fallbackBlock, "fallback applies only without a resolved theme");
	const { light, dark } = themes();
	assert.deepEqual({ ...light, ...declarations(fallbackBlock) }, dark);
	assert.match(fallbackBlock, /\bcolor-scheme:\s*dark;/);
});

test("design tokens: the spec table's values are what app.css declares (light and dark)", () => {
	const { light, dark } = themes();
	const spec: Record<string, [string, string]> = {
		"--canvas": ["#f5f4f2", "#141312"],
		"--sheet": ["#fcfbf9", "#1a1917"],
		"--raised": ["#fffffe", "#242321"],
		"--sunken": ["#eeece8", "#272624"],
		"--ink": ["#1c1a17", "#f2f0ec"],
		"--ink-2": ["#5c5852", "#b8b4ad"],
		"--ink-3": ["#69645d", "#a09c95"],
		"--line": ["#e2dfda", "#33312e"],
		"--link": ["#2f4f7f", "#7c9ccb"],
		"--ok": ["#17703f", "#4cc38a"],
		"--warn": ["#8f5200", "#e5a03a"],
		"--bad": ["#b92b27", "#ff7b7b"],
		"--attention": ["#b83a0a", "#f47a3f"],
		"--user-bubble": ["#ebe7dd", "#2a2a30"],
	};
	for (const [name, [lightValue, darkValue]] of Object.entries(spec)) {
		assert.equal(light[name]?.toLowerCase(), lightValue, `${name} (light)`);
		assert.equal(dark[name]?.toLowerCase(), darkValue, `${name} (dark)`);
	}
	assert.match(light["--hover"] ?? "", /28 26 23 \/ 4%/);
	assert.match(light["--selected"] ?? "", /28 26 23 \/ 7%/);
	assert.match(dark["--hover"] ?? "", /255 255 255 \/ 5%/);
	assert.match(dark["--selected"] ?? "", /255 255 255 \/ 8%/);
});

test("contrast: --ink, --ink-2 and --ink-3 are at least 4.5:1 on --canvas, --sheet and --raised in both themes", () => {
	const { light, dark } = themes();
	let pairs = 0;
	for (const [theme, tokens] of [
		["light", light],
		["dark", dark],
	] as const) {
		for (const ink of ["--ink", "--ink-2", "--ink-3"]) {
			for (const surface of ["--canvas", "--sheet", "--raised"]) {
				const ratio = contrast(tokens[ink] as string, tokens[surface] as string);
				assert.ok(ratio >= 4.5, `${theme}: ${ink} on ${surface} is ${ratio.toFixed(2)}:1`);
				pairs++;
			}
		}
	}
	assert.equal(pairs, 18);
});

test("contrast: status colours and the link on the sheet and canvas, code colours on --sunken, ink on --sunken and the user bubble (both themes)", () => {
	const { light, dark } = themes();
	for (const [theme, tokens] of [
		["light", light],
		["dark", dark],
	] as const) {
		for (const colour of ["--link", "--ok", "--warn", "--bad", "--attention"]) {
			for (const surface of ["--canvas", "--sheet"]) {
				const ratio = contrast(tokens[colour] as string, tokens[surface] as string);
				assert.ok(ratio >= 4.5, `${theme}: ${colour} on ${surface} is ${ratio.toFixed(2)}:1`);
			}
		}
		for (const colour of [
			"--hl-comment",
			"--hl-keyword",
			"--hl-string",
			"--hl-number",
			"--hl-title",
			"--hl-attr",
			"--ink",
			"--ink-2",
			"--ink-3",
		]) {
			const ratio = contrast(tokens[colour] as string, tokens["--sunken"] as string);
			assert.ok(ratio >= 4.5, `${theme}: ${colour} on --sunken is ${ratio.toFixed(2)}:1`);
		}
		const bubble = contrast(tokens["--ink"] as string, tokens["--user-bubble"] as string);
		assert.ok(bubble >= 4.5, `${theme}: --ink on --user-bubble is ${bubble.toFixed(2)}:1`);
		for (const surface of ["--sheet", "--user-bubble", "--sunken"]) {
			const prose = contrast(tokens["--ink-prose"] as string, tokens[surface] as string);
			assert.ok(prose >= 4.5, `${theme}: --ink-prose on ${surface} is ${prose.toFixed(2)}:1`);
		}
		const codeChip = contrast(tokens["--ink"] as string, tokens["--code-bg"] as string);
		assert.ok(codeChip >= 4.5, `${theme}: --ink on --code-bg is ${codeChip.toFixed(2)}:1`);
		const codeLink = contrast(tokens["--link"] as string, tokens["--code-bg"] as string);
		assert.ok(codeLink >= 4.5, `${theme}: --link on --code-bg is ${codeLink.toFixed(2)}:1`);
		const codeMuted = contrast(tokens["--ink-2"] as string, tokens["--code-bg"] as string);
		assert.ok(codeMuted >= 4.5, `${theme}: --ink-2 on --code-bg is ${codeMuted.toFixed(2)}:1`);
	}
	assert.ok(
		contrast(dark["--ink"] as string, dark["--sheet"] as string) >
			contrast(dark["--ink-prose"] as string, dark["--sheet"] as string),
		"dark: --ink stays brighter than --ink-prose on --sheet so bold and headings stand out",
	);
});

test("contrast: white text on every one of the 8 avatar colours is at least 4.5:1, and avatar.ts picks among exactly those", () => {
	const { light, dark } = themes();
	for (const tokens of [light, dark]) {
		for (let index = 0; index < AVATAR_COLOURS; index++) {
			const colour = tokens[`--av-${index}`];
			assert.ok(colour, `--av-${index} is declared`);
			const ratio = contrast("#ffffff", colour);
			assert.ok(ratio >= 4.5, `white on --av-${index} (${colour}) is ${ratio.toFixed(2)}:1`);
			assert.match(css, new RegExp(`\\.av-${index}\\s*\\{\\s*background: var\\(--av-${index}\\);`));
		}
		assert.equal(tokens["--av-8"], undefined, "no ninth colour");
	}
	assert.equal(AVATAR_COLOURS, 8);
});

test("css: no divider borders between areas (sidebar, main, header, chat, dock, composer area, transcript, settings, its nav and page carry no border)", () => {
	for (const selector of [
		".app",
		".sidebar",
		".sidebar-scroll",
		".sidebar-foot",
		".main",
		".workspace",
		".chat",
		".chat-head",
		".transcript",
		".dock",
		".composer-area",
		".settings",
		".settings-nav",
		".settings-page",
		".desk-section",
	]) {
		const escaped = selector.replace(/[.\\-]/g, "\\$&");
		const rules = [...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "g"))];
		assert.ok(rules.length > 0, `${selector} has a rule`);
		for (const rule of rules) assert.doesNotMatch(rule[1] ?? "", /border(?!-radius)/, selector);
	}
	assert.doesNotMatch(css, /box-shadow:[^;]*inset/, "no inset-shadow lines either");
});

test("css: tokens first, then the organised sections; no hard-coded colours outside the token block", () => {
	const order = [
		"1 · tokens",
		"2 · base",
		"3 · layout",
		"4 · sidebar",
		"5 · header",
		"6 · chat column",
		"7 · composer",
		"8 · settings dialog",
		"9 · modal",
		"10 · markdown and code",
		"11 · motion",
	].map((name) => css.indexOf(name));
	assert.ok(
		order.every((at) => at >= 0),
		"every section title is present",
	);
	assert.deepEqual(
		[...order].sort((a, b) => a - b),
		order,
		"in order",
	);
	const tokenEnd = css.indexOf("/* ───────────────────────────── 2 · base");
	const rest = css.slice(tokenEnd).replace(/\/\*[\s\S]*?\*\//g, "");
	const stray = [...rest.matchAll(/#[0-9a-f]{3,8}\b|\brgb\(/gi)].map((match) => match[0]);
	// the few deliberate literals: white avatar initials, the segmented thumb's shadow
	assert.deepEqual(
		stray.filter((value) => value !== "#fff" && value !== "rgb("),
		[],
		"colours come from tokens",
	);
});

// ───────────────────────────── source rules ─────────────────────────────

test("web sources: no style props, no raw HTML, no runtime <style>", () => {
	const dir = path.join(root, "web", "src");
	let checked = 0;
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const fullPath = path.join(entry.parentPath, entry.name);
		const name = path.relative(dir, fullPath);
		const source = readFileSync(fullPath, "utf8");
		// icons.tsx's blob avatar carries the eye colour as the `--blob-dot` custom property (app.css's waiting
		// dots wear it): the one style prop in web/src, stripped here before the check and asserted in the blob tests.
		assert.doesNotMatch(
			source.replace(/style=\{\{ "--blob-dot": BLOB_EYES \} as CSSProperties\}/g, ""),
			/\bstyle=\{/,
			`${name}: no style prop`,
		);
		assert.doesNotMatch(
			source,
			/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML/,
			name,
		);
		assert.doesNotMatch(
			source,
			/createElement\(["']style["']|<style[\s>]|setAttribute\(["']style/,
			name,
		);
		checked++;
	}
	assert.ok(checked >= 20);
});

// ───────────────────────────── server-rendered views ─────────────────────────────

const entry = `
import { renderToString as renderRaw } from "react-dom/server";
import { prerender } from "react-dom/static";
import { PrimaryContext as PrimaryAvatarContext } from "./web/src/icons.tsx";
// The app provides the primary's slug to every avatar; these renders stand in for it ("pi" holds the role in the fixtures).
const renderToString = (element) => renderRaw(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, element));
import { createElement } from "react";
import { App, SignedOut } from "./web/src/App.tsx";
import { Avatar, AvatarsContext } from "./web/src/icons.tsx";
export { BLOBS } from "./web/src/glyphs.tsx";
import { Chat } from "./web/src/Chat.tsx";
import { CardView } from "./web/src/CardView.tsx";
import { CommandPalette } from "./web/src/CommandPalette.tsx";
import { ConnectAppsDialog } from "./web/src/ConnectApps.tsx";
import { NewBotDialog } from "./web/src/NewBot.tsx";
import { SidebarPreview } from "./web/src/SidebarPreview.tsx";
import { BotModelSection } from "./web/src/ModelSelect.tsx";
import { RoleRow } from "./web/src/RoleRow.tsx";
import { RoutineRow } from "./web/src/Routines.tsx";
import { SettingsView } from "./web/src/Settings.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { TimeZonePicker } from "./web/src/TimeZonePicker.tsx";
import { emptyChat } from "./web/src/state.ts";

const noop = () => {};
const base = { slug: "pi", name: "Pi", role: "You are Pi, the primary teammate. It helps with anything.", busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: ["example.com"], hostsSource: "bot", sandboxed: true };
const bot = (extra) => ({ ...base, primary: (extra.slug ?? "pi") === "pi", ...extra });
export const BOTS = [
	bot({ lastActivityAt: 5 * 3600_000, preview: "Here is the answer to your question about <b>files</b>" }),
	bot({ slug: "scout", name: "Scout", busy: true, position: 1, lastActivityAt: 6 * 3600_000 }),
	bot({ slug: "rex", name: "Rex", failed: true, position: 0, lastActivityAt: 4 * 3600_000, preview: "old answer" }),
	bot({ slug: "ada", name: "Ada", position: 2, lastActivityAt: 9000, preview: "Ready when you are" }),
	bot({ slug: "newbie", name: "", position: 3, lastActivityAt: 100 }),
	bot({ slug: "kairos", name: "Kairos", position: 4, lastActivityAt: 8000, preview: "old answer", nextRun: "tomorrow at 7:00" }),
];
export function renderSidebar() {
	return renderToString(createElement(Sidebar, { bots: BOTS, selected: "pi", busyOf: (b) => b.busy, seen: { ada: 1000, pi: 5 * 3600_000 }, now: 6 * 3600_000 + 12 * 60_000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop }));
}
/** The compact rail (P1b, Grok Bot S5/S32): avatars only, the status in words, an unread dot, the bottom stack. */
export function renderSidebarRail() {
	// Scout is pinned: the rail's divider sits under the pinned group, so the fixture needs one pinned bot.
	const bots = BOTS.map((b) => (b.slug === "scout" ? { ...b, pinned: true, pinnedAt: 500 } : b));
	return renderToString(createElement(Sidebar, { bots, selected: "scout", rail: true, width: 272, busyOf: (b) => b.busy, seen: { ada: 1000, pi: 5 * 3600_000 }, now: 6 * 3600_000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop }));
}
/** Pinned bots as tiles at the top (P1b, Grok Bot S31). */
export const PINNED = [
	bot({ slug: "amy", name: "Amy", pinned: true, pinnedAt: 1000, preview: "Two articles about <b>files</b> are ready" }),
	bot({ slug: "zed", name: "Zed", pinned: true, pinnedAt: 2000, busy: true }),
];
export function renderSidebarPinned() {
	return renderToString(createElement(Sidebar, { bots: [BOTS[0], ...PINNED, BOTS[3]], selected: "pi", width: 300, busyOf: (b) => b.busy, seen: {}, now: 5000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop }));
}
/** The ⌘K palette (P1c, Grok Bot S7/S38) over the same bots. */
export function renderPalette(bots) {
	return renderToString(createElement(CommandPalette, { bots: bots ?? BOTS, busyOf: (b) => b.busy, opener: undefined, onClose: noop, onSelectBot: noop, onNewBot: noop, onOpenSettings: noop }));
}
/** The preview card of a tile or a rail avatar (P1b, Grok Bot S31/S32). */
export function renderPreviewCard() {
	return renderToString(createElement(SidebarPreview, { name: "Amy", text: "Two articles about <b>files</b> are ready" }));
}
export function renderSidebarLoading() {
	return renderToString(createElement(Sidebar, { bots: undefined, selected: undefined, busyOf: () => false, seen: {}, now: 0, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop }));
}
export function renderApp() {
	return renderToString(createElement(App));
}
export function renderSignedOut(loggedOut) {
	return renderToString(createElement(SignedOut, { loggedOut }));
}
export function renderConnectApps() {
	return renderToString(createElement(ConnectAppsDialog, { onClose: noop }));
}
/** The main bot and a sub-bot at every avatar size (Playful π Walker for primary, no star badge). */
export function renderBadges(primary = "pi") {
	return renderRaw(
		createElement(
			PrimaryAvatarContext.Provider,
			{ value: primary },
			createElement(
				"div",
				null,
				...[20, 32, 40].map((size) => createElement(Avatar, { key: "pi" + size, slug: "pi", name: "Pi Bot", role: "", size })),
				...[20, 32, 40].map((size) => createElement(Avatar, { key: "scout" + size, slug: "scout", name: "Scout", role: "", size })),
			),
		),
	);
}
/** One avatar per case: a template name, a role keyword, and a custom name with nothing to go on (the initial). */
export function renderAvatars() {
	return renderToString(createElement("div", null,
		createElement(Avatar, { slug: "iris", name: "Iris", role: "", size: 32 }),
		createElement(Avatar, { slug: "rex", name: "Rex", role: "Theo dõi trang chủ và báo lại.", size: 32 }),
		createElement(Avatar, { slug: "ada", name: "Ada", role: "Keeps the books tidy.", size: 32 }),
	));
}
/** Stored avatars: scout through the context (as App provides it), Ada through the prop, Rex has none (derived, as before). */
export function renderStoredAvatars() {
	const stored = new Map([["scout", { shape: "heart", color: 7 }]]);
	return renderToString(createElement(AvatarsContext.Provider, { value: stored }, createElement("div", null,
		createElement(Avatar, { slug: "scout", name: "Scout", role: "Watches the news.", size: 32 }),
		createElement(Avatar, { slug: "ada", name: "Ada", size: 20, avatar: { shape: "gear", color: 3 }, status: "working" }),
		createElement(Avatar, { slug: "rex", name: "Rex", role: "Keeps the books tidy.", size: 32 }),
	)));
}
const routine = (extra) => ({ id: "r1", name: "Morning news", schedule: "Every weekday at 7:00", enabled: true, nextRunAt: 1000, nextRun: "tomorrow at 7:00", pausedNote: "", testing: false, lastRuns: [], ...extra });
export function renderRoutine(extra) {
	const value = routine(extra);
	return renderToString(createElement(RoutineRow, { slug: "pi", routine: value, onChanged: noop, onUnauthorized: noop }));
}
export function renderTimeZonePicker(extra) {
	return renderToString(createElement(TimeZonePicker, { zone: "Asia/Ho_Chi_Minh", autoDetected: false, detected: "Asia/Saigon", onSaved: noop, onUnauthorized: noop, now: Date.UTC(2026, 10, 18, 1, 50), defaultOpen: true, ...extra }));
}
/** The bot's own Settings page (docs/settings-design.md) for Pi with the given fields changed; Scout is in the nav too. */
export function renderBotPage(extra) {
	const pi = bot(extra ?? {});
	const bots = [pi, bot({ slug: "scout", name: "Scout" })];
	return renderToString(createElement(SettingsView, { place: { page: "bot", slug: "pi" }, bots, narrow: false, busyOf: () => false, detail: "simple", onDetail: noop, onBack: noop, onReplace: noop, onChanged: noop, onDeleted: noop, onUnauthorized: noop, focusSites: 0, onFocusedSites: noop }));
}
/** A bot's Model section with the connected accounts' model groups given; undefined = still loading them from the server. */
export function renderModelSection(groups, model) {
	return renderToString(createElement(BotModelSection, { bot: bot({ model }), botName: "Pi", busy: false, groups, onChanged: noop, onUnauthorized: noop }));
}
export function renderSettingsPage(page, narrow) {
	const bots = [bot({}), bot({ slug: "scout", name: "Scout" })];
	return renderToString(createElement(SettingsView, { place: page, bots, narrow: narrow === true, busyOf: () => false, detail: "simple", onDetail: noop, onBack: noop, onReplace: noop, onChanged: noop, onDeleted: noop, onUnauthorized: noop, focusSites: 0, onFocusedSites: noop }));
}
export function renderRoleEditor(extra) {
	return renderToString(createElement(RoleRow, { bot: bot({}), name: "Pi", onChanged: noop, onUnauthorized: noop, defaultEditing: true, ...extra }));
}
export function renderNewBot(existing) {
	return renderToString(createElement(NewBotDialog, { bots: existing ?? BOTS, onClose: noop, onCreated: noop, onUnauthorized: noop }));
}
const entries = [
	{ id: 1, kind: "user", text: "Please check the site", at: 1000 },
	{ id: 2, kind: "assistant", text: "Looking.", at: 2000, toolCalls: [{ callId: "c1", name: "bash", args: '{"command":"curl -s https://blocked.example/data"}' }] },
	{ id: 3, kind: "tool", callId: "c1", name: "bash", ok: false, text: "curl: (22) 403 blocked by request policy" },
];
export function renderChat(variant, slug) {
	let list = entries;
	let live = { busy: false, tools: [] };
	let loaded = true;
	let status = "live";
	if (variant === "blocked") live = { busy: true, tools: [] };
	if (variant === "answered") list = [...entries, { id: 4, kind: "assistant", text: "Done.", at: 9000, toolCalls: [] }];
	if (variant === "routine") list = [
		{ id: 1, kind: "routine", name: "Morning news", routineId: "r1", test: false, at: 1000 },
		{ id: 2, kind: "assistant", text: "Three new articles.", at: 2000, toolCalls: [] },
		{ id: 3, kind: "routine-paused", name: "Daily digest", routineId: "r2", failures: 3, at: 3000 },
	];
	if (variant === "quiet") list = [
		{ id: 1, kind: "routine", name: "Morning news", routineId: "r1", test: false, at: 1000 },
		{ id: 2, kind: "assistant", text: "NOTHING_NEW", at: 2000, toolCalls: [] },
	];
	if (variant === "empty") list = [];
	if (variant === "loading") { list = []; loaded = false; status = "connecting"; }
	if (variant === "lost") status = "open";
	const chat = { ...emptyChat(), loaded, entries: list, live };
	const handle = { chat, status, error: variant === "error" ? "HTTP 500" : undefined, loadingOlder: false, loadOlder: async () => {} };
	return renderToString(createElement(Chat, { bot: bot(slug ? { slug, name: "Scout" } : {}), handle, onUnauthorized: noop, onOpenSites: noop, initialDetail: "simple" }));
}
/** A chat made of the given entries, for the choice cards: the bot's role is what a proposal is compared with. */
export async function renderCardChat({ list, role, roleBefore }) {
	const chat = { ...emptyChat(), loaded: true, entries: list, live: { busy: false, tools: [] } };
	const handle = { chat, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	const { prelude } = await prerender(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, createElement(Chat, { bot: bot({ role, ...(roleBefore ? { roleBefore } : {}) }), handle, onUnauthorized: noop, onOpenSites: noop, detail: "simple" })));
	return await new Response(prelude).text();
}
/** One chat with the bot, the live state and (optionally) the stored avatars of the context chosen by the test. */
export function renderChatWith({ extra, live, avatars, infoOpen, entries }) {
	const chat = { ...emptyChat(), loaded: true, entries: entries ?? [{ id: 1, kind: "user", text: "Hello there", at: 1000 }], live: live ?? { busy: false, tools: [] } };
	const handle = { chat, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	const view = createElement(Chat, { bot: bot(extra ?? {}), handle, onUnauthorized: noop, onOpenSites: noop, detail: "simple", infoOpen });
	return renderToString(avatars ? createElement(AvatarsContext.Provider, { value: new Map(Object.entries(avatars)) }, view) : view);
}
`;

type BlobDraw = { body: string; eyes: [number, number, number][] };

type Ssr = {
	BOTS: BotInfo[];
	renderSidebar(): string;
	renderSidebarLoading(): string;
	renderSidebarRail(): string;
	renderSidebarPinned(): string;
	renderPreviewCard(): string;
	renderPalette(bots?: BotInfo[]): string;
	PINNED: BotInfo[];
	renderApp(): string;
	renderSignedOut(loggedOut: boolean): string;
	renderAvatars(): string;
	renderStoredAvatars(): string;
	BLOBS: Record<string, { body: string; eyes: [number, number, number][] }>;
	renderBotPage(extra?: Partial<BotInfo>): string;
	renderModelSection(
		groups:
			| { provider: string; providerLabel: string; models: { id: string; name: string }[] }[]
			| undefined,
		model: { provider: string; modelId: string } | undefined,
	): string;
	renderSettingsPage(page: Record<string, string>, narrow?: boolean): string;
	renderRoutine(extra?: Record<string, unknown>): string;
	renderTimeZonePicker(extra?: Record<string, unknown>): string;
	renderNewBot(bots?: BotInfo[]): string;
	renderRoleEditor(extra?: { bot?: BotInfo; defaultEditing?: boolean }): string;
	renderChat(variant?: string, slug?: string): string;
	renderChatWith(options: {
		extra?: Partial<BotInfo>;
		live?: LiveDto;
		entries?: EntryDto[];
		avatars?: Record<string, { shape: string; color: number }>;
		infoOpen?: boolean;
	}): string;
	renderConnectApps(): string;
	renderBadges(primary?: string): string;
	renderCardChat(options: {
		list: unknown[];
		role?: string;
		roleBefore?: Record<string, string>;
	}): Promise<string>;
};

async function withSsr(use: (ssr: Ssr) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-design-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "design-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		await use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	"#x27": "'",
	"#39": "'",
};

/** What a person reads: the text nodes plus the labels, placeholders and titles (screen readers read those too). */
function readable(html: string): string {
	const clean = html.replaceAll("<!-- -->", "");
	const attributes = [...clean.matchAll(/\s(?:aria-label|placeholder|title|alt)="([^"]*)"/g)].map(
		(match) => match[1] ?? "",
	);
	const text = clean.replace(/<[^>]*>/g, " ");
	return `${text} ${attributes.join(" ")}`
		.replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_all, name: string) => ENTITIES[name] ?? "")
		.replace(/\s+/g, " ");
}

// docs/design.md §10 (Simple-mode UI text). "website" is fine; "hosts" the word is not.
const BANNED = /\b(slug|allowlist|egress|hosts?|conversation id|livedoc|tool calls?|inherited)\b/i;

test("vocabulary: Simple-mode views (app, sidebar, chat in every state, Settings pages, new bot) use none of the banned words", async () => {
	await withSsr(async (ssr) => {
		const views: Record<string, string> = {
			app: ssr.renderApp(),
			sidebar: ssr.renderSidebar(),
			"sidebar (loading)": ssr.renderSidebarLoading(),
			"bot page (own list)": ssr.renderBotPage(),
			"bot page (default list)": ssr.renderBotPage({ hostsSource: "global", sandboxed: false }),
			"bot page (no websites)": ssr.renderBotPage({ hosts: [] }),
			"settings (general)": ssr.renderSettingsPage({ page: "general" }),
			"settings (permissions)": ssr.renderSettingsPage({ page: "permissions" }),
			"settings (usage)": ssr.renderSettingsPage({ page: "usage" }),
			"settings (narrow, the nav)": ssr.renderSettingsPage({ page: "index" }, true),
			"routines (on)": ssr.renderRoutine(),
			"routines (paused)": ssr.renderRoutine({
				enabled: false,
				nextRun: null,
				pausedNote:
					"paused itself after 3 failed runs in a row; last problem: the bot gave no answer",
				lastRuns: [
					{ at: 1000, atText: "Mon 16 Nov, 7:00", status: "failed", note: "took too long" },
				],
			}),
			"time zone picker": ssr.renderTimeZonePicker(),
			"new bot": ssr.renderNewBot(),
			"bot page (editing what it does)": ssr.renderRoleEditor(),
			"chat (blocked website, running)": ssr.renderChat("blocked"),
			"chat (answered)": ssr.renderChat("answered"),
			"chat (routine)": ssr.renderChat("routine"),
			"chat (quiet routine)": ssr.renderChat("quiet"),
			"chat (skipped routine job)": await ssr.renderCardChat({
				list: [
					{
						id: 1,
						kind: "job-result",
						title: "Routine test: Review my routines",
						status: "Skipped",
						summary: "No recent runs with an editable skill.",
					},
				],
			}),
			...Object.fromEntries(
				await Promise.all(
					[false, true].map(async (opened) => [
						`chat (routine suggestion, ${opened ? "opened" : "unopened"})`,
						await ssr.renderCardChat({
							list: [
								{
									id: 1,
									kind: "routine-suggestion",
									name: "Daily reports",
									at: 2000,
									change: "Check missing reports.",
									runs: [
										{
											at: 1000,
											atText: "Thu 1 Jan, 0:00",
											status: "quiet",
											review: "No reports arrived.",
										},
									],
								},
								...(opened
									? [{ id: 2, kind: "user", text: "Review this change", answers: 1 }]
									: []),
							],
						}),
					]),
				),
			),
			"chat (empty)": ssr.renderChat("empty"),
			"chat (loading)": ssr.renderChat("loading"),
			"chat (connection lost)": ssr.renderChat("lost"),
			"chat (error)": ssr.renderChat("error"),
			"chat (weekly limit)": await ssr.renderCardChat({
				list: [
					{
						id: 1,
						kind: "weekly-limit-warning",
						bot: "pi",
						botName: "Pi",
						limitUsd: 5,
						spent: 4.1,
						resetsOn: "2026-11-23",
					},
					{
						id: 2,
						kind: "weekly-limit",
						bot: "pi",
						botName: "Pi",
						limitUsd: 5,
						spent: 5.2,
						resetsOn: "2026-11-23",
					},
				],
			}),
		};
		for (const [name, html] of Object.entries(views)) {
			const text = readable(html);
			assert.ok(text.length > 20, `${name} rendered`);
			const hit = BANNED.exec(text);
			assert.equal(
				hit,
				null,
				`${name}: banned word "${hit?.[0]}" in: …${text.slice(Math.max(0, (hit?.index ?? 0) - 40), (hit?.index ?? 0) + 40)}…`,
			);
			assert.doesNotMatch(
				html.replaceAll(` style="--blob-dot:${BLOB_EYES}"`, ""),
				/\sstyle="/,
				`${name}: no inline style attribute`,
			);
			assert.doesNotMatch(html, /<style[\s>]/, `${name}: no <style> element`);
		}
		assert.match(readable(views["chat (skipped routine job)"] as string), /Skipped/);
		const weekly = (views["chat (weekly limit)"] as string).replaceAll("<!-- -->", "");
		assert.match(weekly, /<div class="notice">Pi has used 80% of this week&#x27;s \$5\.00 limit/);
		assert.match(weekly, /Weekly limit reached for Pi/);
		assert.match(weekly, /Open Usage settings/);
		// The blocked-website view really contains the explanation and its action, in the new words: the failing step
		// stays visible outside the fold while the turn runs (review M2, 2026-11-22).
		const blocked = readable(views["chat (blocked website, running)"] as string);
		assert.match(
			blocked,
			/isn't allowed to reach blocked\.example from commands\. Add it under Websites scripts & commands may reach\. Edit websites/,
		);
		// M3: one persistent sr-only live region carries the working phrase (StatusRow itself announces nothing).
		assert.match(
			views["chat (blocked website, running)"] as string,
			/<span class="sr-only" role="status">/,
		);
		// The slash guard's notes are UI text too.
		for (const input of ["/bot hosts add x.test", "/new", "/foo"]) {
			const guard = guardSlash(input, "Pi");
			assert.equal(guard.send, false);
			if (!guard.send) assert.doesNotMatch(guard.note.text, BANNED, input);
		}
	});
});

test("chat (SSR): a routine's prompt is a quiet provenance line, a paused routine a quiet line, and a quiet run shows nothing", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderChat("routine").replaceAll("<!-- -->", "");
		assert.match(html, /<div class="bubble-row routine">/);
		assert.match(html, /<span>From routine &quot;Morning news&quot;<\/span>/);
		assert.match(html, /Three new articles\./, "the answer is plain prose, as usual");
		assert.doesNotMatch(html, /class="bubble user"/, "a routine's prompt is never a user bubble");
		assert.match(
			html,
			/<div class="notice">Routine &quot;Daily digest&quot; paused after 3 failed runs in a row\. You can turn it back on in About\.<\/div>/,
		);
		// A quiet run leaves no trace at all: no prompt line, no "NOTHING_NEW".
		const quiet = ssr.renderChat("quiet").replaceAll("<!-- -->", "");
		assert.doesNotMatch(quiet, /From routine|NOTHING_NEW/);
	});
});

test("sidebar (SSR): Pot wordmark, horizontal π Dock with Playful π Walker, clean More bots section, inline flex timestamps, and no star badge", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebar().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<span class="sidebar-brand">Pot<\/span>/,
			"Pot wordmark in expanded header",
		);
		assert.doesNotMatch(html, />Stoa</, "no legacy Stoa brand in sidebar");
		assert.doesNotMatch(
			html,
			/class="primary wide"|<span>New bot<\/span>/,
			"no big New bot button",
		);
		assert.doesNotMatch(html, /sec-bots|sec-failed|sec-working/, "no status headings");
		assert.match(html, /<div class="pi-dock"><ul class="pi-dock-main" aria-label="Main bot">/);
		assert.match(
			html,
			/<ul class="pi-dock-pinned empty" aria-label="Pinned bots" data-drop="pinned">/,
		);
		assert.match(html, /<h2 class="section-head">More bots<\/h2>/);
		assert.doesNotMatch(html, /More bots\s*<span class="count/);
		assert.ok(
			html.indexOf('class="pi-dock"') < html.indexOf("Rex"),
			"the main bot is on top in the π Dock",
		);
		assert.match(html, /<button type="button" class="dock-slot selected" aria-current="true">/);
		assert.match(
			html,
			/<span class="dock-name">Pi<\/span><span class="sr-only">, ready, Here is the answer to your question about &lt;b&gt;files&lt;\/b&gt;<\/span>/,
			"the dock slot keeps the row's sentence in words",
		);
		const names = [...html.matchAll(/<span class="row-name">([^<]*)<\/span>/g)].map((m) => m[1]);
		assert.deepEqual(names, ["Rex", "Scout", "Ada", "Newbie", "Kairos"]);
		assert.equal([...html.matchAll(/<ul class="rows[ "]/g)].length, 1, "one flat More bots list");
		assert.doesNotMatch(html, /<span>Log out<\/span>/, "Log out moved into the account menu");
		assert.match(html, /<time class="tnum">2h<\/time>/, "Rex's time (a dock slot has no time)");
		assert.match(
			html,
			/<span class="row-title"><span class="row-name">Scout<\/span><span class="row-meta"><time class="tnum">now<\/time><\/span><\/span><span class="row-sentence">Working…<\/span>/,
		);
		assert.match(html, /<span class="status-dot working"><\/span>/);
		assert.match(
			html,
			/<span class="row-title"><span class="row-name">Rex<\/span>.*<\/span><span class="row-sentence">Couldn&#x27;t finish the last task<\/span>/,
		);
		assert.match(html, /<span class="status-dot failed"><\/span>/);
		assert.match(
			html,
			/<span class="row-title"><span class="row-name">Ada<\/span><span class="row-meta"><span class="unread-dot" role="img" aria-label="New messages"><\/span><\/span><\/span>/,
		);
		assert.match(
			html,
			/<span class="row-title"><span class="row-name">Newbie<\/span>.*<\/span><span class="row-sentence">Say hello<\/span>/,
		);
		assert.doesNotMatch(html, /primary teammate|You are Pi/, "never the role prompt");
		assert.match(
			html,
			/<span class="row-title"><span class="row-name">Kairos<\/span>.*<\/span><span class="row-sentence">Next run tomorrow at 7:00<\/span>/,
		);
		assert.equal(
			[...html.matchAll(/class="avatar s32 av-\d/g)].length,
			5,
			"the five rows' avatars",
		);
		assert.equal(
			[
				...html.matchAll(
					/class="avatar s40 blob-avatar" data-shape="pi-walker" data-primary="true"/g,
				),
			].length,
			1,
			"the main dock slot's Playful π Walker avatar",
		);
		const loading = ssr.renderSidebarLoading();
		assert.match(loading, /class="skeleton-row|class="row skeleton-row"/);
		assert.doesNotMatch(loading, /Loading|loading…/, "skeleton rows, not a text");
	});
});

test('sidebar footer (SSR): expanded, one horizontal row — the account avatar with its menu, then the Connect apps pill with its visible words; the rail keeps the vertical stack with "+" Add new bot', async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebar().replaceAll("<!-- -->", "");
		const foot = html.slice(
			html.indexOf('<div class="sidebar-foot">'),
			html.indexOf('<div class="sidebar-edge">'),
		);
		assert.ok(foot.startsWith('<div class="sidebar-foot">'), "the row ends the sidebar");
		const buttons = [...foot.matchAll(/<button type="button"[^>]*>.*?<\/button>/g)].map(
			(m) => m[0],
		);
		assert.equal(buttons.length, 2, "two buttons: the account avatar and Connect apps");
		// P1c (Grok Bot S37): the account avatar first, then the pill with its icon and its words — no mystery button.
		assert.match(
			buttons[0] ?? "",
			/class="ghost side-btn account-button" aria-haspopup="menu" aria-expanded="false"><span class="account-disc" aria-hidden="true"><svg/,
		);
		assert.match(buttons[0] ?? "", /<span class="sr-only">Account<\/span>/);
		assert.match(
			buttons[0] ?? "",
			/<span class="side-tip" aria-hidden="true">Account<\/span>/,
			"the icon-only button keeps its tooltip",
		);
		assert.match(
			buttons[1] ?? "",
			/^<button type="button" class="ghost connect-pill">Connect apps<\/button>$/,
			"a pill with the visible words only",
		);
		assert.doesNotMatch(
			foot,
			/<span class="sr-only">Add new bot<\/span>/,
			"no + in the expanded footer",
		);
		assert.doesNotMatch(html, /role="menu"|role="dialog"/, "nothing is open until asked for");
		assert.doesNotMatch(foot, /<span>Account<\/span>|<span>New bot<\/span>/);
		// The rail's footer is the vertical stack of icon buttons, the "+" included (the rail's top has no room for it).
		const rail = ssr.renderSidebarRail().replaceAll("<!-- -->", "");
		const railFoot = rail.slice(
			rail.indexOf('<div class="sidebar-foot rail">'),
			rail.indexOf('<div class="sidebar-edge">'),
		);
		assert.ok(railFoot.startsWith('<div class="sidebar-foot rail">'), "the rail's stack");
		assert.deepEqual(
			[...railFoot.matchAll(/<span class="sr-only">([^<]*)<\/span>/g)].map((m) => m[1]),
			["Add new bot", "Connect apps", "Account"],
			"the three icon buttons, in order",
		);
		assert.doesNotMatch(railFoot, /connect-pill/, "no pill in the rail");
		// Wired in the sources (not run in a browser): Add new bot = the New bot dialog, Connect apps = its own dialog.
		const sidebar = readFileSync(path.join(root, "web/src/Sidebar.tsx"), "utf8");
		assert.match(sidebar, /onAddBot=\{props\.onNewBot\}/);
		assert.match(sidebar, /onConnectApps=\{props\.onConnectApps\}/);
		assert.match(sidebar, /rail=\{rail\}/, "the footer knows which layout it is in");
		const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
		assert.match(app, /onNewBot=\{\(\) => \{\s*setNewBot\(true\);/);
		// The pill opens the dialog for the bot whose chat is open (slice 5b's app-page switches); no card's `bot`. `chatBot`,
		// not the kept `selected` one: a group chat replaces the chat (the rule itself is in connect-apps.test.ts).
		assert.match(
			app,
			/onConnectApps=\{\(\) => \{\s*setConnectApps\(\{ openBot: chatBot\?\.slug \}\);/,
		);
		assert.match(
			app,
			/<ConnectAppsDialog[\s\S]*?initialServer=\{connectApps\.server\}[\s\S]*?onClose=\{\(\) => setConnectApps\(undefined\)\}/,
		);
	});
	assert.match(
		css,
		/\.side-btn:hover \.side-tip,\s*\.side-btn:focus-visible \.side-tip \{[^}]*opacity: 1;/,
	);
	// The expanded footer is a row; the rail's is a column (Grok Bot S37).
	assert.match(css, /\.sidebar-foot \{[^}]*flex-direction: row;/);
	assert.match(css, /\.sidebar-foot\.rail \{[^}]*flex-direction: column;/);
	assert.match(css, /\.connect-pill \{[^}]*border-radius: 999px;/);
});

test("Connect apps dialog (SSR): a native modal dialog labelled by its title and one plain sentence, the search, the connected summary, the add form and Close", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderConnectApps().replaceAll("<!-- -->", "");
		// A native <dialog> opened with showModal(): the role and the modality come from the element, never from attributes.
		assert.match(
			html,
			/^<dialog class="modal connect-apps" aria-labelledby="connect-apps-title">/,
			"the sentence joins once the list is in (the loading dialog has none to point at)",
		);
		assert.doesNotMatch(html, /aria-modal|role="dialog"|role="alertdialog"/);
		assert.match(html, /<h2 id="connect-apps-title">Connect apps<\/h2>/);
		// Slice 5a replaced the "Coming soon" placeholder with the real dialog (test/web/connect-apps.test.ts holds the
		// views and their states): here, the shell only — its name, its one sentence, and that it is no placeholder.
		assert.doesNotMatch(html, /Coming soon/);
		assert.doesNotMatch(
			html.replaceAll(` style="--blob-dot:${BLOB_EYES}"`, ""),
			/\sstyle="|<style/,
		);
		assert.doesNotMatch(readable(html), BANNED);
		// The dialog waits for the list: the search and the rows appear once GET /api/connectors/servers has answered.
		assert.match(html, /class="skeleton line"/);
		// Behaviour (source text; not run in a browser): it is the shared native modal (Esc, Tab containment and the focus
		// return come from it), and one of its own controls takes the focus on open.
		const source = readFileSync(
			path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
			"utf8",
		);
		assert.match(source, /<Modal[\s\S]*?onClose=\{onClose\}/);
		assert.match(source, /useEffect\(\(\) => \{\s*closeButton\.current\?\.focus\(\);\s*\}, \[\]\)/);
		for (const file of readConnectAppsSources(root))
			assert.doesNotMatch(
				file.text,
				/trapTab|aria-modal|role="dialog"/,
				`${file.path}: no hand-built modal left`,
			);
	});
});

test("Playful π Walker main bot (SSR): primary renders Playful π Walker without star badge across all surfaces, and swapping primary transfers it", async () => {
	await withSsr((ssr) => {
		const walker =
			/<span class="avatar (s\d+) blob-avatar" data-shape="pi-walker" data-primary="true"[^>]*><svg class="blob" viewBox="0 0 48 48"[^>]*><path class="blob-body"[^>]*><\/path><circle class="blob-eye" cx="18\.2" cy="15" r="3"[^>]*><\/circle><circle class="blob-eye" cx="30\.2" cy="15" r="3"[^>]*><\/circle><\/svg><\/span><span class="sr-only" role="img" aria-label="Main bot"><\/span>/g;
		const count = (html: string) => [...html.replaceAll("<!-- -->", "").matchAll(walker)].length;
		const piPrimary = ssr.renderBadges("pi").replaceAll("<!-- -->", "");
		assert.equal(count(piPrimary), 3, "Pi at 20, 32 and 40; Scout at none");
		assert.deepEqual(
			[...piPrimary.matchAll(walker)].map((m) => m[1]),
			["s20", "s32", "s40"],
		);
		assert.doesNotMatch(piPrimary, /main-badge|avatar-wrap/);
		assert.equal(
			[...piPrimary.matchAll(/class="avatar s\d+ av-\d"/g)].length,
			3,
			"Scout renders three derived discs",
		);
		const scoutPrimary = ssr.renderBadges("scout").replaceAll("<!-- -->", "");
		assert.equal(count(scoutPrimary), 3, "Scout now renders Playful π Walker at 20, 32, 40");
		assert.ok(
			scoutPrimary.indexOf('data-shape="pi-walker"') >
				scoutPrimary.indexOf('class="avatar s40 av-'),
			"Pi reverted to derived discs before Scout's walkers",
		);
		assert.equal(count(ssr.renderChat("answered")), 1);
		const header =
			/<h1 tabindex="-1"><button[^>]*class="bot-pill"[^>]*>.*?<\/button>/.exec(
				ssr.renderChat("answered"),
			)?.[0] ?? "";
		assert.match(header, /data-shape="pi-walker" data-primary="true"/);
		const scout = ssr.renderChat("answered", "scout").replaceAll("<!-- -->", "");
		assert.equal(count(scout), 0);
		assert.doesNotMatch(scout, /Main bot|pi-walker|data-primary|avatar-wrap/);
		const sidebar = ssr.renderSidebar().replaceAll("<!-- -->", "");
		assert.equal(count(sidebar), 1);
		assert.ok(
			sidebar.indexOf('data-shape="pi-walker"') <
				sidebar.indexOf('<span class="dock-name">Pi</span>'),
		);
		assert.doesNotMatch(sidebar, /main-badge|avatar-wrap/);
		const piPage = ssr.renderBotPage().replaceAll("<!-- -->", "");
		assert.equal(count(piPage), 2, "the nav entry and the About avatar of Pi, none for Scout");
		const nav = /<nav class="settings-nav"[\s\S]*?<\/nav>/.exec(piPage)?.[0] ?? "";
		assert.equal(count(nav), 1);
		assert.ok(nav.indexOf("Main bot") < nav.indexOf("Scout"));
	});
	assert.doesNotMatch(css, /\.main-badge\b|\.avatar-wrap\b/, "unused star badge CSS removed");
	assert.match(css, /\.blob-avatar\[data-shape="pi-walker"\] \{\s*--dot-y: 15;/);
});

test("sidebar resize handle (SSR): a focusable vertical separator named 'Resize sidebar' paired with a hover-only edge pill button (‹ / ›) that toggles rail", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebar().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<div class="sidebar-edge"><div class="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" aria-valuenow="272" aria-valuemin="220" aria-valuemax="420" aria-valuetext="272 pixels" tabindex="0"><\/div><button type="button" class="sidebar-edge-pill" aria-label="Collapse sidebar" title="Collapse sidebar"><span aria-hidden="true">‹<\/span><\/button><\/div>/,
			"focusable separator paired with ‹ edge pill in expanded mode",
		);
		assert.match(css, /grid-template-columns: var\(--sidebar-width, 272px\) minmax\(0, 1fr\);/);
		assert.match(css, /\.app\.rail \{\s*grid-template-columns: 64px minmax\(0, 1fr\);/);
		assert.match(css, /\.sidebar-edge-pill \{[^}]*opacity: 0;/);
		assert.match(
			css,
			/\.sidebar-edge:hover \.sidebar-edge-pill,\s*\.sidebar-edge:focus-within \.sidebar-edge-pill \{\s*opacity: 1;/,
		);
		const sidebarLayout = readFileSync(path.join(root, "web/src/useSidebarLayout.ts"), "utf8");
		assert.match(
			sidebarLayout,
			/shell\.current\?\.style\.setProperty\("--sidebar-width", `\$\{width\}px`\)/,
		);
		assert.match(sidebarLayout, /const \[width, setWidth\] = useState\(\(\) => loadWidth\(\)\)/);
		assert.match(sidebarLayout, /saveWidth\(next\)/);
		const sidebar = readFileSync(path.join(root, "web/src/Sidebar.tsx"), "utf8");
		assert.match(sidebar, /widthAfterKey\(event\.key, width\)/);
		assert.match(sidebar, /dragWidth\(current\.width, event\.clientX - current\.startX\)/);
		assert.match(sidebar, /onDoubleClick=\{onHandleDoubleClick\}/);
		assert.match(
			sidebar,
			/const onHandleDoubleClick = \(\): void => \{\s*if \(rail\) \{\s*props\.onWidth\?\.\(SIDEBAR_WIDTH\);\s*props\.onRail\?\.\(false\);\s*\} else \{\s*props\.onRail\?\.\(true\);\s*\}/,
			"a double click toggles between expanded sidebar and compact rail (Pot UI v5)",
		);
		assert.match(
			sidebar,
			/onPointerDown=\{\(event\) => event\.stopPropagation\(\)\}/,
			"pill stops pointerdown so click never starts a drag",
		);
		assert.match(sidebar, /onClick=\{\(\) => props\.onRail\?\.\(!rail\)\}/, "pill toggles rail");
		assert.doesNotMatch(sidebar, /style=\{|innerHTML/);
		const railHtml = ssr.renderSidebarRail().replaceAll("<!-- -->", "");
		assert.match(
			railHtml,
			/<div class="sidebar-edge"><div class="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" aria-valuenow="64" aria-valuemin="64" aria-valuemax="420" aria-valuetext="64 pixels" tabindex="0"><\/div><button type="button" class="sidebar-edge-pill" aria-label="Expand sidebar" title="Expand sidebar"><span aria-hidden="true">›<\/span><\/button><\/div>/,
			"the rail's separator paired with › edge pill",
		);
		assert.match(sidebar, /railWidthAfterKey\(event\.key, width\)/);
		assert.match(sidebar, /railDragWidth\(event\.clientX - current\.startX\)/);
		assert.match(sidebar, /onPointerDown=\{rail \? onOpenStart : onResizeStart\}/);
	});
});

test("sidebar rail (SSR): starts directly with Playful π Walker, avatars only, the status in words, the unread dot, the bottom stack; no rows, no dock", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebarRail().replaceAll("<!-- -->", "");
		assert.match(html, /<aside class="sidebar rail" aria-label="Bots">/);
		assert.match(html, /<ul class="rail-bots" aria-label="Bots">/);
		assert.match(
			html,
			/<ul class="rail-bots" aria-label="Bots"><li><button type="button" class="rail-bot"><span class="avatar s32 blob-avatar" data-shape="pi-walker" data-primary="true"/,
			"Compact Rail starts directly at the top with Playful π Walker",
		);
		// One avatar per bot, in the sidebar's order: the main bot, the pinned ones, then the flat list, each with its state
		// in words. Scout is pinned in this fixture.
		const list = html.slice(html.indexOf('<ul class="rail-bots"'), html.indexOf("</ul>"));
		const labels = [...list.matchAll(/<span class="sr-only">([^<]*)<\/span>/g)].map((m) =>
			(m[1] ?? "").replaceAll("&#x27;", "'"),
		);
		// The name, the state, unread, then the row's sentence (the preview card is aria-hidden: the words are here).
		assert.deepEqual(
			labels.map((label) => label.split(", ").slice(0, -1).join(", ")),
			[
				"Pi, ready",
				"Scout, working",
				"Rex, didn't finish",
				"Ada, ready, new messages",
				"Newbie, ready",
				"Kairos, ready",
			],
		);
		assert.equal(labels[1], "Scout, working, Working…");
		assert.equal([...html.matchAll(/class="rail-bot( selected)?"/g)].length, 6);
		assert.match(html, /<button type="button" class="rail-bot selected" aria-current="true">/);
		// The drop zones mount even for an empty group while a drag is on (user 2026-11-19: with no pinned bots there was
		// nowhere to drop into Pinned), and take space only then.
		const sidebarSrc = readFileSync(path.join(root, "web", "src", "Sidebar.tsx"), "utf8");
		// The pinned grid always mounts (the primary is in it), and the empty list strip mounts while a drag is on.
		assert.match(
			sidebarSrc,
			/aria-label=(?:"Pinned bots"|\{tr\("Pinned bots"\)\})\s+data-drop="pinned"/,
		);
		assert.match(sidebarSrc, /shape\.list\.length > 0 \|\| dnd\.dragging !== undefined/);
		// The line under the pinned group (user 2026-11-19, Grok Bot's rail), decorative: rooms and the unpinned bots are
		// below it, the pinned ones above.
		assert.match(html, /<li class="rail-divider" aria-hidden="true"><\/li>/);
		assert.ok(
			html.indexOf("rail-divider") > html.indexOf("Scout, working") &&
				html.indexOf("rail-divider") < html.indexOf("Ada, ready"),
			"the divider sits between the pinned group and the rest",
		);
		assert.equal(
			[...html.matchAll(/class="avatar s32 av-\d( working)?"/g)].length,
			5,
			"the five sub-bot avatars (the busy one also carries `working`)",
		);
		assert.match(html, /<span class="status-dot working"><\/span>/, "the status as a dot too");
		assert.match(
			html,
			/<span class="unread-dot rail-dot" aria-hidden="true"><\/span>/,
			"unread kept",
		);
		assert.doesNotMatch(
			html,
			/class="row"|class="dock-slot"|<details/,
			"no rows, no dock slots, no Hidden group",
		);
		// The footer stack stays (the "+" lives here now); the top is empty — no Search, no "+", and no collapse button.
		assert.match(html, /<div class="sidebar-foot rail">/);
		assert.match(html, /<span class="sr-only">Add new bot<\/span>/);
		assert.match(html, /<span class="sr-only">Connect apps<\/span>/);
		assert.match(html, /<span class="sr-only">Account<\/span>/);
		assert.doesNotMatch(
			html,
			/class="sidebar-actions"|class="sidebar-head"/,
			"no header buttons at the top of the rail",
		);
		assert.doesNotMatch(html, /rail-toggle|New chat/, "no header collapse toggle");
		assert.doesNotMatch(readable(html), BANNED);
		// The full sidebar has no collapse button on the header either: Pot wordmark, Search (⌘K) and "+" at the top.
		const full = ssr.renderSidebar().replaceAll("<!-- -->", "");
		assert.doesNotMatch(
			full.slice(0, full.indexOf('<nav class="sidebar-scroll"')),
			/Collapse sidebar|rail-toggle|New chat/,
		);
		assert.deepEqual(
			[
				...full
					.slice(
						full.indexOf('class="sidebar-actions"'),
						full.indexOf('<nav class="sidebar-scroll"'),
					)
					.matchAll(/<span class="sr-only">([^<]*)<\/span>/g),
			].map((m) => m[1]),
			["Search", "New bot"],
			"two round buttons, Search then New bot",
		);
		// Wired in App.tsx + hooks: ⌘B toggles it and the choice is remembered.
		const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
		const shortcuts = readFileSync(path.join(root, "web/src/useKeyboardShortcuts.ts"), "utf8");
		const sidebarLayout = readFileSync(path.join(root, "web/src/useSidebarLayout.ts"), "utf8");
		assert.match(shortcuts, /railShortcut\(event, \{ overlayOpen \}\)/);
		assert.match(sidebarLayout, /const \[rail, setRail\] = useState\(\(\) => loadRail\(\)\)/);
		assert.match(sidebarLayout, /saveRail\(next\)/);
		assert.match(app, /rail=\{compact\}/);
	});
});

test("needs you (css + source): the section and the rail's bell fade in over 150 ms, and only where motion is allowed; the empty state and the sidebar's group toggles are gone; the bell is an icon of the set", () => {
	// The fade is a plain 150 ms opacity, under the no-preference query (reduced motion gets none of it, on top of §11's switch).
	const allowed = [
		...css.matchAll(/@media \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}\n/g),
	]
		.map((match) => match[1] ?? "")
		.find((block) => block.includes(".needs-you-section"));
	assert.match(
		allowed ?? "",
		/\.needs-you-section,\s*\.inbox-btn \{\s*animation: fade-in 150ms var\(--ease\);/,
	);
	assert.match(css, /@keyframes fade-in \{\s*from \{\s*opacity: 0;\s*\}\s*\}/);
	const reduced = css.replace(
		/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}\n/g,
		"",
	);
	assert.doesNotMatch(reduced, /animation:[^;]*fade-in/, "no fade where motion is reduced");
	// The old sidebar section is gone: no "Nothing waiting on you" state, no collapsible snoozed / resolved groups.
	assert.doesNotMatch(css, /needs-you-empty|needs-you-group/);
	for (const name of [
		"NeedsYouSection.tsx",
		"Sidebar.tsx",
		"useLongPress.ts",
		"useSidebarPreview.ts",
		"useSidebarRefocus.ts",
		"Inbox.tsx",
		"app.css",
	]) {
		const file =
			name === "app.css" ? css : readFileSync(path.join(root, "web", "src", name), "utf8");
		assert.doesNotMatch(file, /needs-you-group|Nothing waiting|snoozedOpen|resolvedOpen/, name);
	}
	// The heading button and the inbox page's two groups take their sizes from the tokens.
	assert.match(css, /\.needs-you-open \{[^}]*border-radius: var\(--radius-field\);/);
	assert.match(css, /\.inbox-group \{[^}]*max-width: 640px;/);
	assert.match(css, /\.inbox-group-head \{[^}]*font-size: var\(--text-meta\);/);
	// The rail's bell is an SVG icon of the set (never an emoji): its name and its drawing.
	const icons = readFileSync(path.join(root, "web", "src", "icons.tsx"), "utf8");
	assert.match(icons, /\| "bell"/);
	assert.match(icons, /\tbell: "M4 11\.5V7a4 4 0 018 0v4\.5l1 1\.5H3z M6\.5 14a1\.5 1\.5 0 003 0"/);
	const sidebar = readFileSync(path.join(root, "web", "src", "Sidebar.tsx"), "utf8");
	assert.match(sidebar, /<Icon name="bell" size=\{20\} \/>/);
	assert.doesNotMatch(
		sidebar,
		/name="alert"/,
		"the alert triangle is no longer the Needs you entry",
	);
});

test("π Dock (SSR): Main Bot (Playful π Walker) | 1px divider | horizontally scrollable pinned sub-bots, corner ⋯ buttons, zero duplication in More bots", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSidebarPinned().replaceAll("<!-- -->", "");
		assert.match(html, /<div class="pi-dock">/);
		assert.match(html, /<ul class="pi-dock-main" aria-label="Main bot">/);
		assert.match(html, /<span class="pi-dock-divider" aria-hidden="true"><\/span>/);
		assert.match(html, /<ul class="pi-dock-pinned" aria-label="Pinned bots" data-drop="pinned">/);
		assert.doesNotMatch(html, /id="sec-pinned"/, "no Pinned heading");
		const slots = [
			...html.matchAll(/<li class="dock-item(?:\s+dock-main)?"(?: data-slug="[^"]*")?>/g),
		].length;
		assert.equal(slots, 3, "the main bot's slot, then one per pinned bot");
		assert.match(
			html,
			/<button type="button" class="dock-slot"><span class="avatar s32 av-\d" aria-hidden="true">/,
		);
		assert.deepEqual(
			[...html.matchAll(/<span class="dock-name">([^<]*)<\/span>/g)].map((m) => m[1]),
			["Pi", "Amy", "Zed"],
			"the main bot first, then pin order",
		);
		assert.match(
			html,
			/<span class="dock-name">Amy<\/span><span class="sr-only">, ready, Two articles about &lt;b&gt;files&lt;\/b&gt; are ready<\/span>/,
		);
		assert.match(
			html,
			/<span class="dock-name">Zed<\/span><span class="sr-only">, working, Working…<\/span>/,
		);
		assert.ok(html.indexOf('class="dock-slot selected"') < html.indexOf('class="dock-name">Amy'));
		assert.ok(html.indexOf('class="pi-dock-divider"') > html.indexOf('class="dock-name">Pi'));
		assert.ok(html.indexOf('class="pi-dock-divider"') < html.indexOf('class="dock-name">Amy'));
		assert.ok(html.indexOf('class="pi-dock"') < html.indexOf('<span class="row-name">Ada</span>'));
		const dockSection = html.slice(
			html.indexOf('class="pi-dock"'),
			html.indexOf('data-drop="list"'),
		);
		assert.equal(
			[...dockSection.matchAll(/class="ghost icon-btn dock-more"/g)].length,
			3,
			"main bot and both pinned bots have a corner ⋯ button",
		);
		const moreList = html.slice(html.indexOf('data-drop="list"'));
		assert.doesNotMatch(moreList, /<span class="row-name">(?:Pi|Amy|Zed)<\/span>/);
		assert.match(moreList, /<span class="row-name">Ada<\/span>/);
		assert.doesNotMatch(
			html.replaceAll(` style="--blob-dot:${BLOB_EYES}"`, ""),
			/\sstyle="|<style/,
		);
	});
	assert.match(css, /\.row-text \{[^}]*min-inline-size: 0;/);
	assert.match(
		css,
		/\.row-title \{[^}]*display: flex;[^}]*justify-content: space-between;[^}]*min-inline-size: 0;/,
	);
	assert.match(
		css,
		/\.row-name \{[^}]*min-inline-size: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/,
	);
	assert.match(
		css,
		/\.row-wrap:hover \.row-meta,\s*\.row-wrap:focus-within \.row-meta,\s*\.row-wrap\.menu-open \.row-meta \{\s*opacity: 0;/,
	);
});

test("preview card (SSR): the bot's name and its latest answer, two lines, visual only; shown on hover and on keyboard focus of a tile or a rail avatar", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderPreviewCard().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/^<div class="preview-card" aria-hidden="true"><span class="preview-name">Amy<\/span><span class="preview-text">Two articles about &lt;b&gt;files&lt;\/b&gt; are ready<\/span><\/div>$/,
			"the name and the start of the answer, as text",
		);
		assert.doesNotMatch(
			html.replaceAll(` style="--blob-dot:${BLOB_EYES}"`, ""),
			/\sstyle="|<style/,
		);
		// Two lines, cut with an ellipsis, and never on a narrow screen (no hover there).
		assert.match(css, /\.preview-text \{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/);
		assert.match(css, /\.preview-slot \{[^}]*position: absolute;[^}]*left: calc\(100% \+ 8px\);/);
		assert.match(css, /@media \(max-width: 767px\) \{[\s\S]*?\.preview-slot \{\s*display: none;/);
		// Hover and keyboard focus both open it, on a tile and on a rail avatar; the list scrolling closes it.
		const sidebar = readFileSync(path.join(root, "web/src/Sidebar.tsx"), "utf8");
		assert.match(
			sidebar,
			/onMouseEnter=\{\(event\) => props\.onPreview\(bot, event\.currentTarget\)\}/,
		);
		assert.match(sidebar, /onFocus=\{\(event\) => props\.onPreview\(bot, event\.currentTarget\)\}/);
		assert.match(sidebar, /onMouseLeave=\{props\.onPreviewEnd\}/);
		assert.match(sidebar, /onBlur=\{props\.onPreviewEnd\}/);
		assert.match(sidebar, /onScroll=\{hidePreview\}/);
		const sidebarPreview = readFileSync(path.join(root, "web/src/useSidebarPreview.ts"), "utf8");
		assert.match(sidebarPreview, /card\.current\?\.style\.setProperty\("--card-y"/);
	});
});

test("avatar tilt (css): a few degrees over 150 ms on hover and focus of a dock slot, a row, a rail avatar or the header pill, off under prefers-reduced-motion", () => {
	assert.match(
		css,
		/\.dock-slot:hover \.avatar,\s*\.dock-slot:focus-visible \.avatar,\s*\.row:hover \.avatar,\s*\.row:focus-visible \.avatar,\s*\.rail-bot:hover \.avatar,\s*\.rail-bot:focus-visible \.avatar,\s*\.bot-pill:hover > \.avatar,\s*\.bot-pill:focus-visible > \.avatar \{\s*transform: rotate\(-6deg\);/,
	);
	assert.match(css, /\.avatar \{[^}]*transition: transform 150ms var\(--ease\);/);
	const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(reduced, /\.dock-slot:hover \.avatar/, "the tilt is switched off there");
	assert.match(reduced, /\.bot-pill:hover > \.avatar/, "header pill tilt is switched off too");
	assert.match(reduced, /transform: none;/);
});

test("⌘K palette (SSR): a modal dialog named Search over a combobox and a listbox — Bots then Actions, the active row named by aria-activedescendant, no row a Tab stop", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderPalette().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/^<dialog class="modal palette" aria-label="Search" tabindex="-1">/,
			"a native modal over the dimmed app, named Search",
		);
		assert.doesNotMatch(html, /aria-modal|role="dialog"|modal-backdrop/);
		assert.match(
			html,
			/<input class="palette-field" role="combobox" aria-expanded="true" aria-controls="palette-listbox" aria-activedescendant="palette-option-0" aria-autocomplete="list" aria-label="Search bots, messages, settings" placeholder="Search bots, messages, settings…"/,
		);
		assert.match(
			html,
			/<div class="palette-list" id="palette-listbox" role="listbox" aria-label="Search results">/,
		);
		// Two groups, each labelled by its own heading (the heading is not a row).
		assert.deepEqual(
			[
				...html.matchAll(
					/<div class="palette-group" role="group" aria-labelledby="palette-(\w+)-label"><div class="palette-label" id="palette-\1-label">([^<]*)<\/div>/g,
				),
			].map((m) => [m[1], m[2]]),
			[
				["bots", "Bots"],
				["actions", "Actions"],
			],
		);
		// Every bot, in the sidebar's order, the main bot's row first and active; then the actions.
		const rows = [
			...html.matchAll(
				/<button type="button" id="palette-option-(\d+)" role="option" tabindex="-1" aria-selected="(true|false)" class="palette-option( active)?">/g,
			),
		];
		assert.equal(rows.length, 6 + 15, "six bots and fifteen actions");
		assert.deepEqual(
			rows.map((m) => Number(m[1])),
			rows.map((_, at) => at),
			"the ids are the flat row order, both groups in one run",
		);
		assert.equal(rows[0]?.[2], "true", "the first row is active when the palette opens");
		assert.equal(rows[0]?.[3], " active");
		assert.deepEqual(rows.filter((m) => m[2] === "true").length, 1, "exactly one active row");
		assert.doesNotMatch(html, /tabindex="0"/, "no row is a Tab stop (the field is the only one)");
		assert.deepEqual(
			[...html.matchAll(/<span class="palette-name">([^<]*)/g)].map((m) => m[1]),
			[
				"Pi",
				"Rex",
				"Scout",
				"Ada",
				"Newbie",
				"Kairos",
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
				"Rex settings",
				"Scout settings",
				"Ada settings",
				"Newbie settings",
				"Kairos settings",
			],
			"the bots, then the actions (New bot, Settings, each page, each bot's page)",
		);
		// A bot row: its avatar, its name, its row sentence. An action row: an icon and its label only.
		assert.match(
			html,
			/<button type="button" id="palette-option-0" role="option" tabindex="-1" aria-selected="true" class="palette-option active"><span class="avatar s20 blob-avatar" data-shape="pi-walker" data-primary="true"/,
			"the main bot's Playful π Walker avatar",
		);
		assert.match(
			html,
			/<span class="palette-text"><span class="palette-name">Pi<\/span><span class="palette-sentence">Here is the answer to your question about &lt;b&gt;files&lt;\/b&gt;<\/span><\/span>/,
		);
		assert.match(
			html,
			/<span class="palette-text"><span class="palette-name">New bot<\/span><\/span>/,
			"an action has no second line",
		);
		// A hidden bot is still offered, and says so.
		const hidden = ssr
			.renderPalette([{ ...ssr.BOTS[0], hidden: true }, ssr.BOTS[1]])
			.replaceAll("<!-- -->", "");
		assert.match(
			hidden,
			/<span class="palette-name">Pi<span class="palette-tag">Hidden<\/span><\/span>/,
		);
		assert.doesNotMatch(html, /palette-tag/, "no tag on a shown bot");
		assert.doesNotMatch(html, /palette-empty/, "rows to show: no 'No results'");
		assert.doesNotMatch(
			html.replaceAll(` style="--blob-dot:${BLOB_EYES}"`, ""),
			/\sstyle="|<style/,
		);
		assert.doesNotMatch(readable(html), BANNED);
		// Behaviour (source text; not run in a browser): the filter, the keys and the shortcut live in palette.ts, the field
		// takes the focus on open, Esc/outside click close, a choice closes first (so New bot gives the focus back to the opener),
		// the IME's Enter is not a choice, and Tab stays inside.
		const source = readFileSync(path.join(root, "web/src/CommandPalette.tsx"), "utf8");
		assert.match(source, /const groups = paletteGroups\(bots \?\? \[\], query, busyOf\)/);
		assert.match(
			source,
			/if \(event\.nativeEvent\.isComposing \|\| event\.keyCode === 229\) return;/,
		);
		assert.match(source, /const action = paletteKey\(event\.key, active, options\.length\)/);
		// The native modal contains Tab and answers Esc; the palette only names its own close and its light dismiss.
		assert.match(source, /<Modal[\s\S]*?onClose=\{onClose\}[\s\S]*?dismissOnBackdrop/);
		assert.doesNotMatch(source, /trapTab|aria-modal|role="dialog"/, "no hand-built modal left");
		assert.match(source, /field\.current\?\.focus\(\)/);
		assert.match(
			source,
			/return \(\) => \{\s*if \(!skipRestoreFocus\.current\) restoreFocus\(opener\);\s*\}/,
		);
		assert.match(source, /<p className="palette-empty">(?:No results|\{tr\("No results"\)\})<\/p>/);
		assert.match(source, /onClose\(\);\s*if \(item\.kind === "bot"\) onSelectBot\(item\.slug\);/);
		// ⌘K / Ctrl+K opens it from anywhere; it never opens over a menu or another dialog.
		const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
		const shortcuts = readFileSync(path.join(root, "web/src/useKeyboardShortcuts.ts"), "utf8");
		assert.match(
			shortcuts,
			/paletteShortcut\(event, \{ overlayOpen: false \}\)\) return;[\s\S]*?event\.preventDefault\(\);[\s\S]*?if \(overlayOpen\) return;/,
		);
		assert.match(app, /<CommandPalette/);
		assert.match(app, /onSelectBot=\{\(slug\) => showBot\(slug\)\}/);
		assert.match(app, /onClose=\{\(\) => setPalette\(undefined\)\}/);
		// The Search button at the top of the sidebar is what opens it with the pointer.
		const sidebar = readFileSync(path.join(root, "web/src/Sidebar.tsx"), "utf8");
		assert.match(sidebar, /props\.onSearch\?\.\(searchButton\.current\)/);
		assert.match(
			sidebar,
			/<span className="side-tip" aria-hidden="true">\s*(?:Search \(⌘K\)|\{tr\("Search \(⌘K\)"\)\})\s*<\/span>/,
		);
		// The palette's own look: a centred sheet over a dim backdrop, the active row tinted, the rest quiet.
		assert.match(css, /\.palette \{[^}]*width: min\(560px, 100%\);/);
		assert.match(css, /\.palette-list \{[^}]*max-height: 320px;[^}]*overflow-y: auto;/);
		assert.match(css, /\.palette-option\.active \{[^}]*background: var\(--selected\);/);
		assert.match(css, /\.palette-empty \{[^}]*color: var\(--ink-2\);/);
	});
	// ⌘1–9 are P2, not here; and the old picker is gone with its "+" (P1c).
	assert.doesNotMatch(css, /\.to-picker|\.to-list|\.rail-toggle/);
});

test("header (css): borderless peeking-notch pill centred in the header with soft top fade; the status words sit beside it; no About/actions rules remain", () => {
	assert.match(
		css,
		/\.chat-head \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, auto\) minmax\(0, 1fr\);[^}]*background: linear-gradient\(to bottom, var\(--sheet\) 82%, transparent\);/,
	);
	assert.match(css, /\.chat-head h1 \{[^}]*grid-column: 2;/);
	assert.match(css, /\.status-words \{[^}]*grid-column: 3;/, "beside the pill, outside it");
	assert.doesNotMatch(css, /head-actions|\.brand\b|\.sidebar-top/);
	for (const name of [
		"Chat.tsx",
		"useChatApprovals.ts",
		"useChatAvatar.ts",
		"useComposeFill.ts",
		"useChatScroll.ts",
	]) {
		const chat = readFileSync(path.join(root, "web/src", name), "utf8");
		assert.doesNotMatch(chat, /onOpenAbout|About \$\{|head-actions/, name);
	}
});

test("header + chat column (SSR): the bot pill (avatar, name, status words) and no About button; no role, no hosts, no tabs, no view switch; empty chat with starters; skeleton while loading", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderChat("answered").replaceAll("<!-- -->", "");
		// A bot's own chat carries Share at the right end (docs/share-plan.md slice S6): four columns, the pill still centred.
		assert.match(html, /<header class="chat-head with-share">/);
		// Info pane (docs/info-pane-plan.md + Pot UI v5 §5): the Peeking Notch pill is a button INSIDE the h1 that
		// toggles the pane — peeking avatar, 2-line text stack (Line 1: Name + dot + state), hidden chevron at rest.
		assert.match(
			html,
			/<h1 tabindex="-1"><button type="button" class="bot-pill" aria-expanded="false" aria-controls="info-pane">.*<span class="pill-text"><span class="pill-line1"><span class="pill-name">Pi<\/span><span class="pill-dot idle" aria-hidden="true"><\/span><span class="pill-state">idle<\/span><\/span><\/span><span class="pill-chevron" aria-hidden="true"><svg class="icon"[^>]*>.*<\/svg><\/span><\/button><\/h1><div class="head-end"><div class="status-words" role="status"><\/div><button type="button" class="ghost share-btn" aria-haspopup="menu" aria-expanded="false" title="Share"><span class="share-icon" aria-hidden="true">.*<\/span><span class="share-word">Share<\/span><\/button><\/div><\/header>/,
		);
		assert.doesNotMatch(html, /Ready/, "idle: no status text");
		const open = ssr.renderChatWith({ extra: {}, infoOpen: true }).replaceAll("<!-- -->", "");
		assert.match(open, /class="bot-pill" aria-expanded="true" aria-controls="info-pane"/);
		assert.doesNotMatch(html, /<div class="bot-pill">/, "the pill is no longer a div");
		assert.doesNotMatch(html, /About Pi|head-actions/, "no About button");
		// The header's only buttons: the drawer toggle, the pill, and Share (the one action Grok has there too).
		const header = /<header class="chat-head with-share">.*<\/header>/.exec(html)?.[0] ?? "";
		assert.equal(
			[...header.matchAll(/<button(?![^>]*(?:nav-toggle|bot-pill|share-btn))/g)].length,
			0,
			"no button in the header but the drawer toggle, the pill and Share",
		);
		assert.doesNotMatch(
			html,
			/aria-controls="bot-panel"/,
			"the button opens the info pane, not the old panel",
		);
		assert.doesNotMatch(
			html,
			/segmented|>Simple<|>Detailed</,
			"no view switch in the header (it is on the bot's page)",
		);
		assert.doesNotMatch(
			html,
			/primary teammate|Network|class="tab|>chat<|>memory<|>usage</i,
			"no role text, no hosts, no tabs",
		);
		assert.doesNotMatch(
			html,
			/Reset|Send<\/button>/,
			"no Reset in the chat, the Send button is an icon with a label",
		);

		const empty = ssr.renderChat("empty").replaceAll("<!-- -->", "");
		// Pi is the primary bot: Playful π Walker at 40px without star badge.
		assert.match(
			empty,
			/<div class="empty-chat"><span class="avatar s40 blob-avatar" data-shape="pi-walker" data-primary="true"[^>]*><svg class="blob"[^>]*>.*<\/svg><\/span><span class="sr-only" role="img" aria-label="Main bot"><\/span><h2>Say hello to Pi<\/h2><p>You are Pi, the primary teammate\.<\/p>/,
		);
		assert.equal([...empty.matchAll(/class="chip-button"/g)].length, 3, "three starter chips");

		const loading = ssr.renderChat("loading");
		assert.match(loading, /class="skeletons"/);
		assert.doesNotMatch(loading, /empty-chat|Say hello/);
		assert.match(loading, /Reconnecting…/);

		const error = ssr.renderChat("error").replaceAll("<!-- -->", "");
		assert.match(
			error,
			/<div class="alert"><span class="alert-icon">.*Something went wrong loading the messages\./,
		);
		assert.doesNotMatch(error, /HTTP 500/, "the technical text is only inside Details");
	});
});

test("bot page (SSR): About, Notifications, Model, Routines, Memory, Connected apps, Safety, Usage, Danger zone in that order; no tabs; Start over asks first", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderBotPage().replaceAll("<!-- -->", "");
		const ids = [...html.matchAll(/<section class="card(?: danger)?" id="([\w-]+)"/g)].map(
			(match) => match[1],
		);
		assert.deepEqual(ids, [
			"about",
			"notifications",
			"model",
			"routines",
			"memory",
			"connectors",
			"safety",
			"usage",
			"danger",
		]);
		const safety = html.slice(html.indexOf('id="safety"'), html.indexOf('id="usage"'));
		assert.ok(
			safety.indexOf("Computer access") < safety.indexOf('id="sites"'),
			"Safety holds Computer access, then Websites",
		);
		assert.match(html, /<h2 id="routines-title">Routines<\/h2>/, "the Routines section is there");
		assert.match(html, /<span>Refresh<\/span>/, "it can be refreshed like Memory and Usage");
		assert.doesNotMatch(html, /<aside class="panel"|class="panel-slot"/, "no right panel any more");
		assert.match(
			html,
			/<span class="address">Address: pi<\/span>/,
			"the address (slug) appears only here",
		);
		assert.match(
			html,
			/<summary>What it does<\/summary><div class="role-row notify-details-body"><p class="role">You are Pi, the primary teammate\./,
		);
		assert.match(
			html,
			/<button type="button" class="link" aria-label="Edit what Pi does">Edit<\/button>/,
			"the role row has an Edit button, closed to start with",
		);
		assert.doesNotMatch(html, /<textarea/, "the editor only opens after Edit");
		assert.match(html, /Web search &amp; browser/);
		assert.match(html, /Websites scripts &amp; commands may reach/);
		assert.match(html, /<h2 id="danger-title">Danger zone<\/h2>/);
		assert.match(html, /<h4>Start over<\/h4>/);
		assert.match(html, /<button type="button" class="danger-ghost">Start over…<\/button>/);
		assert.ok(
			html.indexOf("Start over…") > html.indexOf('id="usage"'),
			"the Danger zone is the last section",
		);
		assert.doesNotMatch(html, /role="alertdialog"/, "the confirmation only shows after the click");
		assert.doesNotMatch(html, /class="tab/);
		// Times are no longer set here: the section says which zone they are in and links to General.
		assert.doesNotMatch(html, /Change time zone<\/button>/);
	});
});

test("bot page (SSR): About keeps identity only; the role text and the tool list are native folds, closed by default", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderBotPage({ tools: ["read", "bash"] }).replaceAll("<!-- -->", "");
		const about = html.slice(html.indexOf('id="about"'), html.indexOf('id="notifications"'));
		assert.match(about, /<strong>Pi<\/strong>/);
		assert.match(about, /Address: pi/);
		assert.doesNotMatch(
			about,
			/Notify me|Responsibility|Computer access/,
			"nothing but identity and its folds",
		);
		assert.match(about, /<details class="notify-details"><summary>What it does<\/summary>/);
		assert.match(
			about,
			/<details class="notify-details"><summary>Tools<\/summary><div class="notify-details-body"><p class="quiet about-tools">read files, run commands<\/p>/,
		);
		assert.doesNotMatch(about, /<details[^>]* open/, "both folds start closed");
		// Notify me moved to its own card; Responsibility to Safety.
		const notifications = html.slice(
			html.indexOf('id="notifications"'),
			html.indexOf('id="model"'),
		);
		assert.match(notifications, /Notify me/);
		const safety = html.slice(html.indexOf('id="safety"'), html.indexOf('id="usage"'));
		assert.match(safety, /<h4>Responsibility<\/h4>/);
	});
});

test("bot page (SSR): Model links to AI accounts when no account is connected, and not when one is", async () => {
	await withSsr((ssr) => {
		const loading = ssr.renderModelSection(undefined, undefined).replaceAll("<!-- -->", "");
		assert.match(loading, /Loading…/, "while the list loads");
		assert.doesNotMatch(loading, /Connect an AI account/, "the link does not flash");
		const none = ssr.renderModelSection([], undefined).replaceAll("<!-- -->", "");
		assert.equal(none.match(/Connect an AI account/g)?.length, 1, "one link, not two");
		assert.match(none, /<a href="#\/settings\/models">Connect an AI account<\/a>/);
		// A model that is set but whose account is gone still gets the link, under the select.
		const gone = ssr
			.renderModelSection([], { provider: "anthropic", modelId: "claude" })
			.replaceAll("<!-- -->", "");
		assert.match(gone, /<a href="#\/settings\/models">Connect an AI account<\/a>/);
		const connected = ssr
			.renderModelSection(
				[
					{
						provider: "anthropic",
						providerLabel: "Anthropic",
						models: [{ id: "claude", name: "Claude" }],
					},
				],
				{ provider: "anthropic", modelId: "claude" },
			)
			.replaceAll("<!-- -->", "");
		assert.doesNotMatch(connected, /Connect an AI account|settings\/models/);
		assert.match(connected, /<option value="anthropic\/claude" selected="">Claude<\/option>/);
	});
});

test("About, What it does (SSR): the editor is a labelled textarea with the current text, Save and Cancel, the 4000-character cap and when the bot follows it; no role/system-prompt words", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderRoleEditor().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<details class="notify-details" open=""><summary>What it does<\/summary>/,
			"the editor's fold is open",
		);
		assert.match(
			html,
			/<textarea class="role-field" aria-label="What it does" rows="4" maxLength="4000">You are Pi, the primary teammate\. It helps with anything\.<\/textarea>/,
		);
		assert.match(html, /<p class="quiet">Pi follows the new text from its next message\.<\/p>/);
		assert.match(
			html,
			/<div class="card-actions"><button type="submit" class="primary">Save<\/button><button type="button" class="ghost">Cancel<\/button><\/div>/,
			"Save, then Cancel",
		);
		assert.doesNotMatch(
			html,
			/class="role"|>Edit<|role="alert"/,
			"no read-only text and no error yet",
		);
		assert.doesNotMatch(readable(html), /\b(role|system prompt|instructions?)\b/i);
		// A bot with no text yet says so; closed, it reads like any other row.
		const empty = ssr
			.renderRoleEditor({ bot: { ...ssr.BOTS[0], role: "" } as BotInfo, defaultEditing: false })
			.replaceAll("<!-- -->", "");
		assert.match(empty, /<p class="role">No description yet\.<\/p>/);
	});
});

test("About, What it does (source; the project's dialogs are tested this way, not in a browser): Esc cancels and the focus returns to Edit; Save sends only the role, shows it at once and puts it back with the reason if the save fails", () => {
	const row = readFileSync(path.join(root, "web/src/RoleRow.tsx"), "utf8");
	// Esc cancels (and is not passed on to the page); the focus goes back to the Edit button.
	assert.match(row, /event\.key !== "Escape"\) return;\s*event\.stopPropagation\(\);\s*close\(\);/);
	assert.match(row, /focusEdit\.current = true;\s*setEditing\(false\)/);
	assert.match(row, /editButton\.current\?\.focus\(\)/);
	// Opening focuses the text; Save is a real submit button, Cancel a plain one.
	assert.match(row, /area\?\.focus\(\)/);
	assert.match(row, /<button type="submit" className="primary">/);
	assert.match(row, /<button type="button" className="ghost" onClick=\{close\}>/);
	// Validation is the pure roleProblem; an unchanged text sends nothing.
	assert.match(row, /const wrong = roleProblem\(draft\)/);
	assert.match(row, /if \(next === bot\.role\) \{\s*close\(\);/);
	// Optimistic: the pending text is shown while the request runs, then the server's bot replaces it; a failure reopens the editor.
	assert.match(row, /api\.patchBot\(bot\.slug, \{ role: next \}\)/);
	assert.match(row, /const shown = pending \?\? bot\.role/);
	assert.match(row, /setPending\(next\);\s*close\(\);/);
	assert.match(row, /onChanged\(saved\)/);
	assert.match(row, /setFailure\([^)]*\);\s*setEditing\(true\)/);
	assert.match(row, /cause instanceof UnauthorizedError\) onUnauthorized\(\)/);
	assert.doesNotMatch(row, /style=\{|innerHTML/);
	// The About card renders it for every bot, the main one included.
	const page = readFileSync(path.join(root, "web/src/BotPage.tsx"), "utf8");
	assert.match(
		page,
		/<RoleRow\s+bot=\{bot\}\s+name=\{name\}\s+tools=\{aboutTools\}\s+onChanged=\{onChanged\}\s+onUnauthorized=\{onUnauthorized\}\s+\/>/,
	);
	// The client may send it.
	assert.match(
		readFileSync(path.join(root, "web/src/api.ts"), "utf8"),
		/name\?: string;\s*role\?: string;/,
	);
});

test("About, What it does: the same rules as the server (trimmed, not empty, at most 4000 characters)", () => {
	assert.equal(ROLE_MAX, 4000);
	assert.equal(MAX_ROLE_CHARS, ROLE_MAX, "the form never accepts what the server refuses");
	assert.equal(roleProblem("Reads the news."), undefined);
	assert.equal(roleProblem("   \n "), "Say what it does.");
	assert.equal(roleProblem(""), "Say what it does.");
	assert.equal(roleProblem("x".repeat(ROLE_MAX)), undefined);
	assert.equal(roleProblem(`  ${"x".repeat(ROLE_MAX)}  `), undefined, "trimmed first");
	assert.equal(roleProblem("x".repeat(ROLE_MAX + 1)), `Use at most ${ROLE_MAX} characters.`);
});

test("routines (SSR): a switch with aria-checked and the state in words, the schedule and next run, Test, last runs, the paused reason", async () => {
	await withSsr((ssr) => {
		const on = ssr
			.renderRoutine({
				lastRuns: [
					{ at: 1000, atText: "Mon 16 Nov, 7:00", status: "quiet", note: "nothing new" },
					{ at: 2000, atText: "Tue 17 Nov, 7:00", status: "done", note: "3 new articles" },
				],
			})
			.replaceAll("<!-- -->", "");
		assert.match(on, /<h4>Morning news<\/h4>/);
		assert.match(on, /<p class="routine-when">Every weekday at 7:00<\/p>/);
		assert.match(on, /<p class="quiet">Next run tomorrow at 7:00<\/p>/);
		// The switch: a real switch to a screen reader, its state in words too (never colour alone).
		assert.match(on, /<button type="button" role="switch" class="switch on" aria-checked="true"/);
		assert.match(on, /aria-label="Run &quot;Morning news&quot; on its schedule"/);
		assert.match(on, /<span class="switch-text">On<\/span>/);
		assert.match(on, /<button type="button" class="ghost small" aria-busy="false">Test<\/button>/);
		// Busy is aria-busy, never `disabled` (a disabled button drops the keyboard focus while it saves).
		assert.doesNotMatch(on, /<button[^>]*role="switch"[^>]*disabled/);
		assert.match(on, /role="switch"[^>]*aria-busy="false"/);
		// A test that is queued or running keeps the button busy, whoever started it.
		const testing = ssr.renderRoutine({ testing: true }).replaceAll("<!-- -->", "");
		assert.match(testing, /class="ghost small" aria-busy="true">Testing…<\/button>/);
		// Last runs: newest first, plain words, no status codes.
		assert.match(on, /<summary>Last runs<\/summary>/);
		assert.ok(
			on.indexOf("Tue 17 Nov, 7:00") < on.indexOf("Mon 16 Nov, 7:00"),
			"the newest run is first",
		);
		assert.match(on, /Reported: 3 new articles/);
		assert.match(on, /Nothing new/);

		// Off by the user: no next run, and the note says nothing about failures.
		const off = ssr.renderRoutine({ enabled: false, nextRun: null }).replaceAll("<!-- -->", "");
		assert.match(off, /aria-checked="false"/);
		assert.match(off, /<span class="switch-text">Off<\/span>/);
		assert.match(off, /<p class="quiet">Off<\/p>/);
		assert.match(off, /It hasn&#x27;t run yet\./);

		// Paused by the app: the reason in plain words, on the page (not only in the chat).
		const paused = ssr
			.renderRoutine({
				enabled: false,
				nextRun: null,
				pausedNote:
					"paused itself after 3 failed runs in a row; last problem: the bot gave no answer",
			})
			.replaceAll("<!-- -->", "");
		assert.match(paused, /<span class="switch-text">Paused<\/span>/, "the switch says it too");
		assert.match(paused, /<p class="quiet">Paused<\/p>/);
		assert.match(
			paused,
			/<p class="quiet">Paused itself after 3 failed runs in a row\. Last problem: the bot gave no answer\.<\/p>/,
		);

		// The owner's time zone is set in Settings › General, not in the chat and not on a bot's page: the picker's button
		// says which zone it is (or that nobody chose one), and the popover lists every zone with the time there.
		const zone = ssr.renderTimeZonePicker({ defaultOpen: false }).replaceAll("<!-- -->", "");
		assert.match(zone, /<span>Asia\/Ho_Chi_Minh<\/span>/);
		assert.doesNotMatch(zone, /Change time zone<\/button>/, "no text form any more");
		const detected = ssr
			.renderTimeZonePicker({ defaultOpen: false, autoDetected: true })
			.replaceAll("<!-- -->", "");
		assert.match(detected, /<span>Auto-detect \(Asia\/Saigon\)<\/span>/);
		const open = ssr.renderTimeZonePicker().replaceAll("<!-- -->", "");
		assert.match(open, /<span class="tz-time tnum">8:50 AM<\/span>/, "the time there now");
	});
});

test("new bot dialog (SSR): a dialog with the preview, Name your bot, shapes, colours, the address under the name, Cancel and a disabled Create; nothing about what it does or which websites", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNewBot().replaceAll("<!-- -->", "");
		assert.match(html, /^<dialog class="modal" aria-labelledby="new-bot-title">/);
		assert.doesNotMatch(html, /aria-modal|role="dialog"|modal-backdrop/);
		assert.match(html, /<h2 id="new-bot-title">New bot<\/h2>/);
		assert.match(html, /<label for="new-bot-name">Name your bot<\/label>/);
		// Grok-minimal: the role moved to About, the websites to the bot's page; no starter chips either.
		assert.doesNotMatch(html, /<textarea/, "no role textarea");
		assert.doesNotMatch(html, /new-bot-role|What should it do/);
		assert.doesNotMatch(html, /chip-button|data-role|data-name|starters/, "no preset chips");
		assert.doesNotMatch(
			html,
			/Websites scripts &amp; commands may reach|class="radio"|class="radios"/,
			"no websites",
		);
		assert.equal(
			[...html.matchAll(/<input type="radio"/g)].length,
			24,
			"only the 12 shapes and 12 colours are radios",
		);
		assert.doesNotMatch(
			html,
			/Address:/,
			"the address is derived server-side; the dialog never shows it",
		);
		assert.match(html, /<input id="new-bot-name"[^>]*maxLength="120"/, "name is capped at 120");
		assert.match(html, /<input id="new-bot-name"[^>]*value=""/, "the name starts empty");
		assert.match(html, /placeholder="Scout"/);
		assert.match(
			html,
			/>Cancel<\/button><button type="submit" class="primary" disabled="">Create<\/button>/,
			"Cancel left of Create; Create waits for a name",
		);
	});
});

test("new bot dialog (SSR, Grok's shape): the 96px preview on top, then the name, 12 shapes, 12 colours in the palette's order, then the actions; one shape and one colour chosen; no name = Create disabled", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNewBot().replaceAll("<!-- -->", "");
		const preview =
			/<div class="avatar-preview"><div class="blob-stage"><div class="blob-yaw"><svg class="blob" viewBox="0 0 48 48" width="96" height="96"/.exec(
				html,
			);
		assert.ok(preview, "a 96px blob preview");
		const at = (needle: string) => {
			const index = html.indexOf(needle);
			assert.ok(index >= 0, needle);
			return index;
		};
		const order = [
			at('class="avatar-preview"'),
			at('id="new-bot-name"'),
			at('<legend class="sr-only">Shape</legend>'),
			at('<legend class="sr-only">Colour</legend>'),
			at(">Cancel<"),
		];
		assert.deepEqual(
			order,
			[...order].sort((a, b) => a - b),
			"preview, name, shapes, colours, actions",
		);

		const group = (name: string): string => {
			const match = new RegExp(`<legend class="sr-only">${name}</legend>(.*?)</fieldset>`).exec(
				html,
			);
			assert.ok(match, name);
			return match[1] as string;
		};
		const shapes = group("Shape");
		const shapeNames = [...shapes.matchAll(/<span class="sr-only">([^<]*)<\/span><\/label>/g)].map(
			(m) => m[1],
		);
		assert.deepEqual(
			shapeNames,
			AVATAR_SHAPES.map((shape) => SHAPE_NAMES[shape]),
		);
		assert.equal(shapeNames.length, 12);
		assert.equal([...shapes.matchAll(/<input type="radio"/g)].length, 12);
		assert.equal([...shapes.matchAll(/ checked=""/g)].length, 1, "one shape is chosen");
		assert.match(
			shapes,
			/^<label class="pick" title="Round"><input type="radio" class="sr-only" name="new-bot-shape" checked=""/,
			"the first shape",
		);
		assert.equal(
			[...shapes.matchAll(/<svg class="blob" viewBox="0 0 48 48" width="40" height="40"/g)].length,
			12,
			"40px blobs in 48px cells",
		);

		const swatches = group("Colour");
		const colourNames = [
			...swatches.matchAll(/<span class="sr-only">([^<]*)<\/span><\/label>/g),
		].map((m) => m[1]);
		assert.deepEqual(colourNames, [
			"White",
			"Brown",
			"Red",
			"Orange",
			"Amber",
			"Green",
			"Teal",
			"Blue",
			"Purple",
			"Pink",
			"Grey",
			"Lime",
		]);
		assert.equal([...swatches.matchAll(/<input type="radio"/g)].length, 12);
		assert.equal([...swatches.matchAll(/ checked=""/g)].length, 1, "one colour is chosen");
		assert.equal([...swatches.matchAll(/<circle [^>]*r="9\.5"/g)].length, 12, "20px circles");

		// The preview and every shape are drawn in the chosen colour (the default is not white and not the main bot's green).
		const chosen = defaultAvatar(ssr.BOTS.length);
		const hex = AVATAR_PALETTE[chosen.color]?.hex as string;
		assert.equal(
			[...html.matchAll(new RegExp(`class="blob-body" d="[^"]*" fill="${hex}"`, "g"))].length,
			13,
			"preview + 12 shapes",
		);
		assert.match(html, /<button type="submit" class="primary" disabled="">Create<\/button>/);
		// The first paint (no script yet) is the chosen shape's final path with its two eyes: the morph only starts on a click.
		const final = ssr.BLOBS[chosen.shape] as BlobDraw;
		const previewHtml = /<div class="avatar-preview">(.*?)<\/div>/.exec(html)?.[1] ?? "";
		assert.ok(
			previewHtml.includes(`<path class="blob-body" d="${final.body}" fill="${hex}"></path>`),
		);
		assert.equal([...previewHtml.matchAll(/<circle class="blob-eye" /g)].length, 2, "two eyes");
		assert.doesNotMatch(previewHtml, /style=/, "motion is in app.css, not inline");
		assert.match(
			previewHtml,
			/<g transform="rotate\(-8 24 24\)"><path class="blob-body"/,
			"rests tilted",
		);
		assert.doesNotMatch(previewHtml, /spinning/, "the first paint is still");
		assert.equal(
			[...shapes.matchAll(/<circle class="blob-eye" /g)].length,
			24,
			"12 still blobs in the grid, two eyes each",
		);
	});
});

test("new bot dialog (source): the choice is sent with the bot (api.createBot gets it) and the preview follows the clicks", () => {
	const dialog = readFileSync(path.join(root, "web/src/NewBot.tsx"), "utf8");
	assert.match(dialog, /api\.createBot\(name\.trim\(\), avatar\)/, "no address is sent");
	assert.doesNotMatch(dialog, /editingAddress|Address:/, "the address line is gone");
	assert.doesNotMatch(
		dialog,
		/setRole|errors\.role|new-bot-role|What should it do|setHosts|SitePicker/,
		"no role, no websites, no starters",
	);
	assert.match(
		dialog,
		/useState<StoredAvatar>\(\(\) => defaultAvatar\(bots\.length\)\)/,
		"not derived from the typed name",
	);
	// The grid and the swatches are the shared pieces (AvatarPick.tsx), which the info pane's editor uses too.
	assert.match(
		dialog,
		/<AvatarPickers group="new-bot" avatar=\{avatar\} base=\{avatar\} onChange=\{setAvatar\} \/>/,
	);
	const pick = readFileSync(path.join(root, "web/src/AvatarPick.tsx"), "utf8");
	assert.match(pick, /onChange=\{\(shape\) => onChange\(\{ \.\.\.current, shape \}\)\}/);
	assert.match(pick, /onChange=\{\(color\) => onChange\(\{ \.\.\.current, color \}\)\}/);
	const client = readFileSync(path.join(root, "web/src/api.ts"), "utf8");
	assert.match(
		client,
		/\.\.\.\(avatar \? \{ avatar \} : \{\}\)/,
		"the client sends it only when there is one",
	);
});

test("blob avatars: 12 shapes and 12 colours, the same ones the server accepts; every shape is one filled body plus two eye dots; the eyes read on every colour (≥ 4.5:1)", async () => {
	assert.deepEqual(
		[...AVATAR_SHAPES],
		[...SERVER_AVATAR_SHAPES],
		"web and server shape lists are equal, in order",
	);
	assert.equal(AVATAR_PALETTE.length, AVATAR_COLORS);
	assert.equal(AVATAR_SHAPES.length, 12);
	assert.equal(new Set(AVATAR_PALETTE.map((colour) => colour.name)).size, 12, "12 distinct names");
	assert.equal(new Set(AVATAR_PALETTE.map((colour) => colour.hex)).size, 12, "12 distinct colours");
	for (const colour of AVATAR_PALETTE) {
		const ratio = contrast(BLOB_EYES, colour.hex);
		assert.ok(ratio >= 4.5, `eyes on ${colour.name} (${colour.hex}) is ${ratio.toFixed(2)}:1`);
	}
	assert.equal(PI_WALKER_DOT_Y, 15);
	assert.deepEqual(PI_WALKER_EYES, [
		[18.2, 15.0, 3.0],
		[30.2, 15.0, 3.0],
	]);
	assert.match(PI_WALKER_PATH, /^M 5\.5,15\.2 .* Z$/);
	assert.ok(
		contrast(BLOB_EYES, AVATAR_PALETTE[PRIMARY_AVATAR.color]?.hex as string) >= 4.5,
		"Playful π Walker default primary colour has ≥ 4.5:1 contrast with eyes",
	);
	await withSsr((ssr) => {
		assert.deepEqual(Object.keys(ssr.BLOBS), [...AVATAR_SHAPES]);
		for (const shape of AVATAR_SHAPES) {
			const { body, eyes } = ssr.BLOBS[shape] as BlobDraw;
			assert.match(body, /^M[-\d. ,A-Za-z]+Z$/, `${shape}: a closed path`);
			assert.doesNotMatch(body + JSON.stringify(eyes), /NaN|undefined|null/, shape);
			assert.equal(eyes.length, 2, `${shape}: two eyes`);
			assert.ok(SHAPE_NAMES[shape], `${shape} has a name for screen readers`);
		}
	});
});

test("blob avatars: storedAvatar accepts only a shipped shape and a colour 0–11; defaultAvatar is shape 0, never white or the main bot's green, round-robin", () => {
	assert.deepEqual(storedAvatar({ shape: "heart", color: 7 }), { shape: "heart", color: 7 });
	assert.deepEqual(storedAvatar({ shape: "circle", color: 0 }), { shape: "circle", color: 0 });
	assert.deepEqual(storedAvatar({ shape: "fluffy", color: 11 }), { shape: "fluffy", color: 11 });
	for (const bad of [
		undefined,
		null,
		"heart",
		3,
		{},
		{ shape: "heart" },
		{ color: 1 },
		{ shape: "triangle", color: 1 },
		{ shape: "heart", color: 12 },
		{ shape: "heart", color: -1 },
		{ shape: "heart", color: 1.5 },
		{ shape: "heart", color: "1" },
	]) {
		assert.equal(storedAvatar(bad), undefined, JSON.stringify(bad));
	}
	const seen = new Set<number>();
	for (let count = 0; count < 20; count++) {
		const avatar = defaultAvatar(count);
		assert.equal(avatar.shape, AVATAR_SHAPES[0]);
		assert.ok(avatar.color !== 0 && avatar.color !== 5, `count ${count}: not white, not green`);
		seen.add(avatar.color);
	}
	assert.equal(seen.size, 10, "all ten other colours come round");
	assert.notDeepEqual(defaultAvatar(1), defaultAvatar(2), "the next bot gets the next colour");
	assert.deepEqual(defaultAvatar(0), defaultAvatar(10), "and round again");
});

test("avatars (SSR): a stored avatar draws its blob (from the context or the prop) in place of the disc; a bot without one renders exactly the derived disc as before", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderStoredAvatars().replaceAll("<!-- -->", "");
		const heart = ssr.BLOBS.heart as BlobDraw;
		const gear = ssr.BLOBS.gear as BlobDraw;
		const eyes = (draw: BlobDraw): string =>
			draw.eyes
				.map(
					([cx, cy, r]) =>
						`<circle class="blob-eye" cx="${cx}" cy="${cy}" r="${r}" fill="${BLOB_EYES}"></circle>`,
				)
				.join("");
		// Scout: from the context — the heart in palette colour 7 (Blue), 32px, no `av-N` disc class.
		assert.match(
			html,
			new RegExp(
				`<span class="avatar s32 blob-avatar" data-shape="heart" style="--blob-dot:${BLOB_EYES}" aria-hidden="true"><svg class="blob" viewBox="0 0 48 48" width="32" height="32" aria-hidden="true"><path class="blob-body" d="${heart.body}" fill="${AVATAR_PALETTE[7]?.hex}"></path>${eyes(heart)}</svg></span>`,
			),
		);
		// Ada: from the prop — the gear in colour 3 (Orange), 20px, with her status dot inside the avatar.
		assert.match(
			html,
			new RegExp(
				`<span class="avatar s20 blob-avatar working" data-shape="gear" style="--blob-dot:${BLOB_EYES}" aria-hidden="true"><svg class="blob" viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path class="blob-body" d="${gear.body}" fill="${AVATAR_PALETTE[3]?.hex}"></path>${eyes(gear)}</svg><span class="status-dot working"></span></span>`,
			),
		);
		// Rex: nothing stored — the same disc, class and initial as before (here no glyph, so the letter).
		assert.match(html, /<span class="avatar s32 av-\d" aria-hidden="true">R<\/span>/);
		assert.equal(
			[...html.matchAll(/class="avatar s\d+ av-\d/g)].length,
			1,
			"only the derived one is a disc",
		);
		// And the derived markup does not depend on the context at all.
		const plain = ssr.renderAvatars().replaceAll("<!-- -->", "");
		assert.match(plain, /<span class="avatar s32 av-\d" aria-hidden="true"><svg class="glyph"/);
		assert.doesNotMatch(plain, /blob/);
	});
	// Only Avatar (icons.tsx) draws an avatar: no other view builds the disc or the blob wrapper by hand, so all of them follow.
	const srcRoot = path.join(root, "web/src");
	const offenders = readdirSync(srcRoot, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
		.map((entry) => path.relative(srcRoot, path.join(entry.parentPath, entry.name)))
		.filter((file) => file !== "icons.tsx")
		.filter((file) =>
			/className=\{?[`"']avatar[ s`"']|\bav-\$\{/.test(
				readFileSync(path.join(srcRoot, file), "utf8"),
			),
		);
	assert.deepEqual(offenders, [], "every avatar goes through <Avatar>");
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.match(
		app,
		/<AvatarsContext\.Provider value=\{avatars\}>/,
		"App hands the stored avatars to every Avatar",
	);
	assert.match(app, /map\.set\(bot\.slug, avatar\)/);
});

test("App (SSR, before the list loads): sidebar skeleton and an empty main place; no crash, no stale words", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderApp();
		assert.match(html, /class="skeleton-row"|class="row skeleton-row"/);
		assert.match(html, /class="main-empty"/);
		assert.doesNotMatch(html, /Loading|loading…/);
	});
});

// ───────────────────────────── slash guard (docs/design.md §7) ─────────────────────────────

test("slash guard: `/bot hosts …` gets the websites note, other `/…` the terminal note, anything else is sent", () => {
	const hosts = guardSlash("/bot hosts scout add example.com", "Pi");
	assert.equal(hosts.send, false);
	if (!hosts.send) {
		assert.equal(hosts.note.kind, "hosts");
		assert.equal(
			hosts.note.text,
			"That's a terminal command. To change which websites Pi may open, use Settings → Pi → Websites.",
		);
	}
	const bare = guardSlash("/bot hosts", "Scout");
	assert.equal(bare.send === false && bare.note.kind, "hosts");
	assert.equal(bare.send === false && bare.note.text.includes("Settings → Scout → Websites"), true);
	assert.equal(
		guardSlash("  /BOT   hosts x", "Pi").send,
		false,
		"leading space and case do not hide it",
	);

	for (const input of [
		"/foo",
		"/new",
		"/bot",
		"/bot new x",
		"/bot hostsx",
		"/",
		"/ hello",
		"//path",
	]) {
		const guard = guardSlash(input, "Pi");
		assert.equal(guard.send, false, input);
		if (!guard.send) {
			assert.equal(guard.note.kind, "terminal", input);
			assert.match(
				guard.note.text,
				/^Commands only work in the terminal app\. If you meant a path, start with a word/,
			);
		}
	}

	for (const input of [
		"hello /x",
		"hello",
		"what is /bot hosts?",
		"a\n/b",
		"  hi",
		"https://x.test/y",
		"/ is a slash".slice(2),
	]) {
		assert.deepEqual(guardSlash(input, "Pi"), { send: true }, input);
	}
});

test("composer source: the only send call sits behind the slash guard, and nothing sends a leading slash around it", () => {
	const source = readFileSync(path.join(root, "web", "src", "Composer.tsx"), "utf8");
	const guardAt = source.indexOf("guardSlash(");
	const sendAt = source.indexOf("api.send(");
	assert.ok(guardAt > 0 && sendAt > guardAt, "guardSlash runs before api.send");
	assert.equal([...source.matchAll(/api\.send\(/g)].length, 1, "one send path");
	const between = source.slice(guardAt, sendAt);
	assert.match(
		between,
		/if \(!guard\.send\)[\s\S]*return;/,
		"a guarded message returns before sending",
	);
});

// ───────────────────────────── sidebar logic ─────────────────────────────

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

test("sidebar order: the server's position decides, never the array order or the status; the status stays in the row (sectionOf)", () => {
	// The response array is creation order; `position` is the manual order. A failed and a working bot do not float.
	const bots = [
		botOf({ slug: "a", position: 3 }),
		botOf({ slug: "b", failed: true, position: 2 }),
		botOf({ slug: "c", busy: true, position: 0 }),
		botOf({ slug: "d", busy: true, failed: true, position: 1 }),
	];
	assert.deepEqual(
		layout(bots).list.map((bot) => bot.slug),
		["c", "d", "b", "a"],
	);
	assert.deepEqual(
		layout(bots, (bot) => bot.slug === "a").list.map((bot) => bot.slug),
		["c", "d", "b", "a"],
		"the live busy flag of the open bot does not move its row either",
	);
	assert.deepEqual(layout([]).list, []);
	// What a row says is still decided by the state: working beats failed, waiting beats both.
	assert.equal(sectionOf(bots[2] as BotInfo, true), "working");
	assert.equal(sectionOf(bots[0] as BotInfo, true), "working");
	assert.equal(sectionOf(bots[1] as BotInfo, false), "failed");
	assert.equal(sectionOf(bots[0] as BotInfo, false), "bots");
	assert.equal(sectionOf(bots[1] as BotInfo, true, true), "needs");
});

test("sidebar sentence: working, failed, the next routine run, the answer's start, or 'Say hello' — never the role or the slug", () => {
	assert.equal(rowSentence(botOf({ preview: "old" }), true), "Working…");
	assert.equal(
		rowSentence(botOf({ failed: true, preview: "old" }), false),
		"Couldn't finish the last task",
	);
	// What is happening now wins over what will happen; a planned run wins over the last answer.
	assert.equal(
		rowSentence(botOf({ nextRun: "tomorrow at 7:00", preview: "old" }), false),
		"Next run tomorrow at 7:00",
	);
	assert.equal(
		rowSentence(botOf({ failed: true, nextRun: "tomorrow at 7:00" }), false),
		"Couldn't finish the last task",
	);
	assert.equal(rowSentence(botOf({ nextRun: "tomorrow at 7:00" }), true), "Working…");
	assert.equal(rowSentence(botOf({ preview: "  Here you go  " }), false), "Here you go");
	assert.equal(
		rowSentence(botOf({ role: "SECRET ROLE", slug: "secret-slug" }), false),
		"Say hello",
	);
});

test("relativeTime: now, minutes, hours, weekday within a week, then month and day", () => {
	const now = new Date(2026, 10, 18, 12, 0, 0).getTime();
	assert.equal(relativeTime(now - 5_000, now), "now");
	assert.equal(relativeTime(now - 59_000, now), "now");
	assert.equal(relativeTime(now - 60_000, now), "1m");
	assert.equal(relativeTime(now - 12 * 60_000, now), "12m");
	assert.equal(relativeTime(now - 59 * 60_000, now), "59m");
	assert.equal(relativeTime(now - 3 * 3600_000, now), "3h");
	assert.equal(relativeTime(now + 5_000, now), "now", "a clock a little ahead is still now");
	const twoDays = new Date(2026, 10, 16, 9, 0, 0).getTime();
	assert.equal(relativeTime(twoDays, now), "Mon");
	const older = new Date(2026, 9, 3, 9, 0, 0).getTime();
	assert.equal(relativeTime(older, now), "Oct 3");
	assert.equal(relativeTime(Number.NaN, now), "now");
});

test("unread: newer than last seen, not open, not running; a bot seen for the first time starts as seen; opening a bot marks it seen", () => {
	const a = botOf({ slug: "a", lastActivityAt: 500 });
	const b = botOf({ slug: "b", lastActivityAt: 900 });
	// first sight: nothing is unread
	const first = markSeen({}, [a, b], "a");
	assert.deepEqual({ ...first }, { a: 500, b: 900 });
	assert.equal(isUnread(b, first, "a", false), false);
	// b finishes something while a is open
	const b2 = botOf({ slug: "b", lastActivityAt: 1200 });
	assert.equal(isUnread(b2, first, "a", false), true);
	assert.equal(isUnread(b2, first, "a", true), false, "a running bot shows working, not unread");
	assert.equal(isUnread(b2, first, "b", false), false, "the open bot is never unread");
	// opening b marks it seen
	const second = markSeen(first, [a, b2], "b");
	assert.deepEqual({ ...second }, { a: 500, b: 1200 });
	assert.equal(isUnread(b2, second, "a", false), false);
	// nothing changed: the same object (no state churn on every poll)
	assert.equal(markSeen(second, [a, b2], "b"), second);
	assert.equal(isUnread(a, {}, undefined, false), false, "no record: not unread");

	// Server-authoritative rules (Approach Y): markedUnread wins, non-null seenEntryId ignores stale localStorage.
	const serverRead = botOf({
		slug: "b",
		lastActivityAt: 9999,
		lastActivityEntryId: 10,
		seenEntryId: 10,
	});
	assert.equal(isUnread(serverRead, { b: 1 }, "a", false), false);
	const serverUnread = botOf({
		slug: "b",
		lastActivityAt: 100,
		lastActivityEntryId: 11,
		seenEntryId: 10,
	});
	assert.equal(isUnread(serverUnread, { b: 9999 }, "a", false), true);
	const marked = botOf({
		slug: "b",
		lastActivityAt: 100,
		lastActivityEntryId: 10,
		seenEntryId: 10,
		markedUnread: true,
	});
	assert.equal(isUnread(marked, { b: 9999 }, "a", false), true);
	assert.equal(isUnread(marked, { b: 9999 }, "b", false), false, "open bot is never unread");
	assert.equal(isUnread(marked, { b: 9999 }, "a", true), false, "working bot shows working");
	// seenEntryId === null falls back to localStorage.
	const fallback = botOf({
		slug: "b",
		lastActivityAt: 1200,
		lastActivityEntryId: 5,
		seenEntryId: null,
	});
	assert.equal(isUnread(fallback, { b: 900 }, "a", false), true);
	assert.equal(isUnread(fallback, { b: 1200 }, "a", false), false);
});

test("last-seen storage: tolerant of garbage, blocked storage and prototype keys", () => {
	assert.deepEqual({ ...parseSeen(null) }, {});
	assert.equal(
		Object.getPrototypeOf(parseSeen(null)),
		null,
		"no Object.prototype keys (a bot may be called constructor)",
	);
	assert.deepEqual({ ...parseSeen("not json") }, {});
	assert.deepEqual({ ...parseSeen("[1,2]") }, {});
	assert.deepEqual({ ...parseSeen('{"a":5,"b":"x","c":null}') }, { a: 5 });
	const hostile = parseSeen('{"__proto__":5,"constructor":6}');
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.equal(Object.getPrototypeOf(hostile), null);
	const memory = new Map<string, string>();
	const store = {
		getItem: (k: string) => memory.get(k) ?? null,
		setItem: (k: string, v: string) => void memory.set(k, v),
	};
	saveSeen({ pi: 7 }, store);
	assert.equal(memory.get(SEEN_KEY), '{"pi":7}');
	assert.deepEqual({ ...loadSeen(store) }, { pi: 7 });
	const blocked = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
	};
	assert.deepEqual({ ...loadSeen(blocked) }, {});
	assert.doesNotThrow(() => saveSeen({ pi: 1 }, blocked));
	assert.deepEqual({ ...loadSeen(undefined) }, {}, "no storage at all (node)");
});

// ───────────────────────────── avatars, names, new-bot form ─────────────────────────────

/** The eight starter names of the old New bot chips with their roles: they keep their glyphs (by name, and by role text). */
const GLYPH_TEMPLATES: readonly { name: string; role: string }[] = [
	{
		name: "Iris",
		role: "A researcher bot: finds things on the web and reports back with sources.",
	},
	{ name: "Daedalus", role: "A coder bot: writes and fixes code in its own workspace." },
	{ name: "Kalliope", role: "A writer bot: drafts and edits documents." },
	{ name: "Themis", role: "A reviewer bot: reads work and says what could be better." },
	{ name: "Argus", role: "A watcher bot: keeps an eye on things and reports changes." },
	{ name: "Odysseus", role: "A scout bot: plans how to get a hard job done." },
	{ name: "Mnemo", role: "A memory bot: keeps track of what the team decided." },
	{ name: "Kairos", role: "A scheduler bot: does small jobs on a schedule." },
];

test("avatar glyphs: template name first (any case), then English and Vietnamese role keywords, then no glyph (the initial)", () => {
	// (a) the template names, exact and case-insensitive; Athena and Pi share the spark.
	for (const id of [
		"iris",
		"daedalus",
		"kalliope",
		"themis",
		"argus",
		"odysseus",
		"mnemo",
		"kairos",
	] as const) {
		const name = id.charAt(0).toUpperCase() + id.slice(1);
		assert.equal(avatarGlyph(id, name, ""), id, name);
		assert.equal(
			avatarGlyph(id, `  ${name.toUpperCase()} `, "writes code"),
			id,
			`${name} wins over the role`,
		);
	}
	assert.equal(avatarGlyph("athena", "Athena", ""), "spark");
	assert.equal(avatarGlyph("pi", "Pi", ""), "spark");
	assert.equal(
		avatarGlyph("pi", "Pi Bot", ""),
		"spark",
		"the primary bot keeps the spark under its new name",
	);
	assert.equal(avatarGlyph("kairos", "", ""), "kairos", "an empty name falls back to the slug");
	assert.ok(
		GLYPH_IDS.includes("spark") && GLYPH_IDS.length === 9,
		"nine glyphs, one per role + the spark",
	);

	// (b) role keywords, English and Vietnamese, whole words only; the first matching rule wins.
	const role = (text: string) => avatarGlyph("custom", "Custom", text);
	assert.equal(role("A researcher bot: finds things on the web."), "iris");
	assert.equal(role("Tìm kiếm tài liệu trên mạng."), "iris");
	assert.equal(role("Nghiên cứu thị trường."), "odysseus", "research is the scout's word pair");
	assert.equal(role("Writes and fixes code."), "daedalus", "code beats write");
	assert.equal(role("Bot lập trình."), "daedalus");
	assert.equal(role("Drafts and edits documents; writes well."), "kalliope");
	assert.equal(role("Viết báo cáo tuần."), "kalliope");
	assert.equal(role("Reads work and says what could be better."), "themis");
	assert.equal(role("Đọc và góp ý."), "themis");
	assert.equal(role("A watcher bot: keeps an eye on things."), "argus");
	assert.equal(role("Theo dõi máy chủ."), "argus");
	assert.equal(role("Plans how to get a hard job done."), "odysseus");
	assert.equal(role("Lập kế hoạch."), "odysseus");
	assert.equal(role("Remembers what the team decided."), "mnemo");
	assert.equal(role("Ghi nhớ quyết định."), "mnemo");
	assert.equal(role("Does small jobs on a schedule."), "kairos");
	assert.equal(role("Chạy theo lịch."), "kairos");
	// the general words give the spark, but only when no specific role matched.
	assert.equal(role("You are Pi, the primary teammate."), "spark");
	assert.equal(role("Trợ lý chung."), "spark");
	assert.equal(
		role("A coding assistant."),
		"daedalus",
		"a specific keyword beats the general word",
	);
	assert.equal(role("A code reviewer."), "daedalus", "the first rule of the list wins");

	// The eight template roles themselves, under a custom name: the role text alone finds the right glyph.
	for (const template of GLYPH_TEMPLATES) {
		const byName = avatarGlyph("x", template.name, "");
		assert.ok(byName, `${template.name} has a glyph`);
		assert.equal(avatarGlyph("custom", "Custom", template.role), byName, template.role);
	}

	// (c) nothing to go on: no glyph, so the initial stays (a wrong icon is worse than a letter).
	assert.equal(role("Keeps the books tidy."), undefined);
	assert.equal(role(""), undefined);
	assert.equal(avatarGlyph("ada", "Ada", ""), undefined);
	assert.equal(role("webhooks"), undefined, "whole words only");
	assert.equal(role("codeless"), undefined);
	assert.equal(role("lịch sự"), undefined, "not the polite word");

	// hostile input: never throws, never a glyph out of nonsense.
	for (const text of [
		"\u0000\u0007",
		"<script>alert(1)</script>",
		"😀".repeat(200),
		"a".repeat(20_000),
	]) {
		assert.equal(role(text), undefined, JSON.stringify(text.slice(0, 12)));
	}
	assert.equal(avatarGlyph("x", "Y", undefined as unknown as string), undefined, "no role at all");
	assert.equal(
		avatarGlyph("x", undefined as unknown as string, "code"),
		"daedalus",
		"no name: the slug is read",
	);
	assert.equal(
		avatarGlyph(undefined as unknown as string, undefined as unknown as string, ""),
		undefined,
	);
});

test("avatars (SSR): a template-named bot and a role keyword get a glyph svg inside .avatar; a custom name keeps its initial", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderAvatars().replaceAll("<!-- -->", "");
		const avatars = [
			...html.matchAll(/<span class="avatar s32 av-\d" aria-hidden="true">(.*?)<\/span>/g),
		].map((match) => match[1] ?? "");
		assert.equal(avatars.length, 3);
		// Iris (template name): the paper plane — two paths, white on the colour, hidden from the screen reader.
		assert.match(
			avatars[0] ?? "",
			/^<svg class="glyph" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75"[^>]*aria-hidden="true"><path d="M14 2\.5L2 8l4\.5 1\.5L14 2\.5z"><\/path>/,
		);
		assert.equal([...(avatars[0] ?? "").matchAll(/<path /g)].length, 2, "≤ 3 paths");
		// The glyph strokes with currentColor and `.avatar` is white: the same white as the initial (contrast test above).
		assert.match(css, /\.avatar \{[^}]*color: #fff;/);
		// Rex, no template name, role "Theo dõi …": the eye.
		assert.match(avatars[1] ?? "", /^<svg class="glyph"/);
		assert.match(avatars[1] ?? "", /M1\.5 8s2\.5-4\.5 6\.5-4\.5S14\.5 8 14\.5 8/);
		// Ada, a custom name and a role with no keyword: the letter, no svg.
		assert.equal(avatars[2], "A");
	});
});

test("brand: the product name is Pot in the sidebar wordmark, the signed-out screen, the sign-in pages and the HTML title", async () => {
	await withSsr((ssr) => {
		// Pot UI v5 (docs/pot-ui-redesign.md §1, §3): the Pot wordmark sits in the sidebar header and across auth/shell pages.
		const app = ssr.renderApp().replaceAll("<!-- -->", "");
		assert.match(app, /<span class="sidebar-brand">Pot<\/span>/);
		assert.doesNotMatch(app, /class="brand"|>Stoa</);
		assert.doesNotMatch(app, /pi-bot/);
		const sidebar = ssr.renderSidebar().replaceAll("<!-- -->", "");
		assert.match(sidebar, /<span class="sidebar-brand">Pot<\/span>/);
		assert.doesNotMatch(sidebar, /class="brand"|>Stoa</);
		for (const loggedOut of [true, false]) {
			const html = ssr.renderSignedOut(loggedOut).replaceAll("<!-- -->", "");
			assert.match(html, /<main class="signed-out"><h1>Pot<\/h1>/);
			assert.doesNotMatch(html, /Stoa|pi-bot/, "the signed-out screen says Pot");
		}
	});
	// The pages the server writes itself, and the shell's <title> and offline page.
	assert.match(SIGN_IN_REQUIRED_HTML, /<title>Pot — sign in<\/title>/);
	assert.match(SIGN_IN_REQUIRED_HTML, /<h1>Pot<\/h1>/);
	assert.match(SIGN_IN_FAILED_HTML, /<title>Pot — sign in<\/title>/);
	assert.match(SIGN_IN_FAILED_HTML, /<h1>Pot<\/h1>/);
	assert.match(SIGN_IN_FAILED_HTML, /<link rel="stylesheet" href="\/signin\.css">/);
	assert.match(SIGN_IN_FAILED_HTML, /<script src="\/signin\.js" defer><\/script>/);
	const failedWithoutSigninScript = SIGN_IN_FAILED_HTML.replace(
		'<script src="/signin.js" defer></script>',
		"",
	);
	assert.doesNotMatch(failedWithoutSigninScript, /<script|\sstyle=|\son[a-z]+\s*=/i);
	assert.match(SIGNED_IN_HTML, /<title>Pot<\/title>/);
	assert.doesNotMatch(SIGN_IN_REQUIRED_HTML + SIGN_IN_FAILED_HTML + SIGNED_IN_HTML, /Stoa|pi-bot/);
	const index = readFileSync(path.join(root, "web/index.html"), "utf8");
	assert.match(index, /<title>Pot<\/title>/);
	assert.match(index, /<meta name="apple-mobile-web-app-title" content="Pot">/);
	assert.match(index, /<noscript>Pot needs JavaScript\.<\/noscript>/);
	assert.doesNotMatch(index, /Stoa|pi-bot/);
	const offline = readFileSync(path.join(root, "web/offline.html"), "utf8");
	assert.match(offline, /<title>Pot — offline<\/title>/);
	assert.match(offline, /<h1>Pot<\/h1>/);
	assert.doesNotMatch(offline, /Stoa|pi-bot/);
});

test("avatars: stable index 0–7 from the slug, initial of the name uppercased, display name falls back to a capitalised slug", () => {
	assert.equal(avatarIndex("scout"), avatarIndex("scout"));
	const used = new Set<number>();
	for (const slug of [
		"pi",
		"scout",
		"rex",
		"ada",
		"coder",
		"writer",
		"researcher",
		"a",
		"b",
		"c",
		"d",
		"e",
		"f",
		"g",
		"h",
		"i",
		"j",
		"k",
		"l",
		"m",
	]) {
		const index = avatarIndex(slug);
		assert.ok(Number.isInteger(index) && index >= 0 && index < 8, `${slug} → ${index}`);
		used.add(index);
	}
	assert.ok(used.size >= 5, "the hash spreads over the palette");
	assert.equal(avatarInitial("scout", "x"), "S");
	assert.equal(avatarInitial("  émile", "x"), "É");
	assert.equal(avatarInitial("", "rex"), "R");
	assert.equal(avatarInitial("", ""), "?");
	assert.equal(avatarInitial("😀 fun", "x"), "😀");
	assert.equal(displayName({ name: "Rex", slug: "rex" }), "Rex");
	assert.equal(displayName({ name: "  ", slug: "rex" }), "Rex");
});

test("new bot form: the address is derived from the name (a valid slug, the same function the server runs), sites are split and deduped, '*' reads 'Any website'", () => {
	for (const name of [
		"Scout",
		"Research Scout!",
		"  Ünï Cödé  ",
		"3D printer",
		"!!!",
		"",
		"x ".repeat(30),
	]) {
		assert.equal(
			slugFromName(name),
			serverSlugFromName(name),
			`${JSON.stringify(name)} derives the same on both sides`,
		);
	}
	assert.equal(slugFromName("Scout"), "scout");
	assert.equal(slugFromName("Research Scout!"), "research-scout");
	assert.equal(slugFromName("  Ünï Cödé  "), "uni-code");
	assert.equal(slugFromName("3D printer"), "bot-3d-printer");
	assert.equal(slugFromName("!!!"), "");
	assert.equal(slugFromName(""), "");
	const long = slugFromName("a".repeat(50));
	assert.equal(long.length, 32);
	assert.match(slugFromName("x ".repeat(30)), /^[a-z][a-z0-9-]{0,31}$/);
	assert.doesNotMatch(slugFromName("abc ".repeat(9)), /-$/, "no trailing dash after the cut");
	assert.deepEqual(parseSites(" Example.com, *.GitHub.com\nexample.com  x.test "), [
		"example.com",
		"*.github.com",
		"x.test",
	]);
	assert.deepEqual(parseSites(" , "), []);
	assert.equal(siteLabel("*"), "Any website");
	assert.equal(siteLabel("a.test"), "a.test");
});

test("new bot form: the web copy of the reserved addresses equals the server's", () => {
	assert.deepEqual([...RESERVED_ADDRESSES].sort(), [PRIMARY_SLUG, ...RESERVED_SLUGS].sort());
	assert.ok(RESERVED_ADDRESSES.includes("pi"));
});

test("new bot form: the name cap is 120 and equals the server's; a name that another bot already uses (any case, trimmed) is refused", () => {
	assert.equal(NAME_MAX, 120);
	assert.equal(MAX_NAME_CHARS, NAME_MAX, "the form never accepts what the server refuses");
	assert.equal(nameTaken("scout", ["Pi", "Scout"]), true);
	assert.equal(nameTaken("  SCOUT  ", ["Pi", "Scout"]), true);
	assert.equal(nameTaken("Scouts", ["Pi", "Scout"]), false);
	assert.equal(nameTaken("", ["", "Pi"]), false, "an empty name has its own error");
	assert.equal(nameTaken("   ", ["Pi"]), false);
	const known = [
		{ slug: "pi", name: "Pi" },
		{ slug: "ada", name: "Ada" },
		{ slug: "newbie", name: "" },
	].map(displayName);
	assert.equal(nameTaken("ada", known), true);
	assert.equal(
		nameTaken("Newbie", known),
		true,
		"a bot without a name is known by its capitalised address",
	);
});

test("firstSentence: the role's first sentence for the empty chat, cut when very long", () => {
	assert.equal(firstSentence("You are Pi. It helps."), "You are Pi.");
	assert.equal(firstSentence("No full stop here"), "No full stop here");
	assert.equal(firstSentence("Line one\nstill one. Two."), "Line one still one.");
	assert.equal(firstSentence("v1.5 is fine. Next."), "v1.5 is fine.");
	assert.equal(firstSentence("x".repeat(300), 20), `${"x".repeat(20)}…`);
	assert.equal(firstSentence("   "), "");
});

test("unread: a bot named like an Object.prototype member is tracked like any other", () => {
	const ctor = botOf({ slug: "constructor", lastActivityAt: 500 });
	const seen = markSeen(parseSeen(null), [ctor], undefined);
	assert.equal(seen.constructor, 500, "recorded on first sight");
	assert.equal(
		isUnread(botOf({ slug: "constructor", lastActivityAt: 900 }), seen, undefined, false),
		true,
	);
});

// ───────────────────────────── chat polish: tint, typing, shimmer, role ─────────────────────────────

/** `colour` × share over `base`, like CSS color-mix(in srgb, colour share, base); 6-digit hex in and out. */
function mixOver(colour: string, base: string, share: number): string {
	const channel = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
	return `#${[1, 3, 5]
		.map((at) =>
			Math.round(channel(colour, at) * share + channel(base, at) * (1 - share))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
}

test("roleTitle: a role written as a title gives its first clause; a starter or any 'You are …' prompt gives none; long clauses are cut", () => {
	// A real role, written in About: the first clause, cut at . , ; or an em dash.
	assert.equal(roleTitle("Thư ký cá nhân cho Buu. Giúp lịch và email."), "Thư ký cá nhân cho Buu");
	assert.equal(roleTitle("Personal secretary, keeps the calendar"), "Personal secretary");
	assert.equal(roleTitle("Researcher; reads the web"), "Researcher");
	assert.equal(roleTitle("Code reviewer — strict but kind"), "Code reviewer");
	assert.equal(roleTitle("  Editor  \nSecond line of the brief"), "Editor", "only the first line");
	assert.equal(roleTitle("Trợ lý nghiên cứu"), "Trợ lý nghiên cứu", "no separator: the whole role");
	// The starter role and every prompt-style role: no title (Grok's fresh bot shows only its name).
	assert.equal(
		roleTitle("You are Jarvis, a new teammate. You help with anything until told otherwise."),
		undefined,
	);
	assert.equal(roleTitle("You are Pi, the primary teammate. It helps with anything."), undefined);
	assert.equal(roleTitle("you are a poet"), undefined, "any case");
	assert.equal(roleTitle("You're the night watch"), undefined);
	assert.equal(
		roleTitle("Your friend at the desk, always"),
		"Your friend at the desk",
		"'Your' is not 'You are'",
	);
	assert.equal(roleTitle("Youth coach"), "Youth coach");
	// Nothing to show.
	assert.equal(roleTitle(""), undefined);
	assert.equal(roleTitle("   "), undefined);
	assert.equal(roleTitle(". starts with a separator"), undefined);
	assert.equal(roleTitle(undefined as unknown as string), undefined);
	// The cap: 28 characters, then "…"; trailing space and punctuation trimmed before it.
	const long = roleTitle("Chuyên viên phân tích dữ liệu bán hàng theo tuần");
	assert.equal(long, "Chuyên viên phân tích dữ liệ…");
	assert.equal(Array.from(long ?? "").length, ROLE_TITLE_MAX + 1);
	assert.equal(roleTitle("A".repeat(28)), "A".repeat(28), "exactly 28 is not cut");
	assert.equal(
		roleTitle(`${"a".repeat(27)} b c`),
		`${"a".repeat(27)}…`,
		"the cut space is trimmed",
	);
});

test("composer placeholder: 'Message <name>', with ' · <role title>' when the bot has one; busy wins", () => {
	assert.equal(messagePlaceholder("Jarvis", false), "Message Jarvis");
	assert.equal(
		messagePlaceholder("Jarvis", false, "Thư ký cá nhân"),
		"Message Jarvis · Thư ký cá nhân",
	);
	assert.equal(messagePlaceholder("Jarvis", true, "Thư ký cá nhân"), "Add to what Jarvis is doing");
});

test("bubble tint (tokens + contrast): the 12 --pal-N tokens are the palette's hexes; ink stays ≥ 4.5:1 on the tint of every palette and disc colour, both themes", () => {
	const { light, dark } = themes();
	AVATAR_PALETTE.forEach((colour, index) => {
		assert.equal(light[`--pal-${index}`]?.toLowerCase(), colour.hex, `--pal-${index}`);
		assert.match(
			css,
			new RegExp(`\\.accent-p${index}\\s*\\{\\s*--accent: var\\(--pal-${index}\\);`),
		);
	});
	assert.equal(light["--pal-12"], undefined, "no thirteenth palette colour");
	for (let index = 0; index < AVATAR_COLOURS; index++) {
		assert.match(
			css,
			new RegExp(`\\.accent-d${index}\\s*\\{\\s*--accent: var\\(--av-${index}\\);`),
		);
	}
	assert.equal(light["--tint-amount"], "22%");
	assert.equal(dark["--tint-amount"], "24%");
	let pairs = 0;
	for (const tokens of [light, dark]) {
		const share = Number.parseInt(tokens["--tint-amount"] ?? "0", 10) / 100;
		const colours = [
			...AVATAR_PALETTE.map((_colour, index) => tokens[`--pal-${index}`] as string),
			...Array.from({ length: AVATAR_COLOURS }, (_n, index) => tokens[`--av-${index}`] as string),
		];
		for (const colour of colours) {
			const bubble = mixOver(colour, tokens["--sheet"] as string, share);
			const ratio = contrast(tokens["--ink"] as string, bubble);
			assert.ok(ratio >= 4.5, `ink on ${colour} tint ${bubble} is ${ratio.toFixed(2)}:1`);
			pairs++;
		}
	}
	assert.equal(pairs, 40);
	// The rule: a wash of the accent over the sheet, only inside a 1:1 chat (`.chat.accent`), so rooms keep their bubble.
	assert.match(
		css,
		/\.chat\.accent \.bubble\.user \{\s*background: color-mix\(in srgb, var\(--accent\) var\(--tint-amount\), var\(--sheet\)\);\s*\}/,
	);
	assert.match(
		css,
		/\.bubble\.user \{\s*background: var\(--user-bubble\);/,
		"the plain bubble is still there",
	);
	assert.doesNotMatch(read("RoomChat.tsx"), /accent/, "a group chat does not take a bot's tint");
	assert.match(
		css,
		/:root\[data-accent\]:not\(\[data-accent="bot"\]\) \.chat \.bubble\.user \{\s*background: color-mix\(in srgb, var\(--fixed-accent\)/,
	);
});

function read(name: string): string {
	return readFileSync(path.join(root, "web", "src", name), "utf8");
}

test("chat (SSR): the root carries the accent of the open bot — a stored colour wins, else the disc's index", async () => {
	await withSsr((ssr) => {
		// Derived: the same index as the avatar disc.
		const derived = ssr.renderChatWith({ extra: { slug: "scout", name: "Scout" } });
		const index = avatarIndex("scout");
		assert.match(derived, new RegExp(`^<div class="chat accent accent-d${index}">`));
		assert.match(
			derived,
			new RegExp(`class="avatar s32 av-${index}"`),
			"the same colour as the pill's disc",
		);
		// Stored on the bot record (BotInfo.avatar): its palette colour.
		const stored = ssr.renderChatWith({
			extra: { slug: "scout", name: "Scout", avatar: { shape: "heart", color: 8 } },
		});
		assert.match(stored, /^<div class="chat accent accent-p8">/);
		// Stored in the context, as App provides it: what the pill's avatar draws, so the bubble follows it.
		const context = ssr.renderChatWith({
			extra: { slug: "scout", name: "Scout" },
			avatars: { scout: { shape: "gear", color: 3 } },
		});
		assert.match(context, /^<div class="chat accent accent-p3">/);
		// A broken stored avatar is ignored (storedAvatar), the derived colour is used.
		const broken = ssr.renderChatWith({
			extra: { slug: "scout", name: "Scout", avatar: { shape: "nope", color: 99 } },
		});
		assert.match(broken, new RegExp(`^<div class="chat accent accent-d${index}">`));
		assert.equal(accentClass("scout"), `accent-d${index}`);
		assert.equal(accentClass("scout", { shape: "egg", color: 11 }), "accent-p11");
	});
});

test("header pill + composer (SSR): 2-line pill with role title on Line 2 when present, Line 1 only for the starter role", async () => {
	await withSsr((ssr) => {
		const titled = ssr
			.renderChatWith({
				extra: {
					slug: "jarvis",
					name: "Jarvis",
					role: "Thư ký cá nhân cho Buu. Giúp lịch và email.",
				},
			})
			.replaceAll("<!-- -->", "");
		assert.match(
			titled,
			/<h1 tabindex="-1"><button[^>]*class="bot-pill"[^>]*>.*<span class="pill-text"><span class="pill-line1"><span class="pill-name">Jarvis<\/span><span class="pill-dot idle" aria-hidden="true"><\/span><span class="pill-state">idle<\/span><\/span><span class="pill-sub role-title">Thư ký cá nhân cho Buu<\/span><\/span>/,
		);
		assert.match(readable(titled), /Jarvis\s*idle\s*Thư ký cá nhân cho Buu/);
		assert.match(titled, /placeholder="Message Jarvis · Thư ký cá nhân cho Buu"/);
		assert.match(titled, /aria-label="Message to Jarvis"/, "the field's name stays the bot's name");
		// Busy: the placeholder is about the work, the pill keeps the role on Line 2 and shows working state on Line 1.
		const busy = ssr
			.renderChatWith({
				extra: { slug: "jarvis", name: "Jarvis", role: "Thư ký cá nhân" },
				live: { busy: true, tools: [] },
			})
			.replaceAll("<!-- -->", "");
		assert.match(busy, /placeholder="Add to what Jarvis is doing"/);
		assert.match(busy, /<span class="pill-state">working<\/span>/);
		assert.match(busy, /<span class="pill-sub role-title">Thư ký cá nhân<\/span>/);
		// The starter role (and any "You are …"): Line 1 only, the placeholder as before.
		const starter = ssr
			.renderChatWith({
				extra: {
					slug: "jarvis",
					name: "Jarvis",
					role: "You are Jarvis, a new teammate. You help with anything until told otherwise.",
				},
			})
			.replaceAll("<!-- -->", "");
		assert.match(starter, /<span class="pill-name">Jarvis<\/span>/);
		assert.doesNotMatch(starter, /role-title|pill-sub| · /);
		assert.match(starter, /placeholder="Message Jarvis"/);
	});
});

test("working line (SSR): the open turn carries the one working line with 24px live avatar, header yields while open, no composer hint; streamed text is plain prose", async () => {
	await withSsr((ssr) => {
		const idle = ssr
			.renderChatWith({ live: { busy: false, tools: [] } })
			.replaceAll("<!-- -->", "");
		assert.doesNotMatch(idle, /status-row|Thinking…/);
		// Busy, nothing streamed yet: the transcript's status row carries the live avatar and phrase; the header yields.
		const thinking = ssr
			.renderChatWith({ extra: { slug: "scout", name: "Scout" }, live: { busy: true, tools: [] } })
			.replaceAll("<!-- -->", "");
		assert.match(
			thinking,
			/<div class="status-row"><span class="avatar s24 av-\d+" data-state="thinking"[^>]*>.*<span class="live-status-label shimmer">Thinking…<\/span>/,
		);
		assert.match(
			thinking,
			/<div class="status-words" role="status"><\/div>/,
			"the header stays quiet",
		);
		assert.doesNotMatch(
			thinking,
			/typing-row|helper-pill|busy-hint|your message will be added|Making progress|Still on it|Taking a bit/,
			"one stable line; no rotating phrases, no typing row, no helper pill, no 1:1 composer hint",
		);
		assert.match(
			thinking,
			/class="avatar s(?:32|40) [^"]+" data-state="idle"/,
			"the header pill avatar stays idle while StatusRow acts the turn out",
		);
		// Work under way: the running step names the line and the avatar switches to tool (with stored blob too).
		const working = ssr
			.renderChatWith({
				avatars: { pi: { shape: "circle", color: 0 } },
				live: {
					busy: true,
					tools: [
						{ callId: "c1", name: "bash", status: "running", args: '{"command":"cat notes.txt"}' },
					],
				},
			})
			.replaceAll("<!-- -->", "");
		assert.match(
			working,
			/<div class="status-row"><span class="avatar s24 blob-avatar" data-shape="pi-walker" data-primary="true" data-state="tool"[^>]*>.*<span class="live-status-label shimmer">(?!Thinking…)[^<]+<\/span>/,
			"the running step replaces 'Thinking…' and sets tool pose",
		);
		// Streaming: the status line says Writing… with streaming pose; answer text is plain prose.
		const streaming = ssr
			.renderChatWith({
				avatars: { pi: { shape: "circle", color: 0 } },
				live: { busy: true, partial: "Here is the start", tools: [] },
			})
			.replaceAll("<!-- -->", "");
		assert.match(
			streaming,
			/<div class="status-row"><span class="avatar s24 blob-avatar" data-shape="pi-walker" data-primary="true" data-state="streaming"[^>]*>.*<span class="live-status-label shimmer">Writing…<\/span>/,
		);
		assert.match(
			streaming,
			/<div class="answer partial"><div class="md"><p>Here is the start<\/p>/,
		);
		assert.doesNotMatch(streaming, /answer partial text-shimmer/);
	});
});

test("live status (SSR): all active phases render on the 24px StatusRow avatar (no Pause button, no 1:1 busy hint)", async () => {
	await withSsr((ssr) => {
		const live = { busy: true, tools: [] };
		const user = { kind: "user", id: 1, text: "Hello", at: 1000 } as const;
		const approval = {
			kind: "approval" as const,
			id: 2,
			at: 2000,
			approval: {
				id: "a1",
				bot: "pi",
				conversation: 1,
				origin: "chat" as const,
				kind: "egress" as const,
				method: "POST",
				host: "example.com",
				pathPreview: "/",
				status: "pending" as const,
				decidedBy: "",
				decidedAt: null,
				createdAt: 1,
				expiresAt: null,
			},
		};
		const phases: [string, string, Parameters<Ssr["renderChatWith"]>[0]][] = [
			["thinking", "Thinking…", { live }],
			[
				"tool",
				"Reading a file…",
				{
					live: {
						...live,
						tools: [{ callId: "r", name: "read", status: "running", args: "{}" }],
					},
				},
			],
			["streaming", "Writing…", { live: { ...live, partial: "Here is the start" } }],
			["approval", "Waiting for your approval…", { live, entries: [user, approval] }],
			[
				"retrying",
				"Having trouble — trying again…",
				{ live: { ...live, retry: { at: 1, error: "retry" } }, entries: [user, approval] },
			],
		];
		for (const [phase, phrase, options] of phases) {
			const page = ssr
				.renderChatWith({
					extra: { name: "Pi Bot" },
					avatars: { pi: { shape: "circle", color: 0 } },
					...options,
				})
				.replaceAll("<!-- -->", "");
			assert.match(
				page,
				new RegExp(
					`<div class="status-row"><span class="avatar s24 blob-avatar" data-shape="pi-walker" data-primary="true" data-state="${phase}"[^>]*>.*<span class="live-status-label shimmer">${phrase}<\\/span>`,
				),
			);
			assert.match(page, /placeholder="Add to what Pi Bot is doing"/);
			assert.doesNotMatch(
				page,
				/text-shimmer|busy-hint|your message will be added|live-status-pause/,
			);
			const statusRow = /<div class="status-row">[\s\S]*?<\/div>/.exec(page)?.[0] ?? "";
			assert.doesNotMatch(
				statusRow,
				/main-badge|Main bot/,
				"24px StatusRow avatar omits main-badge and Main bot label",
			);
		}
		const done = ssr.renderChat("answered").replaceAll("<!-- -->", "");
		assert.doesNotMatch(done, /text-shimmer|busy-hint|status-row|class="answer partial/);
		const idle = ssr.renderChatWith({}).replaceAll("<!-- -->", "");
		assert.doesNotMatch(idle, /text-shimmer|busy-hint|status-row/);
	});
});

test("live status (css): light-only ink-3 outline keeps the 24px blob crisp; unified data-state poses + data-motion=reduced", () => {
	const lightStroke =
		/\.status-row \.blob-body \{\s*stroke: var\(--ink-3\);\s*stroke-width: 1\.8;\s*stroke-linejoin: round;/;
	assert.match(css, new RegExp(`:root\\[data-theme="light"\\] ${lightStroke.source}`));
	assert.match(
		css,
		new RegExp(
			`@media \\(prefers-color-scheme: light\\) \\{\\s*:root:not\\(\\[data-theme\\]\\) ${lightStroke.source}`,
		),
	);
	for (const shape of ["pi-walker", "cloud", "egg", "heart"]) {
		assert.match(css, new RegExp(`\\.blob-avatar\\[data-shape="${shape}"\\]`));
	}
	for (const state of [
		"idle",
		"thinking",
		"tool",
		"streaming",
		"retrying",
		"done",
		"approval",
		"error",
	]) {
		assert.match(css, new RegExp(`\\.blob-avatar\\[data-state="${state}"\\]`));
	}
	assert.match(
		css,
		/:root\[data-motion="reduced"\] \*,\s*:root\[data-motion="reduced"\] \*::before/,
	);
	assert.match(css, /:root\[data-motion="reduced"\] \.shimmer/);
});

test("shimmer + typing (css): one 1.6s sweep of a narrow bright band (ink over ink-3) across the letters, plain ink-2 text when reduced motion stops it; no room or blob rule animates", () => {
	const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
	assert.match(
		bare,
		/@keyframes text-shimmer \{\s*from \{\s*background-position: 100% 0;\s*\}\s*to \{\s*background-position: 0% 0;/,
	);
	const rule = /\n\.text-shimmer \{([^}]*)\}/.exec(bare)?.[1] ?? "";
	assert.match(
		rule,
		/background: linear-gradient\(\s*90deg,\s*var\(--ink-3\) 0%,\s*var\(--ink-3\) 40%,\s*var\(--ink\) 50%,\s*var\(--ink-3\) 60%,\s*var\(--ink-3\) 100%\s*\);/,
	);
	assert.match(rule, /background-size: 250% 100%;/);
	assert.match(rule, /background-clip: text;/);
	assert.match(rule, /color: transparent;/);
	assert.match(rule, /animation: text-shimmer 1.6s linear infinite;/);
	// It comes after .busy-hint (equal weight, the later rule wins the colour).
	assert.ok(bare.indexOf("\n.text-shimmer {") > bare.indexOf("\n.busy-hint {"));
	// Reduced motion: the global switch stops it; the gradient is NOT replaced by nothing (static, still readable: both stops are --ink-2/--ink tokens
	// that pass on the sheet and canvas in both themes, checked above).
	const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(reduced, /\*,\s*\*::before,\s*\*::after \{[^}]*animation: none !important;/);
	assert.match(
		reduced,
		/\.text-shimmer \{[^}]*color: var\(--ink-2\);[^}]*background: none;/,
		"static, readable ink-2",
	);
	// Every rule that names an animation: the shimmer is only the text-shimmer class; rooms and the user bubble hold none.
	const animated = [...bare.matchAll(/(?:^|\n)([^\n{}@][^{}]*)\{([^}]*)\}/g)]
		.filter((match) => /animation:/.test(match[2] ?? ""))
		.map((match) => [
			(match[1] as string).trim(),
			(match[2] as string).match(/animation:\s*([\w-]+)/)?.[1],
		]);
	for (const [selector, name] of animated) {
		if (name === "text-shimmer") assert.match(String(selector), /^\.text-shimmer$/);
		assert.doesNotMatch(
			String(selector),
			/room|\.bubble|typing|\.accent/,
			`${selector} must not animate`,
		);
	}
	assert.ok(animated.some(([, name]) => name === "text-shimmer"));
});

// ───────────────────────────── choice cards (docs/cards-design.md) ─────────────────────────────

const askEntries = (card: unknown, extra: unknown[] = []): unknown[] => [
	{ id: 1, kind: "user", text: "Hi", at: 1000 },
	{ id: 2, kind: "assistant", text: "Nice to meet you.", card, toolCalls: [], at: 2000 },
	...extra,
];
const SINGLE = { question: "Which colour?", options: ["Red", "Green", "Blue"], multi: false };
const MULTI = {
	question: "Which jobs could I take?",
	options: ["Personal assistant", "Research and reports", "Something else"],
	multi: true,
};
const CARD_BANNED = /\b(cards?|multi|slug|role|roles|instructions?|prompt)\b/i;

/** The option buttons of a rendered card, in order: text, letter and state. */
function optionRows(
	html: string,
): { letter: string; text: string; on: boolean; disabled: boolean }[] {
	return [
		...html.matchAll(/<button type="button" class="choice( on)?"([^>]*)>(.*?)<\/button>/g),
	].map((match) => ({
		on: match[1] !== undefined,
		disabled: /\sdisabled=""/.test(match[2] ?? ""),
		letter: /choice-letter"[^>]*>(?:<span[^>]*>)?([^<]*)/.exec(match[3] ?? "")?.[1] ?? "",
		text: /choice-text">([^<]*)/.exec(match[3] ?? "")?.[1] ?? "",
	}));
}

test("cards (SSR): an open single-choice card sits under the answer text — the question, lettered options as buttons, a Something else row, no Done", async () => {
	await withSsr(async (ssr) => {
		const html = await ssr.renderCardChat({ list: askEntries(SINGLE) });
		const text = readable(html);
		assert.match(text, /Nice to meet you\./);
		assert.match(text, /Which colour\?/);
		assert.ok(
			html.indexOf("Nice to meet you.") < html.indexOf("Which colour?"),
			"text first, card under it",
		);
		assert.deepEqual(
			optionRows(html).map((row) => [row.letter, row.text, row.on, row.disabled]),
			[
				["A", "Red", false, false],
				["B", "Green", false, false],
				["C", "Blue", false, false],
				["D", "Something else", false, false],
			],
		);
		assert.doesNotMatch(html, /choices-done/, "one pick sends at once: no Done");
		assert.doesNotMatch(text, CARD_BANNED);
		assert.doesNotMatch(readable(html), BANNED);
		assert.doesNotMatch(html.replaceAll(` style="--blob-dot:${BLOB_EYES}"`, ""), /\sstyle="/);
	});
});

test("cards (SSR): a multi card has the bot's own Something else (no second one) and a Done pill, disabled until something is picked", async () => {
	await withSsr(async (ssr) => {
		const html = await ssr.renderCardChat({ list: askEntries(MULTI) });
		assert.deepEqual(
			optionRows(html).map((row) => row.text),
			["Personal assistant", "Research and reports", "Something else"],
		);
		assert.ok(optionRows(html).every((row) => !row.on && !row.disabled));
		const done = /<button type="button" class="primary choices-done"([^>]*)>Done<\/button>/.exec(
			html,
		);
		assert.ok(done, "a Done button");
		assert.match(done[1] ?? "", /disabled=""/);
		assert.match(html, /aria-pressed="false"/, "options toggle");
		assert.doesNotMatch(readable(html), CARD_BANNED);
	});
});

test("cards (SSR): an answered card is frozen — every option disabled, the chosen ones marked, no Done, no extra row; typed words choose nothing", async () => {
	await withSsr(async (ssr) => {
		const single = await ssr.renderCardChat({
			list: askEntries(SINGLE, [{ id: 3, kind: "user", text: "Green", answers: 2, at: 3000 }]),
		});
		assert.deepEqual(
			optionRows(single).map((row) => [row.text, row.on, row.disabled]),
			[
				["Red", false, true],
				["Green", true, true],
				["Blue", false, true],
			],
		);
		assert.match(single, /class="choice on"[^>]*aria-pressed="true"/);
		assert.doesNotMatch(single, /choices-done/);
		assert.match(single, /class="choices answered"/);

		const multi = await ssr.renderCardChat({
			list: askEntries(MULTI, [
				{
					id: 3,
					kind: "user",
					text: "Personal assistant, Research and reports",
					answers: 2,
					at: 3000,
				},
			]),
		});
		assert.deepEqual(
			optionRows(multi).map((row) => row.on),
			[true, true, false],
		);
		assert.doesNotMatch(multi, /choices-done/);

		const typed = await ssr.renderCardChat({
			list: askEntries(MULTI, [
				{ id: 3, kind: "user", text: "Something completely different", answers: 2 },
			]),
		});
		assert.ok(
			optionRows(typed).every((row) => !row.on && row.disabled),
			"own words: frozen, nothing marked",
		);

		// A later message that does not name the card leaves it open.
		const plain = await ssr.renderCardChat({
			list: askEntries(SINGLE, [{ id: 3, kind: "user", text: "Green", at: 3000 }]),
		});
		assert.ok(optionRows(plain).every((row) => !row.disabled));
	});
});

const OLD_ROLE = "You are Pi, the primary teammate. It helps with anything.";
const NEW_ROLE = "Thư ký cá nhân của Buu.\nĐọc và tóm tắt email.";

test("cards (SSR): a proposed new role shows what it does now and what it would do, with Apply and Discard; applied once the bot's own text is the proposal", async () => {
	await withSsr(async (ssr) => {
		const list = askEntries({ applyRole: NEW_ROLE });
		const open = await ssr.renderCardChat({ list, role: OLD_ROLE });
		const text = readable(open);
		assert.match(text, /Change what it does\?/);
		assert.match(text, /What it does now .*You are Pi, the primary teammate\./);
		assert.match(text, /What it would do Thư ký cá nhân của Buu\./);
		assert.match(open, /<button type="button" class="ghost small">Discard<\/button>/);
		assert.match(open, /<button type="button" class="primary choices-done">Apply<\/button>/);
		assert.doesNotMatch(text, CARD_BANNED);
		assert.doesNotMatch(text, BANNED);

		const applied = await ssr.renderCardChat({ list, role: NEW_ROLE });
		assert.match(readable(applied), /Done — this is what it does now/);
		assert.doesNotMatch(applied, />Apply</);
		assert.doesNotMatch(applied, />Discard</);
		assert.doesNotMatch(applied, /What it would do/);
		assert.match(applied, /class="choices proposal applied"/);
		// The pill and the composer carry the new title once the bot has the text (slice 1's role title).
		assert.match(applied, /role-title/);
	});
});

test("cards (SSR): through Chat, an applied role card after a reload shows what the server kept as the old role; before Apply the old side is the current role", async () => {
	await withSsr(async (ssr) => {
		const EDITED = "Edited by hand in About.";
		const list = askEntries({ applyRole: NEW_ROLE });
		// A fresh mount of an applied card: the bot's role is already the card's text (reload), the server kept OLD for entry 2.
		const reloaded = readable(
			await ssr.renderCardChat({ list, role: NEW_ROLE, roleBefore: { "2": OLD_ROLE } }),
		);
		assert.match(reloaded, /What it did before .*You are Pi, the primary teammate\./);
		assert.match(reloaded, /What it does Thư ký cá nhân của Buu\./);
		// OLD → EDITED → NEW: the card shows the role actually replaced at apply (EDITED), never the older one.
		const replaced = readable(
			await ssr.renderCardChat({ list, role: NEW_ROLE, roleBefore: { "2": EDITED } }),
		);
		assert.match(replaced, /What it did before Edited by hand in About\./);
		assert.doesNotMatch(replaced, /You are Pi, the primary teammate\./);
		// Nothing kept (a card applied before this was stored): no invented "before".
		assert.doesNotMatch(
			readable(await ssr.renderCardChat({ list, role: NEW_ROLE })),
			/What it did before/,
		);
	});
});

test("cards (SSR): only the newest proposal can be applied; an older one is shown without buttons", async () => {
	await withSsr(async (ssr) => {
		const list = [
			{ id: 1, kind: "user", text: "Hi", at: 1 },
			{
				id: 2,
				kind: "assistant",
				text: "First idea.",
				card: { applyRole: "Old idea." },
				toolCalls: [],
				at: 2,
			},
			{ id: 3, kind: "user", text: "Make it shorter", at: 3 },
			{
				id: 4,
				kind: "assistant",
				text: "Second idea.",
				card: { applyRole: "Newer idea." },
				toolCalls: [],
				at: 4,
			},
		];
		const html = await ssr.renderCardChat({ list, role: OLD_ROLE });
		assert.equal([...html.matchAll(/>Apply</g)].length, 1, "one Apply, on the newest");
		assert.ok(html.indexOf(">Apply<") > html.indexOf("Newer idea."));
		assert.equal(
			[...html.matchAll(/What it would do/g)].length,
			2,
			"both proposals are still readable",
		);
	});
});

test("cards (SSR): an answer that is only a card still shows (no empty text), and a plain answer has none", async () => {
	await withSsr(async (ssr) => {
		const only = await ssr.renderCardChat({
			list: [{ id: 1, kind: "assistant", text: "", card: SINGLE, toolCalls: [], at: 2000 }],
		});
		assert.equal(optionRows(only).length, 4);
		assert.doesNotMatch(only, /class="answer"/);
		const plain = await ssr.renderCardChat({
			list: [{ id: 1, kind: "assistant", text: "Just text.", toolCalls: [], at: 2000 }],
		});
		assert.doesNotMatch(plain, /class="choices/);
	});
});

test("cards (css and source): raised sub-card, lettered rows, Done pill on the right; styles only from tokens; the pick is an ordinary message that names the card; Apply is the same PATCH as About", () => {
	assert.match(css, /\.choices \{[^}]*background: var\(--raised\)/);
	assert.match(css, /\.choices-foot \{[^}]*justify-content: flex-end/);
	assert.match(css, /button\.choices-done \{[^}]*border-radius: 999px/);
	const chat = readFileSync(path.join(root, "web", "src", "Chat.tsx"), "utf8");
	assert.match(chat, /api\.send\(slug, text, newRequestId\(\), "messages", cardId\)/);
	assert.match(chat, /api\.patchBot\([\s\S]*?\{ role \}[\s\S]*?roleCard: cardId/);
	const view = readFileSync(path.join(root, "web", "src", "CardView.tsx"), "utf8");
	assert.doesNotMatch(
		view,
		/api\.|fetch\(/,
		"the card itself never talks to the server: the chat does",
	);
	for (const word of ["Something else", "Done", "Apply", "Discard"])
		assert.ok(view.includes(word), word);
});

test("reduced motion: a thinking avatar still shows its three dots, static", () => {
	const reduce =
		css.match(
			/@media \(prefers-reduced-motion: reduce\) \{\n\t\.blob-avatar\[data-state="thinking"\][\s\S]*?\n\}/,
		)?.[0] ?? "";
	assert.match(
		reduce,
		/\.blob-avatar\[data-state="thinking"\] \.blob-eye \{[^}]*cx: 24px;[^}]*cy: calc\(var\(--dot-y, 24\) \* 1px\);[^}]*r: 2\.8px;/,
	);
	assert.match(
		reduce,
		/\.blob-eye \+ \.blob-eye \{\s*cx: 30px;/,
		"the second dot sits further along the row",
	);
	assert.match(
		reduce,
		/\.blob-avatar\[data-state="thinking"\]::after \{[^}]*content: "";[^}]*background: var\(--blob-dot\);/,
	);
	assert.doesNotMatch(reduce, /animation/);
	assert.match(
		css,
		/:root\[data-motion="reduced"\] \.avatar\.blob-avatar\[data-state="thinking"\] \.blob-eye/,
	);
	assert.match(
		css,
		/:root\[data-motion="reduced"\] \.avatar\.blob-avatar\[data-state="thinking"\]::after/,
	);
});

test("reduced motion (step rows): OS prefers-reduced-motion and Settings > General > Reduce Animations share the same static running-step fallbacks", () => {
	const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const osBlock =
		/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(bare)?.[1] ?? "";
	for (const [label, source, prefix] of [
		["OS prefers-reduced-motion", osBlock, ""],
		["app Reduce Animations", bare, ':root\\[data-motion="reduced"\\] '],
	] as const) {
		const secondaryRule = new RegExp(
			`${prefix}\\.step\\.running:not\\(\\[data-primary="true"\\]\\) \\.step-title \\{([^}]*)\\}`,
		).exec(source)?.[1];
		assert.ok(secondaryRule, `${label} overrides secondary running step title`);
		assert.match(
			secondaryRule,
			/color:\s*var\(--ink-2\);/,
			`${label} restores --ink-2 title color`,
		);
		assert.match(secondaryRule, /background:\s*none;/, `${label} clears the title gradient`);

		const primaryRule = new RegExp(
			`${prefix}\\.step\\.running\\[data-primary="true"\\] \\.step-ico::before \\{([^}]*)\\}`,
		).exec(source)?.[1];
		assert.ok(primaryRule, `${label} overrides primary running step ring`);
		assert.match(
			primaryRule,
			/border-color:\s*var\(--ink-2\);/,
			`${label} sets static --ink-2 ring`,
		);
		assert.match(
			primaryRule,
			/border-style:\s*dashed;/,
			`${label} replaces solid orbit arc with dashed ring`,
		);
	}
});

test("desk (css + source): tokens only, no divider borders, visible focus ring, reduced-motion fade guard, no inline style", () => {
	assert.match(
		css,
		/\.desk-section \{[^}]*padding: var\(--space-xs\) var\(--space-sm\) var\(--space-md\);/,
	);
	assert.match(css, /\.desk-row \{[^}]*border: 0;[^}]*border-radius: var\(--radius-field\);/);
	assert.match(css, /\.desk-row:hover \{[^}]*background: var\(--hover\);/);
	assert.match(css, /\.desk-row:focus-visible \{[^}]*outline-offset: var\(--focus-inset\);/);
	assert.match(css, /\.desk-row\.failed \.desk-summary \{[^}]*color: var\(--bad\);/);
	const allowed = [
		...css.matchAll(/@media \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}\n/g),
	]
		.map((match) => match[1] ?? "")
		.find((block) => block.includes(".desk-section"));
	assert.match(allowed ?? "", /\.desk-section \{\s*animation: fade-in 150ms var\(--ease\);/);
	for (const name of ["desk.ts", "DeskSection.tsx"]) {
		const source = readFileSync(path.join(root, "web", "src", name), "utf8");
		assert.doesNotMatch(source, /\bstyle=\{|innerHTML|dangerouslySetInnerHTML/, name);
	}
});

test("tool-group drawer css: unified fold trailing chevron, bounded scrollable drawer with fade mask, no turn-foot or step-details", () => {
	assert.match(css, /\.fold-chevron \{/);
	assert.match(
		css,
		/\.turn-work\.scrollable \{[^}]*max-height: 240px;[^}]*overflow-y: auto;[^}]*overscroll-behavior: contain;[^}]*mask-image: linear-gradient\(/,
	);
	assert.doesNotMatch(css, /\.turn-foot\b/);
	assert.doesNotMatch(css, /\.step-details\b/);
	assert.doesNotMatch(css, /\.step-toggle\b/);
});

test("markdown rich formatting css: bounded answer flex item, table card scroll, non-breaking cells, high-contrast callout", () => {
	assert.match(css, /\.answer \{[^}]*max-width: 100%;[^}]*min-width: 0;/);
	assert.match(
		css,
		/\.md \.table-wrap \{[^}]*overflow-x: auto;[^}]*border: 1px solid var\(--line\);[^}]*background: var\(--raised\);/,
	);
	assert.match(css, /\.md td \{[^}]*overflow-wrap: normal;/);
	assert.match(
		css,
		/\.md blockquote \{[^}]*border-left: 3px solid var\(--ink-3\);[^}]*background: var\(--sunken\);/,
	);
	assert.match(css, /\.md strong \{[^}]*color: var\(--ink\);[^}]*font-weight: 600;/);
	assert.match(
		css,
		/:where\(\.turn-commentary\) \.md strong,\s*\.md a strong \{[^}]*color: inherit;/,
	);
	assert.match(
		css,
		/\.md code \{[^}]*background: var\(--code-bg\);[^}]*border: 1px solid var\(--code-border\);/,
	);
	assert.match(css, /:where\(\.turn-commentary\) \.md code,\s*\.md a code \{[^}]*color: inherit;/);
	const codeIdx = css.indexOf(".md code {");
	const codeInheritIdx = css.indexOf(":where(.turn-commentary) .md code");
	assert.ok(
		codeIdx >= 0 && codeInheritIdx > codeIdx,
		"commentary/link code inherits after .md code",
	);
	assert.match(
		css,
		/:where\(\.turn-commentary\) \.md p,\s*\.commentary \.md p \{[^}]*margin: 0\.2em 0;/,
	);
	assert.match(css, /\.md \.code-block code \{[^}]*border: 0;/);
	assert.match(css, /\.md li::marker \{[^}]*color: var\(--ink-3\);/);
	const thIdx = css.indexOf(".md th {");
	const alignRightIdx = css.indexOf(".md th.align-right");
	assert.ok(thIdx >= 0 && alignRightIdx > thIdx, "table align selectors override th default");
});

test("sources strip css: bounded horizontal rail, rounded pills, av tokens, zero raw colors, no underline on hover", () => {
	assert.match(css, /\.md a \{[^}]*text-decoration: none;/);
	assert.match(css, /\.md a:hover \{[^}]*text-decoration: none;/);
	assert.match(css, /\.sources-strip \{[^}]*max-width: 100%;[^}]*min-width: 0;/);
	assert.match(css, /\.sources-list \{[^}]*overflow-x: auto;[^}]*overscroll-behavior-x: contain;/);
	assert.match(
		css,
		/\.source-pill \{[^}]*border: 1px solid var\(--line\);[^}]*background: var\(--raised\);[^}]*color: var\(--ink\);/,
	);
	assert.match(css, /\.source-badge \{[^}]*border-radius: 50%;[^}]*color: var\(--markup-white\);/);
	const stripSource = readFileSync(path.join(root, "web", "src", "SourcesStrip.tsx"), "utf8");
	assert.doesNotMatch(stripSource, /\bstyle=\{|innerHTML|dangerouslySetInnerHTML|<img\b/i);
});
