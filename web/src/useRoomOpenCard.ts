// Needs you on a card of a group chat opens the chat scrolled to the card (G4 S2): the card is looked up by its element id
// (`conversation:id`), older pages are loaded until it is found, and the nonce makes a repeat jump work.
import { useEffect, useRef } from "react";
import { approvalCardId } from "./approvals.ts";
import { findEntryTarget, nextEntryJumpStep } from "./desk.ts";

/** The jump `App` asks for: the card's conversation and id; `nonce` changes with every request. */
export type OpenCard = { conversation: number; id: string; nonce: number };

/** The jump `App` asks for: a message entry id inside the room log; `nonce` changes with every request. */
export type OpenRoomEntry = { id: number; nonce: number };

const ROOM_ENTRY_MAX_PAGES = 20;

/** Scroll to and focus the requested card once it is in the transcript, loading older pages until it is. */
export function useRoomOpenCard(options: {
	openCard: OpenCard | undefined;
	loaded: boolean;
	/** How many log entries are loaded: a page that arrives re-runs the lookup. */
	count: number;
	hasOlder: boolean;
	loadingOlder: boolean;
	error: string | undefined;
	loadOlder: () => Promise<void>;
	/** Stop following the end of the log: the jump places the view itself. */
	onPlaced: () => void;
}): void {
	const { openCard, loaded, count, hasOlder, loadingOlder, error, loadOlder, onPlaced } = options;
	const opened = useRef<number | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: onPlaced is a stable closure over refs
	useEffect(() => {
		if (openCard === undefined) {
			opened.current = undefined;
			return;
		}
		if (!loaded || opened.current === openCard.nonce) return;
		const card = document.getElementById(approvalCardId(openCard));
		if (card) {
			opened.current = openCard.nonce;
			onPlaced();
			card.scrollIntoView({ block: "center" });
			card.focus({ preventScroll: true });
		} else if (hasOlder && !loadingOlder && !error) void loadOlder();
	}, [openCard, loaded, count, hasOlder, loadingOlder, error, loadOlder]);
}

/** Scroll to, focus, and highlight a room message entry, stopping after `ROOM_ENTRY_MAX_PAGES` pages. */
export function useRoomOpenEntry(options: {
	container: React.RefObject<HTMLElement | null>;
	openEntry: OpenRoomEntry | undefined;
	loaded: boolean;
	needsRefetch: boolean;
	count: number;
	hasOlder: boolean;
	loadingOlder: boolean;
	error: string | undefined;
	loadOlder: () => Promise<void>;
	onBeforeLoadOlder?: () => void;
	onPlaced: () => void;
	onSettled?: (nonce: number) => void;
	onNotFound?: () => void;
	onLoadFailed?: () => void;
	onTooFar?: () => void;
}): void {
	const {
		container,
		openEntry,
		loaded,
		needsRefetch,
		count,
		hasOlder,
		loadingOlder,
		error,
		loadOlder,
		onBeforeLoadOlder,
		onPlaced,
		onSettled,
		onNotFound,
		onLoadFailed,
		onTooFar,
	} = options;
	const opened = useRef<number | undefined>(undefined);
	const triedLoad = useRef<number | undefined>(undefined);
	const jumpPages = useRef<{ nonce: number; count: number }>({ nonce: -1, count: 0 });
	const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const flashedEl = useRef<HTMLElement | undefined>(undefined);
	const settledRef = useRef(onSettled);
	settledRef.current = onSettled;
	const notFoundRef = useRef(onNotFound);
	notFoundRef.current = onNotFound;
	const loadFailedRef = useRef(onLoadFailed);
	loadFailedRef.current = onLoadFailed;
	const tooFarRef = useRef(onTooFar);
	tooFarRef.current = onTooFar;
	useEffect(
		() => () => {
			clearTimeout(flashTimer.current);
			if (flashedEl.current) {
				delete flashedEl.current.dataset.jumpFlash;
				flashedEl.current = undefined;
			}
		},
		[],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: onPlaced is a stable closure over refs
	useEffect(() => {
		if (openEntry === undefined) {
			opened.current = undefined;
			triedLoad.current = undefined;
			jumpPages.current = { nonce: -1, count: 0 };
			return;
		}
		if (jumpPages.current.nonce !== openEntry.nonce) {
			jumpPages.current = { nonce: openEntry.nonce, count: 0 };
		}
		const target = findEntryTarget<HTMLElement>(container.current, openEntry);
		const step = nextEntryJumpStep({
			nonce: openEntry.nonce,
			loaded,
			needsRefetch,
			settledNonce: opened.current,
			triedLoadNonce: triedLoad.current,
			found: target !== null,
			loadingOlder,
			error,
			nextBefore: hasOlder ? 1 : undefined,
			pagesLoaded: jumpPages.current.count,
			maxPages: ROOM_ENTRY_MAX_PAGES,
		});
		if (step.kind === "focus" && target) {
			opened.current = openEntry.nonce;
			onPlaced();
			target.scrollIntoView({ block: "center" });
			target.focus({ preventScroll: true });
			if (flashedEl.current && flashedEl.current !== target) {
				delete flashedEl.current.dataset.jumpFlash;
			}
			flashedEl.current = target;
			target.dataset.jumpFlash = "true";
			clearTimeout(flashTimer.current);
			flashTimer.current = setTimeout(() => {
				delete target.dataset.jumpFlash;
				if (flashedEl.current === target) flashedEl.current = undefined;
			}, 1800);
			settledRef.current?.(openEntry.nonce);
		} else if (step.kind === "load-older") {
			triedLoad.current = openEntry.nonce;
			jumpPages.current.count += 1;
			onBeforeLoadOlder?.();
			void loadOlder();
		} else if (step.kind === "load-failed") {
			opened.current = openEntry.nonce;
			loadFailedRef.current?.();
			settledRef.current?.(openEntry.nonce);
		} else if (step.kind === "too-far") {
			opened.current = openEntry.nonce;
			tooFarRef.current?.();
			settledRef.current?.(openEntry.nonce);
		} else if (step.kind === "not-found") {
			opened.current = openEntry.nonce;
			notFoundRef.current?.();
			settledRef.current?.(openEntry.nonce);
		}
	}, [openEntry, loaded, needsRefetch, count, hasOlder, loadingOlder, error, loadOlder, container]);
}
