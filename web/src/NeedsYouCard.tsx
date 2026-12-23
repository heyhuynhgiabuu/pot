// The focused "Needs you" card (issue 31, Needs you v2): one pending ask at a time, over the app. It shows EXACTLY what
// the chat ApprovalCard shows — the same helpers, the same words, the full URL of a `web` card, the matched rule, the
// skill body — so the owner decides from the whole ask, never a summary. j/k or the arrows move between items, Esc
// closes, Tab stays inside, focus returns to the opener. Allow/Deny go through the same decision path as the inbox page
// (App's useInboxDecisions, with its 5 s Undo); snooze never decides the card; a reply is a normal owner message.
import {
	type KeyboardEvent,
	type RefObject,
	type TouchEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { ApprovalAskBody } from "./ApprovalCard.tsx";
import { type BotInfo, type NeedsYouItem, newRequestId } from "./api.ts";
import { canAllowHostInChat, expiryText, SAFETY_LINE, WAITING_WORDS } from "./approvals.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Avatar } from "./icons.tsx";
import {
	canDecide,
	decisionWords,
	itemBot,
	itemKey,
	itemMeta,
	itemPlain,
	itemTitle,
	needsYouKey,
	type PendingDecision,
	snoozeOptions,
	undoLeft,
} from "./inbox.ts";
import { Modal } from "./Modal.tsx";
import { dayLabel } from "./rooms.ts";
import { classifyHorizontalSwipe, isSwipeIgnoredElement } from "./touch-swipe.ts";

/** The focused "Needs you" card (issue 31): one pending ask at a time over the app — the whole ask exactly as the chat ApprovalCard shows it, with Allow/Deny through the same decision path, snooze and a reply composer. */
export function NeedsYouCard(props: NeedsYouCardProps) {
	const { item, bots, position } = props;
	const [replySending, setReplySending] = useState(false);
	const dialog = useRef<HTMLDialogElement>(null);
	const titleRef = useRef<HTMLElement>(null);
	const swipeStart = useRef<{ x: number; y: number } | null>(null);
	const opened = useRef(false);
	const key = itemKey(item);
	useLayoutEffect(() => {
		const active = document.activeElement;
		// Open on the heading so another Enter can't trigger an action. Check every update: a decision
		// or an inbox refresh can remove or disable the focused control without changing the item.
		if (!opened.current || !dialog.current?.contains(active) || active?.matches(":disabled")) {
			titleRef.current?.focus();
		}
		opened.current = true;
	});
	const slug = itemBot(item);
	const bot = bots?.find((candidate) => candidate.slug === slug);
	const botName = bot !== undefined ? displayName(bot) : slug;
	const title = itemTitle(item, botName);
	const announcement =
		position === undefined
			? title
			: tr("{title}, {index} of {total}", {
					title,
					index: position.index + 1,
					total: position.total,
				});

	const navigate = (delta: number): void => {
		if (!replySending) props.onNavigate(delta);
	};

	const onDialogKey = (event: KeyboardEvent<HTMLDialogElement>): void => {
		if (position === undefined) return;
		const target = event.target;
		const descriptor =
			target instanceof HTMLElement
				? {
						tagName: target.tagName,
						isContentEditable: target.isContentEditable,
						inPre: target.closest("pre") !== null,
						inMenu: target.closest('[role="menu"]') !== null,
					}
				: undefined;
		const action = needsYouKey(
			event.key,
			{ ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey },
			descriptor,
		);
		if (action !== undefined) {
			event.preventDefault();
			navigate(action === "next" ? 1 : -1);
		}
	};

	const onDialogTouchStart = (event: TouchEvent<HTMLDialogElement>): void => {
		if (position === undefined || replySending || event.touches.length !== 1) {
			swipeStart.current = null;
			return;
		}
		if (isSwipeIgnoredElement(event.target, dialog.current)) {
			swipeStart.current = null;
			return;
		}
		const touch = event.touches[0];
		if (!touch) return;
		swipeStart.current = { x: touch.clientX, y: touch.clientY };
	};

	const onDialogTouchEnd = (event: TouchEvent<HTMLDialogElement>): void => {
		const start = swipeStart.current;
		swipeStart.current = null;
		if (!start || position === undefined || replySending || event.changedTouches.length !== 1) {
			return;
		}
		const touch = event.changedTouches[0];
		if (!touch) return;
		const dir = classifyHorizontalSwipe(touch.clientX - start.x, touch.clientY - start.y);
		if (dir === "left" && position.index < position.total - 1) navigate(1);
		else if (dir === "right" && position.index > 0) navigate(-1);
	};

	return (
		<Modal
			label={tr("Needs you — {announcement}", { announcement })}
			className="modal needs-you-dialog"
			onClose={props.onClose}
			onKeyDown={onDialogKey}
			onTouchStart={onDialogTouchStart}
			onTouchEnd={onDialogTouchEnd}
			onTouchCancel={() => {
				swipeStart.current = null;
			}}
			canClose={!replySending}
			dialogRef={dialog}
			tabIndex={-1}
		>
			<p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{announcement}
			</p>
			<header className="needs-you-dialog-head">
				{position !== undefined ? (
					<>
						<button
							type="button"
							className="ghost icon-btn"
							aria-label={tr("Previous item")}
							disabled={replySending || position.index <= 0}
							onClick={() => navigate(-1)}
						>
							‹
						</button>
						<span className="needs-you-count tnum">
							{position.index + 1}/{position.total}
						</span>
						<button
							type="button"
							className="ghost icon-btn"
							aria-label={tr("Next item")}
							disabled={replySending || position.index >= position.total - 1}
							onClick={() => navigate(1)}
						>
							›
						</button>
					</>
				) : (
					<span className="needs-you-count">{tr("Snoozed")}</span>
				)}
				<span className="needs-you-dialog-spacer" />
				<button type="button" className="ghost" onClick={props.onClose} disabled={replySending}>
					{tr("Close")}
				</button>
			</header>
			<NeedsYouBody
				key={key}
				{...props}
				slug={slug}
				botName={botName}
				title={title}
				titleRef={titleRef}
				replySending={replySending}
				setReplySending={setReplySending}
			/>
		</Modal>
	);
}

type NeedsYouCardProps = {
	/** The focused item: a pending ask, or a snoozed one (`snoozedUntil` set). */
	item: NeedsYouItem;
	/** Its place in the pending list; undefined for a snoozed item (no k/N, no j/k). */
	position: { index: number; total: number } | undefined;
	/** The snooze's return time when the item is snoozed; null = a snooze with no end, saved before "Until I unsnooze" left the menu. */
	snoozedUntil: number | null | undefined;
	bots: readonly BotInfo[] | undefined;
	now: number;
	/** The owner's timezone for "Tomorrow 9:00" (GET /api/settings/timezone); the browser's local day when absent. */
	timeZone?: string;
	/** The decisions inside their undo window, owned by App (they survive this dialog closing). */
	decisions: readonly PendingDecision[];
	sending: ReadonlySet<string>;
	sent: Readonly<Record<string, string>>;
	problems: Readonly<Record<string, string>>;
	onDecide: (item: NeedsYouItem, decision: "allow" | "deny", scope?: "once" | "chat") => void;
	onUndo: (key: string) => void;
	/** Snooze the item until `until` (epoch ms) or, when null, until the owner unsnoozes it. */
	onSnooze: (item: NeedsYouItem, until: number | null) => Promise<void>;
	/** Bring a snoozed item back now. */
	onUnsnooze: (item: NeedsYouItem) => Promise<void>;
	/** Send a normal 1:1 reply with a stable request ID per draft (a retry finds the first submission). */
	onReply: (slug: string, text: string, requestId: string) => Promise<void>;
	/** Open the item where it lives (the card in its chat, or the job). */
	onOpenChat: (item: NeedsYouItem) => void;
	/** Move the focus by `delta` rows of the pending list (j/k, arrows, the header buttons). */
	onNavigate: (delta: number) => void;
	onClose: () => void;
};

function NeedsYouBody(
	props: NeedsYouCardProps & {
		slug: string;
		botName: string;
		title: string;
		titleRef: RefObject<HTMLElement | null>;
		replySending: boolean;
		setReplySending: (sending: boolean) => void;
	},
) {
	const { item, slug, botName, title, titleRef, now, replySending, setReplySending } = props;
	const [snoozeOpen, setSnoozeOpen] = useState(false);
	const [replyText, setReplyText] = useState("");
	const [replyProblem, setReplyProblem] = useState<string | undefined>();
	const [snoozeProblem, setSnoozeProblem] = useState<string | undefined>();
	// A retry of the same draft reuses its request ID, so a lost success response never becomes a second message.
	const replyAttempt = useRef<{ text: string; id: string } | undefined>(undefined);
	const snoozed = props.snoozedUntil !== undefined;

	const approval = item.kind === "approval" ? item.approval : undefined;
	const key = itemKey(item);
	const pending = props.decisions.find((decision) => decision.key === key);
	const problem = props.problems[key];
	const meta = itemMeta(item, now);
	const expiry = approval !== undefined ? expiryText(approval, now) : undefined;
	// A reply is a 1:1 message, which only clears approvals in that chat.
	const isRoomCard = item.kind === "approval" && item.room === true;
	const canReply = approval !== undefined && !isRoomCard && approval.jobId === undefined;
	const canAllow = canDecide(item);
	const canDeny =
		canAllow ||
		approval?.kind === "computer" ||
		approval?.kind === "skill" ||
		approval?.kind === "bot" ||
		approval?.kind === "app" ||
		approval?.kind === "memory";

	const decide = (decision: "allow" | "deny", scope?: "once" | "chat"): void => {
		props.onDecide(item, decision, scope);
	};
	const sendReply = async (): Promise<void> => {
		const text = replyText.trim();
		if (text === "" || replySending) return;
		setReplySending(true);
		setReplyProblem(undefined);
		const attempt =
			replyAttempt.current?.text === text ? replyAttempt.current : { text, id: newRequestId() };
		replyAttempt.current = attempt;
		try {
			await props.onReply(slug, text, attempt.id);
			replyAttempt.current = undefined;
		} catch (cause) {
			setReplyProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setReplySending(false);
		}
	};
	const problemText = (cause: unknown): string =>
		cause instanceof Error ? cause.message : String(cause);
	const snooze = async (until: number | null): Promise<void> => {
		setSnoozeOpen(false);
		setSnoozeProblem(undefined);
		try {
			await props.onSnooze(item, until);
		} catch (cause) {
			setSnoozeProblem(problemText(cause));
		}
	};
	const bringBack = async (): Promise<void> => {
		setSnoozeProblem(undefined);
		try {
			await props.onUnsnooze(item);
		} catch (cause) {
			setSnoozeProblem(problemText(cause));
		}
	};

	return (
		<div className="needs-you-dialog-body">
			<div className="needs-you-scroll">
				<div className="needs-you-who">
					<Avatar slug={slug} name={botName} size={20} />
					<span className="needs-you-bot-name">{botName}</span>
					<span className="needs-you-when">{meta}</span>
				</div>
				{snoozed && props.snoozedUntil !== undefined ? (
					<p className="quiet needs-you-snoozed-note">
						{props.snoozedUntil === null
							? tr("Snoozed until you unsnooze.")
							: tr("Snoozed until {when}.", { when: dayLabel(props.snoozedUntil, now) })}
					</p>
				) : null}
				{approval !== undefined ? (
					<section className="approval-card" aria-label={tr(WAITING_WORDS)}>
						<ApprovalAskBody
							approval={approval}
							botName={botName}
							expiry={expiry}
							titleRef={titleRef}
						/>
					</section>
				) : (
					<section className="approval-card" aria-label={tr(WAITING_WORDS)}>
						<h2
							className="approval-title"
							tabIndex={-1}
							ref={(node) => {
								titleRef.current = node;
							}}
						>
							{title}
						</h2>
						<p className="approval-plain">{itemPlain(item)}</p>
					</section>
				)}
				{pending !== undefined ? (
					<p className="quiet needs-you-decision">
						{tr("{decision} — undo within {seconds}s", {
							decision: decisionWords(pending.decision, pending.approval, pending.scope),
							seconds: Math.max(1, Math.ceil(undoLeft(pending, now) / 1000)),
						})}
					</p>
				) : null}
				{problem !== undefined ? (
					<p className="approval-problem" role="alert">
						{problem}
					</p>
				) : null}
				{snoozeProblem !== undefined ? (
					<p className="approval-problem" role="alert">
						{snoozeProblem}
					</p>
				) : null}
				<p className="approval-safe">{tr(SAFETY_LINE)}</p>
				{canReply ? (
					<form
						className="needs-you-reply"
						onSubmit={(event) => {
							event.preventDefault();
							void sendReply();
						}}
					>
						<p className="quiet">{tr("Sending this cancels the waiting requests in this chat.")}</p>
						<label className="quiet needs-you-reply-label" htmlFor="needs-you-reply-text">
							{tr("Replying to {name}", { name: botName })}
						</label>
						<textarea
							id="needs-you-reply-text"
							rows={2}
							value={replyText}
							onChange={(event) => setReplyText(event.target.value)}
							placeholder={tr("Write a message to the bot…")}
						/>
						<div className="needs-you-reply-actions">
							<button
								type="submit"
								className="primary"
								disabled={replySending || replyText.trim() === ""}
							>
								{replySending ? tr("Sending…") : tr("Send")}
							</button>
						</div>
						{replyProblem !== undefined ? (
							<p className="approval-problem" role="alert">
								{replyProblem}
							</p>
						) : null}
					</form>
				) : null}
			</div>
			<div className="needs-you-footer">
				<div className="needs-you-actions">
					{approval !== undefined ? (
						pending !== undefined ? (
							<button type="button" onClick={() => props.onUndo(key)}>
								{tr("Undo")}
							</button>
						) : props.sending.has(key) ? (
							<span className="quiet">{tr("Sending…")}</span>
						) : props.sent[key] !== undefined ? (
							<span className="quiet needs-you-sent">{props.sent[key]}</span>
						) : canDeny ? (
							<>
								{canAllow ? (
									<>
										<button
											type="button"
											className="primary"
											aria-label={`${decisionWords("allow", approval)} — ${title}`}
											onClick={() => decide("allow")}
										>
											{decisionWords("allow", approval)}
										</button>
										{canAllowHostInChat(approval) ? (
											<button
												type="button"
												aria-label={`${decisionWords("allow", approval, "chat")} — ${title}`}
												onClick={() => decide("allow", "chat")}
											>
												{decisionWords("allow", approval, "chat")}
											</button>
										) : null}
									</>
								) : null}
								<button
									type="button"
									aria-label={`${tr("Deny")} — ${title}`}
									onClick={() => decide("deny")}
								>
									{tr("Deny")}
								</button>
							</>
						) : null
					) : null}
					<button type="button" className="ghost" onClick={() => props.onOpenChat(item)}>
						{item.kind === "job"
							? tr("Open job")
							: isRoomCard
								? tr("Open the group chat")
								: tr("Open in chat")}
					</button>
					{!snoozed ? (
						<span className="needs-you-snooze-wrap">
							<button
								type="button"
								className="ghost"
								aria-expanded={snoozeOpen}
								onClick={() => setSnoozeOpen((open) => !open)}
							>
								{tr("Snooze")}
							</button>
							{snoozeOpen ? (
								<span className="needs-you-snooze-menu" role="menu">
									{snoozeOptions(now, props.timeZone).map((option) => (
										<button
											key={option.id}
											type="button"
											className="menu-item"
											role="menuitem"
											onClick={() => void snooze(option.until)}
										>
											{option.words}
										</button>
									))}
								</span>
							) : null}
						</span>
					) : (
						<button type="button" className="ghost" onClick={() => void bringBack()}>
							{tr("Bring back now")}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
