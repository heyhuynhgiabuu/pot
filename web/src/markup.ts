// Markup mode inside the image lightbox (docs/info-pane-plan.md, slice 9's lightbox, the user's third Grok button): the
// strokes a user draws over a picture, and the small state machine behind them. PURE — points, colours and the composed
// name are plain data, so a node test drives drawing, undo and the Save guard without a canvas or a browser. The drawing
// side (canvas pixels, pointer capture, PNG composition) is markup-image.ts; the buttons are Markup.tsx.
//
// Coordinates are the image's NATURAL pixels, never the on-screen box: the picture is shown fitted to the chat, and Save
// composes at natural resolution, so a stroke means the same thing at any zoom (naturalPoint does the mapping).

/** A point of a stroke, in the image's own pixels (0…natural.width, 0…natural.height). */
export type Point = { x: number; y: number };

/** One stroke: its ink, how wide it is in NATURAL pixels, and the points it went through. */
export type Stroke = { color: string; width: number; points: readonly Point[] };

/** The colours a pen may be, in toolbar order. Their ink lives in app.css (`--markup-*` tokens); the last one is the bot's. */
export const MARKUP_COLOURS = ["black", "white", "red", "accent"] as const;
export type MarkupColour = (typeof MARKUP_COLOURS)[number];

/** "Black", "White", "Red", "Bot's colour": what a screen reader hears on each swatch. */
export const MARKUP_COLOUR_LABELS: Record<MarkupColour, string> = {
	black: "Black",
	white: "White",
	red: "Red",
	accent: "Bot's colour",
};

/** The three pen widths, in NATURAL pixels (the on-screen line is scaled with the fitted picture). */
export const MARKUP_WIDTHS = [4, 10, 22] as const;

/** "Thin", "Medium", "Thick": the accessible name of each width button (the stroke itself is the visual). */
export const MARKUP_WIDTH_LABELS = ["Thin", "Medium", "Thick"] as const;

/**
 * What markup mode holds for one image: the strokes done so far, the pen, and the Save in flight (with the reason it failed,
 * if it did). `strokes` is finished strokes only — the one under the finger is `drawing`.
 */
export type MarkupState = {
	/** The file being marked up (workspace-relative): leaving that image leaves markup mode. */
	path: string;
	strokes: readonly Stroke[];
	/** The stroke in progress, if the pointer is down. */
	drawing?: Stroke;
	colour: MarkupColour;
	width: number;
	/** A Save is uploading (another click is ignored). */
	saving: boolean;
	/** Why the last Save failed, in the user's words; the strokes are kept. */
	error?: string;
};

/** Start marking up `path`: no strokes, a black thin pen, nothing in flight. */
export function beginMarkup(path: string): MarkupState {
	return { path, strokes: [], colour: "black", width: 0, saving: false };
}

/** Every stroke to draw, the one under the finger last. */
export function allStrokes(state: MarkupState): readonly Stroke[] {
	return state.drawing === undefined ? state.strokes : [...state.strokes, state.drawing];
}

/**
 * Where a pointer landed, in the image's natural pixels: `box` is the picture's box as laid out (screen pixels — the
 * fitted fit), `natural` its own size. Undefined when the box has no size yet (the picture is not on screen), and clamped
 * to the picture so a drag that leaves the box still marks its edge.
 */
export function naturalPoint(
	client: Point,
	box: { left: number; top: number; width: number; height: number },
	natural: { width: number; height: number },
): Point | undefined {
	if (!(box.width > 0) || !(box.height > 0) || !(natural.width > 0) || !(natural.height > 0))
		return undefined;
	const clamp = (value: number, max: number): number => Math.min(max, Math.max(0, value));
	const x = ((client.x - box.left) / box.width) * natural.width;
	const y = ((client.y - box.top) / box.height) * natural.height;
	return { x: clamp(x, natural.width), y: clamp(y, natural.height) };
}

/** The pen's width in natural pixels. */
export function penWidth(state: MarkupState): number {
	return MARKUP_WIDTHS[state.width] ?? MARKUP_WIDTHS[0];
}

/** Put the pointer down: a new stroke of the current pen starts at `point`. */
export function startStroke(state: MarkupState, point: Point, color: string): MarkupState {
	return { ...state, drawing: { color, width: penWidth(state), points: [point] } };
}

/** The pointer moved: the stroke takes another point (a repeated point is not worth a segment). */
export function extendStroke(state: MarkupState, point: Point): MarkupState {
	const drawing = state.drawing;
	if (drawing === undefined) return state;
	const last = drawing.points[drawing.points.length - 1];
	if (last && last.x === point.x && last.y === point.y) return state;
	return { ...state, drawing: { ...drawing, points: [...drawing.points, point] } };
}

/** The pointer came up: the stroke joins the finished ones (a single tap still leaves a dot). */
export function endStroke(state: MarkupState): MarkupState {
	const drawing = state.drawing;
	if (drawing === undefined) return state;
	const { drawing: _done, ...rest } = state;
	return { ...rest, strokes: [...state.strokes, drawing] };
}

/** Undo one stroke — the one in progress if the pointer is down, else the last finished one. */
export function undoStroke(state: MarkupState): MarkupState {
	if (state.drawing !== undefined) {
		const { drawing: _dropped, ...rest } = state;
		return rest;
	}
	if (state.strokes.length === 0) return state;
	return { ...state, strokes: state.strokes.slice(0, -1) };
}

/** Clear the picture of every stroke (the pen stays as it was). */
export function clearStrokes(state: MarkupState): MarkupState {
	if (state.strokes.length === 0 && state.drawing === undefined) return state;
	const { drawing: _dropped, ...rest } = state;
	return { ...rest, strokes: [] };
}

/** Choose a pen colour or width: an unknown index is ignored (the buttons only send the known ones). */
export function choosePen(
	state: MarkupState,
	pen: { colour?: MarkupColour; width?: number },
): MarkupState {
	const width =
		pen.width !== undefined && pen.width >= 0 && pen.width < MARKUP_WIDTHS.length
			? pen.width
			: state.width;
	return { ...state, colour: pen.colour ?? state.colour, width };
}

/**
 * A Save was asked for: the first click starts it, every later one while it runs is ignored (one upload, never two). A
 * picture with no strokes on it has nothing to save.
 */
export function canSave(state: MarkupState): boolean {
	return !state.saving && allStrokes(state).length > 0;
}

/** The Save in flight starts. */
export function beginSave(state: MarkupState): MarkupState {
	return { ...state, saving: true, error: undefined };
}

/** The Save failed: the reason shows and every stroke stays where it was (nothing is lost). */
export function saveFailed(state: MarkupState, message: string): MarkupState {
	return { ...state, saving: false, error: message };
}

/**
 * The name the annotated copy is uploaded as (slice 10): the picture's display name with " annotated" before its
 * extension — "shot.png" → "shot annotated.png". The save stamp is already off the name the caller passes.
 */
export function annotatedName(display: string): string {
	const dot = display.lastIndexOf(".");
	const stem = dot > 0 ? display.slice(0, dot) : display;
	return `${stem} annotated.png`;
}
