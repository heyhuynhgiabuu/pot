// The info pane, slice 1 (docs/info-pane-plan.md): its open-state storage and ⌘⇧I rules (pure), its markup (server-rendered
// through esbuild like test/web/design.test.ts), and how it is wired into the shell (source text: no browser here).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotInfo } from "../../web/src/api.ts";
import { UnauthorizedError } from "../../web/src/api.ts";
import {
	AVATAR_COLOURS,
	AVATAR_PALETTE,
	AVATAR_SHAPES,
	avatarIndex,
	DERIVED_HEX,
	derivedAvatar,
} from "../../web/src/avatar.ts";
import {
	COMPUTER_POLL_MS,
	computerLine,
	parseComputer,
	watchComputer,
} from "../../web/src/computer.ts";
import {
	fillDraft,
	INFO_OVERLAY_SELECTOR,
	INFO_PANE_KEY,
	infoPaneEscape,
	infoPaneShortcut,
	infoPaneTakesFocus,
	isMacPlatform,
	loadInfoPane,
	loadSuggestedHidden,
	parseInfoPane,
	parseSuggestedHidden,
	ROUTINE_STARTER,
	SUGGESTED_KEY,
	saveInfoPane,
	saveSuggestedHidden,
} from "../../web/src/info-pane.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");
const css = uiCss();

// ───────────────────────────── open state ─────────────────────────────

/** A Storage stand-in that keeps what is written. */
function memoryStore(initial?: string) {
	const data = new Map<string, string>(initial === undefined ? [] : [[INFO_PANE_KEY, initial]]);
	return {
		data,
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => void data.set(key, value),
	};
}

test("info pane open state: one global boolean in localStorage — only 'open' is open; junk, nothing and a blocked store are closed", () => {
	assert.equal(parseInfoPane("open"), true);
	for (const raw of ["closed", "", "true", "1", "OPEN", null, undefined]) {
		assert.equal(parseInfoPane(raw), false, String(raw));
	}
	const store = memoryStore();
	assert.equal(loadInfoPane(store), false, "closed until opened");
	saveInfoPane(true, store);
	assert.equal(store.data.get(INFO_PANE_KEY), "open");
	assert.equal(loadInfoPane(store), true, "survives a reload (a new read of the same store)");
	saveInfoPane(false, store);
	assert.equal(loadInfoPane(store), false);
	assert.equal(store.data.size, 1, "one key for every bot and group chat, not one per bot");
	const blocked = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
	};
	assert.equal(loadInfoPane(blocked), false);
	assert.doesNotThrow(() => saveInfoPane(true, blocked));
	assert.equal(loadInfoPane(undefined), false, "no storage at all");
});

// ───────────────────────────── the shortcut ─────────────────────────────

const key = (extra: Partial<Parameters<typeof infoPaneShortcut>[0]>) => ({
	key: "I",
	metaKey: true,
	ctrlKey: false,
	altKey: false,
	shiftKey: true,
	defaultPrevented: false,
	target: null,
	...extra,
});
/** Ctrl+Alt+I, the chord off a Mac. */
const ctrlAlt = (extra: Partial<Parameters<typeof infoPaneShortcut>[0]> = {}) =>
	key({ metaKey: false, ctrlKey: true, altKey: true, shiftKey: false, ...extra });
const onMac = { overlayOpen: false, workspace: true, mac: true };
const offMac = { overlayOpen: false, workspace: true, mac: false };

test("platform: a Mac is told by its platform name; anything else (Windows, Linux, nothing) is not", () => {
	for (const name of ["MacIntel", "macOS", "MacARM", "Macintosh"])
		assert.equal(isMacPlatform(name), true, name);
	for (const name of ["Win32", "Windows", "Linux x86_64", "Linux", "iPhone", "", undefined])
		assert.equal(isMacPlatform(name), false, String(name));
});

test("Mac: ⌘⇧I toggles the pane; ⌘I, Ctrl+Shift+I, Ctrl+Alt+I, ⌘⇧⌥I, another key, a handled, composing or repeated event or an open overlay do not", () => {
	assert.equal(infoPaneShortcut(key({}), onMac), true, "⌘⇧I");
	assert.equal(infoPaneShortcut(key({ key: "i" }), onMac), true, "either case");
	for (const [name, event] of [
		["no Shift (⌘I is italic)", key({ shiftKey: false })],
		["Ctrl+Shift+I (DevTools elsewhere)", key({ metaKey: false, ctrlKey: true })],
		["Ctrl+Alt+I (the other platforms' chord)", ctrlAlt()],
		["no ⌘ or Ctrl", key({ metaKey: false })],
		["both ⌘ and Ctrl", key({ ctrlKey: true })],
		["Alt (⌘⌥I is the browser's)", key({ altKey: true })],
		["another key", key({ key: "b" })],
		["already handled", key({ defaultPrevented: true })],
		["composing (an IME)", key({ isComposing: true })],
		["held down (repeat)", key({ repeat: true })],
	] as const) {
		assert.equal(infoPaneShortcut(event, onMac), false, name);
	}
	// Unlike ⌘B it works from the composer: ⌘⇧I is not a character anyone types, and that is where the focus is.
	assert.equal(infoPaneShortcut(key({ target: { tagName: "TEXTAREA" } }), onMac), true);
});

test("Windows and Linux: Ctrl+Alt+I toggles the pane; Ctrl+Shift+I (it opens DevTools) never does, nor does ⌘⇧I, Alt alone, Shift added or a repeat", () => {
	assert.equal(infoPaneShortcut(ctrlAlt(), offMac), true, "Ctrl+Alt+I");
	assert.equal(infoPaneShortcut(ctrlAlt({ key: "i" }), offMac), true, "either case");
	for (const [name, event] of [
		["Ctrl+Shift+I: DevTools", key({ metaKey: false, ctrlKey: true, altKey: false })],
		["⌘⇧I", key({})],
		["Ctrl+I", ctrlAlt({ altKey: false })],
		["Alt+I", ctrlAlt({ ctrlKey: false })],
		["Ctrl+Alt+Shift+I", ctrlAlt({ shiftKey: true })],
		["Ctrl+Alt+⌘+I", ctrlAlt({ metaKey: true })],
		["another key", ctrlAlt({ key: "k" })],
		["already handled", ctrlAlt({ defaultPrevented: true })],
		["composing", ctrlAlt({ isComposing: true })],
		["held down (repeat)", ctrlAlt({ repeat: true })],
	] as const) {
		assert.equal(infoPaneShortcut(event, offMac), false, name);
	}
	assert.equal(infoPaneShortcut(ctrlAlt({ target: { tagName: "TEXTAREA" } }), offMac), true);
});

test("the toggle is off while an overlay is open, and while no chat or group chat is on screen (the empty state, the New group chat form)", () => {
	for (const [state, event] of [
		[{ ...onMac, overlayOpen: true }, key({})],
		[{ ...offMac, overlayOpen: true }, ctrlAlt()],
	] as const)
		assert.equal(
			infoPaneShortcut(event, state),
			false,
			"not while Settings, the palette or a dialog is open",
		);
	for (const [state, event] of [
		[{ ...onMac, workspace: false }, key({})],
		[{ ...offMac, workspace: false }, ctrlAlt()],
	] as const)
		assert.equal(
			infoPaneShortcut(event, state),
			false,
			"no workspace: it would flip a saved choice nobody sees",
		);
});

test("Esc closes the pane, unless something is on top of it (a menu takes Esc first) or the key was already handled", () => {
	const esc = { key: "Escape", defaultPrevented: false };
	assert.equal(infoPaneEscape(esc, { overlayOpen: false }), true);
	assert.equal(infoPaneEscape(esc, { overlayOpen: true }), false);
	assert.equal(infoPaneEscape({ ...esc, defaultPrevented: true }, { overlayOpen: false }), false);
	assert.equal(infoPaneEscape({ ...esc, isComposing: true }, { overlayOpen: false }), false);
	assert.equal(infoPaneEscape({ ...esc, key: "Enter" }, { overlayOpen: false }), false);
});

test("a pane that became modal (restored open on a narrow window, or resized from wide to narrow) takes the focus unless it already has it or something else is on top", () => {
	const narrow = { wide: false, focusInside: false, overlayOpen: false };
	assert.equal(infoPaneTakesFocus(narrow), true, "focus still in the chat or on the page");
	assert.equal(
		infoPaneTakesFocus({ ...narrow, wide: true }),
		false,
		"a column beside the chat is not modal",
	);
	assert.equal(
		infoPaneTakesFocus({ ...narrow, focusInside: true }),
		false,
		"keep the focus where it is in the pane",
	);
	assert.equal(
		infoPaneTakesFocus({ ...narrow, overlayOpen: true }),
		false,
		"Settings or the palette is on top",
	);
});

test("the overlay selector counts menus, other dialogs and alert dialogs, but not the pane itself (a dialog when narrow)", () => {
	assert.match(INFO_OVERLAY_SELECTOR, /\[role="menu"\]/);
	assert.match(INFO_OVERLAY_SELECTOR, /\[role="dialog"\]:not\(#info-pane\)/);
	assert.match(INFO_OVERLAY_SELECTOR, /\[role="alertdialog"\]/);
});

// ───────────────────────────── markup ─────────────────────────────

const entry = `
import { createElement } from "react";
import { renderToString as renderRaw } from "react-dom/server";
import { Avatar, AvatarImagesContext, AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";
// The app provides the primary's slug to every avatar; these renders stand in for it ("pi" holds the role here).
const renderToString = (element) => renderRaw(createElement(PrimaryContext.Provider, { value: "pi" }, element));
import { AvatarEditor } from "./web/src/AvatarEditor.tsx";
import { StackedAvatar } from "./web/src/RoomStack.tsx";
import { BotInfoPane, ComputerCard, RoomInfoPane, SuggestedGroup } from "./web/src/InfoPane.tsx";

const noop = () => {};
const bot = (extra) => ({ slug: "scout", name: "Scout", role: "Watches the news.", busy: false, failed: false, lastActivityAt: 0, preview: "", pinned: false, pinnedAt: null, hidden: false, primary: (extra?.slug ?? "scout") === "pi", ...extra });
export function renderBotPane(extra, avatars, defaultEditing, images) {
	let view = createElement(BotInfoPane, { bot: bot(extra ?? {}), onAvatar: async () => {}, onUpload: async () => {}, onCompose: noop, onUnauthorized: noop, onProblem: noop, onClose: noop, defaultEditing });
	if (images) view = createElement(AvatarImagesContext.Provider, { value: new Map(Object.entries(images)) }, view);
	return renderToString(avatars ? createElement(AvatarsContext.Provider, { value: new Map(Object.entries(avatars)) }, view) : view);
}
/** The editor on its own, in the states the pane cannot be put in by a server render (a picture being saved). */
export function renderEditor(extra) {
	return renderToString(createElement(AvatarEditor, { id: "e", shown: undefined, base: { shape: "circle", color: 3 }, custom: false, onPick: noop, onReset: noop, onUpload: noop, uploading: false, error: undefined, ...extra }));
}
/** Avatars of bots with a picture (scout, and the main bot "pi" with its badge) at every size, with a status dot, next to one with a stored blob only and one with both. */
export function renderPictures() {
	const images = new Map([["scout", "v1 2"], ["pi", "v7"], ["both", "v3"], ["kairos", "v4"]]);
	const stored = new Map([["both", { shape: "heart", color: 7 }], ["pi", { shape: "circle", color: 0 }], ["blobby", { shape: "gear", color: 3 }]]);
	const sizes = [20, 32, 40, 64];
	const view = createElement("div", null,
		...sizes.map((size) => createElement(Avatar, { key: "s" + size, slug: "scout", name: "Scout", size, status: size === 32 ? "working" : undefined })),
		...sizes.map((size) => createElement(Avatar, { key: "p" + size, slug: "pi", name: "Pi Bot", size })),
		createElement(Avatar, { slug: "both", name: "Both", size: 32 }),
		createElement(Avatar, { slug: "blobby", name: "Blobby", size: 32 }),
		createElement(StackedAvatar, { members: [{ slug: "kairos", name: "Kairos" }, { slug: "blobby", name: "Blobby" }], size: 32 }),
	);
	return renderToString(createElement(AvatarsContext.Provider, { value: stored }, createElement(AvatarImagesContext.Provider, { value: images }, view)));
}
export function renderRoomPane() {
	const room = { id: "r1", title: "Trip planning", members: [{ slug: "scout", name: "Scout" }, { slug: "kairos", name: "Kairos" }], busy: false, failed: false, lastActivityAt: 0 };
	const bots = [bot({}), bot({ slug: "kairos", name: "Kairos", role: "Keeps the calendar. Reads them too." })];
	return renderToString(createElement(RoomInfoPane, { room, roles: () => "", bots, busyOf: (b) => b.slug === "scout", onClose: noop }));
}
export function renderComputer(status) {
	return renderToString(createElement(ComputerCard, { status }));
}
export function renderSuggested() {
	return renderToString(createElement(SuggestedGroup, { onRoutine: noop, onHide: noop }));
}
`;

type Ssr = {
	renderBotPane(
		extra?: Partial<BotInfo>,
		avatars?: Record<string, { shape: string; color: number }>,
		defaultEditing?: boolean,
		images?: Record<string, string>,
	): string;
	renderEditor(extra?: Record<string, unknown>): string;
	renderPictures(): string;
	renderRoomPane(): string;
	renderComputer(status: string): string;
	renderSuggested(): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-info-pane-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "info-pane-entry.ts" },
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

test("pane (SSR): a complementary aside named 'About <name>' with a close ×, the big avatar as the editor's button, the name as the heading, Suggested — and no dead controls", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderBotPane().replaceAll("<!-- -->", "");
		assert.match(html, /<aside id="info-pane" class="info-pane" aria-label="About Scout">/);
		assert.doesNotMatch(
			html,
			/role="dialog"|aria-modal/,
			"beside the chat (≥1024px) it is not a dialog",
		);
		assert.match(
			html,
			/<div class="info-top"><button type="button" class="ghost icon-btn"><svg[^>]*>.*<\/svg><span class="sr-only">Close<\/span><\/button><\/div>/,
		);
		assert.match(html, /<h2 id="info-pane-title" tabindex="-1">Scout<\/h2>/);
		// The 64px avatar, a button with the pencil; the editor is closed (aria-expanded false), so no swatches yet.
		assert.match(
			html,
			/<button type="button" class="info-avatar-btn" aria-expanded="false" aria-controls="info-avatar-editor"><span class="avatar s64 av-\d" aria-hidden="true">/,
		);
		assert.match(html, /class="info-avatar-edit" aria-hidden="true"><svg/);
		assert.match(html, /<span class="sr-only">Change avatar<\/span>/);
		assert.doesNotMatch(html, /type="radio"|Reset/);
		// The three tabs under the name (Activity is the default).
		assert.match(
			html,
			/aria-pressed="true">Activity<\/button><button type="button" class="info-tab" aria-pressed="false">Library</,
		);
		// Nothing that is not built (the Computer card waits for the server's answer: an effect, not a server render).
		assert.doesNotMatch(html, /Voice|Share|Generate|Upload|computer/i);
		assert.equal(
			[...html.matchAll(/<button/g)].length,
			7,
			"× and the avatar, the three tabs, Hide and Create a routine",
		);
	});
});

test("pane (SSR): the main bot renders Playful π Walker without star badge; a stored avatar draws its blob", async () => {
	await withSsr((ssr) => {
		const main = ssr
			.renderBotPane({ slug: "pi", name: "Pi" }, { pi: { shape: "circle", color: 0 } })
			.replaceAll("<!-- -->", "");
		assert.match(
			main,
			/<span class="avatar s64 blob-avatar" data-shape="pi-walker" data-primary="true"/,
		);
		assert.doesNotMatch(main, /main-badge|avatar-wrap/);
		assert.match(main, /aria-label="Main bot"/);
		const picked = ssr.renderBotPane({}, { scout: { shape: "heart", color: 7 } });
		assert.match(picked, /class="avatar s64 blob-avatar"/);
		assert.match(
			picked,
			/fill="#5b95ea"/,
			"the colour the context says (Blue), so an optimistic pick shows at once",
		);
	});
});

test("pane (SSR): with the editor open — the 12 shapes, the 12 colour swatches, a Reset text button, the avatar button expanded", async () => {
	await withSsr((ssr) => {
		const html = ssr
			.renderBotPane(
				{ avatar: { shape: "heart", color: 7 } },
				{ scout: { shape: "heart", color: 7 } },
				true,
			)
			.replaceAll("<!-- -->", "");
		assert.match(html, /aria-expanded="true" aria-controls="info-avatar-editor"/);
		assert.match(
			html,
			/<section class="info-editor" id="info-avatar-editor" aria-label="Change avatar">/,
		);
		const shapes = /<fieldset class="pick-group shapes">(.*?)<\/fieldset>/.exec(html)?.[1] ?? "";
		const swatches =
			/<fieldset class="pick-group swatches">(.*?)<\/fieldset>/.exec(html)?.[1] ?? "";
		assert.equal([...shapes.matchAll(/type="radio"/g)].length, AVATAR_SHAPES.length);
		assert.equal([...swatches.matchAll(/type="radio"/g)].length, AVATAR_PALETTE.length);
		assert.equal(
			[...html.matchAll(/ checked=""/g)].length,
			2,
			"the current shape and colour are chosen",
		);
		assert.match(
			shapes,
			/<input type="radio" class="sr-only" name="info-pane-shape"[^>]*\/><span class="pick-face"><svg class="blob"[^>]*>[\s\S]*?<\/span><span class="sr-only">Round<\/span>/,
		);
		assert.match(swatches, /name="info-pane-colour"/, "its own radio groups, not New bot's");
		assert.match(
			html,
			/<button type="button" class="link">Reset<\/button>/,
			"a bot with a stored avatar can reset it",
		);
		// A bot on its derived look has nothing to reset and nothing chosen yet.
		const derived = ssr.renderBotPane({}, undefined, true).replaceAll("<!-- -->", "");
		assert.match(derived, /<button type="button" class="link" disabled="">Reset<\/button>/);
		assert.equal([...derived.matchAll(/ checked=""/g)].length, 0);
	});
});

test("pane (SSR): a bot with a picture shows it in the big avatar (a circle img from the server, no shape checked, Reset on); Upload is a button with a hidden file input", async () => {
	await withSsr((ssr) => {
		const html = ssr
			.renderBotPane({ avatarImage: "v5" }, { scout: { shape: "heart", color: 7 } }, true, {
				scout: "v5",
			})
			.replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<span class="avatar s64 av-\d image-avatar" aria-hidden="true"><img src="\/api\/bots\/scout\/avatar\?v=v5" alt="" draggable="false"\/><\/span>/,
		);
		assert.doesNotMatch(html, /blob-avatar"[^>]*><svg class="blob" viewBox="0 0 48 48" width="64"/);
		// Only the picture is stored (no avatar): Reset is on. No shape is checked, so any shape can be picked to replace the picture.
		assert.equal(
			[...html.matchAll(/ checked=""/g)].length,
			0,
			"nothing checked while a picture shows",
		);
		assert.match(html, /<button type="button" class="link">Reset<\/button>/);
		// The shapes keep the avatar's colour (the context's heart/blue), not the derived one.
		const shapes = /<fieldset class="pick-group shapes">(.*?)<\/fieldset>/.exec(html)?.[1] ?? "";
		assert.match(shapes, /fill="#5b95ea"/);
		// The Upload button, and the file input it opens: hidden, images only.
		assert.match(
			html,
			/<button type="button" class="ghost small" aria-disabled="false" aria-busy="false">Upload<\/button><input type="file" hidden="" tabindex="-1" accept="image\/png,image\/jpeg,image\/webp,image\/gif"\/>/,
		);
		assert.doesNotMatch(html, /<label[^>]*>[^<]*Upload/, "a button, not a bare label");
		assert.doesNotMatch(html, /style=/);
		// Without a picture the avatar is as before.
		const plain = ssr.renderBotPane({}, undefined, true).replaceAll("<!-- -->", "");
		assert.doesNotMatch(plain, /image-avatar|<img/);
		assert.match(plain, />Upload<\/button>/);
	});
});

test("editor (SSR): while a picture is being prepared or saved the Upload button says so and is aria-disabled (it keeps the focus); an error shows in the alert", async () => {
	await withSsr((ssr) => {
		const busy = ssr.renderEditor({ uploading: true }).replaceAll("<!-- -->", "");
		assert.match(
			busy,
			/<button type="button" class="ghost small" aria-disabled="true" aria-busy="true">Uploading…<\/button>/,
		);
		assert.doesNotMatch(busy, /<button[^>]*Upload[^>]*disabled=""/, "not the disabled attribute");
		const failed = ssr.renderEditor({ error: "That file is too big." }).replaceAll("<!-- -->", "");
		assert.match(failed, /role="alert"/);
		assert.match(failed, /Couldn&#x27;t change the avatar\./);
		assert.doesNotMatch(ssr.renderEditor(), /role="alert"/);
		// Reset follows `custom`: a stored avatar or a picture.
		assert.match(ssr.renderEditor({ custom: true }), /<button type="button" class="link">Reset/);
		assert.match(
			ssr.renderEditor({ custom: false }),
			/<button type="button" class="link" disabled="">Reset/,
		);
	});
});

test("Avatar with a picture (SSR): a circle <img> at every size, the status dot and the Main bot badge kept, the derived colour class kept; the picture wins over a stored blob; the room stack shows it too", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderPictures().replaceAll("<!-- -->", "");
		for (const size of [20, 32, 40, 64])
			assert.match(
				html,
				new RegExp(
					`<span class="avatar s${size} av-\\d image-avatar( working)?" aria-hidden="true"><img src="/api/bots/scout/avatar\\?v=v1%202" alt="" draggable="false"/>`,
				),
				`scout at ${size}`,
			);
		assert.match(
			html,
			/<img src="\/api\/bots\/scout\/avatar\?v=v1%202" alt="" draggable="false"\/><span class="status-dot working"><\/span><\/span>/,
			"the status dot is inside the avatar, after the picture",
		);
		// The main bot: the picture replaces Playful π Walker; Main bot sr-only marker is kept, no star badge.
		for (const size of [20, 32, 40, 64])
			assert.match(
				html,
				new RegExp(
					`<span class="avatar s${size} av-\\d image-avatar" data-primary="true" aria-hidden="true"><img src="/api/bots/pi/avatar\\?v=v7"[^>]*/></span><span class="sr-only" role="img" aria-label="Main bot"></span>`,
				),
				`main bot at ${size}`,
			);
		// A stored blob AND a picture: the picture shows; a stored blob alone is unchanged.
		assert.match(html, /<img src="\/api\/bots\/both\/avatar\?v=v3"/);
		assert.doesNotMatch(
			html,
			/<span class="avatar s32 blob-avatar"[^>]*><svg class="blob"[^>]*><path class="blob-body" d="[^"]*" fill="#5b95ea"/,
		);
		assert.match(
			html,
			/<span class="avatar s32 blob-avatar"[^>]*><svg class="blob"/,
			"Blobby keeps its blob",
		);
		// The room chip / stack: the member with a picture shows it.
		const stack =
			/<span class="stack s32"[^>]*>(.*?)<\/span><\/span><\/span>/.exec(html)?.[0] ?? "";
		assert.match(stack, /<img src="\/api\/bots\/kairos\/avatar\?v=v4"/);
		assert.match(stack, /blob-avatar/, "the other member's blob is still drawn");
	});
});

test("avatar picture (css): a circle that covers its box, inside the avatar so the dot and the tilt are the disc's; no object URL or inline style in the new code", () => {
	assert.match(
		css,
		/\.avatar\.image-avatar img \{[^}]*width: 100%;[^}]*height: 100%;[^}]*border-radius: 999px;[^}]*object-fit: cover;/,
	);
	// The tilt and its reduced-motion rule are keyed on `.avatar`, which every picture avatar is.
	assert.match(css, /\.dock-slot:hover \.avatar,/);
	const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(reduced, /\.dock-slot:hover \.avatar[\s\S]*transform: none;/);
	for (const file of [
		"icons.tsx",
		"AvatarEditor.tsx",
		"avatar-image.ts",
		"avatar-image-browser.ts",
	]) {
		const code = source(file);
		// The one allowed style prop is icons.tsx's `--blob-dot` (the third waiting dot's colour); strip it first.
		assert.doesNotMatch(
			code.replace(/style=\{\{ "--blob-dot": BLOB_EYES \} as CSSProperties\}/g, ""),
			/style=\{|\.style\b|innerHTML|URL\.createObjectURL/,
			file,
		);
	}
});

test("pane (SSR): a group chat's pane is its stacked avatar, title and Members — never Suggested or the Computer card", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderRoomPane().replaceAll("<!-- -->", "");
		assert.match(html, /<aside id="info-pane" class="info-pane" aria-label="About Trip planning">/);
		assert.match(html, /class="stack s32"/);
		assert.match(html, /<h2 id="info-pane-title" tabindex="-1">Trip planning<\/h2>/);
		assert.doesNotMatch(html, /info-avatar-btn|Activity|type="radio"/);
		assert.match(html, /<h3 id="info-members">Members<\/h3>/);
		assert.match(
			html,
			/Scout<\/span>.*Replies by default<\/span><span class="member-state">Working/,
		);
		assert.match(html, /Kairos<\/span>.*<span class="member-about">Keeps the calendar\.<\/span>/);
		assert.doesNotMatch(html, /Suggested|Create a routine|Computer|Reads them too/);
	});
});

test("Suggested (SSR): a grey heading with a Hide text button, then one full-width card 'Create a routine ›' — no other row", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderSuggested().replaceAll("<!-- -->", "");
		assert.match(html, /<section class="info-group" aria-labelledby="info-suggested">/);
		assert.match(
			html,
			/<div class="info-group-head"><h3 id="info-suggested">Suggested<\/h3><button type="button" class="link">Hide<\/button><\/div>/,
		);
		assert.match(
			html,
			/<button type="button" class="info-card info-card-button"><svg[^>]*>.*<\/svg><span class="info-card-title">Create a routine<\/span><svg[^>]*>.*<\/svg><\/button>/,
		);
		assert.equal([...html.matchAll(/<button/g)].length, 2);
	});
});

test("Computer card (SSR): 'Bot's computer' with Awake / Asleep in small grey text, or 'Runs directly on this computer'; an icon, never a picture", async () => {
	await withSsr((ssr) => {
		for (const [status, words] of [
			["awake", "Awake"],
			["asleep", "Asleep"],
			["none", "Runs directly on this computer"],
		] as const) {
			const html = ssr.renderComputer(status).replaceAll("<!-- -->", "");
			assert.match(html, /<h3 id="info-computer">Computer<\/h3>/);
			assert.match(html, /<span class="info-card-title">Bot&#x27;s computer<\/span>/);
			assert.match(html, new RegExp(`<span class="info-card-sub" role="status">${words}</span>`));
			assert.doesNotMatch(html, /<img|<canvas|<button/, "no thumbnail, nothing to press");
			if (status === "none") assert.doesNotMatch(html, /Awake|Asleep/);
		}
	});
});

// ───────────────────────────── wiring (source text) ─────────────────────────────

test("wiring: open state is App's and global (never in the URL), ⌘⇧I is guarded, focus goes to the heading on open and to the pill on close, a pick is optimistic and reverts", () => {
	const app = source("App.tsx");
	const infoPane = source("useInfoPane.ts");
	const shortcuts = source("useKeyboardShortcuts.ts");
	const botList = source("useBotList.ts");
	const hashRoute = source("useHashRoute.ts");
	assert.match(infoPane, /useState\(\(\) => loadInfoPane\(\)\)/);
	assert.match(infoPane, /saveInfoPane\(open\)/);
	assert.doesNotMatch(
		app,
		/formatPlace\([^)]*info/i,
		"the open state is not part of the place (the chat URL has no hash)",
	);
	assert.doesNotMatch(
		hashRoute,
		/formatPlace\([^)]*info/i,
		"the open state is not part of the place (the chat URL has no hash)",
	);
	assert.match(
		shortcuts,
		/infoPaneShortcut\(event, \{ overlayOpen, workspace: workspaceShown, mac \}\)/,
		"the platform and whether a chat is on screen are passed in",
	);
	assert.match(
		shortcuts,
		/querySelector\(INFO_OVERLAY_SELECTOR\)/,
		"the pane, a dialog on a narrow screen, does not block its own toggle (the selector excludes it)",
	);
	assert.match(
		app,
		/!newRoom &&\s*\(\(openRoom !== undefined && rooms\?\.some\(\(room\) => room\.id === openRoom\) === true\) \|\|\s*bots\?\.some\(\(bot\) => bot\.slug === selected\) === true\)/,
		"a workspace is on screen only when a chat or a group chat is (not the New group chat form, not the empty state)",
	);
	assert.match(shortcuts, /isMacPlatform\(platformName\(\)\)/);
	assert.match(infoPane, /querySelector<HTMLElement>\("#info-pane-title"\)\?\.focus\(\)/);
	assert.match(infoPane, /querySelector<HTMLElement>\("\.chat-head \.bot-pill"\)\?\.focus\(\)/);
	// A pick goes through the per-bot queue (avatar-changes.ts, tested on its own); the poll goes through it too.
	assert.match(app, /avatarChanges\.change\(before\.slug, lookOf\(before\), avatar\)/);
	assert.match(
		app,
		/avatarChanges\.upload\(before\.slug, lookOf\(before\), image\)/,
		"an upload is queued with the picks",
	);
	assert.match(
		botList,
		/save: async \(slug, avatar\) => \(await api\.patchBot\(slug, \{ avatar \}\)\)\.bot/,
	);
	assert.match(
		botList,
		/send: async \(slug, image\) => \(await api\.uploadAvatar\(slug, image\)\)\.bot/,
	);
	assert.match(
		app,
		/<AvatarImagesContext\.Provider value=\{images\}>/,
		"every Avatar finds a bot's picture by slug",
	);
	assert.match(
		botList,
		/const since = avatarChanges\.clock\(\);[\s\S]*?const fetched = await api\.bots\(\);[\s\S]*?const list = avatarChanges\.merge\(botMoves\.keep\(fetched\), since\);\s*setBots\(list\);/,
		"the bot-list poll keeps the avatar of a bot whose change is pending (and the order of a move in flight)",
	);
	assert.doesNotMatch(app, /setBots\(fetched\)|setBots\(await api\.bots/);
	assert.doesNotMatch(botList, /setBots\(fetched\)|setBots\(await api\.bots/);
	assert.match(app, /onProblem=\{setNotice\}/, "a refusal that outlives the pane becomes a notice");
	// The pane is keyed with the workspace: a switch keeps it open, the content follows, the editor starts closed.
	assert.match(app, /<Workspace\s+key=\{current\.slug\}/);
	assert.match(app, /<RoomWorkspace\s+key=\{currentRoom\.id\}/);

	const pane = source("InfoPane.tsx");
	const modalHook = source("useInfoPaneModal.ts");
	assert.match(pane, /\{\.\.\.\(wide \? \{\} : MODAL\)\}/);
	assert.match(pane, /const MODAL = \{ role: "dialog", "aria-modal": true \} as const;/);
	assert.match(pane, /if \(!wide\) trapTab\(event, pane\.current\);/, "a dialog traps Tab");
	// A modal pane works whatever has the focus: Esc on the document, and the focus moves in when it becomes modal.
	assert.match(modalHook, /document\.addEventListener\("keydown", onKey\)/);
	assert.match(modalHook, /document\.removeEventListener\("keydown", onKey\)/);
	assert.match(
		modalHook,
		/if \(wide\) return;\s*const inside = pane\.current\?\.contains\(document\.activeElement\)/,
	);
	assert.match(
		modalHook,
		/infoPaneTakesFocus\(\{ wide, focusInside: inside, overlayOpen: overlayOpen\(\) \}\)/,
	);
	assert.match(modalHook, /\}, \[wide\]\);/, "it re-runs when a resize flips wide");
	assert.match(
		pane,
		/alive\.current[\s\S]*props\.onProblem/,
		"a late refusal goes to the app's notice",
	);
	assert.match(
		pane,
		/className="scrim info-scrim"[\s\S]*onClick=\{onClose\}/,
		"the scrim closes it",
	);
	assert.match(pane, /onAvatar\(avatar\)\.catch\(refused\)/, "a refused pick shows the reason");
	assert.match(
		pane,
		/prepareAvatarImage\(file, browserDeps\(\)\)/,
		"a chosen file is shrunk before it is sent",
	);
	assert.match(
		pane,
		/\.then\(\(image\) => sendImage\.current\(image\)\)\s*\.catch\(refused\)/,
		"a refused upload shows the reason, or becomes the notice",
	);

	const newBot = source("NewBot.tsx");
	assert.match(newBot, /import \{ AvatarPickers \} from "\.\/AvatarPick\.tsx";/);
	assert.doesNotMatch(newBot, /function Picker/, "the picker pieces are shared, not copied");
	assert.match(
		source("AvatarEditor.tsx"),
		/import \{ AvatarPickers \} from "\.\/AvatarPick\.tsx";/,
	);

	// Layout: a 330px column from 1024px; below that a fixed overlay, and a full-screen sheet under 768px.
	assert.match(css, /\.info-pane \{[^}]*width: 330px;/);
	assert.match(css, /@media \(max-width: 1023px\) \{\s*\.info-pane \{\s*position: fixed;/);
	assert.match(css, /@media \(max-width: 767px\) \{\s*\.info-pane \{\s*left: 0;\s*width: 100%;/);
});

test("the pill's › shows only on hover, keyboard focus, or open state: collapsed at rest, always shown where nothing can hover", () => {
	const rest = /\.pill-chevron \{[^}]*width: 0;[^}]*opacity: 0;/.exec(css);
	assert.ok(rest, "collapsed and invisible at rest");
	assert.match(
		css,
		/\.bot-pill:hover \.pill-chevron,\s*\.bot-pill:focus-visible \.pill-chevron,\s*\.bot-pill\[aria-expanded="true"\] \.pill-chevron \{[^}]*opacity: 1;/,
	);
	assert.match(css, /@media \(hover: none\) \{\s*\.pill-chevron \{[^}]*opacity: 1;/);
	for (const file of ["Chat.tsx", "RoomChat.tsx"])
		assert.match(
			source(file),
			/<span className="pill-chevron" aria-hidden="true">\s*<Icon name="chevron-right"/,
			file,
		);
});

// ───────────────────────────── Suggested (slice 2) ─────────────────────────────

test("Suggested: Hide is one global localStorage flag — only 'hidden' hides; it survives a reload; a blocked store never throws", () => {
	assert.equal(parseSuggestedHidden("hidden"), true);
	for (const raw of ["shown", "", "true", "HIDDEN", null, undefined])
		assert.equal(parseSuggestedHidden(raw), false, String(raw));
	const data = new Map<string, string>();
	const store = {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => void data.set(key, value),
	};
	assert.equal(loadSuggestedHidden(store), false, "shown until hidden");
	saveSuggestedHidden(store);
	assert.equal(data.get(SUGGESTED_KEY), "hidden");
	assert.equal(loadSuggestedHidden(store), true, "a new read of the same store = after a reload");
	assert.equal(data.size, 1, "one key for every bot, not one per bot");
	assert.notEqual(SUGGESTED_KEY, INFO_PANE_KEY, "independent of the pane's open state");
	const blocked = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
	};
	assert.equal(loadSuggestedHidden(blocked), false);
	assert.doesNotThrow(() => saveSuggestedHidden(blocked));
	assert.equal(loadSuggestedHidden(undefined), false);
});

test("Create a routine: the starter goes into an empty composer; a draft being typed is never replaced", () => {
	assert.match(ROUTINE_STARTER, /^Create a routine: every .* at .*, $/);
	assert.equal(fillDraft("", ROUTINE_STARTER), ROUTINE_STARTER);
	assert.equal(fillDraft("  \n", ROUTINE_STARTER), ROUTINE_STARTER);
	assert.equal(fillDraft("remind me about", ROUTINE_STARTER), "remind me about");
});

test("wiring (Suggested): the pane asks the chat to fill its composer (never to send), closes itself only where it covers the chat, and Hide saves and keeps the focus", () => {
	const pane = source("InfoPane.tsx");
	assert.match(pane, /props\.onCompose\(ROUTINE_STARTER, !wide\)/);
	assert.match(pane, /saveSuggestedHidden\(\);\s*setSuggestedHidden\(true\);/);
	assert.match(pane, /getElementById\("info-pane-title"\)\?\.focus\(\)/);
	assert.match(pane, /useState\(\(\) => loadSuggestedHidden\(\)\)/);
	const room = pane.slice(pane.indexOf("export function RoomInfoPane"));
	assert.doesNotMatch(room, /Suggested|useComputer|ComputerCard/, "not in a room's pane");
	const app = source("App.tsx");
	assert.match(
		app,
		/setCompose\(\(previous\) => \(\{ text, n: \(previous\?\.n \?\? 0\) \+ 1 \}\)\);/,
	);
	assert.match(
		app,
		/if \(closePane\) onInfo\(false, false\);/,
		"closed without the pill taking the focus",
	);
	assert.match(source("useInfoPane.ts"), /infoFocus\.current = !moveFocus \? undefined/);
	const composeHook = source("useComposeFill.ts");
	assert.match(composeHook, /setText\(\(draft\) => fillDraft\(draft, compose\.text\)\);/);
	assert.match(
		composeHook,
		/el\.focus\(\);\s*el\.setSelectionRange\(el\.value\.length, el\.value\.length\);/,
		"focus, caret at the end",
	);
	assert.doesNotMatch(pane, /api\.send/, "the pane never sends");
	for (const hook of [
		"useWide.ts",
		"useInfoPaneModal.ts",
		"useComputer.ts",
		"useLibraryHover.ts",
		"useLibrary.ts",
	]) {
		assert.doesNotMatch(source(hook), /api\.send/, hook);
	}
});

// ───────────────────────────── the Computer card (slice 3) ─────────────────────────────

test("computer: the words per state, and a reply the page does not know is no state", () => {
	assert.equal(computerLine("awake"), "Awake");
	assert.equal(computerLine("asleep"), "Asleep");
	assert.equal(computerLine("none"), "Runs directly on this computer");
	assert.equal(parseComputer("awake"), "awake");
	assert.equal(parseComputer("none"), "none");
	for (const junk of ["Awake", "", "running", 1, null, undefined])
		assert.equal(parseComputer(junk), undefined, String(junk));
});

/** A hand-driven clock, tab and server for `watchComputer`. */
function rig(initial: { visible?: boolean } = {}) {
	let visible = initial.visible ?? true;
	let tick: (() => void) | undefined;
	let onVisibility: (() => void) | undefined;
	const calls: string[] = [];
	const seen: (string | undefined)[] = [];
	const pending: { resolve: (s: { status: string }) => void; reject: (e: unknown) => void }[] = [];
	const state = { intervalMs: 0, unauthorized: 0, cleared: 0, unlistened: 0 };
	const stop = watchComputer({
		fetchStatus: () => {
			calls.push("fetch");
			return new Promise((resolve, reject) => pending.push({ resolve, reject }));
		},
		onStatus: (status) => seen.push(status),
		onUnauthorized: () => {
			state.unauthorized++;
		},
		visible: () => visible,
		onVisibility: (listener) => {
			onVisibility = listener;
			return () => {
				state.unlistened++;
				onVisibility = undefined;
			};
		},
		every: (fn, ms) => {
			tick = fn;
			state.intervalMs = ms;
			return () => {
				state.cleared++;
				tick = undefined;
			};
		},
	});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	return {
		stop,
		calls,
		seen,
		state,
		pending,
		settle,
		tick: () => tick?.(),
		isTicking: () => tick !== undefined,
		show: (value: boolean) => {
			visible = value;
			onVisibility?.();
		},
	};
}

test("computer poll: asks at once, then every 10 s; the server's answer is what shows (Asleep, then Awake, then none)", async () => {
	const r = rig();
	assert.equal(COMPUTER_POLL_MS, 10_000);
	assert.equal(r.state.intervalMs, 10_000);
	assert.deepEqual(r.calls, ["fetch"], "on open");
	r.pending[0]?.resolve({ status: "asleep" });
	await r.settle();
	r.tick();
	r.pending[1]?.resolve({ status: "awake" });
	await r.settle();
	r.tick();
	r.pending[2]?.resolve({ status: "none" });
	await r.settle();
	assert.deepEqual(r.seen, ["asleep", "awake", "none"]);
	assert.equal(r.calls.length, 3);
});

test("computer poll: it stops when the pane closes — no more requests, an answer still in flight is dropped", async () => {
	const r = rig();
	r.stop();
	assert.equal(r.state.cleared, 1, "the timer is cleared");
	assert.equal(r.state.unlistened, 1, "the visibility listener is removed");
	assert.equal(r.isTicking(), false);
	r.pending[0]?.resolve({ status: "awake" });
	await r.settle();
	assert.deepEqual(r.seen, [], "nothing is shown after close");
	r.tick();
	r.show(true);
	assert.equal(r.calls.length, 1, "no further request");
});

test("computer poll: a hidden tab does not ask; it asks at once when it comes back; a slow answer is not asked over", async () => {
	const r = rig({ visible: false });
	assert.deepEqual(r.calls, [], "not even on open while hidden");
	r.tick();
	assert.deepEqual(r.calls, [], "the interval ticks while hidden, silently");
	r.show(true);
	assert.deepEqual(r.calls, ["fetch"], "back in front: asks now");
	r.tick();
	assert.equal(r.calls.length, 1, "the first request is still out: no second one");
	r.show(false);
	r.pending[0]?.resolve({ status: "asleep" });
	await r.settle();
	r.tick();
	assert.equal(r.calls.length, 1, "hidden again");
});

test("computer poll: 401 goes to the app's unauthorized handling and stops; any other failure hides the card quietly and keeps trying", async () => {
	const r = rig();
	r.pending[0]?.reject(new Error("HTTP 500"));
	await r.settle();
	assert.deepEqual(r.seen, [undefined], "unknown = hidden, no error shown");
	assert.equal(r.state.unauthorized, 0);
	r.tick();
	r.pending[1]?.resolve({ status: "awake" });
	await r.settle();
	assert.deepEqual(r.seen, [undefined, "awake"], "it comes back by itself");
	r.tick();
	r.pending[2]?.reject(new UnauthorizedError());
	await r.settle();
	assert.equal(r.state.unauthorized, 1);
	assert.equal(r.isTicking(), false, "no polling after the session is gone");
	assert.equal(r.seen.length, 2);
});

test("wiring (Computer): the pane polls only while mounted, per bot; the visibility and the timer are the browser's; the card hides until known; the client reads GET …/computer", () => {
	const pane = source("InfoPane.tsx");
	const computerHook = source("useComputer.ts");
	assert.match(pane, /const computer = useComputer\(bot\.slug, props\.onUnauthorized\);/);
	assert.match(computerHook, /\[slug\],\s*\);/, "restarts for another bot, stops on unmount");
	assert.match(computerHook, /document\.visibilityState === "visible"/);
	assert.match(computerHook, /document\.addEventListener\("visibilitychange", listener\)/);
	// The Computer card belongs to the Activity tab.
	assert.match(
		pane,
		/\{tab !== "activity" \|\| computer === undefined \? null : <ComputerCard status=\{computer\} \/>\}/,
	);
	assert.match(
		source("api.ts"),
		/computer: \(slug: string\).*call\("GET", `\$\{bot\(slug\)\}\/computer`\)/,
	);
	// The pane (and with it the poll) exists only while open.
	assert.match(source("App.tsx"), /\{infoOpen \? \(\s*<BotInfoPane/);
});

// ───────────────────────────── Members (slice 4) ─────────────────────────────

test("wiring (Members): the sidebar menu and the palette open the pane on that room; the dialog and its state are gone", () => {
	const app = source("App.tsx");
	assert.match(app, /onRoomMembers=\{\(id\) => \{\s*showRoom\(id\);\s*changeInfo\(true\);\s*\}\}/);
	assert.match(app, /onRoomMembers=\{\(\) => changeInfo\(true\)\}/);
	assert.doesNotMatch(app, /setMembers|RoomMembersDialog|RoomMembers\.tsx/);
	assert.equal(
		existsSync(path.join(root, "web", "src", "RoomMembers.tsx")),
		false,
		"no second members UI",
	);
	assert.match(
		app,
		/bots=\{bots \?\? \[\]\}\s*busyOf=\{busyOf\}\s*onClose=\{\(\) => onInfo\(false\)\}/,
	);
});

test("rules (slice 2–4 files): no inline styles or raw HTML; the new CSS sits on design tokens", () => {
	for (const file of [
		"InfoPane.tsx",
		"useWide.ts",
		"useInfoPaneModal.ts",
		"useComputer.ts",
		"useLibraryHover.ts",
		"useLibrary.ts",
		"computer.ts",
		"info-pane.ts",
	])
		assert.doesNotMatch(source(file), /style=\{|dangerouslySetInnerHTML|innerHTML/, file);
	const card = /\.info-card \{[^}]*\}/.exec(css)?.[0] ?? "";
	assert.match(card, /width: 100%;/);
	assert.match(card, /border-radius: 12px;/);
	assert.match(card, /background: var\(--raised\);/);
	assert.match(css, /\.info-group-head h3 \{[^}]*color: var\(--ink-2\);/, "small grey heading");
	assert.doesNotMatch(css, /\.info-activity/);
});

// ───────────────────────────── review fixes ─────────────────────────────

test("derived look: the editor starts from a circle in the palette colour nearest the bot's derived disc, not from colour 0", () => {
	assert.equal(DERIVED_HEX.length, AVATAR_COLOURS);
	DERIVED_HEX.forEach((hex, index) => {
		assert.match(css, new RegExp(`--av-${index}: ${hex};`), `--av-${index} is ${hex} in app.css`);
	});
	const squared = (a: string, b: string): number =>
		[1, 3, 5].reduce(
			(sum, at) =>
				sum +
				(Number.parseInt(a.slice(at, at + 2), 16) - Number.parseInt(b.slice(at, at + 2), 16)) ** 2,
			0,
		);
	const seen = new Set<number>();
	for (let i = 0; i < 200; i++) {
		const slug = `bot-${i}`;
		const start = derivedAvatar(slug);
		assert.equal(start.shape, "circle");
		assert.ok(
			Number.isInteger(start.color) && start.color >= 0 && start.color < AVATAR_PALETTE.length,
		);
		seen.add(start.color);
		// Really the nearest: no other palette colour is closer to the slug's disc.
		const disc = DERIVED_HEX[avatarIndex(slug)] as string;
		const chosen = squared(AVATAR_PALETTE[start.color]?.hex as string, disc);
		for (const colour of AVATAR_PALETTE) assert.ok(chosen <= squared(colour.hex, disc), slug);
	}
	assert.ok(seen.size > 1, "different discs start from different colours");
	assert.deepEqual(derivedAvatar("scout"), derivedAvatar("scout"), "stable");
	assert.match(source("InfoPane.tsx"), /const derived = derivedAvatar\(bot\.slug\);/);
	assert.match(source("InfoPane.tsx"), /base=\{picture \? \(shown \?\? derived\) : derived\}/);
	assert.doesNotMatch(source("AvatarEditor.tsx"), /defaultAvatar\(0\)/);
});

test("the status words carry their full text as a tooltip (they ellipsise beside the open pane)", () => {
	assert.match(source("Chat.tsx"), /<div className="status-words" role="status" title=\{words\}>/);
	// 2026-11-22 (assistant-style chat): a busy bot no longer puts words here — the transcript's one working line says it.
	assert.match(
		source("Chat.tsx"),
		/connection !== "live"\s*\? (?:tr\()?"Reconnecting…"\)?\s*: failed\s*\? (?:tr\()?"Didn't finish"\)?\s*: undefined/,
	);
	assert.match(
		source("RoomChat.tsx"),
		/className="status-words"\s*role="status"\s*title=\{status === (?:tr\()?"Ready"\)? && !busy \? undefined : status\}/,
	);
});
