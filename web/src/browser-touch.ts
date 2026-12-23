// Pure touch-gesture tracker and viewport-freeze rule for BrowserPane (lazy-loaded only with BrowserPane).

/** Maximum finger travel (px) that still counts as a tap instead of a drag scroll. */
export const TOUCH_TAP_SLOP_PX = 8;

/** Minimum interval (ms) between CDP wheel events while touch-dragging. */
export const TOUCH_WHEEL_THROTTLE_MS = 50;

/** Window (ms) after a touch tap in which the browser's synthetic mouse click is ignored. */
export const SYNTHETIC_CLICK_GUARD_MS = 450;

/** Outcome returned by the touch stage tracker for a move or pointer-up event. */
export type TouchStageEvent =
	| { kind: "wheel"; deltaX: number; deltaY: number }
	| { kind: "tap"; x: number; y: number }
	| { kind: "end-drag" };

/** Stateful tracker converting single-finger touch events into CDP taps or throttled wheel scrolls. */
export interface TouchStageTracker {
	onDown: (id: number, x: number, y: number) => void;
	onMove: (id: number, x: number, y: number, now: number) => TouchStageEvent | null;
	onUp: (id: number, x: number, y: number, now: number) => TouchStageEvent | null;
	onCancel: (id?: number) => void;
	shouldSuppressClick: (now: number) => boolean;
}

/** Create a fresh touch stage tracker for `.browser-stage`. */
export function createTouchStageTracker(): TouchStageTracker {
	let activeId: number | null = null;
	let startX = 0;
	let startY = 0;
	let prevX = 0;
	let prevY = 0;
	let dragging = false;
	let accDx = 0;
	let accDy = 0;
	let lastWheelAt = -Infinity;
	let lastTapAt = -Infinity;

	const reset = (): void => {
		activeId = null;
		dragging = false;
		accDx = 0;
		accDy = 0;
		lastWheelAt = -Infinity;
	};

	return {
		onDown(id, x, y) {
			activeId = id;
			startX = x;
			startY = y;
			prevX = x;
			prevY = y;
			dragging = false;
			accDx = 0;
			accDy = 0;
			lastWheelAt = -Infinity;
		},
		onMove(id, x, y, now) {
			if (activeId !== id) return null;
			const dist = Math.hypot(x - startX, y - startY);
			if (!dragging && dist < TOUCH_TAP_SLOP_PX) return null;
			if (!dragging) {
				dragging = true;
				accDx += prevX - x;
				accDy += prevY - y;
			} else {
				// Finger moving up yields prevY > y -> positive deltaY (scroll page down).
				accDx += prevX - x;
				accDy += prevY - y;
			}
			prevX = x;
			prevY = y;
			if (now - lastWheelAt < TOUCH_WHEEL_THROTTLE_MS) return null;
			const deltaX = Math.round(accDx);
			const deltaY = Math.round(accDy);
			if (deltaX === 0 && deltaY === 0) return null;
			accDx -= deltaX;
			accDy -= deltaY;
			lastWheelAt = now;
			return { kind: "wheel", deltaX, deltaY };
		},
		onUp(id, x, y, now) {
			if (activeId !== id) return null;
			const wasDragging = dragging;
			const dist = Math.hypot(x - startX, y - startY);
			reset();
			if (!wasDragging && dist < TOUCH_TAP_SLOP_PX) {
				lastTapAt = now;
				return { kind: "tap", x, y };
			}
			return wasDragging ? { kind: "end-drag" } : null;
		},
		onCancel(id) {
			if (id === undefined || activeId === id) reset();
		},
		shouldSuppressClick(now) {
			return now - lastTapAt <= SYNTHETIC_CLICK_GUARD_MS;
		},
	};
}

/** Freeze remote Chrome viewport resizes while the mobile keyboard bar is open or focused. */
export function shouldFreezeBrowserViewport(state: {
	kbBarOpen: boolean;
	kbFocused: boolean;
}): boolean {
	return state.kbBarOpen || state.kbFocused;
}
