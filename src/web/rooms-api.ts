// JSON API handlers of rooms / group chat (milestone G, slice G1; docs/group-chat-design.md §6-§7). Same shape as api.ts:
// each handler returns `{ status, json }` or throws `HttpError`; the route table in app.ts adds auth, Origin and JSON checks.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryId } from "@earendil-works/pi-durable";
import { listBots, primarySlug } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { parseMentions } from "../core/mentions.ts";
import { roomTarget } from "../core/notify.ts";
import type { Rooms } from "../core/rooms.ts";
import { defaultBot, RoomError, stripRoomQuote } from "../core/rooms.ts";
import type { Room } from "../core/rooms-store.ts";
import { isReadOnly, ROOM_TITLE_MAX, roomTitle } from "../core/rooms-store.ts";
import type { ApiResult } from "./api.ts";
import { MAX_TEXT_CHARS, pageParams, spendLimitRefusal, weeklyLimitRefusal } from "./api.ts";
import { withApprovalCards } from "./approvals-api.ts";
import type { NameMap } from "./dto.ts";
import { ACTIVITY_WINDOW, previewText, roomEntryAt, roomEntryDtos } from "./dto.ts";
import { HttpError } from "./http.ts";

const ctx = BACKGROUND_CONTEXT;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** Rooms are optional in `startWebServer` (the opener installs them); without them every room route answers 503. */
export function needRooms(rooms: Rooms | undefined): Rooms {
	if (!rooms) throw new HttpError(503, "group chats are not available in this server");
	return rooms;
}

/** A refused room operation as an HTTP error: invalid 400, not_found 404, read_only / busy / limit 409. */
function httpError(error: unknown): unknown {
	if (!(error instanceof RoomError)) return error;
	const status = error.code === "invalid" ? 400 : error.code === "not_found" ? 404 : 409;
	return new HttpError(status, error.message);
}

/** Display names by slug of every registered bot (a name-less bot shows its slug with a capital, as bots.ts). */
async function nameMap(bot: BotHarness): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	for (const record of await listBots(bot.harness))
		names.set(
			record.slug,
			record.name.trim() || record.slug.charAt(0).toUpperCase() + record.slug.slice(1),
		);
	return names;
}

/**
 * Room DTOs of log entries with the current bot names, and the approval cards the log points at (G4 S2) at their place
 * with their current status: what the messages route (`live: false`) and the stream (`live: true`, which adds the
 * decisions as `approval-update`) put on the wire.
 */
export async function roomDtosFor(bot: BotHarness, log: ConversationId, live: boolean) {
	const names: NameMap = await nameMap(bot);
	return (entries: Parameters<typeof roomEntryDtos>[0]) =>
		withApprovalCards(bot, log, entries, roomEntryDtos(entries, names), live);
}

/** The room `id` and its log conversation; 404 for an unknown id. */
export async function resolveRoom(
	bot: BotHarness,
	rooms: Rooms | undefined,
	id: string,
): Promise<{ room: Readonly<Room>; conversation: Conversation }> {
	const room = await needRooms(rooms).get(id);
	const conversation = room
		? await bot.harness.conversation(room.logConversation as never, ctx)
		: undefined;
	if (!room || !conversation) throw new HttpError(404, `unknown group chat ${JSON.stringify(id)}`);
	return { room, conversation };
}

/**
 * One room in the list: `{ id, title, members: [{slug,name}], readOnly, busy, lastActivityAt, lastActivityEntryId,
 * seenEntryId, markedUnread?, preview, createdAt }`. `title` is the user's title, else the member names joined.
 * `busy` = a chain is running or waiting. `lastActivityAt` / `lastActivityEntryId` and `preview` come from the newest
 * `ACTIVITY_WINDOW` log entries (a bounded read); a bot's preview starts with its name.
 */
async function roomDto(
	bot: BotHarness,
	rooms: Rooms,
	room: Readonly<Room>,
	names: Map<string, string>,
) {
	const members = room.members.map((slug) => ({ slug, name: names.get(slug) ?? slug }));
	const conversation = await bot.harness.conversation(room.logConversation as never, ctx);
	const recent = conversation
		? (await conversation.entries({ order: "descending" }, ACTIVITY_WINDOW, undefined, ctx)).items
		: [];
	let lastActivityAt = room.createdAt;
	let lastActivityEntryId = 0;
	let preview = "";
	let seen = false;
	// `recent` is newest first, so the first entry that carries a time is the newest. A card raised counts (its
	// pointer's time): the room shows unread and moves up the list.
	for (const entry of recent) {
		const at = roomEntryAt(entry, names);
		if (!seen && at !== undefined) {
			lastActivityAt = at;
			lastActivityEntryId = entry.id as number;
			seen = true;
		}
	}
	for (const dto of roomEntryDtos(recent, names)) {
		if (preview === "" && dto.kind !== "note")
			preview = previewText(dto.kind === "bot" ? `${dto.from.name}: ${dto.text}` : dto.text);
		if (preview !== "") break;
	}
	const target = roomTarget(room.id);
	return {
		id: room.id,
		title: roomTitle(
			room,
			members.map((member) => member.name),
		),
		members,
		readOnly: isReadOnly(room),
		busy: await rooms.busy(room),
		lastActivityAt,
		lastActivityEntryId,
		seenEntryId: bot.notifications.seen.get(target) ?? null,
		...(bot.notifications.seen.isMarkedUnread(target) ? { markedUnread: true as const } : {}),
		preview,
		createdAt: room.createdAt,
	};
}

/** `GET /api/rooms`: `{ rooms }`, oldest first. */
export async function listRoomsApi(bot: BotHarness, rooms: Rooms | undefined): Promise<ApiResult> {
	const module = needRooms(rooms);
	const names = await nameMap(bot);
	const out = [];
	for (const room of await module.list()) out.push(await roomDto(bot, module, room, names));
	return { status: 200, json: { rooms: out } };
}

/**
 * `POST /api/rooms { title?, members: string[] }`: 201 `{ room }`. 400 unless 2 to 6 different, existing bots (or a
 * title over the limit); 409 at the room limit.
 */
export async function createRoomApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const module = needRooms(rooms);
	const title = body.title;
	if (title !== undefined && title !== null && typeof title !== "string")
		throw new HttpError(400, '"title" must be a string');
	const members = body.members;
	if (!Array.isArray(members) || members.some((slug) => typeof slug !== "string"))
		throw new HttpError(400, '"members" must be an array of bot slugs');
	if (typeof title === "string" && Array.from(title.trim()).length > ROOM_TITLE_MAX)
		throw new HttpError(400, `"title" is longer than ${ROOM_TITLE_MAX} characters`);
	try {
		const room = await module.create({
			...(typeof title === "string" ? { title } : {}),
			members: members as string[],
		});
		return { status: 201, json: { room: await roomDto(bot, module, room, await nameMap(bot)) } };
	} catch (error) {
		throw httpError(error);
	}
}

const PATCH_ROOM_FIELDS = new Set(["title", "addMembers", "removeMembers"]);

/**
 * `PATCH /api/rooms/:id { title?, addMembers?, removeMembers? }`: 200 `{ room }`. 400 for invalid input or < 1 / > 6
 * active members, 404 for unknown room, 409 when busy or changing members on a read-only room.
 */
export async function patchRoomApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const module = needRooms(rooms);
	for (const field of Object.keys(body)) {
		if (!PATCH_ROOM_FIELDS.has(field))
			throw new HttpError(400, `unknown field ${JSON.stringify(field)}`);
	}
	let title: string | undefined;
	if (body.title !== undefined) {
		if (typeof body.title !== "string") throw new HttpError(400, '"title" must be a string');
		const trimmed = body.title.trim();
		if (trimmed === "") throw new HttpError(400, '"title" must not be empty');
		if (Array.from(trimmed).length > ROOM_TITLE_MAX)
			throw new HttpError(400, `"title" is longer than ${ROOM_TITLE_MAX} characters`);
		title = trimmed;
	}
	const addMembers = slugList(body.addMembers, "addMembers");
	const removeMembers = slugList(body.removeMembers, "removeMembers");
	if (
		title === undefined &&
		(addMembers === undefined || addMembers.length === 0) &&
		(removeMembers === undefined || removeMembers.length === 0)
	)
		throw new HttpError(400, "nothing to update");
	try {
		const room = await module.update(id, {
			...(title !== undefined ? { title } : {}),
			...(addMembers !== undefined ? { addMembers } : {}),
			...(removeMembers !== undefined ? { removeMembers } : {}),
		});
		return { status: 200, json: { room: await roomDto(bot, module, room, await nameMap(bot)) } };
	} catch (error) {
		throw httpError(error);
	}
}

function slugList(value: unknown, field: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((slug) => typeof slug !== "string" || slug.trim() === ""))
		throw new HttpError(400, `"${field}" must be an array of bot slugs`);
	return value as string[];
}

/**
 * `GET /api/rooms/:id/messages?before=&limit=`: a page of the room's log, oldest first, as `GET /api/bots/:slug/messages`
 * (`nextBefore` when older entries exist). `busy` = a chain is running or waiting.
 */
export async function roomMessagesApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	id: string,
	url: URL,
): Promise<ApiResult> {
	const { room, conversation } = await resolveRoom(bot, rooms, id);
	// Cards are expired on read, like the inbox's list (`withApprovalCards` only reads the stored status); a bot that
	// left the room keeps its conversation here, and its card still sits in the thread.
	for (const [slug, convId] of Object.entries(room.convs ?? {}))
		await bot.approvals.expireDue(slug, convId as unknown as ConversationId);
	const { before, limit } = pageParams(url);
	const page = await conversation.entries(
		{
			order: "descending",
			...(before !== undefined ? { maxEntryId: (before - 1) as EntryId } : {}),
		},
		limit + 1,
		undefined,
		ctx,
	);
	const hasMore = page.items.length > limit;
	const items = page.items.slice(0, limit); // newest first
	const oldest = items[items.length - 1];
	items.reverse();
	return {
		status: 200,
		json: {
			entries: await (await roomDtosFor(bot, conversation.id, false))(items),
			...(hasMore && oldest ? { nextBefore: oldest.id as number } : {}),
			busy: await needRooms(rooms).busy(room),
		},
	};
}

/**
 * `POST /api/rooms/:id/messages { text, requestId }`: the user's message; starts the bots' answers (202
 * `{ entryId, requestId, to, duplicate }`). The same `requestId` again returns the first entry and starts nothing.
 * 404 unknown room, 400 for bad input, 409 for a room with no bots left or while 3 messages already wait.
 */
export async function postRoomMessageApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const module = needRooms(rooms);
	const { room } = await resolveRoom(bot, rooms, id); // 404 first
	const text = requiredString(body, "text", MAX_TEXT_CHARS);
	const requestId = requiredString(body, "requestId", 100);
	if (!REQUEST_ID.test(requestId))
		throw new HttpError(400, '"requestId" must be 1-100 characters of A-Z a-z 0-9 . _ : -');
	const requestKey = `web:${requestId}`;
	// Upfront spend-limit gate (PLAN Open problems): refuse before writing a log entry or starting a chain when every
	// addressed bot is blocked. A retry of an already-accepted requestId is not new and goes straight to `module.post`.
	if (room.members.length > 0 && !room.requests.some((known) => known.request === requestKey)) {
		const bots = await listBots(bot.harness);
		const bySlug = new Map(bots.map((record) => [record.slug, record]));
		const members = room.members.flatMap((slug) => {
			const record = bySlug.get(slug);
			return record
				? [
						{
							slug,
							name:
								record.name.trim() || record.slug.charAt(0).toUpperCase() + record.slug.slice(1),
						},
					]
				: [];
		});
		const to = parseMentions(stripRoomQuote(text), members);
		const answerers =
			to.length > 0 ? to : [defaultBot(room.members, await primarySlug(bot.harness))];
		const addressedBots = answerers.flatMap((slug) => {
			const record = bySlug.get(slug);
			return record ? [record] : [];
		});
		if (addressedBots.length > 0) {
			const reasons = await Promise.all(
				addressedBots.map((record) => bot.usage.blockReason(record.conversationId)),
			);
			if (reasons.every((reason) => reason !== undefined)) {
				if (reasons.includes("monthly"))
					throw new HttpError(409, spendLimitRefusal((await bot.usage.limit()).resetsOn));
				const [first] = addressedBots;
				if (first) {
					const weekly = await bot.usage.botLimit(first.slug);
					throw new HttpError(409, weeklyLimitRefusal(first.name || first.slug, weekly.resetsOn));
				}
			}
		}
	}
	try {
		const result = await module.post(id, text, requestKey);
		return {
			status: 202,
			json: { entryId: result.entry, requestId, to: result.to, duplicate: result.duplicate },
		};
	} catch (error) {
		throw httpError(error);
	}
}

/** `POST /api/rooms/:id/stop` (also `/abort`): stop the bots' running and waiting answers; `{ ok, stopped }`. */
export async function stopRoomApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	id: string,
): Promise<ApiResult> {
	await resolveRoom(bot, rooms, id);
	try {
		return { status: 200, json: { ok: true, stopped: await needRooms(rooms).stop(id) } };
	} catch (error) {
		throw httpError(error);
	}
}

/**
 * `DELETE /api/rooms/:id`: stop its chains and delete the room. The bots and their own chats stay; the room's log is
 * dropped from every list (pi-durable cannot delete a conversation, so it stays in storage, unreachable).
 */
export async function deleteRoomApi(
	bot: BotHarness,
	rooms: Rooms | undefined,
	id: string,
): Promise<ApiResult> {
	await resolveRoom(bot, rooms, id);
	try {
		await needRooms(rooms).remove(id);
		bot.notifications.forget(roomTarget(id));
		return { status: 200, json: { ok: true } };
	} catch (error) {
		throw httpError(error);
	}
}

function requiredString(body: Record<string, unknown>, field: string, max: number): string {
	const value = body[field];
	if (typeof value !== "string") throw new HttpError(400, `"${field}" is required`);
	const trimmed = value.trim();
	if (trimmed === "") throw new HttpError(400, `"${field}" must not be empty`);
	if (trimmed.length > max) throw new HttpError(400, `"${field}" is longer than ${max} characters`);
	return trimmed;
}
