// The info pane's pure rules (docs/info-pane-plan.md; Grok Bot's right column): whether it is open (one per-browser
// choice, not per bot, not in the URL), the ⌘⇧I (Mac) / Ctrl+Alt+I toggle, which layout a screen width gets, and the Suggested
// group (its starter sentence and its remembered Hide). No React, no DOM.
import type { RailKey } from "./rail.ts";

export const INFO_PANE_KEY = "pibot.infopane";

/** ≥1024px: the pane is a column beside the chat. Narrower: it overlays the chat as a dialog (below 768px, a full-screen sheet). */
export const INFO_WIDE_QUERY = "(min-width: 1024px)";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The stored choice: only "open" means open; anything else (nothing stored, junk) is closed. */
export function parseInfoPane(raw: string | null | undefined): boolean {
	return raw === "open";
}

/** Was the pane open when this browser last looked? */
export function loadInfoPane(store: Store | undefined = defaultStore()): boolean {
	try {
		return parseInfoPane(store?.getItem(INFO_PANE_KEY));
	} catch {
		return false;
	}
}

/** Remember the choice (a blocked store keeps it for this page view only). */
export function saveInfoPane(open: boolean, store: Store | undefined = defaultStore()): void {
	try {
		store?.setItem(INFO_PANE_KEY, open ? "open" : "closed");
	} catch {
		// not persisted: the choice still applies to this page view
	}
}

export const SUGGESTED_KEY = "pibot.infopane.suggested";

/** What "Create a routine" puts in the composer: a sentence the user finishes (there is no HTTP way to create one, the bot does). */
export const ROUTINE_STARTER = "Create a routine: every weekday at 8:00, ";

/** The stored choice: only "hidden" hides the Suggested group; anything else shows it. */
export function parseSuggestedHidden(raw: string | null | undefined): boolean {
	return raw === "hidden";
}

/** Did the user hide the Suggested group (one choice for every bot, per browser)? */
export function loadSuggestedHidden(store: Store | undefined = defaultStore()): boolean {
	try {
		return parseSuggestedHidden(store?.getItem(SUGGESTED_KEY));
	} catch {
		return false;
	}
}

/** Remember that the Suggested group is hidden (a blocked store keeps it for this page view only). There is no way back yet. */
export function saveSuggestedHidden(store: Store | undefined = defaultStore()): void {
	try {
		store?.setItem(SUGGESTED_KEY, "hidden");
	} catch {
		// not persisted: it stays hidden for this page view
	}
}

/** The composer's text after "Create a routine": the starter in an empty composer; a draft being typed is never replaced. */
export function fillDraft(draft: string, starter: string): string {
	return draft.trim() === "" ? starter : draft;
}

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined; // storage blocked
	}
}

/** Is this `navigator.platform` (or `userAgentData.platform`) a Mac? Decides which toggle chord is ours. */
export function isMacPlatform(platform: string | undefined): boolean {
	return /^mac/i.test(platform ?? "");
}

/** The part of a key event the toggle reads (a real `KeyboardEvent` fits). */
export type InfoPaneKey = RailKey & { repeat?: boolean };

/**
 * Is this key press the pane toggle? ⌘⇧I on a Mac, Ctrl+Alt+I everywhere else — never Ctrl+Shift+I, which opens DevTools in
 * Chrome and Firefox on Windows and Linux (pi-bot runs in a browser tab). Unlike ⌘B it is allowed while typing: it is not a
 * character anyone types, and the composer is where the focus usually is. Not while a menu or a dialog is open (Settings,
 * the palette, New bot: `overlayOpen`), not with no chat or group chat on screen (`workspace`: the empty state and the New
 * group chat form have no pane, so it would flip a saved choice nobody sees), not while the key is held down (`repeat`
 * would flicker it), not with another modifier or a key something else already handled.
 */
export function infoPaneShortcut(
	event: InfoPaneKey,
	state: { overlayOpen: boolean; workspace: boolean; mac: boolean },
): boolean {
	if (event.defaultPrevented || event.isComposing || event.repeat) return false;
	if (event.key.toLowerCase() !== "i") return false;
	const chord = state.mac
		? event.metaKey && !event.ctrlKey && event.shiftKey && !event.altKey
		: event.ctrlKey && !event.metaKey && event.altKey && !event.shiftKey;
	return chord && state.workspace && !state.overlayOpen;
}

/** What is on top of the pane (or of the chat): a menu, another dialog (Settings, the palette, New bot… — native `<dialog>`s, `dialog[open]`) or an alert dialog. The pane itself is a dialog on a narrow screen and an `<aside>`, so it does not count. */
export const INFO_OVERLAY_SELECTOR =
	'[role="menu"], [role="dialog"]:not(#info-pane), [role="alertdialog"], dialog[open]';

/** What Esc does for the pane: close it, unless something is on top of it (a menu takes Esc first) or something already handled the key. */
export function infoPaneEscape(
	event: { key: string; defaultPrevented: boolean; isComposing?: boolean },
	state: { overlayOpen: boolean },
): boolean {
	return (
		event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !state.overlayOpen
	);
}

/**
 * Should the pane take the focus now? When it is a modal dialog (narrow screen) and the focus is outside it — it was
 * restored open on a narrow window, or a resize made it modal — its Tab trap and Esc would never see a key. Not when the focus
 * is already inside it, or something else is on top (Settings, the palette).
 */
export function infoPaneTakesFocus(state: {
	wide: boolean;
	focusInside: boolean;
	overlayOpen: boolean;
}): boolean {
	return !state.wide && !state.focusInside && !state.overlayOpen;
}
