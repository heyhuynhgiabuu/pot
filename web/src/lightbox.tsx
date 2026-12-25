// The image lightbox (docs/info-pane-plan.md, slice 9; the user's Grok screenshots): the picture a Library row or a message
// chip shows, in the app — the display name in a pill at the top, a Download link and a × at the top right, and (when the
// caller handed over several previewable images) a filmstrip with ‹ › and "n / total" just above the composer.
//
// SCOPE (the user's second Grok screenshot): the overlay covers the CHAT AREA only — it is placed by Chat.tsx inside the
// chat column, absolutely over the transcript, never over the page. The sidebar, the info pane's pill and the composer all
// stay visible and clickable, which is also why the composer goes on to say `Message about "<name>"` and to send the open
// image along (lightboxPlaceholder, Composer.tsx).
//
// Esc / the scrim / × close it, ← → step it, Tab stays inside (dialog.ts), the focus goes to × on open and back to the
// opener on close. Nothing renders while it is closed, so a server render of the app has no overlay in it.
import {
	type KeyboardEvent,
	lazy,
	Suspense,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Alert } from "./Alert.tsx";
import { restoreFocus, trapTab } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { libraryFileUrl, mediaKind } from "./library.ts";
import {
	addSavedImage,
	closeLightbox,
	type LightboxState,
	lightboxFileName,
	lightboxName,
	lightboxSnapshot,
	showLightbox,
	stepLightbox,
	subscribeLightbox,
} from "./lightbox-state.ts";
import { useNaturalSize } from "./useNaturalSize.ts";

const Markup = lazy(() => import("./Markup.tsx").then((m) => ({ default: m.Markup })));
const ZOOM_LEVELS = [1, 1.5, 2, 3] as const;

/** The lightbox for `state`, laid over the chat column: the panel itself (Chat.tsx decides where it sits, lightbox.tsx's `Lightbox` mounts it). */
export function LightboxDialog({ state }: { state: LightboxState }) {
	const dialog = useRef<HTMLDivElement>(null);
	const close = useRef<HTMLButtonElement>(null);
	const path = state.files[state.index] ?? state.files[0] ?? "";
	const name = lightboxName(state);
	const url = libraryFileUrl(state.slug, path);
	const isVideo = mediaKind(path) === "video";
	const many = state.files.length > 1;
	// Markup mode (slice 10): the picture on screen is being drawn on. It holds the Esc of the lightbox (Esc leaves the
	// mode, never the viewer) and is dropped when the strip moves to another item.
	const [markup, setMarkup] = useState(false);
	const [zoomIndex, setZoomIndex] = useState(0);
	const [videoFailed, setVideoFailed] = useState(false);
	const zoom = isVideo || markup ? 1 : (ZOOM_LEVELS[zoomIndex] ?? 1);
	const natural = useNaturalSize(markup && !isVideo ? url : "");
	// biome-ignore lint/correctness/useExhaustiveDependencies: another item is another viewer/markup session
	useEffect(() => {
		setMarkup(false);
		setZoomIndex(0);
		setVideoFailed(false);
	}, [path]);

	// Focus on × when it opens, back to whatever opened it when it closes (the row, or the chip).
	useEffect(() => {
		const opener =
			document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		close.current?.focus();
		return () => restoreFocus(opener);
	}, []);

	// Esc is heard on the document too, like the narrow info pane's own: a click on the picture leaves the focus on the page,
	// and the lightbox must still close. Its own handler runs first when the focus is inside it (it prevents the key), and
	// the info pane's listener then sees `defaultPrevented` and stands down — so Esc closes the lightbox, never the pane.
	useEffect(() => {
		const onKey = (event: globalThis.KeyboardEvent): void => {
			// Markup mode owns Esc (it leaves the mode, keeping the viewer open): see Markup.tsx's own, capturing, handler.
			if (event.key !== "Escape" || event.defaultPrevented || markup) return;
			event.preventDefault();
			closeLightbox();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [markup]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		// Esc is ours first: stopped here (and prevented) so the info pane, which hears Esc on the document, stays open.
		// In markup mode it does nothing here — that mode leaves itself (Markup.tsx) and the viewer stays open.
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			if (!markup) closeLightbox();
			return;
		}
		if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
			// Let native `<video>` controls handle Left/Right seeking when the player has focus.
			if (event.target instanceof HTMLVideoElement) return;
			event.preventDefault();
			stepLightbox(event.key === "ArrowLeft" ? -1 : 1);
			return;
		}
		if (!isVideo && !markup && !event.metaKey && !event.ctrlKey && !event.altKey) {
			if (event.key === "+" || event.key === "=") {
				event.preventDefault();
				setZoomIndex((i) => Math.min(ZOOM_LEVELS.length - 1, i + 1));
				return;
			}
			if (event.key === "-") {
				event.preventDefault();
				setZoomIndex((i) => Math.max(0, i - 1));
				return;
			}
			if (event.key === "0") {
				event.preventDefault();
				setZoomIndex(0);
				return;
			}
		}
		if (event.target instanceof HTMLVideoElement) return;
		trapTab(event, dialog.current);
	};

	// A click on the scrim (the overlay itself, or empty space inside a zoomed stage — ignoring scrollbar clicks) closes it.
	const onScrim = (event: {
		target: EventTarget;
		currentTarget: EventTarget;
		clientX: number;
		clientY: number;
	}): void => {
		if (event.target === event.currentTarget) closeLightbox();
		else if (
			event.target instanceof HTMLElement &&
			event.target.classList.contains("lightbox-stage")
		) {
			const rect = event.target.getBoundingClientRect();
			if (
				event.clientX - rect.left > event.target.clientWidth ||
				event.clientY - rect.top > event.target.clientHeight
			) {
				return;
			}
			closeLightbox();
		}
	};

	return (
		<div
			className="lightbox-backdrop"
			role="dialog"
			aria-modal="true"
			aria-labelledby="lightbox-name"
			ref={dialog}
			onKeyDown={onKeyDown}
			onClick={onScrim}
		>
			<div className="lightbox-top">
				<span className="lightbox-name" id="lightbox-name">
					{name}
				</span>
				<div className="lightbox-actions">
					{isVideo || markup ? null : (
						<>
							<div className="lightbox-zoom">
								<button
									type="button"
									className="ghost icon-btn lightbox-zoom-btn"
									aria-label={tr("Zoom out")}
									aria-disabled={zoomIndex <= 0 ? "true" : undefined}
									onClick={() => {
										if (zoomIndex > 0) setZoomIndex((i) => Math.max(0, i - 1));
									}}
								>
									<Icon name="minus" size={14} />
								</button>
								<button
									type="button"
									className="ghost lightbox-zoom-level tnum"
									aria-label={tr("Reset zoom")}
									onClick={() => setZoomIndex((i) => (i === 0 ? 2 : 0))}
								>
									{`${Math.round(zoom * 100)}%`}
								</button>
								<button
									type="button"
									className="ghost icon-btn lightbox-zoom-btn"
									aria-label={tr("Zoom in")}
									aria-disabled={zoomIndex >= ZOOM_LEVELS.length - 1 ? "true" : undefined}
									onClick={() => {
										if (zoomIndex < ZOOM_LEVELS.length - 1) {
											setZoomIndex((i) => Math.min(ZOOM_LEVELS.length - 1, i + 1));
										}
									}}
								>
									<Icon name="plus" size={14} />
								</button>
							</div>
							{/* Slice 10: the third Grok button. It hands the picture to markup mode (only images ever get here). */}
							<button type="button" className="lightbox-markup" onClick={() => setMarkup(true)}>
								<Icon name="pencil" size={14} />
								{tr("Mark up")}
							</button>
						</>
					)}
					<a className="lightbox-download" href={url} download>
						{tr("Download")}
					</a>
					<button
						type="button"
						className="ghost icon-btn lightbox-close"
						ref={close}
						onClick={closeLightbox}
					>
						<Icon name="x" />
						<span className="sr-only">{tr("Close")}</span>
					</button>
				</div>
			</div>
			<div
				className="lightbox-stage"
				data-zoom={isVideo || markup ? undefined : String(zoom)}
				data-zoomed={zoom > 1 ? "true" : undefined}
			>
				{isVideo ? (
					videoFailed ? (
						<div className="lightbox-media-fallback">
							<Alert message={tr("Couldn't play this media file.")} live />
							<a className="lightbox-download" href={url} download={name}>
								{tr("Download")}
							</a>
						</div>
					) : (
						/* biome-ignore lint/a11y/useMediaCaption: workspace video files have no caption track */
						<video
							className="lightbox-video"
							controls
							playsInline
							preload="metadata"
							src={url}
							aria-label={name}
							onError={() => setVideoFailed(true)}
						/>
					)
				) : null}
				{isVideo ? null : markup ? (
					// The same picture in the same box, with the drawing overlay over it and the toolbar under it.
					<Suspense fallback={null}>
						<Markup
							slug={state.slug}
							path={path}
							name={name}
							url={url}
							natural={natural ?? { width: 0, height: 0 }}
							onSaved={(saved) => addSavedImage(state.slug, saved)}
							onDone={() => setMarkup(false)}
						/>
					</Suspense>
				) : (
					<img
						className="lightbox-img"
						src={url}
						alt={name}
						onDoubleClick={() => setZoomIndex((i) => (i === 0 ? 2 : 0))}
					/>
				)}
			</div>
			{many ? (
				<div className="lightbox-strip">
					<button
						type="button"
						className="lightbox-arrow"
						aria-label={tr("Previous image")}
						onClick={() => stepLightbox(-1)}
					>
						<span aria-hidden="true">‹</span>
					</button>
					<ul className="lightbox-thumbs">
						{state.files.map((file, index) => (
							<li key={file}>
								<button
									type="button"
									className="lightbox-thumb"
									aria-current={index === state.index ? "true" : undefined}
									aria-label={lightboxFileName(file)}
									onClick={() => showLightbox(file)}
								>
									{mediaKind(file) === "video" ? (
										<span className="lightbox-thumb-video" aria-hidden="true">
											<Icon name="video" size={16} />
										</span>
									) : (
										<img src={libraryFileUrl(state.slug, file)} alt="" />
									)}
								</button>
							</li>
						))}
					</ul>
					<span className="lightbox-count">{`${state.index + 1} / ${state.files.length}`}</span>
					<button
						type="button"
						className="lightbox-arrow"
						aria-label={tr("Next image")}
						onClick={() => stepLightbox(1)}
					>
						<span aria-hidden="true">›</span>
					</button>
				</div>
			) : null}
		</div>
	);
}

/**
 * The lightbox, mounted by the chat column (Chat.tsx) inside a positioned wrapper around the transcript: it is absolutely
 * placed over that scroll area, so it covers the visible chat box and never scrolls away with the messages. Nothing at all
 * while it is closed — a server render never opens it. A group chat mounts no lightbox: its messages carry no file chips
 * (slice 7), so nothing there can open one.
 */
export function Lightbox() {
	const state = useSyncExternalStore(subscribeLightbox, lightboxSnapshot, lightboxSnapshot);
	if (state === undefined) return null;
	// Another bot, or another set of files, is another lightbox: the focus is taken again and given back on close.
	return <LightboxDialog key={`${state.slug}\n${state.files.join("\n")}`} state={state} />;
}
