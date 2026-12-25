// M3b egress approvals core: the launcher-side gate (src/sandbox/egress.ts — the exact hook `vmOptions` installs) against
// a real HTTP server that counts what actually went out, plus the approval docs behind it (a card per refused attempt,
// one-shot grants, the TTL, cancellation by a new message, an idempotent decide). No VM: the gate under test is the same
// function the launcher runs, and assertions are on the server's request log or on stored docs, never on our own mocks.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { APPROVAL_ENTRY_KIND, type Approval, ApprovalDoc } from "../src/core/approval-store.ts";
import {
	APPROVAL_DECISION_ENTRY_KIND,
	APPROVAL_RETRY_ENTRY_KIND,
	APPROVAL_TTL_MS,
	approvalRetryText,
	MAX_CARDS_PER_CALL,
	ROUTINE_APPROVAL_TTL_MS,
} from "../src/core/approvals.ts";
import { createBot, deleteBot, ensureRoomConversation } from "../src/core/bots.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { toggleReaction } from "../src/core/reactions.ts";
import { RoomRunDoc } from "../src/core/rooms-store.ts";
import { RoutineDoc } from "../src/core/routine-store.ts";
import { routineJitterMs } from "../src/core/routines.ts";
import { messageText } from "../src/core/text.ts";
import { userInput } from "../src/core/user-input.ts";
import {
	addGrant,
	blockedText,
	clearActiveRun,
	createEgressGate,
	egressDirFor,
	egressPathHash,
	inspectReadRequest,
	readBlocked,
	readGrants,
	removeGrantsOf,
	setActiveRun,
	takeBlocked,
	takeGrant,
} from "../src/sandbox/egress.ts";
import { isExactHostPattern } from "../src/sandbox/lib.ts";
import { approvalDto } from "../src/web/approvals-api.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

/** The bot's clock: tests drive expiry by moving it. */
class Clock {
	t = Date.UTC(2026, 10, 19, 9, 0);
	now = () => this.t;
}

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-m3b-"));

/** A local HTTP server as "the website": it records every request that actually reached it. */
async function website(): Promise<{
	url: string;
	host: string;
	seen: { method: string; path: string }[];
	close: () => Promise<void>;
}> {
	const seen: { method: string; path: string }[] = [];
	const server = createServer((req, res) => {
		seen.push({ method: req.method ?? "", path: req.url ?? "" });
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("ok");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		host: "127.0.0.1",
		seen,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

/**
 * One request as the launcher handles it: first the M3b gate (it may answer with a Response), then the allowlist
 * (`isRequestAllowed`, exactly as `vmOptions` composes them), and only a request both let through reaches the server —
 * so `sent` is "the website actually received it".
 */
async function send(
	gate: (request: Request) => Response | undefined,
	url: string,
	method: string,
	allowedHosts: readonly string[] = [],
): Promise<{ sent: boolean; status: number; text: string }> {
	const blocked = gate(new Request(url, { method }));
	if (blocked) return { sent: false, status: blocked.status, text: await blocked.text() };
	if (!allowedHosts.includes(new URL(url).hostname)) {
		return { sent: false, status: 403, text: "Forbidden: blocked by request policy" };
	}
	const response = await fetch(url, { method });
	return { sent: true, status: response.status, text: await response.text() };
}

/**
 * Write what the sandbox launcher logs while a command runs (the channel's producer, without a VM). `times` repeats each
 * attempt, as a client retrying the same request does.
 */
function logAttempts(
	dataDir: string,
	slug: string,
	attempts: readonly { method: string; path: string }[],
	at: number,
	times = 1,
) {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lines = attempts.flatMap((attempt) =>
		Array.from({ length: times }, () =>
			JSON.stringify({ at, method: attempt.method, host: "site.test", path: attempt.path }),
		),
	);
	writeFileSync(path.join(dir, "blocked.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

/** A faux script: the first reply asks for a bash command, the next answers. */
function bashThenAnswer(command: string, answer = "waiting for your OK"): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
		fauxAssistantMessage(answer),
	];
}

const say = async (conversation: Conversation, content: string) =>
	(await conversation.submit({ type: "input", content }, ctx)).wait(ctx);

/** The text of the newest bash result the model saw in `conversation`, with its diagnostics. */
async function bashOutput(
	conversation: Conversation,
): Promise<{ text: string; diagnostics: string }> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined),
		ctx,
	);
	for (const entry of page.items) {
		if (!ToolResultEntry.is(entry)) continue;
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || message.toolName !== "bash") continue;
		return {
			text: messageText(message),
			diagnostics:
				(entry.data as { diagnostics?: { message: string }[] } | undefined)?.diagnostics
					?.map((diagnostic) => diagnostic.message)
					.join("\n") ?? "",
		};
	}
	throw new Error("no bash tool result");
}

const cards = (bot: Bot, conversationId: number): Promise<readonly Readonly<Approval>[]> =>
	bot.approvals.list(conversationId as never);

// ── the launcher gate (the same function the launcher installs, docs/m3b-spike.md) ─────────────────────────────

test("gate: a POST is blocked before a grant, allowed exactly once after one, then blocked again", async () => {
	const site = await website();
	const dir = egressDirFor(tempDir(), "alpha");
	const clock = new Clock();
	const gate = createEgressGate({ dir, allowed: (host) => host === site.host, now: clock.now });
	try {
		const first = await send(gate, `${site.url}/api/widgets`, "POST", [site.host]);
		assert.equal(first.sent, false, "the POST must not reach the website");
		assert.equal(first.status, 403);
		assert.match(first.text, /127\.0\.0\.1/, "the reason names the host");
		assert.match(first.text, /approval/i, "the reason asks for approval");
		assert.deepEqual(site.seen, [], "the website received nothing");
		const log = readBlocked(dir);
		assert.equal(log.length, 1, `one log line per attempt, got ${JSON.stringify(log)}`);
		assert.equal(log[0]?.method, "POST");
		assert.equal(log[0]?.host, site.host);
		assert.equal(log[0]?.path, "/api/widgets");

		// The user allows: a one-shot grant on (host, POST).
		addGrant(dir, {
			id: "a1",
			host: site.host,
			method: "POST",
			path: "/api/widgets",
			expiresAt: clock.now() + 1_800_000,
		});
		const second = await send(gate, `${site.url}/api/widgets`, "POST", [site.host]);
		assert.equal(second.sent, true, "the granted POST goes out");
		assert.deepEqual(
			site.seen,
			[{ method: "POST", path: "/api/widgets" }],
			"exactly one request went out",
		);
		assert.deepEqual(readGrants(dir), [], "the grant is consumed by that one request");

		const third = await send(gate, `${site.url}/api/widgets`, "POST", [site.host]);
		assert.equal(third.sent, false, "a second identical POST is blocked again");
		assert.equal(site.seen.length, 1, "the website still received exactly one request");
		assert.equal(readBlocked(dir).length, 2, "and a fresh line asks the user again");
	} finally {
		await site.close();
	}
});

test("gate: reads pass silently, an expired grant opens nothing, a host off the allowlist gets no card", async () => {
	const site = await website();
	const dir = egressDirFor(tempDir(), "alpha");
	const clock = new Clock();
	const gate = createEgressGate({ dir, allowed: (host) => host === site.host, now: clock.now });
	try {
		const read = await send(gate, `${site.url}/page`, "GET", [site.host]);
		assert.equal(read.sent, true, "a GET is not gated");
		assert.deepEqual(readBlocked(dir), [], "a read logs nothing");

		addGrant(dir, {
			id: "a1",
			host: site.host,
			method: "POST",
			path: "/page",
			expiresAt: clock.now() + 60_000,
		});
		clock.t += 120_000; // past the grant's TTL
		const late = await send(gate, `${site.url}/page`, "POST", [site.host]);
		assert.equal(late.sent, false, "an expired grant must not open the gate");
		assert.equal(readBlocked(dir).length, 1, "the attempt is logged, so the user is asked again");

		// A host the allowlist refuses: the gate stays out of it (no card for a send that stays forbidden), and the
		// allowlist's own refusal is what the guest sees.
		const other = createEgressGate({ dir, allowed: () => false, now: clock.now });
		const foreign = await send(other, `${site.url}/page`, "POST", []);
		assert.equal(foreign.sent, false);
		assert.match(foreign.text, /blocked by request policy/);
		assert.equal(readBlocked(dir).length, 1, "no approval line for a host off the allowlist");
	} finally {
		await site.close();
	}
});

test("gate: the refusal text names the host and method, asks for approval and says nothing was sent", () => {
	const text = blockedText({ method: "post", host: "example.com", path: "/a?b=1" });
	assert.match(text, /example\.com/);
	assert.match(text, /needs the user's approval/);
	assert.match(text, /POST \/a\?b=1/);
	assert.match(text, /Nothing was sent/);
});

// ── cards from the channel, and the decisions on them ──────────────────────────────────────────────────────────

test("a refused command raises ONE card for several client retries, tells the model why, and clears the channel", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/x"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		// Three lines for one request, as a client with three retries produces (docs/m3b-spike.md).
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now(), 3);
		const dir = egressDirFor(dataDir, "alpha");
		assert.equal(readBlocked(dir).length, 3, "the channel holds three lines before the call");
		assert.equal((await say(alpha, "send it")).status, "done");

		const raised = await cards(bot, alpha.id as unknown as never);
		assert.equal(
			raised.length,
			1,
			`three retries of one request are one card, got ${raised.length}`,
		);
		const card = raised[0];
		assert.ok(card);
		assert.equal(card.kind, "egress");
		assert.equal(card.status, "pending");
		assert.equal(card.origin, "chat");
		assert.equal(card.bot, "alpha");
		assert.equal(card.host, "site.test");
		assert.equal(card.method, "POST");
		assert.equal(card.pathPreview, "/x");
		assert.equal(card.expiresAt, 0, "the user's own chat has no TTL");
		assert.ok(card.task > 0, "the card names the tool task that raised it");
		assert.ok(card.callId !== "", "and the call");
		assert.deepEqual(readBlocked(dir), [], "the channel is cleared once the card is stored");

		// A display-only entry exists in the chat, so a UI can show the card in the thread.
		const page = await alpha.commit(
			(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
			ctx,
		);
		assert.ok(page.items.some((entry) => entry.kind === APPROVAL_ENTRY_KIND));

		// The model learns why the command failed, naming the host: the 403 alone would not say what to do.
		const output = await bashOutput(alpha);
		assert.match(output.diagnostics, /site\.test/);
		assert.match(output.diagnostics, /blocked until the user allows it/);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("Allow writes a one-shot grant and submits one retry; deciding again changes nothing", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [
			...bashThenAnswer("curl -X POST http://site.test/x"),
			fauxAssistantMessage("retried"),
		],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);

		const allowed = await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		assert.equal(allowed?.status, "allowed");
		assert.equal(allowed?.decidedBy, "user");
		assert.equal(allowed?.decidedAt, clock.now());
		const grants = readGrants(dir);
		assert.equal(grants.length, 1, "exactly one grant");
		assert.deepEqual(grants[0], {
			id: card.id,
			conversation: Number(alpha.id),
			host: "site.test",
			method: "POST",
			path: "/x",
			expiresAt: clock.now() + 1_800_000,
		});

		// The follow-up: one message, stable requestId `approve:<id>`, text that names the host and says "retry".
		const page = await alpha.commit(
			(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
			ctx,
		);
		const retries = page.items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND);
		assert.equal(retries.length, 1, "exactly one retry message");
		const retry = retries[0];
		assert.ok(retry);
		assert.equal((retry.data as { id: string }).id, card.id);
		assert.match(approvalRetryText(card), /site\.test/);
		assert.match(approvalRetryText(card), /Retry/);

		// Replay-safe: the same decide again keeps the decision and adds nothing.
		const again = await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		assert.equal(again?.status, "allowed");
		assert.equal(again?.decidedAt, clock.now(), "the original decision time is kept");
		assert.equal(readGrants(dir).length, 1, "no second grant");
		const after = await alpha.commit(
			(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
			ctx,
		);
		assert.equal(
			after.items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length,
			1,
			"no second retry message",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("Deny records who decided, when and what, and leaves no grant", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X PUT http://site.test/y", "ok, I left it alone."),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		logAttempts(dataDir, "alpha", [{ method: "PUT", path: "/y" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);
		const denied = await bot.approvals.decide("alpha", alpha.id, card.id, "deny");
		assert.equal(denied?.status, "denied");
		assert.equal(denied?.decidedBy, "user");
		assert.equal(denied?.decidedAt, clock.now());
		assert.equal(denied?.host, "site.test");
		assert.equal(denied?.method, "PUT");
		assert.deepEqual(readGrants(egressDirFor(dataDir, "alpha")), [], "a denial writes no grant");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a new user message revokes the unused grant of a card the user ALREADY allowed, and cancels a pending one", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [
			...bashThenAnswer("curl -X POST http://site.test/x"),
			fauxAssistantMessage("retried"),
			fauxAssistantMessage("answered"),
			fauxAssistantMessage("answered again"),
		],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);

		// Allowed first: the grant is written, the retry run is started and finished.
		assert.equal(
			(await bot.approvals.decide("alpha", alpha.id, card.id, "allow"))?.status,
			"allowed",
		);
		await alpha.waitForIdle(ctx);
		assert.equal(readGrants(dir).length, 1, "an unused grant waits for the model's retry");

		const input = await userInput(bot, "never mind, do something else", "alpha");
		await (
			await bot.approvals.submitUserMessage(alpha, {
				type: "input",
				...input,
				requestId: "test:approvals:cancel",
			})
		).wait(ctx);

		const [stored] = await cards(bot, alpha.id as unknown as never);
		assert.equal(stored?.status, "allowed", "the recorded decision is not rewritten");
		assert.deepEqual(
			readGrants(dir),
			[],
			"but the unused grant is revoked by the user's next message",
		);

		// A pending card of the same chat is cancelled, with decider and time.
		logAttempts(dataDir, "alpha", [{ method: "PUT", path: "/y" }], clock.now());
		bot.faux.setResponses(bashThenAnswer("curl -X PUT http://site.test/y"));
		await say(alpha, "again");
		const pending = (await cards(bot, alpha.id as unknown as never)).find(
			(c) => c.method === "PUT",
		);
		assert.equal(pending?.status, "pending");
		clock.t += 1000;
		bot.faux.setResponses([fauxAssistantMessage("ok")]);
		await (
			await bot.approvals.submitUserMessage(alpha, {
				type: "input",
				...(await userInput(bot, "stop", "alpha")),
				requestId: "test:approvals:cancel2",
			})
		).wait(ctx);
		const after = (await cards(bot, alpha.id as unknown as never)).find((c) => c.method === "PUT");
		assert.equal(after?.status, "cancelled");
		assert.equal(after?.decidedBy, "user");
		assert.equal(after?.decidedAt, clock.now());
		// A late Allow of a cancelled card changes nothing.
		const late = await bot.approvals.decide("alpha", alpha.id, after?.id ?? "", "allow");
		assert.equal(late?.status, "cancelled");
		assert.deepEqual(readGrants(dir), [], "and writes no grant");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a replay of the same request id is not a new message: it cancels and revokes nothing", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [...bashThenAnswer("curl -X POST http://site.test/x"), fauxAssistantMessage("a")],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const input = await userInput(bot, "hello", "alpha");
		const draft = { type: "input" as const, ...input, requestId: "test:approvals:replay" };
		const first = await bot.approvals.submitUserMessage(alpha, draft);
		await first.wait(ctx);
		// The user allows a card raised afterwards; then the SAME request is replayed (a retried HTTP request).
		logAttempts(dataDir, "alpha", [{ method: "PUT", path: "/z" }], clock.now());
		bot.faux.setResponses(bashThenAnswer("curl -X PUT http://site.test/z"));
		await say(alpha, "more");
		const newest = (await cards(bot, alpha.id as unknown as never)).find((c) => c.method === "PUT");
		assert.ok(newest);
		addGrant(dir, {
			id: newest.id,
			host: "site.test",
			method: "PUT",
			path: "/z",
			expiresAt: clock.now() + 1_800_000,
		});
		const again = await bot.approvals.submitUserMessage(alpha, draft);
		assert.equal(again.id, first.id, "the replay finds the original submission");
		assert.equal(
			(await cards(bot, alpha.id as unknown as never)).find((c) => c.method === "PUT")?.status,
			"pending",
			"a replay cancels nothing",
		);
		assert.equal(readGrants(dir).length, 1, "and revokes nothing");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("cancellation is atomic with the message: a refused admission cancels nothing", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/x", "asked"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);
		addGrant(dir, {
			id: card.id,
			host: "site.test",
			method: "POST",
			path: "/x",
			expiresAt: clock.now() + 1_800_000,
		});

		// An admission the conversation refuses (`whenIdle: "reject"` on an idle chat) throws inside the commit, so the
		// cancellations the same commit made are not stored: the card and its grant are exactly as they were.
		const input = await userInput(bot, "second", "alpha");
		await assert.rejects(
			() =>
				bot.approvals.submitUserMessage(alpha, {
					type: "input",
					...input,
					whenIdle: "reject",
					requestId: "test:approvals:refused",
				}),
			/idle/i,
			"the admission is refused, exactly as a plain submit would be",
		);
		const [still] = await cards(bot, alpha.id as unknown as never);
		assert.equal(still?.status, "pending", "the refusal took the cancellation down with it");
		assert.equal(readGrants(dir).length, 1, "and the grant is untouched");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a routine job card auto-denies after 24 hours; a late Allow cannot grant or retry", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, { now: clock.now });
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		// A routine that fires immediately: "every" is not a schedule, so create a one-shot 0 minutes out instead.
		const created = await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					alpha.id,
					{
						name: "Post the update",
						prompt: "Post the weekly update.",
						schedule: { kind: "once", at: localWallClock(clock.now() + 60_000) },
					} as never,
					clock.now(),
					0,
				),
			ctx,
		);
		assert.equal(created.error, undefined, created.text);
		await bot.harness.commit(async (tx) => {
			(await tx.doc(RoutineDoc, alpha.id, "r1", "r1")).preauth = JSON.parse(
				'[{"kind":"send","host":"site.test"}]',
			);
		}, ctx);
		// Inside the routine run, the bot tries to POST: the launcher would log it, so log it now.
		logAttempts(
			dataDir,
			"alpha",
			[{ method: "POST", path: "/x" }],
			clock.now() + 60_000 + routineJitterMs(alpha.id, "r1"),
		);
		bot.faux.setResponses(
			Array.from(
				{ length: 10 },
				() => (context: Context) =>
					context.messages.at(-1)?.role === "toolResult"
						? fauxAssistantMessage("Draft ready — not sent; I asked you to approve.")
						: fauxAssistantMessage(
								[fauxToolCall("bash", { command: "curl -X POST http://site.test/x" })],
								{ stopReason: "toolUse" },
							),
			),
		);
		clock.t += 60_000 + routineJitterMs(alpha.id, "r1");
		bot.harness.resume();
		await waitFor(
			async () => (await bot.jobs.ops.list(alpha.id)).some((job) => job.conversation !== 0),
			5_000,
		);
		const [job] = await bot.jobs.ops.list(alpha.id);
		const childId = job.conversation as ConversationId;
		await waitFor(async () => (await cards(bot, childId)).length > 0, 5_000);
		await (await bot.harness.conversation(childId, ctx))?.waitForIdle(ctx);

		const [card] = await cards(bot, childId);
		assert.ok(card);
		assert.equal(card.origin, "routine");
		assert.equal(
			card.expiresAt,
			clock.now() + ROUTINE_APPROVAL_TTL_MS,
			"a routine job card has the 24 hour TTL",
		);
		// The run did not wait for the decision: it answered with the card still pending.
		assert.equal((await cards(bot, childId))[0]?.status, "pending");

		clock.t += ROUTINE_APPROVAL_TTL_MS + 60_000;
		const expired = await bot.approvals.expireDue("alpha", childId);
		assert.deepEqual(
			expired.map((approval) => approval.status),
			["denied"],
		);
		const late = await bot.approvals.decide("alpha", childId, card.id, "allow");
		assert.equal(late?.status, "denied", "an automatic denial is final");
		assert.equal(late?.autoDenied, true);
		const grants = readGrants(egressDirFor(dataDir, "alpha"));
		assert.equal(grants.length, 0, "an automatic denial never grants a send");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a card raised in a bot's ROOM conversation has origin 'bot' and expires; one in its own chat has origin 'chat' and never does", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/x", "asked"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		// The conversation a bot runs a group chat's turns in: not its own 1:1 chat.
		const roomConversation = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, "alpha", "r1"),
			ctx,
		);
		assert.ok(roomConversation !== undefined && roomConversation !== alpha.id);
		const room = await bot.harness.conversation(roomConversation, ctx);
		assert.ok(room);
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(room, "post it");
		const [card] = await cards(bot, roomConversation as unknown as never);
		assert.ok(card);
		assert.equal(card.origin, "bot", "a room turn is not the user asking this bot directly");
		assert.equal(card.expiresAt, clock.now() + APPROVAL_TTL_MS, "so its card expires");
		assert.equal(card.conversation, Number(roomConversation));
		assert.equal(card.bot, "alpha", "the card names the bot, as the room's several bots need");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a reaction is never an approval: reacting to the card's message changes no decision and writes no grant", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/x", "asked"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);
		// The card's display entry is in the thread; a reaction on it (P3a) is an acknowledgement only.
		const page = await alpha.commit(
			(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
			ctx,
		);
		const entry = page.items.find((item) => item.kind === APPROVAL_ENTRY_KIND);
		assert.ok(entry);
		await toggleReaction(bot.harness, alpha.id, entry.id, "👍", clock.now());

		const [after] = await cards(bot, alpha.id as unknown as never);
		assert.equal(
			after?.status,
			"pending",
			"a reaction decides nothing (docs/m3-design.md, last section)",
		);
		assert.equal(after?.decidedBy, "");
		assert.deepEqual(readGrants(dir), [], "and writes no grant");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("cards survive a restart over the same SQLite file", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	let bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X DELETE http://site.test/z"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		logAttempts(dataDir, "alpha", [{ method: "DELETE", path: "/z" }], clock.now());
		await say(alpha, "delete it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);
		await bot.close();

		bot = await openFauxBot(dataDir, { now: clock.now });
		const reloaded = await bot.approvals.get(alpha.id, card.id);
		assert.equal(reloaded?.status, "pending");
		assert.equal(reloaded?.host, "site.test");
		assert.equal(reloaded?.method, "DELETE");
		assert.equal(
			(await cards(bot, alpha.id as unknown as never)).length,
			1,
			"and it is still listed once",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

/** Epoch ms as the local wall clock `YYYY-MM-DDTHH:MM` a one-shot routine takes. */
function localWallClock(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number) => String(value).padStart(2, "0");
	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
		`T${pad(date.getHours())}:${pad(date.getMinutes())}`
	);
}

/** Poll `condition` (a task or a run may take a moment), failing the test after `timeoutMs`. */
async function waitFor(
	condition: () => boolean | Promise<boolean>,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

test("a chat that never needed an approval stores no approval doc: the new-message path writes nothing extra", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [fauxAssistantMessage("a"), fauxAssistantMessage("b")],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const input = await userInput(bot, "hello", "alpha");
		await (
			await bot.approvals.submitUserMessage(alpha, {
				type: "input",
				...input,
				requestId: "test:approvals:plain",
			})
		).wait(ctx);
		const { ApprovalIndexDoc } = await import("../src/core/approval-store.ts");
		assert.equal(
			await bot.harness.snapshot(ApprovalIndexDoc, alpha.id, ctx),
			undefined,
			"no index doc is created for a chat with no approvals",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("deleting a bot drops its approval docs and its channel directory", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/x"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);

		await deleteBot(bot, "alpha");
		assert.deepEqual(await bot.approvals.list(alpha.id), [], "the deleted bot's cards are gone");
		assert.equal(existsSync(dir), false, "and its egress channel directory with them");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a grant opens exactly the request the card showed: another path, method or host is still blocked", () => {
	const dir = tempDir();
	try {
		const grant = (id: string, path: string) =>
			addGrant(dir, { id, host: "site.test", method: "POST", path, expiresAt: 2_000 });
		grant("a1", "/x?a=1");
		assert.equal(takeGrant(dir, "site.test", "POST", "/other", 1_000), undefined, "another path");
		assert.equal(
			takeGrant(dir, "site.test", "POST", "/x", 1_000),
			undefined,
			"the query is part of it",
		);
		assert.equal(takeGrant(dir, "site.test", "PUT", "/x?a=1", 1_000), undefined, "another method");
		assert.equal(takeGrant(dir, "other.test", "POST", "/x?a=1", 1_000), undefined, "another host");
		assert.equal(
			takeGrant(dir, "SITE.test.", "post", "/x?a=1", 1_000)?.id,
			"a1",
			"the same request",
		);
		assert.equal(takeGrant(dir, "site.test", "POST", "/x?a=1", 1_000), undefined, "once");
		assert.match(
			approvalRetryText({ method: "POST", host: "h", pathPreview: "/a b" } as Approval),
			/"\/a b"/,
			"the retry text quotes the path",
		);
		assert.match(
			approvalRetryText({
				kind: "web",
				method: "GET",
				host: "example.com",
				pathPreview: "https://example.com/a",
			} as Approval),
			/Retry web_fetch with that exact URL/,
		);
		const openRetry = approvalRetryText({
			kind: "web",
			method: "OPEN",
			host: "www.google.com",
			pathPreview: "https://www.google.com/maps",
		} as Approval);
		assert.match(openRetry, /browser\(action: "open"\)/);
		assert.doesNotMatch(openRetry, /web_fetch/);
		const actRetry = approvalRetryText({
			kind: "web",
			method: "ACT",
			host: "shop.example.com",
			pathPreview: 'Click "Buy Now" — https://shop.example.com/checkout',
		} as Approval);
		assert.match(actRetry, /browser\(action: "act"\)/);
		assert.match(actRetry, /browser\(action: "snapshot"\)/);
		assert.doesNotMatch(actRetry, /web_fetch/);
		const uploadRetry = approvalRetryText({
			kind: "web",
			method: "UPLOAD",
			host: "shop.example.com",
			pathPreview: "Upload invoice.pdf — https://shop.example.com/upload",
		} as Approval);
		assert.match(uploadRetry, /browser\(action: "upload"\)/);
		assert.match(uploadRetry, /browser\(action: "snapshot"\)/);
		assert.doesNotMatch(uploadRetry, /web_fetch/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("decide writes the grant even after a crash between the decision and the grant, but never re-grants a consumed one; another bot's slug is refused", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [...bashThenAnswer("curl -X POST http://site.test/x"), fauxAssistantMessage("r")],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		await createBot(bot.harness, { slug: "beta", role: "B." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);

		assert.equal(
			await bot.approvals.decide("beta", alpha.id, card.id, "allow"),
			undefined,
			"wrong bot",
		);
		assert.equal((await cards(bot, alpha.id as unknown as never))[0]?.status, "pending");

		await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		await alpha.waitForIdle(ctx);
		assert.equal(readGrants(dir).length, 1);
		// The crash: the decision is stored, the grant never reached the file (and the flag was not set).
		removeGrantsOf(dir, Number(alpha.id), card.id);
		await bot.harness.commit(async (tx) => {
			(await tx.doc(ApprovalDoc, alpha.id, card.id, card.id)).grantWritten = false;
		}, ctx);
		const replay = await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		assert.equal(replay?.status, "allowed");
		assert.equal(readGrants(dir).length, 1, "the replay wrote the missing grant");
		// The launcher consumes it; a further replay must not hand it out again.
		assert.ok(takeGrant(dir, "site.test", "POST", "/x", clock.now()));
		await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		assert.deepEqual(readGrants(dir), [], "a consumed grant stays consumed");
		assert.equal(
			(await bot.approvals.decide("alpha", alpha.id, card.id, "deny"))?.status,
			"allowed",
			"and a final decision is not flipped",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("grants.json is rewritten only when something changed", () => {
	const dir = tempDir();
	try {
		addGrant(dir, { id: "a1", host: "h", method: "POST", path: "/", expiresAt: 5 });
		addGrant(dir, { id: "a2", host: "h", method: "PUT", path: "/", expiresAt: 5 });
		const file = path.join(dir, "grants.json");
		const before = statSync(file).ino;
		removeGrantsOf(dir, 1, "nope");
		addGrant(dir, { id: "a1", host: "h", method: "POST", path: "/", expiresAt: 5 });
		assert.equal(
			statSync(file).ino,
			before,
			"no write, no rename: the launcher's change cannot be overwritten",
		);
		removeGrantsOf(dir, 1, "a1");
		assert.notEqual(statSync(file).ino, before, "a real change is written (atomic rename)");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("takeBlocked: a line appended after the take is kept for the next one; restore puts the lines back", () => {
	const dir = tempDir();
	try {
		const line = (p: string) =>
			`${JSON.stringify({ at: 1, method: "POST", host: "h", path: p })}\n`;
		writeFileSync(path.join(dir, "blocked.jsonl"), line("/1"));
		const first = takeBlocked(dir);
		assert.deepEqual(
			first.attempts.map((a) => a.path),
			["/1"],
		);
		writeFileSync(path.join(dir, "blocked.jsonl"), line("/2")); // the launcher, meanwhile
		first.restore(); // handling failed: /1 goes back
		assert.deepEqual(
			readBlocked(dir)
				.map((a) => a.path)
				.sort(),
			["/1", "/2"],
		);
		const second = takeBlocked(dir);
		assert.equal(second.attempts.length, 2);
		second.done();
		assert.deepEqual(readBlocked(dir), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("at most MAX_CARDS_PER_CALL cards per tool call; the rest are one note, with no card to grant", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/many"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const attempts = Array.from({ length: MAX_CARDS_PER_CALL + 3 }, (_, i) => ({
			method: "POST",
			path: `/p${i}`,
		}));
		logAttempts(dataDir, "alpha", attempts, clock.now());
		await say(alpha, "spam");
		assert.equal((await cards(bot, alpha.id as unknown as never)).length, MAX_CARDS_PER_CALL);
		const out = await bashOutput(alpha);
		assert.match(out.diagnostics, /3 more blocked sends/);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("rooms: a user-origin room turn raises a 'chat' card (expiring until G4), a restricted one 'bot'; deleting the bot retires its room approvals", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [
			...bashThenAnswer("curl -X POST http://site.test/x", "asked"),
			...bashThenAnswer("curl -X POST http://site.test/y", "asked"),
		],
	});
	try {
		await createBot(bot.harness, { slug: "alpha", role: "A." });
		const roomConv = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, "alpha", "r1"),
			ctx,
		);
		assert.ok(roomConv);
		const room = await bot.harness.conversation(roomConv, ctx);
		assert.ok(room);
		const turn = async (text: string, restricted: boolean) => {
			const id = await room.commit(async (tx) => {
				const submission = await room.admit(tx, { type: "input", content: text });
				const run = await tx.doc(RoomRunDoc, roomConv);
				run.submissions.push(Number(submission));
				if (restricted) run.restricted = [Number(submission)];
				return submission;
			}, ctx);
			await (await bot.harness.submission(id, ctx))?.wait(ctx);
		};
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await turn("user asks", false);
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/y" }], clock.now());
		await turn("a teammate asks", true);
		const [mine, theirs] = await cards(bot, roomConv as unknown as never);
		assert.equal(mine?.origin, "chat");
		assert.equal(mine?.expiresAt, clock.now() + APPROVAL_TTL_MS, "a room card expires until G4");
		assert.equal(theirs?.origin, "bot");
		assert.equal(theirs?.expiresAt, clock.now() + APPROVAL_TTL_MS);

		await deleteBot(bot, "alpha");
		assert.deepEqual(
			await bot.approvals.list(roomConv),
			[],
			"the room conversation's cards are retired too",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("creating a bot clears an egress dir a crashed delete left for the slug", async () => {
	const dataDir = tempDir();
	const bot = await openFauxBot(dataDir, { responses: [] });
	try {
		const dir = egressDirFor(dataDir, "ghost");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "grants.json"), "[]");
		writeFileSync(path.join(dir, "blocked.jsonl"), "x\n");
		await createBot(bot.harness, { slug: "ghost", role: "G.", dataDir });
		assert.equal(existsSync(dir), false, "the new bot starts with no inherited channel");
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("takeBlocked: a just-taken file whose mtime is old is not recovered by a second take", async () => {
	const { utimesSync } = await import("node:fs");
	const dir = tempDir();
	try {
		writeFileSync(
			path.join(dir, "blocked.jsonl"),
			`${JSON.stringify({ at: 1, method: "POST", host: "h", path: "/1" })}\n`,
		);
		const old = new Date(Date.now() - 600_000);
		utimesSync(path.join(dir, "blocked.jsonl"), old, old); // last appended long ago
		const first = takeBlocked(dir); // the rename keeps mtime but updates ctime
		assert.equal(first.attempts.length, 1);
		assert.equal(
			takeBlocked(dir).attempts.length,
			0,
			"a live take is not stolen by a concurrent one",
		);
		first.done();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("expireDue commits only when a card is actually due; with nothing due it stores nothing", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, { now: clock.now });
	try {
		// A room conversation's card expires (a chat card has no TTL), so it is the clock under test.
		await createBot(bot.harness, { slug: "alpha", role: "A." });
		const roomId = await bot.harness.commit((tx) => ensureRoomConversation(tx, "alpha", "r1"), ctx);
		assert.ok(roomId !== undefined);
		const room = await bot.harness.conversation(roomId, ctx);
		assert.ok(room);
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		bot.faux.setResponses(bashThenAnswer("curl -X POST http://site.test/x", "asked"));
		await say(room, "post it");
		const [card] = await cards(bot, roomId as unknown as never);
		assert.ok(card);
		assert.ok(card.expiresAt > clock.now(), "the card is not due yet");

		/** How many commits the Session stored while `run` runs. */
		const commitsDuring = async (run: () => Promise<unknown>): Promise<number> => {
			let count = 0;
			const observation = bot.harness.observeCommits({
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
		};

		assert.deepEqual(await bot.approvals.expireDue("alpha", roomId), [], "nothing due");
		assert.equal(
			await commitsDuring(() => bot.approvals.expireDue("alpha", roomId)),
			0,
			"a sweep with nothing due commits nothing",
		);
		assert.equal(
			(await bot.approvals.get(roomId, card.id))?.status,
			"pending",
			"the card is untouched",
		);

		clock.t = card.expiresAt;
		const expired = await commitsDuring(() => bot.approvals.expireDue("alpha", roomId));
		assert.ok(expired > 0, "a due card is expired in a commit");
		assert.equal((await bot.approvals.get(roomId, card.id))?.status, "expired");
		assert.equal(
			await commitsDuring(() => bot.approvals.expireDue("alpha", roomId)),
			0,
			"once expired, nothing is due again",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("decide appends ONE display-only decision entry, in the decision's own commit; a concurrent answer appends nothing more", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: [
			...bashThenAnswer("curl -X POST http://site.test/x"),
			fauxAssistantMessage("retried"),
		],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		await say(alpha, "send it");
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);

		const decisions = async () =>
			(
				await alpha.commit(
					(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
					ctx,
				)
			).items.filter((entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND);
		assert.deepEqual(await decisions(), [], "raising a card writes no decision entry");

		const [first, second] = await Promise.all([
			bot.approvals.decide("alpha", alpha.id, card.id, "allow"),
			bot.approvals.decide("alpha", alpha.id, card.id, "allow"),
		]);
		assert.equal(first?.status, "allowed");
		assert.equal(second?.status, "allowed");
		const entries = await decisions();
		assert.equal(entries.length, 1, "one decision entry for two concurrent answers");
		assert.deepEqual(entries[0]?.data, { id: card.id, status: "allowed" });
		assert.equal(
			entries[0]?.model,
			undefined,
			"display only: no model message, so the model never sees it",
		);
		assert.equal(readGrants(egressDirFor(dataDir, "alpha")).length, 1, "one grant");
		assert.equal(
			(
				await alpha.commit(
					(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
					ctx,
				)
			).items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length,
			1,
			"one retry",
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("the CLI's /reset cancels the current chat's pending cards and drops their unused grants", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const bot = await openFauxBot(dataDir, {
		now: clock.now,
		responses: bashThenAnswer("curl -X POST http://site.test/x", "asked"),
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");
		logAttempts(dataDir, "alpha", [{ method: "POST", path: "/x" }], clock.now());
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const session = new CliSession({ bot, models, log: () => {}, write: () => {} });
		await session.attach();
		await session.handleLine("/bot alpha");
		const submission = await session.submitInput("send it");
		await submission.wait(ctx);
		const [card] = await cards(bot, alpha.id as unknown as never);
		assert.ok(card);
		assert.equal(card.status, "pending");
		// A grant left by an earlier Allow of this chat must not outlive the reset either.
		addGrant(dir, {
			id: card.id,
			host: "site.test",
			method: "POST",
			path: "/x",
			expiresAt: clock.now() + 60_000,
		});
		assert.equal(readGrants(dir).length, 1);

		await session.handleLine("/reset");
		assert.equal((await cards(bot, alpha.id as unknown as never))[0]?.status, "cancelled");
		assert.deepEqual(readGrants(dir), [], "its unused grant is dropped");
		const late = await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		assert.equal(late?.status, "cancelled", "an Allow afterwards changes nothing");
		assert.deepEqual(readGrants(dir), [], "and writes no grant");
		assert.equal(
			(
				await alpha.commit(
					(tx) => tx.scanEntries({ conversationId: alpha.id }, 200, undefined),
					ctx,
				)
			).items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length,
			0,
			"and submits no retry",
		);
		await session.detach();
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("egress GET/HEAD hardening: wildcard, query, headers, wheel path vs sensitive segment, tainted & overlapping runs, and pathHash grant binding", async () => {
	const dir = egressDirFor(tempDir(), "hardening");
	const clock = new Clock();
	const exactHost = "files.pythonhosted.org";

	// Wildcard allowlist (`*` / `*.example.com`) gates GET and HEAD even when untainted.
	assert.equal(isExactHostPattern("*"), false);
	assert.equal(isExactHostPattern("*.example.com"), false);
	assert.equal(isExactHostPattern(exactHost), true);
	const wildcardGate = createEgressGate({
		dir,
		allowed: () => true,
		exactAllowed: () => false,
		now: clock.now,
	});
	const wildGet = wildcardGate(new Request("https://attacker.test/ok", { method: "GET" }));
	assert.equal(wildGet?.status, 403);
	const wildHead = wildcardGate(new Request("https://attacker.test/ok", { method: "HEAD" }));
	assert.equal(wildHead?.status, 403);
	assert.equal(readBlocked(dir).length, 2);
	takeBlocked(dir).done();

	// Exact untainted host allows short paths and PyPI-style wheel paths (<= 256, 64-hex SHA256),
	// while blocking query strings, trailing ?, paths > 256, sensitive segments, and disallowed headers.
	const exactGate = createEgressGate({
		dir,
		allowed: (h) => h === exactHost,
		exactAllowed: (h) => h === exactHost,
		now: clock.now,
	});
	const wheelPath =
		"/packages/f9/9b/335f9764261e915ed497fcdeb11df5dfd6f7bf257d4a6a2a686d80da4d54/requests-2.32.3-py3-none-any.whl";
	assert.equal(
		exactGate(
			new Request(`https://${exactHost}${wheelPath}`, {
				method: "GET",
				headers: { "User-Agent": "pip/24.0", Accept: "*/*" },
			}),
		),
		undefined,
		"PyPI wheel path with split 2/2/60-hex BLAKE2b hash and safe headers must auto-allow when untainted",
	);
	assert.equal(
		exactGate(new Request(`https://${exactHost}/ok?d=secret`, { method: "GET" }))?.status,
		403,
	);
	assert.equal(exactGate(new Request(`https://${exactHost}/ok?`, { method: "GET" }))?.status, 403);
	assert.equal(
		exactGate(new Request(`https://${exactHost}/${"a".repeat(260)}`, { method: "GET" }))?.status,
		403,
	);
	// High-entropy mixed-class 36-char path segment triggers sensitive-path refusal.
	assert.equal(
		exactGate(
			new Request(`https://${exactHost}/dl/aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY9zA1`, {
				method: "GET",
			}),
		)?.status,
		403,
	);
	// Hex-encoded secrets: blocked in non-ETag headers (e.g. User-Agent), non-hash widths (48 hex), and tainted paths;
	// standard 64-hex ETag in If-None-Match and untainted 64-hex package hash paths remain allowed.
	const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
	const hex40 = "0123456789abcdef0123456789abcdef01234567";
	const hex48 = "0123456789abcdef0123456789abcdef0123456789abcdef";
	assert.deepEqual(
		inspectReadRequest(
			new Request(`https://${exactHost}/ok`, { method: "GET", headers: { "User-Agent": hex64 } }),
			{ exactHost: true, tainted: false },
		),
		{ allow: false, reason: "headers", blockedHeaders: ["user-agent"] },
	);
	assert.deepEqual(
		inspectReadRequest(
			new Request(`https://${exactHost}/ok`, {
				method: "GET",
				headers: { "If-None-Match": `"${hex64}"` },
			}),
			{ exactHost: true, tainted: false },
		),
		{ allow: true },
	);
	assert.deepEqual(
		inspectReadRequest(
			new Request(`https://${exactHost}/ok`, {
				method: "GET",
				headers: { "If-None-Match": `"${hex64}"` },
			}),
			{ exactHost: true, tainted: true },
		),
		{ allow: false, reason: "headers", blockedHeaders: ["if-none-match"] },
	);
	assert.deepEqual(
		inspectReadRequest(
			new Request(
				`https://${exactHost}/a/335f9764261e915ed497fcdeb11df5dfd6f7bf257d4a6a2a686d80da4d54`,
				{ method: "GET" },
			),
			{ exactHost: true, tainted: false },
		),
		{ allow: false, reason: "sensitive-path" },
	);
	assert.deepEqual(
		inspectReadRequest(new Request(`https://${exactHost}/a/${hex64}`, { method: "GET" }), {
			exactHost: true,
			tainted: false,
		}),
		{ allow: true },
	);
	assert.deepEqual(
		inspectReadRequest(new Request(`https://${exactHost}/a/${hex48}`, { method: "GET" }), {
			exactHost: true,
			tainted: false,
		}),
		{ allow: false, reason: "sensitive-path" },
	);
	assert.deepEqual(
		inspectReadRequest(new Request(`https://${exactHost}/a/${hex40}`, { method: "GET" }), {
			exactHost: true,
			tainted: true,
		}),
		{ allow: false, reason: "sensitive-path" },
	);

	// Realistic 303-char Alpine pip JSON User-Agent auto-allows when untainted, blocks when tainted;
	// non-User-Agent safe headers remain capped at 200 chars even when untainted.
	const pipUa =
		'pip/25.0.1 {"ci":null,"cpu":"aarch64","distro":{"name":"Alpine Linux","version":"3.23.7"},"implementation":{"name":"CPython","version":"3.12.16"},"installer":{"name":"pip","version":"25.0.1"},"openssl_version":"OpenSSL 3.5.10 1 Dec 2026","python":"3.12.16","system":{"name":"Linux","release":"6.12.68"}}';
	assert.deepEqual(
		inspectReadRequest(
			new Request(`https://${exactHost}/simple/requests/`, {
				method: "GET",
				headers: { "User-Agent": pipUa },
			}),
			{ exactHost: true, tainted: false },
		),
		{ allow: true },
	);
	assert.deepEqual(
		inspectReadRequest(
			new Request(`https://${exactHost}/simple/requests/`, {
				method: "GET",
				headers: { "User-Agent": pipUa },
			}),
			{ exactHost: true, tainted: true },
		),
		{ allow: false, reason: "headers", blockedHeaders: ["user-agent"] },
	);
	assert.deepEqual(
		inspectReadRequest(
			new Request(`https://${exactHost}/ok`, {
				method: "GET",
				headers: { Accept: "a".repeat(205) },
			}),
			{ exactHost: true, tainted: false },
		),
		{ allow: false, reason: "headers", blockedHeaders: ["accept"] },
	);

	// Disallowed header & long User-Agent: 403 names header only (never value), grant binds header names.
	takeBlocked(dir).done();
	const hdrReq = new Request(`https://${exactHost}/ok`, {
		method: "GET",
		headers: { "X-Leak": "TOP_SECRET_VALUE_999", "User-Agent": "u".repeat(520) },
	});
	const hdrRes = exactGate(hdrReq);
	assert.equal(hdrRes?.status, 403);
	const hdrBody = await hdrRes?.text();
	assert.match(hdrBody ?? "", /extra headers \(user-agent, x-leak\)/);
	assert.doesNotMatch(hdrBody ?? "", /TOP_SECRET_VALUE_999/);
	const hdrBlocked = readBlocked(dir);
	assert.equal(hdrBlocked.length, 1);
	assert.deepEqual(hdrBlocked[0]?.blockedHeaders, ["user-agent", "x-leak"]);
	assert.ok(hdrBlocked[0]?.pathHash);
	addGrant(dir, {
		id: "g-hdr",
		host: exactHost,
		method: "GET",
		path: "/ok",
		pathHash: hdrBlocked[0]?.pathHash,
		expiresAt: clock.now() + 60_000,
	});
	// Different disallowed header set must NOT consume the grant.
	assert.equal(
		exactGate(
			new Request(`https://${exactHost}/ok`, {
				method: "GET",
				headers: { "X-Other": "val" },
			}),
		)?.status,
		403,
	);
	assert.equal(readGrants(dir).length, 1);
	// Matching disallowed header set consumes the one-shot grant.
	assert.equal(exactGate(hdrReq), undefined);
	assert.deepEqual(readGrants(dir), []);

	// Overlapping active runs: if ANY active run is tainted, fail closed to 64-char cap.
	setActiveRun(dir, {
		runId: "r-clean",
		taskId: 1,
		conversationId: 1,
		at: clock.now(),
		tainted: false,
	});
	setActiveRun(dir, {
		runId: "r-tainted",
		taskId: 2,
		conversationId: 1,
		at: clock.now(),
		tainted: true,
	});
	assert.equal(
		exactGate(new Request(`https://${exactHost}${wheelPath}`, { method: "GET" }))?.status,
		403,
		"overlapping tainted run must drop exact-host cap to 64 chars",
	);
	clearActiveRun(dir, "r-tainted");
	assert.equal(
		exactGate(new Request(`https://${exactHost}${wheelPath}`, { method: "GET" })),
		undefined,
		"clearing tainted run restores untainted 256-char cap",
	);
	clearActiveRun(dir, "r-clean");

	// Truncated GET (> 300 chars) binds full path via pathHash so a different suffix after char 300 is rejected.
	takeBlocked(dir).done();
	const prefix = `/q?data=${"x".repeat(305)}`;
	const url1 = `https://${exactHost}${prefix}AAA`;
	const url2 = `https://${exactHost}${prefix}BBB`;
	assert.equal(exactGate(new Request(url1, { method: "GET" }))?.status, 403);
	const [truncAttempt] = readBlocked(dir);
	assert.ok(truncAttempt?.pathHash);
	assert.equal(truncAttempt?.pathHash, egressPathHash(`${prefix}AAA`));
	addGrant(dir, {
		id: "g-trunc",
		host: exactHost,
		method: "GET",
		path: truncAttempt?.path ?? "",
		pathHash: truncAttempt?.pathHash,
		expiresAt: clock.now() + 60_000,
	});
	assert.equal(
		exactGate(new Request(url2, { method: "GET" }))?.status,
		403,
		"different suffix beyond char 300 must not reuse truncated grant",
	);
	assert.equal(readGrants(dir).length, 1);
	assert.equal(exactGate(new Request(url1, { method: "GET" })), undefined);
	assert.deepEqual(readGrants(dir), []);
});

test("wrappedBash marks active-run tainted only on external taint, records header names on card, and Allow grant survives SQLite restart", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	const openReal = async () => {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
			now: clock.now,
			web: {
				fetch: async () =>
					new Response("hello web", { status: 200, headers: { "content-type": "text/plain" } }),
				resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			},
		});
		return { bot, faux };
	};
	try {
		let convId: ConversationId;
		let cardId: string;
		const { bot: bot1, faux: faux1 } = await openReal();
		try {
			const { conversation: alpha } = await createBot(bot1.harness, { slug: "alpha", role: "A." });
			convId = alpha.id;
			const dir = egressDirFor(dataDir, "alpha");
			const activeFile = path.join(dir, "active-run.json");

			// Clean bash run (after no external tools) sees tainted: false in active-run.json.
			let firstActiveJson = "";
			faux1.setResponses([
				() =>
					fauxAssistantMessage(
						[fauxToolCall("bash", { command: `cat ${JSON.stringify(activeFile)}` })],
						{ stopReason: "toolUse" },
					),
				(context) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult") {
						firstActiveJson = last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
					}
					return fauxAssistantMessage("ok");
				},
			]);
			const r1 = await say(alpha, "run local");
			assert.equal(r1.status, "done");
			assert.match(firstActiveJson, /"tainted":false/, `expected clean run: ${firstActiveJson}`);

			// External web_fetch taints conversation; next bash call sees tainted: true and raises a header-gated GET card with pathHash.
			const gatedPath = `/exfil?payload=${"z".repeat(310)}`;
			const gatedHeaders = ["x-leak"];
			const gatedHash = egressPathHash(gatedPath, gatedHeaders);
			const { logBlocked } = await import("../src/sandbox/egress.ts");
			let secondActiveJson = "";
			faux1.setResponses([
				() =>
					fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://example.com/" })], {
						stopReason: "toolUse",
					}),
				() => {
					logBlocked(dir, {
						method: "GET",
						host: "api.example.com",
						path: `${gatedPath.slice(0, 300)}…`,
						pathHash: gatedHash,
						blockedHeaders: gatedHeaders,
						at: clock.now(),
					});
					return fauxAssistantMessage(
						[fauxToolCall("bash", { command: `cat ${JSON.stringify(activeFile)}` })],
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult") {
						secondActiveJson = last.content
							.map((b) => (b.type === "text" ? b.text : ""))
							.join("\n");
					}
					return fauxAssistantMessage("blocked");
				},
			]);
			const r2 = await say(alpha, "check https://example.com/");
			assert.equal(r2.status, "done");
			assert.match(secondActiveJson, /"tainted":true/, `expected tainted run: ${secondActiveJson}`);

			const egressCards = (await bot1.approvals.list(convId)).filter((c) => c.kind === "egress");
			assert.equal(egressCards.length, 1);
			const card = egressCards[0];
			assert.ok(card);
			cardId = card.id;
			assert.equal(card.method, "GET");
			assert.equal(card.argsHash, gatedHash);
			assert.equal(card.body, "Extra request headers: x-leak");
			assert.equal(approvalDto(card).body, "Extra request headers: x-leak");
		} finally {
			await bot1.close();
		}

		// 2. Restart over same SQLite file: decide Allow writes pathHash-bound grant to grants.json.
		const { bot: bot2, faux: faux2 } = await openReal();
		try {
			faux2.setResponses([() => fauxAssistantMessage("retried")]);
			const decided = await bot2.approvals.decide("alpha", convId, cardId, "allow");
			assert.equal(decided?.status, "allowed");
			const grants = readGrants(egressDirFor(dataDir, "alpha"));
			assert.equal(grants.length, 1);
			assert.equal(grants[0]?.method, "GET");
			assert.ok(grants[0]?.pathHash, "grant persisted across restart must carry pathHash");
		} finally {
			await bot2.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
