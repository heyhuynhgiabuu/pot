// The chat column of one bot (docs/design.md §4, §6, §8): header (the bot pill), timeline, composer. Every piece of text
// from the server is rendered as a React text child (escaped): there is no raw HTML anywhere. The timeline itself
// (turns, steps, answer prose, bubbles) is Timeline.tsx, built from the pure model in turns.ts; this file owns the
// header, scrolling, the empty state and the draft the starter chips fill.
import {
	Component,
	type DragEvent,
	type ReactNode,
	type RefObject,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Alert } from "./Alert.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { questionOpen, retryEligible } from "./answer-actions.ts";
import type { JobInfo } from "./api.ts";
import { type ApprovalInfo, api, type BotInfo, newRequestId, UnauthorizedError } from "./api.ts";
import { cardKey } from "./approvals.ts";
import { type AvatarState, accentClass, displayName, roleTitle, storedAvatar } from "./avatar.ts";
import { watchGaze } from "./avatar-gaze.ts";
import { externalBrowserLinkUrl } from "./browser-link.ts";
import { Composer } from "./Composer.tsx";
import { isRoleCard } from "./cards.ts";
import { guardSlash } from "./composer.ts";
import { firstSentence } from "./format.ts";
import { tr } from "./i18n.ts";
import { Avatar, AvatarsContext, Icon } from "./icons.tsx";
import { LazyBoundary, type LazyReset, lazyScreen } from "./LazyBoundary.tsx";
import {
	attachmentForLightbox,
	closeLightbox,
	lightboxForChat,
	lightboxName,
	lightboxPlaceholder,
	lightboxSnapshot,
	subscribeLightbox,
} from "./lightbox-state.ts";
import { NavToggle } from "./NavToggle.tsx";
import type { Loaded } from "./Panels.tsx";
import { ShareTrigger } from "./ShareTrigger.tsx";
import type { AttachmentDto, QueuedMessageDto } from "./state.ts";
import type { ReplyTarget } from "./Timeline.tsx";
import { TurnView } from "./Timeline.tsx";
import { buildTimeline, stepsExpanded, type Turn, workingPhrase } from "./turns.ts";
import type { Chat as ChatHandle } from "./useChat.ts";
import { useChatApprovals } from "./useChatApprovals.ts";
import { useChatAvatar } from "./useChatAvatar.ts";
import { useChatScroll } from "./useChatScroll.ts";
import { useComposeFill } from "./useComposeFill.ts";

const STARTERS = ["What can you help me with?", "Help me plan my day", "Explain something to me"];
const [QueuedMessages, resetQueuedMessages] = lazyScreen(() =>
	import("./QueuedMessages.tsx").then((mod) => mod.QueuedMessages),
);
const [JobCard, resetJobCard] = lazyScreen(() => import("./Jobs.tsx").then((mod) => mod.JobCard));
const [RoutineMissed, resetRoutineMissed] = lazyScreen(() =>
	import("./RoutineMissed.tsx").then((mod) => mod.RoutineMissed),
);
const [RoutineSuggestionCard, resetRoutineSuggestionCard] = lazyScreen(() =>
	import("./RoutineSuggestionCard.tsx").then((mod) => mod.RoutineSuggestionCard),
);
const [SpendLimitCard, resetSpendLimitCard] = lazyScreen(() =>
	import("./SpendLimitCard.tsx").then((mod) => mod.SpendLimitCard),
);
const [WeeklyLimitCard, resetWeeklyLimitCard] = lazyScreen(() =>
	import("./SpendLimitCard.tsx").then((mod) => mod.WeeklyLimitCard),
);
const [ShareCard, resetShareCard] = lazyScreen(() =>
	import("./ShareCard.tsx").then((mod) => mod.ShareCard),
);
const [LightboxDialog, resetLightbox] = lazyScreen(() =>
	import("./lightbox.tsx").then((mod) => mod.LightboxDialog),
);

type QueuedBoundaryProps = {
	count: number;
	resetKey: string;
	onReset: LazyReset;
	onReload?: () => void;
	children: ReactNode;
};

type QueuedBoundaryState = {
	failed: boolean;
	prevKey: string;
};

/** Inline non-blocking error boundary for auto-mounted QueuedMessages (avoids Modal inside `inert` app shell). */
export class QueuedBoundary extends Component<QueuedBoundaryProps, QueuedBoundaryState> {
	override state: QueuedBoundaryState = { failed: false, prevKey: this.props.resetKey };
	private mountGen = this.props.onReset.generation?.();

	static getDerivedStateFromError(): Partial<QueuedBoundaryState> {
		return { failed: true };
	}

	static getDerivedStateFromProps(
		props: QueuedBoundaryProps,
		state: QueuedBoundaryState,
	): Partial<QueuedBoundaryState> | null {
		if (props.count === 0 || props.resetKey !== state.prevKey) {
			if (!state.failed && props.resetKey === state.prevKey) return null;
			return { failed: false, prevKey: props.resetKey };
		}
		return null;
	}

	override componentDidMount(): void {
		const currentGen = this.props.onReset.generation?.();
		if (
			this.state.failed &&
			this.mountGen !== undefined &&
			currentGen !== undefined &&
			currentGen !== this.mountGen
		) {
			this.mountGen = currentGen;
			this.setState({ failed: false });
		}
	}

	override componentDidUpdate(
		_prevProps: QueuedBoundaryProps,
		prevState: QueuedBoundaryState,
	): void {
		if (prevState.failed && !this.state.failed) this.props.onReset();
	}

	override componentWillUnmount(): void {
		if (this.state.failed) this.props.onReset();
	}

	private handleRetry = (): void => {
		this.props.onReset();
		this.setState({ failed: false });
	};

	private handleReload = (): void => {
		if (this.props.onReload) this.props.onReload();
		else window.location.reload();
	};

	override render(): ReactNode {
		if (this.props.count > 0 && this.state.failed) {
			return (
				<div className="queued-tray" role="alert">
					<div className="note">
						<span className="note-icon" aria-hidden="true">
							<Icon name="alert" />
						</span>
						<p>{tr("Queued messages ({count}) couldn't load.", { count: this.props.count })}</p>
						<div className="note-actions">
							<button type="button" className="ghost small" onClick={this.handleRetry}>
								{tr("Retry")}
							</button>
							<button type="button" className="ghost small" onClick={this.handleReload}>
								{tr("Reload page")}
							</button>
						</div>
					</div>
				</div>
			);
		}
		return this.props.children;
	}
}

type TimelineCardBoundaryProps = {
	resetKey: string;
	retryGen?: number;
	onReset: LazyReset;
	onRetry?: () => void;
	onError?: () => void;
	onClearError?: () => void;
	onReload?: () => void;
	children: ReactNode;
};

type TimelineCardBoundaryState = {
	error: Error | undefined;
};

/** Inline non-blocking error boundary for lazy timeline cards (never mounts a Modal inside `.app`). */
export class TimelineCardBoundary extends Component<
	TimelineCardBoundaryProps,
	TimelineCardBoundaryState
> {
	override state: TimelineCardBoundaryState = { error: undefined };
	private activeGen = this.props.onReset.generation?.();
	private suppressedError: Error | undefined;

	static getDerivedStateFromError(error: Error): Partial<TimelineCardBoundaryState> {
		return { error };
	}

	override componentDidCatch(error: Error): void {
		if (error === this.suppressedError) {
			this.suppressedError = undefined;
			return;
		}
		const currentGen = this.props.onReset.generation?.();
		if (this.activeGen !== undefined && currentGen !== undefined && currentGen !== this.activeGen) {
			return;
		}
		this.props.onError?.();
	}

	override componentDidMount(): void {
		const currentGen = this.props.onReset.generation?.();
		if (
			this.state.error !== undefined &&
			this.activeGen !== undefined &&
			currentGen !== undefined &&
			currentGen !== this.activeGen
		) {
			this.suppressedError = this.state.error;
			this.activeGen = currentGen;
			this.props.onClearError?.();
			this.setState({ error: undefined });
		} else if (this.state.error === undefined && currentGen !== undefined) {
			this.activeGen = currentGen;
		}
	}

	override componentDidUpdate(
		prevProps: TimelineCardBoundaryProps,
		prevState: TimelineCardBoundaryState,
	): void {
		if (this.state.error !== undefined) {
			if (prevProps.resetKey !== this.props.resetKey) {
				this.props.onReset();
				this.suppressedError = undefined;
				this.activeGen = this.props.onReset.generation?.();
				this.props.onClearError?.();
				this.setState({ error: undefined });
			} else if (prevProps.retryGen !== this.props.retryGen) {
				// Sibling boundary clicked Retry and already called onReset() once.
				this.suppressedError = undefined;
				this.activeGen = this.props.onReset.generation?.();
				this.props.onClearError?.();
				this.setState({ error: undefined });
			}
		} else if (prevState.error !== undefined) {
			this.suppressedError = undefined;
			this.activeGen = this.props.onReset.generation?.();
		}
	}

	override componentWillUnmount(): void {
		if (this.state.error !== undefined) {
			this.props.onReset();
			this.props.onClearError?.();
		}
	}

	private handleRetry = (): void => {
		this.props.onReset();
		this.suppressedError = undefined;
		this.activeGen = this.props.onReset.generation?.();
		this.props.onClearError?.();
		this.props.onRetry?.();
		this.setState({ error: undefined });
	};

	private handleReload = (): void => {
		if (this.props.onReload) this.props.onReload();
		else window.location.reload();
	};

	override render(): ReactNode {
		if (this.state.error !== undefined) {
			return (
				<div className="note" role="alert">
					<span className="note-icon" aria-hidden="true">
						<Icon name="alert" />
					</span>
					<p>{tr("This card couldn't load.")}</p>
					<div className="note-actions">
						<button type="button" className="ghost small" onClick={this.handleRetry}>
							{tr("Retry")}
						</button>
						<button type="button" className="ghost small" onClick={this.handleReload}>
							{tr("Reload page")}
						</button>
					</div>
				</div>
			);
		}
		return this.props.children;
	}
}

function MountedPing({ onMount }: { onMount: () => void }) {
	useEffect(() => {
		onMount();
	}, [onMount]);
	return null;
}

function ChatHeader(props: {
	bot: BotInfo;
	name: string;
	title: string | undefined;
	failed: boolean;
	busy: boolean;
	connection: "live" | "connecting" | "reconnecting";
	/** The avatar's state (avatar.ts `avatarState`): the pill's avatar acts it out. */
	state: AvatarState;
	/** Live run state for the pill's Line 1 indicator even while the header avatar yields. */
	liveState: AvatarState;
	onOpenNav: () => void;
	/** The info pane is open; the pill is its toggle. */
	infoOpen: boolean;
	onToggleInfo: () => void;
	/** The Share menu (docs/share-plan.md slice S6), at the right end of a bot's own chat header. */
	share?: ReactNode;
	/** Optional live browser pill (docs/browser-design.md Slice 3), beside Share when a browser tab or handoff is active. */
	browserPill?: ReactNode;
}) {
	const { bot, name, title, failed, busy, connection, state, liveState } = props;
	const header = useRef<HTMLElement>(null);
	useEffect(() => (header.current ? watchGaze(header.current) : undefined), []);
	// The words may be cut with an ellipsis (a narrow header beside the open pane): the full text is in the tooltip.
	// While a run works the header status-words stay quiet (owner decision 2026-11-22): the transcript's one working line
	// says it, and the pill's avatar yields while Line 1 shows the compact state dot + word.
	const words =
		connection !== "live" ? tr("Reconnecting…") : failed ? tr("Didn't finish") : undefined;
	const pillState =
		connection !== "live"
			? { tone: "warn", label: tr("reconnecting") }
			: failed
				? { tone: "bad", label: tr("didn't finish") }
				: liveState === "approval"
					? { tone: "attention", label: tr("waiting for approval") }
					: liveState === "retrying"
						? { tone: "warn", label: tr("retrying") }
						: liveState === "tool"
							? { tone: "ok", label: tr("running tool") }
							: busy
								? { tone: "ok", label: tr("working") }
								: { tone: "idle", label: tr("idle") };
	const status = (
		<div className="status-words" role="status" title={words}>
			{words ?? null}
		</div>
	);
	return (
		<header ref={header} className={props.share ? "chat-head with-share" : "chat-head"}>
			<NavToggle onClick={props.onOpenNav} />
			<h1 tabIndex={-1}>
				<button
					type="button"
					className="bot-pill"
					aria-expanded={props.infoOpen}
					aria-controls="info-pane"
					onClick={props.onToggleInfo}
				>
					<Avatar
						slug={bot.slug}
						name={name}
						role={bot.role}
						size={bot.primary ? 40 : 32}
						state={state}
					/>
					<span className="pill-text">
						<span className="pill-line1">
							<span className="pill-name">{name}</span>
							<span className={`pill-dot ${pillState.tone}`} aria-hidden="true" />
							<span className="pill-state">{pillState.label}</span>
						</span>
						{title ? <span className="pill-sub role-title">{title}</span> : null}
					</span>
					<span className="pill-chevron" aria-hidden="true">
						<Icon name="chevron-right" size={14} />
					</span>
				</button>
			</h1>
			{/* One line beside the pill: nothing when all is well; what needs attention sits beside Share in the right cell. */}
			{props.share || props.browserPill ? (
				<div className="head-end">
					{status}
					{props.browserPill}
					{props.share}
				</div>
			) : (
				status
			)}
		</header>
	);
}

/** Nothing said yet: who this is, what it does in one plain sentence, and three things to try. */
function EmptyChat(props: { bot: BotInfo; name: string; onPick: (text: string) => void }) {
	const { bot, name, onPick } = props;
	const line = firstSentence(bot.role);
	return (
		<div className="empty-chat">
			<Avatar slug={bot.slug} name={name} role={bot.role} size={40} />
			<h2>{tr("Say hello to {name}", { name })}</h2>
			{line ? <p>{line}</p> : null}
			{bot.model === null ? null : (
				<div className="starters">
					{STARTERS.map((text) => {
						const shown = tr(text);
						return (
							<button
								type="button"
								className="chip-button"
								key={text}
								onClick={() => onPick(shown)}
							>
								{shown}
							</button>
						);
					})}
				</div>
			)}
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

export function Chat(props: {
	bot: BotInfo;
	handle: ChatHandle;
	bots?: readonly BotInfo[];
	openEntry?: { id: number; fallbackId?: number; nonce: number };
	onEntryNotFound?: () => void;
	onEntryLoadFailed?: () => void;
	onEntryTooFar?: () => void;
	onEntrySettled?: (nonce: number) => void;
	/** The Needs you inbox's jump to an approval card (issue 29): scroll to and focus `approval-<conversation>:<id>`. */
	openCard?: { conversation: number; id: string; nonce: number };
	jobs?: Loaded<JobInfo[]>;
	timeline?: ReturnType<typeof buildTimeline>;
	onJobsChanged?: () => void;
	onUnauthorized: () => void;
	/** Opens the bot's Settings page at its Websites section with the add field focused (an error action, the slash note). */
	onOpenSites: () => void;
	/** Opens the sidebar drawer (narrow screens). */
	onOpenNav?: () => void;
	/** The bot changed (Apply on a proposed role): the app updates its list, so the pill and the title follow. */
	onBotChanged?: (bot: BotInfo) => void;
	/** The info pane is open (App owns it; the header's pill toggles it). */
	infoOpen?: boolean;
	onToggleInfo?: () => void;
	/** The info pane's "Create a routine": a new `n` puts `text` in the composer (a draft being typed stays) and focuses it. */
	compose?: { text: string; n: number };
	/** Every card still waiting, of every bot (App reads it: `api.pendingApprovals`); this chat takes its own bot's. */
	pending?: readonly ApprovalInfo[];
	/** Ask App to read the pending list again (after a decision, a card raised, a new message, an expiry). */
	onApprovalsChanged?: () => void;
	/** Open Connect apps at `server` (from a `connect:` card). */
	onConnectApp?: (server: string) => void;
	/** Optional live browser pill shown in the chat header when a browser tab or handoff is active. */
	browserPill?: ReactNode;
	/** Programmatically attach a file (e.g. Live Browser screenshot) into the composer chips. */
	incomingFile?: { file: File; n: number };
	/** Already-uploaded workspace files attached from the Library pane or preview modal. */
	incomingAttachments?: { items: readonly AttachmentDto[]; n: number };
	/** Open an external http/https link from the chat transcript in the live browser side pane. */
	onOpenBrowserUrl?: (url: string) => void;
	/** Ref populated by ShareMenu so the mobile Info Pane can open it after closing. */
	shareOpenRef?: RefObject<(() => void) | null>;
	/** Called when a message send succeeds. */
	onSend?: () => void;
}) {
	const { bot, handle, onUnauthorized, onOpenSites } = props;
	const slug = bot.slug;
	const botName = displayName(bot);
	const botNames = useMemo(
		() => new Map(props.bots?.map((one) => [one.slug, displayName(one)])),
		[props.bots],
	);
	const title = roleTitle(bot.role);
	// The colour the user's bubbles take: the stored avatar's palette colour (as the pill draws it), else the derived disc's.
	const avatars = useContext(AvatarsContext);
	const accent = accentClass(slug, avatars.get(slug) ?? storedAvatar(bot.avatar));
	const { chat, status, error, loadingOlder, loadOlder } = handle;
	const [stepChoices, setStepChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
	const [notice, setNotice] = useState<string | undefined>();
	// A reaction that could not be saved: its own line, not a failed send's ("Couldn't send that." would be a lie).
	const [reactError, setReactError] = useState<string | undefined>();
	// The share card's own line ("Link has been copied to clipboard", "Template deleted"), and a counter that makes every
	// card read the share state again after one of them published or the header's Share menu changed something
	// (docs/share-plan.md D7, slice S3; the menu is slice S6).
	const [shareNotice, setShareNotice] = useState<
		{ message: string; details?: string; bad?: boolean } | undefined
	>();
	const [shareKey, setShareKey] = useState(0);
	// The message a reply quotes (P3a): UI state only, the chip above the composer. Cleared on send, on ×, on Esc.
	const [quote, setQuote] = useState<ReplyTarget | undefined>();
	const [restoredAttachments, setRestoredAttachments] = useState<
		{ items: readonly AttachmentDto[]; n: number } | undefined
	>();
	const [droppedFiles, setDroppedFiles] = useState<
		{ files: readonly File[]; n: number } | undefined
	>();
	const [draggingFiles, setDraggingFiles] = useState(false);
	const [jobCardTick, setJobCardTick] = useState(0);
	const [failedJobEntries, setFailedJobEntries] = useState<ReadonlySet<number>>(() => new Set());
	const [retryGens, setRetryGens] = useState({
		job: 0,
		suggestion: 0,
		missed: 0,
		spendLimit: 0,
		weeklyLimit: 0,
		share: 0,
	});
	const bumpJobCardTick = useCallback(() => setJobCardTick((n) => n + 1), []);
	const markJobCardFailed = useCallback((entry: number) => {
		setFailedJobEntries((prev) => {
			if (prev.has(entry)) return prev;
			const next = new Set(prev);
			next.add(entry);
			return next;
		});
	}, []);
	const clearJobCardFailed = useCallback((entry: number) => {
		setFailedJobEntries((prev) => {
			if (!prev.has(entry)) return prev;
			const next = new Set(prev);
			next.delete(entry);
			return next;
		});
	}, []);
	const onJobCardRetry = useCallback(() => {
		setRetryGens((g) => ({ ...g, job: g.job + 1 }));
	}, []);
	const onSuggestionRetry = useCallback(
		() => setRetryGens((g) => ({ ...g, suggestion: g.suggestion + 1 })),
		[],
	);
	const onMissedRetry = useCallback(
		() => setRetryGens((g) => ({ ...g, missed: g.missed + 1 })),
		[],
	);
	const onSpendLimitRetry = useCallback(
		() => setRetryGens((g) => ({ ...g, spendLimit: g.spendLimit + 1 })),
		[],
	);
	const onWeeklyLimitRetry = useCallback(
		() => setRetryGens((g) => ({ ...g, weeklyLimit: g.weeklyLimit + 1 })),
		[],
	);
	const onShareCardRetry = useCallback(
		() => setRetryGens((g) => ({ ...g, share: g.share + 1 })),
		[],
	);
	const dragDepth = useRef(0);
	const lastIncomingAttachments = useRef(0);
	useEffect(() => {
		const next = props.incomingAttachments;
		if (!next || next.items.length === 0 || next.n === lastIncomingAttachments.current) return;
		lastIncomingAttachments.current = next.n;
		setRestoredAttachments((prev) => ({ items: next.items, n: (prev?.n ?? 0) + 1 }));
	}, [props.incomingAttachments]);

	const canDropFiles = bot.model !== null;
	useEffect(() => {
		if (!canDropFiles) {
			dragDepth.current = 0;
			setDraggingFiles(false);
		}
	}, [canDropFiles]);
	useEffect(() => {
		if (!draggingFiles) return;
		const reset = (): void => {
			dragDepth.current = 0;
			setDraggingFiles(false);
		};
		window.addEventListener("dragend", reset);
		window.addEventListener("drop", reset);
		window.addEventListener("blur", reset);
		return () => {
			window.removeEventListener("dragend", reset);
			window.removeEventListener("drop", reset);
			window.removeEventListener("blur", reset);
		};
	}, [draggingFiles]);
	const hasDraggedFiles = (event: DragEvent<HTMLDivElement>): boolean =>
		Array.from(event.dataTransfer?.types ?? []).includes("Files");
	const onDragEnter = (event: DragEvent<HTMLDivElement>): void => {
		if (!canDropFiles || !hasDraggedFiles(event)) return;
		event.preventDefault();
		dragDepth.current += 1;
		setDraggingFiles(true);
	};
	const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
		if (!canDropFiles || !hasDraggedFiles(event)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
	};
	const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
		if (!canDropFiles || dragDepth.current === 0) return;
		event.preventDefault();
		dragDepth.current = Math.max(0, dragDepth.current - 1);
		if (dragDepth.current === 0) setDraggingFiles(false);
	};
	const onDrop = (event: DragEvent<HTMLDivElement>): void => {
		dragDepth.current = 0;
		setDraggingFiles(false);
		if (!canDropFiles || !hasDraggedFiles(event)) return;
		event.preventDefault();
		const files = Array.from(event.dataTransfer?.files ?? []);
		if (files.length > 0) {
			setDroppedFiles((prev) => ({ files, n: (prev?.n ?? 0) + 1 }));
		}
	};
	// The app's one lightbox (slice 9): it lives in module state and outlives a bot switch, so this chat takes only its
	// own, for the overlay, the composer and Send alike. A group chat mounts none: its messages carry no file chips.
	const lightboxState = lightboxForChat(
		useSyncExternalStore(subscribeLightbox, lightboxSnapshot, lightboxSnapshot),
		slug,
	);
	// What the composer needs: the words for its field, and the way to get the open image into `uploads/` for the send.
	const lightbox = lightboxPlaceholder(lightboxState, slug);
	const lightboxForComposer =
		lightbox === undefined
			? undefined
			: {
					name: lightboxName(lightboxState),
					attach: () => Promise.resolve(attachmentForLightbox(lightboxState)),
				};
	// "Something else" on a card: the next typed message answers that card (UI state; the composer shows a chip).
	const [answering, setAnswering] = useState<{ id: number; question: string } | undefined>();
	const timeline = useMemo(
		() => props.timeline ?? buildTimeline(chat.entries, chat.live, botNames),
		[props.timeline, chat.entries, chat.live, botNames],
	);
	// The newest turn (a quiet notice after it does not change what the header says).
	const lastTurn = timeline.findLast((item): item is Turn => item.type === "turn");
	// Busy and nothing streamed yet: the open turn's one working line ("Thinking…") is the indicator. A running step (or
	// a retry) names what is going on there.
	const working = lastTurn?.open ? lastTurn : undefined;
	// Approval cards (M3b). Cards the stream does not tell about: a new message or Start over cancels the chat's pending cards
	// and a card past its time expires, and neither appends an entry. So the newest page is read again when a user message
	// or a reset arrives with a card pending (the server cancels in the same commit as the admission), when the earliest
	// `expiresAt` passes, and whenever the pending list (read on a timer too) no longer holds a card this chat shows as pending.
	const onApprovalsChanged = props.onApprovalsChanged;
	const { pendingInView, strip, jobApprovals, announcement } = useChatApprovals({
		slug,
		botName,
		chat,
		timeline,
		pending: props.pending,
		onApprovalsChanged,
		refresh: handle.refresh,
	});
	const firstKey = chat.entries[0]?.id ?? 0;
	const newestEntryId = chat.entries.at(-1)?.id ?? 0;
	// The newest own message, wherever the answers that followed it put it (a fast bot's answer can land in the same update).
	const lastOwnEntry = chat.entries.findLast((entry) => entry.kind === "user")?.id;
	const liveSig = `${chat.live.partial?.length ?? 0}/${chat.live.tools.length}/${chat.live.nested?.length ?? 0}/${chat.live.busy}`;
	const failed =
		!chat.live.busy && lastTurn?.failure !== undefined && lastTurn.failure.reason !== "aborted";
	const state = useChatAvatar({
		failed,
		approval: pendingInView.length > 0,
		busy: chat.live.busy,
		working,
		closingFailure: lastTurn?.failure,
	});

	const { input, text, setText } = useComposeFill(props.compose);

	const toggleSteps = (turn: Turn): void =>
		setStepChoices((previous) => new Map(previous).set(turn.key, !stepsExpanded(turn, previous)));
	// One request id per failed turn: a double click, or a click after a lost response, never sends the prompt twice
	// (the server dedupes by id); clicks while a send is in flight are ignored.
	const retrying = useRef<{ key: string; id: string; inFlight: boolean } | undefined>(undefined);
	const retry = async ({ key: turnKey, prompt }: Turn): Promise<void> => {
		if (!prompt) return;
		const current = retrying.current?.key === turnKey ? retrying.current : undefined;
		if (current?.inFlight) return;
		const attempt = { key: turnKey, id: current?.id ?? newRequestId(), inFlight: true };
		retrying.current = attempt;
		setNotice(undefined);
		try {
			if (prompt.reviewSuggestion !== undefined)
				await api.reviewRoutineSuggestion(slug, prompt.reviewSuggestion, attempt.id);
			else await api.send(slug, prompt.text, attempt.id, "messages");
			props.onSend?.();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setNotice(cause instanceof Error ? cause.message : String(cause));
		} finally {
			attempt.inFlight = false;
		}
	};

	// A pick on a card is an ordinary message that names the card's entry (the card then shows as answered). Slash
	// texts get the same guard as typed ones; a failure is the usual "Couldn't send that." line.
	const answerCard = async (cardId: number, text: string): Promise<boolean> => {
		const guard = guardSlash(text, botName);
		if (!guard.send) {
			setNotice(guard.note.text);
			return false;
		}
		setNotice(undefined);
		try {
			await api.send(slug, text, newRequestId(), "messages", cardId);
			props.onSend?.();
			return true;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setNotice(cause instanceof Error ? cause.message : String(cause));
			return false;
		}
	};
	// P3 answer actions. A question-card pick and Retry are the user's own messages through the composer's route and busy
	// rule (a working bot gets a steer), and they touch nothing the composer holds (draft, chips, quote).
	const sendPlain = async (
		text: string,
		id: string,
		reviewSuggestion?: number,
	): Promise<boolean> => {
		const guard = guardSlash(text, botName);
		if (!guard.send) {
			setNotice(guard.note.text);
			return false;
		}
		setNotice(undefined);
		try {
			if (reviewSuggestion !== undefined)
				await api.reviewRoutineSuggestion(slug, reviewSuggestion, id);
			else await api.send(slug, text, id, chat.live.busy ? "steer" : "messages");
			props.onSend?.();
			stickToBottom();
			return true;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setNotice(cause instanceof Error ? cause.message : String(cause));
			return false;
		}
	};
	// One Retry per question: a double click, or a click before the new turn shows, sends once (the new message makes the
	// next turn the last one, which is a different prompt id).
	const retriedFor = useRef<number | undefined>(undefined);
	const retryAnswer = async ({ prompt }: Turn): Promise<void> => {
		if (!prompt) return;
		if (retriedFor.current === prompt.id) return;
		retriedFor.current = prompt.id;
		if (!(await sendPlain(prompt.text, newRequestId(), prompt.reviewSuggestion)))
			retriedFor.current = undefined;
	};
	// Apply: the user's press changes what the bot does (PATCH, as About's Save does); the card shows the reason on a failure.
	const applyRole = async (role: string, cardId?: number): Promise<void> => {
		try {
			const { bot: saved } = await api.patchBot(
				slug,
				cardId === undefined ? { role } : { role, roleCard: cardId },
			);
			props.onBotChanged?.(saved);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			throw cause;
		}
	};
	// Only the newest proposal can be applied: an older one would put an outdated text back.
	const roleCardId = timeline.findLast(
		(item): item is Turn =>
			item.type === "turn" && item.answer?.card !== undefined && isRoleCard(item.answer.card),
	)?.answer?.id;
	// A proposal that ARRIVES live is applied at once (the user watched it being negotiated — asking again would be
	// a double confirmation); one loaded from history keeps its buttons. The first snapshot sets the entry watermark.
	// Loading older pages can add entries below that watermark. A failure leaves the manual
	// buttons; reverting afterwards is About's editor.
	const roleHistoryThrough = useRef<number | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the timeline is the trigger; applyRole and bot.role are read at the moment of arrival
	useEffect(() => {
		if (!chat.loaded) return;
		const through = roleHistoryThrough.current;
		roleHistoryThrough.current = Math.max(through ?? 0, chat.entries.at(-1)?.id ?? 0);
		if (through === undefined || roleCardId === undefined || roleCardId <= through) return;
		const entry = chat.entries.find(({ id }) => id === roleCardId);
		if (entry?.kind === "assistant" && entry.card && isRoleCard(entry.card))
			void applyRole(entry.card.applyRole, entry.id).catch(() => {});
	}, [chat.loaded, chat.entries, roleCardId]);

	const react = (id: number, emoji: string): void => {
		setReactError(undefined);
		handle.react(id, emoji).catch((cause: unknown) => {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setReactError(cause instanceof Error ? cause.message : String(cause));
		});
	};

	const targetJobEntries: number[] = [];
	if (props.openEntry !== undefined) {
		for (const item of timeline) {
			if (
				item.type === "job" &&
				(item.entry === props.openEntry.id ||
					(props.openEntry.fallbackId !== undefined && item.entry === props.openEntry.fallbackId))
			) {
				targetJobEntries.push(item.entry);
			}
		}
	}
	const targetJobPending = targetJobEntries.some((entry) => !failedJobEntries.has(entry));
	const targetJobFailed = targetJobEntries.length > 0 && !targetJobPending;

	const { scroller, stickToBottom, awayFromBottom, jumpToBottom, onScroll, older } = useChatScroll({
		entriesLength: chat.entries.length,
		firstKey,
		newestEntryId,
		lastOwnEntry,
		liveSig,
		loaded: chat.loaded,
		needsRefetch: chat.needsRefetch,
		nextBefore: chat.nextBefore,
		loadingOlder,
		error,
		loadOlder,
		openEntry: props.openEntry,
		pendingTarget: targetJobPending,
		pendingTargetFailed: targetJobFailed,
		targetVersion: jobCardTick,
		onEntryNotFound: props.onEntryNotFound,
		onEntryLoadFailed: props.onEntryLoadFailed,
		onEntryTooFar: props.onEntryTooFar,
		onEntrySettled: props.onEntrySettled,
		openCard: props.openCard,
	});

	// Plain left-click on an external http/https link inside the transcript opens it in the Live Browser Side Pane;
	// modifier clicks, downloads, mailto:, and same-origin links stay native.
	const openBrowserUrl = props.onOpenBrowserUrl;
	useEffect(() => {
		const el = scroller.current;
		if (!el || !openBrowserUrl) return;
		const onClick = (event: MouseEvent): void => {
			const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
			if (!(anchor instanceof HTMLAnchorElement)) return;
			const url = externalBrowserLinkUrl({
				href: anchor.getAttribute("href"),
				hasDownload: anchor.hasAttribute("download"),
				button: event.button,
				metaKey: event.metaKey,
				ctrlKey: event.ctrlKey,
				shiftKey: event.shiftKey,
				altKey: event.altKey,
				defaultPrevented: event.defaultPrevented,
				pageOrigin: window.location.origin,
			});
			if (!url) return;
			event.preventDefault();
			openBrowserUrl(url);
		};
		el.addEventListener("click", onClick);
		return () => el.removeEventListener("click", onClick);
	}, [scroller, openBrowserUrl]);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: chat drop target supplements the native file picker button
		<div
			className={`chat accent ${accent}`}
			onDragEnter={onDragEnter}
			onDragOver={onDragOver}
			onDragLeave={onDragLeave}
			onDrop={onDrop}
		>
			{draggingFiles ? (
				<div className="chat-drop-overlay" aria-hidden="true">
					<div className="chat-drop-card">
						<Icon name="file" size={20} />
						<span>{tr("Drop files to attach")}</span>
					</div>
				</div>
			) : null}
			{/* The one live region for the working line (M-review M3): persistently mounted, so a screen reader hears
				the first "Thinking…" too; StatusRow carries no role="status" — only its elapsed seconds are aria-hidden. */}
			<span className="sr-only" role="status">
				{working ? workingPhrase(working) : ""}
			</span>
			<ChatHeader
				bot={bot}
				name={botName}
				title={title}
				failed={failed}
				busy={chat.live.busy}
				connection={
					status === "live" ? "live" : status === "connecting" ? "connecting" : "reconnecting"
				}
				state={working ? "idle" : state}
				liveState={state}
				onOpenNav={props.onOpenNav ?? (() => {})}
				infoOpen={props.infoOpen === true}
				onToggleInfo={props.onToggleInfo ?? (() => {})}
				browserPill={props.browserPill}
				share={
					<ShareTrigger
						slug={slug}
						botName={botName}
						avatar={storedAvatar(bot.avatar) ?? avatars.get(slug)}
						busy={chat.live.busy}
						openRef={props.shareOpenRef}
						host={{
							onNotice: (message, details, bad) => setShareNotice({ message, details, bad }),
							onUnauthorized,
							onChanged: () => setShareKey((count) => count + 1),
							// The message went as the person: follow the new turn, as the composer's own send does.
							onSent: stickToBottom,
						}}
					/>
				}
			/>
			<div className="transcript-wrap">
				<div
					className="transcript"
					tabIndex={-1}
					ref={scroller}
					onScroll={(event) => onScroll(event.currentTarget)}
				>
					<div className="column">
						{chat.nextBefore !== undefined ? (
							<button
								type="button"
								className="ghost small older"
								disabled={loadingOlder}
								onClick={() => void older()}
							>
								{loadingOlder ? tr("Loading…") : tr("Load older messages")}
							</button>
						) : null}
						{!chat.loaded ? <TranscriptSkeleton /> : null}
						{chat.loaded && timeline.length === 0 && !chat.live.busy ? (
							<EmptyChat
								bot={bot}
								name={botName}
								onPick={(starter) => {
									setText(starter);
									input.current?.focus();
								}}
							/>
						) : null}
						{timeline.map((item, index) =>
							item.type === "reset" ? (
								<div className="reset" key={item.key}>
									Started fresh — {botName} no longer sees the messages above.
								</div>
							) : item.type === "notice" ? (
								<div className="notice" key={item.key}>
									{item.text}
								</div>
							) : item.type === "job" ? (
								<TimelineCardBoundary
									key={item.key}
									resetKey={slug}
									retryGen={retryGens.job}
									onReset={resetJobCard}
									onRetry={onJobCardRetry}
									onError={() => markJobCardFailed(item.entry)}
									onClearError={() => clearJobCardFailed(item.entry)}
								>
									<Suspense fallback={null}>
										<JobCard
											slug={slug}
											id={item.jobId}
											entry={item.entry}
											title={item.title}
											status={item.status}
											summary={item.summary}
											job={props.jobs?.data?.find((job) => job.id === item.jobId)}
											lookup={
												props.jobs?.data !== undefined &&
												!props.jobs.data.some((job) => job.id === item.jobId)
											}
											approvalTarget={item.jobId ? jobApprovals.get(item.jobId) : undefined}
											onRefresh={props.onJobsChanged ?? props.jobs?.reload}
											onUnauthorized={onUnauthorized}
										/>
										<MountedPing onMount={bumpJobCardTick} />
									</Suspense>
								</TimelineCardBoundary>
							) : item.type === "routine-suggestion" ? (
								<TimelineCardBoundary
									key={item.key}
									resetKey={slug}
									retryGen={retryGens.suggestion}
									onReset={resetRoutineSuggestionCard}
									onRetry={onSuggestionRetry}
								>
									<Suspense fallback={null}>
										<RoutineSuggestionCard
											suggestion={item.suggestion}
											opened={item.opened}
											open={async (id, requestId) => {
												setNotice(undefined);
												try {
													await api.reviewRoutineSuggestion(slug, id, requestId);
													return true;
												} catch (cause) {
													if (cause instanceof UnauthorizedError) onUnauthorized();
													else setNotice(cause instanceof Error ? cause.message : String(cause));
													return false;
												}
											}}
										/>
									</Suspense>
								</TimelineCardBoundary>
							) : item.type === "routine-missed" ? (
								<TimelineCardBoundary
									key={item.key}
									resetKey={slug}
									retryGen={retryGens.missed}
									onReset={resetRoutineMissed}
									onRetry={onMissedRetry}
								>
									<Suspense fallback={null}>
										<RoutineMissed slug={slug} notice={item} onUnauthorized={onUnauthorized} />
									</Suspense>
								</TimelineCardBoundary>
							) : item.type === "spend-limit" ? (
								<TimelineCardBoundary
									key={item.key}
									resetKey={slug}
									retryGen={retryGens.spendLimit}
									onReset={resetSpendLimitCard}
									onRetry={onSpendLimitRetry}
								>
									<Suspense fallback={null}>
										<SpendLimitCard limitUsd={item.limitUsd} resetsOn={item.resetsOn} />
									</Suspense>
								</TimelineCardBoundary>
							) : item.type === "weekly-limit" ? (
								<TimelineCardBoundary
									key={item.key}
									resetKey={slug}
									retryGen={retryGens.weeklyLimit}
									onReset={resetWeeklyLimitCard}
									onRetry={onWeeklyLimitRetry}
								>
									<Suspense fallback={null}>
										<WeeklyLimitCard
											bot={item.bot}
											botName={item.botName}
											limitUsd={item.limitUsd}
											resetsOn={item.resetsOn}
										/>
									</Suspense>
								</TimelineCardBoundary>
							) : item.type === "approval" ? (
								<ApprovalCard
									key={item.key}
									approval={item.approval}
									botName={botName}
									onUnauthorized={onUnauthorized}
									onDecided={() => onApprovalsChanged?.()}
								/>
							) : (
								<TurnView
									key={item.key}
									turn={item}
									latest={item === lastTurn}
									statusAvatar={
										item.open ? { slug, name: botName, role: bot.role, state } : undefined
									}
									replyName={
										item.prompt?.kind === "ask-reply"
											? botNames.get(item.prompt.from ?? "")
											: undefined
									}
									slug={slug}
									cards={{
										botRole: bot.role,
										roleBefore: bot.roleBefore,
										roleCardId,
										onAnswer: answerCard,
										onOther: (cardId, question) => {
											setAnswering({ id: cardId, question });
											input.current?.focus();
										},
										onApply: applyRole,
										onConnect: props.onConnectApp,
										botName,
									}}
									actions={{
										onReact: react,
										onReply: (target) => {
											setQuote(target);
											input.current?.focus();
										},
									}}
									expanded={stepsExpanded(item, stepChoices)}
									onToggle={() => toggleSteps(item)}
									onEditHosts={onOpenSites}
									shareCard={(callId) => (
										<TimelineCardBoundary
											key={callId}
											resetKey={slug}
											retryGen={retryGens.share}
											onReset={resetShareCard}
											onRetry={onShareCardRetry}
										>
											<Suspense fallback={null}>
												<ShareCard
													slug={slug}
													callId={callId}
													refreshKey={shareKey}
													bot={{
														name: botName,
														avatar: storedAvatar(bot.avatar) ?? avatars.get(slug),
													}}
													host={{
														onNotice: (message) => setShareNotice({ message }),
														onUnauthorized,
														onChanged: () => setShareKey((count) => count + 1),
													}}
												/>
											</Suspense>
										</TimelineCardBoundary>
									)}
									question={{
										// The first user message after this answer answers its card for good.
										answeredWith: () => {
											for (let at = index + 1; at < timeline.length; at++) {
												const later = timeline[at];
												if (later?.type === "turn" && later.prompt?.kind === "user")
													return later.prompt.text;
											}
											return undefined;
										},
										open: questionOpen({
											last: item === lastTurn,
											busy: chat.live.busy,
											turn: item,
										}),
										onPick: async (pick) => {
											const sent = await sendPlain(pick, newRequestId());
											// The card turns into a line: keep the keyboard user in the chat.
											if (sent) input.current?.focus();
											return sent;
										},
										onOther: () => input.current?.focus(),
									}}
									onRetryAnswer={
										retryEligible({
											last: item === lastTurn,
											busy: chat.live.busy,
											turn: item,
										})
											? () => void retryAnswer(item)
											: undefined
									}
									onRetry={
										item === lastTurn &&
										item.prompt?.kind === "user" &&
										// a forward is someone else's words: never sent again as the owner's (M9)
										!item.prompt.forwarded &&
										!item.open &&
										item.failure &&
										item.failure.reason !== "aborted"
											? () => void retry(item)
											: undefined
									}
								/>
							),
						)}
						{error ? (
							<Alert message="Something went wrong loading the messages." details={error} />
						) : null}
						{notice ? <Alert message="Couldn't send that." details={notice} live /> : null}
						{reactError ? (
							<Alert message="Couldn't save that reaction." details={reactError} live />
						) : null}
						{shareNotice ? (
							<Alert
								message={shareNotice.message}
								details={shareNotice.details}
								tone={shareNotice.bad ? "bad" : "note"}
								live
								action={{ label: "Dismiss", onClick: () => setShareNotice(undefined) }}
							/>
						) : null}
					</div>
				</div>
				{awayFromBottom ? (
					<button
						type="button"
						className="ghost jump-bottom-btn"
						aria-label={tr("Jump to latest")}
						title={tr("Jump to latest")}
						onClick={(event) => {
							const focused = document.activeElement === event.currentTarget;
							jumpToBottom();
							if (focused) scroller.current?.focus({ preventScroll: true });
						}}
					>
						<Icon name="chevron-down" size={20} />
					</button>
				) : null}
				{/* The image lightbox, absolutely over the scroll area and never over the page (docs/info-pane-plan.md, slice 9):
				    the sidebar, the info pane's pill and the composer stay visible and clickable, and the filmstrip sits at
				    the overlay's bottom edge, just above `.dock`. Nothing renders while it is closed. */}
				{lightboxState !== undefined ? (
					<LazyBoundary title="Image" active onReset={resetLightbox} onClose={closeLightbox}>
						<Suspense fallback={null}>
							<LightboxDialog
								key={`${lightboxState.slug}\n${lightboxState.files.join("\n")}`}
								state={lightboxState}
							/>
						</Suspense>
					</LazyBoundary>
				) : null}
			</div>
			<div className="dock">
				{strip.map((card) => (
					<ApprovalCard
						key={cardKey(card)}
						approval={card}
						botName={botName}
						variant="strip"
						onUnauthorized={onUnauthorized}
						onDecided={() => onApprovalsChanged?.()}
					/>
				))}
				<div className="sr-only" role="status">
					{announcement}
				</div>
				{bot.model === null ? (
					<div className="approval-strip">
						<div className="note" role="status">
							<span className="note-icon" aria-hidden="true">
								<Icon name="alert" />
							</span>
							<p>Connect an AI account before sending a message.</p>
							<div className="note-actions">
								<a href="#/settings/models">Connect an AI account</a>
							</div>
						</div>
					</div>
				) : null}
				<QueuedBoundary
					count={chat.live.queued?.length ?? 0}
					resetKey={slug}
					onReset={resetQueuedMessages}
				>
					{(chat.live.queued?.length ?? 0) > 0 ? (
						<Suspense fallback={null}>
							<QueuedMessages
								slug={slug}
								botName={botName}
								items={chat.live.queued ?? []}
								onSteer={async (item: QueuedMessageDto) => {
									try {
										await api.steerQueued(slug, item.id);
									} catch (cause) {
										if (cause instanceof UnauthorizedError) onUnauthorized();
										else throw cause;
									}
								}}
								onEdit={async (item: QueuedMessageDto) => {
									try {
										await api.deleteQueued(slug, item.id);
									} catch (cause) {
										if (cause instanceof UnauthorizedError) {
											onUnauthorized();
											return;
										}
										throw cause;
									}
									setText((prev) => (prev.trim() ? `${item.text}\n${prev}` : item.text));
									if (item.attachments && item.attachments.length > 0) {
										setRestoredAttachments((prev) => ({
											items: item.attachments ?? [],
											n: (prev?.n ?? 0) + 1,
										}));
									}
									input.current?.focus();
								}}
								onDelete={async (item: QueuedMessageDto) => {
									try {
										await api.deleteQueued(slug, item.id);
									} catch (cause) {
										if (cause instanceof UnauthorizedError) onUnauthorized();
										else throw cause;
									}
								}}
							/>
						</Suspense>
					) : null}
				</QueuedBoundary>
				<Composer
					slug={slug}
					botName={botName}
					roleTitle={title}
					busy={chat.live.busy}
					text={text}
					onText={setText}
					inputRef={input}
					onUnauthorized={onUnauthorized}
					onOpenSites={onOpenSites}
					quote={quote}
					onQuote={setQuote}
					answering={answering}
					onAnswering={setAnswering}
					lightbox={lightboxForComposer}
					onLightboxSent={lightboxState && closeLightbox}
					incomingFile={props.incomingFile}
					incomingFiles={droppedFiles}
					restoredAttachments={restoredAttachments}
					onSend={props.onSend}
				/>
			</div>
		</div>
	);
}
