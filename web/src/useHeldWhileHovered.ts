// The sidebar's "Hold while hovered" (docs/design.md "Needs you v2" › Sidebar section): useHeldWhileHovered keeps the
// "Needs you" entry (the wide section, the rail's bell) on screen, or off it, while the pointer is over the sidebar or the
// focus is on the entry. The decision is hold.ts (pure, tested); this file only watches the sidebar's pointer boundary and
// the entry's focus boundary and asks again on pointerleave and focusout.
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { heldShown } from "./hold.ts";

/**
 * Whether the focus is on `entry` or in one of its descendants (a row of the section, the bell). Only that focus holds: the
 * entry's leaving would take it along. The focus on any other control of the sidebar (a bot row that was just clicked) holds
 * nothing — a stale empty heading must not stay for it.
 */
function focusInside(entry: HTMLElement | null): boolean {
	return entry?.matches(":focus-within") === true;
}

/**
 * Whether the "Needs you" entry is on screen now. `want` is the fact (something waits, the inbox page is open): it is
 * applied at once while the pointer is outside `sidebarRef` and the focus is not on `entryRef` (the element that would
 * appear or leave), and otherwise at the sidebar's next pointerleave or focusout. Only the show/hide is held — what the
 * entry shows stays live.
 */
export function useHeldWhileHovered(
	want: boolean,
	sidebarRef: RefObject<HTMLElement | null>,
	entryRef: RefObject<HTMLElement | null>,
): boolean {
	const [shown, setShown] = useState(want);
	// The fact is read by DOM events between renders, so it lives in a ref; so does the pointer mark (a pointerenter leaves
	// nothing to ask the DOM about later). The focus is asked of the DOM each time: a row that leaves in the same update
	// as the fact takes its own focus with it (rows are live), so there is nothing left inside to hold for.
	const latest = useRef({ want, pointer: false });
	// Stable (it only touches the ref and the state setter): the effect below can depend on it.
	const apply = useCallback((focused: boolean): void => {
		setShown((onScreen) =>
			heldShown(latest.current.want, latest.current.pointer || focused, onScreen),
		);
	}, []);
	// A new fact: stored, then applied now — or kept until the pointer or the focus leaves (hold.ts).
	useEffect(() => {
		latest.current.want = want;
		apply(focusInside(entryRef.current));
	}, [want, apply, entryRef]);
	useEffect(() => {
		const sidebar = sidebarRef.current;
		if (!sidebar) return;
		const pointerEnter = (): void => {
			latest.current.pointer = true;
		};
		const pointerLeave = (): void => {
			latest.current.pointer = false;
			// Read at the event, not at the effect: the entry mounts and unmounts with the hold itself (the bell).
			apply(focusInside(entryRef.current));
		};
		const focusOut = (event: FocusEvent): void => {
			// Focus that moves to something else in the entry changes nothing; anywhere else (or nowhere), it is leaving.
			const entry = entryRef.current;
			if (entry && event.relatedTarget instanceof Node && entry.contains(event.relatedTarget))
				return;
			apply(false);
		};
		sidebar.addEventListener("pointerenter", pointerEnter);
		sidebar.addEventListener("pointerleave", pointerLeave);
		sidebar.addEventListener("focusout", focusOut);
		return () => {
			sidebar.removeEventListener("pointerenter", pointerEnter);
			sidebar.removeEventListener("pointerleave", pointerLeave);
			sidebar.removeEventListener("focusout", focusOut);
		};
	}, [sidebarRef, entryRef, apply]);
	return shown;
}
