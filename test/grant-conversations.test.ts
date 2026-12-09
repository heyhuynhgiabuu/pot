// One-shot grants are keyed by (conversation, card id): card ids are `a<n>` per conversation but a bot's grant files are
// per bot, so a cancel, expiry, denial or Allow of `a1` in one of the bot's chats must never touch the other chat's `a1`.
// All four kinds (egress, Computer, connector, web) against real approval docs and the grant files on disk, across a restart.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { APPROVAL_TTL_MS } from "../src/core/approvals.ts";
import { botBySlug, createBot, ensureRoomConversation } from "../src/core/bots.ts";
import {
	addComputerGrant,
	readComputerGrants,
	takeComputerGrant,
} from "../src/core/computer-grants.ts";
import {
	addConnectorGrant,
	readConnectorGrants,
	takeConnectorGrant,
} from "../src/core/connector-grants.ts";
import { addWebGrant, readWebGrants, takeWebGrant, urlHash } from "../src/core/web-grants.ts";
import { addGrant, egressDirFor, readGrants, takeGrant } from "../src/sandbox/egress.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;
type Kind = "egress" | "computer" | "tool" | "web";
const KINDS: readonly Kind[] = ["egress", "computer", "tool", "web"];
const URL_ = "https://site.test/page";

type Env = {
	dataDir: string;
	dir: string;
	clock: { t: number };
	bot: Bot;
	/** The bot's own 1:1 chat: its cards never expire. */
	chat: Conversation;
	/** One of its group-chat conversations: its cards expire. */
	room: Conversation;
	reopen: () => Promise<void>;
};

const answers = () => Array.from({ length: 12 }, () => fauxAssistantMessage("ok"));

/** A bot `alpha` with a 1:1 chat and a room conversation; `kind` egress queues the two blocked bash calls. */
async function withBot(kind: Kind, run: (env: Env) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-grant-conv-"));
	const clock = { t: Date.UTC(2026, 10, 19, 9, 0) };
	const open = () =>
		openFauxBot(dataDir, {
			now: () => clock.t,
			responses:
				kind === "egress"
					? [
							...[0, 1].flatMap(() => [
								fauxAssistantMessage(
									[fauxToolCall("bash", { command: "curl -X POST http://site.test/x" })],
									{ stopReason: "toolUse" },
								),
								fauxAssistantMessage("asked"),
							]),
							...answers(),
						]
					: answers(),
		});
	const env = { dataDir, dir: egressDirFor(dataDir, "alpha"), clock } as Env;
	env.bot = await open();
	const { conversation: chat } = await createBot(env.bot.harness, { slug: "alpha", role: "A." });
	const roomId = await env.bot.harness.commit(
		(tx) => ensureRoomConversation(tx, "alpha", "r1"),
		ctx,
	);
	assert.ok(roomId);
	env.chat = chat;
	env.room = (await env.bot.harness.conversation(roomId, ctx)) as Conversation;
	env.reopen = async () => {
		await env.bot.close();
		env.bot = await open();
		const botRecord = await botBySlug(env.bot.harness, "alpha");
		env.chat = (await env.bot.harness.conversation(
			botRecord?.conversationId as never,
			ctx,
		)) as Conversation;
		const roomId = botRecord?.roomConversations?.r1 as ConversationId;
		env.room = (await env.bot.harness.conversation(roomId, ctx)) as Conversation;
	};
	try {
		await run(env);
	} finally {
		await env.bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

/** Raise one pending card of `kind` in `conversation`; the first card of a conversation is always `a1`. */
async function raise(env: Env, kind: Kind, conversation: Conversation): Promise<string> {
	const botRecord = await botBySlug(env.bot.harness, "alpha");
	assert.ok(botRecord);
	const base = { bot: botRecord, conversationId: conversation.id, task: 1, callId: "c1" };
	if (kind === "egress") {
		mkdirSync(env.dir, { recursive: true, mode: 0o700 });
		writeFileSync(
			path.join(env.dir, "blocked.jsonl"),
			`${JSON.stringify({ at: env.clock.t, method: "POST", host: "site.test", path: "/x" })}\n`,
			{ mode: 0o600 },
		);
		await (await conversation.submit({ type: "input", content: "post it" }, ctx)).wait(ctx);
	} else if (kind === "web") {
		await env.bot.approvals.raiseWeb({ ...base, host: "site.test", url: URL_ });
	} else {
		await env.bot.approvals.raiseTool({
			...base,
			server: kind === "computer" ? "computer" : "notes",
			tool: kind === "computer" ? "bash" : "append",
			argsText: "x",
			argsHash: "h",
			kind,
		});
	}
	const cards = await env.bot.approvals.list(conversation.id);
	assert.equal(cards.length, 1);
	assert.equal(cards[0]?.id, "a1", "ids restart at a1 in every conversation");
	assert.equal(cards[0]?.status, "pending");
	return "a1";
}

/** The `[id, conversation]` of every grant of `kind` on disk (a restart reads the same files). */
function stored(env: Env, kind: Kind): { id: string; conversation?: number }[] {
	const grants =
		kind === "egress"
			? readGrants(env.dir)
			: kind === "computer"
				? readComputerGrants(env.dir)
				: kind === "tool"
					? readConnectorGrants(env.dir)
					: readWebGrants(env.dir);
	return grants.map(({ id, conversation }) => ({
		id,
		...(conversation === undefined ? {} : { conversation }),
	}));
}

/** What a grant written before the `conversation` field looked like. */
function writeLegacy(env: Env, kind: Kind, expiresAt: number, extra: object = {}): void {
	const id = "a1";
	if (kind === "egress")
		addGrant(env.dir, { id, host: "site.test", method: "POST", path: "/x", expiresAt, ...extra });
	else if (kind === "computer")
		addComputerGrant(env.dir, { id, tool: "bash", argsHash: "h", expiresAt, ...extra });
	else if (kind === "tool")
		addConnectorGrant(env.dir, {
			id,
			server: "notes",
			tool: "append",
			argsHash: "h",
			expiresAt,
			...extra,
		});
	else addWebGrant(env.dir, { id, urlHash: urlHash(URL_), expiresAt, ...extra });
}

/** Consume the grant that `writeLegacy` / an Allow of `raise` opens, as the matching request would. */
function consume(env: Env, kind: Kind): boolean {
	const now = env.clock.t;
	if (kind === "egress") return takeGrant(env.dir, "site.test", "POST", "/x", now) !== undefined;
	if (kind === "computer") return takeComputerGrant(env.dir, "bash", "h", now) !== undefined;
	if (kind === "tool")
		return (
			takeConnectorGrant(env.dir, { server: "notes", tool: "append", argsHash: "h" }, now) !==
			undefined
		);
	return takeWebGrant(env.dir, URL_, now) !== undefined;
}

const convs = (env: Env) => ({ chat: Number(env.chat.id), room: Number(env.room.id) });

async function allow(env: Env, conversation: Conversation) {
	const after = await env.bot.approvals.decide("alpha", conversation.id, "a1", "allow");
	assert.equal(after?.status, "allowed");
	await conversation.waitForIdle(ctx);
}

for (const kind of KINDS) {
	test(`${kind} grants: a cancel in one chat leaves the same-id grant of the bot's other chat, after a restart`, async () => {
		await withBot(kind, async (env) => {
			await raise(env, kind, env.chat);
			await raise(env, kind, env.room);
			await allow(env, env.room);
			await allow(env, env.chat);
			const { chat, room } = convs(env);
			assert.deepEqual(
				stored(env, kind).sort((a, b) => (a.conversation ?? 0) - (b.conversation ?? 0)),
				[
					{ id: "a1", conversation: Math.min(chat, room) },
					{ id: "a1", conversation: Math.max(chat, room) },
				],
				"both Allows left a grant of their own",
			);
			await env.reopen();
			await env.bot.approvals.cancelFor("alpha", env.chat.id);
			assert.deepEqual(stored(env, kind), [{ id: "a1", conversation: room }]);
		});
	});

	test(`${kind} grants: an expiry in one chat leaves the same-id grant of the bot's other chat`, async () => {
		await withBot(kind, async (env) => {
			await raise(env, kind, env.chat);
			await raise(env, kind, env.room);
			await allow(env, env.chat);
			env.clock.t += APPROVAL_TTL_MS; // the room card is due; the chat's grant is not consumed
			const expired = await env.bot.approvals.expireDue("alpha", env.room.id);
			assert.deepEqual(
				expired.map((card) => card.status),
				["expired"],
			);
			assert.deepEqual(stored(env, kind), [{ id: "a1", conversation: convs(env).chat }]);
		});
	});

	test(`${kind} grants: a denial in one chat leaves the same-id grant of the bot's other chat`, async () => {
		await withBot(kind, async (env) => {
			await raise(env, kind, env.chat);
			await raise(env, kind, env.room);
			await allow(env, env.chat);
			const denied = await env.bot.approvals.decide("alpha", env.room.id, "a1", "deny");
			assert.equal(denied?.status, "denied");
			assert.deepEqual(stored(env, kind), [{ id: "a1", conversation: convs(env).chat }]);
		});
	});

	test(`${kind} grants: an Allow in one chat does not replace the same-id grant of the other, across a restart`, async () => {
		await withBot(kind, async (env) => {
			await raise(env, kind, env.chat);
			await raise(env, kind, env.room);
			await allow(env, env.chat);
			await env.reopen();
			await allow(env, env.room);
			assert.deepEqual(
				stored(env, kind)
					.map((grant) => grant.conversation)
					.sort(),
				[convs(env).chat, convs(env).room].sort(),
				"each chat keeps its own grant",
			);
			// A grant is still consumed by the matching request whichever chat it was decided in (unchanged).
			assert.equal(consume(env, kind), true);
			assert.equal(consume(env, kind), true);
			assert.equal(consume(env, kind), false);
		});
	});

	test(`${kind} grants: a record written before the conversation field is still read, consumed and dropped by its card`, async () => {
		await withBot(kind, async (env) => {
			writeLegacy(env, kind, env.clock.t + 60_000);
			assert.deepEqual(stored(env, kind), [{ id: "a1" }], "read as it was written");
			assert.equal(consume(env, kind), true, "consumed by the matching request as before");
			assert.deepEqual(stored(env, kind), []);

			// Dropped by its card from either chat, as before (never kept wider than today).
			await raise(env, kind, env.chat);
			await raise(env, kind, env.room);
			writeLegacy(env, kind, env.clock.t + 60_000);
			await env.bot.approvals.decide("alpha", env.room.id, "a1", "deny");
			assert.deepEqual(stored(env, kind), [], "a denial drops the legacy record by id");
			writeLegacy(env, kind, env.clock.t + 60_000);
			await env.bot.approvals.cancelFor("alpha", env.chat.id);
			assert.deepEqual(stored(env, kind), [], "a cancel drops it too");
		});
	});

	test(`${kind} grants: a record with a malformed conversation is no grant`, async () => {
		await withBot(kind, async (env) => {
			writeLegacy(env, kind, env.clock.t + 60_000, { conversation: "1" });
			assert.deepEqual(stored(env, kind), []);
			assert.equal(consume(env, kind), false);
		});
	});
}
