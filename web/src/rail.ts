// The compact sidebar rail (docs/design.md §3, docs/grok-parity-plan.md §2 P1 and §5 P1b; Grok Bot S5, S32, S33): the
// ⌘B / Ctrl+B toggle, its per-browser memory, and the words an avatar in the rail is announced with. Pure: no React, no DOM.
import type { BotInfo } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";

export const RAIL_KEY = "pibot.rail";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The stored choice: only "rail" means the rail; anything else is the full sidebar. */
export function parseRail(raw: string | null | undefined): boolean {
	return raw === "rail";
}

/** Was the rail on when this browser last looked? */
export function loadRail(store: Store | undefined = defaultStore()): boolean {
	try {
		return parseRail(store?.getItem(RAIL_KEY));
	} catch {
		return false;
	}
}

/** Remember the choice (a blocked store keeps it for this page view only). */
export function saveRail(rail: boolean, store: Store | undefined = defaultStore()): void {
	try {
		store?.setItem(RAIL_KEY, rail ? "rail" : "full");
	} catch {
		// not persisted: the choice still applies to this page view
	}
}

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined; // storage blocked
	}
}

/** The part of a key event the shortcut reads (a real `KeyboardEvent` fits). */
export type RailKey = {
	key: string;
	metaKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	defaultPrevented: boolean;
	isComposing?: boolean;
	target: EventTarget | { tagName?: string; isContentEditable?: boolean } | null;
};

/**
 * Is this key press the rail toggle? ⌘B (Ctrl+B elsewhere). Not while typing in a field or an editor — ⌘B is bold in most of
 * them, and the composer must keep its own keys — not while a menu or a dialog is open (the sidebar is inert behind it),
 * and not with another modifier or a key something else already handled.
 */
export function railShortcut(event: RailKey, state: { overlayOpen: boolean }): boolean {
	if (event.defaultPrevented || event.isComposing) return false;
	if (event.key.toLowerCase() !== "b") return false;
	if (event.metaKey === event.ctrlKey) return false; // neither, or both: not the shortcut
	if (event.altKey || event.shiftKey) return false;
	if (state.overlayOpen) return false;
	const target = event.target as { tagName?: string; isContentEditable?: boolean } | null;
	const tag = target?.tagName?.toUpperCase();
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable)
		return false;
	return true;
}

/** The bot's state in words, for the rail and the tiles (never colour alone). */
export function statusWords(bot: BotInfo, busy: boolean, waiting = false): string {
	if (waiting) return tr("waiting for your OK");
	if (busy) return tr("working");
	if (bot.failed) return tr("didn't finish");
	return tr("ready");
}

/** What a rail avatar is announced with: the name, the state in words, and unread messages when there are some. */
export function railLabel(bot: BotInfo, busy: boolean, unread: boolean, waiting = false): string {
	const parts = [displayName(bot), statusWords(bot, busy, waiting)];
	if (unread) parts.push(tr("new messages"));
	return parts.join(", ");
}
