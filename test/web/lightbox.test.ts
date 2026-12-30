// The image lightbox (docs/info-pane-plan.md, slice 9): the module state behind it (pure, no DOM), its overlay rendered
// through esbuild like library-rows.test.ts, and the wiring of the two entry points (a Library row, a message chip).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { displayName } from "../../web/src/attachments.ts";
import { INFO_OVERLAY_SELECTOR } from "../../web/src/info-pane.ts";
import { libraryFileUrl } from "../../web/src/library.ts";
import {
	addSavedImage,
	attachmentForLightbox,
	closeLightbox,
	type LightboxState,
	lightboxFor,
	lightboxForChat,
	lightboxPlaceholder,
	lightboxSnapshot,
	openFileOrLightbox,
	openLightbox,
	previewablePaths,
	showLightbox,
	stepIndex,
	stepLightbox,
	subscribeLightbox,
} from "../../web/src/lightbox-state.ts";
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
	MARKUP_COLOURS,
	MARKUP_WIDTHS,
	naturalPoint,
	penWidth,
	saveFailed,
	startStroke,
	undoStroke,
} from "../../web/src/markup.ts";
import { composeMarkup, inkOf, paintOverlay } from "../../web/src/markup-image.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");
const css = uiCss();

/** Every test starts and ends with no lightbox (the state is one per module, as in the page). */
function clean(use: () => void): void {
	closeLightbox();
	try {
		use();
	} finally {
		closeLightbox();
	}
}

// ───────────────────────────── the state ─────────────────────────────

test("previewablePaths: only images and playable videos — svg, audio, and docs stay out", () => {
	assert.deepEqual(
		previewablePaths([
			"a.png",
			"b.svg",
			"c/report.pdf",
			"d.JPG",
			"e.webp",
			"f.txt",
			"g.avif",
			"h.mp4",
			"i.mp3",
		]),
		["a.png", "d.JPG", "e.webp", "g.avif", "h.mp4"],
	);
	assert.deepEqual(previewablePaths([]), []);
});

test("lightboxFor: a previewable image opens on its own index of the strip; a file that is no image opens nothing", () => {
	assert.deepEqual(lightboxFor("scout", "b.png", ["a.png", "b.png", "c.docx"]), {
		slug: "scout",
		files: ["a.png", "b.png"],
		index: 1,
	});
	// A set that does not hold the clicked file: it still shows, alone in front (the strip is never empty).
	assert.deepEqual(lightboxFor("scout", "z.png", ["a.png"]), {
		slug: "scout",
		files: ["z.png", "a.png"],
		index: 0,
	});
	assert.deepEqual(lightboxFor("scout", "only.png"), {
		slug: "scout",
		files: ["only.png"],
		index: 0,
	});
	// The duplicates of a given file do not double it.
	assert.deepEqual(lightboxFor("scout", "a.png", ["a.png", "a.png"])?.files, ["a.png"]);
	// Non-images: nothing at all (they keep their new tab).
	for (const path of ["notes.md", "mark.svg", "report.pdf", "archive.zip"])
		assert.equal(lightboxFor("scout", path, ["a.png"]), undefined, path);
});

test("stepIndex: ← → wrap around the ends (the arrows are never disabled, so the focus is never dropped)", () => {
	assert.equal(stepIndex(0, 3, 1), 1);
	assert.equal(stepIndex(2, 3, 1), 0);
	assert.equal(stepIndex(0, 3, -1), 2);
	assert.equal(stepIndex(1, 1, 1), 0, "one image steps onto itself");
	assert.equal(stepIndex(0, 0, 1), 0);
});

test("open / close through the module: one lightbox per app, its state published to the subscribers", () => {
	clean(() => {
		const seen: unknown[] = [];
		const stop = subscribeLightbox(() => seen.push(lightboxSnapshot()));
		assert.equal(lightboxSnapshot(), undefined, "closed to start with");
		openLightbox("scout", "b.png", ["a.png", "b.png", "c.png"]);
		assert.deepEqual(lightboxSnapshot(), {
			slug: "scout",
			files: ["a.png", "b.png", "c.png"],
			index: 1,
		});
		closeLightbox();
		assert.equal(lightboxSnapshot(), undefined);
		closeLightbox();
		assert.equal(seen.length, 2, "a close on a closed lightbox publishes nothing");
		stop();
		openLightbox("scout", "a.png");
		assert.equal(seen.length, 2, "nothing after the unsubscribe");
	});
});

test("open on a file that is no image does nothing at all (a chip, a row: the new tab is theirs)", () => {
	clean(() => {
		openLightbox("scout", "notes.md", ["notes.md"]);
		assert.equal(lightboxSnapshot(), undefined);
		openLightbox("scout", "mark.svg");
		assert.equal(lightboxSnapshot(), undefined);
	});
});

test("steps and thumbnails: ← → (and ‹ ›) move through the strip; a thumbnail shows its own file; the pill and the link follow it", () => {
	clean(() => {
		openLightbox("scout", "a.png", ["a.png", "b.jpg", "c.webp"]);
		stepLightbox(1);
		assert.equal(lightboxSnapshot()?.index, 1);
		stepLightbox(1);
		stepLightbox(1);
		assert.equal(lightboxSnapshot()?.index, 0, "past the last one: back to the first");
		stepLightbox(-1);
		assert.equal(lightboxSnapshot()?.index, 2, "before the first one: the last");
		showLightbox("b.jpg");
		assert.deepEqual(lightboxSnapshot(), {
			slug: "scout",
			files: ["a.png", "b.jpg", "c.webp"],
			index: 1,
		});
		showLightbox("not-in-the-strip.png");
		assert.equal(lightboxSnapshot()?.index, 1, "a path outside the strip is ignored");
		// Closed: stepping and showing do nothing (no state to change).
		closeLightbox();
		stepLightbox(1);
		showLightbox("a.png");
		assert.equal(lightboxSnapshot(), undefined);
	});
});

test("a single image: the state has one file, and stepping stays on it (no strip, no counter)", () => {
	clean(() => {
		openLightbox("scout", "a.png");
		stepLightbox(1);
		stepLightbox(-1);
		assert.deepEqual(lightboxSnapshot(), { slug: "scout", files: ["a.png"], index: 0 });
	});
});

test("openFileOrLightbox: a picture goes to the lightbox, every other file to the injected new-tab opener", () => {
	clean(() => {
		const opened: string[] = [];
		openFileOrLightbox("scout", "shot.png", ["shot.png", "notes.md"], (path) => opened.push(path));
		assert.equal(opened.length, 0, "an image opens in the app");
		assert.deepEqual(lightboxSnapshot(), { slug: "scout", files: ["shot.png"], index: 0 });
		closeLightbox();
		openFileOrLightbox("scout", "notes.md", ["shot.png", "notes.md"], (path) => opened.push(path));
		assert.deepEqual([...opened], ["notes.md"]);
		assert.equal(lightboxSnapshot(), undefined);
	});
});

// ───────────────────────────── markup mode (slice 10) ─────────────────────────────

test("naturalPoint: a pointer maps from the fitted box into the image's own pixels, and clamps at its edge", () => {
	const natural = { width: 1000, height: 500 };
	// The picture is drawn at half size, 200px in from the left: the box's top-left is the image's own (0, 0).
	const box = { left: 200, top: 100, width: 500, height: 250 };
	assert.deepEqual(naturalPoint({ x: 200, y: 100 }, box, natural), { x: 0, y: 0 });
	assert.deepEqual(naturalPoint({ x: 700, y: 350 }, box, natural), { x: 1000, y: 500 });
	assert.deepEqual(naturalPoint({ x: 450, y: 225 }, box, natural), { x: 500, y: 250 });
	// A drag that leaves the box still marks the edge (a stroke is never off the picture).
	assert.deepEqual(naturalPoint({ x: -90, y: 900 }, box, natural), { x: 0, y: 500 });
	// No box yet (the picture has not been laid out), or a picture with no size: no point.
	assert.equal(
		naturalPoint({ x: 10, y: 10 }, { left: 0, top: 0, width: 0, height: 0 }, natural),
		undefined,
	);
	assert.equal(naturalPoint({ x: 10, y: 10 }, box, { width: 0, height: 0 }), undefined);
	// A portrait fit is mapped on both axes independently (the box keeps the picture's aspect).
	assert.deepEqual(
		naturalPoint(
			{ x: 50, y: 50 },
			{ left: 0, top: 0, width: 100, height: 400 },
			{ width: 200, height: 800 },
		),
		{ x: 100, y: 100 },
	);
});

test("strokes: a stroke is started, extended and ended; the pen travels with it (colour and width at the moment it began)", () => {
	let state = beginMarkup("a.png");
	assert.deepEqual(allStrokes(state), []);
	state = choosePen(state, { colour: "red", width: 2 });
	assert.equal(penWidth(state), MARKUP_WIDTHS[2]);
	state = startStroke(state, { x: 1, y: 2 }, "red");
	assert.deepEqual(allStrokes(state), [
		{ color: "red", width: MARKUP_WIDTHS[2], points: [{ x: 1, y: 2 }] },
	]);
	state = extendStroke(state, { x: 3, y: 4 });
	state = extendStroke(state, { x: 3, y: 4 }); // a repeated point is not worth a segment
	assert.deepEqual(allStrokes(state)[0]?.points, [
		{ x: 1, y: 2 },
		{ x: 3, y: 4 },
	]);
	// The pen may change mid-drawing: the stroke keeps the one it started with.
	state = choosePen(state, { colour: "white", width: 0 });
	state = endStroke(state);
	assert.deepEqual(
		state.strokes.map((one) => [one.color, one.width]),
		[["red", MARKUP_WIDTHS[2]]],
	);
	assert.equal(state.drawing, undefined);
	// A single tap is a stroke too (it paints a dot).
	const dot = endStroke(startStroke(beginMarkup("a.png"), { x: 5, y: 5 }, "black"));
	assert.deepEqual(dot.strokes[0]?.points, [{ x: 5, y: 5 }]);
	// Ending without a stroke in progress changes nothing.
	assert.equal(endStroke(beginMarkup("a.png")).strokes.length, 0);
});

test("undo and clear: undo takes the last stroke (or the one under the finger), clear takes them all and keeps the pen", () => {
	let state = beginMarkup("a.png");
	for (const x of [1, 2, 3]) state = endStroke(startStroke(state, { x, y: 0 }, "black"));
	assert.equal(state.strokes.length, 3);
	state = undoStroke(state);
	assert.deepEqual(
		state.strokes.map((one) => one.points[0]?.x),
		[1, 2],
	);
	state = undoStroke(state);
	state = undoStroke(state);
	assert.equal(state.strokes.length, 0);
	// Undo on an empty picture changes nothing at all (the same object: no repaint).
	assert.equal(undoStroke(state), state);

	// The stroke in progress is undone first, and the finished ones stay.
	state = endStroke(startStroke(state, { x: 9, y: 9 }, "red"));
	state = startStroke(state, { x: 8, y: 8 }, "black");
	const undone = undoStroke(state);
	assert.equal(undone.drawing, undefined);
	assert.equal(undone.strokes.length, 1, "the finished stroke is untouched");

	// Clear drops everything, in progress or not, and the pen (colour and width) stays as the user set it.
	const painted = choosePen(state, { colour: "white", width: 1 });
	const cleared = clearStrokes(painted);
	assert.deepEqual(cleared.strokes, []);
	assert.equal(cleared.drawing, undefined);
	assert.equal(cleared.colour, "white");
	assert.equal(cleared.width, 1);
	assert.equal(clearStrokes(cleared), cleared, "clearing an empty picture changes nothing");
});

test("choosePen: an unknown width index is ignored, a known one and a colour are taken", () => {
	const state = choosePen(beginMarkup("a.png"), { colour: "red", width: 1 });
	assert.equal(state.colour, "red");
	assert.equal(state.width, 1);
	assert.equal(choosePen(state, { width: 99 }).width, 1, "out of range: unchanged");
	assert.equal(choosePen(state, { width: -1 }).width, 1);
	assert.equal(choosePen(state, { colour: "white" }).colour, "white");
	assert.equal(choosePen(state, {}).colour, state.colour);
	assert.equal(MARKUP_COLOURS.length, 4);
	assert.equal(MARKUP_WIDTHS.length, 3);
});

test("annotatedName: the display name with ' annotated' before its extension; a name with no extension keeps it whole", () => {
	assert.equal(annotatedName("shot.png"), "shot annotated.png");
	assert.equal(
		annotatedName("Screenshot 2026-11-19 at 10.15.png"),
		"Screenshot 2026-11-19 at 10.15 annotated.png",
	);
	// The copy is always a PNG (the composed bytes are), whatever the original was.
	assert.equal(annotatedName("report.final.jpg"), "report.final annotated.png");
	assert.equal(annotatedName("no-extension"), "no-extension annotated.png");
	assert.equal(annotatedName(".png"), ".png annotated.png", "a dot-name has no extension to split");
	// The save stamp is already off the name the caller passes (displayName), so the copy is not stamped twice.
	assert.equal(annotatedName(displayName("20261118-093015-ab12-shot.png")), "shot annotated.png");
});

test("canSave / the Save guard: nothing to save without a stroke, and one upload only while it runs", () => {
	const empty = beginMarkup("a.png");
	assert.equal(canSave(empty), false, "an untouched picture has nothing to save");
	const painted = endStroke(startStroke(empty, { x: 1, y: 1 }, "black"));
	assert.equal(canSave(painted), true);
	const saving = beginSave(painted);
	assert.equal(saving.saving, true);
	assert.equal(canSave(saving), false, "a second click is ignored: no double upload");
	assert.deepEqual(saving.strokes, painted.strokes, "the strokes stay while it uploads");
	// A failure says why, stops the busy state and KEEPS every stroke (a retry draws on what is there).
	const failed = saveFailed(saving, "HTTP 500");
	assert.equal(failed.saving, false);
	assert.equal(failed.error, "HTTP 500");
	assert.deepEqual(failed.strokes, painted.strokes);
	assert.equal(canSave(failed), true);
	// A picture with only the stroke in progress still counts as painted.
	assert.equal(canSave(startStroke(empty, { x: 2, y: 2 }, "black")), true);
});

test("a saved copy goes to the FRONT of the strip and is shown; a copy already in the strip is moved there, never doubled", () => {
	clean(() => {
		openLightbox("scout", "a.png", ["a.png", "b.png"]);
		assert.deepEqual(lightboxSnapshot(), { slug: "scout", files: ["a.png", "b.png"], index: 0 });
		addSavedImage("scout", "uploads/20261118-000000-ab12-a annotated.png");
		assert.deepEqual(
			lightboxSnapshot(),
			{
				slug: "scout",
				files: ["uploads/20261118-000000-ab12-a annotated.png", "a.png", "b.png"],
				index: 0,
			},
			"prepended and selected: the counter says 1 / 3",
		);
		// The poll can list the same copy: it is moved to the front, once.
		addSavedImage("scout", "b.png");
		assert.deepEqual(lightboxSnapshot()?.files, [
			"b.png",
			"uploads/20261118-000000-ab12-a annotated.png",
			"a.png",
		]);
		assert.equal(lightboxSnapshot()?.index, 0);
		// Another bot's lightbox, or a closed one: nothing to add to.
		closeLightbox();
		addSavedImage("scout", "c.png");
		assert.equal(lightboxSnapshot(), undefined);
		openLightbox("scout", "a.png");
		addSavedImage("pi", "elsewhere.png");
		assert.deepEqual(
			lightboxSnapshot()?.files,
			["a.png"],
			"another bot's copy is not this strip's",
		);
	});
});

test("paintOverlay: the strokes are scaled to the fitted box and the backing store follows the device pixel ratio", () => {
	const calls: string[] = [];
	const context = {
		clearRect: () => calls.push("clear"),
		drawImage: () => calls.push("draw"),
		beginPath: () => calls.push("begin"),
		moveTo: (x: number, y: number) => calls.push(`move ${x},${y}`),
		lineTo: (x: number, y: number) => calls.push(`line ${x},${y}`),
		arc: () => calls.push("arc"),
		fill: () => calls.push("fill"),
		stroke: () => calls.push("stroke"),
		lineWidth: 0,
		lineCap: "butt",
		lineJoin: "miter",
		strokeStyle: "",
		fillStyle: "",
	};
	const canvas = { width: 0, height: 0, getContext: () => context, toBlob: () => {} };
	const ink = (colour: string) => `ink-${colour}`;
	// A 500×250 natural picture drawn at 250×125 CSS pixels on a 2× screen.
	let state = startStroke(beginMarkup("a.png"), { x: 100, y: 50 }, "red");
	state = extendStroke(state, { x: 300, y: 150 });
	state = endStroke(state);
	paintOverlay(canvas, state, { width: 500, height: 250 }, { width: 250, height: 125 }, 2, ink);
	// box/natural × dpr = 250/500 × 2 = 1: the picture is shown at half size on a 2× screen, so one natural pixel is one
	// device pixel. A stroke drawn at natural (100,50) therefore lands at device (100,50).
	assert.ok(calls.includes("move 100,50"), `the first point scaled: ${calls.join(" | ")}`);
	assert.ok(calls.includes("line 300,150"), "the second point too");
	assert.equal(canvas.width, 500, "the backing store is the box in device pixels");
	assert.equal(canvas.height, 250);
	assert.equal(context.strokeStyle, "ink-red", "the pen colour is resolved to ink");
	assert.equal(context.lineWidth, MARKUP_WIDTHS[0], "the stroke keeps its natural width, scaled");
	assert.equal(calls[0], "clear", "the overlay is cleared before it is repainted");
});

test("paintOverlay: a single tap paints a dot; a box with no size paints nothing", () => {
	const calls: string[] = [];
	const context = {
		clearRect: () => calls.push("clear"),
		drawImage: () => {},
		beginPath: () => calls.push("begin"),
		moveTo: () => calls.push("move"),
		lineTo: () => calls.push("line"),
		arc: (x: number, y: number, r: number) => calls.push(`arc ${x},${y} r${r}`),
		fill: () => calls.push("fill"),
		stroke: () => calls.push("stroke"),
		lineWidth: 0,
		lineCap: "butt",
		lineJoin: "miter",
		strokeStyle: "",
		fillStyle: "",
	};
	const canvas = { width: 0, height: 0, getContext: () => context, toBlob: () => {} };
	const dot = endStroke(startStroke(beginMarkup("a.png"), { x: 10, y: 10 }, "black"));
	paintOverlay(canvas, dot, { width: 100, height: 100 }, { width: 100, height: 100 }, 1, (c) => c);
	assert.ok(
		calls.some((call) => call.startsWith("arc 10,10")),
		"a tap is a dot",
	);
	assert.ok(calls.includes("fill"));
	assert.ok(!calls.includes("stroke"), "nothing to join for one point");
	// The picture has not been laid out: the overlay is emptied and left blank.
	const sized = canvas.width;
	calls.length = 0;
	paintOverlay(canvas, dot, { width: 100, height: 100 }, { width: 0, height: 0 }, 1, (c) => c);
	assert.deepEqual(calls, ["clear"]);
	assert.ok(sized > 0);
});

test("composeMarkup: the original and its strokes go onto an offscreen canvas at NATURAL size, and the PNG comes back", async () => {
	const drawn: string[] = [];
	const composed: { width: number; height: number }[] = [];
	const context = {
		clearRect: () => drawn.push("clear"),
		drawImage: (_image: unknown, dx: number, dy: number, w: number, h: number) =>
			drawn.push(`image ${dx},${dy} ${w}x${h}`),
		beginPath: () => drawn.push("begin"),
		moveTo: (x: number, y: number) => drawn.push(`move ${x},${y}`),
		lineTo: (x: number, y: number) => drawn.push(`line ${x},${y}`),
		arc: () => drawn.push("arc"),
		fill: () => drawn.push("fill"),
		stroke: () => drawn.push("stroke"),
		lineWidth: 0,
		lineCap: "butt",
		lineJoin: "miter",
		strokeStyle: "",
		fillStyle: "",
	};
	const png = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => context,
		toBlob: (callback: (blob: Blob | null) => void, type?: string) => {
			drawn.push(`toBlob ${type}`);
			callback(png);
		},
	};
	let state = endStroke(startStroke(beginMarkup("a.png"), { x: 40, y: 20 }, "accent"));
	state = extendStroke(startStroke(state, { x: 40, y: 20 }, "accent"), { x: 80, y: 60 });
	state = endStroke(state);
	const blob = await composeMarkup("/api/x", state, {
		load: async () => ({ width: 1600, height: 900, drawable: {} }),
		canvasOf: (width, height) => {
			composed.push({ width, height });
			return canvas;
		},
		ink: (colour) => `ink-${colour}`,
	});
	assert.equal(blob, png);
	assert.deepEqual(
		composed,
		[{ width: 1600, height: 900 }],
		"the offscreen canvas is the image's own size",
	);
	assert.match(
		drawn[1] ?? "",
		/^image 0,0 1600x900$/,
		"the original is drawn first, at natural size",
	);
	// The strokes are painted at scale 1 (they are already natural pixels) and their colour becomes ink.
	assert.ok(drawn.includes("move 40,20"), drawn.join(" | "));
	assert.ok(drawn.includes("line 80,60"));
	assert.equal(context.strokeStyle, "ink-accent");
	assert.ok(drawn.includes("toBlob image/png"), "the bytes are a PNG");
});

test("inkOf: the four pens read their tokens; the bot's colour falls back when the token is missing", () => {
	const tokens: Record<string, string> = {
		"--markup-black": "#111",
		"--markup-white": "#fff",
		"--markup-red": "#f00",
		"--accent": "#0a0",
	};
	assert.equal(
		inkOf("black", (t) => tokens[t] ?? ""),
		"#111",
	);
	assert.equal(
		inkOf("white", (t) => tokens[t] ?? ""),
		"#fff",
	);
	assert.equal(
		inkOf("red", (t) => tokens[t] ?? ""),
		"#f00",
	);
	assert.equal(
		inkOf("accent", (t) => tokens[t] ?? ""),
		"#0a0",
	);
	// No `--accent` (a group chat has no tinted bubbles): the derived disc's colour stands in.
	assert.equal(
		inkOf("accent", (t) => (t === "--accent" ? "" : (tokens[t] ?? "") || "#av")),
		"#av",
	);
	assert.equal(
		inkOf("black", () => ""),
		"#141312",
		"a token that does not read still paints something",
	);
});

test("the Save guard is a real gate: while one upload runs, a second click cannot start another", async () => {
	// The guard is `canSave`: nothing to save with no stroke, and never while `saving`. That is what stops a double click
	// from uploading the same picture twice (Markup.tsx asks it before composing anything).
	let state = endStroke(startStroke(beginMarkup("a.png"), { x: 1, y: 1 }, "black"));
	const uploads: string[] = [];
	const save = async (current: typeof state): Promise<void> => {
		if (!canSave(current)) return;
		state = beginSave(current);
		uploads.push("upload");
	};
	// Two clicks in the same tick, before the first has settled: the second sees `saving` and returns.
	await Promise.all([save(state), Promise.resolve().then(() => save(state))]);
	assert.deepEqual(uploads, ["upload"], "one upload only");
	assert.equal(state.saving, true);
	// After a failure the button works again (the strokes were kept).
	state = saveFailed(state, "HTTP 500");
	await save(state);
	assert.deepEqual(uploads, ["upload", "upload"], "a retry is a new attempt");
});

// ───────────────────────────── the overlay, server-rendered ─────────────────────────────

const entry = `
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { Composer } from "./web/src/Composer.tsx";
import { AttachmentChips } from "./web/src/Timeline.tsx";
import { Lightbox } from "./web/src/lightbox.tsx";
import { closeLightbox, openLightbox } from "./web/src/lightbox-state.ts";

const noop = () => {};
export function renderClosed() {
	return renderToString(createElement(Lightbox));
}
export function renderOpen(slug, path, files) {
	closeLightbox();
	openLightbox(slug, path, files);
	const html = renderToString(createElement(Lightbox));
	closeLightbox();
	return html;
}
export function renderChips(slug, attachments) {
	return renderToString(createElement(AttachmentChips, { slug, attachments }));
}
export function renderComposer(extra) {
	const props = {
		botName: "Scout", busy: false, text: "", onText: noop, inputRef: { current: null },
		onUnauthorized: noop, onOpenSites: noop, onQuote: noop, slug: "scout", ...extra,
	};
	return renderToString(createElement(Composer, props));
}
export { noop };
`;

type Ssr = {
	renderClosed(): string;
	renderOpen(slug: string, path: string, files: string[]): string;
	renderChips(slug: string, attachments: { path: string; name: string; size: number }[]): string;
	renderComposer(extra: Record<string, unknown>): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-lightbox-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "lightbox-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const strip = (html: string): string => html.replaceAll("<!-- -->", "");

test("SSR: closed, the overlay renders nothing at all (a server render of the app has no lightbox in it)", async () => {
	await withSsr((ssr) => {
		assert.equal(ssr.renderClosed(), "");
	});
});

test("SSR (open): the image of the file route, the display name in a pill, Download, × and the dark scrim", async () => {
	await withSsr((ssr) => {
		const html = strip(ssr.renderOpen("scout", "uploads/20261118-093015-ab12-shot.png", []));
		assert.match(
			html,
			/<div class="lightbox-backdrop" role="dialog" aria-modal="true" aria-labelledby="lightbox-name">/,
		);
		// The name: the save stamp stripped, as everywhere in the UI (attachments.ts displayName).
		assert.match(
			html,
			/<span class="lightbox-name" id="lightbox-name">shot\.png<\/span>/,
			"the display name, not the stored one",
		);
		// Download: an <a download> to the file route, and the × beside it.
		assert.ok(
			html.includes(
				`<a class="lightbox-download" href="${libraryFileUrl("scout", "uploads/20261118-093015-ab12-shot.png")}" download="">Download</a>`,
			),
			"Download points at the bytes",
		);
		assert.match(
			html,
			/<button type="button" class="ghost icon-btn lightbox-close"><svg class="icon"[^>]*>.*<\/svg><span class="sr-only">Close<\/span><\/button>/,
		);
		// The picture itself: the file route, its accessible name the display name, and no crop in the CSS.
		assert.ok(
			html.includes(
				`<img class="lightbox-img" src="${libraryFileUrl("scout", "uploads/20261118-093015-ab12-shot.png")}" alt="shot.png"/>`,
			),
		);
		// One image: no strip and no counter.
		assert.doesNotMatch(
			html,
			/lightbox-strip|lightbox-thumb|lightbox-count|Previous image|Next image/,
		);
	});
});

test("SSR (open): several images get the filmstrip — a thumbnail each (the current one marked), ‹ › and '2 / 3'", async () => {
	await withSsr((ssr) => {
		const html = strip(ssr.renderOpen("scout", "b.jpg", ["a.png", "b.jpg", "c.webp"]));
		assert.match(html, /class="lightbox-strip"/);
		assert.equal(
			[...html.matchAll(/<button type="button" class="lightbox-thumb"/g)].length,
			3,
			"a thumbnail per image",
		);
		// The current thumbnail is the one the strip is on.
		assert.equal([...html.matchAll(/aria-current="true"/g)].length, 1);
		assert.match(
			html,
			/aria-current="true" aria-label="b\.jpg"><img src="\/api\/bots\/scout\/library\/file\?path=b\.jpg" alt=""\/>/,
		);
		assert.match(html, /aria-label="Previous image"><span aria-hidden="true">‹<\/span>/);
		assert.match(html, /aria-label="Next image"><span aria-hidden="true">›<\/span>/);
		assert.match(html, /<span class="lightbox-count">2 \/ 3<\/span>/);
		// The pill and the link follow the current file, not the first one.
		assert.match(html, /id="lightbox-name">b\.jpg</);
		assert.ok(html.includes(`href="${libraryFileUrl("scout", "b.jpg")}" download=""`));
		assert.ok(html.includes(`class="lightbox-img" src="${libraryFileUrl("scout", "b.jpg")}"`));
	});
});

test("SSR: an image attachment is an inline button opening the lightbox; a non-image chip keeps its route and its new tab", async () => {
	await withSsr((ssr) => {
		const one = strip(
			ssr.renderChips("scout", [
				{ path: "uploads/20261118-093015-ab12-shot.png", name: "shot.png", size: 2048 },
			]),
		);
		const imgUrl = libraryFileUrl("scout", "uploads/20261118-093015-ab12-shot.png");
		assert.match(
			one,
			/<div class="attach-media single"><button type="button" class="attach-image-btn" title="shot\.png" aria-label="Open shot\.png">/,
		);
		assert.ok(
			one.includes(`<img class="attach-image" src="${imgUrl}" alt="shot.png" loading="lazy"/>`),
		);
		assert.doesNotMatch(
			one,
			/href=|target="_blank"/,
			"no navigation: the lightbox opens in the app",
		);

		const other = strip(
			ssr.renderChips("scout", [
				{ path: "uploads/20261118-093015-ab12-report.pdf", name: "report.pdf", size: 512 },
			]),
		);
		assert.match(other, /<div class="attach-bubble-chips"><a class="attach-chip link-chip" href=/);
		assert.ok(
			other.includes(
				`href="${libraryFileUrl("scout", "uploads/20261118-093015-ab12-report.pdf")}"`,
			),
		);
		assert.match(other, /target="_blank" rel="noopener noreferrer"/);
	});
});

// ───────────────────────────── the composer while the lightbox is open ─────────────────────────────

test("lightboxForChat: a chat sees only its own bot's lightbox", () => {
	const shot: LightboxState = { slug: "scout", files: ["a.png"], index: 0 };
	assert.equal(lightboxForChat(shot, "scout"), shot, "the same object: the overlay's state");
	assert.equal(lightboxForChat(shot, "pi"), undefined);
	assert.equal(lightboxForChat(shot, undefined), undefined);
	assert.equal(lightboxForChat(undefined, "scout"), undefined);
});

test("lightboxPlaceholder: 'Message about \"<display name>\"' for the open image of THIS chat; nothing when closed, for another bot, or in a group", () => {
	clean(() => {
		const shot = { slug: "scout", files: ["uploads/20261118-093015-ab12-shot.png"], index: 0 };
		assert.equal(
			lightboxPlaceholder(undefined, "scout"),
			undefined,
			"closed: the ordinary placeholder",
		);
		assert.equal(
			lightboxPlaceholder(shot, "scout"),
			'Message about "shot.png"',
			"the display name, stamp stripped",
		);
		assert.equal(
			lightboxPlaceholder({ ...shot, files: ["a.png", "b.png"], index: 1 }, "scout"),
			'Message about "b.png"',
			"the image on screen, not the first of the strip",
		);
		assert.equal(
			lightboxPlaceholder(shot, "pi"),
			undefined,
			"another bot's lightbox says nothing here (one chat is on screen)",
		);
		assert.equal(
			lightboxPlaceholder(shot, undefined),
			undefined,
			"a group chat has no lightbox, and its own placeholder stays",
		);
	});
});

test("SSR: the composer's field says 'Message about \"shot.png\"' while the lightbox is open, and its ordinary words while it is closed", async () => {
	await withSsr((ssr) => {
		const lightbox = { name: "shot.png", attach: async () => undefined };
		const open = ssr.renderComposer({ lightbox });
		assert.match(open, /placeholder="Message about &quot;shot\.png&quot;"/);
		const closed = ssr.renderComposer({});
		assert.match(closed, /placeholder="Message Scout"/);
		assert.doesNotMatch(closed, /Message about/);
		// A group chat's own placeholder wins: it never has a lightbox to talk about.
		const group = ssr.renderComposer({
			slug: undefined,
			botName: "the group",
			placeholder: "Message the group",
			lightbox,
		});
		assert.match(group, /placeholder="Message the group"/);
	});
});

test("attachmentForLightbox: the open image rides along as itself, wherever it lives; closed attaches nothing", () => {
	const inUploads = { slug: "scout", files: ["uploads/shot.png"], index: 0 };
	assert.equal(attachmentForLightbox(inUploads), "uploads/shot.png");
	// A file elsewhere in the workspace is attached by its own path — the server takes any contained file now, no copy.
	const elsewhere = { slug: "scout", files: ["site/img/logo.png", "uploads/b.png"], index: 0 };
	assert.equal(attachmentForLightbox(elsewhere), "site/img/logo.png");
	assert.equal(
		attachmentForLightbox({
			slug: "scout",
			files: ["site/img/logo.png", "uploads/b.png"],
			index: 1,
		}),
		"uploads/b.png",
	);
	assert.equal(attachmentForLightbox(undefined), undefined, "closed: nothing attached");
});

test("wiring (composer): the open image rides along on Send; the guard, the quote and the chips are untouched", () => {
	const composer = source("Composer.tsx");
	// The image joins the uploaded paths, before the send, after the chips.
	assert.match(
		composer,
		/paths = outcome\.paths;\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*const fromLightbox = await props\.lightbox\?\.attach\(\);\s*if \(fromLightbox !== undefined\) paths = \[\.\.\.paths, fromLightbox\];/,
	);
	// The paths go to the api's attachments field, exactly as a picked file's do (one call, one array).
	assert.match(composer, /api\.send\(props\.slug, body, id, mode, answering\?\.id, paths\)/);
	// A failed send keeps the lightbox open (`went` guards the close): Esc / × are the only ways out without sending.
	assert.match(
		composer,
		/const went = await run\(sent\);\s*if \(went\) \{\s*\/\/[^\n]*\n\s*props\.onLightboxSent\?\.\(\);/,
	);
	// An image may be the whole message (no words): Send enables and submits on it.
	assert.match(composer, /!typed && chips\.length === 0 && !props\.lightbox/);
	// The slash guard still runs first and returns before any upload: a "/" message never sends, image or not.
	const submit = composer.slice(
		composer.indexOf("const submit = async"),
		composer.indexOf("const openPicker"),
	);
	assert.ok(
		submit.indexOf("if (!guard.send)") < submit.indexOf("uploadChips"),
		"the guard refuses before anything is uploaded",
	);
	assert.match(
		submit,
		/composeWithQuote\(typed, quote\?\.text\)/,
		"the quote still rides in the body",
	);
	assert.match(submit, /const outcome = await uploadChips\(/, "the picked chips still go up first");
});

test("wiring (Chat): the composer gets the lightbox, the send closes it, and a group chat has none of it", () => {
	const chat = source("Chat.tsx");
	assert.match(chat, /lightboxName,\s*lightboxPlaceholder,\s*lightboxSnapshot,/);
	assert.match(chat, /const lightboxState = lightboxForChat\(/);
	// The composer's props: the words for the field, and the open image by its own path (the server takes any
	// contained workspace file — no copy into uploads/).
	assert.match(chat, /name: lightboxName\(lightboxState\)/);
	assert.match(chat, /attach: \(\) => Promise\.resolve\(attachmentForLightbox\(lightboxState\)\)/);
	assert.match(
		chat,
		/lightbox=\{lightboxForComposer\}\s*onLightboxSent=\{lightboxState && closeLightbox\}/,
	);
	// A group chat's column has no lightbox and no chips: nothing there can open one.
	const roomChat = source("RoomChat.tsx");
	assert.doesNotMatch(roomChat, /Lightbox|lightbox/, "a group chat never mounts one");
	assert.doesNotMatch(roomChat, /TurnView|AttachmentChips/, "and its messages carry no file chips");
});

test("SSR: markup mode is unreachable at a server render — the closed overlay is empty and an open one has no canvas", async () => {
	await withSsr((ssr) => {
		assert.equal(ssr.renderClosed(), "");
		const open = strip(ssr.renderOpen("scout", "a.png", ["a.png"]));
		// The button is there (a client click enters the mode), but nothing canvas-related is drawn until then.
		assert.match(open, /class="lightbox-markup"/);
		assert.doesNotMatch(open, /markup-canvas|markup-tools|markup-pen|<canvas/);
	});
	// Neither module touches window or a canvas at module scope: they are only reached from a pointer or an effect.
	assert.doesNotMatch(
		source("markup.ts"),
		/\bwindow\.|\bdocument\.|getContext|createElement/,
		"markup.ts is the pure half",
	);
	for (const name of ["markup-image.ts", "markup-image-browser.ts", "Markup.tsx"]) {
		assert.doesNotMatch(
			source(name),
			/^(?:export )?(?:const|let|var) [^=]*=[^;]*\b(?:window|document)\./m,
			`${name}: nothing at module scope`,
		);
	}
	assert.match(
		source("markup-image-browser.ts"),
		/if \(typeof document === "undefined"\) return "";/,
		"the ink reader says so when there is no document",
	);
	assert.match(
		source("Markup.tsx"),
		/typeof window === "undefined" \? 1 : window\.devicePixelRatio \|\| 1/,
		"and the paint guards the device pixel ratio",
	);
});

test("wiring (markup): the canvas is laid over the picture's box, the pointer is captured, and the toolbar is the contract's", () => {
	const markup = source("Markup.tsx");
	// The picture and the canvas share one positioned box: the canvas fills it exactly.
	assert.match(markup, /<div className="markup-box" ref=\{box\}>/);
	assert.match(markup, /<canvas\s+className="markup-canvas"/);
	assert.match(css, /\.markup-box \{[^}]*position: relative;/);
	assert.match(
		css,
		/\.markup-canvas \{[^}]*position: absolute;[^}]*inset: 0;[^}]*width: 100%;[^}]*height: 100%;/,
	);
	assert.match(
		css,
		/\.markup-canvas \{[^}]*touch-action: none;/,
		"a finger draws instead of scrolling",
	);
	// Pointer capture, so a drag that leaves the picture still draws to the very end.
	assert.match(markup, /event\.currentTarget\.setPointerCapture\(event\.pointerId\)/);
	assert.match(markup, /releasePointerCapture\(event\.pointerId\)/);
	assert.match(markup, /onPointerDown=\{down\}/);
	assert.match(markup, /onPointerMove=\{move\}/);
	assert.match(markup, /onPointerUp=\{up\}/);
	// The points are natural pixels, from the picture's own box.
	assert.match(
		markup,
		/pointerPoint\(event\.clientX, event\.clientY, area\.getBoundingClientRect\(\), natural\)/,
	);
	// Ctrl/⌘+Z undoes in markup mode (and only then: the listener is this component's).
	assert.match(
		markup,
		/\(event\.metaKey \|\| event\.ctrlKey\) && !event\.altKey && event\.key\.toLowerCase\(\) === "z"/,
	);
	assert.match(
		markup,
		/event\.preventDefault\(\);\s*setState\(\(current\) => undoStroke\(current\)\);/,
	);
	// Esc leaves the mode, stopped there so neither the lightbox nor the info pane closes.
	assert.match(
		markup,
		/if \(event\.key === "Escape"\) \{\s*\/\/[^\n]*\n\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*onDone\(\);/,
	);
	// The four pens and the three widths are real buttons, the active one marked for a screen reader.
	assert.match(markup, /\{MARKUP_COLOURS\.map\(\(colour\) => \(/);
	assert.match(markup, /aria-pressed=\{state\.colour === colour\}/);
	assert.match(markup, /\{MARKUP_WIDTH_LABELS\.map\(\(label, width\) => \(/);
	assert.match(markup, /aria-pressed=\{state\.width === width\}/);
	for (const control of ["markup-undo", "markup-clear", "markup-cancel", "markup-save"]) {
		assert.ok(markup.includes(control), control);
	}
	// Save: composed at natural size, uploaded as the annotated name, then shown as the new first picture.
	assert.match(markup, /composeMarkup\(url, strokes, \{ load: loadImage, canvasOf, ink \}\)/);
	assert.match(
		markup,
		/new File\(\[bytes\], annotatedName\(displayName\(splitPath\(props\.path\)\.name\)\), \{\s*type: "image\/png",\s*\}\)/,
	);
	assert.match(markup, /const saved = await api\.upload\(\s*slug,\s*new File/);
	assert.match(markup, /onSaved\(saved\.path\);/);
	// The busy guard and the kept strokes on a failure.
	assert.match(markup, /if \(!canSave\(state\)\) return;/, "one upload at a time");
	assert.match(
		markup,
		/setState\(\(current\) =>\s*saveFailed\(current, cause instanceof Error \? cause\.message : String\(cause\)\),/,
	);
	assert.match(markup, /\{state\.saving \? (?:tr\()?"Saving…"\)? : (?:tr\()?"Save"\)?\}/);
});

test("wiring (lightbox): Mark up sits before Download in the top-right group, and the stage hands the picture to markup mode", () => {
	const lightbox = source("lightbox.tsx");
	const actions = lightbox.slice(
		lightbox.indexOf('<div className="lightbox-actions">'),
		lightbox.indexOf('className="ghost icon-btn lightbox-close"'),
	);
	assert.ok(actions.includes("lightbox-markup"), "the button is in the group");
	assert.ok(
		actions.indexOf("lightbox-markup") < actions.indexOf("lightbox-download"),
		"before Download",
	);
	assert.match(actions, /Mark up/);
	assert.match(lightbox, /import \{ useNaturalSize \} from "\.\/useNaturalSize\.ts";/);
	assert.match(
		lightbox,
		/const Markup = lazy\(\(\) => import\("\.\/Markup\.tsx"\)\.then\(\(m\) => \(\{ default: m\.Markup \}\)\)\);/,
	);
	assert.match(lightbox, /markup \? \(\s*\/\/[^\n]*\n\s*<Suspense fallback=\{null\}>\s*<Markup/);
	assert.match(lightbox, /onSaved=\{\(saved\) => addSavedImage\(state\.slug, saved\)\}/);
	assert.match(lightbox, /onDone=\{\(\) => setMarkup\(false\)\}/);
	// Leaving the mode is not leaving the viewer; moving to another item drops markup, zoom, and video error state.
	assert.match(lightbox, /const \[markup, setMarkup\] = useState\(false\);/);
	assert.match(
		lightbox,
		/useEffect\(\(\) => \{\s*setMarkup\(false\);\s*setZoomIndex\(0\);\s*setVideoFailed\(false\);\s*\}, \[path\]\);/,
	);
	// The lightbox's own Esc stands down while markup mode is on (both the overlay's and the document's handler).
	assert.match(lightbox, /if \(!markup\) closeLightbox\(\);/);
	assert.match(
		lightbox,
		/if \(event\.key !== "Escape" \|\| event\.defaultPrevented \|\| markup\) return;/,
	);
});

// ───────────────────────────── wiring ─────────────────────────────

test("wiring: the chat column mounts the one lightbox inside its own box (never the page); its Esc is stopped there", () => {
	// SCOPE (the user's second Grok screenshot): the overlay fills the chat column, not the viewport. App mounts nothing.
	const app = source("App.tsx");
	assert.doesNotMatch(app, /Lightbox/, "the app-level mount is gone: the chat renders it");
	const chat = source("Chat.tsx");
	assert.match(chat, /import\("\.\/lightbox\.tsx"\)\.then\(\(mod\) => mod\.LightboxDialog\)/);
	assert.equal(
		[...chat.matchAll(/<LightboxDialog\b[\s\S]*?state=\{lightboxState\}[\s\S]*?\/>/g)].length,
		1,
		"one lazy lightbox, mounted by the chat when open",
	);
	// Inside the positioned wrapper around the transcript — which is what makes `position: absolute` mean "the chat area".
	const wrap = chat.slice(
		chat.indexOf('<div className="transcript-wrap">'),
		chat.indexOf('<div className="dock">'),
	);
	assert.ok(wrap.length > 0, "a wrapper around the transcript");
	assert.match(wrap, /<div\s+className="transcript"/, "the scroll area lives in it");
	assert.match(
		wrap,
		/<LightboxDialog\s+key=\{`\$\{lightboxState\.slug\}\\n\$\{lightboxState\.files\.join\("\\n"\)\}`\}\s+state=\{lightboxState\}\s*\/>/,
		"and the overlay is its child, keyed by slug and file set",
	);
	// The wrapper is positioned and does not scroll: the overlay covers the visible box and does not scroll away.
	assert.match(css, /\.transcript-wrap \{[^}]*position: relative;/);
	assert.match(css, /\.transcript-wrap \{[^}]*min-height: 0;/);
	assert.doesNotMatch(
		css.slice(css.indexOf(".transcript-wrap {"), css.indexOf(".lightbox-backdrop {")),
		/overflow/,
		"the wrapper never scrolls (the transcript inside does)",
	);
	// Its keys: Esc is prevented AND stopped (the info pane hears Esc on the document and must not close under it), ← →
	// step, Tab is trapped by the app's own rule.
	const lightbox = source("lightbox.tsx");
	assert.match(lightbox, /import \{ restoreFocus, trapTab \} from "\.\/dialog\.ts";/);
	// Esc closes it — except in markup mode, where it leaves the mode and keeps the viewer open (slice 10).
	assert.match(
		lightbox,
		/if \(event\.key === "Escape"\) \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*if \(!markup\) closeLightbox\(\);/,
	);
	assert.match(lightbox, /stepLightbox\(event\.key === "ArrowLeft" \? -1 : 1\)/);
	assert.match(lightbox, /trapTab\(event, dialog\.current\);/);
	// The focus goes to × on open and back to the opener on close, like the app's other dialogs.
	assert.match(lightbox, /close\.current\?\.focus\(\);/);
	assert.match(lightbox, /return \(\) => restoreFocus\(opener\)/);
	// Esc is heard on the document too (a click on the picture leaves the focus on the page): the pane's own document
	// listener sees `defaultPrevented`/the overlay's stopPropagation first, so the pane stays open under the lightbox.
	assert.match(
		lightbox,
		/document\.addEventListener\("keydown", onKey\);\s*return \(\) => document\.removeEventListener\("keydown", onKey\);/,
	);
	assert.match(
		lightbox,
		/if \(event\.key !== "Escape" \|\| event\.defaultPrevented \|\| markup\) return;/,
		"and the document fallback stands down in markup mode too",
	);
	// And the pane stands down anyway: the lightbox is a dialog that is not itself, so `infoPaneEscape`'s overlay check
	// refuses the key even when the focus is outside the overlay (the selector is the pane's own, info-pane.ts).
	assert.equal(
		INFO_OVERLAY_SELECTOR,
		'[role="menu"], [role="dialog"]:not(#info-pane), [role="alertdialog"], dialog[open]',
	);
	// The scrim (the overlay itself, never a child) closes it.
	assert.match(lightbox, /if \(event\.target === event\.currentTarget\) closeLightbox\(\);/);
	// The overlay is absolute inside that wrapper: the chat area only, never a full-viewport fixed scrim.
	assert.match(css, /\.lightbox-backdrop \{[^}]*position: absolute;[^}]*inset: 0;/);
	assert.doesNotMatch(
		css.slice(css.indexOf(".lightbox-backdrop {"), css.indexOf(".lightbox-top {")),
		/position: fixed/,
		"not a full-viewport overlay",
	);
	assert.match(css, /\.lightbox-backdrop \{[^}]*background: var\(--lightbox-scrim\);/);
	// The picture is fitted to the viewport in its own aspect (never cropped).
	assert.match(
		css,
		/\.lightbox-img \{[^}]*max-width: 100%;[^}]*max-height: 100%;[^}]*object-fit: contain;/,
	);
	// The thumbnails are ~48px and the current one is ringed.
	assert.match(css, /\.lightbox-thumb \{[^}]*width: 48px;[^}]*height: 48px;/);
	assert.match(css, /\.lightbox-thumb\[aria-current="true"\] \{[^}]*box-shadow: 0 0 0 2px/);
});

test("wiring: the two entry points branch on the file (a Library row, a message chip); the float card and the '…' are untouched", () => {
	const pane = source("InfoPane.tsx");
	assert.match(
		pane,
		/import \{ lightboxPreviewable, openFileOrLightbox \} from "\.\/lightbox-state\.ts";/,
	);
	// The panel's default opener: images and videos open the unified lightbox, audio opens LibraryMediaModal, doc files open LibraryDocModal, the rest go to the new tab.
	assert.match(
		pane,
		/const open =\s*props\.onOpen \?\?\s*\(\(path: string\) => \{\s*if \(lightboxPreviewable\(path\)\) props\.onDismissOverlay\?\.\(\);\s*openFileOrLightbox\(\s*slug,\s*path,\s*files\.map\(\(file\) => file\.path\),\s*\(one\) => \{\s*const found = files\.find\(\(file\) => file\.path === one\);\s*if \(found && mediaKind\(one\)\) setMediaFile\(found\);\s*else if \(found && libraryDocKind\(one\)\) setPreviewFile\(found\);\s*else if \(found && isHtmlWidgetPath\(one\)\) setWidgetFile\(found\);\s*else openLibraryFile\(slug, one\);\s*\},\s*\);\s*\}\);/,
	);
	assert.match(pane, /onClick=\{\(\) => open\(file\.path\)\}/, "the row's own click");
	assert.match(
		pane,
		/onClick=\{\(event\) => \{\s*event\.stopPropagation\(\);\s*hideCard\(\);\s*openMenu\(file, event\.currentTarget\);/,
		"the \u2026 is unchanged",
	);
	// The float card is decorative and keeps its own markup.
	assert.match(pane, /className="library-card" aria-hidden="true"/);
	// Previewable images render as inline buttons (the lightbox); every other file stays a link chip.
	const timeline = source("Timeline.tsx");
	assert.match(timeline, /import \{ openLightbox \} from "\.\/lightbox-state\.ts";/);
	assert.match(timeline, /props\.attachments\.filter\(\(file\) => filePreviewable\(file\.path\)\)/);
	assert.match(
		timeline,
		/props\.attachments\.filter\(\s*\(file\) => !filePreviewable\(file\.path\) && mediaKind\(file\.path\) !== undefined,\s*\)/,
	);
	assert.match(
		timeline,
		/props\.attachments\.filter\(\s*\(file\) => !filePreviewable\(file\.path\) && mediaKind\(file\.path\) === undefined,\s*\)/,
	);
	assert.match(timeline, /className="attach-media-expand"/);
	assert.match(
		timeline,
		/className="attach-image-btn"[\s\S]*?<img[\s\S]*?className="attach-image"/,
	);
	assert.match(
		timeline,
		/openLightbox\(\s*props\.slug,\s*file\.path,\s*props\.attachments\.map\(\(one\) => one\.path\),\s*\)/,
		"the message's own images are the strip",
	);
	assert.match(
		timeline,
		/className="attach-chip link-chip"[\s\S]*?href=\{libraryFileUrl\(props\.slug, file\.path\)\}[\s\S]*?target="_blank"[\s\S]*?rel="noopener noreferrer"/,
	);
});

test("SSR (unified media lightbox): video item renders <video>, hides Mark up/zoom, and uses icon tiles for videos in mixed strip", async () => {
	await withSsr((ssr) => {
		const videoHtml = ssr.renderOpen("scout", "demo.mp4", ["shot.png", "demo.mp4"]);
		assert.match(videoHtml, /<video class="lightbox-video"/);
		assert.doesNotMatch(videoHtml, /lightbox-markup/);
		assert.doesNotMatch(videoHtml, /lightbox-zoom/);
		assert.match(videoHtml, /class="lightbox-thumb-video"/);
		assert.match(videoHtml, /2 \/ 2/);

		const imgHtml = ssr.renderOpen("scout", "shot.png", ["shot.png", "demo.mp4"]);
		assert.match(imgHtml, /data-zoom="1"/);
		assert.match(imgHtml, /lightbox-zoom/);
		assert.match(imgHtml, /lightbox-markup/);
		assert.match(imgHtml, /class="lightbox-thumb-video"/);
	});
});

test("SSR safety: the state module and the overlay read no window at module scope; the overlay renders only when open", () => {
	const state = source("lightbox-state.ts");
	assert.doesNotMatch(state, /\bwindow\.|\bdocument\./);
	const lightbox = source("lightbox.tsx");
	assert.doesNotMatch(
		lightbox,
		/^(?:export )?(?:const|let|var) [^=]*=[^;]*\b(?:window|document)\./m,
	);
	assert.match(
		lightbox,
		/const state = useSyncExternalStore\(subscribeLightbox, lightboxSnapshot, lightboxSnapshot\);\s*if \(state === undefined\) return null;/,
	);
	// No inline styles anywhere (docs/design.md): the overlay is placed by app.css alone.
	assert.doesNotMatch(lightbox, /\bstyle=\{/);
});
