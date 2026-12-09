// The app's keyboard shortcuts (docs/grok-parity-plan.md §2 P2; Grok Bot S2): ONE table that the Keyboard shortcuts dialog
// lists and the key handler reads, so the dialog cannot show a key nobody handles. ⌘K, ⌘B, ⌘, and ⌘⇧I keep their own
// handlers (palette.ts, rail.ts, settings.ts, info-pane.ts); test/web/shortcuts.test.ts feeds every row's chord to its
// handler. The new ones — ⌘1–9 (open the n-th bot) and ⌘/ (this list) — are matched here. Pure: no React, no DOM.
//
// ⌘N (New bot) is deliberately absent: Chrome, Edge, Firefox and Safari reserve ⌘N / Ctrl+N for "New window", and a page
// never sees it (`preventDefault` is ignored), so a row for it would list a key that does nothing. The "+" button and the
// palette's "New bot" are the ways in.
import type { BotInfo } from "./api.ts";
import { layout } from "./sidebar.ts";

/** What a shortcut does, for the ones this file matches itself. */
export type ShortcutAction = { kind: "bot"; index: number } | { kind: "help" };

/** The key of a chord (the modifier ⌘ / Ctrl is implied; `shift` and `alt` are extra). */
export type Chord = { key: string; shift?: boolean; alt?: boolean };

export type Shortcut = {
	id: "bot" | "search" | "help" | "rail" | "settings" | "info" | "browser";
	/** The row's words in the dialog. */
	label: string;
	/** The chord on a Mac, and elsewhere (Ctrl+Shift+I opens DevTools, so the pane's chord differs). */
	mac: Chord;
	other: Chord;
	/** What the key cap shows instead of the key itself (the digits are one row: "1–9"). */
	cap?: string;
};

/** Every shortcut the app has, in the order the dialog lists them. */
export const SHORTCUTS: readonly Shortcut[] = [
	{
		id: "search",
		label: "Search bots, chats and settings",
		mac: { key: "k" },
		other: { key: "k" },
	},
	{
		id: "bot",
		label: "Open the 1st to 9th bot in the sidebar",
		mac: { key: "1" },
		other: { key: "1" },
		cap: "1–9",
	},
	{ id: "rail", label: "Fold or unfold the sidebar", mac: { key: "b" }, other: { key: "b" } },
	{
		id: "info",
		label: "Show or hide the info pane",
		mac: { key: "i", shift: true },
		other: { key: "i", alt: true },
	},
	{
		id: "browser",
		label: "Show or hide the browser",
		mac: { key: "b", alt: true },
		other: { key: "b", alt: true },
	},
	{ id: "settings", label: "Open Settings", mac: { key: "," }, other: { key: "," } },
	{ id: "help", label: "Keyboard shortcuts", mac: { key: "/" }, other: { key: "/" } },
];

/** The chord of `shortcut` on this platform. */
export function chordOf(shortcut: Shortcut, mac: boolean): Chord {
	return mac ? shortcut.mac : shortcut.other;
}

/** The key caps a row shows: ["⌘", "K"] on a Mac, ["Ctrl", "K"] elsewhere; ["⌘", "⇧", "I"] / ["Ctrl", "Alt", "I"]. */
export function keyCaps(shortcut: Shortcut, mac: boolean): string[] {
	const chord = chordOf(shortcut, mac);
	const key = shortcut.cap ?? (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key);
	return [
		mac ? "⌘" : "Ctrl",
		...(chord.shift ? [mac ? "⇧" : "Shift"] : []),
		...(chord.alt ? [mac ? "⌥" : "Alt"] : []),
		key,
	];
}

/** The part of a key event the table reads (a real `KeyboardEvent` fits). */
export type ShortcutKey = {
	key: string;
	/** The physical key ("Digit1"…): ⌘1–9 read it first, so a layout whose digit keys type other characters (AZERTY) works. */
	code?: string;
	metaKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	defaultPrevented: boolean;
	isComposing?: boolean;
};

/**
 * Which of ⌘1–9 / ⌘/ is this key press, if any? ⌘ (Ctrl elsewhere) alone, no other modifier. Like ⌘K it works while typing
 * in the composer or a field (none of these is a character anyone types), but never during an IME composition, never over a
 * menu or a dialog (`overlayOpen`), never where the screen takes the digits itself (`blocked`: the New group chat form picks
 * bots with ⌘1–6), and never for a key something else already handled. Plain "/" or digits (no ⌘) are never ours.
 */
export function shortcutAction(
	event: ShortcutKey,
	state: { overlayOpen: boolean; blocked?: boolean },
): ShortcutAction | undefined {
	if (event.defaultPrevented || event.isComposing) return undefined;
	if (event.metaKey === event.ctrlKey) return undefined; // neither, or both
	if (event.altKey || event.shiftKey) return undefined;
	if (state.overlayOpen) return undefined;
	if (event.key === "/") return { kind: "help" };
	if (state.blocked) return undefined;
	const physicalDigit = /^Digit([1-9])$/.exec(event.code ?? "")?.[1];
	const typedDigit = /^[1-9]$/.test(event.key) ? event.key : undefined;
	const digit = physicalDigit ?? typedDigit;
	if (digit) return { kind: "bot", index: Number(digit) - 1 };
	return undefined;
}

/**
 * Whether `event` is the browser-pane toggle shortcut: ⌘⌥B on a Mac, Ctrl+Alt+B elsewhere.
 * Checks physical `code === "KeyB"` as well as `key` because macOS Option+B reports `"∫"`.
 */
export function browserPaneShortcut(
	event: ShortcutKey,
	state: { overlayOpen: boolean; workspace: boolean; mac: boolean },
): boolean {
	if (event.defaultPrevented || event.isComposing) return false;
	if (state.overlayOpen || !state.workspace) return false;
	const primary = state.mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
	if (!primary || !event.altKey || event.shiftKey) return false;
	return event.code === "KeyB" || event.key.toLowerCase() === "b";
}

/**
 * The bots ⌘1–9 count, in the order the sidebar shows them: the main bot, the pinned ones, then the rest, each group in the
 * manual order (`position`). Hidden bots are not counted (they sit in the collapsed Hidden group), and group chats are not bots.
 */
export function shortcutBots(
	bots: readonly BotInfo[],
	busyOf: (bot: BotInfo) => boolean = (bot) => bot.busy,
	waiting?: ReadonlySet<string>,
): BotInfo[] {
	const shape = layout(bots, busyOf, waiting);
	return [...(shape.primary ? [shape.primary] : []), ...shape.pinned, ...shape.list];
}

/** What a menu, a dialog or an alert on screen means for the shortcuts: they wait (a native `<dialog>` counts too). */
export const SHORTCUT_OVERLAY_SELECTOR =
	'[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]';
