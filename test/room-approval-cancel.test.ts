// A new message cancels the addressed bots' cards (G4 S3, docs/group-chat-design.md §19): `post` cancels the pending cards of
// the bots the message addresses, inside its commit, and drops only their grants; the cancel and an expiry reach the open group
// chat as `approval-update`; deleting a room cancels its cards. Faux provider, sandbox off; the blocked request is written to
// the egress channel the way the launcher would.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DenialBreakerDoc } from "../src/core/approval-breaker.ts";
import { ApprovalDoc } from "../src/core/approval-store.ts";
import { APPROVAL_DECISION_ENTRY_KIND, APPROVAL_TTL_MS } from "../src/core/approvals.ts";
import { createBot } from "../src/core/bots.ts";
import { readRoom } from "../src/core/rooms-store.ts";
import { addGrant, egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import { startWebServer, type WebServer } from "../src/web/app.ts";
import { decideApprovalApi } from "../src/web/approvals-api.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import {
	isFloorTurn,
	logEntries,
	newScript,
	openRoomsBot,
	type RoomsBot,
} from "./helpers/rooms-bot.ts";
import { httpRequest, openSse, signIn, until } from "./web/helpers.ts";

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

type Thread = {
	id: number;
	kind: string;
	approval?: { id: string; status: string; conversation: number; bot: string };
};
type Env = {
	bot: RoomsBot;
	web: WebServer;
	dataDir: string;
	clock: { now: number };
	reopen: () => Promise<void>;
	get(path: string): Promise<{ status: number; json: { entries: Thread[]; busy: boolean } }>;
	sse(path: string): ReturnType<typeof openSse>;
};

/** A room of pi, scout and kairos; a message containing "do it" makes the addressed bot raise a card. */
async function withRoom(run: (env: Env, roomId: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-cancel-"));
	const script = newScript();
	script.reply = (me, content) => {
		if (isFloorTurn(content)) return fauxAssistantMessage("");
		if (content.includes("do it") && !content.includes(BLOCKED)) return blockedPost(dataDir, me);
		if (content.includes(BLOCKED)) return fauxAssistantMessage(`${me} waits`);
		return fauxAssistantMessage(`answer from ${me}`);
	};
	const clock = { now: Date.now() };
	let cookie = "";
	const env = { dataDir, clock } as Env;
	const open = async () => {
		env.bot = await openRoomsBot(dataDir, { script, now: () => clock.now });
		const auth = new Auth(loadOwnerKey(env.bot.stateDir), new SessionStore(env.bot.stateDir));
		env.web = await startWebServer({
			bot: env.bot,
			rooms: env.bot.rooms,
			auth,
			host: "127.0.0.1",
			port: 0,
			heartbeatMs: 60_000,
			log: () => {},
		});
		cookie = await signIn(env.web);
	};
	await open();
	Object.assign(env, {
		get: (url: string) => httpRequest(`${env.web.url}${url}`, "GET", { Cookie: cookie }),
		sse: (url: string) => openSse(`${env.web.url}${url}`, { Cookie: cookie }),
		reopen: async () => {
			await env.web.close().catch(() => {});
			await env.bot.close();
			await open();
		},
	});
	try {
		await createBot(env.bot.harness, { slug: "scout", role: "scout.", dataDir });
		await createBot(env.bot.harness, { slug: "kairos", role: "kairos.", dataDir });
		const room = await env.bot.rooms.create({ members: ["pi", "scout", "kairos"] });
		await run(env, room.id);
	} finally {
		await env.web.close().catch(() => {});
		await env.bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

let counter = 0;
const say = (env: Env, room: string, text: string, request = `cancel-${++counter}`) =>
	env.bot.rooms.post(room, text, request);
const idle = (env: Env, room: string) => async () =>
	(await env.get(`/api/rooms/${room}/messages`)).json.busy === false;
const conversationOf = async (env: Env, room: string, slug: string) =>
	(await readRoom(env.bot.harness, room))?.convs?.[slug] as unknown as ConversationId;
const statusOf = async (env: Env, room: string, slug: string) => {
	const conversation = await conversationOf(env, room, slug);
	return conversation === undefined
		? []
		: (await env.bot.approvals.list(conversation)).map((card) => card.status);
};

/** Scout and pi each raise one pending card (kairos has none). */
async function raiseTwo(env: Env, room: string): Promise<void> {
	for (const slug of ["scout", "pi"]) {
		await say(env, room, `@${slug} do it`);
		await until(async () => (await statusOf(env, room, slug)).length === 1, 15_000, `${slug} card`);
		await until(idle(env, room), 15_000, "idle");
	}
	assert.deepEqual(await statusOf(env, room, "scout"), ["pending"]);
	assert.deepEqual(await statusOf(env, room, "pi"), ["pending"]);
}

/** Stands for another chat of the same bot whose card has the same id (card ids restart per chat). */
const OTHER_CHAT = 999_999;

/**
 * One unused grant per bot for its first card (what an Allow would have left behind), plus a same-id grant of the
 * bot's other chat that nothing in this room may drop.
 */
async function grantBoth(env: Env, room: string): Promise<void> {
	for (const slug of ["scout", "pi"]) {
		const conversation = await conversationOf(env, room, slug);
		const [card] = await env.bot.approvals.list(conversation);
		for (const chat of [Number(conversation), OTHER_CHAT])
			addGrant(egressDirFor(env.dataDir, slug), {
				id: card?.id ?? "",
				host: "site.test",
				method: "POST",
				path: "/x",
				expiresAt: env.clock.now + 60_000,
				conversation: chat,
			});
		assert.equal(grants(env, slug).length, 1, "this room's grant is written");
		assert.equal(otherChatGrants(env, slug), 1, "the other chat's grant is kept beside it");
	}
}
/** The bot's grants of this room's cards. */
const grants = (env: Env, slug: string) =>
	readGrants(egressDirFor(env.dataDir, slug)).filter((g) => g.conversation !== OTHER_CHAT);
/** How many of the bot's other-chat grants are left. */
const otherChatGrants = (env: Env, slug: string) =>
	readGrants(egressDirFor(env.dataDir, slug)).filter((g) => g.conversation === OTHER_CHAT).length;

test("@kairos hi keeps the other bots' cards and grants; floor turns address nobody", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		await grantBoth(env, room);
		await say(env, room, "@kairos hi");
		await until(idle(env, room), 15_000, "idle");
		assert.deepEqual(await statusOf(env, room, "scout"), ["pending"]);
		assert.deepEqual(await statusOf(env, room, "pi"), ["pending"]);
		assert.equal(grants(env, "scout").length, 1);
		assert.equal(grants(env, "pi").length, 1);
	});
});

test("@scout never mind cancels scout's card and drops only scout's grant; the thread shows Cancelled live", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		await grantBoth(env, room);
		const stored = await readRoom(env.bot.harness, room);
		const stream = await env.sse(`/api/rooms/${room}/stream`);
		await stream.waitFor((events) => events.length >= 1);

		await say(env, room, "@scout never mind");
		await stream.waitFor((events) =>
			events.some((e) =>
				(e.data.entries ?? []).some(
					(x: Thread) => x.kind === "approval-update" && x.approval?.status === "cancelled",
				),
			),
		);
		const updates = stream.events
			.flatMap((e) => (e.data.entries ?? []) as Thread[])
			.filter((x) => x.kind === "approval-update");
		assert.deepEqual(
			updates.map((x) => [x.approval?.bot, x.approval?.status]),
			[["scout", "cancelled"]],
		);
		stream.close();
		await until(idle(env, room), 15_000, "idle");

		const scoutCard = (await env.bot.approvals.list(await conversationOf(env, room, "scout")))[0];
		assert.equal(scoutCard?.status, "cancelled");
		assert.equal(scoutCard?.decidedBy, "user");
		assert.deepEqual(await statusOf(env, room, "pi"), ["pending"]);
		assert.deepEqual(grants(env, "scout"), [], "the addressed bot's grant is dropped");
		assert.equal(otherChatGrants(env, "scout"), 1, "its other chat's same-id grant stays");
		assert.equal(grants(env, "pi").length, 1, "another bot's grant stays");
		const decisions = (await logEntries(env.bot, stored?.logConversation ?? 0)).filter(
			(entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND,
		);
		assert.deepEqual(
			decisions.map((entry) => (entry.data as { status: string }).status),
			["cancelled"],
		);
		const cards = (await env.get(`/api/rooms/${room}/messages`)).json.entries.filter(
			(e) => e.kind === "approval",
		);
		assert.deepEqual(
			cards.map((e) => [e.approval?.bot, e.approval?.status]),
			[
				["scout", "cancelled"],
				["pi", "pending"],
			],
		);

		// A decide on the cancelled card is refused: nothing is granted and no retry runs.
		const conversation = await conversationOf(env, room, "scout");
		const after = await env.bot.approvals.decide(
			"scout",
			conversation,
			scoutCard?.id ?? "",
			"allow",
		);
		assert.equal(after?.status, "cancelled");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(grants(env, "scout"), []);
		assert.equal(
			await env.bot.harness.commit(
				(tx) => tx.submissionByRequest(conversation, `approve:${scoutCard?.id}`),
				BACKGROUND_CONTEXT,
			),
			undefined,
		);
	});
});

test("a message to a bot drops the unused grant of its ALLOWED card too (as in 1:1); the card stays allowed", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		const conversation = await conversationOf(env, room, "scout");
		const [card] = await env.bot.approvals.list(conversation);
		assert.ok(card);
		await env.bot.harness.commit(async (tx) => {
			const doc = await tx.doc(ApprovalDoc, conversation, card.id, card.id);
			Object.assign(doc, {
				status: "allowed",
				decidedBy: "user",
				decidedAt: env.clock.now,
				grantWritten: true,
			});
		}, BACKGROUND_CONTEXT);
		await grantBoth(env, room);
		await say(env, room, "@scout thanks");
		await until(idle(env, room), 15_000, "idle");
		assert.deepEqual(await statusOf(env, room, "scout"), ["allowed"]);
		assert.deepEqual(grants(env, "scout"), [], "the addressed bot's unused grant is dropped");
		assert.equal(otherChatGrants(env, "scout"), 1, "its other chat's same-id grant stays");
		assert.equal(grants(env, "pi").length, 1, "another bot's grant stays");
	});
});

test("a message with no @ cancels the default bot's cards and leaves the others", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		await say(env, room, "any news?");
		await until(idle(env, room), 15_000, "idle");
		assert.deepEqual(await statusOf(env, room, "pi"), ["cancelled"]);
		assert.deepEqual(await statusOf(env, room, "scout"), ["pending"]);
	});
});

test("an @ inside the reply's quote addresses nobody: the default bot's cards go, the quoted bot's stay", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		await say(env, room, "> @scout hello\n\nthanks");
		await until(idle(env, room), 15_000, "idle");
		assert.deepEqual(await statusOf(env, room, "scout"), ["pending"]);
		assert.deepEqual(await statusOf(env, room, "pi"), ["cancelled"]);
	});
});

test("a replayed request cancels nothing", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		const first = await say(env, room, "@scout never mind", "same-request");
		assert.equal(first.duplicate, false);
		await until(idle(env, room), 15_000, "idle");
		assert.deepEqual(await statusOf(env, room, "scout"), ["cancelled"]);
		// A new card, then the same request again: it is not a new message.
		await say(env, room, "@scout do it");
		await until(
			async () => (await statusOf(env, room, "scout")).length === 2,
			15_000,
			"second card",
		);
		await until(idle(env, room), 15_000, "idle");
		const again = await say(env, room, "@scout never mind", "same-request");
		assert.equal(again.duplicate, true);
		assert.deepEqual(await statusOf(env, room, "scout"), ["cancelled", "pending"]);
	});
});

test("restart: a post after reopening still cancels", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		await env.reopen();
		await say(env, room, "@scout never mind");
		await until(idle(env, room), 15_000, "idle");
		assert.deepEqual(await statusOf(env, room, "scout"), ["cancelled"]);
		assert.deepEqual(await statusOf(env, room, "pi"), ["pending"]);
	});
});

test("expiry reaches the open group chat as approval-update, for every expired card, whatever page it is on", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		for (const text of ["@kairos one", "@kairos two"]) {
			await say(env, room, text);
			await until(idle(env, room), 15_000, "idle");
		}
		const stream = await env.sse(`/api/rooms/${room}/stream`);
		await stream.waitFor((events) => events.length >= 1);
		env.clock.now += APPROVAL_TTL_MS + 1000;
		await env.get(`/api/rooms/${room}/messages?limit=2`); // the client's re-read of the newest page runs expireDue
		await stream.waitFor(
			(events) =>
				events
					.flatMap((e) => (e.data.entries ?? []) as Thread[])
					.filter((x) => x.kind === "approval-update").length >= 2,
		);
		const updates = stream.events
			.flatMap((e) => (e.data.entries ?? []) as Thread[])
			.filter((x) => x.kind === "approval-update");
		assert.deepEqual(updates.map((x) => x.approval?.status).sort(), ["expired", "expired"]);
		stream.close();
	});
});

test("deleting the room cancels its members' cards and grants; the web route sees the stored cancelled", async () => {
	await withRoom(async (env, room) => {
		await raiseTwo(env, room);
		await grantBoth(env, room);
		const scout = await conversationOf(env, room, "scout");
		const pi = await conversationOf(env, room, "pi");
		const [card] = await env.bot.approvals.list(scout);
		assert.ok(card);
		await env.bot.rooms.remove(room);

		assert.equal((await env.bot.approvals.get(scout, card.id))?.status, "cancelled");
		assert.deepEqual(
			(await env.bot.approvals.list(pi)).map((c) => c.status),
			["cancelled"],
		);
		assert.deepEqual(grants(env, "scout"), []);
		assert.deepEqual(grants(env, "pi"), []);
		assert.equal(
			otherChatGrants(env, "scout") + otherChatGrants(env, "pi"),
			2,
			"other chats' grants stay",
		);
		const routed = await decideApprovalApi(env.bot, "scout", card.id, {
			conversation: Number(scout),
			decision: "allow",
		});
		assert.partialDeepStrictEqual(routed.json, { status: "cancelled" });
	});
});

test("a user message resets orphaned room denial breaker state even when revoke is empty", async () => {
	await withRoom(async (env, room) => {
		await say(env, room, "@scout hi");
		await until(idle(env, room));
		const scout = await conversationOf(env, room, "scout");
		assert.ok(scout);
		// Seed breaker directly with no ApprovalDoc entries so `cancelIn` returns `revoke: []`.
		await env.bot.harness.commit(async (tx) => {
			const doc = await tx.doc(DenialBreakerDoc, scout);
			doc.scopes = { "web:example.com": 3 };
		}, BACKGROUND_CONTEXT);
		const before = await env.bot.harness.snapshot(DenialBreakerDoc, scout, BACKGROUND_CONTEXT);
		assert.equal(before?.scopes["web:example.com"], 3);

		await say(env, room, "@scout try again");
		await until(idle(env, room));
		const after = await env.bot.harness.snapshot(DenialBreakerDoc, scout, BACKGROUND_CONTEXT);
		assert.deepEqual(after?.scopes, {});
		assert.equal(after?.runFirst, undefined);
	});
});
