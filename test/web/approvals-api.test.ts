// M3b approvals routes (src/web/approvals-api.ts): answer a card, the pending list ("Needs you"), the per-bot decision log,
// and the cards in the thread and in the live stream. A real server over the faux bot; cards are raised the way the
// launcher raises them (a line in blocked.jsonl, then a bash call).
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import {
	APPROVAL_DECISION_ENTRY_KIND,
	APPROVAL_RETRY_ENTRY_KIND,
	APPROVAL_TTL_MS,
} from "../../src/core/approvals.ts";
import { createBot, ensureRoomConversation } from "../../src/core/bots.ts";
import { egressDirFor, readGrants } from "../../src/sandbox/egress.ts";
import { type Harnessed, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

class Clock {
	t = Date.UTC(2026, 10, 19, 9, 0);
	now = () => this.t;
}

/** A faux script: a bash call, an answer, then plenty of answers for the retries an Allow starts. */
function script(): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("bash", { command: "curl -X POST http://site.test/x" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("waiting for your OK"),
		...Array.from({ length: 12 }, () => fauxAssistantMessage("done")),
	];
}

/** What the launcher logs while a command runs: one refused send per `path`. */
function logAttempts(dataDir: string, slug: string, paths: string[], at: number) {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lines = paths.map((p) =>
		JSON.stringify({ at, method: "POST", host: "site.test", path: p }),
	);
	writeFileSync(path.join(dir, "blocked.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

/** Raise one card for `slug` in `conversation` (the bot's chat or a room conversation). */
async function raise(
	h: Harnessed,
	clock: Clock,
	conversation: Conversation,
	slug: string,
	p = "/x",
) {
	logAttempts(h.dataDir, slug, [p], clock.now());
	h.bot.faux.setResponses(script());
	await (await conversation.submit({ type: "input", content: "post it" }, ctx)).wait(ctx);
	await conversation.waitForIdle(ctx);
}

/** How many commits the Session stored while `run` runs (a read-only request must store none). */
async function commitsDuring(h: Harnessed, run: () => Promise<unknown>): Promise<number> {
	let count = 0;
	const observation = h.bot.harness.observeCommits({
		advance: () => {
			count += 1;
		},
		end: () => {},
	});
	try {
		await run();
	} finally {
		observation.detach();
	}
	return count;
}

const entriesOf = (conversation: Conversation) =>
	conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 400, undefined),
		ctx,
	);

test("POST decide: allow grants once and retries once, a replay changes nothing; deny writes no grant", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, conversation, "alpha", "/x");
			await raise(h, clock, conversation, "alpha", "/y");
			const dir = egressDirFor(h.dataDir, "alpha");
			const convo = Number(conversation.id);
			const decisions = async () =>
				(await entriesOf(conversation)).items.filter((e) => e.kind === APPROVAL_DECISION_ENTRY_KIND)
					.length;

			const allow = await h.post("/api/bots/alpha/approvals/a1", {
				conversation: convo,
				decision: "allow",
			});
			assert.equal(allow.status, 200);
			assert.equal(allow.json.status, "allowed");
			assert.equal(allow.json.decidedBy, "user");
			assert.equal(allow.json.decidedAt, clock.now());
			assert.equal(allow.json.host, "site.test");
			assert.equal(readGrants(dir).length, 1, "the grant is in the launcher's file");
			const retries = async () =>
				(await entriesOf(conversation)).items.filter((e) => e.kind === APPROVAL_RETRY_ENTRY_KIND)
					.length;
			assert.equal(await retries(), 1, "one retry submitted");
			assert.equal(await decisions(), 1, "one decision entry");

			clock.t += 5_000;
			const again = await h.post("/api/bots/alpha/approvals/a1", {
				conversation: convo,
				decision: "allow",
			});
			assert.equal(again.status, 200);
			assert.deepEqual(again.json, allow.json, "the same state");
			assert.equal(readGrants(dir).length, 1, "no second grant");
			assert.equal(await retries(), 1, "no second retry");
			assert.equal(await decisions(), 1, "no second decision entry");
			const flipped = await h.post("/api/bots/alpha/approvals/a1", {
				conversation: convo,
				decision: "deny",
			});
			assert.equal(flipped.status, 200);
			assert.equal(flipped.json.status, "allowed", "a final card is not changed by a later answer");
			assert.equal(await decisions(), 1, "a final card's answer appends nothing");

			const deny = await h.post("/api/bots/alpha/approvals/a2", {
				conversation: convo,
				decision: "deny",
			});
			assert.equal(deny.status, 200);
			assert.equal(deny.json.status, "denied");
			assert.equal(
				readGrants(dir).filter((g) => g.id === "a2").length,
				0,
				"a denial writes no grant",
			);
			assert.equal(await retries(), 1, "a denial submits no retry");
			assert.equal(await decisions(), 2, "one decision entry per card");
		},
		{ now: clock.now },
	);
});

test("POST decide: concurrent answers to one card — one grant, one retry, one decision entry; the decision entry is in the decision's own commit", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, conversation, "alpha", "/x");
			const dir = egressDirFor(h.dataDir, "alpha");
			const body = { conversation: Number(conversation.id), decision: "allow" as const };

			const replies = await Promise.all([
				h.post("/api/bots/alpha/approvals/a1", body),
				h.post("/api/bots/alpha/approvals/a1", body),
				h.post("/api/bots/alpha/approvals/a1", { ...body, decision: "deny" }),
				h.post("/api/bots/alpha/approvals/a1", body),
			]);
			for (const reply of replies) {
				assert.equal(reply.status, 200);
				assert.equal(reply.json.status, "allowed");
			}
			assert.equal(readGrants(dir).length, 1, "one grant for four answers");
			const page = await entriesOf(conversation);
			assert.equal(
				page.items.filter((e) => e.kind === APPROVAL_RETRY_ENTRY_KIND).length,
				1,
				"one retry",
			);
			const decisions = page.items.filter((e) => e.kind === APPROVAL_DECISION_ENTRY_KIND);
			assert.equal(decisions.length, 1, "one decision entry");
			assert.deepEqual(decisions[0]?.data, { id: "a1", status: "allowed" });
			assert.ok(
				(decisions[0]?.id as number) > 0,
				"it is an appended entry, written with the decision, not replayed",
			);
		},
		{ now: clock.now },
	);
});

test("POST decide: 404 unknown bot / id / foreign conversation / another bot's card, 400 malformed body, 200 on a cancelled card", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const { conversation: beta } = await createBot(h.bot.harness, { slug: "beta", role: "B." });
			await raise(h, clock, conversation, "alpha");
			const convo = Number(conversation.id);
			const ok = { conversation: convo, decision: "allow" };

			assert.equal((await h.post("/api/bots/ghost/approvals/a1", ok)).status, 404);
			assert.equal((await h.post("/api/bots/alpha/approvals/zz", ok)).status, 404);
			assert.equal(
				(await h.post("/api/bots/beta/approvals/a1", { conversation: convo, decision: "allow" }))
					.status,
				404,
				"another bot's slug",
			);
			assert.equal(
				(await h.bot.approvals.get(conversation.id, "a1"))?.status,
				"pending",
				"the refused answer changed nothing: the card is still pending",
			);
			assert.equal(
				(
					await h.post("/api/bots/beta/approvals/a1", {
						conversation: Number(beta.id),
						decision: "allow",
					})
				).status,
				404,
				"beta has no such card",
			);
			assert.equal(
				(await h.post("/api/bots/alpha/approvals/a1", { ...ok, conversation: 99999 })).status,
				404,
			);
			assert.equal(
				readGrants(egressDirFor(h.dataDir, "alpha")).length,
				0,
				"no refused request granted anything",
			);

			for (const body of [
				{},
				{ conversation: convo },
				{ decision: "allow" },
				{ conversation: "1", decision: "allow" },
				{ conversation: 1.5, decision: "allow" },
				{ conversation: convo, decision: "always" },
				{ conversation: convo, decision: 1 },
			])
				assert.equal(
					(await h.post("/api/bots/alpha/approvals/a1", body)).status,
					400,
					JSON.stringify(body),
				);
			assert.equal(
				(await h.request("POST", "/api/bots/alpha/approvals/a1", { raw: "[1]" })).status,
				400,
			);

			// A newer message cancels the pending card: deciding it is 200 with the card as it is.
			h.bot.faux.setResponses(script());
			await h.bot.approvals.cancelFor("alpha", conversation.id);
			const late = await h.post("/api/bots/alpha/approvals/a1", ok);
			assert.equal(late.status, 200);
			assert.equal(late.json.status, "cancelled");
			assert.equal(readGrants(egressDirFor(h.dataDir, "alpha")).length, 0);
		},
		{ now: clock.now },
	);
});

test("POST decide: same session and same-site rules as every write route (401 without a session, 403 without or with a foreign Origin)", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, conversation, "alpha");
			const body = { conversation: Number(conversation.id), decision: "allow" };
			const path = "/api/bots/alpha/approvals/a1";
			assert.equal((await h.request("POST", path, { body, cookie: false })).status, 401);
			assert.equal((await h.request("POST", path, { body, proper: false })).status, 403);
			assert.equal(
				(await h.request("POST", path, { body, headers: { Origin: "http://evil.example" } }))
					.status,
				403,
			);
			assert.equal(
				(await h.request("POST", path, { body, headers: { "Sec-Fetch-Site": "cross-site" } }))
					.status,
				403,
				"a cross-site fetch is refused even with the right Origin",
			);
			assert.equal(
				(
					await h.request("POST", path, {
						raw: JSON.stringify(body),
						headers: { "Content-Type": "text/plain" },
					})
				).status,
				415,
				"a non-JSON body is refused before it is read",
			);
			assert.equal((await h.request("GET", "/api/approvals", { cookie: false })).status, 401);
			assert.equal(
				(await h.request("GET", "/api/bots/alpha/approvals", { cookie: false })).status,
				401,
			);
			assert.equal(
				(await h.get("/api/bots/alpha/approvals")).json.approvals[0].status,
				"pending",
				"nothing was decided",
			);
			assert.equal(readGrants(egressDirFor(h.dataDir, "alpha")).length, 0);
		},
		{ now: clock.now },
	);
});

test("GET /api/approvals: pending cards of every bot and conversation (chat and room), expired ones left out", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const { conversation: beta } = await createBot(h.bot.harness, { slug: "beta", role: "B." });
			const roomId = await h.bot.harness.commit(
				(tx) => ensureRoomConversation(tx, "alpha", "r1"),
				ctx,
			);
			assert.ok(roomId !== undefined);
			const room = await h.bot.harness.conversation(roomId, ctx);
			assert.ok(room);
			await raise(h, clock, alpha, "alpha", "/chat");
			await raise(h, clock, beta, "beta", "/beta");
			clock.t += 1_000;
			await raise(h, clock, room, "alpha", "/room");

			const list = await h.get("/api/approvals");
			assert.equal(list.status, 200);
			const items = list.json.approvals as Record<string, unknown>[];
			assert.deepEqual(
				items.map((i) => `${i.bot} ${i.pathPreview}`),
				["alpha /chat", "beta /beta", "alpha /room"],
			);
			const first = items[0] as Record<string, unknown>;
			assert.deepEqual(Object.keys(first).sort(), [
				"bot",
				"conversation",
				"createdAt",
				"decidedAt",
				"decidedBy",
				"expiresAt",
				"host",
				"id",
				"kind",
				"method",
				"origin",
				"pathPreview",
				"status",
			]);
			assert.equal(first.conversation, Number(alpha.id));
			assert.equal(first.host, "site.test");
			assert.equal(first.method, "POST");
			assert.equal(first.expiresAt, null, "the user's own chat never expires");
			assert.equal(items[2]?.conversation, Number(roomId));
			assert.equal(items[2]?.expiresAt, clock.now() + APPROVAL_TTL_MS, "a room card has a TTL");

			// Decided cards leave the list; past the TTL the room card is expired on read and not listed.
			await h.post("/api/bots/beta/approvals/a1", {
				conversation: Number(beta.id),
				decision: "deny",
			});
			clock.t += APPROVAL_TTL_MS + 1;
			const later = await h.get("/api/approvals");
			assert.deepEqual(
				(later.json.approvals as { pathPreview: string }[]).map((i) => i.pathPreview),
				["/chat"],
			);
			const log = (await h.get("/api/bots/alpha/approvals")).json.approvals as {
				pathPreview: string;
				status: string;
			}[];
			assert.equal(log.find((c) => c.pathPreview === "/room")?.status, "expired");
		},
		{ now: clock.now },
	);
});

test("GET /api/bots/:slug/approvals: the decision log, newest first, with status, decidedBy and decidedAt; 404 unknown bot", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, conversation, "alpha", "/one");
			clock.t += 1_000;
			await raise(h, clock, conversation, "alpha", "/two");
			clock.t += 1_000;
			await h.post("/api/bots/alpha/approvals/a1", {
				conversation: Number(conversation.id),
				decision: "deny",
			});
			const log = await h.get("/api/bots/alpha/approvals");
			assert.equal(log.status, 200);
			const items = log.json.approvals as {
				id: string;
				status: string;
				decidedBy: string;
				decidedAt: number | null;
			}[];
			assert.deepEqual(
				items.map((i) => i.id),
				["a2", "a1"],
				"newest first",
			);
			assert.equal(items[0]?.status, "pending");
			assert.equal(items[0]?.decidedAt, null);
			assert.equal(items[1]?.status, "denied");
			assert.equal(items[1]?.decidedBy, "user");
			assert.equal(items[1]?.decidedAt, clock.now());
			assert.equal((await h.get("/api/bots/ghost/approvals")).status, 404);
			assert.equal((await h.get("/api/bots/beta/approvals")).status, 404);
		},
		{ now: clock.now },
	);
});

test("thread: messages carry the card at its place with its CURRENT status; the stream carries the raise and the decision live", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const sse = await h.sse("/api/bots/alpha/stream");
			try {
				await raise(h, clock, conversation, "alpha");
				await sse.waitFor((events) =>
					events.some((e) =>
						(e.data?.entries ?? []).some((d: { kind: string }) => d.kind === "approval"),
					),
				);
				const raised = sse.events.flatMap((e) => e.data.entries).find((d) => d.kind === "approval");
				assert.equal(raised.approval.status, "pending");
				assert.equal(raised.approval.id, "a1");

				clock.t += 1_000;
				const decided = await h.post("/api/bots/alpha/approvals/a1", {
					conversation: Number(conversation.id),
					decision: "deny",
				});
				assert.equal(decided.json.status, "denied");
				await sse.waitFor((events) =>
					events.some((e) =>
						(e.data?.entries ?? []).some((d: { kind: string }) => d.kind === "approval-update"),
					),
				);
				const update = sse.events
					.flatMap((e) => e.data.entries)
					.find((d) => d.kind === "approval-update");
				assert.equal(update.approval.id, "a1");
				assert.equal(update.approval.status, "denied");
				assert.ok(update.id > raised.id, "the update comes after the card");
			} finally {
				sse.close();
			}

			const messages = await h.get("/api/bots/alpha/messages");
			const cards = messages.json.entries.filter((d: { kind: string }) => d.kind === "approval");
			assert.equal(cards.length, 1);
			assert.equal(cards[0].approval.status, "denied", "the status now, not at raise time");
			assert.equal(
				messages.json.entries.some((d: { kind: string }) => d.kind === "approval-update"),
				false,
				"a load shows the card once",
			);
			const ids = messages.json.entries.map((d: { id: number }) => d.id);
			assert.deepEqual(
				ids,
				[...ids].sort((a: number, b: number) => a - b),
				"in order",
			);
			const kinds = messages.json.entries.map((d: { kind: string }) => d.kind);
			assert.deepEqual(
				kinds.filter((k: string) => k !== "user" && k !== "assistant"),
				["approval", "tool"],
				"the card sits where it was raised: inside the bash call, before its result",
			);
			// A replayed decision appends no second update entry.
			await h.post("/api/bots/alpha/approvals/a1", {
				conversation: Number(conversation.id),
				decision: "deny",
			});
			const all = await entriesOf(conversation);
			assert.equal(all.items.filter((e) => e.kind === APPROVAL_DECISION_ENTRY_KIND).length, 1);
		},
		{ now: clock.now },
	);
});

test("Start over cancels the chat's pending cards: cancelled, gone from the pending list, and a later Allow grants and retries nothing", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, conversation, "alpha", "/x");
			const dir = egressDirFor(h.dataDir, "alpha");
			const convo = Number(conversation.id);

			const reset = await h.post("/api/bots/alpha/reset", {});
			assert.equal(reset.status, 200);
			assert.equal(
				(await h.bot.approvals.get(conversation.id, "a1"))?.status,
				"cancelled",
				"the card went with the context",
			);
			assert.deepEqual(
				(await h.get("/api/approvals")).json.approvals,
				[],
				"nothing waits after a reset",
			);

			const late = await h.post("/api/bots/alpha/approvals/a1", {
				conversation: convo,
				decision: "allow",
			});
			assert.equal(late.status, 200);
			assert.equal(late.json.status, "cancelled");
			assert.equal(readGrants(dir).length, 0, "an Allow on a cancelled card writes no grant");
			const retries = (await entriesOf(conversation)).items.filter(
				(e) => e.kind === APPROVAL_RETRY_ENTRY_KIND,
			);
			assert.equal(retries.length, 0, "and submits no retry");
			assert.equal(
				(await entriesOf(conversation)).items.filter((e) => e.kind === APPROVAL_DECISION_ENTRY_KIND)
					.length,
				0,
				"a cancelled card is not a decision",
			);
		},
		{ now: clock.now },
	);
});

test("the retry turn's model context holds no card, no decision and no entry data beyond the retry text", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const seen: { role: string; text: string; raw: string }[][] = [];
			const record =
				(message: FauxResponseStep & object) => (context: { messages: readonly unknown[] }) => {
					seen.push(
						context.messages.map((m) => ({
							role: (m as { role: string }).role,
							text: JSON.stringify((m as { content?: unknown }).content ?? ""),
							raw: JSON.stringify(m),
						})),
					);
					return message as never;
				};
			h.bot.faux.setResponses([
				record(
					fauxAssistantMessage(
						[fauxToolCall("bash", { command: "curl -X POST http://site.test/x" })],
						{
							stopReason: "toolUse",
						},
					),
				),
				record(fauxAssistantMessage("waiting for your OK")),
				...Array.from({ length: 6 }, () => record(fauxAssistantMessage("done"))),
			]);
			logAttempts(h.dataDir, "alpha", ["/x"], clock.now());
			await (await conversation.submit({ type: "input", content: "post it" }, ctx)).wait(ctx);
			const [card] = await h.bot.approvals.list(conversation.id);
			assert.ok(card);
			await h.post("/api/bots/alpha/approvals/a1", {
				conversation: Number(conversation.id),
				decision: "allow",
			});
			await conversation.waitForIdle(ctx);

			// The retry turn: the context whose last user message is the retry text.
			const retry = seen.find((messages) =>
				messages.some((m) => m.role === "user" && m.text.includes("Retry that same request now")),
			);
			assert.ok(retry, `no retry turn was sent; saw ${JSON.stringify(seen.length)}`);
			const all = retry.map((m) => m.raw).join("\n");
			for (const leak of [
				"pibot.approval",
				"pathPreview",
				"decidedBy",
				"decidedAt",
				"grantWritten",
				"approval-decision",
				"approval-retry",
			])
				assert.equal(all.includes(leak), false, `the model context carries ${leak}`);
			const retryText = retry.filter(
				(m) => m.role === "user" && m.text.includes("Retry that same"),
			);
			assert.equal(retryText.length, 1, "exactly one retry message");
			assert.match(retryText[0]?.text ?? "", /allowed exactly one POST request to site\.test/);
			// The history it legitimately carries: the tool result, and the diagnostic the raise wrote (the model must know
			// why the send was blocked). Neither comes from the card's doc.
			assert.ok(
				retry.some((m) => m.role === "toolResult"),
				"the bash result is still there",
			);
			assert.match(all, /blocked until the user allows it/, "the raise's diagnostic is there");
			assert.match(
				all,
				/Retry that same request now/,
				"and the retry text is the newest user message",
			);
		},
		{ now: clock.now },
	);
});

test("GETs commit only when a card is due: a sweep with nothing due stores nothing, one past the TTL expires it", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			// A room conversation's card expires (a chat card never does), so its TTL is the clock under test.
			const roomId = await h.bot.harness.commit(
				(tx) => ensureRoomConversation(tx, "alpha", "r1"),
				ctx,
			);
			const room = await h.bot.harness.conversation(roomId as never, ctx);
			assert.ok(room);
			await raise(h, clock, room, "alpha", "/room");

			const idle = await commitsDuring(h, async () => {
				assert.equal((await h.get("/api/approvals")).status, 200);
				assert.equal((await h.get("/api/bots/alpha/approvals")).status, 200);
			});
			assert.equal(idle, 0, "nothing was due, so the reads stored no commit");

			clock.t += APPROVAL_TTL_MS + 1;
			const sweeps = await commitsDuring(h, async () => {
				assert.deepEqual((await h.get("/api/approvals")).json.approvals, []);
			});
			assert.ok(sweeps > 0, "a due card is expired on read");
			const [card] = await h.bot.approvals.list(roomId as never);
			assert.equal(card?.status, "expired");
			const settled = await commitsDuring(h, async () => {
				assert.deepEqual((await h.get("/api/approvals")).json.approvals, []);
			});
			assert.equal(settled, 0, "expired once, nothing left due");
		},
		{ now: clock.now },
	);
});

test("POST decide: scope 'chat' succeeds on web GET/OPEN chat cards, sets grantScope, and rejects non-read/routine/deny requests with 400", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { bot: record, conversation } = await createBot(h.bot.harness, {
				slug: "alpha",
				role: "A.",
			});
			const convo = Number(conversation.id);

			// Raise web OPEN (chat), web GET (chat), web ACT (chat), and egress (chat).
			const openRes = await h.bot.approvals.raiseWeb({
				bot: record,
				conversationId: conversation.id,
				task: 1,
				callId: "c1",
				host: "www.google.com",
				url: "https://www.google.com/maps/search/pho",
				method: "OPEN",
				grantKey: "browser:open:https://www.google.com/maps/search/pho",
			});
			const actRes = await h.bot.approvals.raiseWeb({
				bot: record,
				conversationId: conversation.id,
				task: 2,
				callId: "c2",
				host: "shop.example.com",
				url: 'Click "Buy" — https://shop.example.com/cart',
				method: "ACT",
				grantKey: "browser:act:https://shop.example.com|click|Buy",
			});
			assert.equal(openRes.kind, "raised");
			assert.equal(actRes.kind, "raised");
			if (openRes.kind !== "raised" || actRes.kind !== "raised") return;

			// Invalid scope value -> 400
			assert.equal(
				(
					await h.post(`/api/bots/alpha/approvals/${openRes.approval.id}`, {
						conversation: convo,
						decision: "allow",
						scope: "forever",
					})
				).status,
				400,
			);
			// Deny + chat -> 400
			assert.equal(
				(
					await h.post(`/api/bots/alpha/approvals/${openRes.approval.id}`, {
						conversation: convo,
						decision: "deny",
						scope: "chat",
					})
				).status,
				400,
			);
			// ACT + chat -> 400
			assert.equal(
				(
					await h.post(`/api/bots/alpha/approvals/${actRes.approval.id}`, {
						conversation: convo,
						decision: "allow",
						scope: "chat",
					})
				).status,
				400,
			);
			// Room web OPEN + chat -> 400 (chat-wide grants are restricted to 1:1 chats)
			const roomId = await h.bot.harness.commit(
				(tx) => ensureRoomConversation(tx, "alpha", "r1"),
				ctx,
			);
			assert.ok(roomId !== undefined);
			const roomConv = await h.bot.harness.conversation(roomId, ctx);
			assert.ok(roomConv);
			const roomOpenRes = await h.bot.approvals.raiseWeb({
				bot: record,
				conversationId: roomConv.id,
				task: 1,
				callId: "c-room",
				host: "www.google.com",
				url: "https://www.google.com/maps/search/pho",
				method: "OPEN",
				grantKey: "browser:open:https://www.google.com/maps/search/pho",
			});
			assert.equal(roomOpenRes.kind, "raised");
			if (roomOpenRes.kind !== "raised") return;
			assert.equal(
				(
					await h.post(`/api/bots/alpha/approvals/${roomOpenRes.approval.id}`, {
						conversation: Number(roomId),
						decision: "allow",
						scope: "chat",
					})
				).status,
				400,
			);
			// Valid OPEN + chat -> 200 with grantScope: "chat"
			const ok = await h.post(`/api/bots/alpha/approvals/${openRes.approval.id}`, {
				conversation: convo,
				decision: "allow",
				scope: "chat",
			});
			assert.equal(ok.status, 200);
			assert.equal(ok.json.status, "allowed");
			assert.equal(ok.json.grantScope, "chat");
		},
		{ now: clock.now },
	);
});
