// Stop in a group chat cancels the cards of the bots' own hand-offs (G4 S5, docs/group-chat-design.md §19): `stop` cancels
// every member's pending `origin: "bot"` card in one commit after the chains end, drops only those cards' grants, and
// keeps a card from the user's own message. Faux provider, sandbox off; the blocked request is written to the egress
// channel the way the launcher would.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Approval } from "../src/core/approval-store.ts";
import { APPROVAL_DECISION_ENTRY_KIND } from "../src/core/approvals.ts";
import { createBot } from "../src/core/bots.ts";
import { readRoom } from "../src/core/rooms-store.ts";
import { addGrant, egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import {
	isFloorTurn,
	logEntries,
	newScript,
	openRoomsBot,
	type RoomsBot,
} from "./helpers/rooms-bot.ts";
import { until } from "./web/helpers.ts";

const BLOCKED = "Approval needed";

/** A bash call whose POST the launcher refused: the line it would have written to `slug`'s egress channel. */
function blockedPost(dataDir: string, slug: string): AssistantMessage {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(
		path.join(dir, "blocked.jsonl"),
		`${JSON.stringify({ at: Date.now(), method: "POST", host: "site.test", path: "/x" })}\n`,
		{ mode: 0o600 },
	);
	return fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], {
		stopReason: "toolUse",
	});
}

type Env = { bot: RoomsBot; dataDir: string; room: string };

/**
 * A room of pi and scout. "relay" makes pi hand off "@scout post-it"; "post-it" makes the bot it reaches raise a card,
 * so scout's card comes from pi's hand-off (`origin: "bot"`) and "@pi post-it" gives pi a card of the user's own.
 */
async function withRoom(run: (env: Env) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-stop-"));
	const script = newScript();
	script.reply = (me, content) => {
		// "speak-up" gives scout a card on its floor turn (pi was addressed, scout was not).
		if (isFloorTurn(content))
			return me === "scout" && content.includes("speak-up") && !content.includes(BLOCKED)
				? blockedPost(dataDir, me)
				: fauxAssistantMessage("");
		if (content.includes(BLOCKED)) return fauxAssistantMessage(`${me} waits`);
		if (content.includes("post-it")) return blockedPost(dataDir, me);
		if (content.includes("relay")) return fauxAssistantMessage("@Scout post-it");
		return fauxAssistantMessage(`answer from ${me}`);
	};
	const env = { dataDir } as Env;
	env.bot = await openRoomsBot(dataDir, { script });
	try {
		await createBot(env.bot.harness, { slug: "scout", role: "scout.", dataDir });
		env.room = (await env.bot.rooms.create({ members: ["pi", "scout"] })).id;
		await run(env);
	} finally {
		await env.bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

let counter = 0;
const say = (env: Env, text: string) => env.bot.rooms.post(env.room, text, `stop-${++counter}`);
const idle = async (env: Env) => {
	await until(
		async () => {
			const room = await readRoom(env.bot.harness, env.room);
			return room !== undefined && !(await env.bot.rooms.busy(room));
		},
		15_000,
		"idle",
	);
};
const conversationOf = async (env: Env, slug: string) =>
	(await readRoom(env.bot.harness, env.room))?.convs?.[slug] as unknown as
		| ConversationId
		| undefined;
const cardsOf = async (env: Env, slug: string): Promise<readonly Readonly<Approval>[]> => {
	const conversation = await conversationOf(env, slug);
	return conversation === undefined ? [] : env.bot.approvals.list(conversation);
};
/** One unused grant for `card`, what an Allow would have left behind. */
async function grant(env: Env, slug: string, card: Readonly<Approval>): Promise<void> {
	addGrant(egressDirFor(env.dataDir, slug), {
		id: card.id,
		host: "site.test",
		method: "POST",
		path: "/x",
		expiresAt: Date.now() + 60_000,
		conversation: Number(await conversationOf(env, slug)),
	});
}
const grants = (env: Env, slug: string) => readGrants(egressDirFor(env.dataDir, slug)).length;

/** Scout gets a card from pi's hand-off, then pi one from the user's own message; each gets an unused grant. */
async function raiseBoth(env: Env): Promise<{ scout: Readonly<Approval>; pi: Readonly<Approval> }> {
	await say(env, "relay this");
	await until(async () => (await cardsOf(env, "scout")).length === 1, 15_000, "scout card");
	await idle(env);
	await say(env, "@pi post-it");
	await until(async () => (await cardsOf(env, "pi")).length === 1, 15_000, "pi card");
	await idle(env);
	const [scout] = await cardsOf(env, "scout");
	const [pi] = await cardsOf(env, "pi");
	assert.ok(scout && pi);
	assert.equal(scout.origin, "bot", "a hand-off turn's card");
	assert.equal(pi.origin, "chat", "the user's own message's card");
	assert.deepEqual([scout.status, pi.status], ["pending", "pending"]);
	await grant(env, "scout", scout);
	await grant(env, "pi", pi);
	return { scout, pi };
}

test("Stop cancels a hand-off card and drops its grant; a card from the user's own message stays", async () => {
	await withRoom(async (env) => {
		const { scout, pi } = await raiseBoth(env);
		await env.bot.rooms.stop(env.room);

		const [stoppedScout] = await cardsOf(env, "scout");
		assert.equal(stoppedScout?.status, "cancelled");
		assert.equal(stoppedScout?.decidedBy, "user");
		assert.equal(grants(env, "scout"), 0, "the hand-off card's grant is dropped");
		assert.equal((await cardsOf(env, "pi"))[0]?.status, "pending");
		assert.equal(grants(env, "pi"), 1, "the user's own card keeps its grant");

		const log = (await readRoom(env.bot.harness, env.room))?.logConversation ?? 0;
		const decisions = (await logEntries(env.bot, log)).filter(
			(entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND,
		);
		assert.deepEqual(
			decisions.map((entry) => entry.data),
			[
				{
					id: scout.id,
					status: "cancelled",
					conversation: Number(await conversationOf(env, "scout")),
				},
			],
		);

		const scoutConversation = (await conversationOf(env, "scout")) as ConversationId;
		const piConversation = (await conversationOf(env, "pi")) as ConversationId;
		assert.equal(
			(await env.bot.approvals.decide("scout", scoutConversation, scout.id, "allow"))?.status,
			"cancelled",
			"a decide after Stop changes nothing",
		);
		assert.equal(
			(await env.bot.approvals.decide("pi", piConversation, pi.id, "deny"))?.status,
			"denied",
			"the user's own card is still answerable",
		);
	});
});

test("Stop with no hand-off card changes no card", async () => {
	await withRoom(async (env) => {
		await say(env, "@pi post-it");
		await until(async () => (await cardsOf(env, "pi")).length === 1, 15_000, "pi card");
		await idle(env);
		await env.bot.rooms.stop(env.room);
		assert.deepEqual(
			(await cardsOf(env, "pi")).map((card) => card.status),
			["pending"],
		);
		const log = (await readRoom(env.bot.harness, env.room))?.logConversation ?? 0;
		assert.deepEqual(
			(await logEntries(env.bot, log)).filter(
				(entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND,
			),
			[],
		);
	});
});

test("Stop cancels a card raised on a floor turn", async () => {
	await withRoom(async (env) => {
		await say(env, "@pi speak-up");
		await until(async () => (await cardsOf(env, "scout")).length === 1, 15_000, "scout floor card");
		await idle(env);
		assert.equal((await cardsOf(env, "scout"))[0]?.origin, "bot", "a floor turn's card");
		await env.bot.rooms.stop(env.room);
		assert.deepEqual(
			(await cardsOf(env, "scout")).map((card) => card.status),
			["cancelled"],
		);
	});
});
