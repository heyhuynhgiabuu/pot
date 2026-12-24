// Sidebar logic (docs/design.md §3), pure: which section a bot is in, the sentence under its name, the relative
// time, and the client-side "unread" (a bot finished something while you looked at another one).
import type { BotInfo } from "./api.ts";
import { WAITING_WORDS } from "./approvals.ts";
import { locale, tr, trPlural } from "./i18n.ts";

/** How a bot's row reads: waiting for an OK, working now, did not finish, or neither (`hiddenStatus` counts them). */
export type SectionId = "needs" | "failed" | "working" | "bots";

/** `busy` overrides the server's flag for the bot whose chat is open (it is live, the list is polled). */
export function sectionOf(bot: BotInfo, busy: boolean, waiting = false): SectionId {
	if (waiting) return "needs";
	if (busy) return "working";
	return bot.failed ? "failed" : "bots";
}

/**
 * The bots other than the primary in the sidebar's one order (docs/grok-parity-plan.md §8): ascending `position` (the server's
 * effective order); a bot without one (an older server, a test) follows, by the client's old fallback — pinned by `pinnedAt`,
 * then the unpinned ones in list order (the client has no creation date; the server's own fallback is newest first, and it
 * always sends a position). With positions, the array order of `bots` is never the order: the server sends creation order.
 */
export function orderedBots(bots: readonly BotInfo[]): BotInfo[] {
	const key = (bot: BotInfo, at: number): [number, number, number] =>
		typeof bot.position === "number"
			? [0, bot.position, 0]
			: bot.pinned
				? [1, bot.pinnedAt ?? 0, at]
				: [2, at, 0];
	return bots
		.map((bot, at) => ({ bot, at }))
		.filter(({ bot }) => !bot.primary)
		.map(({ bot, at }) => ({ bot, k: key(bot, at) }))
		.sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2])
		.map(({ bot }) => bot);
}

export type Layout = {
	/** The primary bot: always the first row, never pinned or hidden. */
	primary: BotInfo | undefined;
	/** Pinned bots, in the manual order (`position`). */
	pinned: BotInfo[];
	/** Everything else that is shown, in the manual order: one flat list, no status sections. */
	list: BotInfo[];
	/** Hidden from the sidebar: listed in the collapsed "Hidden" group at the bottom. */
	hidden: BotInfo[];
};

/**
 * The sidebar top to bottom (docs/design.md §3): the main bot, Pinned, the list, Hidden. The order inside each group is the
 * server's `position`; what a bot is doing shows in its row (dot and sentence), it never moves the row. `busyOf` and
 * `waiting` are accepted so every caller reads the same shape, but they no longer decide any order.
 */
export function layout(
	bots: readonly BotInfo[],
	_busyOf: (bot: BotInfo) => boolean = (bot) => bot.busy,
	_waiting?: ReadonlySet<string>,
): Layout {
	const primary = bots.find((bot) => bot.primary);
	const others = orderedBots(bots);
	return {
		primary,
		pinned: others.filter((bot) => bot.pinned && !bot.hidden),
		list: others.filter((bot) => !bot.hidden && !bot.pinned),
		hidden: others.filter((bot) => bot.hidden),
	};
}

/** The two moves a bot's menu may offer: the target for `PATCH { before, pinned }`, or undefined when there is no such move. */
export type Moves = {
	back?: { before: string; pinned: boolean };
	forward?: { before: string | null; pinned: boolean };
};

/**
 * Which moves the bot has in its own group (Pinned or the list), from the order the user sees now. `back` = in front of the
 * neighbour above/left; `forward` = in front of the bot after the neighbour below/right, `null` when that neighbour is last
 * (the end of the group). No move across groups (that stays Pin / Unpin), none for the primary or a hidden bot.
 */
export function movesOf(shape: Layout, slug: string): Moves {
	for (const [group, pinned] of [
		[shape.pinned, true],
		[shape.list, false],
	] as const) {
		const at = group.findIndex((bot) => bot.slug === slug);
		if (at < 0) continue;
		const above = group[at - 1];
		const below = group[at + 1];
		return {
			...(above ? { back: { before: above.slug, pinned } } : {}),
			...(below ? { forward: { before: group[at + 2]?.slug ?? null, pinned } } : {}),
		};
	}
	return {};
}

/**
 * The list after moving `slug` in front of `before` (`null` = the end of its group), as the server will have it: positions
 * renumbered 0… over the non-primary bots. Array order is kept (it is creation order); only `position` changes. `pinned`
 * (a drag that crosses groups) also puts the bot in that group: `null` ends THAT group, not the one it was in.
 */
export function withMove(
	bots: readonly BotInfo[],
	slug: string,
	before: string | null,
	pinned?: boolean,
): BotInfo[] {
	const order = orderedBots(bots);
	const found = order.find((bot) => bot.slug === slug);
	if (!found) return [...bots];
	const crossing = pinned !== undefined && pinned !== Boolean(found.pinned);
	const mover: BotInfo = crossing
		? { ...found, pinned, pinnedAt: pinned ? (found.pinnedAt ?? Date.now()) : null }
		: found;
	const rest = order.filter((bot) => bot !== found);
	let at = before === null ? -1 : rest.findIndex((bot) => bot.slug === before);
	if (at < 0) {
		const last = rest.findLastIndex(
			(bot) => !bot.hidden && Boolean(bot.pinned) === Boolean(mover.pinned),
		);
		at = last + 1;
	}
	rest.splice(at, 0, mover);
	const positions = new Map(rest.map((bot, index) => [bot.slug, index]));
	return bots.map((bot) =>
		bot.slug === slug
			? { ...mover, position: positions.get(slug) }
			: positions.has(bot.slug)
				? { ...bot, position: positions.get(bot.slug) }
				: bot,
	);
}

/** `position` of every bot that has one: what the optimistic override keeps over a poll that was fetched before the move. */
export function positionsOf(bots: readonly BotInfo[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const bot of bots) if (typeof bot.position === "number") map.set(bot.slug, bot.position);
	return map;
}

/** `bots` with the positions in `override` applied (a bot not in it, or without one, is left alone). */
export function withPositions(bots: BotInfo[], override: ReadonlyMap<string, number>): BotInfo[] {
	return bots.map((bot) => {
		const position = override.get(bot.slug);
		return position === undefined || bot.position === position ? bot : { ...bot, position };
	});
}

/** What the collapsed Hidden group tells about the bots in it: how many wait for an OK, work now, or did not finish. */
export function hiddenStatus(
	hidden: readonly BotInfo[],
	busyOf: (bot: BotInfo) => boolean = (bot) => bot.busy,
	waiting: ReadonlySet<string> = new Set<string>(),
): { waiting: number; working: number; failed: number; text: string } {
	let waitingCount = 0;
	let working = 0;
	let failed = 0;
	for (const bot of hidden) {
		if (waiting.has(bot.slug)) waitingCount++;
		const section = sectionOf(bot, busyOf(bot), waiting.has(bot.slug));
		if (section === "working") working++;
		else if (section === "failed") failed++;
	}
	const parts: string[] = [];
	if (waitingCount > 0) parts.push(tr("waiting for your OK"));
	if (failed > 0) parts.push(trPlural(failed, "{n} needs attention", "{n} need attention"));
	if (working > 0) parts.push(tr("{n} working", { n: working }));
	return { waiting: waitingCount, working, failed, text: parts.join(", ") };
}

/** After Pin / Unpin / Hide / Show: what takes the focus in the bot's new place. */
export function focusAfterChange(
	slug: string,
	shape: Layout,
	hiddenOpen: boolean,
): "row" | "hidden-summary" | "none" {
	if (shape.hidden.some((bot) => bot.slug === slug)) return hiddenOpen ? "row" : "hidden-summary";
	if (shape.pinned.some((bot) => bot.slug === slug)) return "row";
	return shape.list.some((bot) => bot.slug === slug) ? "row" : "none";
}

/**
 * Does a scroll on `target` close the open menu? Only when the menu's opener scrolls with it (the sidebar list) or the whole
 * page moves; the chat scrolling by itself (streaming answers) must not. (`scroll` events do not bubble: the listener
 * is a capturing one on the document and sees every scroll.)
 */
export function scrollClosesMenu(
	target: { nodeType?: number; contains?: (node: never) => boolean } | null,
	opener: object | undefined,
): boolean {
	if (!target) return false;
	if (target.nodeType === 9) return true; // the document: the page itself scrolled
	return (
		opener !== undefined &&
		typeof target.contains === "function" &&
		target.contains(opener as never)
	);
}

/** Where a row sits, which decides its menu. */
export type RowGroup = "primary" | "pinned" | "shown" | "hidden";

export type MenuAction =
	| "rename"
	| "settings"
	| "pin"
	| "unpin"
	| "hide"
	| "show"
	/** P4: move the bot one place back / forward in its own group (Move up / down; Move left / right for a pinned tile). */
	| "move-back"
	| "move-forward"
	/** P2 (S27): show the unread indicator again; cleared when the chat is opened. */
	| "unread"
	| "delete"
	/** The main bot's menu: hand the main-bot role to another bot (ReplacePrimary.tsx). */
	| "replace"
	| "usage"
	| "install"
	| "logout"
	| "members"
	/** The composer's "+" menu (docs/attach-files-plan.md): open the file picker. */
	| "attach"
	/** A library file's "…" menu (docs/info-pane-plan.md slice 9): download the file. */
	| "download"
	/** The chat header's Share menu (docs/share-plan.md slice S6): one item before a link exists. */
	| "share-create"
	/** …and the three after: the published copy's details, a re-stage, and turning the link off. */
	| "share-details"
	| "share-update"
	| "share-delete";
/** The icons a menu item can carry (names in icons.tsx; declared here because this file is pure and has no JSX). */
export type MenuIcon = "usage" | "settings" | "logout" | "pin" | "install";
export type MenuItem = {
	action: MenuAction;
	label: string;
	/** A thin-line icon before the label (the account menu has them, the bot menu does not). */
	icon?: MenuIcon;
	/** A quiet line under the label (the Share menu's "Share a template link", slice S6). */
	hint?: string;
	/** Drawn in the danger colour. */
	danger?: boolean;
	/** A line above it. */
	separated?: boolean;
	/** Shown but not usable now (`reason` says why, in plain words). */
	disabled?: boolean;
	reason?: string;
};

/**
 * The items of a bot's menu, in order. Every bot has Rename and Settings… (its page in Settings); the main bot is always
 * on top, so it has nothing else but "Replace with a different bot" (last). Pinned and hidden are one choice each: a hidden bot offers Show in sidebar (not Pin).
 * `moves` (`movesOf`) adds Move up / Move down after Pin / Unpin — only the ones that exist; the main bot and hidden bots never have them.
 * Delete is last, apart, and unusable while the bot works (the server would refuse it).
 */
export function menuItems(
	group: RowGroup,
	name: string,
	working: boolean,
	markable = false,
	moves: Moves = {},
): MenuItem[] {
	const rename: MenuItem = { action: "rename", label: tr("Rename") };
	const settings: MenuItem = { action: "settings", label: tr("Settings…") };
	// P2 (S27): "Mark as unread" follows Settings…; `markable` is false for the chat that is open (it is being read).
	const unread: MenuItem[] = markable ? [{ action: "unread", label: tr("Mark as unread") }] : [];
	if (group === "primary")
		return [
			rename,
			settings,
			...unread,
			{ action: "replace", label: tr("Replace with a different bot") },
		];
	const remove: MenuItem = {
		action: "delete",
		label: tr("Delete"),
		danger: true,
		separated: true,
		...(working ? { disabled: true, reason: tr("Stop {name} first.", { name }) } : {}),
	};
	if (group === "hidden")
		return [rename, settings, ...unread, { action: "show", label: tr("Show in sidebar") }, remove];
	// P4: Move up / Move down (Move left / Move right for a tile) follow Pin / Unpin; only the moves inside the group exist.
	const [backLabel, forwardLabel] =
		group === "pinned" ? [tr("Move left"), tr("Move right")] : [tr("Move up"), tr("Move down")];
	return [
		rename,
		settings,
		...unread,
		group === "pinned"
			? { action: "unpin", label: tr("Unpin") }
			: { action: "pin", label: tr("Pin") },
		...(moves.back ? [{ action: "move-back" as const, label: backLabel }] : []),
		...(moves.forward ? [{ action: "move-forward" as const, label: forwardLabel }] : []),
		{ action: "hide", label: tr("Hide from sidebar") },
		remove,
	];
}

/**
 * The items of a group chat's menu: Rename, Members, then Delete, last and apart. No Pin or Hide.
 */
export function roomMenuItems(): MenuItem[] {
	return [
		{ action: "rename", label: tr("Rename") },
		{ action: "members", label: tr("Members") },
		{ action: "delete", label: tr("Delete"), danger: true, separated: true },
	];
}

/** Account menu actions (Grok Bot S34), with a current-week usage summary when loaded. */
export function accountItems(usage = tr("Loading…")): MenuItem[] {
	return [
		{ action: "usage", label: tr("Usage this week"), hint: usage, icon: "usage" },
		{ action: "settings", label: tr("Settings"), icon: "settings" },
		{ action: "install", label: tr("Install app"), icon: "install" },
		{ action: "logout", label: tr("Log out"), icon: "logout", separated: true },
	];
}

/**
 * The one plain sentence under the name: never the role, never the slug. What is happening now wins over what will
 * happen: working, then a run that did not finish, then the next routine run ("Next run tomorrow at 7:00"), then the
 * start of the last answer, then "Say hello".
 */
export function rowSentence(bot: BotInfo, busy: boolean, waiting = false): string {
	if (waiting) return tr(WAITING_WORDS);
	if (busy) return tr("Working…");
	if (bot.failed) return tr("Couldn't finish the last task");
	if (bot.nextRun) return tr("Next run {when}", { when: bot.nextRun });
	return bot.preview.trim() || tr("Say hello");
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAYS_VI = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
export const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/** "now", "12m", "3h", "Mon" (within a week), else "Nov 3". Local time. */
export function relativeTime(at: number, now: number): string {
	const ms = now - at;
	if (!Number.isFinite(ms) || ms < 60_000) return tr("now");
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return tr("{n}m", { n: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return tr("{n}h", { n: hours });
	const date = new Date(at);
	if (hours < 24 * 7) {
		return locale() === "vi" ? (WEEKDAYS_VI[date.getDay()] ?? "") : (WEEKDAYS[date.getDay()] ?? "");
	}
	if (locale() === "vi") return `${date.getDate()}/${date.getMonth() + 1}`;
	return `${MONTHS[date.getMonth()] ?? ""} ${date.getDate()}`;
}

// ───────────────────────────── unread (localStorage last-seen per bot) ─────────────────────────────

export const SEEN_KEY = "pibot.seen";
export type Seen = Record<string, number>;
type Store = Pick<Storage, "getItem" | "setItem">;

/** `{ slug: lastActivityAt }` from storage; anything garbled is an empty record. */
export function parseSeen(raw: string | null | undefined): Seen {
	if (!raw) return Object.create(null);
	try {
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object" || Array.isArray(value)) return Object.create(null);
		const seen: Seen = Object.create(null);
		for (const [slug, at] of Object.entries(value)) {
			if (typeof at === "number" && Number.isFinite(at)) seen[slug] = at;
		}
		return seen;
	} catch {
		return Object.create(null);
	}
}

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined;
	}
}

export function loadSeen(store: Store | undefined = defaultStore()): Seen {
	try {
		return parseSeen(store?.getItem(SEEN_KEY));
	} catch {
		return Object.create(null);
	}
}

export function saveSeen(seen: Seen, store: Store | undefined = defaultStore()): void {
	try {
		store?.setItem(SEEN_KEY, JSON.stringify(seen));
	} catch {
		// not persisted: unread dots still work for this page view
	}
}

/**
 * The record after looking at `bots`: the open bot is seen up to its newest message; a bot never seen before starts
 * as seen (nothing is "unread" the first time the list appears). Returns `seen` itself when nothing changed.
 */
export function markSeen(seen: Seen, bots: readonly BotInfo[], selected: string | undefined): Seen {
	let next: Seen | undefined;
	for (const bot of bots) {
		if (seen[bot.slug] === undefined || bot.slug === selected) {
			if (seen[bot.slug] !== bot.lastActivityAt) {
				next ??= Object.assign(Object.create(null) as Seen, seen);
				next[bot.slug] = bot.lastActivityAt;
			}
		}
	}
	return next ?? seen;
}

/** Finished something newer than what was last seen, while not looking at it and not running (server-authoritative when seenEntryId exists). */
export function isUnread(
	bot: BotInfo,
	seen: Seen,
	selected: string | undefined,
	busy: boolean,
): boolean {
	if (busy || bot.slug === selected) return false;
	if (bot.markedUnread) return true;
	if (bot.seenEntryId !== undefined && bot.seenEntryId !== null) {
		return (bot.lastActivityEntryId ?? 0) > bot.seenEntryId;
	}
	const at = seen[bot.slug];
	return at !== undefined && bot.lastActivityAt > at;
}
