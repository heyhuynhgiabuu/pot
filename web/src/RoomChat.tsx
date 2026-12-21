// The chat column of one group chat (docs/design.md §4, §6; docs/group-chat-design.md §7): the header pill (stacked avatar,
// title, who is working), the room's log, and the same composer a bot's chat has (it sends and stops through the room's
// routes). Grok's layout (docs/design.md §13): the user's messages are right-aligned bubbles; a bot's is a left-aligned
// bubble under its small grey name, with its 20px avatar beside the bubble's last line, outside it; a member named in a
// message is a chip with the member's tiny avatar; a quiet centred "Today 9:33 AM" opens each day; notes are the
// one-line notice. Hover: reply and "⋯". All text is bot output: React text children only (the safe Markdown renderer for
// a bot's words, plain text for the user's own).
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { api, type BotInfo } from "./api.ts";
import { displayName } from "./avatar.ts";
import { Composer } from "./Composer.tsx";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { MentionsContext, MentionText } from "./Mentions.tsx";
import { Markdown } from "./markdown.tsx";
import { splitQuote } from "./message-actions.ts";
import { NavToggle } from "./NavToggle.tsx";
import {
	afterGrowthBelow,
	anchorHere,
	anchorStep,
	type PrependAnchor,
	placeAfterPrepend,
} from "./prepend-anchor.ts";
import { StackedAvatar } from "./RoomStack.tsx";
import {
	dayLabel,
	defaultReplier,
	memberBusy,
	pillStatus,
	type RoomInfo,
	type RoomItem,
	roleOf,
	roomFailures,
	roomPlaceholder,
	roomRows,
	roomTranscript,
	workingLine,
	workingMembers,
	workingSince,
} from "./rooms.ts";
import { isReaderScroll, moveToOwnEnd, nextSeenThrough, type OwnEnd } from "./stick-on-resize.ts";
import { MessageActions, type ReplyTarget, useNow } from "./Timeline.tsx";
import { formatDuration } from "./turns.ts";
import type { RoomHandle } from "./useRoom.ts";
import { useRoomCards } from "./useRoomCards.ts";
import {
	type OpenCard,
	type OpenRoomEntry,
	useRoomOpenCard,
	useRoomOpenEntry,
} from "./useRoomOpenCard.ts";
import { useShownPlace } from "./useShownPlace.ts";
import { useStickOnResize } from "./useStickOnResize.ts";

/** The words under the title while a bot works: the seconds tick for the eye only (no announcement every second). */
function RoomWorking({ text, since }: { text: string; since: number | undefined }) {
	const now = useNow(true);
	if (since === undefined) return <>{text}</>;
	return (
		<>
			{text}
			<span aria-hidden="true"> · {formatDuration(Math.max(0, now - since))}</span>
		</>
	);
}

function RoomHeader(props: {
	room: RoomInfo;
	roles: (slug: string) => string;
	status: string;
	busy: boolean;
	since: number | undefined;
	onOpenNav: () => void;
	/** The info pane is open; the pill is its toggle. */
	infoOpen: boolean;
	onToggleInfo: () => void;
}) {
	const { room, roles, status, busy, since } = props;
	const pillState =
		status === tr("Reconnecting…")
			? { tone: "warn", label: tr("reconnecting") }
			: busy
				? { tone: "ok", label: tr("working") }
				: room.readOnly
					? { tone: "idle", label: tr("no bots left") }
					: status !== tr("Ready")
						? { tone: "bad", label: tr("didn't finish") }
						: { tone: "idle", label: tr("idle") };
	return (
		<header className="chat-head">
			<NavToggle onClick={props.onOpenNav} />
			<h1 tabIndex={-1}>
				<button
					type="button"
					className="bot-pill"
					aria-expanded={props.infoOpen}
					aria-controls="info-pane"
					onClick={props.onToggleInfo}
				>
					<StackedAvatar members={room.members} roleOf={roles} size={32} />
					<span className="pill-text">
						<span className="pill-line1">
							<span className="pill-name">{room.title}</span>
							<span className={`pill-dot ${pillState.tone}`} aria-hidden="true" />
							<span className="pill-state">{pillState.label}</span>
						</span>
						<span className="pill-sub">{tr("Group chat")}</span>
					</span>
					<span className="pill-chevron" aria-hidden="true">
						<Icon name="chevron-right" size={14} />
					</span>
				</button>
			</h1>
			{/* Nothing while all is well; who is working or failed is beside the pill. */}
			<div
				className="status-words"
				role="status"
				title={status === tr("Ready") && !busy ? undefined : status}
			>
				{busy ? (
					<RoomWorking text={status} since={since} />
				) : status === tr("Ready") ? null : (
					status
				)}
			</div>
		</header>
	);
}

/** Nothing said yet: who is in it, and how to say who answers. */
function EmptyRoom(props: {
	room: RoomInfo;
	roles: (slug: string) => string;
	primary: string | undefined;
}) {
	const { room, roles, primary } = props;
	const replies = room.members.find(
		(member) => member.slug === defaultReplier(room.members, primary),
	);
	return (
		<div className="empty-chat">
			<StackedAvatar members={room.members} roleOf={roles} size={32} />
			<h2>{tr("Say hello to the group")}</h2>
			<p>
				{replies
					? tr("Type @ to pick who answers. If you don't, {name} does.", { name: replies.name })
					: tr("Type @ to pick who answers.")}
			</p>
		</div>
	);
}

/** The quiet line before the first message of a day: "Today 9:33 AM". */
function DaySeparator({ at }: { at: number }) {
	return <div className="day-sep">{dayLabel(at, Date.now())}</div>;
}

/** One message of the log: a bubble for the user, a labelled bubble with its avatar beside it for a bot, a notice for a note. */
function RoomMessage(props: {
	item: RoomItem;
	roles: (slug: string) => string;
	memberName: (slug: string) => string;
	onUnauthorized: () => void;
	onDecided: () => void;
	onReply: (target: ReplyTarget) => void;
}) {
	const { item, roles, onReply } = props;
	if (item.type === "note") return <div className="notice">{item.text}</div>;
	if (item.type === "approval")
		return (
			<ApprovalCard
				approval={item.approval}
				botName={props.memberName(item.approval.bot)}
				onUnauthorized={props.onUnauthorized}
				onDecided={props.onDecided}
			/>
		);
	if (item.type === "user") {
		const { quote, text } = splitQuote(item.text);
		return (
			<div className="bubble-row user msg" id={`entry-${item.key}`} tabIndex={-1}>
				<div className="msg-inner user">
					{quote === "" ? null : <div className="quote-chip">{quote}</div>}
					<div className="bubble user">
						<MentionText text={text} />
					</div>
					<MessageActions
						id={item.key}
						text={item.text}
						kind="user"
						what="this message"
						reactions={[]}
						noReact
						onReply={() => onReply({ id: item.key, text })}
					/>
				</div>
			</div>
		);
	}
	return (
		<div className="bubble-row room-bot msg" id={`entry-${item.key}`} tabIndex={-1}>
			<div className="bubble-label">{item.name}</div>
			<div className="msg-inner bot">
				<div className="room-bot-line">
					<Avatar slug={item.slug} name={item.name} role={roles(item.slug)} size={20} />
					<div className="bubble bot">
						<Markdown text={item.text} />
					</div>
				</div>
				<MessageActions
					id={item.key}
					text={item.text}
					kind="bot"
					what="this message"
					reactions={[]}
					noReact
					onReply={() =>
						onReply({ id: item.key, text: item.text, from: item.name, fromSlug: item.slug })
					}
				/>
			</div>
		</div>
	);
}

function TranscriptSkeleton() {
	return (
		<div className="skeletons" aria-hidden="true">
			<div className="skeleton bubble-sk" />
			<div className="skeleton line" />
			<div className="skeleton line short" />
		</div>
	);
}

export function RoomChat(props: {
	room: RoomInfo;
	/** Every bot: the avatars' glyphs come from the roles. */
	bots: readonly BotInfo[] | undefined;
	busyOf: (bot: BotInfo) => boolean;
	handle: RoomHandle;
	onUnauthorized: () => void;
	/** Something was sent or stopped: look at the room list again now. */
	onActivity: () => void;
	onOpenNav?: () => void;
	/** The info pane is open (App owns it; the header's pill toggles it). */
	infoOpen?: boolean;
	onToggleInfo?: () => void;
	/** Needs you's jump to a card of this group chat. */
	openCard?: OpenCard;
	/** Cmd+K jump to a message entry of this group chat. */
	openEntry?: OpenRoomEntry;
	onEntrySettled?: (nonce: number) => void;
	onEntryNotice?: (text: string) => void;
	/** Called when a message send succeeds. */
	onSend?: () => void;
}) {
	const { room, bots, busyOf, handle, onUnauthorized, onActivity } = props;
	const { log, status, error, loadingOlder, loadOlder, refresh } = handle;
	const scroller = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const stick = useRef(true);
	const anchor = useRef<PrependAnchor | undefined>(undefined);
	// A "Load older messages" load in flight: a pending anchor is kept through it and dropped once it ended with nothing
	// prepended. React commits the prepended page after the click's continuation has run, so the anchor cannot be cleared there.
	const paging = useRef(false);
	// Where the chat itself last scrolled to (its end then): its own scroll event must not count as the reader scrolling.
	const own = useRef<OwnEnd | undefined>(undefined);
	// What the reader looks at while older entries load. The anchor above is the fallback for when that text is gone.
	const shownPlace = useShownPlace(scroller);
	const [text, setText] = useState("");
	const [quote, setQuote] = useState<ReplyTarget | undefined>();
	const roles = (slug: string): string => roleOf(bots, slug);
	const items = useMemo(() => roomTranscript(log.entries), [log.entries]);
	const rows = useMemo(() => roomRows(items), [items]);
	const { announcement } = useRoomCards({
		items,
		members: room.members,
		loaded: log.loaded,
		refresh: () => void refresh(),
	});
	useRoomOpenCard({
		openCard: props.openCard,
		loaded: log.loaded,
		count: log.entries.length,
		hasOlder: log.nextBefore !== undefined,
		loadingOlder,
		error,
		loadOlder,
		onPlaced: () => {
			stick.current = false;
		},
	});
	useRoomOpenEntry({
		container: scroller,
		openEntry: props.openEntry,
		loaded: log.loaded,
		needsRefetch: log.needsRefetch,
		count: log.entries.length,
		hasOlder: log.nextBefore !== undefined,
		loadingOlder,
		error,
		loadOlder,
		onBeforeLoadOlder: () => {
			anchor.current = undefined;
			shownPlace.forget();
		},
		onPlaced: () => {
			stick.current = false;
		},
		onSettled: props.onEntrySettled,
		onNotFound: () => props.onEntryNotice?.(tr("That message is no longer in this chat.")),
		onLoadFailed: () =>
			props.onEntryNotice?.(tr("That message couldn't be opened right now. Try again.")),
		onTooFar: () =>
			props.onEntryNotice?.(tr("That message is further back — scroll up to load older messages.")),
	});
	const isBusy = memberBusy(bots, busyOf);
	const activeMembers = room.busy ? room.members.filter((member) => isBusy(member.slug)) : [];
	const working = workingMembers(room, isBusy);
	const failed = room.busy ? [] : roomFailures(log.entries, room.members);
	const line = pillStatus({
		connection:
			status === "live" ? "live" : status === "connecting" ? "connecting" : "reconnecting",
		busy: room.busy,
		working,
		failed,
		readOnly: room.readOnly,
	});
	const since = workingSince(log.entries);
	const firstKey = log.entries[0]?.id ?? 0;
	const newestEntryId = log.entries.at(-1)?.id ?? 0;
	// The newest own message, wherever the replies that followed it put it (a fast bot's reply can land in the same update).
	const lastOwnEntry = log.entries.findLast((entry) => entry.kind === "user")?.id;
	// The newest entry the chat has brought into view: everything on the first loaded page, then each own message it
	// followed. An own message that an older page adds later is older than this, so it never counts as new.
	const seenThrough = useRef<number | undefined>(undefined);
	const mentions = useMemo(
		() => room.members.map((member) => ({ ...member, role: roleOf(bots, member.slug) })),
		[room.members, bots],
	);

	// Older entries were prepended: keep what the reader looks at where it is. The owner's own new message: follow it
	// wherever the reader was. Other new output: follow it while at the bottom.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on every transcript change by design
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		const sight = nextSeenThrough(seenThrough.current, log.loaded, newestEntryId, lastOwnEntry);
		seenThrough.current = sight.seen;
		if (sight.follow) {
			stick.current = true;
			// The reader's own message wins over an older page they asked for just before: that page must not pull them back.
			anchor.current = undefined;
			shownPlace.forget();
		}
		const pending = anchor.current;
		if (pending) {
			const step = anchorStep(pending, firstKey, paging.current);
			if (step === "place") {
				// By the element the reader looks at, when it is still there: a card drawn at its first entry moves from
				// below the reader to above without changing the transcript's height.
				if (!shownPlace.restore(pending.height)) el.scrollTop = placeAfterPrepend(el, pending);
				// One load can bring several pages, each its own render: the next page needs the anchor again.
				anchor.current = paging.current ? anchorHere(el, firstKey) : undefined;
				if (!paging.current) shownPlace.forget();
				return;
			}
			if (step === "drop") {
				anchor.current = undefined;
				shownPlace.forget();
			}
			// A reply landed below while the page loads: only what lands above may move the reader.
			else anchor.current = afterGrowthBelow(pending, el);
		}
		if (stick.current) moveToOwnEnd(el, own);
	}, [
		log.entries.length,
		firstKey,
		newestEntryId,
		lastOwnEntry,
		room.busy,
		loadingOlder,
		log.loaded,
	]);
	// The composer's own lines (a sending error, the busy hint while members work), or a message that grows with no new
	// entry, change the scroller or its content: the effect above does not run. While an older page loads, whatever makes
	// the chat taller below (a reply, with no entry change of its own) must not be taken for the page.
	const resizeHears = useCallback(() => {
		const el = scroller.current;
		if (el && anchor.current) anchor.current = afterGrowthBelow(anchor.current, el);
	}, []);
	useStickOnResize(scroller, stick, own, resizeHears);

	const older = async (): Promise<void> => {
		const el = scroller.current;
		// A second click before the button is disabled would end the first load's mark early.
		if (!el || paging.current) return;
		anchor.current = anchorHere(el, firstKey);
		shownPlace.remember();
		paging.current = true;
		try {
			await loadOlder();
		} finally {
			paging.current = false;
		}
	};

	return (
		<div className="chat room-chat">
			<RoomHeader
				room={room}
				roles={roles}
				status={line}
				busy={room.busy && status !== "reconnecting"}
				since={since}
				onOpenNav={props.onOpenNav ?? (() => {})}
				infoOpen={props.infoOpen === true}
				onToggleInfo={props.onToggleInfo ?? (() => {})}
			/>
			<div
				className="transcript"
				ref={scroller}
				onScroll={(event) => {
					const el = event.currentTarget;
					// The chat's jump to the end reports itself as a scroll event; if something grew in the same frame, that
					// event finds the chat short of its new end: not the reader scrolling up.
					if (isReaderScroll(el, own)) {
						// A reader who moves while older entries load still gets to look at the same content once they are in.
						if (anchor.current) anchor.current.top = el.scrollTop;
						shownPlace.follow();
						stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
					}
				}}
			>
				<MentionsContext.Provider value={mentions}>
					<div className="column">
						{log.nextBefore !== undefined ? (
							<button
								type="button"
								className="ghost small older"
								disabled={loadingOlder}
								onClick={() => void older()}
							>
								{loadingOlder ? tr("Loading…") : tr("Load older messages")}
							</button>
						) : null}
						{!log.loaded ? <TranscriptSkeleton /> : null}
						{log.loaded && rows.length === 0 ? (
							<EmptyRoom
								room={room}
								roles={roles}
								primary={bots?.find((bot) => bot.primary)?.slug}
							/>
						) : null}
						{rows.map((row) =>
							row.type === "day" ? (
								<DaySeparator key={row.key} at={row.at} />
							) : (
								<RoomMessage
									key={row.item.key}
									item={row.item}
									roles={roles}
									memberName={(slug) => {
										const member = room.members.find((candidate) => candidate.slug === slug);
										if (member) return member.name;
										const bot = bots?.find((candidate) => candidate.slug === slug);
										return bot ? displayName(bot) : slug;
									}}
									onUnauthorized={onUnauthorized}
									onDecided={onActivity}
									onReply={(target) => {
										setQuote(target);
										input.current?.focus();
									}}
								/>
							),
						)}
						{room.busy && log.loaded ? (
							<div className="status-row" aria-hidden="true">
								{activeMembers.length > 0 ? (
									<span className="room-status-avatars">
										{activeMembers.slice(0, 3).map((member) => (
											<Avatar
												key={member.slug}
												slug={member.slug}
												name={member.name}
												role={roles(member.slug)}
												size={24}
												state="thinking"
												badge={false}
											/>
										))}
									</span>
								) : null}
								<span className="live-status-label shimmer">
									{working.length > 0 ? `${workingLine(working)}…` : tr("Working…")}
								</span>
							</div>
						) : null}
						{error ? (
							<Alert message={tr("Something went wrong loading the messages.")} details={error} />
						) : null}
					</div>
				</MentionsContext.Provider>
			</div>
			<div className="dock">
				<div className="sr-only" role="status">
					{announcement}
				</div>
				{room.readOnly ? (
					<p className="quiet room-readonly">{tr("No bots are left in this group chat.")}</p>
				) : (
					<Composer
						botName={tr("the group")}
						busy={room.busy}
						text={text}
						onText={setText}
						inputRef={input}
						onUnauthorized={onUnauthorized}
						onOpenSites={() => {}}
						quote={quote}
						onQuote={setQuote}
						placeholder={roomPlaceholder(room)}
						busyHint={tr("The bots are working — your message waits its turn")}
						label={tr("Message to the group")}
						mentions={mentions}
						send={async (body, id) => {
							await api.sendRoom(room.id, body, id);
							props.onSend?.();
							onActivity();
						}}
						abort={async () => {
							await api.stopRoom(room.id);
							onActivity();
						}}
					/>
				)}
			</div>
		</div>
	);
}
