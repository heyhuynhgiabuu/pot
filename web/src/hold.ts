// "Hold while hovered" (docs/design.md "Needs you v2" › Sidebar section), pure: whether the sidebar's "Needs you" entry
// (the wide section, the rail's bell) is on screen. A change of `want` lands at once when the pointer is outside the
// sidebar and the focus is not on the entry (`inside` false); while either is true, what is on screen stays as it is — the
// entry must not appear or vanish under the pointer, nor take the focus with it. The focus anywhere else in the sidebar (a
// bot row that was just clicked) is not `inside`: it holds nothing, so a heading nothing waits for goes once the user has
// navigated. useHeldWhileHovered.ts listens for the sidebar's pointerleave and focusout and asks again then.

/** What is on screen now: `want` when the pointer is outside the sidebar and the focus is not on the entry, else what was on screen (`shown`). */
export function heldShown(want: boolean, inside: boolean, shown: boolean): boolean {
	return inside ? shown : want;
}
