// Keep the reader's place by the line of text they look at (docs/design.md §6 "The reader's place"): once an older page
// is in, the transcript scrolls by how far that line moved, so nothing else in the page (a job card drawn at its first
// entry, output that landed meanwhile) can shift the reader. The line is held by its words, not by its element: the
// framework draws the turn a page starts in anew once the prompt that belongs to it arrives with the older page.
import { type RefObject, useRef } from "react";
import {
	firstUniqueShown,
	lineMovedTo,
	linesOf,
	nearestShown,
	shiftToShow,
} from "./prepend-anchor.ts";

/** The line the reader looks at: its words, where it sits in the window, and the transcript's scroll position then. */
interface ShownLine {
	text: string;
	top: number;
	scrollTop: number;
}

/**
 * Remember the line the reader looks at while older entries load, put it back once a page landed, follow every scroll
 * meanwhile, forget it. The functions change every render: call them from the render's own handlers and effects, or
 * through a ref.
 */
export function useShownPlace(scroller: RefObject<HTMLElement | null>): {
	/** At a "Load older messages" click: the first line shown in the window, past the button, whose words occur once. */
	remember: () => void;
	/**
	 * Once a page is in: scroll by how far the line moved. `height` is the transcript's height at the click as the caller
	 * kept it (it follows growth below and earlier pages of the same load); it only decides among copies of the words.
	 * False when no line is remembered or its words are gone: the caller then keeps the place by the height alone.
	 */
	restore: (height: number) => boolean;
	/** On any scroll while the page loads, the reader's or the browser's own: the line moves with it. */
	follow: () => void;
	forget: () => void;
} {
	const shown = useRef<ShownLine | undefined>(undefined);
	const remember = (): void => {
		const el = scroller.current;
		if (!el) return;
		const lines = transcriptLines(scroller);
		const button = el.querySelector<HTMLElement>(".older");
		const lastInButton = button ? lines.findLastIndex((line) => button.contains(line)) : -1;
		const edge = el.getBoundingClientRect().top;
		const index = firstUniqueShown(
			lines.map(wordsOf),
			lines.map((line) => line.getBoundingClientRect().top),
			lines.map((line) => line.getBoundingClientRect().bottom),
			edge,
			edge + el.clientHeight,
			lastInButton + 1,
		);
		const first = index === undefined ? undefined : lines[index];
		shown.current = first
			? { text: wordsOf(first), top: first.getBoundingClientRect().top, scrollTop: el.scrollTop }
			: undefined;
	};
	const restore = (height: number): boolean => {
		const el = scroller.current;
		const line = shown.current;
		if (!el || !line) return false;
		const withText = transcriptLines(scroller).filter(
			(candidate) => wordsOf(candidate) === line.text,
		);
		if (withText.length === 0) {
			// The words are gone (the entries that held them left the transcript, or were drawn anew with other words):
			// nothing is left to keep, also not for a next page of the same load.
			shown.current = undefined;
			return false;
		}
		// Several lines carry the words now (the older page brought copies): the one where the reader's line is.
		const expected = lineMovedTo(line.top, el.scrollHeight - height, el.scrollTop - line.scrollTop);
		const only = withText.length === 1 ? withText[0] : undefined;
		const top = only
			? only.getBoundingClientRect().top
			: nearestShown(
					withText.map((candidate) => candidate.getBoundingClientRect().top),
					expected,
				);
		if (top === undefined) return false;
		const before = el.scrollTop;
		el.scrollTop += shiftToShow(line.top, top);
		// The scroll this causes reports itself later like any scroll: it must not count as the reader's.
		line.scrollTop = el.scrollTop;
		line.top = top - (el.scrollTop - before);
		return true;
	};
	const follow = (): void => {
		const el = scroller.current;
		const line = shown.current;
		if (!el || !line) return;
		line.top -= el.scrollTop - line.scrollTop;
		line.scrollTop = el.scrollTop;
	};
	const forget = (): void => {
		shown.current = undefined;
	};
	return { remember, restore, follow, forget };
}

/** The transcript's lines of text, in order (the rule is `linesOf`); none without a transcript. */
function transcriptLines(scroller: RefObject<HTMLElement | null>): Element[] {
	const column = scroller.current?.firstElementChild;
	return column ? linesOf(column, wordsOf, (el) => el.children) : [];
}

/** An element's words, as the reader sees them. */
function wordsOf(el: Element): string {
	return el.textContent?.trim() ?? "";
}
