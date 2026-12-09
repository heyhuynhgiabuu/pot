// Needs you on a card of a group chat opens the chat scrolled to the card (G4 S2): the card is looked up by its element id
// (`conversation:id`), older pages are loaded until it is found, and the nonce makes a repeat jump work.
import { useEffect, useRef } from "react";
import { approvalCardId } from "./approvals.ts";

/** The jump `App` asks for: the card's conversation and id; `nonce` changes with every request. */
export type OpenCard = { conversation: number; id: string; nonce: number };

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
