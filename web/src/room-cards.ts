// The pure rules behind a group chat's card announcement and expiry re-read (G4 S2/S3); the React part is useRoomCards.ts.
import type { ApprovalInfo } from "./api.ts";
import { cardKey, EXPIRY_SLACK_MS } from "./approvals.ts";
import type { RoomItem } from "./rooms.ts";

/** The first re-read after a deadline that the server has not applied yet (a clock apart), doubled each time up to the cap. */
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

/**
 * The cards `useRoomCards` treats as already known when it looks for a card that arrived live: the ones it saw before
 * (`known`) plus every pending card placed above `oldest`, the oldest entry id loaded at that time. A card from a page of
 * older history (load older, a Needs you jump) sits above it; a card that arrives live is newer than everything loaded.
 * `known` undefined (the first read: the loaded history) stays undefined, so nothing is announced.
 */
export function announcedBase(
	items: readonly RoomItem[],
	known: ReadonlySet<string> | undefined,
	oldest: number,
): Set<string> | undefined {
	if (known === undefined) return undefined;
	const base = new Set(known);
	for (const item of items)
		if (item.type === "approval" && item.approval.status === "pending" && item.key < oldest)
			base.add(cardKey(item.approval));
	return base;
}

/** The pending cards of the transcript, every loaded page included. */
export function pendingCards(items: readonly RoomItem[]): ApprovalInfo[] {
	return items.flatMap((item) =>
		item.type === "approval" && item.approval.status === "pending" ? [item.approval] : [],
	);
}

/**
 * How long to wait before reading the room again for the deadline `expiry`. A deadline still ahead waits for it (and a
 * second of slack for the server's clock). One that has passed without the card changing means the server has not applied
 * it yet: ask again, later each time (`tries` reads so far), so a card that never expires cannot make a hot loop.
 */
export function expiryWait(expiry: number, now: number, tries: number): number {
	if (expiry > now) return Math.min(2 ** 31 - 1, expiry - now + EXPIRY_SLACK_MS);
	return Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** tries);
}
