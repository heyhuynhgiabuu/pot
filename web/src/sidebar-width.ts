// The sidebar's width (docs/design.md §3, docs/grok-parity-plan.md §2 P1, §5 P1b, §5 P1c): the default, the bounds, the
// keyboard steps of the resize handle, the drag that snaps to the rail (and the drag that leaves it), and the per-browser
// memory of it. Pure: no React, no DOM.

/** The width a fresh browser gets, and what a double click on the handle returns to. */
export const SIDEBAR_WIDTH = 272;
export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 420;
/** One ← or → on the handle. */
export const WIDTH_STEP = 16;
/** Dragging this far below the minimum collapses the sidebar to the rail (Grok Bot does the same). */
export const RAIL_SNAP = 40;
/** The rail's width in pixels: the same number app.css gives the rail column. */
export const RAIL_WIDTH = 64;
export const WIDTH_KEY = "pibot.sidebarWidth";

type Store = Pick<Storage, "getItem" | "setItem">;

/** `width` inside 220–420, rounded; anything that is not a number is the default. */
export function clampWidth(width: number): number {
	if (!Number.isFinite(width)) return SIDEBAR_WIDTH;
	return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(width)));
}

/** The stored width: a number inside the bounds, else the default (garbage, a blocked store, nothing stored). */
export function parseWidth(raw: string | null | undefined): number {
	if (!raw) return SIDEBAR_WIDTH;
	const value = Number(raw);
	return Number.isFinite(value) ? clampWidth(value) : SIDEBAR_WIDTH;
}

/**
 * The width after a key on the resize handle: ←/→ one step (stopping at the ends), Home the minimum, End the maximum.
 * Undefined: any other key belongs to the browser or to the page.
 */
export function widthAfterKey(key: string, width: number): number | undefined {
	switch (key) {
		case "ArrowLeft":
			return clampWidth(width - WIDTH_STEP);
		case "ArrowRight":
			return clampWidth(width + WIDTH_STEP);
		case "Home":
			return SIDEBAR_MIN;
		case "End":
			return SIDEBAR_MAX;
		default:
			return undefined;
	}
}

/**
 * The width while the handle is dragged `deltaX` from `start`: clamped, and when it goes `RAIL_SNAP` below the minimum the
 * sidebar snaps to the rail instead (`rail: true`).
 */
export function dragWidth(start: number, deltaX: number): { width: number; rail: boolean } {
	const wanted = start + deltaX;
	if (wanted < SIDEBAR_MIN - RAIL_SNAP) return { width: SIDEBAR_MIN, rail: true };
	return { width: clampWidth(wanted), rail: false };
}

/**
 * The width after a key on the rail's handle: → opens the sidebar at `last` (the width it had before it became a rail) and
 * End at the default width. Undefined: the rail has no narrower step, so any other key is the browser's or the page's.
 */
export function railWidthAfterKey(key: string, last: number): number | undefined {
	switch (key) {
		case "ArrowRight":
			return clampWidth(last);
		case "End":
			return SIDEBAR_WIDTH;
		default:
			return undefined;
	}
}

/**
 * The width while the rail's handle is dragged `deltaX` to the right: undefined while the pointer is still in the snap zone
 * (the sidebar stays a rail), else the clamped width it opens at — the edge follows the pointer out of the rail.
 */
export function railDragWidth(deltaX: number): number | undefined {
	const next = dragWidth(RAIL_WIDTH, deltaX);
	return next.rail ? undefined : next.width;
}

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined; // storage blocked
	}
}

/** The width this browser last chose, else the default. */
export function loadWidth(store: Store | undefined = defaultStore()): number {
	try {
		return parseWidth(store?.getItem(WIDTH_KEY));
	} catch {
		return SIDEBAR_WIDTH;
	}
}

/** Remember the width for the next visit (a blocked store keeps it for this page view only). */
export function saveWidth(width: number, store: Store | undefined = defaultStore()): void {
	try {
		store?.setItem(WIDTH_KEY, String(clampWidth(width)));
	} catch {
		// not persisted: the width still applies to this page view
	}
}
