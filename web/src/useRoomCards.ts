// The approval cards of the open group chat (G4 S2, S3): the one live-region announcement for a card that arrives live, and the
// re-read that makes the server expire the cards whose deadline passed.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalInfo } from "./api.ts";
import {
	type ApprovalAnnouncement,
	cardKey,
	nextApprovalAnnouncement,
	nextExpiry,
} from "./approvals.ts";
import { announcedBase, expiryWait, pendingCards } from "./room-cards.ts";
import type { RoomItem, RoomMember } from "./rooms.ts";

/**
 * The pending cards in `items` (the transcript, every loaded page), the words to announce, and the timer that reads the room
 * again at the earliest deadline. That read is all the client does for expiry: it makes the server expire every due card of
 * the room's members and append an `approval-update` for each to the room's log (`expireIn`'s room branch), and the open
 * stream carries them, so a card on an older loaded page changes too (a page read never holds updates, only the cards at
 * their place). The pending set then changes, which arms the timer for the next deadline.
 */
export function useRoomCards(options: {
	items: readonly RoomItem[];
	members: readonly RoomMember[];
	loaded: boolean;
	/** Read the newest page again: that read is what expires a card on the server. */
	refresh: () => void;
}): { pending: ApprovalInfo[]; announcement: string } {
	const { items, members, loaded, refresh } = options;
	const pending = useMemo(() => pendingCards(items), [items]);
	const viewKey = pending.map(cardKey).join(",");
	const view = useRef(pending);
	view.current = pending;
	const shown = useRef(items);
	shown.current = items;
	const known = useRef<{ keys: Set<string>; oldest: number } | undefined>(undefined);
	const [announced, setAnnounced] = useState<ApprovalAnnouncement>(undefined);
	// The loaded history is never announced, and neither is a card that arrives by loading older history (it sits above the
	// oldest entry seen before); a card that arrives live is, once, with its own question.
	// biome-ignore lint/correctness/useExhaustiveDependencies: viewKey is the trigger; the cards are read from the refs
	useEffect(() => {
		if (!loaded) return;
		const before = known.current;
		const base = announcedBase(shown.current, before?.keys, before?.oldest ?? 0);
		known.current = {
			keys: new Set(view.current.map(cardKey)),
			oldest: shown.current[0]?.key ?? 0,
		};
		setAnnounced((current) => {
			const fresh = view.current.findLast((card) => base !== undefined && !base.has(cardKey(card)));
			const name = members.find((member) => member.slug === fresh?.bot)?.name ?? fresh?.bot ?? "";
			return nextApprovalAnnouncement(name, current, base, view.current);
		});
	}, [viewKey, loaded]);

	const expiry = nextExpiry(pending);
	const tries = useRef({ expiry, count: 0 });
	const [round, setRound] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: expiry and round are the triggers
	useEffect(() => {
		if (expiry === undefined) return;
		if (tries.current.expiry !== expiry) tries.current = { expiry, count: 0 };
		const wait = expiryWait(expiry, Date.now(), tries.current.count);
		const timer = setTimeout(() => {
			tries.current.count += 1;
			refresh();
			// Arm again: when the read expired the card the deadline has moved on and this is a new timer; when it did not
			// (the server's clock is behind) it is the same deadline again, later.
			setRound((current) => current + 1);
		}, wait);
		return () => clearTimeout(timer);
	}, [expiry, round]);
	return { pending, announcement: announced?.text ?? "" };
}
