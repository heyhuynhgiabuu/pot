// Room conversations, slices 1 + 2 + 3 (docs/room-conversations-plan.md): a room turn runs in its own conversation per
// (room, bot), bound to the bot, and never touches the bot's 1:1 conversation; a role or model change reaches it; a room
// turn waits while the bot's other conversations run; delete bot / delete room unbind; leaving keeps the conversation.
// Faux provider, sandbox off; every assertion reads stored entries, docs and agents.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
	BotBusyError,
	botBySlug,
	botForConversation,
	botInstructions,
	createBot,
	deleteBot,
	ensureRoomConversation,
	PRIMARY_SLUG,
	setBotAllowHosts,
	setBotModel,
	updateBot,
} from "../src/core/bots.ts";
import { turnRequestId } from "../src/core/rooms.ts";
import { ROOM_ENTRY_KIND, ROOM_MSG_KIND, RoomDoc, readRoom } from "../src/core/rooms-store.ts";
import { usageApi } from "../src/web/api.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";
import {
	logEntries,
	logLines,
	newScript,
	openRoomsBot,
	type RoomsBot,
	type Script,
} from "./helpers/rooms-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

async function withRooms(
	run: (env: { bot: RoomsBot; script: Script; reopen: () => Promise<RoomsBot> }) => Promise<void>,
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-convs-"));
	const script = newScript();
	let bot = await openRoomsBot(dataDir, { script });
	try {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir });
		await createBot(bot.harness, { slug: "kairos", role: "Kairos.", dataDir });
		await run({
			get bot() {
				return bot;
			},
			script,
			reopen: async () => {
				await bot.close();
				bot = await openRoomsBot(dataDir, { script });
				return bot;
			},
		});
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

let counter = 0;
const post = (bot: RoomsBot, room: string, text: string) =>
	bot.rooms.post(room, text, `rc${++counter}`);

const chainsDone = async (bot: RoomsBot, log: number, count: number) => {
	const page = await bot.harness.commit(
		(tx) =>
			tx.scanTasks(
				{ conversationId: log as unknown as ConversationId, kind: "pibot.room-chain" },
				500,
			),
		ctx,
	);
	return (
		page.items.length === count && page.items.every((task) => task.state.status === "terminal")
	);
};

async function entriesOf(bot: RoomsBot, conversationId: ConversationId) {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId, order: "ascending" }, 500),
		ctx,
	);
	return page.items;
}

/** Every conversation in the store (ids), oldest first. */
async function allConversations(bot: RoomsBot): Promise<number[]> {
	const page = await bot.harness.commit((tx) => tx.scanConversations({}, 500), ctx);
	return page.items.map((record) => Number(record.id));
}

async function roomConversationOf(bot: RoomsBot, roomId: string, slug: string) {
	const id = (await readRoom(bot.harness, roomId))?.convs?.[slug];
	assert.ok(id !== undefined, `${slug} has a conversation in room ${roomId}`);
	return id as unknown as ConversationId;
}

test("a room turn leaves the bot's 1:1 conversation untouched; the room log still records the answer", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		const scout = await botBySlug(bot.harness, "scout");
		const kairos = await botBySlug(bot.harness, "kairos");
		assert.ok(scout && kairos);
		const before = {
			scout: (await entriesOf(bot, scout.conversationId)).length,
			kairos: (await entriesOf(bot, kairos.conversationId)).length,
		};
		await post(bot, room.id, "@scout hi");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "the chain ends");
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @scout hi",
			"scout: answer from scout",
		]);
		const oneToOne = await entriesOf(bot, scout.conversationId);
		assert.equal(oneToOne.length, before.scout, "scout's 1:1 got no entry at all");
		assert.ok(oneToOne.every((entry) => entry.kind !== ROOM_ENTRY_KIND));
		assert.equal(
			(await entriesOf(bot, kairos.conversationId)).length,
			before.kairos,
			"kairos's floor turn did not touch its 1:1 either",
		);
		// The turn is in the room conversation: the typed entry, the user turn and the answer.
		const inRoom = await entriesOf(bot, await roomConversationOf(bot, room.id, "scout"));
		assert.equal(inRoom.filter((entry) => entry.kind === ROOM_ENTRY_KIND).length, 1);
		assert.ok(
			inRoom.some((entry) => entry.model?.[0]?.role === "assistant"),
			"scout's answer lives in the room conversation",
		);
	});
});

test("the room conversation is bound to the bot and carries its instructions and model", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await post(bot, room.id, "@scout hi @pi hello");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "the chain ends");
		for (const slug of ["scout", PRIMARY_SLUG]) {
			const record = await botBySlug(bot.harness, slug);
			assert.ok(record);
			const id = await roomConversationOf(bot, room.id, slug);
			assert.notEqual(id, record.conversationId);
			assert.equal((await botForConversation(bot.harness, id))?.slug, slug, "bound to the bot");
			assert.deepEqual(record.roomConversations, { [room.id]: id }, "the bot's index lists it");
			const own = await (await bot.harness.conversation(record.conversationId, ctx))?.agent(ctx);
			const agent = await (await bot.harness.conversation(id, ctx))?.agent(ctx);
			assert.deepEqual(agent?.model, own?.model, "the model of the bot's own conversation");
			assert.deepEqual(agent?.model, { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID });
			assert.equal(
				agent?.instructions,
				slug === PRIMARY_SLUG ? record.role : botInstructions(record.role),
				"the same rule as updateBot: the primary bot keeps the plain role",
			);
			assert.equal(agent?.instructions, own?.instructions, "equal to the 1:1 conversation's");
		}
	});
});

test("a bot's room turns reuse one conversation per room; the same bot in two rooms has two", async () => {
	await withRooms(async ({ bot }) => {
		const a = await bot.rooms.create({ members: ["scout", "kairos"] });
		const b = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, a.id, "@scout one");
		await until(() => chainsDone(bot, a.logConversation, 1), 10_000, "chain 1 ends");
		const first = await roomConversationOf(bot, a.id, "scout");
		await post(bot, a.id, "@scout two");
		await until(() => chainsDone(bot, a.logConversation, 2), 10_000, "chain 2 ends");
		assert.equal(await roomConversationOf(bot, a.id, "scout"), first, "the second turn reuses it");
		const turns = (await entriesOf(bot, first)).filter((entry) => entry.kind === ROOM_ENTRY_KIND);
		assert.equal(turns.length, 2, "both turns are in it");
		await post(bot, b.id, "@scout three");
		await until(() => chainsDone(bot, b.logConversation, 1), 10_000, "room b chain ends");
		const other = await roomConversationOf(bot, b.id, "scout");
		assert.notEqual(other, first, "another room, another conversation");
		const scout = await botBySlug(bot.harness, "scout");
		assert.deepEqual(scout?.roomConversations, { [a.id]: first, [b.id]: other });
		assert.equal((await entriesOf(bot, other)).filter((e) => e.kind === ROOM_ENTRY_KIND).length, 1);
	});
});

test("restart mid-turn: one room conversation per (room, bot) and one submission per request id", async () => {
	await withRooms(async (env) => {
		const { script } = env;
		let bot = env.bot;
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		let hung = false;
		script.reply = (me, _content, signal) => {
			if (me === "scout" && !hung) {
				hung = true;
				return new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("closed"))),
				);
			}
			return fauxAssistantMessage(me === "scout" ? "scout after" : "");
		};
		const { entry } = await post(bot, room.id, "@scout hi");
		await until(() => script.calls.some((call) => call.me === "scout"), 5000, "scout starts");
		const created = await roomConversationOf(bot, room.id, "scout");
		const count = (await allConversations(bot)).length;

		bot = await env.reopen();
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the chain ends");
		assert.equal(await roomConversationOf(bot, room.id, "scout"), created, "the same conversation");
		// root + scout + kairos + the log + one room conversation each for scout and (floor) kairos.
		assert.equal(
			(await allConversations(bot)).length,
			count + 1,
			"only kairos's floor turn added one",
		);
		const scout = await botBySlug(bot.harness, "scout");
		assert.deepEqual(scout?.roomConversations, { [room.id]: created });
		const turns = (await entriesOf(bot, created)).filter((e) => e.kind === ROOM_ENTRY_KIND);
		assert.equal(turns.length, 1, "one room turn entry");
		const submission = await bot.harness.commit(
			(tx) => tx.submissionByRequest(created, turnRequestId(room.id, entry, "scout")),
			ctx,
		);
		assert.equal(submission?.status, "done");
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @scout hi",
			"scout: scout after",
		]);
	});
});

test("a conversation created by the first step before a crash is found, not created again", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		// The state after step 1's commit and before the submission commit: the pointer and the bot's index exist.
		const made = await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(RoomDoc, room.id, room.id);
			const id = await ensureRoomConversation(tx, "scout", room.id);
			assert.ok(id !== undefined);
			doc.convs = { scout: Number(id) };
			// Calling it again in the same commit (a replay) returns the same conversation.
			assert.equal(await ensureRoomConversation(tx, "scout", room.id), id);
			return id;
		}, ctx);
		const count = (await allConversations(bot)).length;
		await post(bot, room.id, "@scout hi");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "the chain ends");
		assert.equal(await roomConversationOf(bot, room.id, "scout"), made);
		assert.equal(
			(await allConversations(bot)).length,
			count + 1,
			"only kairos's floor turn is new",
		);
		assert.equal((await entriesOf(bot, made)).filter((e) => e.kind === ROOM_ENTRY_KIND).length, 1);
	});
});

test("old data opens unchanged: a room and a bot without the new fields still work", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		assert.equal((await readRoom(bot.harness, room.id))?.convs, undefined, "absent until a turn");
		const scout = await botBySlug(bot.harness, "scout");
		assert.equal(scout?.roomConversations, undefined);
		assert.ok(!("roomConversations" in (scout ?? {})));
	});
});

test("patchBot(role) reaches the room conversations; the next room turn follows the new role", async () => {
	await withRooms(async ({ bot }) => {
		const a = await bot.rooms.create({ members: ["pi", "scout"] });
		const b = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, a.id, "@scout hi");
		await until(() => chainsDone(bot, a.logConversation, 1), 10_000, "room a chain ends");
		await post(bot, b.id, "@scout hi");
		await until(() => chainsDone(bot, b.logConversation, 1), 10_000, "room b chain ends");
		const instructionsOf = async (id: ConversationId) =>
			(await (await bot.harness.conversation(id, ctx))?.agent(ctx))?.instructions;
		const rooms = [
			await roomConversationOf(bot, a.id, "scout"),
			await roomConversationOf(bot, b.id, "scout"),
		];
		assert.equal(await instructionsOf(rooms[0] as ConversationId), botInstructions("Scout."));

		await updateBot(bot.harness, "scout", { role: "Scout, now a poet." });
		for (const id of rooms)
			assert.equal(await instructionsOf(id), botInstructions("Scout, now a poet."));
		const scout = await botBySlug(bot.harness, "scout");
		assert.equal(
			await instructionsOf(scout?.conversationId as ConversationId),
			botInstructions("Scout, now a poet."),
		);

		// A bot that has no room conversation yet is not affected, and later creates one with the new role.
		await updateBot(bot.harness, "kairos", { role: "Kairos, new." });
		const kairosRoom = await roomConversationOf(bot, b.id, "kairos");
		assert.equal(await instructionsOf(kairosRoom), botInstructions("Kairos, new."));

		// The primary bot keeps the plain role in its room conversation, as in its own.
		await post(bot, a.id, "@pi hello");
		await until(() => chainsDone(bot, a.logConversation, 2), 10_000, "pi's turn ends");
		await updateBot(bot.harness, PRIMARY_SLUG, { role: "Pi, plain." });
		assert.equal(await instructionsOf(await roomConversationOf(bot, a.id, "pi")), "Pi, plain.");
	});
});

test("a model change reaches the room conversations in the same commit", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, room.id, "@scout hi");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "the chain ends");
		const model = { provider: FAUX_PROVIDER, modelId: "another-model" };
		await setBotModel(bot.harness, "scout", model);
		const scout = await botBySlug(bot.harness, "scout");
		for (const id of [
			scout?.conversationId as ConversationId,
			await roomConversationOf(bot, room.id, "scout"),
		])
			assert.deepEqual((await (await bot.harness.conversation(id, ctx))?.agent(ctx))?.model, model);
		const kairosOwn = await botBySlug(bot.harness, "kairos");
		assert.deepEqual(
			(
				await (
					await bot.harness.conversation(kairosOwn?.conversationId as ConversationId, ctx)
				)?.agent(ctx)
			)?.model,
			{ provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			"another bot is untouched",
		);
	});
});

test("the room input tells the bot this chat is separate from its private chat and that others read it", async () => {
	await withRooms(async ({ bot, script }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, room.id, "@scout hi");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "the chain ends");
		const frame = script.calls.find((call) => call.me === "scout")?.content ?? "";
		assert.match(frame, /separate thread from your private chat with the user/);
		assert.match(frame, /the other bots read it/);
		assert.equal(
			(await logEntries(bot, room.logConversation)).filter((e) => e.kind === ROOM_MSG_KIND).length,
			2,
		);
	});
});

// ── Slice 2: busy + lifecycle ────────────────────────────────────────────────────────────────────────────────

const isRoomInput = (content: string) => content.includes("[Group chat ");

/** A scripted reply that waits until `release()` (or the harness closes), for the requests `hold` selects. */
function holdWhen(script: Script, hold: (me: string, content: string) => boolean) {
	let release: () => void = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const normal = script.reply;
	script.reply = (me, content, signal) =>
		hold(me, content)
			? new Promise((resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("closed")));
					void released.then(() => resolve(normal(me, content, signal)));
				})
			: normal(me, content, signal);
	return release;
}

async function oneToOne(bot: RoomsBot, slug: string, content: string) {
	const record = await botBySlug(bot.harness, slug);
	assert.ok(record);
	const conversation = await bot.harness.conversation(record.conversationId, ctx);
	assert.ok(conversation);
	return conversation.submit({ type: "input", content }, ctx);
}

const sleepingInGate = async (bot: RoomsBot, log: number) => {
	const page = await bot.harness.commit(
		(tx) =>
			tx.scanTasks(
				{ conversationId: log as unknown as ConversationId, kind: "pibot.room-chain" },
				50,
			),
		ctx,
	);
	return page.items.some(
		(task) =>
			task.state.status === "sleeping" &&
			(task.state.checkpoint as { phase?: string } | undefined)?.phase === "gate",
	);
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a room turn waits in the gate while the bot's 1:1 runs, then delivers; the 1:1 is never queued behind a room turn", async () => {
	await withRooms(async ({ bot, script }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		const release = holdWhen(script, (_me, content) => content === "private work");
		const first = await oneToOne(bot, "scout", "private work");
		await until(() => script.calls.some((c) => c.content === "private work"), 5000, "1:1 runs");
		await post(bot, room.id, "@scout hi");
		await until(() => sleepingInGate(bot, room.logConversation), 5000, "the chain waits in gate");
		await pause(1300); // several polls
		assert.equal(
			(await readRoom(bot.harness, room.id))?.convs?.scout,
			undefined,
			"no conversation yet",
		);
		assert.ok(
			!script.calls.some((c) => isRoomInput(c.content)),
			"nothing was submitted for the room",
		);
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @scout hi",
			"note: scout is busy in another chat; it will answer here when it's done.",
		]);

		release();
		await first.wait(ctx);
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the chain ends");
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @scout hi",
			"note: scout is busy in another chat; it will answer here when it's done.",
			"scout: answer from scout",
		]);
		const calls = script.calls.map((c) => (isRoomInput(c.content) ? "room" : c.content));
		assert.equal(calls.indexOf("private work"), 0);
		assert.ok(calls.includes("room"), "the room turn ran after the 1:1 settled");

		// The other way round: a running room turn does not queue the 1:1.
		const room2 = await bot.rooms.create({ members: ["scout", "kairos"] });
		const releaseRoom = holdWhen(script, (_me, content) => isRoomInput(content));
		const { entry: room2Entry } = await post(bot, room2.id, "@scout again");
		await until(
			() => script.calls.some((c) => isRoomInput(c.content) && c.content.includes("again")),
			5000,
			"room turn runs",
		);
		const roomConv2 = await roomConversationOf(bot, room2.id, "scout");
		const second = await oneToOne(bot, "scout", "private again");
		await until(() => script.calls.some((c) => c.content === "private again"), 5000, "1:1 starts");
		const settled = await second.wait(ctx);
		assert.equal(settled.status, "done", "the 1:1 finished while the room turn is still held");
		const held = await bot.harness.commit(
			(tx) => tx.submissionByRequest(roomConv2, turnRequestId(room2.id, room2Entry, "scout")),
			ctx,
		);
		assert.equal(held?.status, "placed", "the room turn is still running");
		releaseRoom();
		await until(() => chainsDone(bot, room2.logConversation, 1), 15_000, "room 2 ends");
	});
});

test("a restart while a turn waits in the gate delivers once", async () => {
	await withRooms(async (env) => {
		const { script } = env;
		let bot = env.bot;
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		let hungOnce = false;
		const normal = script.reply;
		script.reply = (me, content, signal) => {
			if (content === "private work" && !hungOnce) {
				hungOnce = true;
				return new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("closed"))),
				);
			}
			return normal(me, content, signal);
		};
		await oneToOne(bot, "scout", "private work");
		await until(() => script.calls.some((c) => c.content === "private work"), 5000, "1:1 runs");
		const { entry } = await post(bot, room.id, "@scout hi");
		await until(() => sleepingInGate(bot, room.logConversation), 5000, "the chain waits in gate");

		bot = await env.reopen(); // the 1:1 run is resumed (and answers now); the gate looks again
		await until(() => chainsDone(bot, room.logConversation, 1), 20_000, "the chain ends");
		const created = await roomConversationOf(bot, room.id, "scout");
		const turns = (await entriesOf(bot, created)).filter((e) => e.kind === ROOM_ENTRY_KIND);
		assert.equal(turns.length, 1, "one room turn entry");
		assert.equal(
			script.calls.filter((c) => isRoomInput(c.content) && c.me === "scout").length,
			1,
			"the model saw the room turn once",
		);
		const submission = await bot.harness.commit(
			(tx) => tx.submissionByRequest(created, turnRequestId(room.id, entry, "scout")),
			ctx,
		);
		assert.equal(submission?.status, "done");
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @scout hi",
			"note: scout is busy in another chat; it will answer here when it's done.",
			"scout: answer from scout",
		]);
	});
});

test("setBotAllowHosts and deleteBot refuse while the bot is busy only in a room conversation", async () => {
	await withRooms(async ({ bot, script }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		const release = holdWhen(script, (_me, content) => isRoomInput(content));
		await post(bot, room.id, "@scout hi");
		await until(() => script.calls.some((c) => isRoomInput(c.content)), 5000, "room turn runs");
		const scout = await botBySlug(bot.harness, "scout");
		assert.ok(scout);
		const live = (await bot.harness.snapshot(LiveDoc, scout.conversationId, ctx))?.run;
		assert.equal(live, undefined, "its 1:1 is idle");
		await assert.rejects(setBotAllowHosts(bot, "scout", ["example.com"]), BotBusyError);
		await assert.rejects(deleteBot(bot, "scout"), BotBusyError);
		assert.ok(await botBySlug(bot.harness, "scout"), "still registered");
		assert.equal((await botBySlug(bot.harness, "scout"))?.allowHosts, undefined);
		release();
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the chain ends");
		assert.deepEqual(await setBotAllowHosts(bot, "scout", ["example.com"]), ["example.com"]);
		await deleteBot(bot, "scout");
		assert.equal(await botBySlug(bot.harness, "scout"), undefined);
	});
});

test("deleteBot unbinds every room conversation, forgets them in every room, and a new bot with the slug gets new ones", async () => {
	await withRooms(async ({ bot }) => {
		const a = await bot.rooms.create({ members: ["scout", "kairos"] });
		const b = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, a.id, "@scout one");
		await until(() => chainsDone(bot, a.logConversation, 1), 10_000, "room a ends");
		await post(bot, b.id, "@scout two");
		await until(() => chainsDone(bot, b.logConversation, 1), 10_000, "room b ends");
		const former = [
			await roomConversationOf(bot, a.id, "scout"),
			await roomConversationOf(bot, b.id, "scout"),
		];
		const kairosA = await roomConversationOf(bot, a.id, "kairos");
		const own = (await botBySlug(bot.harness, "scout"))?.conversationId as ConversationId;
		assert.equal(
			(await botForConversation(bot.harness, former[0] as ConversationId))?.slug,
			"scout",
		);

		await deleteBot(bot, "scout");
		for (const id of [...former, own])
			assert.equal(await botForConversation(bot.harness, id), undefined, `${id} is unbound`);
		assert.equal(
			(await botForConversation(bot.harness, kairosA))?.slug,
			"kairos",
			"others stay bound",
		);
		for (const room of [a, b]) {
			const stored = await readRoom(bot.harness, room.id);
			assert.equal(stored?.convs?.scout, undefined, "no room keeps scout's conversation");
			assert.ok(stored?.convs?.kairos !== undefined, "kairos keeps its own");
		}

		// Same slug again: a clean bot, a new room conversation on its first room turn.
		await createBot(bot.harness, { slug: "scout", role: "Scout 2.", dataDir: bot.dataDir });
		assert.equal((await botBySlug(bot.harness, "scout"))?.roomConversations, undefined);
		const c = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, c.id, "@scout three");
		await until(() => chainsDone(bot, c.logConversation, 1), 10_000, "room c ends");
		const fresh = await roomConversationOf(bot, c.id, "scout");
		assert.ok(!former.includes(fresh), "a new conversation, not an old one");
		assert.equal((await botForConversation(bot.harness, fresh))?.slug, "scout");
		assert.deepEqual((await botBySlug(bot.harness, "scout"))?.roomConversations, { [c.id]: fresh });
		for (const id of former) assert.equal(await botForConversation(bot.harness, id), undefined);
	});
});

test("deleting a room unbinds its conversations and takes it off each bot's index", async () => {
	await withRooms(async ({ bot }) => {
		const a = await bot.rooms.create({ members: ["scout", "kairos"] });
		const b = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, a.id, "@scout one");
		await until(() => chainsDone(bot, a.logConversation, 1), 10_000, "room a ends");
		await post(bot, b.id, "@scout two");
		await until(() => chainsDone(bot, b.logConversation, 1), 10_000, "room b ends");
		const inA = [
			await roomConversationOf(bot, a.id, "scout"),
			await roomConversationOf(bot, a.id, "kairos"),
		];
		const inB = [
			await roomConversationOf(bot, b.id, "scout"),
			await roomConversationOf(bot, b.id, "kairos"),
		];
		await bot.rooms.remove(a.id);
		for (const id of inA) assert.equal(await botForConversation(bot.harness, id), undefined);
		for (const id of inB)
			assert.ok(await botForConversation(bot.harness, id), "room b is untouched");
		for (const [slug, index] of [
			["scout", inB[0]],
			["kairos", inB[1]],
		] as const)
			assert.deepEqual((await botBySlug(bot.harness, slug))?.roomConversations, { [b.id]: index });
		assert.equal(await bot.rooms.get(a.id), undefined);
	});
});

test("leaving a room keeps the conversation and the bot's pointer; rejoining resumes it", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, room.id, "@scout one");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "chain 1 ends");
		const conversation = await roomConversationOf(bot, room.id, "scout");
		// There is no leave/rejoin endpoint yet: change the member list the way one would.
		const setMembers = (members: string[]) =>
			bot.harness.commit(async (tx) => {
				(await tx.doc(RoomDoc, room.id, room.id)).members = members;
			}, ctx);
		await setMembers(["kairos"]);
		assert.equal((await readRoom(bot.harness, room.id))?.convs?.scout, conversation);
		assert.deepEqual((await botBySlug(bot.harness, "scout"))?.roomConversations, {
			[room.id]: conversation,
		});
		assert.equal(
			(await botForConversation(bot.harness, conversation))?.slug,
			"scout",
			"still bound",
		);

		await setMembers(["kairos", "scout"]);
		await post(bot, room.id, "@scout two");
		await until(() => chainsDone(bot, room.logConversation, 2), 10_000, "chain 2 ends");
		assert.equal(
			await roomConversationOf(bot, room.id, "scout"),
			conversation,
			"same conversation",
		);
		const turns = (await entriesOf(bot, conversation)).filter((e) => e.kind === ROOM_ENTRY_KIND);
		assert.equal(turns.length, 2, "both turns are in it");
	});
});

test("a bot busy elsewhere for a whole turn cap is given up in the room, with one waiting note and one failure note", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-convs-"));
	const script = newScript();
	const bot = await openRoomsBot(dataDir, { script, turnCapMs: 1500 });
	try {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir });
		await createBot(bot.harness, { slug: "kairos", role: "Kairos.", dataDir });
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		const release = holdWhen(script, (_me, content) => content === "long private work");
		const first = await oneToOne(bot, "scout", "long private work");
		await until(
			() => script.calls.some((c) => c.content === "long private work"),
			5000,
			"1:1 runs",
		);
		await post(bot, room.id, "@scout hi");
		await until(
			() => chainsDone(bot, room.logConversation, 1),
			15_000,
			"the chain gives up and ends",
		);
		const lines = await logLines(bot, room.logConversation);
		assert.equal(lines[0], "user: @scout hi");
		assert.equal(
			lines.filter((line) => line.includes("is busy in another chat")).length,
			1,
			"the waiting note is written once, not on every poll",
		);
		assert.ok(
			lines.some((line) =>
				line.startsWith("note: scout couldn't finish that: it was busy in another chat"),
			),
			"the give-up note",
		);
		assert.ok(
			!script.calls.some(
				(c) => isRoomInput(c.content) && c.content.includes("@scout hi") && c.me === "scout",
			),
			"scout never got the room turn",
		);
		release();
		await first.wait(ctx);
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a bot's usage counts its group-chat turns too (the 1:1 ledger plus every room conversation's)", async () => {
	await withRooms(async ({ bot }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		await post(bot, room.id, "@scout hi");
		await until(() => chainsDone(bot, room.logConversation, 1), 10_000, "the chain ends");
		const result = await usageApi(bot);
		const scout = (result.json as { bots: Record<string, { models: Record<string, unknown> }> })
			.bots.scout;
		assert.ok(scout && Object.keys(scout.models).length > 0, "scout's room spend is in its row");
	});
});

test("a floor turn for a bot busy elsewhere is skipped quietly: no waiting note, the chain ends", async () => {
	await withRooms(async ({ bot, script }) => {
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		const release = holdWhen(script, (_me, content) => content === "busy privately");
		const first = await oneToOne(bot, "scout", "busy privately");
		await until(() => script.calls.some((c) => c.content === "busy privately"), 5000, "1:1 runs");
		await post(bot, room.id, "@kairos hi");
		await until(
			() => chainsDone(bot, room.logConversation, 1),
			10_000,
			"the chain ends while scout is busy",
		);
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @kairos hi",
			"kairos: answer from kairos",
		]);
		release();
		await first.wait(ctx);
	});
});
