// The sidebar (docs/pot-ui-redesign.md §3): expanded header shows "Pot" wordmark + Search (⌘K) + "+" (New bot); the
// horizontal π Dock holds the main bot (Playful π Walker) | 1px divider | pinned sub-bots; below sit Groups, More bots,
// and a collapsed Hidden (N) group. Each row has an inline flex title row (name + timestamp/unread dot) and a hover "⋯"
// button; Dock slots expose a hover corner "⋯" and right-click/long-press. Right-edge resize handle includes a hover-only
// edge pill (‹ / ›) to toggle Compact Rail; the rail starts directly with Playful π Walker (SidebarFoot.tsx at bottom).
import {
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent as ReactPointerEvent,
	type TouchEvent as ReactTouchEvent,
	type RefObject,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	ApiError,
	api,
	type BotInfo,
	type DeskItem,
	type NeedsYouItem,
	type RunningNow as RunningData,
	type RunningTask,
	UnauthorizedError,
} from "./api.ts";
import { displayName } from "./avatar.ts";
import { watchGaze } from "./avatar-gaze.ts";
import { BotMenuPortal } from "./BotMenu.tsx";
import type { ConnectedAppIcon } from "./connected-app-icons.ts";
import { DeskSection } from "./DeskSection.tsx";
import { tr, trPlural } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { announceRise } from "./inbox.ts";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { NeedsYouSection } from "./NeedsYouSection.tsx";
import { StackedAvatar } from "./RoomStack.tsx";
import { RunningNow } from "./RunningNow.tsx";
import { railLabel, statusWords } from "./rail.ts";
import {
	isRoomUnread,
	memberBusy,
	type RoomInfo,
	roleOf,
	roomKey,
	roomRailLabel,
	roomSentence,
	sortRooms,
	workingMembers,
} from "./rooms.ts";
import { runningTotal } from "./running.ts";
import { SidebarFoot } from "./SidebarFoot.tsx";
import { SidebarPreview } from "./SidebarPreview.tsx";
import {
	hiddenStatus,
	isUnread,
	layout,
	type MenuAction,
	menuItems,
	movesOf,
	type RowGroup,
	relativeTime,
	roomMenuItems,
	rowSentence,
	type Seen,
} from "./sidebar.ts";
import { type DragHandlers, useBotDrag } from "./sidebar-drag.ts";
import {
	dragWidth,
	RAIL_WIDTH,
	railDragWidth,
	railWidthAfterKey,
	SIDEBAR_MAX,
	SIDEBAR_MIN,
	SIDEBAR_WIDTH,
	widthAfterKey,
} from "./sidebar-width.ts";
import { classifyHorizontalSwipe, isSwipeIgnoredElement } from "./touch-swipe.ts";
import { canMarkUnread } from "./unread.ts";
import { useHeldWhileHovered } from "./useHeldWhileHovered.ts";
import { useInstallPrompt } from "./useInstallPrompt.ts";
import { useLongPress } from "./useLongPress.ts";
import { useSidebarPreview } from "./useSidebarPreview.ts";
import { useSidebarRefocus } from "./useSidebarRefocus.ts";

const [AccountMenu, resetAccountMenu] = lazyScreen(() =>
	import("./AccountMenu.tsx").then((m) => m.AccountMenu),
);
const [InstallAppHelp, resetInstallAppHelp] = lazyScreen(() =>
	import("./AccountMenu.tsx").then((m) => m.InstallAppHelp),
);
const [DeleteBotFlow] = lazyScreen(() => import("./DeleteBot.tsx").then((m) => m.DeleteBotFlow));
const [DeleteRoomFlow] = lazyScreen(() => import("./DeleteRoom.tsx").then((m) => m.DeleteRoomFlow));
const [RenameBotDialog] = lazyScreen(() =>
	import("./RenameBot.tsx").then((m) => m.RenameBotDialog),
);
const [RenameRoomDialog] = lazyScreen(() =>
	import("./RenameRoom.tsx").then((m) => m.RenameRoomDialog),
);
const [ReplacePrimaryDialog] = lazyScreen(() =>
	import("./ReplacePrimary.tsx").then((m) => m.ReplacePrimaryDialog),
);

/** Where a menu is open: which bot, where it goes and what to give the focus back to. */
type OpenMenu = { slug: string; x: number; y: number; opener: HTMLElement | undefined };

/** The account menu: opens upward from the button at the bottom of the sidebar. */
type OpenAccount = { x: number; y: number; opener: HTMLElement | undefined };

/** Right-click and the ContextMenu key / Shift+F10 open the bot's menu (a row and a tile both use this). */
function menuHandlers(
	main: RefObject<HTMLButtonElement | null>,
	onMenu: (at: { x: number; y: number }, opener: HTMLElement | undefined, toggle: boolean) => void,
) {
	const onContextMenu = (event: MouseEvent): void => {
		event.preventDefault();
		onMenu({ x: event.clientX, y: event.clientY }, main.current ?? undefined, false);
	};
	const onKeyDown = (event: KeyboardEvent): void => {
		if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
		event.preventDefault();
		const box = (
			event.target instanceof HTMLElement ? event.target : main.current
		)?.getBoundingClientRect();
		onMenu(
			{ x: (box?.left ?? 0) + 24, y: (box?.bottom ?? 0) - 8 },
			event.target instanceof HTMLElement ? event.target : undefined,
			false,
		);
	};
	return { onContextMenu, onKeyDown };
}

function Row(props: {
	bot: BotInfo;
	busy: boolean;
	/** A card waits for the user's OK ("Needs you"). */
	waiting: boolean;
	selected: boolean;
	unread: boolean;
	now: number;
	menuOpen: boolean;
	/** Pointer drag (a row in the list, not a Hidden one): the handlers for the main button, and whether this row is the one dragged. */
	drag?: DragHandlers;
	dragging?: boolean;
	/** True once, right after a drag ended: the click that follows it must not open the chat. */
	swallowClick?: () => boolean;
	onSelect: () => void;
	/** Hands the "⋯" button to the sidebar, which focuses it after the row moved (pin, hide…). */
	registerMore: (slug: string, element: HTMLButtonElement | null) => void;
	onMenu: (at: { x: number; y: number }, opener: HTMLElement | undefined, toggle: boolean) => void;
}) {
	const { bot, busy, waiting, selected, unread, now, menuOpen } = props;
	const name = displayName(bot);
	const status = busy ? "working" : bot.failed ? "failed" : undefined;
	const main = useRef<HTMLButtonElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const keys = menuHandlers(main, props.onMenu);

	const onMore = (): void => {
		const box = more.current?.getBoundingClientRect();
		props.onMenu(
			{ x: (box?.left ?? 0) - 120, y: (box?.bottom ?? 0) + 4 },
			more.current ?? undefined,
			true,
		);
	};
	const rowWrapClass = [
		props.dragging ? "row-wrap dragging" : "row-wrap",
		menuOpen ? "menu-open" : "",
	]
		.filter(Boolean)
		.join(" ");
	return (
		<li
			className={rowWrapClass}
			data-slug={props.drag ? bot.slug : undefined}
			onContextMenu={keys.onContextMenu}
			onKeyDown={keys.onKeyDown}
		>
			<button
				type="button"
				ref={main}
				className={selected ? "row selected" : "row"}
				aria-current={selected ? "true" : undefined}
				{...props.drag}
				onClick={() => {
					if (!props.swallowClick?.()) props.onSelect();
				}}
			>
				<Avatar
					slug={bot.slug}
					name={name}
					role={bot.role}
					size={32}
					status={status}
					state={busy ? "thinking" : undefined}
				/>
				<span className="row-text">
					<span className="row-title">
						<span className="row-name">{name}</span>
						<span className="row-meta">
							{unread ? (
								<span className="unread-dot" role="img" aria-label={tr("New messages")} />
							) : (
								<time className="tnum">
									{busy ? tr("now") : relativeTime(bot.lastActivityAt, now)}
								</time>
							)}
						</span>
					</span>
					<span className={waiting ? "row-sentence waiting" : "row-sentence"}>
						{rowSentence(bot, busy, waiting)}
					</span>
				</span>
			</button>
			<button
				type="button"
				ref={(element) => {
					more.current = element;
					props.registerMore(bot.slug, element);
				}}
				className={menuOpen ? "ghost icon-btn row-more open" : "ghost icon-btn row-more"}
				aria-label={tr("More options for {name}", { name })}
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				onClick={onMore}
			>
				<Icon name="more" />
			</button>
		</li>
	);
}

/** A slot in the horizontal π Dock (Pot UI v5 §3): Playful π Walker for the main bot or a pinned sub-bot, with hover corner ⋯ and preview card. */
function DockSlot(props: {
	bot: BotInfo;
	busy: boolean;
	waiting: boolean;
	unread: boolean;
	selected: boolean;
	menuOpen: boolean;
	isPrimary: boolean;
	/** Pointer drag (pinned sub-bots only; the main bot is fixed). */
	drag?: DragHandlers;
	dragging?: boolean;
	swallowClick?: () => boolean;
	onSelect: () => void;
	registerMore: (slug: string, element: HTMLButtonElement | null) => void;
	onMenu: (at: { x: number; y: number }, opener: HTMLElement | undefined, toggle: boolean) => void;
	onPreview: (bot: BotInfo, element: HTMLElement) => void;
	onPreviewEnd: () => void;
}) {
	const { bot, busy, waiting, unread, selected, menuOpen, isPrimary } = props;
	const name = displayName(bot);
	const status = busy ? "working" : bot.failed ? "failed" : undefined;
	const main = useRef<HTMLButtonElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const keys = menuHandlers(main, props.onMenu);
	const hold = useLongPress(main, props.onMenu);
	const onMore = (): void => {
		const box = more.current?.getBoundingClientRect();
		props.onMenu(
			{ x: (box?.left ?? 0) - 120, y: (box?.bottom ?? 0) + 4 },
			more.current ?? undefined,
			true,
		);
	};
	const itemClass = [
		"dock-item",
		isPrimary ? "dock-main" : "",
		props.dragging ? "dragging" : "",
		menuOpen ? "menu-open" : "",
	]
		.filter(Boolean)
		.join(" ");
	return (
		<li
			className={itemClass}
			data-slug={!isPrimary && props.drag ? bot.slug : undefined}
			onContextMenu={keys.onContextMenu}
			onKeyDown={keys.onKeyDown}
			{...hold}
		>
			<button
				type="button"
				ref={main}
				className={selected ? "dock-slot selected" : "dock-slot"}
				aria-current={selected ? "true" : undefined}
				{...props.drag}
				onClick={() => {
					if (!props.swallowClick?.()) props.onSelect();
				}}
				onMouseEnter={(event) => props.onPreview(bot, event.currentTarget)}
				onFocus={(event) => props.onPreview(bot, event.currentTarget)}
				onMouseLeave={props.onPreviewEnd}
				onBlur={props.onPreviewEnd}
			>
				<Avatar
					slug={bot.slug}
					name={name}
					role={bot.role}
					size={isPrimary ? 40 : 32}
					status={status}
					state={busy ? "thinking" : undefined}
				/>
				<span className="dock-name">{name}</span>
				<span className="sr-only">
					, {statusWords(bot, busy, waiting)}
					{unread ? `, ${tr("new messages")}` : ""}
					{waiting ? "" : `, ${rowSentence(bot, busy)}`}
				</span>
				{waiting ? (
					<span className="attention-dot rail-dot" aria-hidden="true" />
				) : unread ? (
					<span className="unread-dot rail-dot" aria-hidden="true" />
				) : null}
			</button>
			<button
				type="button"
				ref={(element) => {
					more.current = element;
					props.registerMore(bot.slug, element);
				}}
				className={menuOpen ? "ghost icon-btn dock-more open" : "ghost icon-btn dock-more"}
				aria-label={tr("More options for {name}", { name })}
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				onPointerDown={(event) => event.stopPropagation()}
				onClick={onMore}
			>
				<Icon name="more" size={14} />
			</button>
		</li>
	);
}

/** A bot in the compact rail (Grok Bot S5/S32): its avatar, the status as a dot and in words, an unread dot, a preview card. */
function RailBot(props: {
	bot: BotInfo;
	busy: boolean;
	waiting: boolean;
	unread: boolean;
	selected: boolean;
	onSelect: () => void;
	onMenu: (at: { x: number; y: number }, opener: HTMLElement | undefined, toggle: boolean) => void;
	onPreview: (bot: BotInfo, element: HTMLElement) => void;
	onPreviewEnd: () => void;
}) {
	const { bot, busy, waiting, unread, selected } = props;
	const status = busy ? "working" : bot.failed ? "failed" : undefined;
	const main = useRef<HTMLButtonElement>(null);
	// Right-click and the ContextMenu key open the bot's menu here too (user 2026-11-19): collapsed is not mute. There is
	// still no "⋯" button — the rail has no room for one (docs/design.md).
	const keys = menuHandlers(main, props.onMenu);
	const hold = useLongPress(main, props.onMenu);
	return (
		<li onContextMenu={keys.onContextMenu} onKeyDown={keys.onKeyDown} {...hold}>
			<button
				type="button"
				ref={main}
				className={selected ? "rail-bot selected" : "rail-bot"}
				aria-current={selected ? "true" : undefined}
				onClick={props.onSelect}
				onMouseEnter={(event) => props.onPreview(bot, event.currentTarget)}
				onFocus={(event) => props.onPreview(bot, event.currentTarget)}
				onMouseLeave={props.onPreviewEnd}
				onBlur={props.onPreviewEnd}
			>
				<Avatar
					slug={bot.slug}
					name={displayName(bot)}
					role={bot.role}
					size={32}
					status={status}
					state={busy ? "thinking" : undefined}
				/>
				<span className="sr-only">
					{railLabel(bot, busy, unread, waiting)}
					{waiting ? "" : `, ${rowSentence(bot, busy)}`}
				</span>
				{waiting ? (
					<span className="attention-dot rail-dot" aria-hidden="true" />
				) : unread ? (
					<span className="unread-dot rail-dot" aria-hidden="true" />
				) : null}
			</button>
		</li>
	);
}

/** A group chat's row (G1; docs/design.md §3): the stacked avatar of its bots, the title, one sentence, the time or an unread dot. */
function RoomRow(props: {
	room: RoomInfo;
	/** Names of the members that work now (only while the room works). */
	working: readonly string[];
	roles: (slug: string) => string;
	selected: boolean;
	unread: boolean;
	now: number;
	menuOpen: boolean;
	onSelect: () => void;
	onMenu: (at: { x: number; y: number }, opener: HTMLElement | undefined, toggle: boolean) => void;
}) {
	const { room, working, selected, unread, now, menuOpen } = props;
	const main = useRef<HTMLButtonElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const keys = menuHandlers(main, props.onMenu);
	const status = room.busy ? "working" : room.failed ? "failed" : undefined;
	return (
		<li
			className={menuOpen ? "row-wrap menu-open" : "row-wrap"}
			onContextMenu={keys.onContextMenu}
			onKeyDown={keys.onKeyDown}
		>
			<button
				type="button"
				ref={main}
				className={selected ? "row room-row selected" : "row room-row"}
				aria-current={selected ? "true" : undefined}
				onClick={props.onSelect}
			>
				<StackedAvatar members={room.members} roleOf={props.roles} status={status} />
				<span className="row-text">
					<span className="row-title">
						<span className="row-name">{room.title}</span>
						<span className="row-meta">
							{unread ? (
								<span className="unread-dot" role="img" aria-label={tr("New messages")} />
							) : (
								<time className="tnum">
									{room.busy ? tr("now") : relativeTime(room.lastActivityAt, now)}
								</time>
							)}
						</span>
					</span>
					<span className="row-sentence">{roomSentence(room, working)}</span>
				</span>
			</button>
			<button
				type="button"
				ref={more}
				className={menuOpen ? "ghost icon-btn row-more open" : "ghost icon-btn row-more"}
				aria-label={tr("More options for {name}", { name: room.title })}
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				onClick={() => {
					const box = more.current?.getBoundingClientRect();
					props.onMenu(
						{ x: (box?.left ?? 0) - 120, y: (box?.bottom ?? 0) + 4 },
						more.current ?? undefined,
						true,
					);
				}}
			>
				<Icon name="more" />
			</button>
		</li>
	);
}

/** A group chat in the compact rail: one stacked avatar, its state in words for a screen reader, an unread dot, a preview card. */
function RailRoom(props: {
	room: RoomInfo;
	working: readonly string[];
	roles: (slug: string) => string;
	unread: boolean;
	selected: boolean;
	onSelect: () => void;
	onPreview: (room: RoomInfo, element: HTMLElement) => void;
	onPreviewEnd: () => void;
}) {
	const { room, working, unread, selected } = props;
	return (
		<li>
			<button
				type="button"
				className={selected ? "rail-bot rail-room selected" : "rail-bot rail-room"}
				aria-current={selected ? "true" : undefined}
				onClick={props.onSelect}
				onMouseEnter={(event) => props.onPreview(room, event.currentTarget)}
				onFocus={(event) => props.onPreview(room, event.currentTarget)}
				onMouseLeave={props.onPreviewEnd}
				onBlur={props.onPreviewEnd}
			>
				<StackedAvatar
					members={room.members}
					roleOf={props.roles}
					status={room.busy ? "working" : room.failed ? "failed" : undefined}
				/>
				<span className="sr-only">
					{roomRailLabel(room, room.busy, unread)}, {roomSentence(room, working)}
				</span>
				{unread ? <span className="unread-dot rail-dot" aria-hidden="true" /> : null}
			</button>
		</li>
	);
}

/** On the Hidden summary: a dot like the rows' status dots plus plain words for a screen reader, when a hidden bot works or did not finish. */
function HiddenMark({ status }: { status: { working: number; failed: number; text: string } }) {
	if (status.text === "") return null;
	return (
		<>
			{status.failed > 0 ? <span className="status-dot failed inline" aria-hidden="true" /> : null}
			{status.working > 0 ? (
				<span className="status-dot working inline" aria-hidden="true" />
			) : null}
			<span className="sr-only">{`, ${status.text}`}</span>
		</>
	);
}

const NONE_WAITING: ReadonlySet<string> = new Set();

function SkeletonRows() {
	return (
		<ul className="rows" aria-hidden="true">
			{[0, 1, 2].map((n) => (
				<li key={n} className="row skeleton-row">
					<span className="skeleton circle" />
					<span className="row-text">
						<span className="skeleton line" />
						<span className="skeleton line short" />
					</span>
				</li>
			))}
		</ul>
	);
}

export function Sidebar(props: {
	/** Undefined while the first list is loading. */
	bots: BotInfo[] | undefined;
	selected: string | undefined;
	busyOf: (bot: BotInfo) => boolean;
	/** The slugs of the bots with a card waiting for the user's OK (App reads the pending list): they sort first. */
	waiting?: ReadonlySet<string>;
	/** The Needs you inbox (issue 29): how many asks wait across every bot (undefined until the first read), and the way to open it. */
	needsYou?: number;
	inboxOpen?: boolean;
	onOpenInbox?: () => void;
	/** Needs you v2 (issue 31): the section above the bot list — the pending asks — and its opener. */
	needsYouItems?: readonly NeedsYouItem[];
	onOpenNeedsYouItem?: (item: NeedsYouItem) => void;
	/** "Done while you were away": finished jobs and scheduled routines newer than each bot's seen marker. */
	deskItems?: readonly DeskItem[];
	onOpenDeskItem?: (item: DeskItem) => void;
	seen: Seen;
	now: number;
	onSelect: (slug: string) => void;
	onNewBot: () => void;
	/** The Search button was pressed: open the ⌘K palette, with the button as the thing it gives the focus back to. */
	onSearch?: (opener: HTMLElement) => void;
	/** "Connect apps": the dialog that lists what is coming (the app shell draws it, like New bot). */
	onConnectApps: () => void;
	/** Connected app icons shown on the expanded "Connect apps" pill. */
	connectedApps?: readonly ConnectedAppIcon[];
	onLogout: () => void;
	/** Settings was chosen (account menu, or a bot's menu with its address): open that page. */
	onOpenSettings?: (slug?: string) => void;
	/** "Usage" in the account menu: Settings › Usage. */
	onOpenUsage?: () => void;
	/** Settings is open: no row is the current one (the dialog is over the chat). */
	settingsOpen?: boolean;
	/** "Mark as unread" in a bot's menu: App flags it in this browser's last-seen record (unread.ts). */
	onMarkUnread?: (bot: BotInfo) => void;
	/** A bot changed through its menu (renamed, pinned, hidden): the fresh record. */
	onChanged?: (bot: BotInfo) => void;
	/**
	 * Move up / down (left / right for a tile) in the bot's menu: `to` is the `PATCH` body part (`before`, `pinned`). App shows the
	 * move at once, sends it, refetches and announces it (App.tsx `moveBot`).
	 */
	onMove?: (
		bot: BotInfo,
		direction: "back" | "forward" | "drag",
		to: { before: string | null; pinned: boolean },
	) => void;
	/** Pointer drag of rows and pinned tiles is on (App turns it off in the mobile drawer; the rail never has it). */
	dragEnabled?: boolean;
	/** The primary role moved through the main bot's menu: resolves once the app has the fresh list. */
	onPrimaryChanged?: () => Promise<void>;
	/** A bot was deleted through its menu. */
	onDeleted?: (slug: string) => void;
	/** Something a menu choice could not do, in plain words. */
	onProblem?: (message: string) => void;
	onUnauthorized?: () => void;
	/** The number of active jobs across every bot. */
	activeJobs?: number;
	/** "Running now": the queued and running tasks behind that count. Absent = the plain count line. */
	running?: RunningData;
	/** A row of the running list was pressed: jump to that task's card. */
	onOpenRunning?: (task: RunningTask) => void;
	/** The list stopped a task: the count and the list are read again. */
	onRunningChanged?: () => void;
	/** P1b: the compact rail (⌘B) is on. */
	rail?: boolean;
	/** A drag snapped to the rail, or the rail's handle opened the sidebar again. */
	onRail?: (rail: boolean) => void;
	/** P1b: the sidebar's width in pixels (the resize handle's value; in the rail, the width it opens at). */
	width?: number;
	/** The resize handle moved (drag, ←/→, Home/End, a double click). */
	onWidth?: (width: number) => void;
	/** Group chats (G1): rows above the bots and below the pinned tiles, newest first. Absent = none. */
	rooms?: readonly RoomInfo[];
	/** The open group chat (no bot row is the current one then; App passes `selected` as undefined). */
	selectedRoom?: string;
	onSelectRoom?: (id: string) => void;
	/** "Members" in a group chat's menu. */
	onRoomMembers?: (id: string) => void;
	/** A group chat was renamed through its menu. */
	onRoomChanged?: (room: RoomInfo) => void;
	/** A group chat was deleted through its menu. */
	onRoomDeleted?: (id: string) => void;
	/** Mobile drawer state: enables swipe-left dismissal when true. */
	drawerOpen?: boolean;
	/** Closes the mobile drawer after a left swipe. */
	onCloseDrawer?: () => void;
}) {
	const { bots, selected, busyOf, seen, now } = props;
	const rail = props.rail === true;
	const width = props.width ?? SIDEBAR_WIDTH;
	const [menu, setMenu] = useState<OpenMenu | undefined>();
	const [account, setAccount] = useState<OpenAccount | undefined>();
	const [installHelp, setInstallHelp] = useState(false);
	const install = useInstallPrompt();
	const [renaming, setRenaming] = useState<string | undefined>();
	const [deleting, setDeleting] = useState<string | undefined>();
	// "Replace with a different bot": the dialog is open; `opener` is what gets the focus back.
	const [replacing, setReplacing] = useState<{ opener: HTMLElement | undefined } | undefined>();
	const [roomMenu, setRoomMenu] = useState<OpenMenu | undefined>();
	const [renamingRoom, setRenamingRoom] = useState<string | undefined>();
	const [deletingRoom, setDeletingRoom] = useState<string | undefined>();
	const waiting = props.waiting ?? NONE_WAITING;
	const shape = bots ? layout(bots, busyOf, waiting) : undefined;
	// The group shows itself when the open bot is in it (it is the only place that bot's row is), and stays user-controlled after.
	const selectedHidden = Boolean(bots?.find((bot) => bot.slug === selected)?.hidden);
	const openFor = selectedHidden ? selected : undefined; // changes when another hidden bot is opened
	const { hiddenOpen, setHiddenOpen, moreButtons, hiddenSummary, refocus } = useSidebarRefocus({
		openFor,
		shape,
		initialHiddenOpen: selectedHidden,
	});
	const groupOf = (bot: BotInfo): RowGroup =>
		bot.primary ? "primary" : bot.hidden ? "hidden" : bot.pinned ? "pinned" : "shown";

	// The preview card of a tile or a rail avatar: one card beside the sidebar, at the height of what is hovered or focused.
	const aside = useRef<HTMLElement>(null);
	// Needs you (docs/design.md "Needs you v2" › Sidebar section): the section and the rail's bell are on screen while
	// something waits or the inbox page is open — and that change lands only while the pointer is outside the sidebar and
	// the focus is not on the entry itself (hold.ts), so nothing appears or vanishes under the pointer or takes the focus
	// with it. The focus on another control of the sidebar (a bot row that was clicked) holds nothing (Devin QA 2026-11-23:
	// an empty heading stayed after navigating away).
	const needsYou = props.needsYou ?? 0;
	const wantsNeedsYou = needsYou > 0 || props.inboxOpen === true;
	const inboxButton = useRef<HTMLButtonElement>(null);
	const needsYouShown = useHeldWhileHovered(wantsNeedsYou, aside, inboxButton);
	// The wide section has its own hold on the pending count only: an open inbox page keeps the bell, never an empty heading.
	const sectionWanted = needsYou > 0;
	const needsYouSection = useRef<HTMLElement>(null);
	const sectionShown = useHeldWhileHovered(sectionWanted, aside, needsYouSection);
	// The live region says a RISE of the pending count after the first read (a new ask), once per change: a fall, the first
	// read and the inbox page (its own region speaks there) are silent. Nothing said clears it, so the same words can be
	// announced again.
	const [needsYouAnnounce, setNeedsYouAnnounce] = useState("");
	// The same region also says the result of a Stop in "Running now"; never a start or a finish. One state, latest words
	// win, so a Stop can never hide a later Needs you announcement; the trailing no-break space flips so the same words
	// twice still change the text and are spoken again.
	const stopFlip = useRef(false);
	const announceStop = (words: string): void => {
		stopFlip.current = !stopFlip.current;
		setNeedsYouAnnounce(stopFlip.current ? `${words}\u00a0` : words);
	};
	const seenNeedsYou = useRef<number | undefined>(undefined);
	useEffect(() => {
		setNeedsYouAnnounce(
			announceRise(seenNeedsYou.current, props.needsYou, props.inboxOpen === true),
		);
		seenNeedsYou.current = props.needsYou;
	}, [props.needsYou, props.inboxOpen]);
	const { card, preview, showPreview, showRoomPreview, hidePreview } = useSidebarPreview({
		rail,
		aside,
	});
	const previewBot = bots?.find((bot) => bot.slug === preview?.slug);
	const previewRoom = props.rooms?.find((room) => roomKey(room.id) === preview?.slug);

	// The resize handle: a pointer drag (clamped; below the minimum by 40px it snaps to the rail) and the arrow keys.
	const drag = useRef<{ startX: number; width: number; pointer: number } | undefined>(undefined);
	const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		drag.current = { startX: event.clientX, width, pointer: event.pointerId };
	};
	const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const current = drag.current;
		if (!current || current.pointer !== event.pointerId) return;
		const next = dragWidth(current.width, event.clientX - current.startX);
		if (next.rail) {
			drag.current = undefined;
			event.currentTarget.releasePointerCapture(event.pointerId);
			props.onRail?.(true);
			return;
		}
		props.onWidth?.(next.width);
	};
	const onResizeEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
		if (drag.current?.pointer !== event.pointerId) return;
		drag.current = undefined;
		event.currentTarget.releasePointerCapture(event.pointerId);
	};
	const onResizeKey = (event: KeyboardEvent<HTMLDivElement>): void => {
		const next = widthAfterKey(event.key, width);
		if (next === undefined) return;
		event.preventDefault();
		props.onWidth?.(next);
	};

	// In the rail the same handle only goes one way: a drag to the right past the snap zone, →, End or a double click opens the
	// sidebar again (at the width it had, the default, or the pointer's).
	const opening = useRef<{ startX: number; pointer: number } | undefined>(undefined);
	const onOpenStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		opening.current = { startX: event.clientX, pointer: event.pointerId };
	};
	const onOpenMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const current = opening.current;
		if (!current || current.pointer !== event.pointerId) return;
		const next = railDragWidth(event.clientX - current.startX);
		if (next === undefined) return;
		// Out of the rail: the same gesture goes on as a resize (same capture, same handle), so the edge follows the pointer.
		opening.current = undefined;
		drag.current = { startX: event.clientX, width: next, pointer: event.pointerId };
		props.onWidth?.(next);
		props.onRail?.(false);
	};
	const onOpenEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
		if (opening.current?.pointer !== event.pointerId) return;
		opening.current = undefined;
		event.currentTarget.releasePointerCapture(event.pointerId);
	};
	const onOpenKey = (event: KeyboardEvent<HTMLDivElement>): void => {
		const next = railWidthAfterKey(event.key, width);
		if (next === undefined) return;
		event.preventDefault();
		props.onWidth?.(next);
		props.onRail?.(false);
	};
	const onHandleDoubleClick = (): void => {
		if (rail) {
			props.onWidth?.(SIDEBAR_WIDTH);
			props.onRail?.(false);
		} else {
			props.onRail?.(true);
		}
	};

	// Pointer drag (sidebar-drag.ts, drop.ts): a drop goes through the same move controller as the menu's Move rows.
	const scroller = useRef<HTMLElement>(null);
	const dropLine = useRef<HTMLDivElement>(null);
	const dnd = useBotDrag({
		nav: scroller,
		line: dropLine,
		shape,
		enabled: props.dragEnabled !== false && !rail,
		onDrop: (bot, to) => props.onMove?.(bot, "drag", to),
		onStart: hidePreview,
	});

	const row = (bot: BotInfo, draggable = true) => (
		<Row
			key={bot.slug}
			bot={bot}
			busy={busyOf(bot)}
			waiting={waiting.has(bot.slug)}
			selected={bot.slug === selected && !props.settingsOpen}
			unread={isUnread(bot, seen, selected, busyOf(bot))}
			now={now}
			menuOpen={menu?.slug === bot.slug}
			drag={draggable ? dnd.handlers(bot) : undefined}
			dragging={dnd.dragging === bot.slug}
			swallowClick={dnd.swallowClick}
			registerMore={(slug, element) => {
				if (element) moreButtons.current.set(slug, element);
				else moreButtons.current.delete(slug);
			}}
			onSelect={() => props.onSelect(bot.slug)}
			onMenu={(at, opener, toggle) => {
				// A right-click or ContextMenu key mid-drag must not open the menu under the grabbed pointer (review F3).
				if (dnd.dragging !== undefined) return;
				setMenu((current) =>
					toggle && current?.slug === bot.slug ? undefined : { slug: bot.slug, ...at, opener },
				);
			}}
		/>
	);

	const dockSlot = (bot: BotInfo, draggable = true) => (
		<DockSlot
			key={bot.slug}
			bot={bot}
			busy={busyOf(bot)}
			waiting={waiting.has(bot.slug)}
			unread={isUnread(bot, seen, selected, busyOf(bot))}
			selected={bot.slug === selected && !props.settingsOpen}
			menuOpen={menu?.slug === bot.slug}
			isPrimary={bot.primary}
			drag={draggable ? dnd.handlers(bot) : undefined}
			dragging={dnd.dragging === bot.slug}
			swallowClick={dnd.swallowClick}
			registerMore={(slug, element) => {
				if (element) moreButtons.current.set(slug, element);
				else moreButtons.current.delete(slug);
			}}
			onSelect={() => props.onSelect(bot.slug)}
			onMenu={(at, opener, toggle) => {
				// A right-click or ContextMenu key mid-drag must not open the menu under the grabbed pointer (review F3).
				if (dnd.dragging !== undefined) return;
				setMenu((current) =>
					toggle && current?.slug === bot.slug ? undefined : { slug: bot.slug, ...at, opener },
				);
			}}
			onPreview={showPreview}
			onPreviewEnd={hidePreview}
		/>
	);

	const railBot = (bot: BotInfo) => (
		<RailBot
			key={bot.slug}
			bot={bot}
			busy={busyOf(bot)}
			waiting={waiting.has(bot.slug)}
			unread={isUnread(bot, seen, selected, busyOf(bot))}
			selected={bot.slug === selected && !props.settingsOpen}
			onSelect={() => props.onSelect(bot.slug)}
			onMenu={(at, opener, toggle) => {
				// A right-click or ContextMenu key mid-drag must not open the menu under the grabbed pointer (review F3).
				if (dnd.dragging !== undefined) return;
				setMenu((current) =>
					toggle && current?.slug === bot.slug ? undefined : { slug: bot.slug, ...at, opener },
				);
			}}
			onPreview={showPreview}
			onPreviewEnd={hidePreview}
		/>
	);

	// Group chats: newest first, and who works in one comes from the bots' own state.
	const roomList = sortRooms(props.rooms ?? []);
	const busyMember = memberBusy(bots, busyOf);
	const roles = (slug: string): string => roleOf(bots, slug);
	const roomRow = (room: RoomInfo) => (
		<RoomRow
			key={room.id}
			room={room}
			working={workingMembers(room, busyMember)}
			roles={roles}
			selected={room.id === props.selectedRoom && !props.settingsOpen}
			unread={isRoomUnread(room, seen, props.selectedRoom, room.busy)}
			now={now}
			menuOpen={roomMenu?.slug === room.id}
			onSelect={() => props.onSelectRoom?.(room.id)}
			onMenu={(at, opener, toggle) =>
				setRoomMenu((current) =>
					toggle && current?.slug === room.id ? undefined : { slug: room.id, ...at, opener },
				)
			}
		/>
	);
	const railRoom = (room: RoomInfo) => (
		<RailRoom
			key={room.id}
			room={room}
			working={workingMembers(room, busyMember)}
			roles={roles}
			unread={isRoomUnread(room, seen, props.selectedRoom, room.busy)}
			selected={room.id === props.selectedRoom && !props.settingsOpen}
			onSelect={() => props.onSelectRoom?.(room.id)}
			onPreview={showRoomPreview}
			onPreviewEnd={hidePreview}
		/>
	);
	const menuRoom = roomList.find((room) => room.id === roomMenu?.slug);
	const chooseRoom = (action: MenuAction): void => {
		if (!roomMenu || !menuRoom) return;
		const room = menuRoom;
		roomMenu.opener?.focus(); // a dialog that opens next remembers it and returns there
		setRoomMenu(undefined);
		if (action === "rename") setRenamingRoom(room.id);
		else if (action === "members") props.onRoomMembers?.(room.id);
		else if (action === "delete") setDeletingRoom(room.id);
	};
	const renamingRoomInfo = roomList.find((room) => room.id === renamingRoom);
	const deletingRoomInfo = roomList.find((room) => room.id === deletingRoom);

	const change = async (
		bot: BotInfo,
		patch: { pinned?: boolean; hidden?: boolean },
		verb: "pin" | "unpin" | "hide" | "show",
	): Promise<void> => {
		try {
			const { bot: changed } = await api.patchBot(bot.slug, patch);
			refocus.current = bot.slug;
			props.onChanged?.(changed);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized?.();
			else if (cause instanceof ApiError && cause.status === 404)
				props.onProblem?.(tr("{name} is gone.", { name: displayName(bot) }));
			else {
				const name = displayName(bot);
				const msg =
					verb === "pin"
						? tr("Couldn't pin {name}.", { name })
						: verb === "unpin"
							? tr("Couldn't unpin {name}.", { name })
							: verb === "hide"
								? tr("Couldn't hide {name}.", { name })
								: tr("Couldn't show {name}.", { name });
				props.onProblem?.(msg);
			}
		}
	};

	const menuBot = bots?.find((bot) => bot.slug === menu?.slug);
	const choose = (action: MenuAction): void => {
		if (!menu || !menuBot) return;
		const bot = menuBot;
		// The focus goes back to the opener first: a dialog that opens next remembers it and returns there.
		menu.opener?.focus();
		setMenu(undefined);
		if (action === "rename") setRenaming(bot.slug);
		else if (action === "replace") setReplacing({ opener: menu.opener });
		else if (action === "settings") props.onOpenSettings?.(bot.slug);
		else if (action === "delete") setDeleting(bot.slug);
		else if (action === "pin") void change(bot, { pinned: true }, "pin");
		else if (action === "unpin") void change(bot, { pinned: false }, "unpin");
		else if (action === "hide") void change(bot, { hidden: true }, "hide");
		else if (action === "show") void change(bot, { hidden: false }, "show");
		else if (action === "unread") props.onMarkUnread?.(bot);
		else if (action === "move-back" || action === "move-forward") {
			// The target is worked out from the order on screen now (`movesOf`), not from what the menu showed when it opened.
			const moves = shape ? movesOf(shape, bot.slug) : {};
			const to = action === "move-back" ? moves.back : moves.forward;
			if (to) {
				refocus.current = bot.slug;
				props.onMove?.(bot, action === "move-back" ? "back" : "forward", to);
			}
		}
	};
	const accountButton = useRef<HTMLButtonElement>(null);
	const toggleAccount = (): void => {
		const box = accountButton.current?.getBoundingClientRect();
		setAccount((current) =>
			current
				? undefined
				: {
						x: (box?.left ?? 0) + 4,
						y: (box?.top ?? 0) - 4,
						opener: accountButton.current ?? undefined,
					},
		);
	};
	const chooseAccount = (action: MenuAction): void => {
		setAccount(undefined);
		if (action === "settings") props.onOpenSettings?.();
		else if (action === "usage") props.onOpenUsage?.();
		else if (action === "install") {
			accountButton.current?.focus();
			void install().then((prompted) => {
				if (!prompted) setInstallHelp(true);
			});
		} else if (action === "logout") props.onLogout();
	};
	const renamingBot = bots?.find((bot) => bot.slug === renaming);
	// The blob avatars' eyes follow the pointer (avatar-gaze.ts): one listener on the scroll area.
	useEffect(() => (scroller.current ? watchGaze(scroller.current) : undefined), []);
	const deletingBot = bots?.find((bot) => bot.slug === deleting);
	// The rail keeps the main bot, the pinned ones and the shown ones, in the sidebar's order; a hidden bot stays hidden.
	const railTop = shape ? [...(shape.primary ? [shape.primary] : []), ...shape.pinned] : [];
	const railRest = shape ? shape.list : [];
	const searchButton = useRef<HTMLButtonElement>(null);
	const drawerSwipe = useRef<{ id: number; x: number; y: number } | undefined>(undefined);
	useEffect(() => {
		if (!props.drawerOpen || dnd.dragging) drawerSwipe.current = undefined;
	}, [props.drawerOpen, dnd.dragging]);
	const hasOpenOverlay = (): boolean =>
		document.querySelector('[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]') !==
		null;
	const onDrawerTouchStart = (event: ReactTouchEvent<HTMLElement>): void => {
		if (!props.drawerOpen || !props.onCloseDrawer || dnd.dragging) {
			drawerSwipe.current = undefined;
			return;
		}
		if (event.touches.length !== 1) {
			drawerSwipe.current = undefined;
			return;
		}
		if (!(event.target instanceof Node) || !aside.current?.contains(event.target)) {
			drawerSwipe.current = undefined;
			return;
		}
		if (hasOpenOverlay()) {
			drawerSwipe.current = undefined;
			return;
		}
		if (isSwipeIgnoredElement(event.target, aside.current, undefined, { allowButtons: true })) {
			drawerSwipe.current = undefined;
			return;
		}
		const touch = event.touches[0];
		if (touch) drawerSwipe.current = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
	};
	const onDrawerTouchEnd = (event: ReactTouchEvent<HTMLElement>): void => {
		const start = drawerSwipe.current;
		if (!start) return;
		const touch = Array.from(event.changedTouches).find((item) => item.identifier === start.id);
		if (!touch) return;
		drawerSwipe.current = undefined;
		if (!props.drawerOpen || !props.onCloseDrawer || dnd.dragging || hasOpenOverlay()) return;
		if (classifyHorizontalSwipe(touch.clientX - start.x, touch.clientY - start.y) === "left") {
			props.onCloseDrawer();
		}
	};
	const onDrawerTouchCancel = (): void => {
		drawerSwipe.current = undefined;
	};

	return (
		<aside
			className={[rail ? "sidebar rail" : "sidebar", dnd.dragging ? "dragging" : ""]
				.filter(Boolean)
				.join(" ")}
			aria-label={tr("Bots")}
			ref={aside}
			onTouchStart={onDrawerTouchStart}
			onTouchEnd={onDrawerTouchEnd}
			onTouchCancel={onDrawerTouchCancel}
		>
			{/* Always mounted (a region that appears with its first words is not always heard): what Needs you announces. */}
			<p className="sr-only" role="status" aria-live="polite">
				{needsYouAnnounce}
			</p>
			{/* Expanded header: "Pot" wordmark + Search + "+" (Pot UI v5 §3); the rail starts directly with Playful π Walker. */}
			{rail ? null : (
				<div className="sidebar-head">
					<span className="sidebar-brand">Pot</span>
					<div className="sidebar-actions">
						<button
							type="button"
							ref={searchButton}
							className="ghost side-btn"
							aria-keyshortcuts="Meta+K Control+K"
							onClick={() => {
								if (searchButton.current) props.onSearch?.(searchButton.current);
							}}
						>
							<Icon name="search" size={20} />
							<span className="sr-only">{tr("Search")}</span>
							<span className="side-tip" aria-hidden="true">
								{tr("Search (⌘K)")}
							</span>
						</button>
						<button type="button" className="ghost side-btn" onClick={props.onNewBot}>
							<Icon name="plus" size={20} />
							<span className="sr-only">{tr("New bot")}</span>
							<span className="side-tip" aria-hidden="true">
								{tr("New bot")}
							</span>
						</button>
					</div>
				</div>
			)}
			{/* The Needs you inbox (issue 29) opener — the rail's bell with the count (the rail has no room for the section; the
			    wide sidebar has the section instead). Only while something waits or the inbox page is open, never under a
			    pointer that is over the sidebar (useHeldWhileHovered above). The badge stops at 9+. */}
			{props.onOpenInbox && needsYouShown && (rail || props.onOpenNeedsYouItem === undefined) ? (
				<button
					type="button"
					ref={inboxButton}
					className={props.inboxOpen ? "ghost side-btn inbox-btn open" : "ghost side-btn inbox-btn"}
					aria-current={props.inboxOpen ? "page" : undefined}
					onClick={props.onOpenInbox}
				>
					<Icon name="bell" size={20} />
					<span className="inbox-label" aria-hidden="true">
						{tr("Needs you")}
					</span>
					{needsYou > 0 ? (
						<span className="inbox-badge tnum" aria-hidden="true">
							{needsYou > 9 ? "9+" : needsYou}
						</span>
					) : null}
					<span className="sr-only">{tr("Needs you, {count} waiting", { count: needsYou })}</span>
					<span className="side-tip" aria-hidden="true">
						{tr("Needs you ({count})", { count: needsYou })}
					</span>
				</button>
			) : null}
			{props.running !== undefined && !rail ? (
				runningTotal(props.running) > 0 ? (
					<RunningNow
						count={runningTotal(props.running)}
						tasks={props.running.running}
						more={props.running.more}
						bots={bots}
						now={now}
						onOpen={(task) => props.onOpenRunning?.(task)}
						onStopped={announceStop}
						onChanged={() => props.onRunningChanged?.()}
						onUnauthorized={() => props.onUnauthorized?.()}
					/>
				) : null
			) : props.activeJobs ? (
				<div className="sidebar-jobs">
					<Icon name="clock" size={16} />
					<span>
						{rail
							? props.activeJobs
							: trPlural(props.activeJobs, "{n} active job", "{n} active jobs")}
					</span>
					{rail ? (
						<span className="sr-only">
							{" "}
							{trPlural(props.activeJobs, "active job", "active jobs")}
						</span>
					) : null}
				</div>
			) : null}
			<nav
				className="sidebar-scroll"
				aria-label={tr("Your bots")}
				onScroll={hidePreview}
				ref={scroller}
			>
				{/* Needs you v2 (issue 31): the asks themselves, above the bot list, only while one waits (or the sidebar is holding
				    the section until the pointer or the focus leaves); the rail has no room for words. */}
				{!rail &&
				sectionShown &&
				props.onOpenNeedsYouItem !== undefined &&
				props.needsYouItems !== undefined ? (
					<NeedsYouSection
						sectionRef={needsYouSection}
						items={props.needsYouItems}
						held={!sectionWanted}
						bots={props.bots}
						now={props.now}
						onOpenItem={props.onOpenNeedsYouItem}
						onOpenInbox={props.onOpenInbox ?? (() => {})}
					/>
				) : null}
				{!rail && props.deskItems !== undefined && props.onOpenDeskItem !== undefined ? (
					<DeskSection
						items={props.deskItems}
						bots={props.bots}
						now={props.now}
						onOpenItem={props.onOpenDeskItem}
					/>
				) : null}
				{bots === undefined ? <SkeletonRows /> : null}
				{rail ? (
					shape ? (
						<ul className="rail-bots" aria-label={tr("Bots")}>
							{railTop.map(railBot)}
							{railTop.length > 0 && (roomList.length > 0 || railRest.length > 0) ? (
								<li className="rail-divider" aria-hidden="true" />
							) : null}
							{roomList.map(railRoom)}
							{roomList.length > 0 && railRest.length > 0 ? (
								<li className="rail-divider" aria-hidden="true" />
							) : null}
							{railRest.map(railBot)}
						</ul>
					) : null
				) : (
					<>
						{/* Horizontal π Dock (Pot UI v5 §3): [ Main Bot (Playful π Walker) | 1px divider | pinned sub-bots ]. Main Bot is outside [data-drop="pinned"] so it is never a drop target. */}
						{shape ? (
							<div className="pi-dock">
								{shape.primary ? (
									<ul className="pi-dock-main" aria-label={tr("Main bot")}>
										{dockSlot(shape.primary, false)}
									</ul>
								) : null}
								{shape.primary && (shape.pinned.length > 0 || dnd.dragging !== undefined) ? (
									<span className="pi-dock-divider" aria-hidden="true" />
								) : null}
								<ul
									className={shape.pinned.length > 0 ? "pi-dock-pinned" : "pi-dock-pinned empty"}
									aria-label={tr("Pinned bots")}
									data-drop="pinned"
								>
									{shape.pinned.map((bot) => dockSlot(bot))}
								</ul>
							</div>
						) : null}
						{roomList.length > 0 ? (
							<section className="section">
								<h2 className="section-head">{tr("Groups")}</h2>
								<ul className="rows room-rows" aria-label={tr("Group chats")}>
									{roomList.map(roomRow)}
								</ul>
							</section>
						) : null}
						{shape && (shape.list.length > 0 || dnd.dragging !== undefined) ? (
							<section className="section">
								<h2 className="section-head">{tr("More bots")}</h2>
								<ul
									className={shape.list.length > 0 ? "rows" : "rows empty"}
									aria-label={tr("Bots")}
									data-drop="list"
								>
									{shape.list.map((bot) => row(bot))}
								</ul>
							</section>
						) : null}
						{shape && shape.hidden.length > 0 ? (
							<details
								className="section hidden-group"
								open={hiddenOpen}
								onToggle={(event) => setHiddenOpen(event.currentTarget.open)}
							>
								<summary ref={hiddenSummary}>
									<Icon name="chevron-right" size={14} />
									<span>
										{tr("Hidden")} <span className="count tnum">({shape.hidden.length})</span>
									</span>
									<HiddenMark status={hiddenStatus(shape.hidden, busyOf, waiting)} />
								</summary>
								<ul className="rows">{shape.hidden.map((bot) => row(bot, false))}</ul>
							</details>
						) : null}
						{/* The drop line of a pointer drag: a picture only, laid by custom properties (sidebar-drag.ts). */}
						<div className="drop-line" ref={dropLine} aria-hidden="true" />
					</>
				)}
			</nav>
			<SidebarFoot
				rail={rail}
				connectedApps={props.connectedApps}
				onAddBot={props.onNewBot}
				onConnectApps={props.onConnectApps}
				accountOpen={account !== undefined}
				accountRef={accountButton}
				onAccount={toggleAccount}
			/>
			{/* A focusable separator (the window-splitter pattern) paired with a hover-only edge pill button (‹ / ›) to toggle Expanded ↔ Compact Rail. */}
			<div className="sidebar-edge">
				{/* biome-ignore lint/a11y/useSemanticElements: a window splitter is a focusable separator with a value, not a thematic break */}
				<div
					className="sidebar-resize"
					role="separator"
					aria-orientation="vertical"
					aria-label={tr("Resize sidebar")}
					aria-valuenow={rail ? RAIL_WIDTH : width}
					aria-valuemin={rail ? RAIL_WIDTH : SIDEBAR_MIN}
					aria-valuemax={SIDEBAR_MAX}
					aria-valuetext={tr("{width} pixels", { width: rail ? RAIL_WIDTH : width })}
					tabIndex={0}
					onPointerDown={rail ? onOpenStart : onResizeStart}
					onPointerMove={rail ? onOpenMove : onResizeMove}
					onPointerUp={rail ? onOpenEnd : onResizeEnd}
					onPointerCancel={rail ? onOpenEnd : onResizeEnd}
					onKeyDown={rail ? onOpenKey : onResizeKey}
					onDoubleClick={onHandleDoubleClick}
				/>
				<button
					type="button"
					className="sidebar-edge-pill"
					aria-label={rail ? tr("Expand sidebar") : tr("Collapse sidebar")}
					title={rail ? tr("Expand sidebar") : tr("Collapse sidebar")}
					onPointerDown={(event) => event.stopPropagation()}
					onClick={() => props.onRail?.(!rail)}
				>
					<span aria-hidden="true">{rail ? "›" : "‹"}</span>
				</button>
			</div>
			{previewBot ? (
				<div className="preview-slot" ref={card}>
					<SidebarPreview
						name={displayName(previewBot)}
						text={rowSentence(previewBot, busyOf(previewBot), waiting.has(previewBot.slug))}
					/>
				</div>
			) : null}
			{previewRoom ? (
				<div className="preview-slot" ref={card}>
					<SidebarPreview
						name={previewRoom.title}
						text={roomSentence(previewRoom, workingMembers(previewRoom, busyMember))}
					/>
				</div>
			) : null}
			<LazyBoundary
				title={tr("Account")}
				active={account !== undefined}
				onReset={resetAccountMenu}
				onClose={() => {
					resetAccountMenu();
					setAccount(undefined);
				}}
			>
				<Suspense fallback={null}>
					{account ? (
						<AccountMenu
							x={account.x}
							y={account.y}
							above
							opener={account.opener}
							onChoose={chooseAccount}
							onUnauthorized={props.onUnauthorized}
							onClose={(restoreFocus) => {
								if (restoreFocus) account.opener?.focus();
								setAccount(undefined);
							}}
						/>
					) : null}
				</Suspense>
			</LazyBoundary>
			<LazyBoundary
				title={tr("Install app")}
				active={installHelp}
				onReset={resetInstallAppHelp}
				onClose={() => {
					resetInstallAppHelp();
					setInstallHelp(false);
				}}
			>
				<Suspense fallback={null}>
					{installHelp ? (
						<InstallAppHelp
							opener={accountButton.current ?? undefined}
							onClose={() => setInstallHelp(false)}
						/>
					) : null}
				</Suspense>
			</LazyBoundary>
			{menu && menuBot ? (
				<BotMenuPortal
					label={tr("Options for {name}", { name: displayName(menuBot) })}
					items={menuItems(
						groupOf(menuBot),
						displayName(menuBot),
						busyOf(menuBot),
						canMarkUnread(menuBot.slug, selected),
						shape ? movesOf(shape, menuBot.slug) : {},
					)}
					x={menu.x}
					y={menu.y}
					opener={menu.opener}
					onChoose={choose}
					onClose={(restoreFocus) => {
						if (restoreFocus) menu.opener?.focus();
						setMenu(undefined);
					}}
				/>
			) : null}
			{roomMenu && menuRoom ? (
				<BotMenuPortal
					label={tr("Options for {name}", { name: menuRoom.title })}
					items={roomMenuItems()}
					x={roomMenu.x}
					y={roomMenu.y}
					opener={roomMenu.opener}
					onChoose={chooseRoom}
					onClose={(restoreFocus) => {
						if (restoreFocus) roomMenu.opener?.focus();
						setRoomMenu(undefined);
					}}
				/>
			) : null}
			<Suspense fallback={null}>
				{renamingRoomInfo ? (
					<RenameRoomDialog
						room={renamingRoomInfo}
						onClose={() => setRenamingRoom(undefined)}
						onRenamed={(room) => {
							props.onRoomChanged?.(room);
							setRenamingRoom(undefined);
						}}
						onUnauthorized={() => props.onUnauthorized?.()}
					/>
				) : null}
				{deletingRoomInfo ? (
					<DeleteRoomFlow
						room={deletingRoomInfo}
						onDeleted={(id) => {
							setDeletingRoom(undefined);
							props.onRoomDeleted?.(id);
						}}
						onUnauthorized={() => props.onUnauthorized?.()}
						onClose={() => setDeletingRoom(undefined)}
					/>
				) : null}
				{renamingBot && bots ? (
					<RenameBotDialog
						bot={renamingBot}
						bots={bots}
						onClose={() => setRenaming(undefined)}
						onRenamed={(bot) => {
							props.onChanged?.(bot);
							setRenaming(undefined);
						}}
						onUnauthorized={() => props.onUnauthorized?.()}
					/>
				) : null}
				{replacing && bots ? (
					<ReplacePrimaryDialog
						bots={bots}
						opener={replacing.opener}
						onClose={() => setReplacing(undefined)}
						onSwapped={async () => {
							await props.onPrimaryChanged?.();
						}}
						onUnauthorized={() => props.onUnauthorized?.()}
					/>
				) : null}
				{deletingBot ? (
					<DeleteBotFlow
						slug={deletingBot.slug}
						name={displayName(deletingBot)}
						onDeleted={(slug) => {
							setDeleting(undefined);
							props.onDeleted?.(slug);
						}}
						onUnauthorized={() => props.onUnauthorized?.()}
						onClose={() => setDeleting(undefined)}
					/>
				) : null}
			</Suspense>
		</aside>
	);
}
