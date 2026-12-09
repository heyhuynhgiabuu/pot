// Where a dragged bot lands (docs/grok-parity-plan.md §8 item 5), pure: the pointer and the boxes on screen in, the PATCH target
// out (`{before, pinned}`, the shape `movesOf` returns and `PATCH /api/bots/:slug` accepts). The DOM side (sidebar-drag.ts)
// only measures; every rule lives here so it is tested without a browser.
import type { Layout } from "./sidebar.ts";

/** A box in any one coordinate space (the DOM side passes viewport coordinates). */
export type Rect = { left: number; top: number; right: number; bottom: number };

/** Where a drop goes: in front of `before` (`null` = the end of the group), in Pinned or in the list. */
export type DropTarget = { before: string | null; pinned: boolean };

/** What the DOM side measured: the two drop regions (a missing one has no bots in it) and the box of every shown tile and row. */
export type DropGeometry = {
	/** The pinned tiles' region. */
	pinned?: Rect;
	/** The list's rows region, already reaching down to the end of the scroll area (below the last row = the end of the list). */
	list?: Rect;
	/** One box per pinned tile and list row. The primary's tile, group chats and Hidden rows are simply not in it. */
	boxes: ReadonlyMap<string, Rect>;
};

const inside = (box: Rect | undefined, x: number, y: number): box is Rect =>
	box !== undefined && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;

/**
 * The target under the pointer, or undefined when the pointer is over nothing that takes a drop (the main bot's tile, a group
 * chat, Hidden, the chat itself). Crossing groups is just landing in the other region. In the tiles region the pointer is
 * compared by line (tiles wrap): a tile is "before" the pointer when its line is above it, or it is on the pointer's line and
 * its middle is to the left. In the list only the middle height counts. The dragged bot is skipped, so dropping
 * past its neighbour and back onto its own spot gives its own spot (`dropMove` then sends nothing).
 */
export function dropTarget(
	shape: Pick<Layout, "pinned" | "list">,
	slug: string,
	x: number,
	y: number,
	geometry: DropGeometry,
): DropTarget | undefined {
	if (![...shape.pinned, ...shape.list].some((bot) => bot.slug === slug)) return undefined;
	// The tiles' box wins where the two regions touch; the list's reaches below its last row.
	const pinned = inside(geometry.pinned, x, y)
		? true
		: inside(geometry.list, x, y)
			? false
			: undefined;
	if (pinned === undefined) return undefined;
	const others = (pinned ? shape.pinned : shape.list).filter((bot) => bot.slug !== slug);
	for (const bot of others) {
		const box = geometry.boxes.get(bot.slug);
		if (!box) continue; // no box (not on screen): never a target
		const behind = pinned
			? y >= box.bottom || (y >= box.top && x > (box.left + box.right) / 2)
			: y > (box.top + box.bottom) / 2;
		if (!behind) return { before: bot.slug, pinned };
	}
	return { before: null, pinned };
}

/** Is `target` the place the bot already has? Same group and the same next neighbour. */
export function isOwnSpot(
	shape: Pick<Layout, "pinned" | "list">,
	slug: string,
	target: DropTarget,
): boolean {
	const group = target.pinned ? shape.pinned : shape.list;
	const at = group.findIndex((bot) => bot.slug === slug);
	if (at < 0) return false; // another group: a crossing is never "the same spot"
	return (group[at + 1]?.slug ?? null) === target.before;
}

/** The drop to send: `dropTarget` minus the pointless ones (the bot's own spot, nothing under the pointer). */
export function dropMove(
	shape: Pick<Layout, "pinned" | "list">,
	slug: string,
	x: number,
	y: number,
	geometry: DropGeometry,
): DropTarget | undefined {
	const target = dropTarget(shape, slug, x, y, geometry);
	return target && !isOwnSpot(shape, slug, target) ? target : undefined;
}

/** The line that shows a target: a vertical bar between tiles, a horizontal bar between rows. */
export type Indicator = { axis: "x" | "y"; left: number; top: number; length: number };

/** Where to draw the drop line for `target`: on the near edge of `before`, or after the last other bot of the group. An empty
 * group has no bots to anchor on — pass its zone as `zone` and the line draws across the zone's top (the strip a drag shows
 * for an empty Pinned or list group, user bug report 2026-11-19). */
export function indicatorOf(
	shape: Pick<Layout, "pinned" | "list">,
	slug: string,
	target: DropTarget,
	boxes: ReadonlyMap<string, Rect>,
	zone?: Rect,
): Indicator | undefined {
	const others = (target.pinned ? shape.pinned : shape.list).filter((bot) => bot.slug !== slug);
	const anchor = target.before ?? others.at(-1)?.slug;
	const box = anchor === undefined ? undefined : boxes.get(anchor);
	if (!box && zone) {
		return { axis: "x", left: zone.left, top: zone.top, length: zone.right - zone.left };
	}
	if (!box) return undefined;
	const after = target.before === null;
	if (target.pinned)
		return {
			axis: "y",
			left: after ? box.right : box.left,
			top: box.top,
			length: box.bottom - box.top,
		};
	return {
		axis: "x",
		left: box.left,
		top: after ? box.bottom : box.top,
		length: box.right - box.left,
	};
}

/**
 * How far to scroll this frame when the pointer is within `edge` px of the scroll area's top or bottom (negative = up): faster
 * the closer to (or past) the edge, at most `max`; 0 in the middle.
 */
export function scrollStep(y: number, top: number, bottom: number, edge = 36, max = 14): number {
	if (y < top + edge) return -Math.min(max, Math.ceil(((top + edge - y) / edge) * max));
	if (y > bottom - edge) return Math.min(max, Math.ceil(((y - (bottom - edge)) / edge) * max));
	return 0;
}

/** A pointer that has moved far enough from where it went down to be a drag, not a click. */
export const DRAG_THRESHOLD = 4;
export const pastThreshold = (dx: number, dy: number): boolean =>
	Math.hypot(dx, dy) >= DRAG_THRESHOLD;
