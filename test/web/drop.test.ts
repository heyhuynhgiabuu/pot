// P4-client-B (docs/grok-parity-plan.md §8 item 5): the drop-target maths (drop.ts) on boxes, no browser; the DOM side
// (sidebar-drag.ts, Sidebar.tsx, app.css) is pinned by source here and proved in a real browser by the e2e run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { BotInfo } from "../../web/src/api.ts";
import {
	DRAG_THRESHOLD,
	type DropGeometry,
	dropMove,
	dropTarget,
	indicatorOf,
	isOwnSpot,
	pastThreshold,
	type Rect,
	scrollStep,
} from "../../web/src/drop.ts";
import { layout } from "../../web/src/sidebar.ts";
import { uiCss } from "../helpers/ui-css.ts";

const bot = (slug: string, position: number, extra: Partial<BotInfo> = {}): BotInfo => ({
	slug,
	name: slug,
	role: "r",
	busy: false,
	failed: false,
	lastActivityAt: 1,
	preview: "",
	hosts: [],
	hostsSource: "global",
	sandboxed: true,
	primary: false,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	position,
	...extra,
});
// Pinned: p1 p2 p3 (tiles 76 wide, two per line of 160px); list: a b c (rows 56 high).
const bots = [
	bot("pi", 0, { primary: true }),
	bot("p1", 0, { pinned: true, pinnedAt: 1 }),
	bot("p2", 1, { pinned: true, pinnedAt: 2 }),
	bot("p3", 2, { pinned: true, pinnedAt: 3 }),
	bot("a", 3),
	bot("b", 4),
	bot("c", 5),
	bot("h", 6, { hidden: true }),
];
const shape = layout(bots);
const rect = (left: number, top: number, w: number, h: number): Rect => ({
	left,
	top,
	right: left + w,
	bottom: top + h,
});
const geometry: DropGeometry = {
	pinned: rect(0, 100, 160, 180), // two lines of tiles: 100–190 and 190–280 (ends with a gap)
	list: rect(0, 300, 160, 400), // rows 300–356, 358–414, 416–472, and the room below the last row
	boxes: new Map([
		["p1", rect(0, 100, 76, 90)],
		["p2", rect(80, 100, 76, 90)],
		["p3", rect(0, 190, 76, 90)],
		["a", rect(0, 300, 160, 56)],
		["b", rect(0, 358, 160, 56)],
		["c", rect(0, 416, 160, 56)],
	]),
};
const at = (slug: string, x: number, y: number) => dropTarget(shape, slug, x, y, geometry);

test("rows: above the middle of a row = before it, below the middle = before the next, below the last = the end of the list", () => {
	assert.deepEqual(at("c", 50, 310), { before: "a", pinned: false });
	assert.deepEqual(at("c", 50, 340), { before: "b", pinned: false });
	assert.deepEqual(at("a", 50, 440), { before: "c", pinned: false }, "upper half of c");
	assert.deepEqual(at("a", 50, 460), { before: null, pinned: false }, "lower half of the last row");
	assert.deepEqual(at("a", 50, 650), { before: null, pinned: false }, "far below the last row");
});

test("the dragged bot is skipped: hovering it means the spot between its neighbours, which is its own spot", () => {
	// b's own box: the upper half is "before the next other" = c, the same place b already has.
	assert.deepEqual(at("b", 50, 370), { before: "c", pinned: false });
	assert.equal(isOwnSpot(shape, "b", { before: "c", pinned: false }), true);
	assert.equal(
		dropMove(shape, "b", 50, 370, geometry),
		undefined,
		"no PATCH at all for its own spot",
	);
	assert.equal(
		dropMove(shape, "c", 50, 500, geometry),
		undefined,
		"c dropped at the end: it is last already",
	);
	assert.equal(
		dropMove(shape, "a", 50, 340, geometry),
		undefined,
		"a dropped between a and b = where a is",
	);
	assert.deepEqual(dropMove(shape, "a", 50, 460, geometry), { before: null, pinned: false });
	assert.deepEqual(dropMove(shape, "c", 50, 310, geometry), { before: "a", pinned: false });
});

test("tiles: left half = before the tile, right half = before the next one; past the last = the end of Pinned", () => {
	assert.deepEqual(at("a", 10, 120), { before: "p1", pinned: true });
	assert.deepEqual(at("a", 70, 120), { before: "p2", pinned: true }, "right half of p1");
	assert.deepEqual(
		at("a", 140, 120),
		{ before: "p3", pinned: true },
		"right half of p2 -> the next line's first tile",
	);
	assert.deepEqual(at("a", 30, 230), { before: "p3", pinned: true });
	assert.deepEqual(at("a", 70, 230), { before: null, pinned: true }, "right half of the last tile");
	assert.deepEqual(
		at("a", 130, 230),
		{ before: null, pinned: true },
		"empty space after the last tile",
	);
	assert.deepEqual(
		at("a", 130, 150),
		{ before: "p3", pinned: true },
		"the gap at the end of a line",
	);
});

test("crossing: an unpinned bot dropped on the tiles pins at that spot; a pinned bot dropped in the rows unpins at that spot", () => {
	assert.deepEqual(dropMove(shape, "b", 90, 120, geometry), { before: "p2", pinned: true });
	assert.deepEqual(dropMove(shape, "b", 10, 120, geometry), { before: "p1", pinned: true });
	assert.deepEqual(dropMove(shape, "b", 130, 230, geometry), { before: null, pinned: true });
	assert.deepEqual(dropMove(shape, "p2", 50, 340, geometry), { before: "b", pinned: false });
	assert.deepEqual(dropMove(shape, "p2", 50, 310, geometry), { before: "a", pinned: false });
	assert.deepEqual(dropMove(shape, "p1", 50, 600, geometry), { before: null, pinned: false });
	// A pinned bot dropped where it already sits is its own spot; the same position in the OTHER group is a crossing, never one.
	assert.equal(dropMove(shape, "p1", 10, 120, geometry), undefined);
	assert.equal(isOwnSpot(shape, "p1", { before: "a", pinned: false }), false);
});

test("not targets: the main bot's tile, group chats, Hidden, the chat, the gaps between regions; the dragged bot must be a real row", () => {
	assert.equal(at("a", 40, 40), undefined, "above Pinned (the main tile and the rooms live there)");
	assert.equal(
		at("a", 40, 290),
		undefined,
		"between Pinned and the list (a group chat row sits there)",
	);
	assert.equal(at("a", 400, 320), undefined, "the chat, right of the sidebar");
	assert.equal(
		dropTarget(shape, "pi", 50, 310, geometry),
		undefined,
		"the primary is not draggable",
	);
	assert.equal(
		dropTarget(shape, "h", 50, 310, geometry),
		undefined,
		"a hidden bot is not draggable",
	);
	assert.equal(dropTarget(shape, "nobody", 50, 310, geometry), undefined);
	// Neither the primary nor a hidden bot can be named as `before`: they have no box and are in neither group.
	for (let y = 100; y < 700; y += 7)
		for (const x of [5, 50, 90, 150]) {
			const target = at("a", x, y);
			assert.ok(!target || (target.before !== "pi" && target.before !== "h"));
		}
	// A region with no bots (nothing pinned, no list) offers no drop.
	assert.equal(
		dropTarget(layout([bot("pi", 0, { primary: true }), bot("a", 1)]), "a", 50, 120, {
			boxes: new Map(),
		}),
		undefined,
	);
});

test("a vanished box (not on screen) is never a target; the next one is", () => {
	const boxes = new Map(geometry.boxes);
	boxes.delete("b");
	assert.deepEqual(dropTarget(shape, "a", 50, 380, { ...geometry, boxes }), {
		before: "c",
		pinned: false,
	});
});

test("the drop line: an empty group draws the line across its zone's top (the empty Pinned strip)", () => {
	const zone = { left: 12, top: 60, right: 76, bottom: 92 };
	const shape = { pinned: [], list: [bot("ada", 0)] };
	assert.deepEqual(
		indicatorOf(shape, "ada", { before: null, pinned: true }, new Map(), zone),
		{ axis: "x", left: 12, top: 60, length: 64 },
		"the empty Pinned strip is the landing mark",
	);
	// With a bot to anchor on, the zone is ignored: the bar sits on the tile's near edge.
	const withTile = { pinned: [bot("bea", 0, { pinned: true })], list: [bot("ada", 1)] };
	assert.deepEqual(
		indicatorOf(
			withTile,
			"ada",
			{ before: "bea", pinned: true },
			new Map([["bea", { left: 12, top: 60, right: 76, bottom: 100 }]]),
			zone,
		),
		{ axis: "y", left: 12, top: 60, length: 40 },
	);
});

test("the drop line: a bar on the near edge of `before`, after the last other bot for the end, none without a neighbour", () => {
	const boxes = geometry.boxes;
	assert.deepEqual(indicatorOf(shape, "c", { before: "b", pinned: false }, boxes), {
		axis: "x",
		left: 0,
		top: 358,
		length: 160,
	});
	assert.deepEqual(indicatorOf(shape, "a", { before: null, pinned: false }, boxes), {
		axis: "x",
		left: 0,
		top: 472,
		length: 160,
	});
	assert.deepEqual(
		indicatorOf(shape, "c", { before: null, pinned: false }, boxes),
		{ axis: "x", left: 0, top: 414, length: 160 },
		"the end, with c itself skipped: after b",
	);
	assert.deepEqual(indicatorOf(shape, "a", { before: "p2", pinned: true }, boxes), {
		axis: "y",
		left: 80,
		top: 100,
		length: 90,
	});
	assert.deepEqual(indicatorOf(shape, "a", { before: null, pinned: true }, boxes), {
		axis: "y",
		left: 76,
		top: 190,
		length: 90,
	});
	assert.equal(
		indicatorOf(
			layout([bot("pi", 0, { primary: true }), bot("a", 1)]),
			"a",
			{ before: null, pinned: false },
			boxes,
		),
		undefined,
	);
});

test("threshold: under 4px is a click, 4px and over is a drag", () => {
	assert.equal(DRAG_THRESHOLD, 4);
	assert.equal(pastThreshold(2, 2), false);
	assert.equal(pastThreshold(3, 0), false);
	assert.equal(pastThreshold(0, 4), true);
	assert.equal(pastThreshold(3, 3), true);
});

test("auto-scroll: only near the top / bottom edge, faster the closer, capped, zero in the middle", () => {
	assert.equal(scrollStep(300, 100, 500), 0);
	assert.ok(scrollStep(120, 100, 500) < 0 && scrollStep(480, 100, 500) > 0);
	assert.ok(Math.abs(scrollStep(105, 100, 500)) > Math.abs(scrollStep(130, 100, 500)));
	assert.equal(scrollStep(0, 100, 500), -14, "past the edge: the cap");
	assert.equal(scrollStep(900, 100, 500), 14);
});

const src = (name: string) =>
	readFileSync(path.resolve(import.meta.dirname, "../../web/src", name), "utf8");
const css = uiCss();

test("source pins: pointer events with capture, no native drag and drop, mouse/pen only, Esc, a swallowed click, aria-hidden line", () => {
	const drag = src("sidebar-drag.ts");
	for (const name of ["onPointerDown", "onPointerMove", "onPointerUp", "onPointerCancel"])
		assert.match(drag, new RegExp(name));
	assert.match(drag, /setPointerCapture\(/);
	assert.match(drag, /event\.pointerType === "touch"/, "touch returns: touch users keep the menu");
	assert.match(drag, /event\.key !== "Escape"/);
	assert.match(drag, /requestAnimationFrame\(loop\)/, "edge auto-scroll");
	assert.match(drag, /swallow\.current = true/);
	assert.match(
		drag,
		/onDragStart: \(event\) => event\.preventDefault\(\)/,
		"an avatar's native drag must not steal the gesture",
	);
	assert.doesNotMatch(drag, /dataTransfer|draggable=|ondrop=|ondragover/i, "no HTML drag and drop");
	assert.doesNotMatch(
		drag,
		/\.style\.(left|top|width|height|transform)\b|innerHTML|setAttribute\("style"/,
		"CSP: custom properties only",
	);
	const sidebar = src("Sidebar.tsx");
	assert.match(
		sidebar,
		/<div className="drop-line" ref=\{dropLine\} aria-hidden="true" \/>/,
		"keyboard parity is the menu's Move rows",
	);
	assert.equal(
		[...sidebar.matchAll(/if \(!props\.swallowClick\?\.\(\)\) props\.onSelect\(\)/g)].length,
		2,
		"a row and a tile",
	);
	assert.match(sidebar, /enabled: props\.dragEnabled !== false && !rail/, "no drag in the rail");
	assert.match(sidebar, /dockSlot\(shape\.primary, false\)/, "the main bot's dock slot is fixed");
	assert.match(sidebar, /shape\.hidden\.map\(\(bot\) => row\(bot, false\)\)/, "no drag in Hidden");
	assert.doesNotMatch(
		sidebar.slice(sidebar.indexOf("function RoomRow"), sidebar.indexOf("function RailRoom")),
		/drag/i,
		"rooms are not draggable",
	);
	assert.match(src("App.tsx"), /dragEnabled=\{!narrow\}/, "no drag in the mobile drawer");
	// The ⋯ buttons are inert, text selection is off, the line is a picture; nothing in the drag animates.
	assert.match(css, /\.sidebar\.dragging \{[^}]*user-select: none/);
	assert.match(css, /\.sidebar\.dragging \.row-more[\s\S]*pointer-events: none/);
	assert.match(css, /\.drop-line \{[^}]*pointer-events: none/);
	const from = css.indexOf(".sidebar.dragging {");
	const dragCss = css.slice(from, css.indexOf('/* The collapsed "Hidden" group'));
	assert.ok(from > 0 && dragCss.length > 100);
	assert.doesNotMatch(dragCss, /transition|animation/, "nothing in the drag animates");
});
