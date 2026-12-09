// Old builds ran group-chat turns inside the bot's 1:1 conversation; the 1:1 chat now hides them (docs/room-conversations-plan.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type EntryDto, legacyRoomIds } from "../../src/web/dto.ts";

const user = (id: number): EntryDto => ({ id, kind: "user", text: "hi" }) as EntryDto;
const answer = (id: number): EntryDto =>
	({ id, kind: "assistant", text: "ok", toolCalls: [] }) as unknown as EntryDto;
const tool = (id: number): EntryDto =>
	({ id, kind: "tool", callId: "c", name: "bash", ok: true, text: "" }) as unknown as EntryDto;
const room = (id: number): EntryDto =>
	({ id, kind: "room", room: "r1", roomName: "Trip", from: "user" }) as EntryDto;

test("a room turn and its answer and steps are hidden, up to the next user message", () => {
	const ids = legacyRoomIds([
		user(1),
		answer(2),
		room(3),
		tool(4),
		undefined,
		answer(5),
		user(6),
		answer(7),
	]);
	assert.deepEqual(
		[...ids].sort((a, b) => a - b),
		[3, 4, 5],
	);
});

test("back-to-back room turns are all hidden; a window starting mid-turn keeps its tail", () => {
	assert.deepEqual([...legacyRoomIds([room(1), answer(2), room(3), answer(4)])], [1, 2, 3, 4]);
	assert.deepEqual([...legacyRoomIds([answer(1), user(2)])], []);
});

test("an entry with no DTO that is not an answer (a hidden input) ends the old room turn", () => {
	const hidden = { id: 4, kind: "boundary" };
	assert.deepEqual([...legacyRoomIds([room(1), answer(2), hidden, answer(5)])], [1, 2]);
});
