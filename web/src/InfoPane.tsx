// The info pane (docs/info-pane-plan.md; Grok Bot's right column): the open bot's (or group chat's) big avatar and name.
// A bot's has the inline avatar editor behind the avatar's pencil, a Suggested group (Create a routine, Hide) and the
// Computer card (the Activity tab, the default) or the Library tab (the files the bot made); a group chat's lists its members
// (the old Members dialog, G1: read-only; no tabs). A complementary
// `aside` beside the chat from 1024px up; below that it is a dialog over the chat (focus trapped, Esc and the scrim close it;
// under 768px it fills the screen). Whether it is open lives in App (info-pane.ts, per browser); opening moves the focus to
// the heading and closing gives it back to the pill — both done by App, which knows which of the two happened.
import {
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	Suspense,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Alert } from "./Alert.tsx";
import { AvatarEditor } from "./AvatarEditor.tsx";
import {
	ApiError,
	type ApprovalInfo,
	api,
	type BotInfo,
	type JobInfo,
	UnauthorizedError,
} from "./api.ts";
import {
	displayName as fileDisplayName,
	MAX_ATTACHMENT_BYTES,
	maxAttachmentBytesFor,
} from "./attachments.ts";
import { derivedAvatar, displayName, type StoredAvatar, storedAvatar } from "./avatar.ts";
import { prepareAvatarImage } from "./avatar-image.ts";
import { browserDeps } from "./avatar-image-browser.ts";
import { BotMenuPortal } from "./BotMenu.tsx";
import { type ComputerStatus, computerLine } from "./computer.ts";
import { trapTab } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Avatar, AvatarsContext, Icon, type IconName } from "./icons.tsx";
import {
	infoPaneEscape,
	loadSuggestedHidden,
	ROUTINE_STARTER,
	saveSuggestedHidden,
} from "./info-pane.ts";
import { JobsPanel } from "./Jobs.tsx";
import { lazyScreen } from "./LazyBoundary.tsx";
import {
	type FileKind,
	fileKind,
	filePreviewable,
	fullDate,
	groupLibrary,
	isHtmlWidgetPath,
	kindWord,
	LIBRARY_CAP,
	type LibraryFile,
	type LibraryFilter,
	libraryDocKind,
	libraryFileUrl,
	loadLibraryFilter,
	mediaKind,
	mtimeMs,
	pinItem,
	placeFloatCard,
	saveLibraryFilter,
	splitPath,
} from "./library.ts";
import { lightboxPreviewable, openFileOrLightbox } from "./lightbox-state.ts";
import { Modal } from "./Modal.tsx";
import type { Loaded } from "./Panels.tsx";
import { StackedAvatar } from "./RoomStack.tsx";
import { memberRows, ROOM_MEMBERS_MAX, type RoomInfo } from "./rooms.ts";
import { type MenuAction, relativeTime } from "./sidebar.ts";
import type { AttachmentDto } from "./state.ts";
import { useComputer } from "./useComputer.ts";
import { overlayOpen, useInfoPaneModal } from "./useInfoPaneModal.ts";
import { type LibraryState, useLibrary } from "./useLibrary.ts";
import { useLibraryHover } from "./useLibraryHover.ts";
import { useWide } from "./useWide.ts";

const [RenameRoomDialog] = lazyScreen(() =>
	import("./RenameRoom.tsx").then((m) => m.RenameRoomDialog),
);

const [LibraryDocModal] = lazyScreen(() =>
	import("./LibraryDocModal.tsx").then((m) => m.LibraryDocModal),
);

const [LibraryMediaModal] = lazyScreen(() =>
	import("./LibraryMediaModal.tsx").then((m) => m.LibraryMediaModal),
);

const [LibraryWidgetModal] = lazyScreen(() =>
	import("./LibraryWidgetModal.tsx").then((m) => m.LibraryWidgetModal),
);

/** What makes the pane a dialog while it overlays the chat (below 1024px). */
const MODAL = { role: "dialog", "aria-modal": true } as const;

/** The column itself: the × at the top right, the avatar slot and the heading (the focus lands on it), then the content. */
function PaneFrame(props: {
	/** A persistent marker under the title (a template-imported bot's "Unverified template" line). */
	badge?: ReactNode;
	heroAction?: ReactNode;
	label: string;
	title: string;
	avatar: ReactNode;
	/** Small pills under the name (a bot's Activity | Library). */
	tabs?: ReactNode;
	onClose: () => void;
	children?: ReactNode;
}) {
	const { label, title, avatar, heroAction, tabs, onClose, children } = props;
	const wide = useWide();
	const pane = useInfoPaneModal({ wide, onClose });
	const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
		// A menu (or another dialog) takes Esc first.
		if (infoPaneEscape(event, { overlayOpen: overlayOpen() })) {
			event.stopPropagation();
			onClose();
			return;
		}
		if (!wide) trapTab(event, pane.current);
	};
	return (
		<>
			{wide ? null : (
				<button
					type="button"
					className="scrim info-scrim"
					tabIndex={-1}
					aria-hidden="true"
					onClick={onClose}
				/>
			)}
			<aside
				id="info-pane"
				className="info-pane"
				aria-label={label}
				{...(wide ? {} : MODAL)}
				ref={pane}
				onKeyDown={onKeyDown}
			>
				<div className="info-top">
					<button type="button" className="ghost icon-btn" onClick={onClose}>
						<Icon name="x" />
						<span className="sr-only">{tr("Close")}</span>
					</button>
				</div>
				<div className="info-hero">
					{avatar}
					<h2 id="info-pane-title" tabIndex={-1}>
						{title}
					</h2>
					{heroAction}
					{props.badge}
					{tabs}
				</div>
				{children}
			</aside>
		</>
	);
}

/** One titled group of the pane (small grey heading, an optional action at its right, then cards). */
function Group(props: { id: string; title: string; action?: ReactNode; children: ReactNode }) {
	return (
		<section className="info-group" aria-labelledby={props.id}>
			<div className="info-group-head">
				<h3 id={props.id}>{props.title}</h3>
				{props.action}
			</div>
			{props.children}
		</section>
	);
}

/** "Suggested": Create a routine. Hide takes the whole group away, for good and for every bot (no way back yet). */
export function SuggestedGroup(props: { onRoutine: () => void; onHide: () => void }) {
	return (
		<Group
			id="info-suggested"
			title={tr("Suggested")}
			action={
				<button type="button" className="link" onClick={props.onHide}>
					{tr("Hide")}
				</button>
			}
		>
			<button type="button" className="info-card info-card-button" onClick={props.onRoutine}>
				<Icon name="clock" />
				<span className="info-card-title">{tr("Create a routine")}</span>
				<Icon name="chevron-right" size={14} />
			</button>
		</Group>
	);
}

/** "Computer": the bot's computer and its state in a small grey line. No picture: the computer is headless. */
export function ComputerCard(props: { status: ComputerStatus }) {
	return (
		<Group id="info-computer" title={tr("Computer")}>
			<div className="info-card">
				<Icon name="monitor" />
				<span className="info-card-text">
					<span className="info-card-title">{tr("Bot's computer")}</span>
					<span className="info-card-sub" role="status">
						{computerLine(props.status)}
					</span>
				</span>
			</div>
		</Group>
	);
}

export type InfoTab = "activity" | "library" | "jobs";

/** The two small pills under a bot's name: Activity (what the pane showed before tabs; the default) and Library. Plain buttons, the active one `aria-pressed`. */
export function InfoTabs(props: { tab: InfoTab; onTab: (tab: InfoTab) => void }) {
	const pill = (tab: InfoTab, label: string) => (
		<button
			type="button"
			className="info-tab"
			aria-pressed={props.tab === tab}
			onClick={() => props.onTab(tab)}
		>
			{label}
		</button>
	);
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset's border and legend rules fight the pills' layout
		<div className="info-tabs" role="group" aria-label={tr("Pane view")}>
			{pill("activity", tr("Activity"))}
			{pill("library", tr("Library"))}
			{pill("jobs", tr("Jobs"))}
		</div>
	);
}

const KIND_ICON: Record<FileKind, IconName> = {
	image: "image",
	video: "video",
	audio: "audio",
	text: "note",
	pdf: "file",
	other: "file",
};

/**
 * Open one file of the library in a new tab (noopener): inline types render there, the rest download. A previewable image
 * of a row does not come here — it opens the app's lightbox (slice 9, `openFileOrLightbox`).
 */
export function openLibraryFile(
	slug: string,
	path: string,
	open: (url: string, target: string, features: string) => unknown = (url, target, features) =>
		window.open(url, target, features),
): void {
	open(libraryFileUrl(slug, path), "_blank", "noopener");
}

export type { LibraryState };

/** The menu one row's "…" opens (placed beside it; Pin or Unpin, by the file's pin state). */
type LibraryMenu = {
	file: LibraryFile;
	pinned: boolean;
	x: number;
	y: number;
	opener: HTMLElement;
};

/**
 * The decorative float card of a hovered row (docs/info-pane-plan.md, slice 7b): the picture (only the kinds the server
 * serves inline — never svg), the kind word, the display name and `bot name · full date`. Drawn inside the pane, clamped to
 * it through `placeFloatCard` and two CSS custom properties set from a ref (never an inline style); `aria-hidden`, because
 * the row's own words already carry all of it.
 */
export function LibraryFloatCard(props: {
	slug: string;
	botName: string;
	file: LibraryFile;
	/** The hovered row (the card sits under it). */
	row: HTMLElement;
	/** The box the card must stay inside (the pane) and the element its pixels are counted from (the list's section). */
	box: HTMLElement;
	origin: HTMLElement;
}) {
	const { row, box, origin, file } = props;
	const card = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = card.current;
		if (!element) return;
		const spot = placeFloatCard(row.getBoundingClientRect(), box.getBoundingClientRect(), {
			width: element.offsetWidth,
			height: element.offsetHeight,
		});
		const from = origin.getBoundingClientRect();
		element.style.setProperty("--card-x", `${Math.round(spot.left - from.left)}px`);
		element.style.setProperty("--card-y", `${Math.round(spot.top - from.top)}px`);
	}, [row, box, origin]);
	return (
		<div className="library-card" aria-hidden="true" ref={card}>
			<LibraryCardContent slug={props.slug} botName={props.botName} file={file} />
		</div>
	);
}

/**
 * What a float card says: the picture (only the kinds the server serves inline — never svg), the kind word, the display name
 * and `bot name · full date`. Pure: the wrapping card places it and hides it from a screen reader.
 */
export function LibraryCardContent(props: { slug: string; botName: string; file: LibraryFile }) {
	const { slug, botName, file } = props;
	const at = mtimeMs(file.mtime);
	const { name } = splitPath(file.path);
	return (
		<>
			{filePreviewable(file.path) ? (
				<img className="library-card-img" src={libraryFileUrl(slug, file.path)} alt="" />
			) : null}
			<span className="library-card-kind">{kindWord(file.path)}</span>
			<span className="library-card-name">{fileDisplayName(name)}</span>
			<span className="library-card-line">
				{Number.isNaN(at) ? botName : `${botName} · ${fullDate(at)}`}
			</span>
		</>
	);
}

/**
 * The Library tab: a row per file (a thumbnail for a previewable image, else the kind's glyph, and the display name; the age
 * and the "…" show on hover or focus only, in CSS), under the Pinned | All pills of slice 8; the empty copy; "Newest 500
 * shown". A row's "…" (a sibling button, so it never opens the file) opens Pin / Unpin, and a hovered row raises the float
 * card after a short pause. Nothing here reads `window` at render: the card mounts only once a hover has paused, and the menu
 * only once it is opened. The one exception is the remembered filter, read from storage in the state's initializer — where
 * there is no storage (the server render) that is All.
 */
export function LibraryPanel(props: {
	slug: string;
	state: LibraryState;
	/** The bot's name, for the float card's date line. */
	botName?: string;
	/** The clock (epoch ms) the ages are counted from. */
	now?: number;
	onOpen?: (path: string) => void;
	/** Pin (`pinned`) or unpin one file; the panel has already shown it. */
	onPin?: (path: string, pinned: boolean) => void;
	/** Attach an existing workspace file directly to the chat composer (0 re-upload). */
	onAttachFile?: (file: AttachmentDto) => void;
	/** Send framed Markdown review comments straight to the bot's chat without replacing the composer draft. */
	onSendComments?: (text: string, requestId: string) => Promise<void>;
	/** Close the narrow overlay pane without moving focus when opening the image lightbox in the chat column. */
	onDismissOverlay?: () => void;
	/** Refresh the Library list after a workspace file deletion. */
	onRefresh?: () => void;
	onUnauthorized?: () => void;
}) {
	const { slug, state } = props;
	const now = props.now ?? Date.now();
	const files = state.list?.files ?? [];
	// A row's click: previewable images and videos open the unified lightbox; audio opens LibraryMediaModal;
	// `.md`/`.csv`/`.tsv` open the lazy document viewer; `.html`/`.htm` open the widget modal; the rest open a new tab.
	const open =
		props.onOpen ??
		((path: string) => {
			if (lightboxPreviewable(path)) props.onDismissOverlay?.();
			openFileOrLightbox(
				slug,
				path,
				files.map((file) => file.path),
				(one) => {
					const found = files.find((file) => file.path === one);
					if (found && mediaKind(one)) setMediaFile(found);
					else if (found && libraryDocKind(one)) setPreviewFile(found);
					else if (found && isHtmlWidgetPath(one)) setWidgetFile(found);
					else openLibraryFile(slug, one);
				},
			);
		});
	// The groups carry the order (docs/info-pane-plan.md, slice 8): the pinned block as its own group, the rest as the server
	// sent it (newest first). Nothing sorts pinned-first on top of that.
	const { pinned, rest } = groupLibrary(files);
	// All until this browser chose otherwise; the choice is one per browser (as the plan says), not per bot: the pane is
	// remounted for each bot and each tab, so the value is read from storage afresh and nothing carries over in memory.
	const [filter, setFilter] = useState<LibraryFilter>(loadLibraryFilter);
	const chooseFilter = (next: LibraryFilter): void => {
		setFilter(next);
		saveLibraryFilter(next);
	};
	const section = useRef<HTMLElement>(null);
	const { hover, showCard, hideCard } = useLibraryHover();
	const [menu, setMenu] = useState<LibraryMenu | undefined>();
	const [previewFile, setPreviewFile] = useState<LibraryFile | undefined>();
	const [mediaFile, setMediaFile] = useState<LibraryFile | undefined>();
	const [widgetFile, setWidgetFile] = useState<LibraryFile | undefined>();
	const [confirmDelete, setConfirmDelete] = useState<LibraryFile | undefined>();
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState<string | undefined>();
	const cancelDeleteRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (confirmDelete && !deleting) cancelDeleteRef.current?.focus();
	}, [confirmDelete, deleting]);

	const handleDelete = async (): Promise<void> => {
		if (!confirmDelete || deleting) return;
		setDeleting(true);
		setDeleteError(undefined);
		try {
			await api.deleteLibraryFile(slug, confirmDelete.path);
			if (previewFile?.path === confirmDelete.path) setPreviewFile(undefined);
			if (mediaFile?.path === confirmDelete.path) setMediaFile(undefined);
			if (widgetFile?.path === confirmDelete.path) setWidgetFile(undefined);
			setConfirmDelete(undefined);
			props.onRefresh?.();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				props.onUnauthorized?.();
			} else {
				setDeleteError(cause instanceof Error ? cause.message : String(cause));
				if (cause instanceof ApiError && cause.status === 404) {
					props.onRefresh?.();
				}
			}
		} finally {
			setDeleting(false);
		}
	};
	const openMenu = (file: LibraryFile, opener: HTMLElement): void => {
		// The menu sits to the left of the "…" and just under it; BotMenu pulls it back inside the window.
		const box = opener.getBoundingClientRect();
		setMenu({ file, pinned: file.pinned === true, x: box.left - 96, y: box.bottom + 4, opener });
	};
	const choose = (action: MenuAction): void => {
		const target = menu;
		setMenu(undefined);
		if (!target) return;
		if (action === "attach") {
			props.onAttachFile?.({
				path: target.file.path,
				name: fileDisplayName(splitPath(target.file.path).name),
				size: target.file.size,
			});
			return;
		}
		target.opener.focus();
		if (action === "delete") {
			setDeleteError(undefined);
			setConfirmDelete(target.file);
			return;
		}
		if (action === "download") {
			// A download is a navigation, not state: hand the browser the same-origin route with the clean name (the
			// `download` attribute overrides the route's inline disposition).
			const anchor = document.createElement("a");
			anchor.href = libraryFileUrl(slug, target.file.path);
			anchor.download = fileDisplayName(splitPath(target.file.path).name);
			anchor.click();
			return;
		}
		props.onPin?.(target.file.path, action === "pin");
	};
	const row = (file: LibraryFile): ReactNode => {
		const { name } = splitPath(file.path);
		const display = fileDisplayName(name);
		const kind = fileKind(file.path);
		const at = mtimeMs(file.mtime);
		const opened = menu?.file.path === file.path;
		return (
			<li
				key={file.path}
				className="library-item"
				onMouseEnter={(event) => showCard(file, event.currentTarget)}
				onMouseLeave={hideCard}
			>
				<button
					type="button"
					className="library-row"
					data-kind={kind}
					title={file.path}
					onClick={() => open(file.path)}
				>
					{/* A picture gets a thumbnail of the file route (decorative: the name carries the row); the rest keep the glyph. */}
					<span className="library-thumb">
						{filePreviewable(file.path) ? (
							<img src={libraryFileUrl(slug, file.path)} loading="lazy" alt="" aria-hidden="true" />
						) : (
							<Icon name={KIND_ICON[kind]} />
						)}
					</span>
					<span className="library-text">
						<span className="library-name">{display}</span>
					</span>
					{/* Shown on hover and on keyboard focus only — CSS, like the "…" beside it. */}
					{Number.isNaN(at) ? null : <span className="library-age">{relativeTime(at, now)}</span>}
				</button>
				{!file.path.startsWith("runs/") ? (
					<button
						type="button"
						className="ghost library-delete"
						aria-label={tr("Delete {name}", { name: display })}
						title={tr("Delete {name}", { name: display })}
						onClick={(event) => {
							event.stopPropagation();
							hideCard();
							setDeleteError(undefined);
							setConfirmDelete(file);
						}}
					>
						<Icon name="trash" size={14} />
					</button>
				) : null}
				{/* A sibling of the row button: its click never opens the file. */}
				<button
					type="button"
					className={opened ? "ghost icon-btn library-more open" : "ghost icon-btn library-more"}
					aria-label={tr("File actions")}
					aria-haspopup="menu"
					aria-expanded={opened}
					onClick={(event) => {
						event.stopPropagation();
						hideCard();
						openMenu(file, event.currentTarget);
					}}
				>
					<Icon name="more" />
				</button>
			</li>
		);
	};
	const listing = (shown: readonly LibraryFile[], labelledBy?: string): ReactNode => (
		<ul className="library-list" aria-labelledby={labelledBy}>
			{shown.map(row)}
		</ul>
	);
	return (
		<section
			className="info-library"
			aria-label={tr("Library")}
			ref={section}
			onMouseLeave={hideCard}
		>
			{state.failed ? (
				<p className="quiet" role="status">
					{tr("Couldn't load the files. Trying again.")}
				</p>
			) : null}
			{state.error ? (
				<Alert message={tr("Couldn't change the pin.")} details={state.error} live />
			) : null}
			{/* The filter pills (slice 8): All by default, remembered per browser; All is the one the server render shows. */}
			{/* biome-ignore lint/a11y/useSemanticElements: a fieldset's border and legend rules fight the pills' layout */}
			<div className="library-filters" role="group" aria-label={tr("Which files")}>
				<button
					type="button"
					className="library-filter"
					aria-pressed={filter === "pinned"}
					onClick={() => chooseFilter("pinned")}
				>
					{tr("Pinned")}
				</button>
				<button
					type="button"
					className="library-filter"
					aria-pressed={filter === "all"}
					onClick={() => chooseFilter("all")}
				>
					{tr("All")}
				</button>
			</div>
			{/* The general empty copy belongs to All: the Pinned view says why it is empty instead. */}
			{state.list !== undefined && files.length === 0 && !state.failed && filter === "all" ? (
				<p className="quiet info-library-empty">
					{tr("Pages, files, and apps this bot makes show up here.")}
				</p>
			) : null}
			{filter === "pinned" && pinned.length === 0 && state.list !== undefined && !state.failed ? (
				<p className="quiet info-library-none">{tr("No pinned files yet.")}</p>
			) : null}
			{filter === "pinned" && pinned.length > 0 ? listing(pinned) : null}
			{filter === "all" && files.length > 0 ? (
				<>
					{pinned.length > 0 ? (
						<h3 className="library-group-head" id="library-pinned">
							{tr("Pinned")}
						</h3>
					) : null}
					{pinned.length > 0 ? listing(pinned, "library-pinned") : null}
					{rest.length > 0 ? (
						<>
							<h3 className="library-group-head" id="library-older">
								{tr("Older")}
							</h3>
							{listing(rest, "library-older")}
						</>
					) : null}
				</>
			) : null}
			{state.list?.truncated === true ? (
				<p className="quiet library-truncated">{tr("Newest {n} shown", { n: LIBRARY_CAP })}</p>
			) : null}
			{hover && section.current ? (
				<LibraryFloatCard
					key={hover.file.path}
					slug={slug}
					botName={props.botName ?? ""}
					file={hover.file}
					row={hover.row}
					box={section.current.closest<HTMLElement>(".info-pane") ?? section.current}
					origin={section.current}
				/>
			) : null}
			{menu ? (
				<BotMenuPortal
					label={tr("File actions")}
					items={[
						...(props.onAttachFile &&
						menu.file.size <= maxAttachmentBytesFor({ name: menu.file.path })
							? [{ action: "attach" as const, label: tr("Attach to chat") }]
							: []),
						{ ...pinItem(menu.pinned), icon: "pin" },
						{ action: "download", label: tr("Download"), separated: true },
						...(!menu.file.path.startsWith("runs/")
							? [{ action: "delete" as const, label: tr("Delete"), danger: true, separated: true }]
							: []),
					]}
					x={menu.x}
					y={menu.y}
					opener={menu.opener}
					onChoose={choose}
					onClose={(restoreFocus) => {
						if (restoreFocus) menu.opener.focus();
						setMenu(undefined);
					}}
				/>
			) : null}
			{confirmDelete ? (
				<Modal
					labelledBy="delete-library-file-title"
					describedBy="delete-library-file-text"
					onClose={() => {
						if (!deleting) setConfirmDelete(undefined);
					}}
					canClose={!deleting}
				>
					<div className="modal-head">
						<h2 id="delete-library-file-title">
							{tr("Delete {name}?", {
								name: fileDisplayName(splitPath(confirmDelete.path).name),
							})}
						</h2>
					</div>
					<p id="delete-library-file-text">
						{tr("This file will be permanently removed from the workspace.")}
					</p>
					{deleteError ? (
						<Alert
							message={tr("Couldn't delete {name}.", {
								name: fileDisplayName(splitPath(confirmDelete.path).name),
							})}
							details={deleteError}
							live
						/>
					) : null}
					<div className="modal-actions">
						<button
							type="button"
							className="ghost"
							ref={cancelDeleteRef}
							disabled={deleting}
							onClick={() => setConfirmDelete(undefined)}
						>
							{tr("Cancel")}
						</button>
						<button
							type="button"
							className="danger"
							disabled={deleting}
							onClick={() => void handleDelete()}
						>
							{tr("Delete")}
						</button>
					</div>
				</Modal>
			) : null}
			<Suspense fallback={null}>
				{previewFile ? (
					<LibraryDocModal
						key={previewFile.path}
						slug={slug}
						file={previewFile}
						onClose={() => setPreviewFile(undefined)}
						onSaved={props.onRefresh}
						onSendComments={props.onSendComments}
						onDismissOverlay={props.onDismissOverlay}
						onAttach={
							props.onAttachFile && previewFile.size <= MAX_ATTACHMENT_BYTES
								? () =>
										props.onAttachFile?.({
											path: previewFile.path,
											name: fileDisplayName(splitPath(previewFile.path).name),
											size: previewFile.size,
										})
								: undefined
						}
						onUnauthorized={props.onUnauthorized}
					/>
				) : null}
				{mediaFile ? (
					<LibraryMediaModal
						key={mediaFile.path}
						slug={slug}
						file={mediaFile}
						onClose={() => setMediaFile(undefined)}
						onAttach={
							props.onAttachFile &&
							mediaFile.size <= maxAttachmentBytesFor({ name: mediaFile.path })
								? () =>
										props.onAttachFile?.({
											path: mediaFile.path,
											name: fileDisplayName(splitPath(mediaFile.path).name),
											size: mediaFile.size,
										})
								: undefined
						}
					/>
				) : null}
				{widgetFile ? (
					<LibraryWidgetModal
						key={widgetFile.path}
						slug={slug}
						botName={props.botName}
						file={widgetFile}
						onClose={() => setWidgetFile(undefined)}
						onSaved={props.onRefresh}
						onSendComments={props.onSendComments}
						onAttach={
							props.onAttachFile && widgetFile.size <= MAX_ATTACHMENT_BYTES
								? () =>
										props.onAttachFile?.({
											path: widgetFile.path,
											name: fileDisplayName(splitPath(widgetFile.path).name),
											size: widgetFile.size,
										})
								: undefined
						}
						onUnauthorized={props.onUnauthorized}
					/>
				) : null}
			</Suspense>
		</section>
	);
}

/** A bot's pane: its avatar (a button: the pencil opens the editor) and name, then the Activity tab (Suggested and the Computer card) or the Library tab. */
export function BotInfoPane(props: {
	bot: BotInfo;
	/** Put a starter sentence in the chat's composer and focus it (never sends); `closePane` when the pane covers the chat. */
	onCompose: (text: string, closePane: boolean) => void;
	/** Attach an existing Library file to the chat composer and focus it; `closePane` when the pane covers the chat. */
	onAttachFile?: (file: AttachmentDto, closePane: boolean) => void;
	/** Send framed Markdown review comments directly to this bot's chat. */
	onSendComments?: (text: string, requestId: string) => Promise<void>;
	onUnauthorized: () => void;
	/** A plain sentence for the app's notice: a refused avatar change that finishes after this pane is gone (another bot was opened, or the pane closed). */
	onProblem: (message: string) => void;
	/** Save a new avatar (`null` = reset); resolves once saved, rejects with the reason when it could not be (the list is back as it was). */
	onAvatar: (avatar: StoredAvatar | null) => Promise<void>;
	/** Save a prepared picture as the avatar; settles like `onAvatar`. */
	onUpload: (image: Blob) => Promise<void>;
	onClose: () => void;
	/** Start with the editor open (a server render of it). */
	defaultEditing?: boolean;
	/** Start on this tab (a server render of it); Activity otherwise. */
	defaultTab?: InfoTab;
	jobs?: Loaded<JobInfo[]>;
	jobCards?: ReadonlyMap<string, number>;
	pendingJobs?: readonly ApprovalInfo[];
	onJobsChanged?: () => void;
	onOpenJob?: (entryId: number, closePane: boolean) => void;
	onOpenJobApproval?: () => void;
	/** Close the narrow overlay pane without returning focus to the bot pill. */
	onDismissOverlay?: () => void;
	/** Open the chat's Share menu from the phone Info Pane (where the header button is hidden). */
	onOpenShare?: () => void;
}) {
	const { bot, onAvatar, onUpload, onClose } = props;
	const name = displayName(bot);
	// While a picture is shown no shape is checked (so picking the shape it replaced still fires) and the shapes keep the avatar's colour.
	const picture = bot.avatarImage !== undefined;
	const derived = derivedAvatar(bot.slug);
	const wide = useWide();
	const [suggestedHidden, setSuggestedHidden] = useState(() => loadSuggestedHidden());
	const computer = useComputer(bot.slug, props.onUnauthorized);
	// The tab lives in this component: the pane is remounted for each bot (App keys the workspace by slug), so another bot starts on Activity.
	const [tab, setTab] = useState<InfoTab>(props.defaultTab ?? "activity");
	const library = useLibrary(bot.slug, tab === "library", props.onUnauthorized);
	const [editing, setEditing] = useState(props.defaultEditing === true);
	const [error, setError] = useState<string | undefined>();
	// A picture is being shrunk or saved (the Upload button waits).
	const [uploading, setUploading] = useState(false);
	// The avatar on screen (App's map: the stored one, or the main bot's white circle) — it follows an optimistic pick.
	const shown = useContext(AvatarsContext).get(bot.slug);
	const mounted = useRef(false);
	// The newest `onUpload`: it carries the bot as the list has it when the picture is ready, not as it was when the file was chosen.
	const sendImage = useRef(onUpload);
	sendImage.current = onUpload;
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	useEffect(() => {
		// The first radio takes the focus when the editor is opened (not on mount: a pane that was already open keeps the focus where it is).
		if (mounted.current && editing)
			document.querySelector<HTMLElement>("#info-avatar-editor input")?.focus();
		mounted.current = true;
	}, [editing]);
	// A refusal can arrive after the user left this bot: the pane (and its error line) is gone, so it goes to the app's notice.
	const refused = (cause: unknown): void => {
		const reason = cause instanceof Error ? cause.message : String(cause);
		if (alive.current) setError(reason);
		else props.onProblem(tr("Couldn't change {name}'s avatar. {reason}", { name, reason }));
	};
	const save = (avatar: StoredAvatar | null): void => {
		setError(undefined);
		onAvatar(avatar).catch(refused);
	};
	// The picture is shrunk here first (a refusal of its type or size costs no upload), then goes through the bot's queue.
	const upload = (file: File): void => {
		setError(undefined);
		setUploading(true);
		prepareAvatarImage(file, browserDeps())
			.then((image) => sendImage.current(image))
			.catch(refused)
			.finally(() => {
				if (alive.current) setUploading(false);
			});
	};
	return (
		<PaneFrame
			label={tr("About {name}", { name })}
			title={name}
			onClose={onClose}
			tabs={<InfoTabs tab={tab} onTab={setTab} />}
			badge={
				bot.provenance === undefined ? undefined : (
					<p className="template-unverified">
						{bot.provenance.origin
							? tr("Unverified template · from {origin}", { origin: bot.provenance.origin })
							: tr("Unverified template")}
					</p>
				)
			}
			avatar={
				<button
					type="button"
					className="info-avatar-btn"
					aria-expanded={editing}
					aria-controls="info-avatar-editor"
					onClick={() => setEditing(!editing)}
				>
					<Avatar slug={bot.slug} name={name} role={bot.role} size={64} />
					<span className="info-avatar-edit" aria-hidden="true">
						<Icon name="pencil" size={14} />
					</span>
					<span className="sr-only">{tr("Change avatar")}</span>
				</button>
			}
		>
			{editing ? (
				<AvatarEditor
					id="info-avatar-editor"
					shown={picture ? undefined : shown}
					base={picture ? (shown ?? derived) : derived}
					custom={storedAvatar(bot.avatar) !== undefined || picture}
					hideShapes={bot.primary === true}
					onPick={save}
					onReset={() => save(null)}
					onUpload={upload}
					uploading={uploading}
					error={error}
				/>
			) : null}
			{tab === "library" ? (
				<LibraryPanel
					slug={bot.slug}
					botName={name}
					state={library.state}
					onPin={library.togglePin}
					onAttachFile={
						props.onAttachFile && bot.model !== null
							? (file) => props.onAttachFile?.(file, !wide)
							: undefined
					}
					onSendComments={bot.model !== null ? props.onSendComments : undefined}
					onRefresh={library.refresh}
					onDismissOverlay={wide ? undefined : props.onDismissOverlay}
					onUnauthorized={props.onUnauthorized}
				/>
			) : null}
			{tab === "jobs" && props.jobs ? (
				<JobsPanel
					slug={bot.slug}
					state={props.jobs}
					chatCards={props.jobCards}
					pending={props.pendingJobs}
					onJobsChanged={props.onJobsChanged}
					onJumpToApproval={wide ? undefined : props.onOpenJobApproval}
					onUnauthorized={props.onUnauthorized}
					onOpenJob={(id) => props.onOpenJob?.(id, !wide)}
				/>
			) : null}
			{tab !== "activity" || suggestedHidden ? null : (
				<SuggestedGroup
					onRoutine={() => props.onCompose(ROUTINE_STARTER, !wide)}
					onHide={() => {
						saveSuggestedHidden();
						setSuggestedHidden(true);
						// The button is gone: the focus stays in the pane.
						document.getElementById("info-pane-title")?.focus();
					}}
				/>
			)}
			{tab !== "activity" || computer === undefined ? null : <ComputerCard status={computer} />}
			{tab === "activity" && props.onOpenShare ? (
				<section className="info-group info-mobile-share-group" aria-labelledby="info-share">
					<div className="info-group-head">
						<h3 id="info-share">{tr("Share")}</h3>
					</div>
					<button
						type="button"
						className="info-card info-card-button info-mobile-share"
						onClick={props.onOpenShare}
					>
						<Icon name="share" />
						<span className="info-card-title">{tr("Share")}</span>
						<Icon name="chevron-right" size={14} />
					</button>
				</section>
			) : null}
		</PaneFrame>
	);
}

/** A group chat's pane: its avatars and title, rename, and managing active members (add/remove). */
export function RoomInfoPane(props: {
	room: RoomInfo;
	roles: (slug: string) => string;
	/** Every bot: the roles and the states come from them. */
	bots: readonly BotInfo[];
	busyOf: (bot: BotInfo) => boolean;
	onClose: () => void;
	onRoomChanged?: (room: RoomInfo) => void;
	onUnauthorized?: () => void;
}) {
	const { room, roles, onClose, onRoomChanged, onUnauthorized } = props;
	const rows = memberRows(room, props.bots, props.busyOf);
	const memberSlugs = new Set(room.members.map((member) => member.slug));
	const eligibleBots = props.bots.filter((bot) => !memberSlugs.has(bot.slug));
	const [renaming, setRenaming] = useState(false);
	const [confirmRemove, setConfirmRemove] = useState<{ slug: string; name: string } | undefined>();
	const [removing, setRemoving] = useState(false);
	const [removeError, setRemoveError] = useState<string | undefined>();
	const [pickedSlug, setPickedSlug] = useState("");
	const [adding, setAdding] = useState(false);
	const [addError, setAddError] = useState<string | undefined>();
	const cancelRemoveRef = useRef<HTMLButtonElement>(null);

	const selectedSlug = eligibleBots.some((bot) => bot.slug === pickedSlug)
		? pickedSlug
		: (eligibleBots[0]?.slug ?? "");

	useEffect(() => {
		if (confirmRemove && !removing) cancelRemoveRef.current?.focus();
	}, [confirmRemove, removing]);

	const handleAdd = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		if (!selectedSlug || adding) return;
		setAdding(true);
		setAddError(undefined);
		try {
			const { room: updated } = await api.patchRoom(room.id, { addMembers: [selectedSlug] });
			setPickedSlug("");
			onRoomChanged?.(updated);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized?.();
			else setAddError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setAdding(false);
		}
	};

	const handleRemove = async (): Promise<void> => {
		if (!confirmRemove || removing) return;
		setRemoving(true);
		setRemoveError(undefined);
		try {
			const { room: updated } = await api.patchRoom(room.id, {
				removeMembers: [confirmRemove.slug],
			});
			setConfirmRemove(undefined);
			onRoomChanged?.(updated);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized?.();
			else setRemoveError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setRemoving(false);
		}
	};

	return (
		<PaneFrame
			label={tr("About {name}", { name: room.title })}
			title={room.title}
			onClose={onClose}
			avatar={<StackedAvatar members={room.members} roleOf={roles} size={32} />}
			heroAction={
				<button
					type="button"
					className="ghost small info-rename-btn"
					onClick={() => setRenaming(true)}
				>
					<Icon name="pencil" size={14} />
					{tr("Rename")}
				</button>
			}
		>
			<Group id="info-members" title={tr("Members")}>
				{rows.length === 0 ? (
					<p className="quiet">{tr("No bots are left in this group chat.")}</p>
				) : null}
				<ul className="member-list" aria-labelledby="info-members">
					{rows.map((row) => (
						<li key={row.slug}>
							<Avatar slug={row.slug} name={row.name} role={row.role} size={32} />
							<div className="member-body">
								<div className="member-head">
									<span className="member-name">{row.name}</span>
									<button
										type="button"
										className="ghost small member-remove"
										aria-label={tr("Remove {name}", { name: row.name })}
										disabled={rows.length <= 1}
										title={
											rows.length <= 1
												? tr("A group chat must keep at least 1 bot.")
												: tr("Remove {name}", { name: row.name })
										}
										onClick={() => {
											setRemoveError(undefined);
											setConfirmRemove({ slug: row.slug, name: row.name });
										}}
									>
										<Icon name="x" size={14} />
									</button>
								</div>
								{row.about ? <span className="member-about">{row.about}</span> : null}
								<div className="member-meta">
									{row.replies ? (
										<span className="member-default">{tr("Replies by default")}</span>
									) : null}
									<span className="member-state">{row.status}</span>
								</div>
							</div>
						</li>
					))}
				</ul>
				{rows.length === 1 ? (
					<p className="quiet member-min-hint">{tr("A group chat must keep at least 1 bot.")}</p>
				) : null}
				{!room.readOnly && room.members.length < ROOM_MEMBERS_MAX && eligibleBots.length > 0 ? (
					<form className="member-add-form" onSubmit={(event) => void handleAdd(event)}>
						<label htmlFor="room-add-bot">{tr("Add bot")}</label>
						<div className="member-add-row">
							<select
								id="room-add-bot"
								name="bot"
								value={selectedSlug}
								disabled={adding}
								onChange={(event) => {
									setPickedSlug(event.target.value);
									setAddError(undefined);
								}}
							>
								{eligibleBots.map((bot) => (
									<option key={bot.slug} value={bot.slug}>
										{displayName(bot)}
									</option>
								))}
							</select>
							<button type="submit" className="primary small" disabled={adding || !selectedSlug}>
								{tr("Add")}
							</button>
						</div>
						{addError ? (
							<Alert message={tr("Couldn't add the bot.")} details={addError} live />
						) : null}
					</form>
				) : null}
			</Group>
			{confirmRemove ? (
				<Modal
					labelledBy="remove-member-title"
					describedBy="remove-member-text"
					onClose={() => {
						if (!removing) setConfirmRemove(undefined);
					}}
					canClose={!removing}
				>
					<div className="modal-head">
						<h2 id="remove-member-title">{tr("Remove {name}?", { name: confirmRemove.name })}</h2>
					</div>
					<p id="remove-member-text">
						{tr("{name} stays on your team and keeps its own chat.", { name: confirmRemove.name })}
					</p>
					{removeError ? (
						<Alert
							message={tr("Couldn't remove {name}.", { name: confirmRemove.name })}
							details={removeError}
							live
						/>
					) : null}
					<div className="modal-actions">
						<button
							type="button"
							className="ghost"
							ref={cancelRemoveRef}
							disabled={removing}
							onClick={() => setConfirmRemove(undefined)}
						>
							{tr("Cancel")}
						</button>
						<button
							type="button"
							className="danger"
							disabled={removing}
							onClick={() => void handleRemove()}
						>
							{tr("Remove")}
						</button>
					</div>
				</Modal>
			) : null}
			<Suspense fallback={null}>
				{renaming ? (
					<RenameRoomDialog
						room={room}
						onClose={() => setRenaming(false)}
						onRenamed={(updated) => {
							onRoomChanged?.(updated);
							setRenaming(false);
						}}
						onUnauthorized={() => onUnauthorized?.()}
					/>
				) : null}
			</Suspense>
		</PaneFrame>
	);
}
