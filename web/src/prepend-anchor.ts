// Keep what the reader looks at in place while older entries are prepended above it (docs/design.md §6 "The reader's
// place"): the anchor a "Load older messages" click holds (useChatScroll.ts, RoomChat.tsx), and the first line of text
// shown in the window, whose position puts the reader back whatever else moved (useShownPlace.ts).
/** The transcript as the reader left it when asking for older entries: how tall it was, where they were, what came first. */
export interface PrependAnchor {
	height: number;
	top: number;
	/** The first entry's id then: once another entry comes first, the older page is in. */
	first: number;
}

/** What to do with a pending anchor when the transcript changes. */
export type AnchorStep = "keep" | "place" | "drop";

/**
 * "place" once an older page is in (another entry comes first). "keep" while the load still runs, so live entries
 * landing meanwhile do not lose the reader's place. "drop" when the load ended without prepending anything (a failed
 * load): an anchor kept past its load would move a later page the reader did not ask for.
 */
export function anchorStep(anchor: PrependAnchor, first: number, loading: boolean): AnchorStep {
	if (first !== anchor.first) return "place";
	return loading ? "keep" : "drop";
}

/**
 * The scroll position that shows the same content after older entries were prepended: the transcript is taller by what
 * was added above (and by anything that left, such as the "Load older" button going away).
 */
export function placeAfterPrepend(box: { scrollHeight: number }, anchor: PrependAnchor): number {
	return box.scrollHeight - anchor.height + anchor.top;
}

/** A new anchor from where the box is now: at a "Load older messages" click, or once one page of a load is in and more may come. */
export function anchorHere(
	box: { scrollHeight: number; scrollTop: number },
	first: number,
): PrependAnchor {
	return { height: box.scrollHeight, top: box.scrollTop, first };
}

/**
 * The same place after the transcript grew below it while the page loads (live output, an error line going away): only
 * what lands above the reader may move them, so the height the page adds to is the box's now.
 */
export function afterGrowthBelow(
	anchor: PrependAnchor,
	box: { scrollHeight: number },
): PrependAnchor {
	return { ...anchor, height: box.scrollHeight };
}

/**
 * The content's lines of text, in order: elements with words and no line inside them. A paragraph with line breaks (or
 * other inline elements without words) is one line; an inline mark with words (bold, code, a mention) is a line itself,
 * and the paragraph around it is not one; a list item with a list inside is not one. The element is read through `text`
 * and `children` only, so the rule runs without a page.
 */
export function linesOf<T>(
	root: T,
	text: (item: T) => string,
	children: (item: T) => Iterable<T>,
): T[] {
	const lines: T[] = [];
	const walk = (item: T): boolean => {
		let holdsLine = false;
		for (const child of children(item)) if (walk(child)) holdsLine = true;
		if (!holdsLine && text(item).trim() !== "") {
			lines.push(item);
			return true;
		}
		return holdsLine;
	};
	walk(root);
	return lines;
}

/**
 * The line the reader looks at, as an index into the content's lines of text: the first shown in the window, looking
 * from `after` (past the "Load older" button), whose words occur once in the content. A line that occurs once can be
 * found again once the page is in, also when the framework drew the elements anew (as it does for the turn a page
 * starts in, once the prompt that belongs to it arrives). Only lines inside the window count: when nothing shown is
 * unique, the caller keeps the place by the transcript's height instead of by a line far out of sight.
 */
export function firstUniqueShown(
	texts: readonly string[],
	tops: readonly number[],
	bottoms: readonly number[],
	edge: number,
	ceiling: number,
	after: number,
): number | undefined {
	const counts = new Map<string, number>();
	for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
	for (let i = after; i < texts.length; i++) {
		const text = texts[i];
		const top = tops[i];
		const bottom = bottoms[i];
		if (text === undefined || top === undefined || bottom === undefined) continue;
		if (top >= ceiling || bottom <= edge || counts.get(text) !== 1) continue;
		return i;
	}
	return undefined;
}

/**
 * Among lines carrying the same words once the page is in, the one meant: the one nearest to where the reader's line
 * sits then (`lineMovedTo`).
 */
export function nearestShown(tops: readonly number[], expected: number): number | undefined {
	let best: number | undefined;
	for (const top of tops) {
		if (best === undefined || Math.abs(top - expected) < Math.abs(best - expected)) best = top;
	}
	return best;
}

/**
 * Where the reader's line sits once a page is in: where it was, moved down by what the transcript gained and up by
 * every scroll since. Scrolls count because the browser's own scroll anchoring may already have done the move when the
 * caller looks (it runs with the layout), and because the reader may have scrolled meanwhile.
 */
export function lineMovedTo(lineTop: number, gained: number, scrolled: number): number {
	return lineTop + gained - scrolled;
}

/** The scroll change that puts a line back where the reader looks at it: by how far it moved in the window. */
export function shiftToShow(before: number, now: number): number {
	return now - before;
}
