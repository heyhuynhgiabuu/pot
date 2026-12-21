// Lazy-loaded sandboxed HTML widget viewer (.html/.htm) with isolated iframe preview and plain-text source view.
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { displayName as fileDisplayName } from "./attachments.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import {
	formatSize,
	LIBRARY_WIDGET_MAX_BYTES,
	type LibraryFile,
	libraryFileUrl,
	libraryWidgetUrl,
	splitPath,
} from "./library.ts";
import { Modal } from "./Modal.tsx";

type SourceState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "ready"; text: string };

/** Preview `.html`/`.htm` files inside an opaque-origin `sandbox="allow-scripts"` iframe or inspect raw source text. */
export function LibraryWidgetModal(props: {
	slug: string;
	file: LibraryFile;
	onClose: () => void;
	onAttach?: () => void;
	onUnauthorized?: () => void;
}) {
	const { slug, file, onClose, onAttach, onUnauthorized } = props;
	const fileName = fileDisplayName(splitPath(file.path).name);
	const widgetUrl = libraryWidgetUrl(slug, file.path);
	const fileUrl = libraryFileUrl(slug, file.path);
	const tooLarge = file.size > LIBRARY_WIDGET_MAX_BYTES;
	const [mode, setMode] = useState<"preview" | "source">("preview");
	const [sourceState, setSourceState] = useState<SourceState>({ status: "idle" });
	const onUnauthorizedRef = useRef(onUnauthorized);
	onUnauthorizedRef.current = onUnauthorized;

	useEffect(() => {
		if (tooLarge || mode !== "source") return;
		const controller = new AbortController();
		setSourceState({ status: "loading" });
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
					if (!controller.signal.aborted) setSourceState({ status: "error", message });
					return;
				}
				const rawLength = res.headers.get("content-length");
				const declaredLength = rawLength === null ? Number.NaN : Number(rawLength);
				if (Number.isFinite(declaredLength) && declaredLength > LIBRARY_WIDGET_MAX_BYTES) {
					void res.body?.cancel();
					if (!controller.signal.aborted) {
						setSourceState({
							status: "error",
							message: tr("This HTML file is too large to preview here."),
						});
					}
					return;
				}
				const text = await res.text();
				if (controller.signal.aborted) return;
				if (new TextEncoder().encode(text).byteLength > LIBRARY_WIDGET_MAX_BYTES) {
					setSourceState({
						status: "error",
						message: tr("This HTML file is too large to preview here."),
					});
					return;
				}
				setSourceState({ status: "ready", text });
			})
			.catch((cause: unknown) => {
				if (controller.signal.aborted) return;
				setSourceState({
					status: "error",
					message: cause instanceof Error ? cause.message : String(cause),
				});
			});
		return () => controller.abort();
	}, [fileUrl, mode, tooLarge]);

	return (
		<Modal
			className="modal library-widget-modal"
			labelledBy="library-widget-title"
			onClose={onClose}
			dismissOnBackdrop
		>
			<div className="modal-head library-doc-head">
				<div className="library-doc-meta">
					<h2 id="library-widget-title">{fileName}</h2>
					<span className="library-doc-size quiet tnum">{formatSize(file.size)}</span>
				</div>
				<div className="library-doc-actions">
					{!tooLarge ? (
						// biome-ignore lint/a11y/useSemanticElements: compact segmented toggle matching modal header pills
						<div className="library-doc-modes" role="group" aria-label={tr("Widget view")}>
							<button
								type="button"
								className={mode === "preview" ? "library-doc-mode active" : "library-doc-mode"}
								aria-pressed={mode === "preview"}
								onClick={() => setMode("preview")}
							>
								{tr("Preview")}
							</button>
							<button
								type="button"
								className={mode === "source" ? "library-doc-mode active" : "library-doc-mode"}
								aria-pressed={mode === "source"}
								onClick={() => setMode("source")}
							>
								{tr("Source")}
							</button>
						</div>
					) : null}
					{onAttach ? (
						<button
							type="button"
							className="ghost small"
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
					<button type="button" className="ghost small" onClick={onClose}>
						{tr("Close")}
					</button>
				</div>
			</div>

			{tooLarge ? (
				<div className="library-doc-too-large">
					<p>{tr("This HTML file is too large to preview here.")}</p>
					<a className="library-doc-download-cta" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
				</div>
			) : mode === "preview" ? (
				<div className="library-doc-body">
					<iframe
						className="library-widget-frame"
						src={widgetUrl}
						sandbox="allow-scripts"
						referrerPolicy="no-referrer"
						title={fileName}
					/>
					<p className="quiet library-widget-note">
						{tr("Runs in an isolated sandbox without network, cookies, or app access.")}
					</p>
				</div>
			) : (
				<div className="library-doc-body">
					{sourceState.status === "loading" ? (
						<p className="quiet library-doc-status" role="status">
							{tr("Loading…")}
						</p>
					) : null}
					{sourceState.status === "error" ? (
						<Alert message={tr("Couldn't load the source.")} details={sourceState.message} live />
					) : null}
					{sourceState.status === "ready" ? (
						<pre className="library-widget-source">
							<code>{sourceState.text}</code>
						</pre>
					) : null}
				</div>
			)}
		</Modal>
	);
}
