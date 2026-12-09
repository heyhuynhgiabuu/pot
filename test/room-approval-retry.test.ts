// The Allow on a group-chat card (G4 S1, docs/group-chat-design.md §19): the retry runs as a room turn, so the room's
// floor applies and the bot's answer reaches the group chat; a replayed Allow starts nothing; a restart keeps it once.
// Faux provider, sandbox off; the blocked request is written to the egress channel the way the launcher would.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ApprovalDoc } from "../src/core/approval-store.ts";
import { botBySlug, createBot } from "../src/core/bots.ts";
import { ROOM_ROUTINE_BLOCK, ROOM_RUN_BLOCK } from "../src/core/rooms.ts";
import { ROOM_TASK_KIND, RoomRunDoc, readRoom } from "../src/core/rooms-store.ts";
import { messageText } from "../src/core/text.ts";
import { egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import { decideApprovalApi, pendingApprovalsApi } from "../src/web/approvals-api.ts";
import { HttpError } from "../src/web/http.ts";
import {
	isFloorTurn,
	logLines,
	newScript,
	openRoomsBot,
	type RoomsBot,
	type Script,
} from "./helpers/rooms-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const RETRY = "The user allowed exactly one POST";
const BLOCKED = "Approval needed";

const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** A bash call whose POST the launcher refused: the line it would have written to `slug`'s egress channel. */
function blockedPost(dataDir: string, slug: string, at = "/x"): AssistantMessage {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(
		path.join(dir, "blocked.jsonl"),
		`${JSON.stringify({ at: Date.now(), method: "POST", host: "site.test", path: at })}\n`,
		{ mode: 0o600 },
	);
	return toolCall("bash", { command: "true" });
}

async function withRoom(
	members: string[],
	run: (env: {
		bot: RoomsBot;
		script: Script;
		dataDir: string;
		reopen: () => Promise<RoomsBot>;
	}) => Promise<void>,
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-retry-"));
	const script = newScript();
	let bot = await openRoomsBot(dataDir, { script });
	try {
		for (const slug of members.filter((slug) => slug !== "pi"))
			await createBot(bot.harness, { slug, role: `${slug}.`, dataDir });
		await run({
			get bot() {
				return bot;
			},
			script,
			dataDir,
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

async function chains(bot: RoomsBot, log: number) {
	const page = await bot.harness.commit(
		(tx) =>
			tx.scanTasks({ conversationId: log as unknown as ConversationId, kind: ROOM_TASK_KIND }, 100),
		ctx,
	);
	return page.items;
}

const chainsDone = async (bot: RoomsBot, log: number, count: number) => {
	const items = await chains(bot, log);
	return items.length === count && items.every((task) => task.state.status === "terminal");
};

async function roomConversation(bot: RoomsBot, roomId: string, slug: string) {
	const id = (await readRoom(bot.harness, roomId))?.convs?.[slug];
	assert.ok(id !== undefined, `${slug} has a conversation in the room`);
	return id as unknown as ConversationId;
}

/** The tool results the model read in `conversationId`, oldest first. */
async function toolResults(bot: RoomsBot, conversationId: ConversationId): Promise<string[]> {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId, order: "ascending" }, 300),
		ctx,
	);
	return page.items
		.filter((entry) => entry.model?.[0]?.role === "toolResult")
		.map((entry) => messageText(entry.model?.[0]));
}

/** The retry's submission in the room conversation (`approve:<card>`, the 1:1 request id). */
async function retrySubmission(bot: RoomsBot, conversationId: ConversationId, card: string) {
	return bot.harness.commit((tx) => tx.submissionByRequest(conversationId, `approve:${card}`), ctx);
}

test("Allow on the user's card in a group chat: one room turn answers in the group chat, ask_bot stays blocked, a second Allow starts nothing", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits for your OK");
			if (content.includes(RETRY)) return toolCall("ask_bot", { bot: "pi", question: "hi" });
			if (content.includes(ROOM_RUN_BLOCK)) return fauxAssistantMessage("scout sent it");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		assert.equal(card?.origin, "chat");

		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await until(() => chainsDone(bot, room.logConversation, 2), 15_000, "the retry chain ends");
		assert.deepEqual(await logLines(bot, room.logConversation), [
			"user: @scout do it",
			"scout: scout waits for your OK",
			"scout: scout sent it",
		]);
		const results = await toolResults(bot, conversation);
		assert.ok(results.at(-1)?.includes(ROOM_RUN_BLOCK), "the retry run may not ask another bot");
		const submission = await retrySubmission(bot, conversation, card?.id ?? "");
		assert.equal(submission?.status, "done");
		const run = await bot.harness.snapshot(RoomRunDoc, conversation, ctx);
		assert.ok(run?.submissions.includes(Number(submission?.id)), "the retry is a room turn");
		assert.ok(!run?.restricted?.includes(Number(submission?.id)), "the user's own card");
		assert.equal(
			script.calls.filter((call) => isFloorTurn(call.content)).length,
			1,
			"the retry opens no floor: only the first message's floor turn ran",
		);

		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(
			(await chains(bot, room.logConversation)).length,
			2,
			"a replayed Allow starts nothing",
		);
		assert.equal((await logLines(bot, room.logConversation)).length, 3);
	});
});

test("Allow on a card from a teammate's request: the retry may not use routine and answers in the group chat", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (me === "pi" && content.includes("ask scout"))
				return fauxAssistantMessage("@scout please send it");
			if (me === "scout" && content.includes("please send it"))
				return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY)) return toolCall("routine", { action: "list" });
			if (content.includes(ROOM_ROUTINE_BLOCK)) return fauxAssistantMessage("scout sent it");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@pi ask scout to send it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		assert.equal(card?.origin, "bot");
		const callsBefore = script.calls.length;

		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await until(() => chainsDone(bot, room.logConversation, 2), 15_000, "the retry chain ends");
		const results = await toolResults(bot, conversation);
		assert.ok(results.at(-1)?.includes(ROOM_ROUTINE_BLOCK), "the retry run may not use routine");
		const submission = await retrySubmission(bot, conversation, card?.id ?? "");
		const run = await bot.harness.snapshot(RoomRunDoc, conversation, ctx);
		assert.ok(
			run?.restricted?.includes(Number(submission?.id)),
			"the retry keeps the request's limits",
		);
		assert.deepEqual((await logLines(bot, room.logConversation)).slice(-1), [
			"scout: scout sent it",
		]);
		assert.ok(
			script.calls.slice(callsBefore).every((call) => !isFloorTurn(call.content)),
			"the retry opens no floor",
		);
	});
});

test("restart: an Allow while the bot is busy elsewhere retries once after reopening", async () => {
	await withRoom(["pi", "scout"], async (env) => {
		const { script, dataDir } = env;
		let bot = env.bot;
		let hang = true;
		script.reply = (me, content, signal) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY)) return fauxAssistantMessage("scout sent it");
			if (content.includes("long job") && hang)
				return new Promise<AssistantMessage>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("closed")));
				});
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);

		// Scout is busy in its private chat: the retry turn waits in the gate.
		const scout = await botBySlug(bot.harness, "scout");
		const own = await bot.harness.conversation(scout?.conversationId as ConversationId, ctx);
		await own?.submit({ type: "input", content: "long job" }, ctx);
		await until(
			async () => script.calls.some((call) => call.content.includes("long job")),
			5000,
			"the private run starts",
		);
		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await until(
			async () => (await logLines(bot, room.logConversation)).some((line) => line.includes("busy")),
			5000,
			"the retry waits for the private run",
		);

		hang = false;
		bot = await env.reopen();
		await until(() => chainsDone(bot, room.logConversation, 2), 15_000, "the retry chain ends");
		const lines = await logLines(bot, room.logConversation);
		assert.equal(lines.filter((line) => line === "scout: scout sent it").length, 1);
		assert.equal(
			script.calls.filter((call) => call.content.includes(RETRY)).length,
			1,
			"the retry reached the model once",
		);
		assert.equal((await retrySubmission(bot, conversation, card?.id ?? ""))?.status, "done");
	});
});

test("Stop in the group chat stops a running retry turn", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content, signal) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY))
				return new Promise<AssistantMessage>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("stopped")));
				});
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await until(
			async () => script.calls.some((call) => call.content.includes(RETRY)),
			5000,
			"the retry reaches the model",
		);

		assert.equal(await bot.rooms.stop(room.id), 1);
		const [, retry] = await chains(bot, room.logConversation);
		assert.equal(retry?.state.status, "terminal");
		assert.notEqual(
			(await retrySubmission(bot, conversation, card?.id ?? ""))?.status,
			"done",
			"the retry run was stopped, not finished",
		);
		assert.ok(
			!(await logLines(bot, room.logConversation)).some(
				(line) => line.startsWith("scout: ") && line !== "scout: scout waits",
			),
		);
	});
});

test("Allow on a card of a deleted group chat runs no retry at all", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		assert.equal(card?.status, "pending", "the post raised a card");
		assert.ok(card);
		await bot.rooms.remove(room.id);

		const decision = { conversation: Number(conversation), decision: "allow" };
		const after = await decideApprovalApi(bot, "scout", card.id, decision);
		assert.equal(after.status, 200);
		assert.partialDeepStrictEqual(after.json, { status: "cancelled" });
		assert.deepEqual((await pendingApprovalsApi(bot)).json, { approvals: [] });
		assert.deepEqual(readGrants(egressDirFor(dataDir, "scout")), []);
		await assert.rejects(
			decideApprovalApi(bot, "pi", card.id, decision),
			(error: unknown) => error instanceof HttpError && error.status === 404,
		);
		await assert.rejects(
			decideApprovalApi(bot, "scout", "missing", decision),
			(error: unknown) => error instanceof HttpError && error.status === 404,
		);
		// Deleting the room cancelled the card in the store (G4 S3): nothing else about it changed.
		const cancelled = await bot.approvals.get(conversation, card.id);
		assert.deepEqual(cancelled, {
			...card,
			status: "cancelled",
			decidedBy: "user",
			decidedAt: cancelled?.decidedAt,
		});

		await bot.approvals.decide("scout", conversation, card.id, "allow");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(await retrySubmission(bot, conversation, card.id), undefined);
		assert.ok(!script.calls.some((call) => call.content.includes(RETRY)));
	});
});

test("the retry's answer hands off like any answer: the teammate's turn is a teammate request, with no floor after it", async () => {
	await withRoom(["scout", "kairos"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY)) return fauxAssistantMessage("sent, @kairos check it");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["scout", "kairos"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		const callsBefore = script.calls.length;

		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await until(() => chainsDone(bot, room.logConversation, 2), 15_000, "the retry chain ends");
		assert.deepEqual((await logLines(bot, room.logConversation)).slice(-2), [
			"scout: sent, @kairos check it",
			"kairos: answer from kairos",
		]);
		const after = script.calls.slice(callsBefore);
		const kairos = after.filter((call) => call.me === "kairos");
		assert.equal(kairos.length, 1);
		assert.match(kairos[0]?.content ?? "", /authority="teammate-request"/);
		assert.ok(
			after.every((call) => !isFloorTurn(call.content)),
			"no floor turn",
		);
	});
});

test("a decide replayed after a crash before grantWritten starts no second retry turn", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY)) return fauxAssistantMessage("scout sent it");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		const id = card?.id ?? "";
		await bot.approvals.decide("scout", conversation, id, "allow");
		await until(() => chainsDone(bot, room.logConversation, 2), 15_000, "the retry chain ends");

		// The crash window: the decision committed, `grantWritten` did not, so a replay runs the retry step again.
		await bot.harness.commit(async (tx) => {
			(await tx.doc(ApprovalDoc, conversation, id, id)).grantWritten = false;
		}, ctx);
		await bot.approvals.decide("scout", conversation, id, "allow");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal((await chains(bot, room.logConversation)).length, 2, "no second retry chain");
		assert.equal(
			(await logLines(bot, room.logConversation)).filter((line) => line === "scout: scout sent it")
				.length,
			1,
		);
	});
});

test("a retry does not count as the bot having read the room: its next room turn still brings the lines it missed", async () => {
	// Four members: no open floor, so scout does not see the second message by a floor turn.
	await withRoom(["scout", "kairos", "nova", "pi"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY)) return fauxAssistantMessage("scout sent it");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["scout", "kairos", "nova", "pi"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "chain 1 ends");
		await bot.rooms.post(room.id, "@kairos what do you think", "u2");
		await until(() => chainsDone(bot, room.logConversation, 2), 15_000, "chain 2 ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		await bot.approvals.decide("scout", conversation, card?.id ?? "", "allow");
		await until(() => chainsDone(bot, room.logConversation, 3), 15_000, "the retry chain ends");

		await bot.rooms.post(room.id, "@scout and now", "u3");
		await until(() => chainsDone(bot, room.logConversation, 4), 15_000, "chain 4 ends");
		const next = script.calls.filter(
			(call) => call.content.includes("and now") && call.me === "scout",
		);
		assert.equal(next.length, 1);
		assert.match(next[0]?.content ?? "", /what do you think/);
	});
});

test("retries waiting after several Allows do not use the waiting-message budget: the user's next message is taken", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let retries = 0;
		script.reply = async (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			// One message, one bash call, four blocked sends: a later message to scout would cancel the earlier cards (S3).
			if (content.includes("do it all")) {
				const dir = egressDirFor(dataDir, "scout");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				const lines = [1, 2, 3, 4].map((n) =>
					JSON.stringify({ at: Date.now(), method: "POST", host: "site.test", path: `/x${n}` }),
				);
				writeFileSync(path.join(dir, "blocked.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
				return toolCall("bash", { command: "true" });
			}
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			if (content.includes(RETRY)) {
				retries += 1;
				if (retries === 1) await held;
				return fauxAssistantMessage("scout sent it");
			}
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it all", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const cards = await bot.approvals.list(conversation);
		assert.equal(cards.filter((card) => card.status === "pending").length, 4);
		for (const card of cards) await bot.approvals.decide("scout", conversation, card.id, "allow");
		await until(async () => retries === 1, 15_000, "the first retry runs");

		try {
			assert.equal((await bot.rooms.post(room.id, "@pi meanwhile", "u2")).duplicate, false);
		} finally {
			release();
		}
		await until(() => chainsDone(bot, room.logConversation, 6), 30_000, "all chains end");
		assert.ok((await logLines(bot, room.logConversation)).includes("pi: answer from pi"));
	});
});

test("a card of a group chat deleted before G4 S3 (still stored pending): Allow from the web writes no grant, and no Allow runs a retry", async () => {
	await withRoom(["pi", "scout"], async ({ bot, script, dataDir }) => {
		script.reply = (me, content) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("do it")) return blockedPost(dataDir, "scout");
			if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
			return fauxAssistantMessage(`answer from ${me}`);
		};
		const room = await bot.rooms.create({ members: ["pi", "scout"] });
		await bot.rooms.post(room.id, "@scout do it", "u1");
		await until(() => chainsDone(bot, room.logConversation, 1), 15_000, "the first chain ends");
		const conversation = await roomConversation(bot, room.id, "scout");
		const [card] = await bot.approvals.list(conversation);
		assert.ok(card);
		await bot.rooms.remove(room.id);
		// Before S3 a room delete left the card pending: put it back the way such a data dir stores it.
		await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(ApprovalDoc, conversation, card.id, card.id);
			Object.assign(doc, { status: "pending", decidedBy: "", decidedAt: 0 });
		}, BACKGROUND_CONTEXT);

		const decision = { conversation: Number(conversation), decision: "allow" };
		const after = await decideApprovalApi(bot, "scout", card.id, decision);
		assert.partialDeepStrictEqual(after.json, { status: "cancelled" });
		assert.deepEqual(readGrants(egressDirFor(dataDir, "scout")), []);
		// A direct decide (no route reaches it for this card) still writes the grant before the retry check; only the
		// retry is refused.
		await bot.approvals.decide("scout", conversation, card.id, "allow");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(await retrySubmission(bot, conversation, card.id), undefined);
		assert.ok(!script.calls.some((call) => call.content.includes(RETRY)));
	});
});
