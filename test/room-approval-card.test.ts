// The card shows in the group chat (G4 S2, docs/group-chat-design.md §19): a card raised in a room conversation is stored
// with a pointer in the room's log, so the thread, the stream and the room list show it, and a restart keeps it.
// Faux provider, sandbox off; the blocked request is written to the egress channel the way the launcher would.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { APPROVAL_REF_ENTRY_KIND } from "../src/core/approval-store.ts";
import { APPROVAL_DECISION_ENTRY_KIND, APPROVAL_TTL_MS } from "../src/core/approvals.ts";
import { createBot } from "../src/core/bots.ts";
import { readRoom } from "../src/core/rooms-store.ts";
import { egressDirFor } from "../src/sandbox/egress.ts";
import { startWebServer, type WebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import {
	isFloorTurn,
	logEntries,
	newScript,
	openRoomsBot,
	type RoomsBot,
	type Script,
} from "./helpers/rooms-bot.ts";
import { httpRequest, openSse, signIn, until } from "./web/helpers.ts";

const BLOCKED = "Approval needed";

/** A bash call whose POST the launcher refused: the line it would have written to `slug`'s egress channel. */
function blockedPost(dataDir: string, slug: string, at = "/x"): AssistantMessage {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(
		path.join(dir, "blocked.jsonl"),
		`${JSON.stringify({ at: Date.now(), method: "POST", host: "site.test", path: at })}\n`,
		{ mode: 0o600 },
	);
	return fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], {
		stopReason: "toolUse",
	});
}

type RoomRow = { id: string; lastActivityAt: number; preview: string };
type Json = { entries: Thread[]; busy: boolean; rooms: RoomRow[]; room: RoomRow };

type Env = {
	bot: RoomsBot;
	web: WebServer;
	script: Script;
	dataDir: string;
	clock: { now: number };
	get(path: string): Promise<{ status: number; json: Json }>;
	post(path: string, body: unknown): Promise<{ status: number; json: Json }>;
	sse(path: string, headers?: Record<string, string>): ReturnType<typeof openSse>;
	reopen: () => Promise<void>;
};

async function withCardRoom(run: (env: Env) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-card-"));
	const script = newScript();
	script.reply = (me, content) => {
		if (isFloorTurn(content)) return fauxAssistantMessage("");
		if (content.includes("do it")) return blockedPost(dataDir, "scout");
		if (content.includes(BLOCKED)) return fauxAssistantMessage("scout waits");
		return fauxAssistantMessage(`answer from ${me}`);
	};
	const clock = { now: Date.now() };
	const now = () => clock.now;
	let cookie = "";
	const env = {} as Env;
	const open = async () => {
		env.bot = await openRoomsBot(dataDir, { script, now });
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
		script,
		dataDir,
		clock,
		get: (url: string) => httpRequest(`${env.web.url}${url}`, "GET", { Cookie: cookie }),
		post: (url: string, body: unknown) => {
			const text = JSON.stringify(body);
			return httpRequest(
				`${env.web.url}${url}`,
				"POST",
				{
					Cookie: cookie,
					Origin: env.web.url,
					"Content-Type": "application/json",
					"Content-Length": String(Buffer.byteLength(text)),
				},
				text,
			);
		},
		sse: (url: string, headers: Record<string, string> = {}) =>
			openSse(`${env.web.url}${url}`, { Cookie: cookie, ...headers }),
		reopen: async () => {
			await env.web.close().catch(() => {});
			await env.bot.close();
			await open();
		},
	});
	try {
		await createBot(env.bot.harness, { slug: "scout", role: "scout.", dataDir });
		await run(env);
	} finally {
		await env.web.close().catch(() => {});
		await env.bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

type Thread = {
	id: number;
	kind: string;
	text?: string;
	approval?: { id: string; status: string; conversation: number; room?: string };
};
const thread = async (env: Env, room: string, query = ""): Promise<Thread[]> =>
	(await env.get(`/api/rooms/${room}/messages${query}`)).json.entries;
const idle = (env: Env, room: string) => async () =>
	(await env.get(`/api/rooms/${room}/messages`)).json.busy === false;
let counter = 0;
const say = (env: Env, room: string, text: string) =>
	env.post(`/api/rooms/${room}/messages`, { text, requestId: `card-${++counter}` });

/** A room with `pi` and `scout` where the user's "do it" raised one card on scout's room conversation. */
async function raisedCard(env: Env) {
	const room = (await env.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
	await say(env, room.id, "@scout do it");
	await until(
		async () => (await thread(env, room.id)).some((e) => e.kind === "approval"),
		15_000,
		"card",
	);
	await until(idle(env, room.id), 15_000, "idle");
	const stored = await readRoom(env.bot.harness, room.id);
	const conversation = stored?.convs?.scout as unknown as ConversationId;
	const [card] = await env.bot.approvals.list(conversation);
	assert.ok(card);
	return { room, stored, conversation, card };
}

test("one commit stores the card (with its room) and the room-log pointer", async () => {
	await withCardRoom(async (env) => {
		const { stored, conversation, card } = await raisedCard(env);
		assert.equal(card.room, stored?.id);
		assert.equal(card.roomLog, stored?.logConversation);
		const refs = (await logEntries(env.bot, stored?.logConversation ?? 0)).filter(
			(entry) => entry.kind === APPROVAL_REF_ENTRY_KIND,
		);
		assert.equal(refs.length, 1);
		assert.deepEqual(refs[0]?.data, {
			id: card.id,
			conversation: Number(conversation),
			at: card.at,
		});
	});
});

test("the thread order is user < card < answer; no card text reaches a bot's room input", async () => {
	await withCardRoom(async (env) => {
		const { room, card } = await raisedCard(env);
		const entries = await thread(env, room.id);
		assert.deepEqual(
			entries.map((e) => (e.kind === "approval" ? "card" : e.kind)),
			["user", "card", "bot"],
		);
		assert.equal(entries[1]?.approval?.id, card.id);
		assert.equal(entries[1]?.approval?.room, room.id);
		assert.equal(entries[1]?.approval?.status, "pending");

		await say(env, room.id, "@pi meanwhile");
		await say(env, room.id, "@scout and now");
		await until(
			async () => (await thread(env, room.id)).filter((e) => e.kind === "bot").length >= 3,
			15_000,
			"answers",
		);
		await until(idle(env, room.id), 15_000, "idle");
		const inputs = env.script.calls.filter(
			(call) => call.content.includes("meanwhile") || call.content.includes("and now"),
		);
		assert.ok(inputs.length >= 2);
		for (const call of inputs) {
			assert.ok(!call.content.includes("site.test"), `${call.me}'s room input has no card text`);
			assert.ok(!call.content.includes(BLOCKED), `${call.me}'s room input has no card text`);
		}
	});
});

test("the card shows at its place with its current status, also on an older page", async () => {
	await withCardRoom(async (env) => {
		const { room, conversation, card } = await raisedCard(env);
		await env.bot.approvals.decide("scout", conversation, card.id, "deny");
		await until(idle(env, room.id), 15_000, "idle");
		for (let n = 0; n < 3; n += 1) {
			await say(env, room.id, `@pi more ${n}`);
			await until(idle(env, room.id), 15_000, "idle");
		}
		const all = await thread(env, room.id);
		const cardEntry = all.find((e) => e.kind === "approval");
		assert.equal(cardEntry?.approval?.status, "denied");
		assert.equal(
			all.findIndex((e) => e.kind === "approval"),
			1,
			"the card sits after the first message",
		);
		// An older page: the newest entries end before the card.
		const newest = all.at(-1)?.id ?? 0;
		const older = await thread(env, room.id, `?before=${cardEntry?.id ?? 0}&limit=5`);
		assert.ok(
			older.every((e) => e.id < (cardEntry?.id ?? 0)),
			"before the card",
		);
		const around = await thread(env, room.id, `?limit=${all.length}`);
		assert.equal(around.find((e) => e.kind === "approval")?.approval?.status, "denied");
		assert.ok(newest > 0);
		const paged = await thread(env, room.id, `?before=${(cardEntry?.id ?? 0) + 1}&limit=1`);
		assert.equal(paged[0]?.kind, "approval");
		assert.equal(paged[0]?.approval?.status, "denied", "the older page shows the CURRENT status");
	});
});

test("a decide sends approval-update into the room stream; a Last-Event-ID resume resends nothing", async () => {
	await withCardRoom(async (env) => {
		const { room, conversation, card } = await raisedCard(env);
		const stream = await env.sse(`/api/rooms/${room.id}/stream`);
		await stream.waitFor((events) => events.length >= 1);
		const snapshot = stream.events[0]?.data.entries as Thread[];
		assert.deepEqual(
			snapshot.map((e) => e.kind),
			["user", "approval", "bot"],
		);
		await env.bot.approvals.decide("scout", conversation, card.id, "deny");
		await stream.waitFor((events) =>
			events.some((e) => (e.data.entries ?? []).some((x: Thread) => x.kind === "approval-update")),
		);
		const update = stream.events
			.flatMap((e) => (e.data.entries ?? []) as Thread[])
			.find((x) => x.kind === "approval-update");
		assert.equal(update?.approval?.id, card.id);
		assert.equal(update?.approval?.status, "denied");
		const newest = String(stream.events.at(-1)?.id);
		stream.close();

		const resumed = await env.sse(`/api/rooms/${room.id}/stream`, { "Last-Event-ID": newest });
		await resumed.waitFor((events) => events.length >= 1);
		assert.deepEqual(resumed.events[0]?.data.entries, [], "nothing is resent");
		resumed.close();
	});
});

test("restart: the card is still pending in place; a decide and an expiry after reopening show", async () => {
	await withCardRoom(async (env) => {
		const { room, conversation, card } = await raisedCard(env);
		await env.reopen();
		const after = await thread(env, room.id);
		assert.deepEqual(
			after.map((e) => (e.kind === "approval" ? "card" : e.kind)),
			["user", "card", "bot"],
		);
		assert.equal(after[1]?.approval?.status, "pending");

		await env.bot.approvals.decide("scout", conversation, card.id, "deny");
		assert.equal((await thread(env, room.id))[1]?.approval?.status, "denied");
		const decisions = (
			await logEntries(env.bot, (await readRoom(env.bot.harness, room.id))?.logConversation ?? 0)
		).filter((entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND);
		assert.equal(decisions.length, 1);

		// A second card: it expires after reopening, and the messages route (expireDue first) shows it expired.
		await say(env, room.id, "@scout do it again");
		await until(
			async () => (await thread(env, room.id)).filter((e) => e.kind === "approval").length === 2,
			15_000,
			"second card",
		);
		await until(idle(env, room.id), 15_000, "idle");
		await env.reopen();
		env.clock.now += APPROVAL_TTL_MS + 1000;
		const cards = (await thread(env, room.id)).filter((e) => e.kind === "approval");
		assert.deepEqual(
			cards.map((e) => e.approval?.status),
			["denied", "expired"],
		);
		const stored = await env.bot.approvals.get(conversation, cards[1]?.approval?.id ?? "");
		assert.equal(stored?.status, "expired");
	});
});

test("a new card bumps the room's lastActivityAt", async () => {
	await withCardRoom(async (env) => {
		// The card lands later than the user's message, and scout's answer is held back: only the card can move the room.
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const reply = env.script.reply;
		env.script.reply = async (me, content, signal) => {
			if (content.includes("do it") && !content.includes(BLOCKED)) env.clock.now += 60_000;
			if (content.includes(BLOCKED)) await held;
			return reply(me, content, signal);
		};
		try {
			const room = (await env.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
			await say(env, room.id, "@scout do it");
			const conversation = async () =>
				(await readRoom(env.bot.harness, room.id))?.convs?.scout as unknown as ConversationId;
			await until(
				async () => (await env.bot.approvals.list(await conversation())).length > 0,
				15_000,
				"the card is stored",
			);
			const [raised] = await env.bot.approvals.list(await conversation());
			const row = (await env.get("/api/rooms")).json.rooms[0];
			const user = (await thread(env, room.id)).find((e) => e.kind === "user");
			assert.ok(raised && user);
			assert.equal(row?.lastActivityAt, raised.at, "the room's activity is the card's time");
			assert.ok(raised.at > (user as unknown as { at: number }).at);
		} finally {
			release();
		}
	});
});
