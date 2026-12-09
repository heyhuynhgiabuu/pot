// Bind stick-on-resize.ts's rule to a transcript scroller: follow its end while the reader is at it (docs/design.md §7).
import { type RefObject, useEffect } from "react";
import { followEndOnResize, type OwnEnd } from "./stick-on-resize.ts";

/**
 * While `stick.current` is true, keep the scroller at its end whenever the scroller or its content changes size: the
 * composer grew or shrank under it, the window was resized, or the chat got taller without a new entry (a job card
 * fills in, an image loads, a step group opens). Following new entries stays with the caller's own effect; both
 * record their moves in `own`, so the scroll event a move causes is not taken for the reader scrolling (see
 * `isStaleOwnMove`). `resized`, when given, hears of every resize first.
 */
export function useStickOnResize(
	scroller: RefObject<HTMLElement | null>,
	stick: RefObject<boolean>,
	own: RefObject<OwnEnd | undefined>,
	resized?: () => void,
): void {
	useEffect(() => {
		const el = scroller.current;
		if (!el) return;
		return followEndOnResize(
			el,
			() => stick.current,
			(resized) => {
				const observer = new ResizeObserver(resized);
				observer.observe(el);
				// The content is the scroller's first element child, watched by its outer size. Without it, a card that grows in
				// height leaves the end out of view, and the next scroll event then counts the reader as scrolled up.
				const content = el.firstElementChild;
				if (content) observer.observe(content, { box: "border-box" });
				return () => observer.disconnect();
			},
			own,
			resized,
		);
	}, [scroller, stick, own, resized]);
}
