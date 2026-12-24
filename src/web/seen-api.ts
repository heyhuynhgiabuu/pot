// `POST /api/seen { target, entryId }` (M7b1, docs/m7-design.md N1): the owner has looked at a chat up to this entry.
// `target` is a bot slug or `room:<id>`; `entryId` a positive integer no newer than the chat's newest entry (a made-up
// id would silence later notifications). The marker only moves forward; an older id is a no-op, not an error: two
// devices reporting out of order are both right. Session, Origin and JSON rules are the router's.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { BotHarness } from "../core/harness.ts";
import { roomTarget } from "../core/notify.ts";
import type { Rooms } from "../core/rooms.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";
import { resolveRoom } from "./rooms-api.ts";

const ctx = BACKGROUND_CONTEXT;

async function resolveTarget(
	bot: BotHarness,
	rooms: Rooms | undefined,
	target: unknown,
): Promise<{ key: string; conversation: Conversation }> {
	if (typeof target !== "string" || target === "" || target.length > 64)
		throw new HttpError(400, '"target" must be a bot address or "room:<id>"');
	if (target.startsWith("room:")) {
		const resolved = await resolveRoom(bot, rooms, target.slice("room:".length));
		return { key: roomTarget(resolved.room.id), conversation: resolved.conversation };
	}
	return { key: target, conversation: (await resolveBot(bot, target)).conversation };
}

/** Advance the owner's monotonic seen marker for `target` and clear any unread override at or below `entryId`. */
export async function seenApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	body: Record<string, unknown>,
	onUnreadCleared?: (target: string) => void,
): Promise<ApiResult> {
	for (const field of Object.keys(body))
		if (field !== "target" && field !== "entryId")
			throw new HttpError(400, `unknown field ${JSON.stringify(field)}`);
	const { target, entryId } = body;
	if (typeof entryId !== "number" || !Number.isSafeInteger(entryId) || entryId < 1)
		throw new HttpError(400, '"entryId" must be a positive whole number');
	const { key, conversation } = await resolveTarget(bot, rooms, target);
	const newest = (await conversation.entries({ order: "descending" }, 1, undefined, ctx)).items[0];
	if (!newest || entryId > (newest.id as number))
		throw new HttpError(400, '"entryId" is newer than anything in this chat');
	// `seen.subscribe` only fires when `seen_markers` advances; emit separately if only an unread override cleared.
	const wasUnread = bot.notifications.seen.isMarkedUnread(key);
	const moved = bot.notifications.seen.advance(key, entryId);
	if (!moved && wasUnread && !bot.notifications.seen.isMarkedUnread(key)) {
		onUnreadCleared?.(key);
	}
	return { status: 200, json: { target: key, entryId: bot.notifications.seen.get(key) } };
}

/** Set or clear the persisted cross-device "Mark as unread" override without rolling back `seen_markers`. */
export async function unreadApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	body: Record<string, unknown>,
	onUnreadChanged?: (target: string) => void,
): Promise<ApiResult> {
	for (const field of Object.keys(body))
		if (field !== "target" && field !== "unread")
			throw new HttpError(400, `unknown field ${JSON.stringify(field)}`);
	const { target, unread } = body;
	if (typeof unread !== "boolean") throw new HttpError(400, '"unread" must be a boolean');
	const { key, conversation } = await resolveTarget(bot, rooms, target);
	const wasUnread = bot.notifications.seen.isMarkedUnread(key);
	if (unread) {
		const newest = (await conversation.entries({ order: "descending" }, 1, undefined, ctx))
			.items[0];
		bot.notifications.seen.markUnread(key, (newest?.id as number | undefined) ?? 0);
	} else {
		bot.notifications.seen.clearUnread(key);
	}
	const nowUnread = bot.notifications.seen.isMarkedUnread(key);
	if (wasUnread !== nowUnread) onUnreadChanged?.(key);
	return {
		status: 200,
		json: { target: key, markedUnread: nowUnread },
	};
}
