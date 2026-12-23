// Unit tests for pure mobile touch/swipe helpers used by BrowserPane, NeedsYouCard, and Sidebar.
import assert from "node:assert/strict";
import test from "node:test";
import {
	createTouchStageTracker,
	SYNTHETIC_CLICK_GUARD_MS,
	shouldFreezeBrowserViewport,
	TOUCH_WHEEL_THROTTLE_MS,
} from "../../web/src/browser-touch.ts";
import { classifyHorizontalSwipe, SWIPE_MIN_PX } from "../../web/src/touch-swipe.ts";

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
