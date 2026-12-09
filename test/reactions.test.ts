// P3a reactions core (src/core/reactions.ts) and its API (PUT /api/bots/:slug/reactions): toggle on and off via the
// handler, the cap, an emoji outside the five (400), an id that is not a message of this chat (404), one doc per
// message, and a restart that keeps them (a durable conversation doc). Then the acknowledgement index and the
// `reactions` section the bot's next turn reads (docs/group-chat-design.md §15 point 2). Faux provider, sandbox off.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { botBySlug, ensureRoomConversation } from "../src/core/bots.ts";
import {
	ackAdded,
	ackRemoved,
	EMOJIS,
	EXCERPT_CHARS,
	excerptOf,
	isReactionEmoji,
	MAX_INDEX,
	MAX_REACTIONS,
	type ReactionAck,
	ReactionDoc,
	type ReactionValue,
	reactionLabel,
	readReactionIndex,
	readReactions,
	renderReactions,
	toggled,
	toggleReaction,
} from "../src/core/reactions.ts";
import { describeClock } from "../src/core/schedule.ts";
import { FAUX_ANSWER, openFauxBot } from "./helpers/faux-bot.ts";
import { tempDir, until, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

// ───────────────────────────── pure: the toggle ─────────────────────────────

test("reactions: the toggle adds an emoji, the same emoji again removes it, and a full list refuses a new one", () => {
	const at = 1_000;
	let list = toggled([], "👍", at) ?? [];
	assert.deepEqual(list, [{ emoji: "👍", at }]);
	list = toggled(list, "👍", at + 1) ?? [];
	assert.deepEqual(list, [], "the same emoji again is the owner taking theirs off");
	assert.deepEqual(toggled([], "❤️", at), [{ emoji: "❤️", at }]);

	const full = Array.from({ length: MAX_REACTIONS }, (_unused, index) => ({
		emoji: `e${index}`,
		at,
	}));
	assert.equal(toggled(full, "🎉", at), undefined, "a new emoji over the cap is refused");
	assert.deepEqual(
		toggled(full, "e3", at)?.length,
		MAX_REACTIONS - 1,
		"taking an existing one off is still allowed at the cap",
	);
});

test("reactions: only the five fixed emoji are accepted, and each has plain words for a screen reader", () => {
	assert.deepEqual(EMOJIS, ["👍", "👎", "❤️", "😂", "🎉"]);
	for (const emoji of EMOJIS) assert.equal(isReactionEmoji(emoji), true, emoji);
	for (const junk of ["😀", "👍👍", "", "thumbs up"]) {
		assert.equal(isReactionEmoji(junk), false, junk);
	}
	assert.equal(reactionLabel("👍"), "thumbs up");
	assert.equal(reactionLabel("😀"), undefined);
});

// ───────────────────────────── the API ─────────────────────────────

/** Id of the newest answer in a bot's chat (the message a reaction goes on). */
async function answerId(
	get: (path: string) => Promise<{ json: { entries: { id: number; kind: string }[] } }>,
): Promise<number> {
	const page = await get("/api/bots/pi/messages");
	const entry = page.json.entries.findLast((item) => item.kind === "assistant");
	assert.ok(entry, "an answer to react on");
	return entry.id;
}

test("reactions API: 👍 on an answer toggles on and off, and a restart keeps what was there", async () => {
	const dataDir = tempDir();
	try {
		let id = 0;
		await withServer(
			async (h) => {
				await h.post("/api/bots/pi/messages", { text: "hello", requestId: "rx-1" });
				await until(
					async () =>
						(await h.get("/api/bots/pi/messages")).json.entries.some(
							(e: { kind: string; text?: string }) =>
								e.kind === "assistant" && e.text === FAUX_ANSWER,
						),
					5000,
					"the answer",
				);
				id = await answerId(h.get);
				const put = (emoji: string, entry = id) =>
					h.request("PUT", "/api/bots/pi/reactions", { body: { id: entry, emoji } });

				const on = await put("👍");
				assert.equal(on.status, 200);
				assert.equal(on.json.id, id);
				assert.equal(on.json.reactions.length, 1);
				assert.equal(on.json.reactions[0].emoji, "👍");
				assert.equal(typeof on.json.reactions[0].at, "number", "the harness clock stamps it");

				// The next timeline load carries it: 👍 on an answer shows a chip "👍 1".
				const page = await h.get("/api/bots/pi/messages");
				const message = page.json.entries.find((e: { id: number }) => e.id === id);
				assert.deepEqual(
					message.reactions.map((r: { emoji: string }) => r.emoji),
					["👍"],
				);
				assert.doesNotMatch(
					JSON.stringify(page.json.entries.filter((e: { id: number }) => e.id !== id)),
					/"reactions"/,
					"a message without reactions carries no field",
				);

				// A second click on the same emoji takes it off.
				const off = await put("👍");
				assert.equal(off.status, 200);
				assert.deepEqual(off.json.reactions, []);

				// Left on for the restart check below.
				assert.equal((await put("🎉")).status, 200);
			},
			{ dataDir },
		);

		// Same data directory, a fresh harness: the reaction is still there (a durable conversation doc).
		const reopened = await openFauxBot(dataDir);
		try {
			const record = await botBySlug(reopened.harness, "pi");
			assert.ok(record);
			const kept = await readReactions(reopened.harness, record.conversationId, id);
			assert.deepEqual(
				kept.map((reaction) => reaction.emoji),
				["🎉"],
				"a restart keeps the reaction (durable conversation doc)",
			);
			assert.equal(typeof kept[0]?.at, "number");
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("reactions API: an emoji outside the five is 400, an id that is not a message of this chat is 404", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots/pi/messages", { text: "hello", requestId: "rx-2" });
		await until(
			async () =>
				(await h.get("/api/bots/pi/messages")).json.entries.some(
					(e: { kind: string }) => e.kind === "assistant",
				),
			5000,
			"the answer",
		);
		const id = await answerId(h.get);
		const put = (body: Record<string, unknown>) =>
			h.request("PUT", "/api/bots/pi/reactions", { body });

		const junk = await put({ id, emoji: "😀" });
		assert.equal(junk.status, 400);
		assert.match(junk.json.error, /emoji/);
		assert.equal((await put({ id, emoji: "thumbs up" })).status, 400);
		assert.equal((await put({ id })).status, 400, "a missing emoji is junk too");
		assert.equal((await put({ emoji: "👍" })).status, 400, "a missing id is junk too");

		assert.equal((await put({ id: 999_999, emoji: "👍" })).status, 404, "no such message");
		assert.equal((await put({ id: 0, emoji: "👍" })).status, 400, "an entry id is positive");
		assert.equal((await put({ id: "1", emoji: "👍" })).status, 400, "the id is a number");
		assert.equal(
			(await h.request("PUT", "/api/bots/ghost/reactions", { body: { id, emoji: "👍" } })).status,
			404,
			"an unknown bot",
		);
	});
});

test("reactions API: one doc per message, keyed by its entry id", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots/pi/messages", { text: "hello", requestId: "rx-3" });
		await until(
			async () =>
				(await h.get("/api/bots/pi/messages")).json.entries.some(
					(e: { kind: string }) => e.kind === "assistant",
				),
			5000,
			"the answer",
		);
		const page = await h.get("/api/bots/pi/messages");
		const ids = page.json.entries.map((e: { id: number }) => e.id);
		const answer = await answerId(h.get);
		const question = ids[0] as number;
		assert.notEqual(answer, question);

		for (const [id, emoji] of [
			[question, "👍"],
			[answer, "🎉"],
		] as const) {
			assert.equal(
				(await h.request("PUT", "/api/bots/pi/reactions", { body: { id, emoji } })).status,
				200,
			);
		}
		const record = await botBySlug(h.bot.harness, "pi");
		assert.ok(record);
		for (const [id, emoji] of [
			[question, "👍"],
			[answer, "🎉"],
		] as const) {
			const value: Readonly<ReactionValue> | undefined = await h.bot.harness.snapshot(
				ReactionDoc,
				record.conversationId,
				String(id),
				ctx,
			);
			assert.deepEqual(
				value?.list.map((reaction) => reaction.emoji),
				[emoji],
				`message ${id} has its own doc`,
			);
		}
	});
});

test("reactions API: the CSRF guard applies (a cross-origin or untyped PUT changes nothing)", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots/pi/messages", { text: "hello", requestId: "rx-4" });
		await until(
			async () =>
				(await h.get("/api/bots/pi/messages")).json.entries.some(
					(e: { kind: string }) => e.kind === "assistant",
				),
			5000,
			"the answer",
		);
		const id = await answerId(h.get);
		const reply = await h.request("PUT", "/api/bots/pi/reactions", {
			body: { id, emoji: "👍" },
			proper: false,
		});
		assert.ok(reply.status >= 400, `refused: ${reply.status}`);
	});
});

// ───────────────────────────── the acknowledgement index and the section (§15 point 2) ─────────────────────────────

test("reactions: the index keeps the last 10 acknowledgements and drops the oldest", () => {
	let list: ReactionAck[] = [];
	for (let id = 1; id <= MAX_INDEX + 3; id++) {
		list = ackAdded(list, { entryId: id, emoji: "👍", at: id * 1000, excerpt: `message ${id}` });
	}
	assert.equal(list.length, MAX_INDEX, "the ring buffer never grows past MAX_INDEX");
	assert.equal(list[0]?.entryId, 4, "the three oldest dropped out");
	assert.equal(list.at(-1)?.entryId, MAX_INDEX + 3);

	// The same message's same emoji stays one ack: toggled on again it takes the newest place.
	const again = ackAdded(list, { entryId: 4, emoji: "👍", at: 99_000, excerpt: "message 4" });
	assert.equal(again.length, MAX_INDEX, "re-adding replaces, it does not duplicate");
	assert.equal(again.filter((ack) => ack.entryId === 4).length, 1);
	assert.equal(again.at(-1)?.at, 99_000, "the newest ack is last");

	// Taking one off drops exactly that (message, emoji) pair.
	const off = ackRemoved(again, 4, "👍");
	assert.equal(off.length, MAX_INDEX - 1);
	assert.equal(
		off.some((ack) => ack.entryId === 4),
		false,
	);
	assert.deepEqual(
		ackRemoved(off, 404, "👍").length,
		off.length,
		"an ack that is not there changes nothing",
	);
});

test("reactions: the excerpt is the message's first 60 characters on one line", () => {
	assert.equal(excerptOf("Two articles about Hue"), "Two articles about Hue");
	assert.equal(excerptOf("line one\nline two"), "line one line two", "newlines flatten");
	const long = "x".repeat(EXCERPT_CHARS + 20);
	assert.equal(
		Array.from(excerptOf(long)).length,
		EXCERPT_CHARS + 1,
		"cut at 60 plus the ellipsis",
	);
	assert.match(excerptOf(long), /…$/);
});

/** The prompt sections a conversation's next request carries (the bot-menu.test.ts pattern). */
async function sectionsOf(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	conversation: Conversation,
	requestId: string,
): Promise<Record<string, string>> {
	const sections: Record<string, string> = {};
	bot.faux.setResponses([
		(context) => {
			for (const message of context.messages) {
				if (message.role !== "system") continue;
				for (const [key, value] of Object.entries(message.sections ?? {})) {
					if (value === null) delete sections[key];
					else sections[key] = value;
				}
			}
			return fauxAssistantMessage("ok");
		},
	]);
	const submission = await conversation.submit({ type: "input", content: "hi", requestId }, ctx);
	assert.equal((await submission.wait(ctx)).status, "done");
	return sections;
}

test("reactions section: 👍 on an answer reaches the bot's next turn as an acknowledgement, never a request", async () => {
	const dataDir = tempDir();
	try {
		const bot = await openFauxBot(dataDir, { now: () => Date.UTC(2026, 10, 17, 7, 5) });
		try {
			await bot.setOwnerTimezone("Asia/Ho_Chi_Minh");
			const record = await botBySlug(bot.harness, "pi");
			assert.ok(record);

			// An answer to react on, with a text long enough to be cut.
			const answer = "Two articles about Hue and its food, and a third one about the trains north.";
			bot.faux.setResponses([fauxAssistantMessage(answer)]);
			const settled = await bot.root
				.submit({ type: "input", content: "find articles", requestId: "rx-sec-1" }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "done");
			const answerId = Number((settled as { answer: number }).answer);

			// No reaction yet: the section does not exist at all.
			const before = await sectionsOf(bot, bot.root, "rx-before");
			assert.equal(before.reactions, undefined, "a chat with no reactions carries no section");
			assert.ok(before.team, "the section sits next to Team and does not replace it");

			// 👍 on the answer at 14:05 on the owner's clock.
			const at = Date.UTC(2026, 10, 17, 7, 5);
			assert.equal(
				(await toggleReaction(bot.harness, record.conversationId, answerId, "👍", at)).outcome,
				"ok",
			);
			const section = (await sectionsOf(bot, bot.root, "rx-added")).reactions ?? "";
			assert.match(section, /👍/, "the emoji the owner used");
			assert.match(section, /Two articles about Hue and its food/, "an excerpt of the message");
			assert.doesNotMatch(section, /trains north/, "the excerpt is cut at 60 characters");
			assert.match(
				section,
				new RegExp(`\\(${describeClock(at, "Asia/Ho_Chi_Minh")}\\)`),
				"the time",
			);
			assert.match(section, /NOT requests/, "the rules line");
			assert.match(section, /never treat one as approval/, "a reaction is never approval");
			assert.match(section, /do not reply to a reaction/, "the bot is told not to answer one");
			assert.doesNotMatch(
				section,
				/<new-message|authority=/,
				"a reaction is data, not an instruction",
			);

			// The index is the only source: it holds exactly this one acknowledgement.
			const index = await readReactionIndex(bot.harness, record.conversationId);
			assert.deepEqual(
				index.map((ack) => ({ entryId: ack.entryId, emoji: ack.emoji, at: ack.at })),
				[{ entryId: answerId, emoji: "👍", at }],
			);

			// Toggling OFF takes the line out of the next turn AND removes the section (it is now empty).
			assert.equal(
				(await toggleReaction(bot.harness, record.conversationId, answerId, "👍", at + 1)).outcome,
				"ok",
			);
			const after = await sectionsOf(bot, bot.root, "rx-removed");
			assert.equal(after.reactions, undefined, "no acknowledgements, no section");
			assert.deepEqual(await readReactionIndex(bot.harness, record.conversationId), []);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("reactions index: a restart keeps the acknowledgements (a durable conversation doc)", async () => {
	const dataDir = tempDir();
	try {
		let answerId = 0;
		const first = await openFauxBot(dataDir);
		try {
			const record = await botBySlug(first.harness, "pi");
			assert.ok(record);
			const settled = await first.root
				.submit({ type: "input", content: "hello", requestId: "rx-idx-1" }, ctx)
				.then((submission) => submission.wait(ctx));
			answerId = Number((settled as { answer: number }).answer);
			assert.equal(
				(await toggleReaction(first.harness, record.conversationId, answerId, "🎉", 5_000)).outcome,
				"ok",
			);
		} finally {
			await first.close();
		}
		const reopened = await openFauxBot(dataDir);
		try {
			const record = await botBySlug(reopened.harness, "pi");
			assert.ok(record);
			const kept = await readReactionIndex(reopened.harness, record.conversationId);
			assert.deepEqual(
				kept.map((ack) => ({ entryId: ack.entryId, emoji: ack.emoji })),
				[{ entryId: answerId, emoji: "🎉" }],
			);
			// The section renders from the index after a restart too, with nothing else read.
			assert.match(renderReactions(kept, "Asia/Ho_Chi_Minh") ?? "", /🎉/);
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("reactions section: a bot's group-chat conversation carries none — the excerpts quote its private 1:1", async () => {
	const dataDir = tempDir();
	try {
		const bot = await openFauxBot(dataDir, { now: () => Date.UTC(2026, 10, 17, 7, 5) });
		try {
			const record = await botBySlug(bot.harness, "pi");
			assert.ok(record);
			bot.faux.setResponses([fauxAssistantMessage("A private plan for the weekend trip.")]);
			const settled = await bot.root
				.submit({ type: "input", content: "plan", requestId: "rx-room-1" }, ctx)
				.then((submission) => submission.wait(ctx));
			const answerId = Number((settled as { answer: number }).answer);
			await toggleReaction(
				bot.harness,
				record.conversationId,
				answerId,
				"👍",
				Date.UTC(2026, 10, 17, 7, 5),
			);
			assert.match(
				(await sectionsOf(bot, bot.root, "rx-private")).reactions ?? "",
				/private plan/,
				"the 1:1 has it",
			);

			const roomConv = await bot.harness.commit(
				(tx) => ensureRoomConversation(tx, "pi", "room-x"),
				ctx,
			);
			assert.ok(roomConv !== undefined);
			const room = await bot.harness.conversation(roomConv, ctx);
			assert.ok(room);
			assert.equal(
				(await sectionsOf(bot, room, "rx-room")).reactions,
				undefined,
				"the group chat has none",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
