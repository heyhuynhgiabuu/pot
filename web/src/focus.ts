// The pure half of the dialog rules (docs/design.md §3, §5, §12, §12b; docs/grok-parity-plan.md §6): where Tab goes
// among a dialog's focusable items, and where the focus goes when a dialog closes. No DOM here, so the node tests can
// import it (the root tsconfig has no DOM lib); the DOM glue is dialog.ts.

/** Everything the focus may land on inside a dialog (a `tabindex="-1"` heading takes the focus but is not a stop). */
export const FOCUSABLE =
	'button:not(:disabled):not([tabindex="-1"]), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), video[controls], audio[controls], [tabindex]:not([tabindex="-1"])';

/**
 * Where Tab (`shift` for Shift+Tab) goes among `count` focusable items when the focus is on index `active`: from the last
 * item back to the first, and from the first back to the last. Undefined: the browser's own order is right (in the middle
 * of the list, or on something that is not in it — a `tabindex="-1"` heading, the dialog itself).
 */
export function tabTarget(count: number, active: number, shift: boolean): number | undefined {
	if (count <= 0 || active < 0 || active >= count) return undefined;
	if (shift) return active === 0 ? count - 1 : undefined;
	return active === count - 1 ? 0 : undefined;
}

/** Where a closing dialog puts the focus. */
export type FocusTarget = "opener" | "nav-toggle" | "chat-heading";

/**
 * The opener if it is still on screen; else the sidebar toggle (the narrow drawer's way back); else the chat's heading.
 * The middle case is the P1a review's follow-up: a dialog opened from the drawer closes after the drawer did, so its
 * opener is `visibility: hidden` and cannot take the focus.
 */
export function focusTarget(openerVisible: boolean, toggleVisible: boolean): FocusTarget {
	if (openerVisible) return "opener";
	return toggleVisible ? "nav-toggle" : "chat-heading";
}

/**
 * Is an element on screen? `checkVisibility()` alone ignores `visibility: hidden`, which is how the closed narrow drawer
 * hides its controls: an opener in it looked visible, the focus() on it was dropped and the focus stayed on <body>.
 */
export function shown(element: {
	checkVisibility?: (options?: { visibilityProperty?: boolean }) => boolean;
}): boolean {
	return typeof element.checkVisibility === "function"
		? element.checkVisibility({ visibilityProperty: true })
		: true;
}
