// Keep a transcript that is at its end at its end when its box or its content changes size (docs/design.md §7);
// useStickOnResize.ts binds the rule to a chat's scroller.
/** What the follower reads and moves: a scroll box's end is its `scrollHeight`. */
export interface ScrollEndBox {
	scrollTop: number;
	scrollHeight: number;
}

/** Call `resized` on every size change of the box or of its content, and return what stops the watching. */
export type WatchResize = (resized: () => void) => () => void;

/** Where the chat itself last put the scroll box (its end at that moment), and how tall the chat was then. */
export interface OwnEnd {
	top: number;
	content: number;
}

/** Put `box` at its end and remember it as the chat's own move, not the reader's. */
export function moveToOwnEnd(box: ScrollEndBox, own: { current: OwnEnd | undefined }): void {
	box.scrollTop = box.scrollHeight;
	own.current = { top: box.scrollTop, content: box.scrollHeight };
}

/**
 * Whether a scroll event finds the box where the chat's own last move left it, with the chat taller since. That event
 * is the chat's move arriving late, after something grew in the same frame (a job card with the entry it came in), and
 * it says nothing about the reader: left to the distance rule it would count the reader as scrolled up. A reader's own
 * scroll, or the chat's move with the chat unchanged, is not stale: the distance rule decides.
 */
export function isStaleOwnMove(box: ScrollEndBox, own: OwnEnd | undefined): boolean {
	return own !== undefined && box.scrollTop === own.top && box.scrollHeight > own.content;
}

/**
 * Whether a scroll event is the reader's and the chat's distance rule should run: anything but the chat's own late
 * jump (`isStaleOwnMove`). A reader's event clears the chat's record, so a reader who later comes back to that exact
 * position after a small growth is judged by distance like any other scroll, not silenced by the old record.
 */
export function isReaderScroll(box: ScrollEndBox, own: { current: OwnEnd | undefined }): boolean {
	if (isStaleOwnMove(box, own.current)) return false;
	own.current = undefined;
	return true;
}

/**
 * Follow the end of `box` whenever `watch` reports a resize, only while `stuck()` says the reader is at the end.
 * A change above the reader's end (a line of the composer's own, a card that fills in, an image that loads) moves the
 * end out of view, and no scroll event follows: without this the last line waits out of sight until the next entry.
 * `resized`, when given, hears of every resize first (a chat with a pending "Load older" anchor updates it there).
 * Returns the stop function.
 */
export function followEndOnResize(
	box: ScrollEndBox,
	stuck: () => boolean,
	watch: WatchResize,
	own: { current: OwnEnd | undefined },
	resized?: () => void,
): () => void {
	return watch(() => {
		resized?.();
		if (stuck()) moveToOwnEnd(box, own);
	});
}

/** How far a chat has brought entries into view, and whether the owner's newest own message is new to it. */
export interface SeenThrough {
	/** The newest entry id brought into view; undefined until the first page is loaded. */
	seen: number | undefined;
	/** The owner's newest own message is newer than everything seen: follow it. */
	follow: boolean;
}

/**
 * The first loaded page counts as seen, whichever entries it holds (a chat mounts empty, so this cannot be read off the
 * first render). After that, an own message newer than everything seen so far is followed (sending from higher up: the
 * composer, a card, Retry), wherever the reader was; an own message that an older page adds later is older than that,
 * so it never counts. `own` is undefined when the loaded entries hold no own message.
 */
export function nextSeenThrough(
	seen: number | undefined,
	loaded: boolean,
	newest: number,
	own: number | undefined,
): SeenThrough {
	if (seen === undefined) return { seen: loaded ? newest : undefined, follow: false };
	if (own === undefined) return { seen, follow: false };
	return own > seen ? { seen: own, follow: true } : { seen, follow: false };
}
