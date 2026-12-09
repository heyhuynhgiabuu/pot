// A card raised in a group chat notifies like a reply there (G4 S4, docs/group-chat-design.md §19): target `room:<id>`,
// entry = the card's pointer in the room's log, after the unread wait, only while the card is pending, the room unseen
// and a member's Notify me on; a job's card keeps notifying from its parent mirror. Faux provider, sandbox off, the
// notify timers driven by hand; the blocked request is written to the egress channel the way the launcher would.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { APPROVAL_REF_ENTRY_KIND } from "../src/core/approval-store.ts";
import { botBySlug, createBot, updateBot } from "../src/core/bots.ts";
import { JobMetaDoc } from "../src/core/job-store.ts";
import { roomTarget } from "../src/core/notify.ts";
import type { NotifyEvent } from "../src/core/notify-policy.ts";
import { readRoom } from "../src/core/rooms-store.ts";
import { egressDirFor } from "../src/sandbox/egress.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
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

type Env = {
	bot: RoomsBot;
	dataDir: string;
	room: string;
	events: NotifyEvent[];
	/** Run every notify wait that is armed now (the unread delay has passed). */
	fire(): void;
	reopen(): Promise<void>;
};

/** A room of pi and scout; "do it" makes the addressed bot raise a card. `notify` turns scout's Notify me on. */
async function withRoom(notify: boolean, run: (env: Env) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-notify-"));
	const script = newScript();
	script.reply = (me, content) => {
		if (isFloorTurn(content)) return fauxAssistantMessage("");
		if (content.includes("do it") && !content.includes(BLOCKED)) return blockedPost(dataDir, me);
		if (content.includes(BLOCKED)) return fauxAssistantMessage(`${me} waits`);
		return fauxAssistantMessage(`answer from ${me}`);
	};
	const events: NotifyEvent[] = [];
	let timers: { fn: () => void; live: boolean }[] = [];
	const env = { dataDir, events } as Env;
	const open = async () => {
		timers = [];
		env.bot = await openRoomsBot(dataDir, {
			script,
			notifier: { notify: (event) => events.push(event) },
			notifySetTimer: (fn) => {
				const timer = { fn, live: true };
				timers.push(timer);
				return () => {
					timer.live = false;
				};
			},
		});
	};
	await open();
	env.fire = () => {
		for (const timer of timers.splice(0)) if (timer.live) timer.fn();
	};
	env.reopen = async () => {
		await env.bot.close();
		await open();
	};
	try {
		await createBot(env.bot.harness, { slug: "scout", role: "scout.", dataDir });
		if (notify) await updateBot(env.bot.harness, "scout", { notify: true });
		env.room = (await env.bot.rooms.create({ members: ["pi", "scout"] })).id;
		await run(env);
	} finally {
		await env.bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

let counter = 0;
const say = (env: Env, text: string) => env.bot.rooms.post(env.room, text, `notify-${++counter}`);
const idle = async (env: Env) => {
	const room = await readRoom(env.bot.harness, env.room);
	await until(async () => room !== undefined && !(await env.bot.rooms.busy(room)), 15_000, "idle");
};
const approvalEvents = (env: Env) => env.events.filter((event) => event.kind === "approval");
/** Wait for a notify decision that must send nothing (it reads the harness asynchronously). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** Scout raises one pending card in the room; returns it and the id of its pointer in the room's log. */
async function raiseScoutCard(env: Env) {
	await say(env, "@scout do it");
	const scoutConversation = async () =>
		(await readRoom(env.bot.harness, env.room))?.convs?.scout as unknown as
			| ConversationId
			| undefined;
	await until(
		async () => {
			const conversation = await scoutConversation();
			return (
				conversation !== undefined && (await env.bot.approvals.list(conversation)).length === 1
			);
		},
		15_000,
		"scout card",
	);
	await idle(env);
	const room = await readRoom(env.bot.harness, env.room);
	const conversation = (await scoutConversation()) as ConversationId;
	const [card] = await env.bot.approvals.list(conversation);
	assert.equal(card?.status, "pending");
	const pointer = (await logEntries(env.bot, room?.logConversation ?? 0)).find(
		(entry) =>
			entry.kind === APPROVAL_REF_ENTRY_KIND &&
			(entry.data as { id?: string; conversation?: number }).id === card?.id &&
			(entry.data as { conversation?: number }).conversation === Number(conversation),
	);
	assert.ok(pointer, "the card's pointer is in the room's log");
	return { card, conversation, pointer: Number(pointer.id) };
}

test("a room card notifies the room once after the wait, with its pointer entry", async () => {
	await withRoom(true, async (env) => {
		const { pointer } = await raiseScoutCard(env);
		assert.deepEqual(approvalEvents(env), [], "nothing before the wait ends");
		env.fire();
		await until(async () => approvalEvents(env).length === 1, 5_000, "approval push");
		assert.deepEqual(approvalEvents(env), [
			{
				kind: "approval",
				target: roomTarget(env.room),
				entryId: String(pointer),
				blockedKind: "permission",
			},
		]);
		env.fire();
		await settle();
		assert.equal(approvalEvents(env).length, 1, "notified once");
	});
});

test("a room card notifies nothing when the room was seen past its pointer", async () => {
	await withRoom(true, async (env) => {
		const { pointer } = await raiseScoutCard(env);
		env.bot.notifications.seen.advance(roomTarget(env.room), pointer);
		env.fire();
		await settle();
		assert.deepEqual(approvalEvents(env), []);
	});
});

test("a room card notifies nothing when no member's Notify me is on", async () => {
	await withRoom(false, async (env) => {
		await raiseScoutCard(env);
		env.fire();
		await settle();
		assert.deepEqual(approvalEvents(env), []);
	});
});

test("a room card decided before the wait ends notifies nothing", async () => {
	await withRoom(true, async (env) => {
		const { card, conversation } = await raiseScoutCard(env);
		assert.equal(
			(await env.bot.approvals.decide("scout", conversation, card?.id ?? "", "deny"))?.status,
			"denied",
		);
		env.fire();
		await settle();
		assert.deepEqual(approvalEvents(env), []);
	});
});

test("a room card cancelled by a message, or by deleting the room, notifies nothing", async () => {
	await withRoom(true, async (env) => {
		const { card, conversation } = await raiseScoutCard(env);
		await say(env, "@scout never mind");
		await idle(env);
		assert.equal((await env.bot.approvals.get(conversation, card?.id ?? ""))?.status, "cancelled");
		env.fire();
		await settle();
		assert.deepEqual(approvalEvents(env), []);
	});
	await withRoom(true, async (env) => {
		await raiseScoutCard(env);
		await env.bot.rooms.remove(env.room);
		env.fire();
		await settle();
		assert.deepEqual(approvalEvents(env), []);
	});
});

test("a restart during the wait still notifies the room card once", async () => {
	await withRoom(true, async (env) => {
		const { pointer } = await raiseScoutCard(env);
		await env.reopen();
		env.fire();
		await until(async () => approvalEvents(env).length === 1, 5_000, "approval push");
		assert.deepEqual(approvalEvents(env), [
			{
				kind: "approval",
				target: roomTarget(env.room),
				entryId: String(pointer),
				blockedKind: "permission",
			},
		]);
	});
});

test("a job's card still notifies its bot's chat from the parent mirror", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-job-notify-"));
	const events: NotifyEvent[] = [];
	const timers: (() => void)[] = [];
	const bot = await openFauxBot(dataDir, {
		notifier: { notify: (event) => events.push(event) },
		notifySetTimer: (fn) => {
			timers.push(fn);
			return () => {};
		},
	});
	try {
		await updateBot(bot.harness, "pi", { notify: true });
		const record = await botBySlug(bot.harness, "pi");
		assert.ok(record);
		const child = await bot.harness.commit(async (tx) => {
			const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
			Object.assign(await tx.doc(JobMetaDoc, created.id), {
				jobId: "j1",
				parentConversation: Number(record.conversationId),
				kind: "user",
				origin: "user",
				restricted: true,
			});
			return created.id;
		}, BACKGROUND_CONTEXT);
		const raised = await bot.approvals.raiseTool({
			bot: record,
			conversationId: child,
			task: 1,
			callId: "c1",
			server: "notes",
			tool: "save",
			argsText: "x",
			argsHash: "h",
		});
		assert.equal(raised.kind, "raised");
		const mirror = (await logEntries(bot, Number(record.conversationId))).find(
			(entry) => entry.kind === APPROVAL_REF_ENTRY_KIND,
		);
		assert.ok(mirror);
		for (const fire of timers.splice(0)) fire();
		await until(async () => events.length === 1, 5_000, "approval push");
		assert.deepEqual(events, [
			{
				kind: "approval",
				target: "pi",
				entryId: String(mirror.id),
				blockedKind: "permission",
			},
		]);
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a card raised in a room conversation after its room was deleted notifies nothing", async () => {
	// Both bot records: one read before the delete still maps the conversation to the gone room, one read after does not.
	for (const readFirst of [true, false]) {
		await withRoom(true, async (env) => {
			const { conversation } = await raiseScoutCard(env);
			const before = await botBySlug(env.bot.harness, "scout");
			await env.bot.rooms.remove(env.room);
			env.fire();
			await settle();
			const record = readFirst ? before : await botBySlug(env.bot.harness, "scout");
			assert.ok(record);
			if (readFirst) assert.ok(Object.keys(record.roomConversations ?? {}).includes(env.room));
			const raised = await env.bot.approvals.raiseTool({
				bot: record,
				conversationId: conversation,
				task: 1,
				callId: "late",
				server: "notes",
				tool: "save",
				argsText: "x",
				argsHash: "h",
			});
			assert.equal(raised.kind, "raised");
			const late = (await env.bot.approvals.list(conversation)).find(
				(card) => card.status === "pending",
			);
			assert.ok(late);
			assert.equal(late.room, undefined, "no place in a gone group chat");
			env.fire();
			await settle();
			assert.deepEqual(approvalEvents(env), []);
		});
	}
});
