// Unit tests for pure mobile touch/swipe helpers used by BrowserPane, NeedsYouCard, and Sidebar.
import assert from "node:assert/strict";
import test from "node:test";
import {
	createTouchStageTracker,
	SYNTHETIC_CLICK_GUARD_MS,
	shouldFreezeBrowserViewport,
	TOUCH_WHEEL_THROTTLE_MS,
} from "../../web/src/browser-touch.ts";
import {
	classifyHorizontalSwipe,
	isSwipeIgnoredElement,
	SWIPE_MIN_PX,
	type SwipeElement,
} from "../../web/src/touch-swipe.ts";

test("createTouchStageTracker turns sub-slop touch into tap and suppresses synthetic click", () => {
	const tracker = createTouchStageTracker();
	tracker.onDown(1, 100, 100);
	assert.equal(tracker.onMove(1, 103, 104, 10), null); // dist = 5 < 8
	assert.deepEqual(tracker.onUp(1, 104, 103, 20), { kind: "tap", x: 104, y: 103 });
	assert.equal(tracker.shouldSuppressClick(20 + SYNTHETIC_CLICK_GUARD_MS - 1), true);
	assert.equal(tracker.shouldSuppressClick(20 + SYNTHETIC_CLICK_GUARD_MS + 1), false);
});

test("createTouchStageTracker emits throttled wheel deltas (finger up => positive deltaY) and resets on cancel", () => {
	const tracker = createTouchStageTracker();
	tracker.onDown(7, 100, 200);
	// Drag finger upward by 20px: exceeds 8px slop, emits positive deltaY=20.
	assert.deepEqual(tracker.onMove(7, 100, 180, 100), { kind: "wheel", deltaX: 0, deltaY: 20 });
	// Inside throttle window: accumulates delta.
	assert.equal(tracker.onMove(7, 100, 165, 100 + TOUCH_WHEEL_THROTTLE_MS - 10), null);
	// Past throttle window: emits accumulated 15 + 10 = 25.
	assert.deepEqual(tracker.onMove(7, 90, 155, 100 + TOUCH_WHEEL_THROTTLE_MS), {
		kind: "wheel",
		deltaX: 10,
		deltaY: 25,
	});
	// Different pointer id is ignored.
	assert.equal(tracker.onMove(99, 0, 0, 500), null);
	assert.deepEqual(tracker.onUp(7, 90, 155, 200), { kind: "end-drag" });
	assert.equal(tracker.shouldSuppressClick(210), false);

	// Cancel clears active pointer so later moves/ups emit nothing.
	tracker.onDown(2, 50, 50);
	tracker.onCancel(2);
	assert.equal(tracker.onMove(2, 50, 10, 300), null);
	assert.equal(tracker.onUp(2, 50, 50, 310), null);

	// Second simultaneous finger does not steal active pointer or emit a spurious tap.
	tracker.onDown(3, 10, 10);
	tracker.onDown(4, 200, 200);
	assert.equal(tracker.onUp(4, 200, 200, 400), null);
	assert.deepEqual(tracker.onUp(3, 10, 10, 410), { kind: "tap", x: 10, y: 10 });
});

test("shouldFreezeBrowserViewport freezes while keyboard bar is open or focused", () => {
	assert.equal(shouldFreezeBrowserViewport({ kbBarOpen: false, kbFocused: false }), false);
	assert.equal(shouldFreezeBrowserViewport({ kbBarOpen: true, kbFocused: false }), true);
	assert.equal(shouldFreezeBrowserViewport({ kbBarOpen: false, kbFocused: true }), true);
	assert.equal(shouldFreezeBrowserViewport({ kbBarOpen: true, kbFocused: true }), true);
});

test("classifyHorizontalSwipe requires minimum distance and dominant horizontal axis", () => {
	assert.equal(classifyHorizontalSwipe(-(SWIPE_MIN_PX - 1), 0), null);
	assert.equal(classifyHorizontalSwipe(-SWIPE_MIN_PX, 0), "left");
	assert.equal(classifyHorizontalSwipe(SWIPE_MIN_PX, 10), "right");
	// Diagonal drag fails axis ratio (100 < 80 * 1.5 = 120).
	assert.equal(classifyHorizontalSwipe(-100, 80), null);
	assert.equal(classifyHorizontalSwipe(120, 80), "right");
});

test("isSwipeIgnoredElement ignores code blocks, form controls, editable nodes, and horizontal scrollers", () => {
	const makeEl = (
		tagName: string,
		opts: {
			parent?: SwipeElement | null;
			contentEditable?: boolean;
			attr?: string;
			scrollWidth?: number;
			clientWidth?: number;
		} = {},
	): SwipeElement => ({
		tagName,
		isContentEditable: opts.contentEditable,
		getAttribute: (name) => (name === "contenteditable" ? (opts.attr ?? null) : null),
		scrollWidth: opts.scrollWidth ?? 100,
		clientWidth: opts.clientWidth ?? 100,
		parentElement: opts.parent ?? null,
	});
	const boundary = makeEl("DIV");
	const plain = makeEl("DIV", { parent: boundary });
	assert.equal(
		isSwipeIgnoredElement(plain, boundary, () => "visible"),
		false,
	);

	for (const tag of ["PRE", "CODE", "INPUT", "TEXTAREA", "BUTTON", "SELECT", "A"]) {
		const el = makeEl(tag, { parent: plain });
		assert.equal(
			isSwipeIgnoredElement(el, boundary, () => "visible"),
			true,
			tag,
		);
	}
	assert.equal(
		isSwipeIgnoredElement(
			makeEl("SPAN", { parent: makeEl("PRE", { parent: boundary }) }),
			boundary,
			() => "visible",
		),
		true,
	);
	assert.equal(
		isSwipeIgnoredElement(
			makeEl("DIV", { parent: boundary, contentEditable: true }),
			boundary,
			() => "visible",
		),
		true,
	);
	assert.equal(
		isSwipeIgnoredElement(
			makeEl("DIV", { parent: boundary, attr: "true" }),
			boundary,
			() => "visible",
		),
		true,
	);
	const scroller = makeEl("DIV", { parent: boundary, scrollWidth: 400, clientWidth: 200 });
	const scrollerChild = makeEl("SPAN", { parent: scroller });
	assert.equal(
		isSwipeIgnoredElement(scrollerChild, boundary, (el) => (el === scroller ? "auto" : "visible")),
		true,
	);
	assert.equal(
		isSwipeIgnoredElement(scrollerChild, boundary, (el) =>
			el === scroller ? "scroll" : "visible",
		),
		true,
	);
	assert.equal(
		isSwipeIgnoredElement(scrollerChild, boundary, () => "hidden"),
		false,
	);
	// A horizontally scrollable boundary itself does not block dismissing/swiping on plain content inside it.
	const scrollBoundary = makeEl("DIV", { scrollWidth: 400, clientWidth: 200 });
	const plainInside = makeEl("SPAN", { parent: scrollBoundary });
	assert.equal(
		isSwipeIgnoredElement(plainInside, scrollBoundary, () => "auto"),
		false,
	);
	// With allowButtons, buttons and links allow drawer swipe-left while inputs, code blocks, and scrollers stay ignored.
	assert.equal(
		isSwipeIgnoredElement(makeEl("BUTTON", { parent: plain }), boundary, () => "visible", {
			allowButtons: true,
		}),
		false,
	);
	assert.equal(
		isSwipeIgnoredElement(makeEl("A", { parent: plain }), boundary, () => "visible", {
			allowButtons: true,
		}),
		false,
	);
	assert.equal(
		isSwipeIgnoredElement(makeEl("INPUT", { parent: plain }), boundary, () => "visible", {
			allowButtons: true,
		}),
		true,
	);
	assert.equal(
		isSwipeIgnoredElement(makeEl("PRE", { parent: plain }), boundary, () => "visible", {
			allowButtons: true,
		}),
		true,
	);
	assert.equal(
		isSwipeIgnoredElement(scrollerChild, boundary, (el) => (el === scroller ? "auto" : "visible"), {
			allowButtons: true,
		}),
		true,
	);
});
