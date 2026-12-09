// Settings page logic (docs/settings-design.md), pure: where the user is (hash URLs), the bots in the nav's order,
// the two keyboard shortcuts (⌘, opens, Esc leaves). No React, no DOM.
import type { BotInfo } from "./api.ts";
import { orderedBots } from "./sidebar.ts";

/** A page of Settings. `index` is `#/settings` alone: the nav on a narrow screen, General on a wide one. */
export type SettingsPlace =
	| { page: "index" }
	| { page: "general" }
	| { page: "computer" }
	| { page: "permissions" }
	| { page: "usage" }
	| { page: "vault" }
	| { page: "skills"; bot?: string; skill?: string }
	| { page: "models" }
	| { page: "bot"; slug: string };

/** Where the user is: the chat that was open, the Needs you inbox (issue 29), or a Settings page. */
export type Place = { page: "chat" } | { page: "inbox" } | SettingsPlace;

/** Below this width the nav is the first screen and a page opens full width (app.css has the same number). */
export const NARROW_QUERY = "(max-width: 767px)";

const ROOT = "/settings";

/** The location hash of a place: `""` for the chat, else `#/settings/general`, `#/settings/bots/<slug>`, … */
export function formatPlace(place: Place): string {
	switch (place.page) {
		case "chat":
			return "";
		case "inbox":
			return "#/inbox";
		case "index":
			return `#${ROOT}`;
		case "bot":
			return `#${ROOT}/bots/${encodeURIComponent(place.slug)}`;
		case "skills":
			if (place.skill) {
				const scope = place.bot && place.bot !== "" ? place.bot : "shared";
				return `#${ROOT}/skills/${encodeURIComponent(scope)}/${encodeURIComponent(place.skill)}`;
			}
			return `#${ROOT}/skills`;
		default:
			return `#${ROOT}/${place.page}`;
	}
}

/** The place a location hash names. Anything that is not a settings URL is the chat; a settings URL nobody knows is the index. */
export function parsePlace(hash: string): Place {
	const path = hash.replace(/^#/, "");
	if (path === "/inbox") return { page: "inbox" };
	if (path !== ROOT && !path.startsWith(`${ROOT}/`)) return { page: "chat" };
	const parts = path
		.slice(ROOT.length)
		.split("/")
		.filter((part) => part !== "");
	const [first, second, ...rest] = parts;
	if (
		parts.length === 1 &&
		(first === "general" ||
			first === "computer" ||
			first === "permissions" ||
			first === "usage" ||
			first === "vault" ||
			first === "skills" ||
			first === "models")
	)
		return { page: first };
	if (first === "skills" && second !== undefined && rest.length === 1) {
		try {
			const bot = decodeURIComponent(second);
			const skill = decodeURIComponent(rest[0] ?? "");
			if (bot !== "" && skill !== "") return { page: "skills", bot, skill };
		} catch {
			// a malformed escape is not a skill link: the index
		}
	}
	if (first === "bots" && second !== undefined && rest.length === 0) {
		try {
			const slug = decodeURIComponent(second);
			if (slug !== "") return { page: "bot", slug };
		} catch {
			// a malformed escape is not a bot: the index
		}
	}
	return { page: "index" };
}

/** True for any Settings page (not the chat, not the inbox). */
export function inSettings(place: Place): place is SettingsPlace {
	return place.page !== "chat" && place.page !== "inbox";
}

/** The same place? (formatted hashes are equal) */
export function samePlace(a: Place, b: Place): boolean {
	return formatPlace(a) === formatPlace(b);
}

/**
 * The nav's bots: the main bot first, then the pinned ones, then every other bot (hidden ones too: a hidden bot still has a
 * page), each in the sidebar's manual order (`position`).
 */
export function navBots(bots: readonly BotInfo[]): BotInfo[] {
	const primary = bots.filter((bot) => bot.primary);
	const others = orderedBots(bots);
	const isPinned = (bot: BotInfo): boolean => bot.pinned && !bot.hidden;
	return [...primary, ...others.filter(isPinned), ...others.filter((bot) => !isPinned(bot))];
}

/** The part of a key event the shortcuts read (a real `KeyboardEvent` fits). */
export type KeyLike = {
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
 * What a key press means for Settings: `open` for ⌘, (Ctrl+, elsewhere) from the chat; `leave` for Esc on a Settings page.
 * Esc does nothing while a dialog or menu is open (it closes that first), while typing in a field (it would throw the text
 * away) or when something else already handled it.
 */
export function settingsShortcut(
	event: KeyLike,
	state: { inSettings: boolean; overlayOpen: boolean },
): "open" | "leave" | undefined {
	if (event.defaultPrevented || event.isComposing) return undefined;
	if (event.key === "," && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey)
		return state.inSettings || state.overlayOpen ? undefined : "open";
	if (event.key !== "Escape" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
		return undefined;
	if (!state.inSettings || state.overlayOpen) return undefined;
	const target = event.target as { tagName?: string; isContentEditable?: boolean } | null;
	const tag = target?.tagName?.toUpperCase();
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable)
		return undefined;
	return "leave";
}
