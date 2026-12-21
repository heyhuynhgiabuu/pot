// P1b/P1c, the pure logic behind the sidebar's layout and motion (docs/grok-parity-plan.md §5 P1b, P1c, docs/design.md §3,
// §11): the width clamp and the resize handle's keys and drag, the rail's own handle (the way back out now that there is no
// collapse button), the ⌘B shortcut and its memory, and the dialog Tab wrap. Node has no DOM and there is no browser here:
// the views are checked in test/web/design.test.ts (server-rendered) and the wiring as source text there and in
// test/web/menu.test.ts; the ⌘K palette has its own test/web/palette.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { BotInfo } from "../../web/src/api.ts";
import { focusTarget, tabTarget } from "../../web/src/focus.ts";
import {
	loadRail,
	parseRail,
	railLabel,
	railShortcut,
	saveRail,
	statusWords,
} from "../../web/src/rail.ts";
import {
	clampWidth,
	dragWidth,
	loadWidth,
	parseWidth,
	RAIL_SNAP,
	RAIL_WIDTH,
	railDragWidth,
	railWidthAfterKey,
	SIDEBAR_MAX,
	SIDEBAR_MIN,
	SIDEBAR_WIDTH,
	saveWidth,
	WIDTH_KEY,
	WIDTH_STEP,
	widthAfterKey,
} from "../../web/src/sidebar-width.ts";
import { readConnectAppsSources } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");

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

/** A store that keeps what is written (and can be made to throw, like a blocked one). */
function fakeStore(initial: Record<string, string> = {}, blocked = false) {
	const data = new Map(Object.entries(initial));
	return {
		data,
		getItem: (key: string): string | null => {
			if (blocked) throw new Error("blocked");
			return data.get(key) ?? null;
		},
		setItem: (key: string, value: string): void => {
			if (blocked) throw new Error("blocked");
			data.set(key, value);
		},
	};
}

// ───────────────────────────── the sidebar's width ─────────────────────────────

test("sidebar width: 220–420 px, the default 272, a stored width inside the bounds and the default for anything else", () => {
	assert.equal(SIDEBAR_WIDTH, 272);
	assert.equal(SIDEBAR_MIN, 220);
	assert.equal(SIDEBAR_MAX, 420);
	assert.equal(clampWidth(272), 272);
	assert.equal(clampWidth(100), SIDEBAR_MIN, "below the minimum");
	assert.equal(clampWidth(999), SIDEBAR_MAX, "above the maximum");
	assert.equal(clampWidth(300.6), 301, "whole pixels");
	assert.equal(clampWidth(Number.NaN), SIDEBAR_WIDTH);
	assert.equal(clampWidth(Number.POSITIVE_INFINITY), SIDEBAR_WIDTH);

	assert.equal(parseWidth("320"), 320);
	assert.equal(parseWidth(" 320 "), 320);
	assert.equal(parseWidth("10"), SIDEBAR_MIN, "clamped");
	assert.equal(parseWidth("wide"), SIDEBAR_WIDTH, "garbage");
	assert.equal(parseWidth(""), SIDEBAR_WIDTH);
	assert.equal(parseWidth(null), SIDEBAR_WIDTH);
	assert.equal(parseWidth(undefined), SIDEBAR_WIDTH);
});

test("sidebar width: ←/→ step 16 px and stop at the ends, Home/End jump to the minimum and the maximum; other keys are not ours", () => {
	assert.equal(WIDTH_STEP, 16);
	assert.equal(widthAfterKey("ArrowRight", 272), 288);
	assert.equal(widthAfterKey("ArrowLeft", 272), 256);
	assert.equal(widthAfterKey("ArrowLeft", SIDEBAR_MIN), SIDEBAR_MIN, "no smaller than the minimum");
	assert.equal(widthAfterKey("ArrowRight", SIDEBAR_MAX), SIDEBAR_MAX, "no wider than the maximum");
	assert.equal(widthAfterKey("ArrowRight", SIDEBAR_MAX - 4), SIDEBAR_MAX, "clamped, not past it");
	assert.equal(widthAfterKey("Home", 350), SIDEBAR_MIN);
	assert.equal(widthAfterKey("End", 240), SIDEBAR_MAX);
	for (const key of ["ArrowUp", "ArrowDown", "PageUp", "a", "Enter", " "])
		assert.equal(widthAfterKey(key, 272), undefined, key);
});

test("sidebar width: a drag is clamped, and 40 px below the minimum it snaps to the rail instead", () => {
	assert.equal(RAIL_SNAP, 40);
	assert.deepEqual(dragWidth(272, 40), { width: 312, rail: false }, "wider");
	assert.deepEqual(dragWidth(272, -40), { width: 232, rail: false }, "narrower");
	assert.deepEqual(dragWidth(272, 400), { width: SIDEBAR_MAX, rail: false }, "clamped at the top");
	assert.deepEqual(dragWidth(272, -52), { width: SIDEBAR_MIN, rail: false }, "exactly the minimum");
	assert.deepEqual(
		dragWidth(272, -53),
		{ width: SIDEBAR_MIN, rail: false },
		"one pixel below it: still the sidebar",
	);
	assert.deepEqual(
		dragWidth(272, -(SIDEBAR_WIDTH - SIDEBAR_MIN + RAIL_SNAP)),
		{ width: SIDEBAR_MIN, rail: false },
		"exactly 40 px below the minimum: still the sidebar",
	);
	assert.deepEqual(
		dragWidth(272, -(SIDEBAR_WIDTH - SIDEBAR_MIN + RAIL_SNAP + 1)),
		{ width: SIDEBAR_MIN, rail: true },
		"past it: the rail",
	);
	assert.deepEqual(dragWidth(272, -400), { width: SIDEBAR_MIN, rail: true }, "far below: the rail");
});

test("sidebar width: stored per browser (pibot.sidebarWidth), a blocked store falls back to the default", () => {
	assert.equal(WIDTH_KEY, "pibot.sidebarWidth");
	const store = fakeStore();
	assert.equal(loadWidth(store), SIDEBAR_WIDTH, "nothing stored yet");
	saveWidth(300, store);
	assert.equal(store.data.get(WIDTH_KEY), "300");
	assert.equal(loadWidth(store), 300, "remembered");
	saveWidth(9999, store);
	assert.equal(loadWidth(store), SIDEBAR_MAX, "clamped before it is stored");
	assert.equal(loadWidth(fakeStore({ [WIDTH_KEY]: "nonsense" })), SIDEBAR_WIDTH);
	const blocked = fakeStore({}, true);
	assert.equal(loadWidth(blocked), SIDEBAR_WIDTH);
	assert.doesNotThrow(() => saveWidth(300, blocked));
});

// ───────────────────────────── the ⌘B rail ─────────────────────────────

const key = (extra: Partial<Parameters<typeof railShortcut>[0]>) => ({
	key: "b",
	metaKey: false,
	ctrlKey: false,
	altKey: false,
	shiftKey: false,
	defaultPrevented: false,
	target: null,
	...extra,
});

test("rail toggle: ⌘B and Ctrl+B switch it, in either case; another modifier, another key or a handled event does not", () => {
	assert.equal(railShortcut(key({ metaKey: true }), { overlayOpen: false }), true);
	assert.equal(railShortcut(key({ ctrlKey: true }), { overlayOpen: false }), true);
	assert.equal(railShortcut(key({ metaKey: true, key: "B" }), { overlayOpen: false }), true);
	for (const other of [
		key({ key: "j", metaKey: true }),
		key({}),
		key({ metaKey: true, shiftKey: true }),
		key({ metaKey: true, altKey: true }),
		key({ metaKey: true, ctrlKey: true }),
		key({ metaKey: true, defaultPrevented: true }),
		key({ metaKey: true, isComposing: true }),
	])
		assert.equal(railShortcut(other, { overlayOpen: false }), false, JSON.stringify(other));
});

test("rail toggle: never while typing (⌘B is bold in an editor) and never while a menu or a dialog is open", () => {
	for (const tagName of ["INPUT", "TEXTAREA", "SELECT", "input", "textarea"])
		assert.equal(
			railShortcut(key({ metaKey: true, target: { tagName } }), { overlayOpen: false }),
			false,
			tagName,
		);
	assert.equal(
		railShortcut(key({ metaKey: true, target: { tagName: "DIV", isContentEditable: true } }), {
			overlayOpen: false,
		}),
		false,
		"a rich-text editor",
	);
	assert.equal(
		railShortcut(key({ metaKey: true, target: { tagName: "BUTTON" } }), { overlayOpen: false }),
		true,
		"a button is fine",
	);
	assert.equal(
		railShortcut(key({ metaKey: true }), { overlayOpen: true }),
		false,
		"a dialog is open",
	);
});

test("rail toggle: remembered per browser (pibot.rail); only a stored 'rail' means the rail", () => {
	assert.equal(parseRail("rail"), true);
	for (const raw of ["full", "", null, undefined, "true", "RAIL"])
		assert.equal(parseRail(raw), false, String(raw));
	const store = fakeStore();
	assert.equal(loadRail(store), false, "the full sidebar until asked for");
	saveRail(true, store);
	assert.equal(store.data.get("pibot.rail"), "rail");
	assert.equal(loadRail(store), true);
	saveRail(false, store);
	assert.equal(loadRail(store), false, "put back");
	const blocked = fakeStore({}, true);
	assert.equal(loadRail(blocked), false);
	assert.doesNotThrow(() => saveRail(true, blocked));
});

test("rail: the avatar's words are the name and the state (never colour alone), plus unread", () => {
	const scout = bot({ slug: "scout", name: "Scout" });
	assert.equal(statusWords(scout, false), "ready");
	assert.equal(statusWords(scout, true), "working");
	assert.equal(statusWords(bot({ failed: true }), false), "didn't finish");
	assert.equal(railLabel(scout, false, false), "Scout, ready");
	assert.equal(railLabel(scout, true, false), "Scout, working");
	assert.equal(
		railLabel(bot({ name: "Rex", failed: true }), false, true),
		"Rex, didn't finish, new messages",
	);
	assert.equal(railLabel(bot({ slug: "newbie", name: "" }), false, false), "Newbie, ready");
});

// ───────────────────────────── the rail's handle (P1c) ─────────────────────────────

test("rail handle: → opens the sidebar at the width it had, End at the default; ←/Home/↓/↑ and other keys are not ours", () => {
	assert.equal(RAIL_WIDTH, 64, "the rail's column in app.css");
	assert.equal(
		railWidthAfterKey("ArrowRight", 320),
		320,
		"the width it had before it became a rail",
	);
	assert.equal(railWidthAfterKey("ArrowRight", 999), SIDEBAR_MAX, "clamped like any width");
	assert.equal(railWidthAfterKey("ArrowRight", 10), SIDEBAR_MIN, "clamped up to the minimum");
	assert.equal(railWidthAfterKey("End", 320), SIDEBAR_WIDTH, "End is the default width");
	for (const key of ["ArrowLeft", "Home", "ArrowUp", "ArrowDown", "Enter", " ", "a"])
		assert.equal(railWidthAfterKey(key, 272), undefined, key);
});

test("rail handle: a drag to the right stays a rail inside the snap zone and opens the sidebar past it, at the pointer's width", () => {
	assert.equal(railDragWidth(0), undefined, "no movement: still the rail");
	assert.equal(railDragWidth(40), undefined, "inside the snap zone");
	assert.equal(
		railDragWidth(SIDEBAR_MIN - RAIL_SNAP - RAIL_WIDTH - 1),
		undefined,
		"one pixel short of the edge of the snap zone",
	);
	assert.equal(
		railDragWidth(SIDEBAR_MIN - RAIL_SNAP - RAIL_WIDTH),
		SIDEBAR_MIN,
		"at it: the narrowest sidebar",
	);
	assert.equal(railDragWidth(200), RAIL_WIDTH + 200, "the edge follows the pointer");
	assert.equal(railDragWidth(-30), undefined, "dragging left never opens it");
	assert.equal(railDragWidth(9999), SIDEBAR_MAX, "clamped at the top");
});

// ───────────────────────────── the dialog Tab wrap ─────────────────────────────

test("dialog Tab wrap: the last item wraps to the first, the first back to the last (Shift+Tab); the middle is the browser's", () => {
	assert.equal(tabTarget(3, 2, false), 0, "Tab on the last item: the first");
	assert.equal(tabTarget(3, 0, true), 2, "Shift+Tab on the first: the last");
	assert.equal(tabTarget(3, 1, false), undefined);
	assert.equal(tabTarget(3, 1, true), undefined);
	assert.equal(tabTarget(3, 0, false), undefined);
	assert.equal(tabTarget(3, 2, true), undefined);
	assert.equal(tabTarget(1, 0, false), 0, "a single item wraps to itself");
	assert.equal(tabTarget(1, 0, true), 0);
	assert.equal(tabTarget(0, 0, false), undefined, "nothing to focus");
	assert.equal(
		tabTarget(3, -1, false),
		undefined,
		"the focus is on the dialog or its heading: the browser's order",
	);
	assert.equal(tabTarget(3, -1, true), undefined);
	assert.equal(tabTarget(3, 3, false), undefined, "outside the list");
});

test("dialog focus return: the opener, else the sidebar toggle (the narrow drawer's way back), else the chat's heading", () => {
	assert.equal(focusTarget(true, true), "opener");
	assert.equal(focusTarget(true, false), "opener");
	assert.equal(
		focusTarget(false, true),
		"nav-toggle",
		"the opener is hidden: the drawer toggle takes it",
	);
	assert.equal(
		focusTarget(false, false),
		"chat-heading",
		"a reload has no opener and no drawer toggle",
	);
});

test("dialog helpers: the shared native modal carries the focus return, and the fallback targets the toggle or the chat heading", () => {
	// The dialogs themselves are native modals now (no role, no aria-modal, no Tab wrap): the opener's fallback lives in
	// Modal.tsx, which calls dialog.ts for every dialog it renders.
	for (const name of [
		"NewBot.tsx",
		"connect-apps/ConnectAppsDialog.tsx",
		"Settings.tsx",
		"TemplateDetails.tsx",
	]) {
		const text = source(name);
		assert.match(text, /<Modal/, name);
		assert.doesNotMatch(
			text,
			/trapTab|aria-modal|role="dialog"/,
			`${name}: no hand-built modal left`,
		);
		assert.doesNotMatch(
			text,
			/document\.activeElement === (first|last)/,
			`${name}: no copy of the wrap`,
		);
	}
	for (const file of readConnectAppsSources()) {
		assert.doesNotMatch(
			file.text,
			/trapTab|aria-modal|role="dialog"/,
			`${file.path}: no hand-built modal left`,
		);
		assert.doesNotMatch(
			file.text,
			/document\.activeElement === (first|last)/,
			`${file.path}: no copy of the wrap`,
		);
	}
	const modal = source("Modal.tsx");
	assert.match(modal, /import \{ restoreFocus \} from "\.\/dialog\.ts";/);
	assert.match(modal, /if \(!skipRestore\.current\?\.current\) restoreFocus\(opener\.current\);/);
	assert.match(modal, /if \(!element\.open\) element\.showModal\(\);/);
	const dialog = source("dialog.ts");
	assert.match(dialog, /querySelector<HTMLElement>\("\.nav-toggle"\)/);
	assert.match(dialog, /querySelector<HTMLElement>\("\.chat-head h1"\)\?\.focus\(\)/);
	assert.match(dialog, /shown\(element\)/);
	assert.match(source("focus.ts"), /checkVisibility\(\{ visibilityProperty: true \}\)/);
	assert.match(
		dialog,
		/import \{ FOCUSABLE, focusTarget, shown, tabTarget \} from "\.\/focus\.ts";/,
	);
	// focus.ts stays free of the DOM so the node tests can import it.
	assert.doesNotMatch(source("focus.ts"), /document|window|HTMLElement/);
});

test("Sidebar clears preview during render when rail changes without a setter-only effect", () => {
	const sidebar = source("Sidebar.tsx");
	const sidebarPreview = source("useSidebarPreview.ts");
	assert.doesNotMatch(sidebar, /useEffect\(\s*\(\)\s*=>\s*setPreview\(/);
	assert.doesNotMatch(sidebarPreview, /useEffect\(\s*\(\)\s*=>\s*setPreview\(/);
	assert.doesNotMatch(sidebar, /runs when the layout changes/);
	assert.doesNotMatch(sidebarPreview, /runs when the layout changes/);
	assert.match(
		sidebarPreview,
		/const \[prevRail, setPrevRail\] = useState\(rail\);\s*if \(prevRail !== rail\) \{\s*setPrevRail\(rail\);\s*if \(preview !== undefined\) setPreview\(undefined\);\s*\}/,
	);
});
