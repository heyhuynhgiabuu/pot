// Lazy-loaded rich preview, editor, and inline review modal for Markdown (.md/.markdown) and table (.csv/.tsv) Library files.
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, UnauthorizedError } from "./api.ts";
import { displayName as fileDisplayName } from "./attachments.ts";
import {
	filterTableRows,
	parseDelimitedTable,
	sortTableRows,
	type TableSort,
} from "./csv-table.ts";
import { tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import {
	formatSize,
	LIBRARY_DOC_MAX_BYTES,
	type LibraryFile,
	libraryDocKind,
	libraryFileUrl,
	splitPath,
} from "./library.ts";
import {
	buildDocumentCommentsMessage,
	type DocComment,
	MAX_DOC_COMMENT_QUOTE_CHARS,
	saveLibraryMarkdown,
} from "./library-doc.ts";
import { Modal } from "./Modal.tsx";
import { Markdown } from "./markdown.tsx";

type LoadState =
	| { status: "loading" }
	| { status: "too-large" }
	| { status: "error"; message: string }
	| { status: "ready"; text: string };

/** Modal viewer/editor for `.md`/`.markdown` (read, edit+save, inline review comments) and `.csv`/`.tsv` tables, capped at 512 KiB. */
export function LibraryDocModal(props: {
	slug: string;
	file: LibraryFile;
	onClose: () => void;
	onAttach?: () => void;
	onSaved?: () => void;
	onSendComments?: (text: string, requestId: string) => Promise<void>;
	onDismissOverlay?: () => void;
	onUnauthorized?: () => void;
}) {
	const {
		slug,
		file,
		onClose,
		onAttach,
		onSaved,
		onSendComments,
		onDismissOverlay,
		onUnauthorized,
	} = props;
	const fileName = fileDisplayName(splitPath(file.path).name);
	const fileUrl = libraryFileUrl(slug, file.path);
	const kind = libraryDocKind(file.path) ?? "markdown";
	const isRunFile = file.path.startsWith("runs/");
	const [fileSize, setFileSize] = useState(file.size);
	const [etag, setEtag] = useState<string | undefined>(undefined);
	const [reloadNonce, setReloadNonce] = useState(0);
	const [loadState, setLoadState] = useState<LoadState>(() =>
		file.size > LIBRARY_DOC_MAX_BYTES ? { status: "too-large" } : { status: "loading" },
	);
	const [mode, setMode] = useState<"read" | "edit">("read");
	const [draft, setDraft] = useState("");
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | undefined>(undefined);
	const [conflict, setConflict] = useState(false);
	const [savedNotice, setSavedNotice] = useState(false);
	const [confirmDiscard, setConfirmDiscard] = useState<"close" | "read" | undefined>(undefined);

	const [selectionQuote, setSelectionQuote] = useState("");
	const [composerOpen, setComposerOpen] = useState(false);
	const [composerQuote, setComposerQuote] = useState("");
	const [composerText, setComposerText] = useState("");
	const [comments, setComments] = useState<DocComment[]>([]);
	const [sendingComments, setSendingComments] = useState(false);
	const [commentError, setCommentError] = useState<string | undefined>(undefined);
	const mdRef = useRef<HTMLDivElement | null>(null);
	const editorRef = useRef<HTMLTextAreaElement | null>(null);
	const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
	const commentCounter = useRef(0);
	const pendingRequestId = useRef<string | undefined>(undefined);
	const onUnauthorizedRef = useRef(onUnauthorized);
	onUnauthorizedRef.current = onUnauthorized;
	const initialFileSize = useRef(file.size);
	const alive = useRef(true);

	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<TableSort | undefined>(undefined);
	const [sortAnnouncement, setSortAnnouncement] = useState("");

	useEffect(() => {
		setQuery("");
		setSort(undefined);
		setSortAnnouncement("");
		setMode("read");
		setDraft("");
		setSaveError(undefined);
		setConflict(false);
		setSavedNotice(false);
		setConfirmDiscard(undefined);
		setEtag(undefined);
		setFileSize(initialFileSize.current);
		if (reloadNonce === 0 && initialFileSize.current > LIBRARY_DOC_MAX_BYTES) {
			setLoadState({ status: "too-large" });
			return;
		}
		const controller = new AbortController();
		setLoadState({ status: "loading" });
		void fetch(fileUrl, { credentials: "same-origin", signal: controller.signal })
			.then(async (res) => {
				if (res.status === 401) {
					if (!controller.signal.aborted) onUnauthorizedRef.current?.();
					return;
				}
				if (!res.ok) {
					let message = `HTTP ${res.status}`;
					try {
						const json = (await res.json()) as { error?: unknown };
						if (json && typeof json.error === "string" && json.error.trim() !== "") {
							message = json.error;
						}
					} catch {
						// Non-JSON error body: fall back to HTTP status.
					}
					if (!controller.signal.aborted) setLoadState({ status: "error", message });
					return;
				}
				const contentLength = Number(res.headers.get("content-length") ?? "");
				if (Number.isFinite(contentLength) && contentLength > LIBRARY_DOC_MAX_BYTES) {
					if (!controller.signal.aborted) setLoadState({ status: "too-large" });
					return;
				}
				const text = await res.text();
				if (controller.signal.aborted) return;
				const byteLength = new TextEncoder().encode(text).byteLength;
				if (byteLength > LIBRARY_DOC_MAX_BYTES) {
					setLoadState({ status: "too-large" });
					return;
				}
				setEtag(res.headers.get("etag") ?? undefined);
				setFileSize(byteLength);
				setDraft(text);
				setLoadState({ status: "ready", text });
			})
			.catch((cause: unknown) => {
				if (controller.signal.aborted) return;
				setLoadState({
					status: "error",
					message: cause instanceof Error ? cause.message : String(cause),
				});
			});
		return () => controller.abort();
	}, [fileUrl, reloadNonce]);

	useEffect(() => {
		if (mode === "edit") editorRef.current?.focus();
	}, [mode]);

	useEffect(() => {
		if (composerOpen) commentInputRef.current?.focus();
	}, [composerOpen]);

	const editable = kind === "markdown" && !isRunFile && loadState.status === "ready";
	const canComment =
		kind === "markdown" && loadState.status === "ready" && onSendComments !== undefined;

	useEffect(() => {
		if (!canComment || mode !== "read" || typeof document === "undefined") {
			setSelectionQuote("");
			return;
		}
		const syncSelection = (): void => {
			const root = mdRef.current;
			if (!root) {
				setSelectionQuote("");
				return;
			}
			const sel = document.getSelection();
			if (!sel || sel.isCollapsed) {
				setSelectionQuote("");
				return;
			}
			const anchorInside = sel.anchorNode !== null && root.contains(sel.anchorNode);
			const focusInside = sel.focusNode !== null && root.contains(sel.focusNode);
			if (!anchorInside || !focusInside) {
				setSelectionQuote("");
				return;
			}
			setSelectionQuote(sel.toString().trim().slice(0, MAX_DOC_COMMENT_QUOTE_CHARS));
		};
		document.addEventListener("selectionchange", syncSelection);
		return () => document.removeEventListener("selectionchange", syncSelection);
	}, [canComment, mode]);
	const dirty = mode === "edit" && loadState.status === "ready" && draft !== loadState.text;
	const hasUnsavedComments = comments.length > 0 || composerText.trim() !== "";
	const busy = saving || sendingComments;
	const hasPendingWork = dirty || hasUnsavedComments;

	const parsedTable = useMemo(() => {
		if (loadState.status !== "ready" || kind === "markdown") return undefined;
		return parseDelimitedTable(loadState.text, kind === "tsv" ? "\t" : ",");
	}, [loadState, kind]);

	const filteredRows = useMemo(() => {
		if (!parsedTable) return [];
		return filterTableRows(parsedTable.rows, query);
	}, [parsedTable, query]);

	const visibleRows = useMemo(() => {
		if (!sort) return filteredRows;
		return sortTableRows(filteredRows, sort.col, sort.dir);
	}, [filteredRows, sort]);

	const toggleSort = (col: number): void => {
		const nextDir: "asc" | "desc" = sort?.col === col && sort.dir === "asc" ? "desc" : "asc";
		setSort({ col, dir: nextDir });
		const headerName = parsedTable?.headers[col]?.trim() || tr("Column {n}", { n: col + 1 });
		setSortAnnouncement(
			tr(
				nextDir === "asc"
					? "Sorted by {column}, ascending, {n} rows"
					: "Sorted by {column}, descending, {n} rows",
				{ column: headerName, n: filteredRows.length },
			),
		);
	};

	const requestClose = (): void => {
		if (busy) return;
		if (dirty || hasUnsavedComments) {
			setConfirmDiscard("close");
			return;
		}
		onClose();
	};

	const switchMode = (next: "read" | "edit"): void => {
		if (busy || next === mode || loadState.status !== "ready") return;
		if (next === "edit") {
			setConfirmDiscard(undefined);
			setSaveError(undefined);
			setSavedNotice(false);
			setConflict(false);
			setDraft(loadState.text);
			setMode("edit");
			return;
		}
		if (dirty) {
			setConfirmDiscard("read");
			return;
		}
		setConfirmDiscard(undefined);
		setSaveError(undefined);
		setConflict(false);
		setMode("read");
	};

	const discardChanges = (): void => {
		const target = confirmDiscard;
		setConfirmDiscard(undefined);
		setSaveError(undefined);
		setConflict(false);
		if (target === "close") {
			onClose();
			return;
		}
		if (loadState.status === "ready") setDraft(loadState.text);
		setMode("read");
	};

	const handleSave = async (force: boolean): Promise<void> => {
		if (saving || loadState.status !== "ready" || !editable) return;
		if (new TextEncoder().encode(draft).byteLength > LIBRARY_DOC_MAX_BYTES) {
			setSaveError(tr("Markdown file is too large to save (over 512 KiB)."));
			return;
		}
		setSaving(true);
		setSaveError(undefined);
		setSavedNotice(false);
		setConfirmDiscard(undefined);
		try {
			const saved = await saveLibraryMarkdown(slug, file.path, draft, {
				ifMatch: etag,
				force,
			});
			if (!alive.current) return;
			setEtag(saved.etag);
			setFileSize(saved.size);
			setConflict(false);
			setLoadState({ status: "ready", text: draft });
			setSavedNotice(true);
			onSaved?.();
		} catch (cause) {
			if (!alive.current) return;
			if (cause instanceof UnauthorizedError) {
				onUnauthorizedRef.current?.();
			} else if (cause instanceof ApiError && cause.status === 409) {
				setConflict(true);
				setSaveError(undefined);
			} else {
				setSaveError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			if (alive.current) setSaving(false);
		}
	};

	const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
			event.preventDefault();
			if (dirty && !saving) void handleSave(false);
		}
	};

	const openCommentComposer = (quote: string): void => {
		if (sendingComments) return;
		setCommentError(undefined);
		const trimmed = quote.slice(0, MAX_DOC_COMMENT_QUOTE_CHARS);
		if (!composerOpen || composerText.trim() === "") {
			setComposerQuote(trimmed);
			setComposerText("");
		} else if (trimmed !== "") {
			setComposerQuote(trimmed);
		}
		setComposerOpen(true);
	};

	const addComment = (): void => {
		if (sendingComments) return;
		const text = composerText.trim();
		if (text === "") return;
		pendingRequestId.current = undefined;
		commentCounter.current += 1;
		setComments((prev) => [
			...prev,
			{ id: `c-${commentCounter.current}`, quote: composerQuote.trim(), text },
		]);
		setComposerText("");
		setComposerQuote("");
		setComposerOpen(false);
		setCommentError(undefined);
	};

	const removeComment = (id: string): void => {
		if (sendingComments) return;
		pendingRequestId.current = undefined;
		setComments((prev) => prev.filter((item) => item.id !== id));
		setCommentError(undefined);
	};

	const sendComments = async (): Promise<void> => {
		if (!onSendComments || sendingComments || composerText.trim() !== "") return;
		const built = buildDocumentCommentsMessage(file.path, comments);
		if (!built.ok) {
			setCommentError(
				built.reason === "too-long"
					? tr("Comments are too long to send in one message ({n} characters).", {
							n: built.length,
						})
					: tr("Add a comment before sending."),
			);
			return;
		}
		if (!pendingRequestId.current) {
			pendingRequestId.current =
				typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
					? crypto.randomUUID()
					: `doc-${Date.now()}-${commentCounter.current}`;
		}
		setSendingComments(true);
		setCommentError(undefined);
		try {
			await onSendComments(built.message, pendingRequestId.current);
			if (!alive.current) return;
			pendingRequestId.current = undefined;
			setComments([]);
			setComposerOpen(false);
			onDismissOverlay?.();
			onClose();
		} catch (cause) {
			if (!alive.current) return;
			if (cause instanceof UnauthorizedError) {
				onUnauthorizedRef.current?.();
			} else {
				setCommentError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			if (alive.current) setSendingComments(false);
		}
	};

	return (
		<Modal
			className="modal library-doc-modal"
			labelledBy="library-doc-title"
			onClose={requestClose}
			canClose={!busy}
			dismissOnBackdrop={!hasPendingWork && !busy}
		>
			<div className="modal-head library-doc-head">
				<div className="library-doc-meta">
					<h2 id="library-doc-title">{fileName}</h2>
					<span className="library-doc-size quiet tnum">{formatSize(fileSize)}</span>
				</div>
				<div className="library-doc-actions">
					{editable ? (
						// biome-ignore lint/a11y/useSemanticElements: compact segmented toggle matching modal header pills
						<div className="library-doc-modes" role="group" aria-label={tr("Document view")}>
							<button
								type="button"
								className={mode === "read" ? "library-doc-mode active" : "library-doc-mode"}
								aria-pressed={mode === "read"}
								disabled={busy}
								onClick={() => switchMode("read")}
							>
								{tr("Read")}
							</button>
							<button
								type="button"
								className={mode === "edit" ? "library-doc-mode active" : "library-doc-mode"}
								aria-pressed={mode === "edit"}
								disabled={busy}
								onClick={() => switchMode("edit")}
							>
								{tr("Edit")}
							</button>
						</div>
					) : null}
					{mode === "edit" && editable ? (
						<button
							type="button"
							className="primary small"
							disabled={saving || !dirty}
							onClick={() => void handleSave(false)}
						>
							{saving ? tr("Saving…") : tr("Save")}
						</button>
					) : null}
					{onAttach ? (
						<button
							type="button"
							className="ghost small"
							disabled={busy || dirty || hasUnsavedComments}
							onClick={() => {
								onAttach();
								onClose();
							}}
						>
							{tr("Attach to chat")}
						</button>
					) : null}
					<a className="library-doc-download" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
					<button type="button" className="ghost small" disabled={busy} onClick={requestClose}>
						{tr("Close")}
					</button>
				</div>
			</div>

			{confirmDiscard ? (
				<div className="library-doc-banner" role="alert">
					<span>{tr("Discard unsaved changes?")}</span>
					<div className="library-doc-banner-actions">
						<button
							type="button"
							className="ghost small"
							onClick={() => setConfirmDiscard(undefined)}
						>
							{tr("Keep editing")}
						</button>
						<button type="button" className="danger small" onClick={discardChanges}>
							{tr("Discard")}
						</button>
					</div>
				</div>
			) : null}

			{conflict ? (
				<div className="library-doc-banner" role="alert">
					<span>{tr("This file changed on disk since you opened it.")}</span>
					<div className="library-doc-banner-actions">
						<button
							type="button"
							className="ghost small"
							disabled={saving}
							onClick={() => setReloadNonce((n) => n + 1)}
						>
							{tr("Reload")}
						</button>
						<button
							type="button"
							className="danger small"
							disabled={saving}
							onClick={() => void handleSave(true)}
						>
							{tr("Overwrite")}
						</button>
					</div>
				</div>
			) : null}

			{saveError ? (
				<Alert message={tr("Couldn't save the file.")} details={saveError} live />
			) : null}

			{savedNotice && !dirty && !conflict && !saveError ? (
				<p className="quiet library-doc-saved" role="status">
					{tr("Saved.")}
				</p>
			) : null}

			{loadState.status === "loading" ? (
				<p className="quiet library-doc-status" role="status">
					{tr("Loading…")}
				</p>
			) : null}

			{loadState.status === "too-large" ? (
				<div className="library-doc-too-large">
					<p>{tr("This file is too large to preview here.")}</p>
					<a className="library-doc-download-cta" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
				</div>
			) : null}

			{loadState.status === "error" ? (
				<Alert message={tr("Couldn't open the file.")} details={loadState.message} live />
			) : null}

			{loadState.status === "ready" && kind === "markdown" && mode === "read" ? (
				<div className="library-doc-body">
					{canComment ? (
						<div className="library-doc-comment-bar">
							{selectionQuote ? (
								<button
									type="button"
									className="primary small"
									disabled={busy}
									onPointerDown={(event) => event.preventDefault()}
									onClick={() => openCommentComposer(selectionQuote)}
								>
									{tr("Comment on selection")}
								</button>
							) : null}
							<button
								type="button"
								className="ghost small"
								disabled={busy}
								onClick={() => openCommentComposer("")}
							>
								{tr("Add comment")}
							</button>
							{comments.length > 0 ? (
								<span className="quiet library-doc-count tnum">
									{trPlural(comments.length, "{n} queued comment", "{n} queued comments")}
								</span>
							) : null}
						</div>
					) : null}
					<div ref={mdRef} className="library-doc-md">
						<Markdown text={loadState.text} />
					</div>
					{composerOpen ? (
						<div className="library-doc-comment-composer">
							{composerQuote ? (
								<blockquote className="library-doc-comment-quote">{composerQuote}</blockquote>
							) : null}
							<label className="sr-only" htmlFor="library-doc-comment-input">
								{tr("Review comment")}
							</label>
							<textarea
								id="library-doc-comment-input"
								ref={commentInputRef}
								className="library-doc-comment-input"
								rows={3}
								value={composerText}
								disabled={busy}
								onChange={(event) => setComposerText(event.target.value)}
								placeholder={tr("Write a comment for the bot…")}
							/>
							<div className="library-doc-banner-actions">
								<button
									type="button"
									className="ghost small"
									disabled={busy}
									onClick={() => {
										setComposerOpen(false);
										setComposerText("");
										setComposerQuote("");
									}}
								>
									{tr("Cancel")}
								</button>
								<button
									type="button"
									className="primary small"
									disabled={busy || composerText.trim() === ""}
									onClick={addComment}
								>
									{tr("Add")}
								</button>
							</div>
						</div>
					) : null}
					{comments.length > 0 ? (
						<div className="library-doc-comments">
							<ul className="library-doc-comment-list">
								{comments.map((item) => (
									<li key={item.id} className="library-doc-comment-item">
										<div className="library-doc-comment-copy">
											{item.quote ? (
												<blockquote className="library-doc-comment-quote">{item.quote}</blockquote>
											) : null}
											<p className="library-doc-comment-text">{item.text}</p>
										</div>
										<button
											type="button"
											className="ghost small"
											disabled={sendingComments}
											onClick={() => removeComment(item.id)}
										>
											{tr("Remove")}
										</button>
									</li>
								))}
							</ul>
							{commentError ? (
								<Alert message={tr("Couldn't send comments.")} details={commentError} live />
							) : null}
							<div className="library-doc-comment-send">
								<button
									type="button"
									className="primary small"
									disabled={sendingComments || composerText.trim() !== ""}
									onClick={() => void sendComments()}
								>
									{sendingComments
										? tr("Sending…")
										: trPlural(
												comments.length,
												"Send {n} comment to chat",
												"Send {n} comments to chat",
											)}
								</button>
							</div>
						</div>
					) : commentError ? (
						<Alert message={tr("Couldn't send comments.")} details={commentError} live />
					) : null}
				</div>
			) : null}

			{loadState.status === "ready" && kind === "markdown" && mode === "edit" ? (
				<div className="library-doc-body">
					<label className="sr-only" htmlFor="library-doc-editor">
						{tr("Edit {name}", { name: fileName })}
					</label>
					<textarea
						id="library-doc-editor"
						ref={editorRef}
						className="library-doc-editor"
						value={draft}
						disabled={saving}
						spellCheck={false}
						onChange={(event) => {
							setDraft(event.target.value);
							setSavedNotice(false);
						}}
						onKeyDown={onEditorKeyDown}
					/>
				</div>
			) : null}

			{loadState.status === "ready" && parsedTable ? (
				parsedTable.headers.length === 0 ? (
					<p className="quiet library-doc-status">{tr("This file is empty.")}</p>
				) : (
					<div className="library-doc-body">
						<div className="library-doc-toolbar">
							<label className="sr-only" htmlFor="library-table-search">
								{tr("Filter rows")}
							</label>
							<input
								id="library-table-search"
								type="search"
								className="library-table-search"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								placeholder={tr("Filter rows…")}
							/>
							<span className="library-doc-count quiet tnum">
								{query.trim() === ""
									? trPlural(parsedTable.rows.length, "{n} row", "{n} rows")
									: tr("{shown} of {total} rows", {
											shown: visibleRows.length,
											total: parsedTable.rows.length,
										})}
							</span>
						</div>
						<div className="sr-only" role="status">
							{sortAnnouncement}
						</div>
						<section
							className="library-table-wrap"
							aria-labelledby="library-doc-title"
							// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-scrollable overflow table region
							tabIndex={0}
						>
							<table className="library-table">
								<caption className="sr-only">{fileName}</caption>
								<thead>
									<tr>
										{parsedTable.headers.map((header, colIndex) => {
											const sorted = sort?.col === colIndex ? sort.dir : undefined;
											const ariaSort =
												sorted === "asc"
													? "ascending"
													: sorted === "desc"
														? "descending"
														: undefined;
											return (
												// biome-ignore lint/suspicious/noArrayIndexKey: column headers are fixed per parsed file
												<th key={colIndex} scope="col" aria-sort={ariaSort}>
													<button
														type="button"
														className="library-sort-btn"
														onClick={() => toggleSort(colIndex)}
													>
														<span>{header || tr("Column {n}", { n: colIndex + 1 })}</span>
														<span className="library-sort-ind" aria-hidden="true">
															{sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}
														</span>
													</button>
												</th>
											);
										})}
									</tr>
								</thead>
								<tbody>
									{visibleRows.map((row) => (
										<tr key={row.index}>
											{row.cells.map((cell, cellIndex) => (
												// biome-ignore lint/suspicious/noArrayIndexKey: cell order matches fixed header columns
												<td key={cellIndex}>{cell}</td>
											))}
										</tr>
									))}
								</tbody>
							</table>
						</section>
					</div>
				)
			) : null}
		</Modal>
	);
}
