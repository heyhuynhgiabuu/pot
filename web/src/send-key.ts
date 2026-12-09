// How a message is sent from the composer (docs/share-plan.md slice K; Grok Bot S12): Enter sends and Shift+Enter starts
// a line — the default — or ⌘↵ / Ctrl+Enter sends and Enter starts a line, which is the safer choice for whoever types
// with an IME (Vietnamese: the Enter that ends a word is the input method's, not the user's). One choice per browser,
// kept in localStorage; a missing, blocked or garbled store means the default. Pure: no React, and `navigator` is only
// read when `macBrowser` is called.
import { isMacPlatform } from "./info-pane.ts";

/** "enter": Enter sends (the default). "mod-enter": ⌘↵ / Ctrl+Enter sends, Enter starts a line. */
export type SendKey = "enter" | "mod-enter";

/** The localStorage key of the choice. */
export const SEND_KEY_STORE = "pibot.send-key";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The stored choice: only "mod-enter" changes anything; anything else (nothing stored, junk) is Enter. */
export function parseSendKey(raw: string | null | undefined): SendKey {
	return raw === "mod-enter" ? "mod-enter" : "enter";
}

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined; // storage blocked
	}
}

/**
 * The choice as this browser last made it. Read it where it is used (the composer reads it on every key press), so a
 * change in Settings applies without a reload.
 */
export function loadSendKey(store: Store | undefined = defaultStore()): SendKey {
	try {
		return parseSendKey(store?.getItem(SEND_KEY_STORE));
	} catch {
		return "enter";
	}
}

/** Remember the choice (a blocked store keeps it for this page view only). */
export function saveSendKey(pref: SendKey, store: Store | undefined = defaultStore()): void {
	try {
		store?.setItem(SEND_KEY_STORE, pref);
	} catch {
		// not persisted: the choice still applies to this page view
	}
}

/** The part of a key event the send rule reads (a real `KeyboardEvent` fits). */
export type SendKeyEvent = {
	key: string;
	shiftKey: boolean;
	metaKey: boolean;
	ctrlKey: boolean;
	/** An IME is composing (Vietnamese, CJK): this Enter belongs to it. Required, so a caller cannot drop the guard. */
	isComposing: boolean;
	/** 229 is the Enter Safari fires after `compositionend`, by which time it reports `isComposing` false. Required too. */
	keyCode: number;
};

/**
 * Does this key press send the message? An IME's Enter never does, in either mode, and Shift+Enter always starts a line.
 * With "enter" a plain Enter sends (⌘↵ and Ctrl+↵ send too: that is what Enter did before this setting existed); with
 * "mod-enter" only ⌘↵ (Mac) / Ctrl+↵ sends, and every other Enter is left to the browser, which starts the new line.
 */
export function shouldSend(event: SendKeyEvent, pref: SendKey): boolean {
	if (event.isComposing || event.keyCode === 229) return false;
	if (event.key !== "Enter" || event.shiftKey) return false;
	if (pref === "mod-enter" && !event.metaKey && !event.ctrlKey) return false;
	return true;
}

/** How this platform writes the send chord: "⌘↵" on a Mac, "Ctrl+Enter" elsewhere. */
export function sendKeyLabel(isMac: boolean): string {
	return isMac ? "⌘↵" : "Ctrl+Enter";
}

/**
 * The browser globals this file reads, written out here so the file needs no DOM lib (the root `tsc --noEmit` run has
 * none: it compiles this file from the node tests).
 */
type BrowserGlobals = {
	window?: unknown;
	navigator?: { platform?: string; userAgentData?: { platform?: string } };
};

/**
 * Is this browser on a Mac? Read when called — never at import, so a node test can import this file — from the same
 * platform name the info pane's shortcut uses. A server-side render has no window, and no platform to speak of, so it is
 * false there whatever `navigator` the host happens to carry (node has one, with the host's own platform).
 */
export function macBrowser(): boolean {
	const globals = globalThis as unknown as BrowserGlobals;
	if (globals.window === undefined || globals.navigator === undefined) return false;
	const nav = globals.navigator;
	return isMacPlatform(nav.userAgentData?.platform || nav.platform || "");
}
