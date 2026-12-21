// The ⌘K palette (docs/design.md §3, docs/grok-parity-plan.md §4 decision 5, §5 P1c; Grok Bot S7/S38): the rows it offers —
// every bot, then the actions — the accent- and case-insensitive filter, the shortcut, and the keys of the list.
// Pure: no React, no DOM.
import type { BotInfo, SearchMessageHit } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { memberLine, type RoomInfo, type RoomMember, sortRooms } from "./rooms.ts";
import type { SettingsPlace } from "./settings.ts";
import { layout, rowSentence } from "./sidebar.ts";

/**
 * What an action row does: open the New bot dialog, open the New group chat dialog, show the open group chat's Members, or
 * go to a Settings page (a bot's own page included).
 */
export type PaletteAction =
	| { kind: "new-bot" }
	| { kind: "new-room" }
	| { kind: "room-members" }
	| { kind: "shortcuts" }
	| { kind: "settings"; place: SettingsPlace };

/** The group chats the palette offers, and which one is open (its Members action shows only then). */
export type PaletteRooms = { rooms: readonly RoomInfo[]; open: string | undefined };

/** One row of the palette: a bot or a group chat to open, or an action to run. */
export type PaletteItem =
	| {
			kind: "bot";
			slug: string;
			name: string;
			role: string;
			/** The bot's row sentence (what it is doing, or the start of its last answer). */
			sentence: string;
			/** Hidden from the sidebar: the row says so, since the palette still offers it. */
			hidden: boolean;
	  }
	/** A group chat (G1): the sub-line is its member names joined; the filter reads the title and every member name. */
	| {
			kind: "room";
			id: string;
			title: string;
			members: RoomMember[];
			/** "Scout, Pi Bot". */
			line: string;
	  }
	| {
			kind: "message";
			hit: SearchMessageHit;
	  }
	| {
			kind: "action";
			label: string;
			icon:
				| "plus"
				| "settings"
				| "monitor"
				| "shield"
				| "lock"
				| "usage"
				| "sparkle"
				| "bot"
				| "users"
				| "info";
			action: PaletteAction;
			/** A quiet word after the label ("Current chat" on Members). */
			tag?: string;
	  };

/** State machine for the debounced `GET /api/search` call inside `CommandPalette`. */
export type MessageSearchState =
	| { status: "idle" }
	| { status: "loading"; query: string }
	| { status: "done"; query: string; results: SearchMessageHit[] }
	| { status: "error"; query: string };

/**
 * Next message-search state after the input changes. Leaves `current` untouched when trimming produces the same
 * query string so typing a trailing or leading space never resets a settled query to a stuck `"loading"` state.
 */
export function nextMessageSearchState(
	current: MessageSearchState,
	prevQuery: string,
	nextQuery: string,
	enabled: boolean,
): MessageSearchState {
	const trimmed = nextQuery.trim();
	if (!enabled || trimmed.length < 2) return { status: "idle" };
	if (trimmed === prevQuery.trim()) return current;
	return { status: "loading", query: trimmed };
}

/** A titled group of rows; the title is drawn but is not a row (the arrow keys skip it). */
export type PaletteGroup = {
	id: "bots" | "messages" | "actions";
	label: string;
	items: PaletteItem[];
};

/**
 * `text` folded for matching: lower case, without accents (Vietnamese included: "Đ" is "d", "ộ" is "o"), so "khoi" finds
 * "Khôi" and "cafe" finds "Café".
 */
export function fold(text: string): string {
	return text
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/đ/g, "d");
}

/** The To: dropdown's filter (new group chat): the folded name or slug contains the folded query. */
export function pickMatches(bot: { name: string; slug: string }, query: string): boolean {
	const needle = fold(query.trim());
	if (!needle) return true;
	return fold(bot.name).includes(needle) || fold(bot.slug).includes(needle);
}

/**
 * The bots in the sidebar's order: the main bot, the pinned ones, the rest, then
 * the hidden ones (a hidden bot is still in the palette).
 */
export function paletteBots(
	bots: readonly BotInfo[],
	busyOf: (bot: BotInfo) => boolean = (bot) => bot.busy,
): BotInfo[] {
	const shape = layout(bots, busyOf);
	return [
		...(shape.primary ? [shape.primary] : []),
		...shape.pinned,
		...shape.list,
		...shape.hidden,
	];
}

/**
 * The action rows, in order: New bot, then (with group chats) New group chat and, while one is open, Members, then Settings,
 * each Settings page by name, then each bot's own Settings page.
 */
export function paletteActions(bots: readonly BotInfo[], rooms?: PaletteRooms): PaletteItem[] {
	const rows: PaletteItem[] = [
		{ kind: "action", label: tr("New bot"), icon: "plus", action: { kind: "new-bot" } },
		...(rooms
			? ([
					{
						kind: "action",
						label: tr("New group chat"),
						icon: "users",
						action: { kind: "new-room" },
					},
					...(rooms.open !== undefined
						? [
								{
									kind: "action",
									label: tr("Members"),
									icon: "users",
									action: { kind: "room-members" },
									tag: tr("Current chat"),
								},
							]
						: []),
				] as PaletteItem[])
			: []),
		{
			kind: "action",
			label: tr("Settings"),
			icon: "settings",
			action: { kind: "settings", place: { page: "index" } },
		},
		{
			kind: "action",
			label: tr("General"),
			icon: "settings",
			action: { kind: "settings", place: { page: "general" } },
		},
		{
			kind: "action",
			label: tr("Computer"),
			icon: "monitor",
			action: { kind: "settings", place: { page: "computer" } },
		},
		{
			kind: "action",
			label: tr("Permissions"),
			icon: "shield",
			action: { kind: "settings", place: { page: "permissions" } },
		},
		{
			kind: "action",
			label: tr("Vault"),
			icon: "lock",
			action: { kind: "settings", place: { page: "vault" } },
		},
		{
			kind: "action",
			label: tr("Usage"),
			icon: "usage",
			action: { kind: "settings", place: { page: "usage" } },
		},
		{
			kind: "action",
			label: tr("AI accounts"),
			icon: "sparkle",
			action: { kind: "settings", place: { page: "models" } },
		},
		// P2 (S2/S7): the Keyboard shortcuts dialog (⌘/).
		{
			kind: "action",
			label: tr("Keyboard shortcuts"),
			icon: "info",
			action: { kind: "shortcuts" },
		},
	];
	for (const bot of paletteBots(bots))
		rows.push({
			kind: "action",
			label: tr("{name} settings", { name: displayName(bot) }),
			icon: "bot",
			action: { kind: "settings", place: { page: "bot", slug: bot.slug } },
		});
	return rows;
}

/** What a row is matched on: a bot's name, a group chat's title and every member's name, an action's label. */
function searchTexts(item: PaletteItem): string[] {
	if (item.kind === "bot") return [item.name];
	if (item.kind === "room") return [item.title, ...item.members.map((member) => member.name)];
	if (item.kind === "message") return [item.hit.targetName, item.hit.snippet];
	return [item.label];
}

/** The group chats as rows, newest first (the sidebar's order). */
function roomRows(rooms: readonly RoomInfo[]): PaletteItem[] {
	return sortRooms(rooms).map((room) => ({
		kind: "room",
		id: room.id,
		title: room.title,
		members: room.members,
		line: memberLine(room),
	}));
}

/**
 * The groups for `query`: the bots whose name contains it (and, with `rooms`, the group chats whose title or any member's
 * name does — first, as in the sidebar), then the actions whose label does, each group in its own order. The match ignores
 * case and accents; an empty query keeps everything; a group with no match is left out. Without `rooms` the result is the
 * bots' and the old actions' alone.
 */
export function paletteGroups(
	bots: readonly BotInfo[],
	query: string,
	busyOf: (bot: BotInfo) => boolean = (bot) => bot.busy,
	rooms?: PaletteRooms,
): PaletteGroup[] {
	const needle = fold(query.trim());
	const matches = (item: PaletteItem): boolean =>
		needle === "" || searchTexts(item).some((text) => fold(text).includes(needle));
	const botRows: PaletteItem[] = paletteBots(bots, busyOf).map((bot) => ({
		kind: "bot",
		slug: bot.slug,
		name: displayName(bot),
		role: bot.role,
		sentence: rowSentence(bot, busyOf(bot)),
		hidden: bot.hidden,
	}));
	const groups: PaletteGroup[] = [
		{
			id: "bots",
			label: tr("Bots"),
			items: [...(rooms ? roomRows(rooms.rooms) : []), ...botRows].filter(matches),
		},
		{ id: "actions", label: tr("Actions"), items: paletteActions(bots, rooms).filter(matches) },
	];
	return groups.filter((group) => group.items.length > 0);
}

/**
 * Every row of `groups` in the order the arrow keys walk them: the group labels are skipped, so the first row of the first
 * group is row 0 whatever the groups are.
 */
export function paletteOptions(groups: readonly PaletteGroup[]): PaletteItem[] {
	return groups.flatMap((group) => group.items);
}

/** What a key press does in the open palette. */
export type PaletteKeyAction =
	{ kind: "move"; active: number } | { kind: "choose" } | { kind: "close" };

/**
 * The action of `key` with row `active` active among `count` rows: ↑/↓ move one row and stop at the ends, Home/End jump to
 * the first and the last row of both groups, Enter runs the active row, Esc closes. Undefined: not ours.
 */
export function paletteKey(
	key: string,
	active: number,
	count: number,
): PaletteKeyAction | undefined {
	if (count <= 0) return key === "Escape" ? { kind: "close" } : undefined;
	const last = count - 1;
	const here = Math.min(Math.max(active, 0), last);
	switch (key) {
		case "ArrowDown":
			return { kind: "move", active: Math.min(here + 1, last) };
		case "ArrowUp":
			return { kind: "move", active: Math.max(here - 1, 0) };
		case "Home":
			return { kind: "move", active: 0 };
		case "End":
			return { kind: "move", active: last };
		case "Enter":
			return { kind: "choose" };
		case "Escape":
			return { kind: "close" };
		default:
			return undefined;
	}
}

/** The part of a key event the shortcut reads (a real `KeyboardEvent` fits). */
export type PaletteKey = {
	key: string;
	metaKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	defaultPrevented: boolean;
	isComposing?: boolean;
};

/**
 * Is this key press the palette? ⌘K (Ctrl+K elsewhere), from anywhere — typing in the composer included, since ⌘K is not a
 * character anyone types there. Not while a menu or another dialog is open (the palette never stacks on one), and not with
 * another modifier or a key something else already handled. ⌘, is Settings' own key: this one only reads K.
 */
export function paletteShortcut(event: PaletteKey, state: { overlayOpen: boolean }): boolean {
	if (event.defaultPrevented || event.isComposing) return false;
	if (event.key.toLowerCase() !== "k") return false;
	if (event.metaKey === event.ctrlKey) return false; // neither, or both: not the shortcut
	if (event.altKey || event.shiftKey) return false;
	return !state.overlayOpen;
}
