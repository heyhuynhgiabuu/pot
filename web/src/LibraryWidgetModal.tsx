// Lazy-loaded sandboxed HTML widget viewer (.html/.htm) with isolated iframe preview, window.pi bridge, and source view.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	type HostToWidgetMessage,
	parseWidgetToHostMessage,
} from "../../src/shared/widget-bridge.ts";
import { Alert } from "./Alert.tsx";
import { ApiError, UnauthorizedError } from "./api.ts";
import { displayName as fileDisplayName } from "./attachments.ts";
import { tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import {
	formatSize,
	LIBRARY_WIDGET_MAX_BYTES,
	type LibraryFile,
	libraryFileUrl,
	libraryWidgetUrl,
	splitPath,
} from "./library.ts";
import {
	appendWidgetError,
	buildWidgetErrorsMessage,
	buildWidgetMessage,
	loadWidgetData,
	newWidgetRequestId,
	saveWidgetData,
	type WidgetRuntimeError,
	WidgetSaveRateLimiter,
} from "./library-widget.ts";
import { Modal } from "./Modal.tsx";

type SourceState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "ready"; text: string };

type PendingWidgetSend = {
	id: string;
	text: string;
	message: string;
	requestId: string;
	gen: number;
	busy: boolean;
	error?: string;
};

type CachedSidecarVersion = { exists: true; etag: string } | { exists: false; etag: null };

/** Preview `.html`/`.htm` files inside an opaque-origin `sandbox="allow-scripts"` iframe with brokered sidecar sync. */
export function LibraryWidgetModal(props: {
	slug: string;
	botName?: string;
	file: LibraryFile;
	onClose: () => void;
	onAttach?: () => void;
	onSaved?: () => void;
	onSendComments?: (text: string, requestId: string) => Promise<void>;
	onUnauthorized?: () => void;
}) {
	const { slug, botName, file, onClose, onAttach, onSaved, onSendComments, onUnauthorized } = props;
	const targetName = botName?.trim() || slug;
	const fileName = fileDisplayName(splitPath(file.path).name);
	const widgetUrl = libraryWidgetUrl(slug, file.path, { bridge: true });
	const fileUrl = libraryFileUrl(slug, file.path);
	const tooLarge = file.size > LIBRARY_WIDGET_MAX_BYTES;
	const [mode, setMode] = useState<"preview" | "source">("preview");
	const [sourceState, setSourceState] = useState<SourceState>({ status: "idle" });
	const [pendingSend, setPendingSend] = useState<PendingWidgetSend | undefined>(undefined);
	const [runtimeErrors, setRuntimeErrors] = useState<WidgetRuntimeError[]>([]);
	const [errorSendBusy, setErrorSendBusy] = useState(false);
	const [errorSendMessage, setErrorSendMessage] = useState<string | undefined>(undefined);

	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const genRef = useRef(0);
	const versionRef = useRef<CachedSidecarVersion | undefined>(undefined);
	const ioQueueRef = useRef<Promise<void>>(Promise.resolve());
	const rateLimiterRef = useRef(new WidgetSaveRateLimiter());
	const pendingSendRef = useRef<PendingWidgetSend | undefined>(undefined);
	const runtimeErrorsRef = useRef<WidgetRuntimeError[]>([]);
	const errorRequestIdRef = useRef<string>("");

	const onUnauthorizedRef = useRef(onUnauthorized);
	onUnauthorizedRef.current = onUnauthorized;
	const onSavedRef = useRef(onSaved);
	onSavedRef.current = onSaved;
	const onSendCommentsRef = useRef(onSendComments);
	onSendCommentsRef.current = onSendComments;

	// Attach before paint/iframe navigation so an early pot:load from a cached or loopback widget is never dropped.
	useLayoutEffect(() => {
		if (tooLarge || mode !== "preview") return;
		const gen = ++genRef.current;
		const controller = new AbortController();
		versionRef.current = undefined;
		pendingSendRef.current = undefined;
		runtimeErrorsRef.current = [];
		errorRequestIdRef.current = "";
		setPendingSend(undefined);
		setRuntimeErrors([]);
		setErrorSendBusy(false);
		setErrorSendMessage(undefined);

		const postReply = (msg: HostToWidgetMessage): void => {
			if (gen !== genRef.current || controller.signal.aborted) return;
			iframeRef.current?.contentWindow?.postMessage(msg, "*");
		};

		const onMessage = (event: MessageEvent): void => {
			if (gen !== genRef.current || controller.signal.aborted) return;
			const frameWindow = iframeRef.current?.contentWindow;
			if (!frameWindow || event.source !== frameWindow || event.origin !== "null") return;
			const parsed = parseWidgetToHostMessage(event.data);
			if (!parsed) return;

			if (parsed.type === "pot:error") {
				const next = appendWidgetError(runtimeErrorsRef.current, parsed);
				if (next.added) {
					runtimeErrorsRef.current = next.list;
					errorRequestIdRef.current = newWidgetRequestId("widget-err");
					setRuntimeErrors(next.list);
					setErrorSendMessage(undefined);
				}
				return;
			}

			if (parsed.type === "pot:load") {
				// Serialize loads and saves on one FIFO queue so a slow load cannot overwrite a newer save's ETag.
				ioQueueRef.current = ioQueueRef.current
					.catch(() => {})
					.then(async () => {
						if (gen !== genRef.current || controller.signal.aborted) return;
						try {
							const state = await loadWidgetData(slug, file.path, controller.signal);
							if (gen !== genRef.current || controller.signal.aborted) return;
							versionRef.current = state.exists
								? { exists: true, etag: state.etag }
								: { exists: false, etag: null };
							postReply({ type: "pot:reply", id: parsed.id, ok: true, value: state.data });
						} catch (cause: unknown) {
							if (gen !== genRef.current || controller.signal.aborted) return;
							if (cause instanceof UnauthorizedError) {
								onUnauthorizedRef.current?.();
								postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "unauthorized" });
								return;
							}
							const code =
								cause instanceof ApiError && cause.status === 422
									? "invalid-json"
									: cause instanceof ApiError && cause.status === 413
										? "too-large"
										: "load-failed";
							postReply({ type: "pot:reply", id: parsed.id, ok: false, error: code });
						}
					});
				return;
			}

			if (parsed.type === "pot:save") {
				if (!rateLimiterRef.current.allow()) {
					postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "rate-limited" });
					return;
				}
				ioQueueRef.current = ioQueueRef.current
					.catch(() => {})
					.then(async () => {
						if (gen !== genRef.current || controller.signal.aborted) return;
						const version = versionRef.current ?? { exists: false as const, etag: null };
						try {
							const result = await saveWidgetData(
								slug,
								file.path,
								parsed.data,
								version,
								controller.signal,
							);
							if (gen !== genRef.current || controller.signal.aborted) return;
							if (!result.ok) {
								// Clear cached ETag on conflict so the widget must re-load before retrying.
								versionRef.current = undefined;
								postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "conflict" });
								return;
							}
							versionRef.current = { exists: true, etag: result.state.etag };
							onSavedRef.current?.();
							postReply({ type: "pot:reply", id: parsed.id, ok: true, value: result.state.data });
						} catch (cause: unknown) {
							if (gen !== genRef.current || controller.signal.aborted) return;
							if (cause instanceof UnauthorizedError) {
								onUnauthorizedRef.current?.();
								postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "unauthorized" });
								return;
							}
							const code =
								cause instanceof ApiError && cause.status === 413
									? "too-large"
									: cause instanceof ApiError && cause.status === 422
										? "invalid-json"
										: cause instanceof ApiError && cause.status === 400
											? "invalid"
											: "save-failed";
							postReply({ type: "pot:reply", id: parsed.id, ok: false, error: code });
						}
					});
				return;
			}

			if (!onSendCommentsRef.current) {
				postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "unavailable" });
				return;
			}
			if (pendingSendRef.current !== undefined) {
				postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "busy" });
				return;
			}
			const built = buildWidgetMessage(file.path, parsed.text);
			if (!built.ok) {
				postReply({ type: "pot:reply", id: parsed.id, ok: false, error: "invalid" });
				return;
			}
			const next: PendingWidgetSend = {
				id: parsed.id,
				text: built.text,
				message: built.message,
				requestId: newWidgetRequestId("widget-msg"),
				gen,
				busy: false,
			};
			pendingSendRef.current = next;
			setPendingSend(next);
		};

		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
			const active = pendingSendRef.current;
			if (active && active.gen === gen) {
				iframeRef.current?.contentWindow?.postMessage(
					{ type: "pot:reply", id: active.id, ok: false, error: "cancelled" },
					"*",
				);
			}
			genRef.current++;
			controller.abort();
			versionRef.current = undefined;
			pendingSendRef.current = undefined;
			runtimeErrorsRef.current = [];
		};
	}, [slug, file.path, mode, tooLarge]);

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

	const confirmSend = async (): Promise<void> => {
		const active = pendingSendRef.current;
		const sender = onSendCommentsRef.current;
		if (!active || !sender || active.busy) return;
		const busyState: PendingWidgetSend = { ...active, busy: true, error: undefined };
		pendingSendRef.current = busyState;
		setPendingSend(busyState);
		try {
			await sender(active.message, active.requestId);
			if (active.gen !== genRef.current) return;
			pendingSendRef.current = undefined;
			setPendingSend(undefined);
			iframeRef.current?.contentWindow?.postMessage(
				{ type: "pot:reply", id: active.id, ok: true, value: true },
				"*",
			);
		} catch (cause: unknown) {
			if (active.gen !== genRef.current) return;
			if (cause instanceof UnauthorizedError) {
				onUnauthorizedRef.current?.();
			}
			const failed: PendingWidgetSend = {
				...active,
				busy: false,
				error: cause instanceof Error ? cause.message : String(cause),
			};
			pendingSendRef.current = failed;
			setPendingSend(failed);
		}
	};

	const dismissSend = (): void => {
		const active = pendingSendRef.current;
		if (!active || active.busy) return;
		pendingSendRef.current = undefined;
		setPendingSend(undefined);
		if (active.gen === genRef.current) {
			iframeRef.current?.contentWindow?.postMessage(
				{ type: "pot:reply", id: active.id, ok: false, error: "dismissed" },
				"*",
			);
		}
	};

	const sendErrorsToBot = async (): Promise<void> => {
		const sender = onSendCommentsRef.current;
		const errors = runtimeErrorsRef.current;
		if (!sender || errors.length === 0 || errorSendBusy) return;
		const prompt = buildWidgetErrorsMessage(file.path, errors);
		if (!prompt) return;
		const gen = genRef.current;
		const sentKeys = new Set(errors.map((err) => err.key));
		const requestId = errorRequestIdRef.current || newWidgetRequestId("widget-err");
		errorRequestIdRef.current = requestId;
		setErrorSendBusy(true);
		setErrorSendMessage(undefined);
		try {
			await sender(prompt, requestId);
			if (gen !== genRef.current) return;
			const remaining = runtimeErrorsRef.current.filter((err) => !sentKeys.has(err.key));
			runtimeErrorsRef.current = remaining;
			errorRequestIdRef.current = remaining.length > 0 ? newWidgetRequestId("widget-err") : "";
			setRuntimeErrors(remaining);
			setErrorSendBusy(false);
		} catch (cause: unknown) {
			if (gen !== genRef.current) return;
			if (cause instanceof UnauthorizedError) {
				onUnauthorizedRef.current?.();
			}
			setErrorSendBusy(false);
			setErrorSendMessage(cause instanceof Error ? cause.message : String(cause));
		}
	};

	const dismissErrors = (): void => {
		if (errorSendBusy) return;
		runtimeErrorsRef.current = [];
		errorRequestIdRef.current = "";
		setRuntimeErrors([]);
		setErrorSendMessage(undefined);
	};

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
					{pendingSend ? (
						<section
							className="library-widget-banner library-widget-send-banner"
							aria-label={tr("Widget wants to send a message to {bot}:", { bot: targetName })}
						>
							<p className="library-widget-banner-title">
								{tr("Widget wants to send a message to {bot}:", { bot: targetName })}
							</p>
							<p className="library-widget-banner-text">{pendingSend.text}</p>
							{pendingSend.error ? (
								<Alert message={tr("Couldn't send message.")} details={pendingSend.error} live />
							) : null}
							<div className="library-widget-banner-actions">
								<button
									type="button"
									className="ghost small"
									disabled={pendingSend.busy}
									onClick={dismissSend}
								>
									{tr("Dismiss")}
								</button>
								<button
									type="button"
									className="primary small"
									disabled={pendingSend.busy}
									onClick={() => void confirmSend()}
								>
									{tr("Send to {bot}", { bot: targetName })}
								</button>
							</div>
						</section>
					) : null}
					{runtimeErrors.length > 0 ? (
						<div className="library-widget-banner library-widget-banner-error" role="alert">
							<p className="library-widget-banner-title">
								{trPlural(runtimeErrors.length, "{n} widget error", "{n} widget errors")}
							</p>
							<ul className="library-widget-error-list">
								{runtimeErrors.map((err) => (
									<li key={err.key}>
										{err.message}
										{err.line !== undefined ? ` (${err.line})` : ""}
									</li>
								))}
							</ul>
							{errorSendMessage ? (
								<Alert
									message={tr("Couldn't send error report.")}
									details={errorSendMessage}
									live
								/>
							) : null}
							<div className="library-widget-banner-actions">
								<button
									type="button"
									className="ghost small"
									disabled={errorSendBusy}
									onClick={dismissErrors}
								>
									{tr("Dismiss")}
								</button>
								{onSendComments ? (
									<button
										type="button"
										className="ghost small"
										disabled={errorSendBusy}
										onClick={() => void sendErrorsToBot()}
									>
										{tr("Ask {bot} to fix", { bot: targetName })}
									</button>
								) : null}
							</div>
						</div>
					) : null}
					<iframe
						ref={iframeRef}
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
