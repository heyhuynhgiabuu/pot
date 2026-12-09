// Markup mode of the image lightbox (docs/info-pane-plan.md, slice 10; the user's Grok screenshot's third top-right
// button): the picture stays where it is, a canvas is laid exactly over it, and a small toolbar draws on it — four pens,
// three widths, Undo, Clear, Cancel, Save.
//
// The strokes live in the image's NATURAL pixels (markup.ts), so the on-screen fit never changes what is saved; the canvas
// over the picture is device-pixel-ratio aware (markup-image.ts), and Save composes the original and its strokes at natural
// size into a PNG that goes up as a new file. Nothing here is touched at render before markup mode is entered, and the whole
// component mounts only from a click, so a server render has no canvas in it.
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api } from "./api.ts";
import { displayName } from "./attachments.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { splitPath } from "./library.ts";
import {
	allStrokes,
	annotatedName,
	beginMarkup,
	beginSave,
	canSave,
	choosePen,
	clearStrokes,
	endStroke,
	extendStroke,
	MARKUP_COLOUR_LABELS,
	MARKUP_COLOURS,
	MARKUP_WIDTH_LABELS,
	type MarkupState,
	saveFailed,
	startStroke,
	undoStroke,
} from "./markup.ts";
import { composeMarkup, paintOverlay, pointerPoint } from "./markup-image.ts";
import { canvasOf, ink, loadImage } from "./markup-image-browser.ts";

export { useNaturalSize } from "./useNaturalSize.ts";

/** A width button's sample line, in CSS pixels near the on-screen size (the stroke itself is saved at natural scale). */
const WIDTH_SAMPLES = [2, 5, 11] as const;

/**
 * The overlay and toolbar for one picture. `natural` is the picture's own size (once it has decoded), `url` its file route;
 * `onDone` leaves markup mode, and `onSaved` tells the lightbox which new file to show.
 */
export function Markup(props: {
	slug: string;
	/** The open file's workspace-relative path and the name to show for it. */
	path: string;
	name: string;
	url: string;
	natural: { width: number; height: number };
	/** A marked-up copy went up: the strip takes it and shows it. */
	onSaved: (path: string) => void;
	/** Leave markup mode (Cancel, Esc, or after a save). */
	onDone: () => void;
}) {
	const { slug, name, url, natural, onSaved, onDone } = props;
	const [state, setState] = useState<MarkupState>(() => beginMarkup(props.path));
	const canvas = useRef<HTMLCanvasElement>(null);
	// The picture's box on screen: what maps a pointer into natural pixels, and what the overlay canvas is sized to.
	const box = useRef<HTMLDivElement>(null);
	const drawing = useRef(false);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	// Every stroke change repaints: the overlay is the only thing that shows them (the picture underneath is untouched).
	useEffect(() => {
		const element = canvas.current;
		const area = box.current;
		if (!element || !area) return;
		const rect = area.getBoundingClientRect();
		const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
		paintOverlay(element, state, natural, { width: rect.width, height: rect.height }, dpr, ink);
	}, [state, natural]);

	// A resize re-fits the picture, so the overlay is repainted at the new box.
	useEffect(() => {
		const element = canvas.current;
		const area = box.current;
		if (!element || !area || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			const rect = area.getBoundingClientRect();
			const dpr = window.devicePixelRatio || 1;
			paintOverlay(element, state, natural, { width: rect.width, height: rect.height }, dpr, ink);
		});
		observer.observe(area);
		return () => observer.disconnect();
	}, [state, natural]);

	// Ctrl/⌘+Z undoes while markup mode is on; Esc leaves the mode (the lightbox itself stays open: its own Esc handler
	// stands down while this is mounted, see lightbox.tsx). Both are heard on the document: the toolbar's buttons are the
	// only focusable things here, and a user may well have clicked the picture last.
	useEffect(() => {
		const onKey = (event: globalThis.KeyboardEvent): void => {
			if (event.defaultPrevented || event.isComposing) return;
			if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "z") {
				event.preventDefault();
				setState((current) => undoStroke(current));
				return;
			}
			if (event.key === "Escape") {
				// Leave markup mode, and make sure nothing else (the lightbox, the info pane) hears the same key.
				event.preventDefault();
				event.stopPropagation();
				onDone();
			}
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [onDone]);

	/** Where a pointer is, in the picture's natural pixels (undefined before the picture has a box). */
	const pointOf = (event: PointerEvent<HTMLCanvasElement>) => {
		const area = box.current;
		if (!area) return undefined;
		return pointerPoint(event.clientX, event.clientY, area.getBoundingClientRect(), natural);
	};

	const down = (event: PointerEvent<HTMLCanvasElement>): void => {
		const point = pointOf(event);
		if (!point) return;
		// The pointer belongs to the overlay until it lifts, even when the drag leaves the picture.
		event.currentTarget.setPointerCapture(event.pointerId);
		drawing.current = true;
		setState((current) => startStroke(current, point, current.colour));
	};

	const move = (event: PointerEvent<HTMLCanvasElement>): void => {
		if (!drawing.current) return;
		const point = pointOf(event);
		if (!point) return;
		setState((current) => extendStroke(current, point));
	};

	const up = (event: PointerEvent<HTMLCanvasElement>): void => {
		if (!drawing.current) return;
		drawing.current = false;
		if (event.currentTarget.hasPointerCapture(event.pointerId))
			event.currentTarget.releasePointerCapture(event.pointerId);
		setState((current) => endStroke(current));
	};

	/** Save: compose at natural size, upload the PNG as a new file, then show that copy. */
	const save = async (): Promise<void> => {
		// One upload at a time: a second click while this runs does nothing at all.
		if (!canSave(state)) return;
		setState((current) => beginSave(current));
		try {
			const strokes = state;
			const bytes = await composeMarkup(url, strokes, { load: loadImage, canvasOf, ink });
			const saved = await api.upload(
				slug,
				new File([bytes], annotatedName(displayName(splitPath(props.path).name)), {
					type: "image/png",
				}),
			);
			if (!alive.current) return;
			onSaved(saved.path);
			onDone();
		} catch (cause) {
			if (!alive.current) return;
			// The strokes stay exactly where they were: nothing drawn is lost to a failed upload.
			setState((current) =>
				saveFailed(current, cause instanceof Error ? cause.message : String(cause)),
			);
		}
	};

	const strokes = allStrokes(state).length;
	return (
		<div className="markup">
			<div className="markup-box" ref={box}>
				<img className="lightbox-img" src={url} alt={name} draggable={false} />
				{/* Exactly over the picture: same box, its own pointer events. `touch-action: none` (app.css) is what lets a
				    finger draw instead of scrolling the page. */}
				<canvas
					className="markup-canvas"
					ref={canvas}
					aria-label={tr("Draw on {name}", { name })}
					onPointerDown={down}
					onPointerMove={move}
					onPointerUp={up}
					onPointerCancel={up}
				/>
			</div>
			{state.error ? (
				<Alert message={tr("Couldn't save the marked-up picture.")} details={state.error} live />
			) : null}
			<div className="markup-tools" role="toolbar" aria-label={tr("Mark up")}>
				{/* biome-ignore lint/a11y/useSemanticElements: a fieldset's border and legend rules fight the swatches' pill layout */}
				<div className="markup-pens" role="group" aria-label={tr("Pen colour")}>
					{MARKUP_COLOURS.map((colour) => (
						<button
							key={colour}
							type="button"
							className={`markup-pen pen-${colour}`}
							aria-pressed={state.colour === colour}
							aria-label={tr(MARKUP_COLOUR_LABELS[colour])}
							onClick={() => setState((current) => choosePen(current, { colour }))}
						/>
					))}
				</div>
				{/* biome-ignore lint/a11y/useSemanticElements: as above */}
				<div className="markup-widths" role="group" aria-label={tr("Pen width")}>
					{MARKUP_WIDTH_LABELS.map((label, width) => (
						<button
							key={label}
							type="button"
							className="markup-width"
							aria-pressed={state.width === width}
							aria-label={tr(label)}
							onClick={() => setState((current) => choosePen(current, { width }))}
						>
							<span
								className="markup-sample"
								data-width={WIDTH_SAMPLES[width]}
								aria-hidden="true"
							/>
						</button>
					))}
				</div>
				<button
					type="button"
					className="ghost markup-undo"
					disabled={strokes === 0}
					onClick={() => setState((current) => undoStroke(current))}
				>
					<Icon name="reply" size={14} />
					{tr("Undo")}
				</button>
				<button
					type="button"
					className="ghost markup-clear"
					disabled={strokes === 0}
					onClick={() => setState((current) => clearStrokes(current))}
				>
					{tr("Clear")}
				</button>
				<span className="markup-gap" />
				<button type="button" className="ghost markup-cancel" onClick={onDone}>
					{tr("Cancel")}
				</button>
				<button
					type="button"
					className="markup-save"
					aria-disabled={!canSave(state)}
					onClick={() => {
						// aria-disabled rather than disabled: a disabled Save would drop the focus mid-upload.
						if (canSave(state)) void save();
					}}
				>
					{state.saving ? tr("Saving…") : tr("Save")}
				</button>
			</div>
		</div>
	);
}
