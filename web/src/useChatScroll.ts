// Transcript scroll anchoring, stick-to-bottom tracking, and entry/approval jump scrolling.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { approvalCardId } from "./approvals.ts";
import { findEntryTarget, nextEntryJumpStep } from "./desk.ts";
import {
	afterGrowthBelow,
	anchorHere,
	anchorStep,
	type PrependAnchor,
	placeAfterPrepend,
} from "./prepend-anchor.ts";
import { isReaderScroll, moveToOwnEnd, nextSeenThrough, type OwnEnd } from "./stick-on-resize.ts";
import { useShownPlace } from "./useShownPlace.ts";
import { useStickOnResize } from "./useStickOnResize.ts";

/** Keep transcript scroll anchored when older pages prepend, follow live turns and the owner's own new message, and jump to targeted entries/cards. */
export function useChatScroll(options: {
	entriesLength: number;
	firstKey: number;
	/** The newest loaded entry's id, whatever its kind: the chat starts as having brought everything up to it into view. */
	newestEntryId: number;
	/** The id of the owner's newest own message among the loaded entries (undefined when there is none): a newer one is followed. */
	lastOwnEntry: number | undefined;
	liveSig: string;
	loaded: boolean;
	needsRefetch: boolean;
	nextBefore: number | undefined;
	loadingOlder: boolean;
	error: string | undefined;
	loadOlder: () => Promise<void>;
	openEntry: { id: number; fallbackId?: number; nonce: number } | undefined;
	pendingTarget?: boolean;
	pendingTargetFailed?: boolean;
	targetVersion?: number;
	onEntryNotFound?: () => void;
	onEntryLoadFailed?: () => void;
	onEntryTooFar?: () => void;
	onEntrySettled?: (nonce: number) => void;
	openCard: { conversation: number; id: string; nonce: number } | undefined;
}): {
	scroller: RefObject<HTMLDivElement | null>;
	stickToBottom: () => void;
	/** Release bottom-following before an in-place disclosure so opening a step row never pulls the row up. */
	unstick: () => void;
	/** True while the reader is scrolled at least 40px above the newest end of the transcript. */
	awayFromBottom: boolean;
	/** Snap immediately to the newest end and resume following new output. */
	jumpToBottom: () => void;
	onScroll: (el: HTMLDivElement) => void;
	older: () => Promise<void>;
} {
	const {
		entriesLength,
		firstKey,
		newestEntryId,
		lastOwnEntry,
		liveSig,
		loaded,
		needsRefetch,
		nextBefore,
		loadingOlder,
		error,
		loadOlder,
		openEntry,
		pendingTarget,
		pendingTargetFailed,
		targetVersion,
		onEntryNotFound,
		onEntryLoadFailed,
		onEntryTooFar,
		onEntrySettled,
		openCard,
	} = options;
	const scroller = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const [awayFromBottom, setAwayFromBottom] = useState(false);
	const syncAway = useCallback((next: boolean): void => {
		setAwayFromBottom((prev) => (prev === next ? prev : next));
	}, []);
	const anchor = useRef<PrependAnchor | undefined>(undefined);
	// A "Load older messages" load in flight: a pending anchor is kept through it and dropped once it ended with nothing
	// prepended. React commits the prepended page after the click's continuation has run, so the anchor cannot be cleared there.
	const paging = useRef(false);
	// The newest entry the chat has brought into view: everything on the first loaded page, then each own message it
	// followed. An own message that an older page adds later is older than this, so it never counts as new.
	const seenThrough = useRef<number | undefined>(undefined);
	// Where the chat itself last scrolled to (its end then): its own scroll event must not count as the reader scrolling.
	const own = useRef<OwnEnd | undefined>(undefined);
	// A line of the composer's own (what Stop ended, a sending error), or a card that grows with no new entry, changes the
	// scroller or its content without an entry: the effect below does not run. While an older page loads, whatever makes
	// the chat taller below (live output, with no entry change of its own) must not be taken for the page.
	const resizeHears = useCallback(() => {
		const el = scroller.current;
		if (el && anchor.current) anchor.current = afterGrowthBelow(anchor.current, el);
		if (el) {
			const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
			if (atBottom) syncAway(false);
			else if (!stick.current) syncAway(true);
		}
	}, [syncAway]);
	useStickOnResize(scroller, stick, own, resizeHears);
	// What the reader looks at while older entries load. The anchor above is the fallback for when that text is gone.
	const shownPlace = useShownPlace(scroller);
	const forgetShown = useRef(shownPlace.forget);
	forgetShown.current = shownPlace.forget;
	const entryNotFound = useRef(onEntryNotFound);
	entryNotFound.current = onEntryNotFound;
	const entryLoadFailed = useRef(onEntryLoadFailed);
	entryLoadFailed.current = onEntryLoadFailed;
	const entryTooFar = useRef(onEntryTooFar);
	entryTooFar.current = onEntryTooFar;
	const entrySettled = useRef(onEntrySettled);
	entrySettled.current = onEntrySettled;
	const jumpFlashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const flashedEl = useRef<HTMLElement | undefined>(undefined);
	useEffect(
		() => () => {
			clearTimeout(jumpFlashTimer.current);
			if (flashedEl.current) {
				delete flashedEl.current.dataset.jumpFlash;
				flashedEl.current = undefined;
			}
		},
		[],
	);

	// Older entries were prepended: keep what the reader looks at where it is. The owner's own new message: follow it
	// wherever the reader was. Other new output: follow it while at the bottom.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on every transcript/live change by design
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		const sight = nextSeenThrough(seenThrough.current, loaded, newestEntryId, lastOwnEntry);
		seenThrough.current = sight.seen;
		if (sight.follow) {
			syncAway(false);
			stick.current = true;
			// The reader's own message wins over an older page they asked for just before: that page must not pull them back.
			anchor.current = undefined;
			shownPlace.forget();
		}
		const pending = anchor.current;
		if (pending) {
			const step = anchorStep(pending, firstKey, paging.current);
			if (step === "place") {
				// By the element the reader looks at, when it is still there: a job card drawn at its first entry moves from
				// below the reader to above without changing the transcript's height.
				if (!shownPlace.restore(pending.height)) el.scrollTop = placeAfterPrepend(el, pending);
				// One load can bring several pages, each its own render: the next page needs the anchor again.
				anchor.current = paging.current ? anchorHere(el, firstKey) : undefined;
				if (!paging.current) shownPlace.forget();
				return;
			}
			if (step === "drop") {
				anchor.current = undefined;
				shownPlace.forget();
			}
			// Live output landed below while the page loads: only what lands above may move the reader.
			else anchor.current = afterGrowthBelow(pending, el);
		}
		if (stick.current) moveToOwnEnd(el, own);
	}, [entriesLength, firstKey, newestEntryId, lastOwnEntry, liveSig, loadingOlder, loaded]);

	const openedEntry = useRef<number | undefined>(undefined);
	const triedLoadNonce = useRef<number | undefined>(undefined);
	const jumpPages = useRef<{ nonce: number; count: number }>({ nonce: -1, count: 0 });
	useEffect(() => {
		void targetVersion;
		if (openEntry === undefined) {
			openedEntry.current = undefined;
			triedLoadNonce.current = undefined;
			jumpPages.current = { nonce: -1, count: 0 };
			return;
		}
		if (jumpPages.current.nonce !== openEntry.nonce) {
			jumpPages.current = { nonce: openEntry.nonce, count: 0 };
		}
		const question = findEntryTarget<HTMLElement>(scroller.current, openEntry);
		const step = nextEntryJumpStep({
			nonce: openEntry.nonce,
			loaded,
			needsRefetch,
			settledNonce: openedEntry.current,
			triedLoadNonce: triedLoadNonce.current,
			found: question !== null,
			pendingTarget,
			pendingTargetFailed,
			loadingOlder,
			error,
			nextBefore,
			pagesLoaded: jumpPages.current.count,
			maxPages: 20,
		});
		if (step.kind === "focus" && question) {
			openedEntry.current = openEntry.nonce;
			stick.current = false;
			question.scrollIntoView({ block: "center" });
			question.focus({ preventScroll: true });
			if (flashedEl.current && flashedEl.current !== question) {
				delete flashedEl.current.dataset.jumpFlash;
			}
			flashedEl.current = question;
			question.dataset.jumpFlash = "true";
			clearTimeout(jumpFlashTimer.current);
			jumpFlashTimer.current = setTimeout(() => {
				delete question.dataset.jumpFlash;
				if (flashedEl.current === question) flashedEl.current = undefined;
			}, 1800);
			entrySettled.current?.(openEntry.nonce);
		} else if (step.kind === "load-older") {
			triedLoadNonce.current = openEntry.nonce;
			jumpPages.current.count += 1;
			// The jump places the card itself: a reader's pending "Load older" anchor must not move that page.
			anchor.current = undefined;
			forgetShown.current();
			void loadOlder();
		} else if (step.kind === "load-failed") {
			openedEntry.current = openEntry.nonce;
			entryLoadFailed.current?.();
			entrySettled.current?.(openEntry.nonce);
		} else if (step.kind === "too-far") {
			openedEntry.current = openEntry.nonce;
			entryTooFar.current?.();
			entrySettled.current?.(openEntry.nonce);
		} else if (step.kind === "not-found") {
			openedEntry.current = openEntry.nonce;
			entryNotFound.current?.();
			entrySettled.current?.(openEntry.nonce);
		}
	}, [
		openEntry,
		loaded,
		needsRefetch,
		nextBefore,
		loadingOlder,
		error,
		loadOlder,
		pendingTarget,
		pendingTargetFailed,
		targetVersion,
	]);

	// The inbox's jump to an approval card (issue 29): the card may be an ask entry in the timeline or one of the strip's
	// cards above the composer, so the id (approvalCardId) is looked up document-wide; the nonce makes a repeat jump work.
	const openedCard = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (openCard === undefined) {
			openedCard.current = undefined;
			return;
		}
		if (!loaded || openedCard.current === openCard.nonce) return;
		const card = document.getElementById(
			approvalCardId({ conversation: openCard.conversation, id: openCard.id }),
		);
		if (card) {
			openedCard.current = openCard.nonce;
			stick.current = false;
			card.scrollIntoView({ block: "center" });
			card.focus({ preventScroll: true });
		} else if (!loadingOlder && !error && nextBefore !== undefined) {
			anchor.current = undefined;
			forgetShown.current();
			void loadOlder();
		}
	}, [openCard, loaded, nextBefore, loadingOlder, error, loadOlder]);

	const older = async (): Promise<void> => {
		const el = scroller.current;
		// A second click before the button is disabled would end the first load's mark early.
		if (!el || paging.current) return;
		anchor.current = anchorHere(el, firstKey);
		shownPlace.remember();
		paging.current = true;
		try {
			await loadOlder();
		} finally {
			paging.current = false;
		}
	};

	const stickToBottom = (): void => {
		stick.current = true;
		syncAway(false);
	};

	const jumpToBottom = useCallback((): void => {
		stick.current = true;
		// Mirror sight.follow so an in-flight "Load older" page cannot yank the reader back up after they jumped down.
		anchor.current = undefined;
		forgetShown.current();
		syncAway(false);
		// Reuse moveToOwnEnd so the jump's own scroll event is not treated as a reader scroll up.
		const box = scroller.current;
		if (box) moveToOwnEnd(box, own);
	}, [syncAway]);

	const unstick = (): void => {
		stick.current = false;
		own.current = undefined;
	};

	const onScroll = (el: HTMLDivElement): void => {
		// The chat's jump to the end of a new entry reports itself as a scroll event. If something grew in the same frame
		// (a job card), that event finds the chat short of its new end: not the reader scrolling up.
		if (isReaderScroll(el, own)) {
			// A reader who moves while older entries load still gets to look at the same content once they are in.
			if (anchor.current) anchor.current.top = el.scrollTop;
			shownPlace.follow();
			stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
			syncAway(!stick.current);
		}
	};

	return { scroller, stickToBottom, unstick, awayFromBottom, jumpToBottom, onScroll, older };
}
