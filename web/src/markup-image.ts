// The canvas side of markup mode (markup.ts is the pure half): paint the strokes over the picture on screen, and compose
// them with the original at its NATURAL size for Save. Kept apart from markup.ts so the pure rules stay importable by a node
// test that renders nothing, and apart from Markup.tsx so the drawing can be read on its own.
//
// No DOM types here (the root tsconfig has no dom lib, and the node tests import this file): every canvas, context and
// picture is described by the small shapes below, which a real `HTMLCanvasElement` satisfies and a test can stand in for.
// The real browser pieces live in markup-image-browser.ts, exactly as avatar-image-browser.ts does for the avatar.
import { allStrokes, type MarkupState, naturalPoint, type Point, type Stroke } from "./markup.ts";

/** What painting needs from a 2D context (a real `CanvasRenderingContext2D` fits). */
export type Paint2D = {
	clearRect(x: number, y: number, w: number, h: number): void;
	/** Only composing uses it: the original under the strokes. */
	drawImage(image: Drawable, dx: number, dy: number, w: number, h: number): void;
	beginPath(): void;
	moveTo(x: number, y: number): void;
	lineTo(x: number, y: number): void;
	arc(x: number, y: number, r: number, start: number, end: number): void;
	fill(): void;
	stroke(): void;
	lineWidth: number;
	lineCap: string;
	lineJoin: string;
	/** A CSS colour (the browser also takes a gradient or a pattern there; only a string is ever set here). */
	strokeStyle: unknown;
	fillStyle: unknown;
};

/** A decoded picture: what `drawImage` takes, with the size composing needs. */
export type Drawable = unknown;

/** A canvas as painting uses it (a real `HTMLCanvasElement` fits, and a node test passes a plain object). */
export type CanvasBox = {
	width: number;
	height: number;
	getContext(contextId: "2d"): Paint2D | null;
	toBlob(callback: (blob: Blob | null) => void, type?: string): void;
};

/** A decoded picture: its natural size and the thing itself (`createImageBitmap` in a browser). */
export type LoadedImage = { width: number; height: number; drawable: Drawable };

/** The ink a pen colour paints with. `accent` is read from the computed style, never at import (no DOM until called). */
export function inkOf(colour: string, read: (token: string) => string): string {
	if (colour === "accent") return read("--accent") || read("--av-3");
	if (colour === "white") return read("--markup-white") || "#fff";
	if (colour === "red") return read("--markup-red") || "#d92d20";
	return read("--markup-black") || "#141312";
}

/** Paint one stroke at `scale`: a round-capped line through its points, or a dot when it is a single tap. */
function paintStroke(context: Paint2D, stroke: Stroke, scale: number): void {
	const points = stroke.points;
	if (points.length === 0) return;
	const width = Math.max(1, stroke.width * scale);
	context.strokeStyle = stroke.color;
	context.fillStyle = stroke.color;
	context.lineWidth = width;
	context.lineCap = "round";
	context.lineJoin = "round";
	const first = points[0] as Point;
	context.beginPath();
	if (points.length === 1) {
		context.arc(first.x * scale, first.y * scale, Math.max(0.5, width / 2), 0, Math.PI * 2);
		context.fill();
		return;
	}
	context.moveTo(first.x * scale, first.y * scale);
	for (const point of points.slice(1)) context.lineTo(point.x * scale, point.y * scale);
	context.stroke();
}

/** A stroke with its pen colour turned into ink (`accent` → the bot's own colour). */
function inked(stroke: Stroke, ink: (colour: string) => string): Stroke {
	return { ...stroke, color: ink(stroke.color) };
}

/**
 * Repaint the overlay canvas with every stroke of `state`. The canvas covers the picture's box on screen (CSS pixels) and
 * its backing store is that box times `dpr`, so a line is crisp on a phone and on a desktop alike. The strokes are in the
 * image's natural pixels: the drawn width over the natural width takes them to CSS pixels, and `dpr` to device pixels.
 */
export function paintOverlay(
	canvas: CanvasBox,
	state: MarkupState,
	natural: { width: number; height: number },
	box: { width: number; height: number },
	dpr: number,
	ink: (colour: string) => string,
): void {
	const context = canvas.getContext("2d");
	if (!context) return;
	// The backing store follows the box in device pixels (else a resize leaves it at a stale size).
	const backingWidth = Math.max(1, Math.round(box.width * dpr));
	const backingHeight = Math.max(1, Math.round(box.height * dpr));
	if (canvas.width !== backingWidth) canvas.width = backingWidth;
	if (canvas.height !== backingHeight) canvas.height = backingHeight;
	context.clearRect(0, 0, canvas.width, canvas.height);
	if (!(box.width > 0) || !(natural.width > 0)) return;
	const scale = (box.width / natural.width) * dpr;
	for (const stroke of allStrokes(state)) paintStroke(context, inked(stroke, ink), scale);
}

/** A pointer position in the image's natural pixels, from the picture's laid-out box (see `naturalPoint`). */
export function pointerPoint(
	clientX: number,
	clientY: number,
	box: { left: number; top: number; width: number; height: number },
	natural: { width: number; height: number },
): Point | undefined {
	return naturalPoint({ x: clientX, y: clientY }, box, natural);
}

/** The offscreen canvas the annotated copy is composed on. Injected so a node test can hand over a stub. */
export type MarkupCanvasOf = (width: number, height: number) => CanvasBox;

/** `toBlob` as a promise (the callback form is the one every browser has). */
function blobOf(canvas: CanvasBox, type: string): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (blob) resolve(blob);
			else reject(new Error("Couldn't save the marked-up picture."));
		}, type);
	});
}

/** What composing needs: how to decode the picture, the offscreen canvas, and the ink of each pen colour. */
export type ComposeDeps = {
	/** Decode the picture the file route serves (`createImageBitmap` of the fetched blob, in the browser). */
	load: (url: string) => Promise<LoadedImage>;
	canvasOf: MarkupCanvasOf;
	ink: (colour: string) => string;
};

/**
 * Compose the picture and its strokes on an offscreen canvas at the image's own size, and answer the PNG bytes — what Save
 * uploads. Always NATURAL resolution, whatever the overlay looked like on screen.
 */
export async function composeMarkup(
	url: string,
	state: MarkupState,
	deps: ComposeDeps,
): Promise<Blob> {
	const image = await deps.load(url);
	const natural = { width: image.width, height: image.height };
	const canvas = deps.canvasOf(natural.width, natural.height);
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Couldn't save the marked-up picture.");
	context.clearRect(0, 0, natural.width, natural.height);
	// The original first, then the strokes over it — both at natural scale (these are natural pixels already).
	context.drawImage(image.drawable, 0, 0, natural.width, natural.height);
	for (const stroke of allStrokes(state)) paintStroke(context, inked(stroke, deps.ink), 1);
	return blobOf(canvas, "image/png");
}
