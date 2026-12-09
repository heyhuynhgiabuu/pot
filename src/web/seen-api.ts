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

export async function seenApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	for (const field of Object.keys(body))
		if (field !== "target" && field !== "entryId")
			throw new HttpError(400, `unknown field ${JSON.stringify(field)}`);
	const { target, entryId } = body;
	if (typeof target !== "string" || target === "" || target.length > 64)
		throw new HttpError(400, '"target" must be a bot address or "room:<id>"');
	if (typeof entryId !== "number" || !Number.isSafeInteger(entryId) || entryId < 1)
		throw new HttpError(400, '"entryId" must be a positive whole number');
	let conversation: Conversation;
	let key = target;
	if (target.startsWith("room:")) {
		const resolved = await resolveRoom(bot, rooms, target.slice("room:".length));
		conversation = resolved.conversation;
		key = roomTarget(resolved.room.id);
	} else {
		conversation = (await resolveBot(bot, target)).conversation;
	}
	const newest = (await conversation.entries({ order: "descending" }, 1, undefined, ctx)).items[0];
	if (!newest || entryId > (newest.id as number))
		throw new HttpError(400, '"entryId" is newer than anything in this chat');
	bot.notifications.seen.advance(key, entryId);
	return { status: 200, json: { target: key, entryId: bot.notifications.seen.get(key) } };
}
