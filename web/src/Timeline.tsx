// The chat timeline (docs/ux-tool-groups.md): user/ask messages are bubbles, the bot's answer is plain prose in one
// column, and how the bot worked is a single-header disclosure above the answer — open while the turn runs and folded
// to one summary + duration line once it finishes. Every string from the server is a React text child (escaped);
// assistant text goes through the safe Markdown renderer, user/ask text stays as written. Step rows are inert single-
// line plain-language summaries (no raw tool names or arguments); long expanded lists scroll inside a bounded drawer.
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { displayName } from "./attachments.ts";
import type { AvatarState } from "./avatar.ts";
import { type CardHandlers, CardView } from "./CardView.tsx";
import { dateLocale, tr } from "./i18n.ts";
import { Avatar, Icon, StepIcon, type StepIconName } from "./icons.tsx";
import { filePreviewable, formatSize, libraryFileUrl, mediaKind } from "./library.ts";
import { openLightbox } from "./lightbox-state.ts";
import { copyText, MessageMenuPortal, ReactionPickerPortal } from "./MessageMenu.tsx";
import { Markdown } from "./markdown.tsx";
import { type ReactionDto, reactionChips, splitQuote } from "./message-actions.ts";
import { botEntryHref } from "./open-target.ts";
import { QuestionCardView } from "./QuestionCard.tsx";
import { parseQuestionCard } from "./question-card.ts";
import { SourcesStrip } from "./SourcesStrip.tsx";
import {
	type Family,
	failureMessage,
	formatDuration,
	type Step,
	type Turn,
	type TurnItem,
	workingPhrase,
} from "./turns.ts";

/** The time of a message in the reader's own clock ("07:05"); "" when the entry has none. */
export function time(at: number | undefined): string {
	return at
		? new Date(at).toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" })
		: "";
}

/** Maps a tool step family to its Standard Icon 16px semantic glyph. */
export function stepIconFor(family: Family): StepIconName {
	switch (family) {
		case "read":
			return "file";
		case "change":
		case "write":
		case "edit":
			return "pencil";
		case "bash":
		case "script":
			return "terminal";
		case "web":
		case "web_fetch":
		case "browser":
		case "app":
			return "globe";
		case "web_search":
		case "search_chat":
			return "search";
		case "subagent":
		case "team_ask":
		case "team_list":
			return "bot";
		case "remember":
		case "forget":
		case "memory_list":
			return "note";
		case "start_job":
		case "follow_up_job":
		case "read_job":
		case "cancel_job":
		case "routine":
			return "clock";
		case "share":
			return "share";
		case "generate_image":
			return "image";
		default:
			return "dot";
	}
}

// ───────────────────────────── steps ─────────────────────────────

const SCROLL_ITEM_THRESHOLD = 6;

function StepRow(props: { step: Step; primary?: boolean; onEditHosts?: () => void }) {
	const { step, primary = false, onEditHosts } = props;
	const pendingAsked = step.status === "asked" && !step.calls[0]?.appDecision;
	const appServer =
		step.family === "app" && step.status !== "error" ? step.calls[0]?.appCall?.server : undefined;
	const statusPrefix =
		step.status === "running"
			? tr("In progress: ")
			: pendingAsked
				? tr("Waiting for approval: ")
				: step.status === "error"
					? tr("Failed: ")
					: "";
	return (
		<div
			className={`step ${step.status}`}
			data-primary={primary ? "true" : undefined}
			data-pending={pendingAsked ? "true" : undefined}
		>
			<div className="step-line">
				<span className="step-ico">
					<StepIcon
						size={14}
						name={step.status === "error" ? "alert" : stepIconFor(step.family)}
						appServer={appServer}
					/>
				</span>
				<span className="step-title">
					{statusPrefix ? <span className="sr-only">{statusPrefix}</span> : null}
					{step.title}
				</span>
				{step.detail ? <span className="step-detail">{step.detail}</span> : null}
			</div>
			{step.explanation ? (
				<div className="step-note">
					{step.explanation.text}
					{step.explanation.action === "edit-hosts" && onEditHosts ? (
						<>
							{" "}
							<button type="button" className="link" onClick={onEditHosts}>
								{tr("Edit websites")}
							</button>
						</>
					) : null}
				</div>
			) : null}
		</div>
	);
}

type WorkBlock =
	| { kind: "commentary"; key: string; text: string }
	| { kind: "steps"; key: string; items: Extract<TurnItem, { type: "step" }>[] };

function TurnWork(props: { items: readonly TurnItem[]; onEditHosts?: () => void }) {
	if (props.items.length === 0) return null;
	let primaryRunningKey: string | undefined;
	const blocks: WorkBlock[] = [];
	for (const item of props.items) {
		if (item.type === "commentary") {
			blocks.push({ kind: "commentary", key: item.key, text: item.text });
			continue;
		}
		if (item.step.status === "running") primaryRunningKey = item.key;
		const tail = blocks.at(-1);
		if (tail?.kind === "steps") tail.items.push(item);
		else blocks.push({ kind: "steps", key: item.key, items: [item] });
	}
	const scrollable = props.items.length > SCROLL_ITEM_THRESHOLD;
	const content = blocks.map((block) =>
		block.kind === "commentary" ? (
			<div className="turn-commentary" key={block.key}>
				<Markdown text={block.text} />
			</div>
		) : (
			<ul className="steps" key={block.key}>
				{block.items.map((item) => (
					<li key={item.key} className="step-item">
						<StepRow
							step={item.step}
							primary={item.key === primaryRunningKey}
							onEditHosts={props.onEditHosts}
						/>
					</li>
				))}
			</ul>
		),
	);
	if (scrollable) {
		return (
			// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region needs keyboard focus to scroll (WCAG 2.1.1).
			<section className="turn-work scrollable" tabIndex={0} aria-label={tr("Working steps")}>
				{content}
			</section>
		);
	}
	return <div className="turn-work">{content}</div>;
}

// ───────────────────────────── message actions (P3a) ─────────────────────────────

/** What a reply quotes: the message, and who said it (undefined = the user). `fromSlug`: whose avatar, when `from` is a name. */
export type ReplyTarget = { id: number; text: string; from?: string; fromSlug?: string };

/** Which floating panel of a message's group is open, and where (viewport pixels). */
type Panel = { kind: "menu" | "picker"; x: number; y: number };

/** The corner a panel hangs from: right under the button that opened it. */
function below(button: HTMLElement | null): { x: number; y: number } {
	const box = button?.getBoundingClientRect();
	return { x: box?.left ?? 0, y: (box?.bottom ?? 0) + 4 };
}

/**
 * The floating group of one message (Grok Bot screens 39–40; docs/design.md §6): react, reply and "⋯" (a group chat's
 * message has no react yet: reply and "⋯") — beside the bubble, outside it, so hovering never moves the message. CSS
 * reveals it on hover and on keyboard focus of the message, and always on touch or narrow screens; every button has
 * plain words for a screen reader.
 */
export function MessageActions(props: {
	/** The entry id: copy it, and the key of a reaction. */
	id: number;
	/** The message text: what Copy copies. */
	text: string;
	/** Which side the group floats on: the bot's answers and other bots' questions are laid out left, the user's right. */
	kind: "bot" | "user";
	/** The words for this message in a label: "this answer", "this message". */
	what: string;
	reactions: readonly ReactionDto[];
	/** Toggle an emoji (the server answers with the message's list); absent while the send is in flight. */
	onReact?: (emoji: string) => void;
	onReply?: () => void;
	/** No react button (a group chat's log has no reaction route yet): reply and "⋯" only. */
	noReact?: boolean;
	/** "Retry" in the ⋯ menu (the bot's last answer only; see answer-actions.ts `retryEligible`). */
	onRetry?: () => void;
}) {
	const { id, text, kind, what, reactions, onReact, onReply, noReact, onRetry } = props;
	const [panel, setPanel] = useState<Panel | undefined>();
	const [said, setSaid] = useState<string | undefined>();
	const reactButton = useRef<HTMLButtonElement>(null);
	const moreButton = useRef<HTMLButtonElement>(null);

	// "Copied" is announced, then forgotten (the button itself never changes size).
	useEffect(() => {
		if (!said) return;
		const timer = setTimeout(() => setSaid(undefined), 1500);
		return () => clearTimeout(timer);
	}, [said]);

	const copy = (name: string, value: string): void => {
		void copyText(value).then((ok) =>
			setSaid(ok ? tr("{name} copied", { name }) : tr("{name} can't be copied here", { name })),
		);
	};

	const close = (restoreFocus: boolean): void => {
		const which = panel?.kind;
		setPanel(undefined);
		if (!restoreFocus) return;
		if (which === "picker") reactButton.current?.focus();
		else moreButton.current?.focus();
	};

	const toggle = (which: "menu" | "picker", button: HTMLButtonElement | null): void => {
		setPanel((current) =>
			current?.kind === which ? undefined : { kind: which, ...below(button) },
		);
	};

	return (
		<div className={`msg-actions ${kind}`}>
			{noReact ? null : (
				<button
					type="button"
					ref={reactButton}
					className="msg-action"
					aria-haspopup="menu"
					aria-expanded={panel?.kind === "picker"}
					onClick={(event) => toggle("picker", event.currentTarget)}
				>
					<Icon name="smile-plus" size={14} />
					<span className="sr-only">{tr("React to {what}", { what: tr(what) })}</span>
					<span className="tip" aria-hidden="true">
						{tr("React")}
					</span>
				</button>
			)}
			<button
				type="button"
				className="msg-action"
				onClick={() => onReply?.()}
				disabled={onReply === undefined}
			>
				<Icon name="reply" size={14} />
				<span className="sr-only">{tr("Reply")}</span>
				<span className="tip" aria-hidden="true">
					{tr("Reply")}
				</span>
			</button>
			<button
				type="button"
				ref={moreButton}
				className="msg-action"
				aria-haspopup="menu"
				aria-expanded={panel?.kind === "menu"}
				onClick={(event) => toggle("menu", event.currentTarget)}
			>
				<Icon name="more" size={14} />
				<span className="sr-only">{tr("More actions")}</span>
				<span className="tip" aria-hidden="true">
					{tr("More")}
				</span>
			</button>
			{said ? (
				<span className="sr-only" role="status">
					{said}
				</span>
			) : null}
			{panel?.kind === "menu" ? (
				<MessageMenuPortal
					label={tr("Actions for {what}", { what: tr(what) })}
					x={panel.x}
					y={panel.y}
					retry={onRetry !== undefined}
					onClose={close}
					onChoose={(action) => {
						setPanel(undefined);
						if (action === "retry") onRetry?.();
						else if (action === "copy") copy(tr("Message"), text);
						else copy(tr("Message ID"), String(id));
						moreButton.current?.focus();
					}}
				/>
			) : null}
			{panel?.kind === "picker" ? (
				<ReactionPickerPortal
					label={tr("React to {what}", { what: tr(what) })}
					x={panel.x}
					y={panel.y}
					current={reactions}
					onClose={close}
					onPick={(emoji) => {
						setPanel(undefined);
						reactButton.current?.focus();
						onReact?.(emoji);
					}}
				/>
			) : null}
		</div>
	);
}

/**
 * The reactions a message carries, under its bubble (Grok Bot screen 40): "👍 1" per emoji. One owner, so a count is 0
 * or 1, and a click takes the owner's own reaction off (the same toggle the picker does).
 */
export function ReactionChips(props: {
	reactions: readonly ReactionDto[];
	onReact?: (emoji: string) => void;
}) {
	const { reactions, onReact } = props;
	const chips = reactionChips(reactions);
	if (chips.length === 0) return null;
	return (
		<div className="reaction-chips">
			{chips.map((chip) => (
				<button
					key={chip.emoji}
					type="button"
					className="reaction-chip"
					aria-label={chip.label}
					aria-pressed="true"
					onClick={() => onReact?.(chip.emoji)}
					disabled={onReact === undefined}
				>
					<span aria-hidden="true">{chip.emoji}</span>
					<span className="chip-count" aria-hidden="true">
						{chip.count}
					</span>
				</button>
			))}
		</div>
	);
}

// ───────────────────────────── turns ─────────────────────────────

/** Current time, refreshed every second while `active` (the live elapsed counter). */
export function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active]);
	return now;
}

/** Handlers a message's hover group needs: react on its entry, reply quoting it. */
export type MessageActionHandlers = {
	onReact?: (id: number, emoji: string) => void;
	onReply?: (target: ReplyTarget) => void;
};

function AttachmentImage(props: {
	slug: string;
	file: { path: string; name: string; size: number };
	onOpen: () => void;
}) {
	const { slug, file, onOpen } = props;
	const [broken, setBroken] = useState(false);
	const label = displayName(file.name);
	if (broken) {
		return (
			<button type="button" className="attach-chip link-chip" title={file.name} onClick={onOpen}>
				<Icon name="image" size={14} />
				<span className="attach-name" title={file.name}>
					{label}
				</span>
				<span className="attach-size">{formatSize(file.size)}</span>
			</button>
		);
	}
	return (
		<button
			type="button"
			className="attach-image-btn"
			title={file.name}
			aria-label={tr("Open {name}", { name: label })}
			onClick={onOpen}
		>
			<img
				className="attach-image"
				src={libraryFileUrl(slug, file.path)}
				alt={label}
				loading="lazy"
				onError={() => setBroken(true)}
			/>
		</button>
	);
}

function AttachmentMedia(props: {
	slug: string;
	file: { path: string; name: string; size: number };
	kind: "video" | "audio";
	onOpen?: () => void;
}) {
	const { slug, file, kind, onOpen } = props;
	const [broken, setBroken] = useState(false);
	const label = displayName(file.name);
	const url = libraryFileUrl(slug, file.path);
	if (broken) {
		return (
			<a
				className="attach-chip link-chip"
				href={url}
				target="_blank"
				rel="noopener noreferrer"
				title={file.name}
			>
				<Icon name={kind} size={14} />
				<span className="attach-name" title={file.name}>
					{label}
				</span>
				<span className="attach-size">{formatSize(file.size)}</span>
			</a>
		);
	}
	if (kind === "audio") {
		return (
			<figure className="attach-audio-card">
				<figcaption className="attach-media-meta">
					<span className="attach-name" title={file.name}>
						{label}
					</span>
					<span className="attach-size tnum">{formatSize(file.size)}</span>
					<a
						className="attach-media-download"
						href={url}
						download={label}
						aria-label={tr("Download {name}", { name: label })}
					>
						<Icon name="install" size={12} />
					</a>
				</figcaption>
				{/* biome-ignore lint/a11y/useMediaCaption: user-attached audio files have no caption track */}
				<audio
					className="attach-audio"
					controls
					preload="metadata"
					src={url}
					aria-label={label}
					onError={() => setBroken(true)}
				/>
			</figure>
		);
	}
	return (
		<figure className="attach-video-card">
			{/* biome-ignore lint/a11y/useMediaCaption: user-attached video files have no caption track */}
			<video
				className="attach-video"
				controls
				playsInline
				preload="metadata"
				width={640}
				height={360}
				src={url}
				aria-label={label}
				onError={() => setBroken(true)}
			/>
			<figcaption className="attach-media-meta">
				<span className="attach-name" title={file.name}>
					{label}
				</span>
				<span className="attach-size tnum">{formatSize(file.size)}</span>
				{onOpen ? (
					<button
						type="button"
						className="attach-media-expand"
						aria-label={tr("Open {name}", { name: label })}
						onClick={onOpen}
					>
						<Icon name="expand" size={12} />
					</button>
				) : null}
				<a
					className="attach-media-download"
					href={url}
					download={label}
					aria-label={tr("Download {name}", { name: label })}
				>
					<Icon name="install" size={12} />
				</a>
			</figcaption>
		</figure>
	);
}

/**
 * The files sent with a user message (docs/attach-files-plan.md): previewable images render inline (clicking opens the
 * app's lightbox with the message's other images as its strip, slice 9), playable video/audio render inline players over
 * HTTP Range, while every other file stays a chip opening the Library's strict file route in a new tab (`noopener`).
 */
export function AttachmentChips(props: {
	slug: string;
	attachments: readonly { path: string; name: string; size: number }[];
}) {
	const images = props.attachments.filter((file) => filePreviewable(file.path));
	const media = props.attachments.filter(
		(file) => !filePreviewable(file.path) && mediaKind(file.path) !== undefined,
	);
	const others = props.attachments.filter(
		(file) => !filePreviewable(file.path) && mediaKind(file.path) === undefined,
	);
	return (
		<>
			{images.length > 0 ? (
				<div className={images.length === 1 ? "attach-media single" : "attach-media"}>
					{images.map((file) => (
						<AttachmentImage
							key={file.path}
							slug={props.slug}
							file={file}
							onOpen={() =>
								openLightbox(
									props.slug,
									file.path,
									props.attachments.map((one) => one.path),
								)
							}
						/>
					))}
				</div>
			) : null}
			{media.length > 0 ? (
				<div className="attach-media-players">
					{media.map((file) => {
						const kind = mediaKind(file.path) ?? "video";
						return (
							<AttachmentMedia
								key={file.path}
								slug={props.slug}
								file={file}
								kind={kind}
								onOpen={
									kind === "video"
										? () =>
												openLightbox(
													props.slug,
													file.path,
													props.attachments.map((one) => one.path),
												)
										: undefined
								}
							/>
						);
					})}
				</div>
			) : null}
			{others.length > 0 ? (
				<div className="attach-bubble-chips">
					{others.map((file) => (
						<a
							key={file.path}
							className="attach-chip link-chip"
							href={libraryFileUrl(props.slug, file.path)}
							target="_blank"
							rel="noopener noreferrer"
							title={file.name}
						>
							<Icon name="file" size={14} />
							<span className="attach-name" title={file.name}>
								{displayName(file.name)}
							</span>
							<span className="attach-size">{formatSize(file.size)}</span>
						</a>
					))}
				</div>
			) : null}
		</>
	);
}

function Prompt(props: {
	prompt: NonNullable<Turn["prompt"]>;
	actions: MessageActionHandlers;
	slug?: string;
	replyName?: string;
}) {
	const { prompt, actions } = props;
	if (prompt.kind === "job-wake") {
		return (
			<div className="bubble-row ask">
				<div className="bubble-label">
					<Icon name="clock" size={14} />
					<span>{prompt.text}</span>
				</div>
			</div>
		);
	}
	if (prompt.kind === "ask-reply") {
		const from = prompt.from ?? "?";
		const name = props.replyName ?? from;
		return (
			<details className="ask-reply-card">
				<summary>
					<Avatar slug={from} name={name} size={20} />
					<span>{tr("Answer from {name}", { name })}</span>
				</summary>
				<div className="ask-reply-body">
					<p>{prompt.text}</p>
					{prompt.askId !== undefined ? (
						<a href={botEntryHref(from, prompt.askId)}>{tr("View question")}</a>
					) : null}
				</div>
			</details>
		);
	}
	if (prompt.kind === "routine") {
		// A routine's prompt is not the user's: a quiet provenance line instead of a bubble.
		return (
			<div className="bubble-row routine">
				<div className="bubble-label">
					<Icon name="clock" size={14} />
					<span>
						{prompt.test
							? tr('Test of routine "{name}"', { name: prompt.name ?? "" })
							: tr('From routine "{name}"', { name: prompt.name ?? "" })}
					</span>
					{prompt.at ? <span className="time">{time(prompt.at)}</span> : null}
				</div>
			</div>
		);
	}
	if (prompt.kind === "ask") {
		return (
			<div className="bubble-row ask msg" id={`ask-${prompt.id}`} tabIndex={-1}>
				<div className="bubble-label">
					<Avatar slug={prompt.from ?? "?"} name={prompt.from ?? "?"} size={20} />
					<span>{tr("From {name}", { name: prompt.from ?? "" })}</span>
					{prompt.at ? <span className="time">{time(prompt.at)}</span> : null}
				</div>
				<div className="msg-inner ask">
					<div className="bubble ask">{prompt.text}</div>
					<ReactionChips
						reactions={prompt.reactions ?? []}
						onReact={actions.onReact ? (emoji) => actions.onReact?.(prompt.id, emoji) : undefined}
					/>
					<MessageActions
						id={prompt.id}
						text={prompt.text}
						kind="bot"
						what="this message"
						reactions={prompt.reactions ?? []}
						onReact={actions.onReact ? (emoji) => actions.onReact?.(prompt.id, emoji) : undefined}
						onReply={
							actions.onReply
								? () => actions.onReply?.({ id: prompt.id, text: prompt.text, from: prompt.from })
								: undefined
						}
					/>
				</div>
			</div>
		);
	}
	return (
		<div className="bubble-row user msg" id={`entry-${prompt.id}`} tabIndex={-1}>
			<div className="msg-inner user">
				{(() => {
					const { quote, text } = splitQuote(prompt.text);
					const files =
						props.slug && prompt.attachments?.length ? (
							<AttachmentChips slug={props.slug} attachments={prompt.attachments} />
						) : null;
					// Only files, no words: the chips alone (no empty bubble).
					const bubble = (shown: string) =>
						shown.trim() === "" && files ? null : <div className="bubble user">{shown}</div>;
					return quote === "" ? (
						<>
							{bubble(prompt.text)}
							{files}
						</>
					) : (
						<>
							<div className="quote-chip">{quote}</div>
							{bubble(text)}
							{files}
						</>
					);
				})()}
				<ReactionChips
					reactions={prompt.reactions ?? []}
					onReact={actions.onReact ? (emoji) => actions.onReact?.(prompt.id, emoji) : undefined}
				/>
				<MessageActions
					id={prompt.id}
					text={prompt.text}
					kind="user"
					what="this message"
					reactions={prompt.reactions ?? []}
					onReact={actions.onReact ? (emoji) => actions.onReact?.(prompt.id, emoji) : undefined}
					onReply={
						actions.onReply
							? () => actions.onReply?.({ id: prompt.id, text: prompt.text })
							: undefined
					}
				/>
			</div>
		</div>
	);
}

/** The bot's identity and current avatar state for the open turn's status row. */
export type StatusAvatar = {
	slug: string;
	name: string;
	role?: string;
	state: AvatarState;
};

/** The working line of the running turn: the bot's 24px live avatar, stable phrase (`workingPhrase`), and elapsed time. Fixed height. */
function StatusRow({ turn, avatar }: { turn: Turn; avatar?: StatusAvatar }) {
	const now = useNow(true);
	return (
		<div className="status-row">
			{avatar ? (
				<Avatar
					slug={avatar.slug}
					name={avatar.name}
					role={avatar.role}
					size={24}
					state={avatar.state}
					badge={false}
				/>
			) : null}
			{/* No role="status" here: Chat.tsx keeps one persistent sr-only live region (screen readers miss content
				present at mount); the elapsed seconds are decorative. */}
			<span className="live-status-label shimmer">{workingPhrase(turn)}</span>
			{turn.startedAt ? (
				<span className="muted" aria-hidden="true">
					{" "}
					· {formatDuration(Math.max(0, now - turn.startedAt))}
				</span>
			) : null}
		</div>
	);
}

function Failure(props: { turn: Turn; latest: boolean; onRetry?: () => void }) {
	const { turn, latest, onRetry } = props;
	if (!turn.failure) return null;
	// The user pressed Stop: not a failure, nothing to retry.
	if (turn.failure.reason === "aborted") return <p className="muted stopped">{tr("Stopped.")}</p>;
	if (!latest) return <p className="muted stopped">{tr("Couldn't answer this one.")}</p>;
	return (
		<Alert
			message={failureMessage(turn.failure)}
			action={onRetry ? { label: tr("Try again"), onClick: onRetry } : undefined}
		/>
	);
}

export function TurnView(props: {
	turn: Turn;
	/** This turn is the newest turn of the timeline: a failure keeps the full Alert, older turns stay quiet. */
	latest: boolean;
	replyName?: string;
	/** The bot's live presence on the open turn's status row (1:1 chat). */
	statusAvatar?: StatusAvatar;
	/** The turn's steps are shown (folded otherwise). */
	expanded: boolean;
	onToggle: () => void;
	onEditHosts?: () => void;
	/** Offered on a failed newest turn. */
	onRetry?: () => void;
	/** The message hover group (P3a): react and reply on this turn's prompt and answer. */
	actions?: MessageActionHandlers;
	/** What the answer's choices (or role proposal) can do; absent = they are only shown. */
	cards?: CardHandlers;
	/** The lettered question card of the answer (P3): what answered it, whether it is open, and what its buttons do. */
	question?: {
		/** Read only for an answer that has a card (the chat scans the later turns on demand). */
		answeredWith: () => string | undefined;
		open: boolean;
		onPick: (text: string) => Promise<boolean>;
		onOther: () => void;
	};
	/** "Retry" in the answer's ⋯ menu: set only on the bot's last answer (answer-actions.ts `retryEligible`). */
	onRetryAnswer?: () => void;
	/** The bot whose chat this is: attached files open from its workspace (absent = no file chips). */
	slug?: string;
	/**
	 * The card of a `stage_template` call (docs/share-plan.md D7): the chat decides, so the transcript stays a pure view
	 * of the entries. Absent = the step is only its usual plain-language line.
	 */
	shareCard?: (callId: string) => ReactNode;
}) {
	const { turn, expanded, onToggle, onEditHosts, onRetry } = props;
	const actions = props.actions ?? {};
	// A fenced choice card (the server's) wins; otherwise a trailing lettered list is a question card. The text stays whole.
	const question =
		props.question && turn.answer && !turn.answer.card
			? parseQuestionCard(turn.answer.text)
			: undefined;
	const hasSteps = turn.steps.length > 0;
	// A staged template's card (docs/share-plan.md D7) stands under the turn's steps and is never folded away behind
	// "Show steps": it is the one thing in the turn the person can act on.
	const shareCards = props.shareCard
		? turn.steps.flatMap((step) =>
				step.family === "share"
					? step.calls.flatMap((call) => {
							const card = props.shareCard?.(call.callId);
							return card ? [card] : [];
						})
					: [],
			)
		: [];
	const items = turn.items;
	// While the turn runs, commentary reads as prose (the acknowledgement is a message, docs/ux-tool-groups.md §A).
	// Errors stay visible with their explanation and action even if the reader folds the other steps.
	const commentary = turn.open ? items.filter((item) => item.type === "commentary") : [];
	const stepItems = turn.open ? items.filter((item) => item.type === "step") : [];
	const failedItems = stepItems.filter(
		(item) => item.type === "step" && item.step.status === "error",
	);
	const hasFold = turn.open ? stepItems.length > failedItems.length : hasSteps;
	const expandedItems = turn.open ? stepItems : hasSteps ? items : [];
	const foldedSteps =
		turn.open && failedItems.length > 0 ? (
			<TurnWork items={failedItems} onEditHosts={onEditHosts} />
		) : null;
	const foldLabel = turn.open
		? expanded
			? tr("Hide steps")
			: tr("Show steps")
		: turn.summary !== ""
			? turn.summary
			: expanded
				? tr("Hide steps")
				: tr("Show steps");
	const foldMeta =
		!turn.open && turn.durationMs !== undefined
			? turn.summary !== ""
				? formatDuration(turn.durationMs)
				: tr("Worked for {duration}", { duration: formatDuration(turn.durationMs) })
			: undefined;
	return (
		<section className={turn.open ? "turn open" : "turn"}>
			{turn.prompt ? (
				<Prompt
					prompt={turn.prompt}
					actions={actions}
					slug={props.slug}
					replyName={props.replyName}
				/>
			) : null}
			{commentary.map((item) =>
				item.type === "commentary" ? (
					<div
						className="answer"
						key={item.key}
						id={item.entryId !== undefined ? `entry-${item.entryId}` : undefined}
						tabIndex={item.entryId !== undefined ? -1 : undefined}
					>
						<Markdown text={item.text} />
					</div>
				) : null,
			)}
			{hasFold ? (
				<button type="button" className="fold" aria-expanded={expanded} onClick={onToggle}>
					<span className="fold-label">{foldLabel}</span>
					{foldMeta ? <span className="fold-meta">{`· ${foldMeta}`}</span> : null}
					<span className="fold-chevron" aria-hidden="true">
						<Icon name={expanded ? "chevron-down" : "chevron-right"} size={14} />
					</span>
				</button>
			) : null}
			{expanded ? <TurnWork items={expandedItems} onEditHosts={onEditHosts} /> : foldedSteps}
			{/* A live card can read before staging commits; remount only the cards to read the saved draft. */}
			{shareCards.length > 0 ? (
				<Fragment key={turn.open ? "sharing-live" : "sharing-finished"}>
					<div className="share-cards">{shareCards}</div>
				</Fragment>
			) : null}
			{props.slug && turn.generatedImages?.length ? (
				<div className="generated-media">
					<AttachmentChips slug={props.slug} attachments={turn.generatedImages} />
				</div>
			) : null}
			{turn.answer ? (
				// The bot's answer is prose, not a bubble; the group floats in its right gutter, so revealing it never
				// reflows the answer (docs/design.md §6).
				<div
					className="answer-row msg"
					id={`entry-${turn.answer.id}`}
					data-entry-ids={turn.answer.entryIds?.join(" ")}
					tabIndex={-1}
				>
					<div className="msg-inner bot">
						{turn.answer.text.trim() !== "" ? (
							<div className="answer">
								<Markdown text={turn.answer.text} />
							</div>
						) : null}
						{turn.answer.sources?.length ? <SourcesStrip sources={turn.answer.sources} /> : null}
						{turn.answer.card ? (
							<CardView
								id={turn.answer.id}
								card={turn.answer.card}
								answeredWith={turn.answer.answeredWith}
								handlers={props.cards ?? {}}
							/>
						) : null}
						{question && props.question ? (
							<QuestionCardView
								card={question}
								answeredWith={props.question.answeredWith()}
								open={props.question.open}
								onPick={props.question.onPick}
								onOther={props.question.onOther}
							/>
						) : null}
						<ReactionChips
							reactions={turn.answer.reactions ?? []}
							onReact={
								actions.onReact
									? (emoji) => actions.onReact?.(turn.answer?.id ?? 0, emoji)
									: undefined
							}
						/>
						<MessageActions
							id={turn.answer.id}
							text={turn.answer.text}
							onRetry={props.onRetryAnswer}
							kind="bot"
							what="this answer"
							reactions={turn.answer.reactions ?? []}
							onReact={
								actions.onReact
									? (emoji) => actions.onReact?.(turn.answer?.id ?? 0, emoji)
									: undefined
							}
							onReply={
								actions.onReply
									? () =>
											actions.onReply?.({
												id: turn.answer?.id ?? 0,
												text: turn.answer?.text ?? "",
											})
									: undefined
							}
						/>
					</div>
				</div>
			) : null}
			{turn.open && turn.partial ? (
				<div className="answer partial">
					<Markdown text={turn.partial} />
				</div>
			) : null}
			{!turn.open ? <Failure turn={turn} latest={props.latest} onRetry={onRetry} /> : null}
			{turn.open ? <StatusRow turn={turn} avatar={props.statusAvatar} /> : null}
		</section>
	);
}
