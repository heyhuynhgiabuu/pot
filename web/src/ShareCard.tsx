// The share card (docs/share-plan.md D7, D8, D14; slice S3): the card a `stage_template` tool call leaves in the bot's
// own timeline — the bot's avatar, the template's name, its description and a status badge, with Publish (which becomes
// Copy link once the draft is live) and View Details. Every field comes from `GET /api/bots/:slug/share` and nowhere
// else: the draft's `callId` is matched against the tool call that rendered the card, so the model's own sentences about
// the template are never shown here. Publish from the card publishes the WHOLE draft (no removals, no author); removing
// memories and naming an author happen in View Details (TemplateDetails.tsx, the S1 dialog extended).
//
// Split in two like the rest of the UI: `ShareCardView` is the card itself (pure — state in, markup out, no fetch), and
// `ShareCard` reads the share state, keeps what the person changed and does the three requests. After Publish the card
// refetches and tells the chat, so an older call's card turns grey ("Replaced by a newer draft", D7) on every card.
import { lazy, type RefObject, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, UnauthorizedError } from "./api.ts";
import type { StoredAvatar } from "./avatar.ts";
import { restoreFocus } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { copyText } from "./MessageMenu.tsx";
import {
	draftFileHref,
	draftIsNewer,
	draftPreview,
	fieldNote,
	keptCount,
	memoriesLabel,
	memoryRows,
	PUBLIC_URL_HINT,
	publishPayload,
	refusalText,
	type ShareState,
	type ShareStatus,
	STATUS_TEXT,
	shareStatus,
} from "./share-state.ts";
import type { ShareView } from "./TemplateDetails.tsx";

const TemplateDialog = lazy(() =>
	import("./TemplateDetails.tsx").then((m) => ({ default: m.TemplateDialog })),
);

/** The muted line under a status badge. */
const STATUS_NOTE: Partial<Record<ShareStatus, string>> = {
	staged: "Nothing is public yet — Publish to make a link.",
	replaced: "Only the newest draft can be published.",
};

/**
 * The line under the badge of a draft staged while a link is live (slice S6): the link still serves the older copy until
 * the person presses Update link.
 */
const STAGED_WHILE_PUBLISHED_NOTE =
	"The link still serves the older copy — Update link puts this one in its place.";

/** What the card shows of the bot it belongs to: its name (the avatar's initial) and the stored look, if any. */
export type ShareCardBot = { name: string; avatar?: StoredAvatar };

/**
 * The card itself: the server's share state in, markup out. Nothing here is model text — the name, the description and
 * the memories are the draft the server stored, and the badge is derived from the call this card belongs to.
 */
export function ShareCardView(props: {
	slug: string;
	bot: ShareCardBot;
	share: ShareState;
	/** Which of the three states this call's card is in (`shareStatus`). */
	status: ShareStatus;
	/** The memory ids the person removed in View Details ([] until they do). */
	removed: ReadonlySet<string>;
	/** What the person typed in the author field ("" by default, never prefilled — D14). */
	author: string;
	/** A request is in flight: the buttons wait. */
	busy?: boolean;
	/** The link was just copied (the small inline state, and the toast the chat shows). */
	copied?: boolean;
	/** The last refusal, shown in the dialog ("The draft changed — reopen it to see the latest"). */
	problem?: string;
	/** View Details is open. */
	open?: boolean;
	onOpen: () => void;
	onClose: () => void;
	onToggle: (memoryId: string) => void;
	onAuthor: (author: string) => void;
	/** Publish; `fromDialog` true carries the removals and the author, false is the card's own "publish all of it". */
	onPublish: (fromDialog: boolean) => void;
	onCopy: () => void;
	/** The View Details button: the focus goes back to it when the dialog closes. */
	opener?: RefObject<HTMLButtonElement | null>;
}) {
	const {
		slug,
		bot,
		share: state,
		status,
		removed,
		author,
		busy,
		copied,
		problem,
		open,
		onOpen,
		onClose,
		onToggle,
		onAuthor,
		onPublish,
		onCopy,
		opener,
	} = props;
	const draft = state.draft;
	// Nothing the server holds, or a call whose draft a newer one replaced for good: no card to draw.
	if (!draft) return null;
	const live = status === "published";
	const stale = status === "replaced";
	// Staged while published (slice S6): a link exists and this draft is newer than what it serves — the action is Update link.
	const updating = draftIsNewer(draft, state.published);
	const kept = keptCount(draft.memories, [...removed]);
	const view: ShareView = {
		status,
		slug,
		botName: bot.name,
		memories: memoryRows(state),
		removed,
		// A published link is not edited here: removing memories is what Publish does (Update is a later slice).
		onToggle: live || stale ? undefined : onToggle,
		nameNote: fieldNote(state.warnings, "name"),
		descriptionNote: fieldNote(state.warnings, "description"),
		instructionsNote: fieldNote(state.warnings, "instructions"),
		countLine: memoriesLabel(kept, draft.memories.length),
		author,
		onAuthor,
		publishHint: live || state.publicUrlConfigured ? undefined : tr(PUBLIC_URL_HINT),
		busy,
		onPublish: () => onPublish(true),
		publishLabel: updating ? tr("Update link") : undefined,
		onCopy,
		copied,
	};

	return (
		<div className={stale ? "share-card replaced" : "share-card"}>
			<div className="share-head">
				<Avatar slug={slug} name={bot.name} size={32} avatar={bot.avatar} />
				<div className="share-heading">
					<p className="share-name">{draft.name}</p>
					<p className={`share-badge ${status}`}>{tr(STATUS_TEXT[status])}</p>
				</div>
			</div>
			{draft.description ? <p className="share-description">{draft.description}</p> : null}
			{updating ? (
				<p className="muted share-status-note">{tr(STAGED_WHILE_PUBLISHED_NOTE)}</p>
			) : STATUS_NOTE[status] ? (
				<p className="muted share-status-note">{tr(STATUS_NOTE[status])}</p>
			) : null}
			{/* A replaced card keeps its words and loses every button: only the newest draft can be published (D7). */}
			{stale ? null : (
				<>
					<div className="share-actions">
						{live ? (
							state.published?.url ? (
								<button type="button" className="primary" disabled={busy} onClick={onCopy}>
									<Icon name="copy" size={14} />
									<span>{copied ? tr("Copied") : tr("Copy link")}</span>
								</button>
							) : null
						) : (
							<button
								type="button"
								className="primary"
								disabled={busy || !state.publicUrlConfigured}
								onClick={() => onPublish(false)}
							>
								{busy ? tr("Updating…") : updating ? tr("Update link") : tr("Publish")}
							</button>
						)}
						<button type="button" className="ghost" ref={opener} onClick={onOpen}>
							{tr("View Details")}
						</button>
						{live ? null : (
							<a
								className="link share-download"
								href={draftFileHref(slug, [...removed])}
								download=""
							>
								{tr("Download file")}
							</a>
						)}
					</div>
					{state.publicUrlConfigured ? null : <p className="share-hint">{tr(PUBLIC_URL_HINT)}</p>}
				</>
			)}
			{copied ? (
				<span className="sr-only" role="status">
					{tr("Link has been copied to clipboard")}
				</span>
			) : null}
			{open ? (
				<Suspense fallback={null}>
					<TemplateDialog
						template={draftPreview(state, status, author)}
						name={draft.name}
						busy={busy}
						share={view}
						error={problem ? { message: problem } : undefined}
						opener={opener?.current ?? undefined}
						onCancel={onClose}
					/>
				</Suspense>
			) : null}
		</div>
	);
}

/** What the card needs from the chat it sits in. */
export type ShareCardHost = {
	/** The app's toast: a failure in plain words, or "Link has been copied to clipboard". */
	onNotice: (message: string) => void;
	/** The session is gone. */
	onUnauthorized: () => void;
	/** Something about the link changed: every card on screen reads the share state again. */
	onChanged: () => void;
};

type Load =
	| { kind: "loading" }
	| { kind: "ready"; share: ShareState }
	| { kind: "error"; message: string };

/**
 * The card of one `stage_template` call (`callId`), with the share state it reads. It renders nothing until the server
 * confirms a draft — a call the share state does not know says nothing rather than guessing from the call's arguments.
 */
export function ShareCard(props: {
	slug: string;
	callId: string;
	bot: ShareCardBot;
	host: ShareCardHost;
	/** Counts up when another card published: read the share state again. */
	refreshKey?: number;
}) {
	const { slug, callId, bot, host, refreshKey = 0 } = props;
	const { onNotice, onUnauthorized, onChanged } = host;
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState(false);
	/** The last refusal, in the dialog's own words (a stale draft, a link that already exists). */
	const [problem, setProblem] = useState<string | undefined>();
	// What View Details changed and has not sent yet: the removed memory ids and the typed author. Kept here, so closing
	// the dialog and opening it again shows the same choices.
	const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
	const [author, setAuthor] = useState("");
	const opener = useRef<HTMLButtonElement>(null);

	const refresh = useCallback(async (): Promise<void> => {
		try {
			setLoad({ kind: "ready", share: await api.shareState(slug) });
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else
				setLoad({
					kind: "error",
					message: cause instanceof Error ? cause.message : String(cause),
				});
		}
	}, [slug, onUnauthorized]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the bot, the call and another card's publish are the triggers
	useEffect(() => {
		void refresh();
	}, [slug, callId, refreshKey]);

	// "Copied" is announced, then forgotten (as the message menu does).
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);

	if (load.kind === "loading") return <div className="share-card loading" aria-hidden="true" />;
	if (load.kind === "error")
		return <Alert message={tr("Couldn't read the draft.")} details={load.message} />;

	const state = load.share;
	const status = shareStatus(state, callId);
	if (!state.draft || status === undefined) return null;

	const publish = async (fromDialog: boolean): Promise<void> => {
		const draft = state.draft;
		if (!draft) return;
		// Staged while a link is live (slice S6): the same press updates the snapshot under the same id (PUT) instead of
		// publishing a second link, which the server would refuse with 409 `already-published` (D4, D8).
		const update = draftIsNewer(draft, state.published);
		setBusy(true);
		setProblem(undefined);
		try {
			const body = publishPayload({
				draft,
				removed: fromDialog ? [...removed] : [],
				author: fromDialog ? author : undefined,
			});
			const next = update ? await api.updateShare(slug, body) : await api.publishShare(slug, body);
			setLoad({ kind: "ready", share: next });
			onChanged();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 409) {
				// The draft changed under this card (or the link was published elsewhere): say so, then read what is true.
				const text = refusalText(cause.reason);
				setProblem(text);
				onNotice(text);
				await refresh();
				onChanged();
			} else {
				const message = update ? tr("Couldn't update the link.") : tr("Couldn't publish that.");
				setProblem(message);
				onNotice(message);
			}
		} finally {
			setBusy(false);
		}
	};

	const copy = async (): Promise<void> => {
		const url = state.published?.url;
		if (!url) return;
		if (await copyText(url)) {
			setCopied(true);
			onNotice(tr("Link has been copied to clipboard"));
		} else onNotice(tr("The link can't be copied here."));
	};

	return (
		<ShareCardView
			slug={slug}
			bot={bot}
			share={state}
			status={status}
			removed={removed}
			author={author}
			busy={busy}
			copied={copied}
			problem={problem}
			open={open}
			opener={opener}
			onOpen={() => setOpen(true)}
			onClose={() => {
				// Back to the button that opened it, with dialog.ts's fallbacks when it is gone (a new card replaced it).
				const button = opener.current ?? undefined;
				setOpen(false);
				restoreFocus(button);
			}}
			onToggle={(id) =>
				setRemoved((previous) => {
					const next = new Set(previous);
					if (!next.delete(id)) next.add(id);
					return next;
				})
			}
			onAuthor={setAuthor}
			onPublish={(fromDialog) => void publish(fromDialog)}
			onCopy={() => void copy()}
		/>
	);
}
