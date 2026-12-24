// The Share button at the right end of a bot's chat header (docs/share-plan.md slice S6, docs/tool-model-redesign.md
// Slice 3). Before anything is published it offers ONE item — "Create a copy / Share a template link" — which calls
// `POST /api/bots/:slug/share/stage` directly and opens the review/publish TemplateDialog (zero LLM tokens, nothing
// public until Publish is pressed). Once a link exists the menu offers: View template details / Update template / Delete
// template.
import { lazy, type RefObject, Suspense, useRef, useState } from "react";
import { ApiError, api, UnauthorizedError } from "./api.ts";
import type { StoredAvatar } from "./avatar.ts";
import { BotMenuPortal } from "./BotMenu.tsx";
import { restoreFocus } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { copyText } from "./MessageMenu.tsx";
import {
	DELETED_NOTICE,
	MENU_LOADING,
	SHARE_LABEL,
	SHARE_MENU_LABEL,
	shareMenuItems,
} from "./share-menu.ts";
import {
	draftFileHref,
	draftIsNewer,
	draftPreview,
	fieldNote,
	keptCount,
	memoriesLabel,
	memoryRows,
	PUBLIC_URL_HINT,
	publishedDetails,
	publishPayload,
	refusalText,
	type ShareState,
	shareStatus,
} from "./share-state.ts";
import type { MenuAction } from "./sidebar.ts";
import type { ShareView } from "./TemplateDetails.tsx";

const TemplateDialog = lazy(() =>
	import("./TemplateDetails.tsx").then((m) => ({ default: m.TemplateDialog })),
);
const [ShareDeleteDialog, resetShareDelete] = lazyScreen(() =>
	import("./ShareDelete.tsx").then((m) => m.ShareDeleteDialog),
);

/** What the menu's actions need from the chat around them. */
export type ShareMenuHost = {
	/** A line in the chat: a failure in plain words (`bad`: the error look), or "Template deleted". */
	onNotice: (message: string, details?: string, bad?: boolean) => void;
	/** The session is gone. */
	onUnauthorized: () => void;
	/** Something about the link changed: every card on screen reads the share state again. */
	onChanged: () => void;
	/** Optional callback retained for Chat.tsx compatibility. */
	onSent?: () => void;
};

/**
 * The button, its menu and its dialogs. `share` is the server's answer (undefined = not read, which draws no menu);
 * `busy` is a request in flight; `problem` is the last failure, shown in the dialog that caused it.
 */
export function ShareMenuView(props: {
	bot: { slug: string; name: string; avatar?: StoredAvatar };
	share: ShareState | undefined;
	/** The menu is open, and where it goes (viewport pixels, as `BotMenu` takes them). */
	menu: { x: number; y: number; opener: HTMLElement } | undefined;
	busy?: boolean;
	/** The last failure, in plain words (the details dialog shows it; the chat's alert is the menu's own). */
	problem?: string;
	/** View template details is open. */
	details?: boolean;
	/** Staging review/publish dialog is open (after Create a copy or Update template). */
	staging?: boolean;
	/** Memory ids toggled off in the staging dialog. */
	removed?: ReadonlySet<string>;
	/** Author typed in the staging dialog ("" by default, never prefilled — D14). */
	author?: string;
	/** Delete template asked for a confirmation. */
	deleting?: boolean;
	/** The link was just copied. */
	copied?: boolean;
	/** The share state was asked for and is not here yet. */
	loading?: boolean;
	onToggleMenu: () => void;
	onCloseMenu: (restoreFocus: boolean) => void;
	onChoose: (action: MenuAction) => void;
	/** The Delete confirmation: it, and its refusal. */
	onConfirmDelete: () => void;
	onCancelDelete: () => void;
	onCloseDetails: () => void;
	onCloseStaging?: () => void;
	onToggleMemory?: (memoryId: string) => void;
	onAuthor?: (author: string) => void;
	onPublish?: () => void;
	onCopy: () => void;
	/** The View template details dialog gives the focus back to the Share button when it closes. */
	opener?: RefObject<HTMLButtonElement | null>;
	/** Resolved visible opener element for modals (`.bot-pill` on phones when `.share-btn` is hidden). */
	dialogOpener?: HTMLElement;
}) {
	const {
		bot,
		share,
		menu,
		busy,
		problem,
		details,
		staging,
		removed = new Set<string>(),
		author = "",
		deleting,
		copied,
		loading,
		onToggleMenu,
		onCloseMenu,
		onChoose,
		onConfirmDelete,
		onCancelDelete,
		onCloseDetails,
		onCloseStaging,
		onToggleMemory,
		onAuthor,
		onPublish,
		onCopy,
		opener,
		dialogOpener,
	} = props;
	const open = menu !== undefined;
	const published = publishedDetails(share);
	const draft = share?.draft;
	const draftStatus = draft && share ? shareStatus(share, draft.callId) : undefined;
	const updating = draft ? draftIsNewer(draft, share?.published) : false;
	const stagingView: ShareView | undefined =
		staging && share && draft && draftStatus
			? {
					status: draftStatus,
					slug: bot.slug,
					botName: bot.name,
					memories: memoryRows(share),
					removed,
					onToggle: draftStatus === "staged" ? onToggleMemory : undefined,
					nameNote: fieldNote(share.warnings, "name"),
					descriptionNote: fieldNote(share.warnings, "description"),
					instructionsNote: fieldNote(share.warnings, "instructions"),
					countLine: memoriesLabel(keptCount(draft.memories, [...removed]), draft.memories.length),
					author,
					onAuthor: draftStatus === "staged" ? onAuthor : undefined,
					publishHint:
						draftStatus === "published" || share.publicUrlConfigured
							? undefined
							: tr(PUBLIC_URL_HINT),
					busy,
					onPublish,
					publishLabel: updating ? tr("Update link") : undefined,
					onCopy,
					downloadHref:
						draftStatus === "staged" ? draftFileHref(bot.slug, [...removed]) : undefined,
					copied,
				}
			: undefined;

	return (
		<>
			<button
				type="button"
				className={open ? "ghost share-btn open" : "ghost share-btn"}
				ref={opener}
				aria-haspopup="menu"
				aria-expanded={open}
				title={tr(SHARE_LABEL)}
				onClick={onToggleMenu}
			>
				<span className="share-icon" aria-hidden="true">
					<Icon name="share" size={16} />
				</span>
				<span className="share-word">{tr(SHARE_LABEL)}</span>
			</button>
			{/* Nothing is drawn while the state is being read: an item that cannot say what it does is worse than no menu. */}
			{open && share !== undefined ? (
				<BotMenuPortal
					label={tr(SHARE_MENU_LABEL)}
					items={shareMenuItems(share).map((item) => ({
						...item,
						label: tr(item.label),
						...(item.hint ? { hint: tr(item.hint) } : {}),
					}))}
					x={menu.x}
					y={menu.y}
					opener={menu.opener}
					onChoose={onChoose}
					onClose={onCloseMenu}
				/>
			) : null}
			{open && loading ? (
				<span className="sr-only" role="status">
					{tr(MENU_LOADING)}
				</span>
			) : null}
			{staging && share && draft && draftStatus && stagingView ? (
				<Suspense fallback={null}>
					<TemplateDialog
						template={{
							...draftPreview(share, draftStatus, author),
							...(bot.avatar ? { avatar: bot.avatar } : {}),
						}}
						name={draft.name}
						busy={busy}
						share={stagingView}
						error={problem ? { message: problem } : undefined}
						opener={dialogOpener ?? opener?.current ?? undefined}
						onCancel={onCloseStaging ?? onCloseDetails}
					/>
				</Suspense>
			) : null}
			{details && published ? (
				<Suspense fallback={null}>
					<TemplateDialog
						// The dialog draws the bot's own look: "View template details" is about this bot, not about a file.
						template={{ ...published.template, ...(bot.avatar ? { avatar: bot.avatar } : {}) }}
						name={published.template.name}
						busy={busy}
						live={{ countLine: published.countLine, missingContext: published.missingContext }}
						copy={{ onClick: onCopy, copied }}
						opener={dialogOpener ?? opener?.current ?? undefined}
						onCancel={onCloseDetails}
					/>
				</Suspense>
			) : null}
			<LazyBoundary
				title="Delete template"
				active={Boolean(deleting)}
				onReset={resetShareDelete}
				onClose={onCancelDelete}
			>
				{deleting ? (
					<Suspense fallback={null}>
						<ShareDeleteDialog
							busy={busy === true}
							error={problem ? { message: problem } : undefined}
							opener={dialogOpener ?? opener?.current ?? undefined}
							onDelete={onConfirmDelete}
							onCancel={onCancelDelete}
						/>
					</Suspense>
				) : null}
			</LazyBoundary>
		</>
	);
}

type Load =
	| { kind: "loading" }
	| { kind: "ready"; share: ShareState }
	| { kind: "error"; message: string; details?: string };

/**
 * The Share menu with its requests: the state is read on open and after every action; Create a copy and Update template
 * call `POST …/share/stage` directly and open the review dialog; Delete asks first (`ShareDeleteDialog`) and only then
 * calls `DELETE …/share`.
 */
export function ShareMenu(props: {
	slug: string;
	botName: string;
	avatar?: StoredAvatar;
	busy?: boolean;
	host: ShareMenuHost;
	/** Lets the mobile Info Pane trigger this menu without duplicating Share state. */
	openRef?: RefObject<(() => void) | null>;
}) {
	const { slug, botName, avatar, host, openRef } = props;
	const { onNotice, onUnauthorized, onChanged } = host;
	const button = useRef<HTMLButtonElement>(null);
	const [menu, setMenu] = useState<{ x: number; y: number; opener: HTMLElement } | undefined>();
	const [dialogOpener, setDialogOpener] = useState<HTMLElement | undefined>(undefined);
	const [load, setLoad] = useState<Load | undefined>(undefined);
	const [sending, setSending] = useState(false);
	const [details, setDetails] = useState(false);
	const [staging, setStaging] = useState(false);
	const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
	const [author, setAuthor] = useState("");
	const [deleting, setDeleting] = useState(false);
	const [copied, setCopied] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();

	/** Read the share state again (on open, and after every action). A failure closes the menu and says why. */
	const refresh = async (): Promise<ShareState | undefined> => {
		try {
			const share = await api.shareState(slug);
			setLoad({ kind: "ready", share });
			return share;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return undefined;
			}
			const message = cause instanceof Error ? cause.message : String(cause);
			setLoad({ kind: "error", message });
			setMenu(undefined);
			onNotice(tr("Couldn't read the share settings."), message, true);
			return undefined;
		}
	};

	const resolveOpener = (): { el: HTMLElement; box: DOMRect; hidden: boolean } | undefined => {
		const el = button.current;
		if (!el) return undefined;
		const box = el.getBoundingClientRect();
		const hidden = box.width === 0 && box.height === 0;
		return {
			el: hidden ? (document.querySelector<HTMLElement>(".bot-pill") ?? el) : el,
			box,
			hidden,
		};
	};

	/** Open the menu under the button (or centered on phones when the header button is hidden), or close it. */
	const toggle = (): void => {
		if (menu) {
			setMenu(undefined);
			return;
		}
		const opener = resolveOpener();
		if (!opener) return;
		setDialogOpener(opener.el);
		const anchor = opener.hidden ? opener.el.getBoundingClientRect() : opener.box;
		setMenu(
			opener.hidden
				? {
						x: Math.max(12, Math.round((window.innerWidth - 220) / 2)),
						y: Math.round(anchor.bottom + 4),
						opener: opener.el,
					}
				: { x: opener.box.left, y: Math.round(opener.box.bottom + 4), opener: opener.el },
		);
		setProblem(undefined);
		setLoad({ kind: "loading" });
		void refresh();
	};
	if (openRef) openRef.current = toggle;

	const fallbackOpener = (): HTMLElement | undefined => resolveOpener()?.el;

	/** Stage a fresh draft directly from server state and open the review/publish dialog. */
	const stage = async (): Promise<void> => {
		setSending(true);
		setProblem(undefined);
		try {
			const share = await api.stageShare(slug);
			setLoad({ kind: "ready", share });
			setRemoved(new Set());
			setAuthor("");
			setStaging(true);
			onChanged();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else
				onNotice(
					tr("Couldn't prepare a shareable template."),
					cause instanceof Error ? cause.message : String(cause),
					true,
				);
		} finally {
			setSending(false);
		}
	};

	/** Publish or update the staged draft from the review dialog. */
	const publish = async (): Promise<void> => {
		const share = load?.kind === "ready" ? load.share : undefined;
		const draft = share?.draft;
		if (!share || !draft) return;
		const update = draftIsNewer(draft, share.published);
		setSending(true);
		setProblem(undefined);
		try {
			const body = publishPayload({
				draft,
				removed: [...removed],
				author,
			});
			const next = update ? await api.updateShare(slug, body) : await api.publishShare(slug, body);
			setLoad({ kind: "ready", share: next });
			onChanged();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 409) {
				const text = refusalText(cause.reason);
				setProblem(text);
				onNotice(text);
				await refresh();
				onChanged();
			} else {
				const message = update ? tr("Couldn't update the link.") : tr("Couldn't publish that.");
				setProblem(message);
				onNotice(message, undefined, true);
			}
		} finally {
			setSending(false);
		}
	};

	const choose = (action: MenuAction): void => {
		const opener = menu?.opener;
		if (opener) setDialogOpener(opener);
		setMenu(undefined);
		if (opener) opener.focus();
		const share = load?.kind === "ready" ? load.share : undefined;
		if (action === "share-create" || action === "share-update") void stage();
		else if (action === "share-details") {
			if (share?.published === undefined) void refresh();
			else setDetails(true);
		} else if (action === "share-delete") {
			if (share?.published === undefined) void refresh();
			else setDeleting(true);
		}
	};

	const copy = async (): Promise<void> => {
		const url = load?.kind === "ready" ? load.share.published?.url : undefined;
		if (!url) return;
		if (await copyText(url)) {
			setCopied(true);
			onNotice(tr("Link has been copied to clipboard"));
			setTimeout(() => setCopied(false), 1500);
		} else onNotice(tr("The link can't be copied here."));
	};

	/** Delete template: the confirmed press turns the link off, then every card reads the state again. */
	const remove = async (): Promise<void> => {
		setSending(true);
		setProblem(undefined);
		try {
			const share = await api.deleteShare(slug);
			setLoad({ kind: "ready", share });
			setDeleting(false);
			onNotice(tr(DELETED_NOTICE));
			onChanged();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else {
				const message =
					cause instanceof Error ? cause.message : tr("Couldn't delete this template.");
				setProblem(tr("Couldn't delete this template."));
				onNotice(tr("Couldn't delete this template."), message, true);
			}
		} finally {
			setSending(false);
		}
	};

	return (
		<ShareMenuView
			bot={{ slug, name: botName, avatar }}
			share={load?.kind === "ready" ? load.share : undefined}
			menu={menu}
			busy={sending}
			problem={problem}
			details={details}
			staging={staging}
			removed={removed}
			author={author}
			deleting={deleting}
			copied={copied}
			loading={load?.kind === "loading"}
			opener={button}
			dialogOpener={dialogOpener}
			onToggleMenu={toggle}
			onCloseMenu={(restore) => {
				const opener = menu?.opener;
				setMenu(undefined);
				if (restore) opener?.focus();
			}}
			onChoose={choose}
			onConfirmDelete={() => void remove()}
			onCancelDelete={() => {
				setDeleting(false);
				restoreFocus(fallbackOpener());
			}}
			onCloseDetails={() => {
				setDetails(false);
				restoreFocus(fallbackOpener());
			}}
			onCloseStaging={() => {
				setStaging(false);
				restoreFocus(fallbackOpener());
			}}
			onToggleMemory={(id) =>
				setRemoved((previous) => {
					const next = new Set(previous);
					if (!next.delete(id)) next.add(id);
					return next;
				})
			}
			onAuthor={setAuthor}
			onPublish={() => void publish()}
			onCopy={() => void copy()}
		/>
	);
}
