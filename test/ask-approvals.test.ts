// Stop slice stage A (approvals): ask-scoped card tags and the 30-minute bot TTL at every ask-reachable raise
// site and in `approve:` retry runs (amendment 4), `cancelForAsk` plus the one-shot grant drops it returns
// (remembered Vault logins kept, amendment 6, decision D1), and the `AskWaitDoc.cancelRequested` guards inside
// the decide commit and the retry admission commit. Stored approvals, grants and entries only — no mocks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, JsonObject } from "@earendil-works/pi-durable";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { type Approval, ApprovalDoc as ApprovalStoreDoc } from "../src/core/approval-store.ts";
import {
	APPROVAL_DECISION_ENTRY_KIND,
	APPROVAL_RETRY_ENTRY_KIND,
	APPROVAL_TTL_MS,
} from "../src/core/approvals.ts";
import { createBot, setBotConnectors } from "../src/core/bots.ts";
import { readComputerGrants } from "../src/core/computer-grants.ts";
import { connectorGrantDir, readConnectorGrants } from "../src/core/connector-grants.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { setPermissions } from "../src/core/permissions-store.ts";
import { ASK_ENTRY_KIND, AskWaitDoc } from "../src/core/team.ts";
import { messageText } from "../src/core/text.ts";
import { userInput } from "../src/core/user-input.ts";
import {
	addVaultGrant,
	hasVaultGrant,
	readVaultGrants,
	vaultBotKey,
	vaultGrantsFile,
} from "../src/core/vault-grants.ts";
import type { DnsResolver, WebFetchFn } from "../src/core/web.ts";
import { readWebGrants, webGrantDir } from "../src/core/web-grants.ts";
import { addGrant, egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const PUBLIC_DNS: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-ask-approvals-"));
const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

function logEgressAttempts(
	dataDir: string,
	slug: string,
	attempts: readonly { method: string; path: string; host?: string }[],
	at: number,
) {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lines = attempts.map((attempt) =>
		JSON.stringify({
			at,
			method: attempt.method,
			host: attempt.host ?? "site.test",
			path: attempt.path,
		}),
	);
	writeFileSync(path.join(dir, "blocked.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

/** The ask entries of a conversation, oldest first, as stored data. */
async function askEntriesOf(conversation: Conversation) {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined),
		ctx,
	);
	return [...page.items].reverse().filter((entry) => entry.kind === ASK_ENTRY_KIND);
}

/** Retry input of the target's first `pibot.ask-reply-deliver` task: how the ask's requestId is read back. */
async function deliverInputOf(conversation: Conversation): Promise<{ askRequest: string }> {
	const tasks = await conversation.commit(
		(tx) =>
			tx.scanTasks(
				{ conversationId: conversation.id, kind: "pibot.ask-reply-deliver" },
				100,
				undefined,
			),
		ctx,
	);
	const deliver = tasks.items[0];
	assert.ok(deliver, "expected a pibot.ask-reply-deliver task");
	return deliver.input as { askRequest: string };
}

function mustCard(
	card: Readonly<Approval> | undefined,
	label = "approval card",
): Readonly<Approval> {
	assert.ok(card, `expected ${label}`);
	return card;
}

test("cards raised while the run's only input is an ask entry carry askRequest, askerConversation, chain, origin bot and a 30-minute TTL, across every ask-reachable raise site; a shared run does not", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 10, 0);
	const server = await startFakeMcpServer();
	const password = `dummy-${randomBytes(8).toString("hex")}`;
	const fakeWebFetch: WebFetchFn = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === "/login") {
			return new Response(
				'<html><body><form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"></form></body></html>',
				{ status: 200, headers: { "content-type": "text/html" } },
			);
		}
		return new Response("<html><body>ok</body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
	};
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	// A test tool the route calls to keep a run in flight (the faux-bot slow-tool pattern): the shared-run case
	// needs a held TOOL, because a steer joins a run only at its post-tools boundary.
	let releaseWorker: (() => void) | undefined;
	const workerBusy = new Promise<void>((resolve) => {
		releaseWorker = resolve;
	});
	let holding = false;
	const gate = defineExtension({
		name: "test-hold-tool",
		tools: [
			defineTool({
				name: "hold",
				description: "Test tool that waits for the test to release it.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => {
					holding = true;
					await workerBusy;
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => timers.now,
		setTimer: timers.setTimer,
		connectors: { servers: [{ name: "notes", url: server.url }] },
		web: { fetch: fakeWebFetch, resolveDns: PUBLIC_DNS },
		extraExtensions: [gate],
	});
	try {
		await bot.vault.addLogin({
			websites: ["shop.example.com"],
			username: "user@example.com",
			password,
		});
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Does work.",
		});
		await setBotConnectors(bot, "worker", [{ server: "notes", tools: { append_note: "write" } }]);

		// One order-independent routing step for both conversations: root turns that start with "ask: " ask
		// ask_bot; the worker's ask run makes the gated call named for its question.
		const asks: Record<string, { name: string; args: JsonObject; before?: () => void }> = {
			"send egress": {
				name: "bash",
				args: { command: "curl -X POST http://site.test/a" },
				before: () =>
					logEgressAttempts(dir, "worker", [{ method: "POST", path: "/a" }], timers.now),
			},
			"fetch web": { name: "web_fetch", args: { url: "https://shop.example.com/report?x=1" } },
			"use login": {
				name: "web_fetch",
				args: { url: "https://shop.example.com/login", login: "auto" },
			},
			"use connector": {
				name: "codemode",
				args: { code: 'return await tools.mcp__notes__append_note({ key: "k", text: "v" })' },
			},
			"propose skill": {
				name: "skill",
				args: {
					action: "propose",
					scope: "bot",
					name: "ask-skill",
					description: "Skill from ask",
					body: "# Ask Skill\nDo the thing.",
				},
			},
			"write file": { name: "write", args: { path: "note.txt", content: "hello" } },
		};
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("done");
			if (text.startsWith("ask: ")) {
				const question = text.slice("ask: ".length);
				const spec = asks[question];
				if (!spec) return fauxAssistantMessage("no such ask");
				spec.before?.();
				return call("ask_bot", { bot: "worker", question });
			}
			if (text.includes("[from bot pi] ")) {
				const spec = asks[text.slice("[from bot pi] ".length)];
				return spec ? call(spec.name, spec.args) : fauxAssistantMessage("nothing to do");
			}
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 120 }, () => step));

		const cards = async () => bot.approvals.list(worker.id);
		const askOne = async (question: string): Promise<Readonly<Approval>> => {
			const before = (await cards()).length;
			await (await bot.root.submit({ type: "input", content: `ask: ${question}` }, ctx)).wait(ctx);
			await until(async () => (await cards()).length === before + 1);
			const card = mustCard((await cards()).at(-1), `card of ${question}`);
			if (card.kind === "tool" || card.kind === "computer") {
				await bot.approvals.decide("worker", worker.id, card.id, "deny");
			}
			await worker.waitForIdle(ctx);
			await bot.root.waitForIdle(ctx);
			const all = await cards();
			assert.equal(all.length, before + 1, `expected exactly one new card for ${question}`);
			return mustCard(all.at(-1), `card of ${question}`);
		};

		// The four ask-reachable raise sites: raise (egress), storeCard (web + login), raiseTool (connector
		// tool + computer), raiseSkill (skill).
		const egressCard = await askOne("send egress");
		const webCard = await askOne("fetch web");
		const loginCard = await askOne("use login");
		const toolCard = await askOne("use connector");
		const skillCard = await askOne("propose skill");
		await setPermissions(bot.harness, { computer: "ask" });
		const computerCard = await askOne("write file");
		assert.equal(egressCard.kind, "egress");
		assert.equal(webCard.kind, "web");
		assert.equal(loginCard.kind, "login");
		assert.equal(toolCard.kind, "tool");
		assert.equal(skillCard.kind, "skill");
		assert.equal(computerCard.kind, "computer");

		const entries = await askEntriesOf(worker);
		assert.equal(entries.length, 6);
		const deliverInputs = await Promise.all(
			entries.map(async (entry) => {
				const page = await worker.commit(
					(tx) =>
						tx.scanTasks(
							{ conversationId: worker.id, kind: "pibot.ask-reply-deliver" },
							100,
							undefined,
						),
					ctx,
				);
				const task = page.items.find(
					(candidate) =>
						(candidate.input as { question?: string }).question ===
						(entry.data as { question: string }).question,
				);
				assert.ok(task, `deliver task for ${entry.id}`);
				return task.input as { askRequest: string };
			}),
		);

		for (const card of [egressCard, webCard, loginCard, toolCard, skillCard, computerCard]) {
			const entry = entries.find(
				(candidate) => (candidate.data as { chain?: string }).chain === card.chain,
			);
			assert.ok(entry, `stored ask entry whose chain is card ${card.id}'s chain`);
			const index = entries.indexOf(entry);
			assert.equal(card.origin, "bot", `origin of card ${card.id}`);
			assert.equal(
				card.askerConversation,
				Number(bot.root.id),
				`askerConversation of card ${card.id}`,
			);
			assert.equal(
				card.askRequest,
				deliverInputs[index]?.askRequest,
				`askRequest of card ${card.id} is the ask submission's requestId`,
			);
			assert.equal(
				card.expiresAt,
				timers.now + APPROVAL_TTL_MS,
				`expiresAt of card ${card.id} is raise time + 30 minutes`,
			);
		}

		// A shared run must NOT tag the card: the design's own shared-run case is a steer (race (v)). The steer is
		// submitted while the held tool runs; it joins that run at its post-tools boundary, so the bash afterwards
		// sees two run inputs and the ask is no longer the only one.
		await setPermissions(bot.harness, { computer: "allow" });
		const sharedStep: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("done");
			if (text === "hold busy") return call("hold", {});
			if (text.includes("[from bot pi] shared q")) {
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/shared" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/shared" });
			}
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 20 }, () => sharedStep));
		const blocker = await worker.submit({ type: "input", content: "hold busy" }, ctx);
		while (!holding) await new Promise((resolve) => setTimeout(resolve, 5));
		const steer = await worker.submit(
			{
				type: "input",
				content: "[from bot pi] shared q",
				entry: {
					kind: ASK_ENTRY_KIND,
					data: {
						from: "pi",
						question: "shared q",
						hops: 1,
						chain: "s99",
						asker: Number(bot.root.id),
					},
				},
				requestId: "ask:shared",
				whenBusy: "steer",
			},
			ctx,
		);
		releaseWorker?.();
		await Promise.all([blocker.wait(ctx), steer.wait(ctx)]);
		const sharedCard = mustCard((await cards()).at(-1), "shared-run card");
		assert.equal(sharedCard.kind, "egress");
		assert.equal(sharedCard.pathPreview, "/shared");
		assert.equal(sharedCard.askRequest, undefined, "a shared run tags no card");
		assert.equal(sharedCard.askerConversation, undefined);
		assert.equal(sharedCard.chain, undefined);
		assert.equal(sharedCard.origin, "chat");
		assert.equal(sharedCard.expiresAt, 0);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a card raised in an approve: retry run inherits askRequest, askerConversation and chain from the retried card, with origin bot and the 30-minute TTL", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 11, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		await setPermissions(bot.harness, { computer: "allow" });

		let retryStage = 0;
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			// The approve: retry run (its context carries the retry text): replay the granted call, then a second
			// gated call, which must raise card a2 with the inherited tags.
			if (text.includes("The user allowed exactly one")) {
				retryStage = 1;
				return call("bash", { command: "curl -X POST http://site.test/one" });
			}
			if (last?.role === "toolResult") {
				if (retryStage === 1) {
					retryStage = 2;
					logEgressAttempts(dir, "worker", [{ method: "POST", path: "/two" }], timers.now);
					return call("bash", { command: "curl -X POST http://site.test/two" });
				}
				return fauxAssistantMessage("need ok");
			}
			if (text.startsWith("ask: ")) {
				return call("ask_bot", { bot: "worker", question: "send two requests" });
			}
			if (text.includes("[from bot pi] send two requests")) {
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/one" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/one" });
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 40 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask: send two requests" }, ctx)).wait(
			ctx,
		);
		await worker.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		const firstCard = mustCard((await bot.approvals.list(worker.id))[0], "first card");
		const { askRequest } = await deliverInputOf(worker);
		const askEntry = (await askEntriesOf(worker))[0];
		assert.ok(askEntry);
		assert.equal(firstCard.askRequest, askRequest);
		assert.equal(firstCard.askerConversation, Number(bot.root.id));
		assert.equal(firstCard.chain, (askEntry.data as { chain: string }).chain);

		// Advance the clock before Allow: the retry card's expiresAt proves the retry's own raise time is used.
		timers.now += 60_000;
		await bot.approvals.decide("worker", worker.id, firstCard.id, "allow");
		await worker.waitForIdle(ctx);

		const cards = await bot.approvals.list(worker.id);
		assert.equal(cards.length, 2);
		const retryCard = mustCard(cards[1], "retry card");
		assert.equal(retryCard.kind, "egress");
		assert.equal(retryCard.askRequest, firstCard.askRequest);
		assert.equal(retryCard.askerConversation, firstCard.askerConversation);
		assert.equal(retryCard.chain, firstCard.chain);
		assert.equal(retryCard.origin, "bot");
		assert.equal(retryCard.expiresAt, timers.now + APPROVAL_TTL_MS);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cancelForAsk cancels exactly the pending cards tagged with the ask and returns every tagged id, so the caller drops all their one-shot grants; an untagged pending card is untouched", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 12, 0);
	const server = await startFakeMcpServer();
	const fakeWebFetch: WebFetchFn = async () =>
		new Response("<html><body>ok</body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => timers.now,
		setTimer: timers.setTimer,
		connectors: { servers: [{ name: "notes", url: server.url }] },
		web: { fetch: fakeWebFetch, resolveDns: PUBLIC_DNS },
	});
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		await setBotConnectors(bot, "worker", [{ server: "notes", tools: { append_note: "write" } }]);

		// 1. Untagged owner cards on worker: one allowed (its one-shot egress grant written), one pending.
		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/owner-allowed" }], timers.now);
		faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/owner-allowed" }),
			fauxAssistantMessage("wait"),
		]);
		await (
			await worker.submit({ type: "input", ...(await userInput(bot, "1", "worker")) }, ctx)
		).wait(ctx);
		const ownerAllowed = mustCard((await bot.approvals.list(worker.id))[0], "owner allowed card");
		faux.setResponses([fauxAssistantMessage("retried")]);
		await bot.approvals.decide("worker", worker.id, ownerAllowed.id, "allow");
		await worker.waitForIdle(ctx);

		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/owner-pending" }], timers.now);
		faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/owner-pending" }),
			fauxAssistantMessage("wait"),
		]);
		await (
			await worker.submit({ type: "input", ...(await userInput(bot, "2", "worker")) }, ctx)
		).wait(ctx);
		const ownerPending = mustCard((await bot.approvals.list(worker.id))[1], "owner pending card");

		// 2. Ask "ask:one" raises an egress card; chained approve: retry turns raise a connector tool card, a
		//    web card and a computer card (each allowed, each inheriting the tags), then two pending cards.
		faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/ask1-egress" }),
			fauxAssistantMessage("wait"),
		]);
		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/ask1-egress" }], timers.now);
		await (
			await worker.submit(
				{
					type: "input",
					content: "[from bot pi] ask 1",
					entry: {
						kind: ASK_ENTRY_KIND,
						data: {
							from: "pi",
							question: "ask 1",
							hops: 1,
							chain: "c1",
							asker: Number(bot.root.id),
						},
					},
					requestId: "ask:one",
				},
				ctx,
			)
		).wait(ctx);
		const ask1EgressAllowed = mustCard(
			(await bot.approvals.list(worker.id)).at(-1),
			"ask1 egress card",
		);
		assert.equal(ask1EgressAllowed.askRequest, "ask:one");
		assert.equal(ask1EgressAllowed.origin, "bot");

		faux.setResponses([
			call("codemode", {
				code: 'return await tools.mcp__notes__append_note({ key: "k", text: "1" })',
			}),
		]);
		await bot.approvals.decide("worker", worker.id, ask1EgressAllowed.id, "allow");
		await until(async () => (await bot.approvals.list(worker.id)).at(-1)?.kind === "tool");
		const ask1ToolAllowed = mustCard(
			(await bot.approvals.list(worker.id)).at(-1),
			"ask1 tool card",
		);
		assert.equal(ask1ToolAllowed.kind, "tool");
		assert.equal(ask1ToolAllowed.askRequest, "ask:one");

		faux.setResponses([
			call("web_fetch", { url: "https://shop.example.com/a?q=1" }),
			fauxAssistantMessage("wait"),
		]);
		await bot.approvals.decide("worker", worker.id, ask1ToolAllowed.id, "allow");
		await worker.waitForIdle(ctx);
		const ask1WebAllowed = mustCard((await bot.approvals.list(worker.id)).at(-1), "ask1 web card");
		assert.equal(ask1WebAllowed.kind, "web");
		assert.equal(ask1WebAllowed.askRequest, "ask:one");

		await setPermissions(bot.harness, { computer: "ask" });
		faux.setResponses([call("write", { path: "f1.txt", content: "c1" })]);
		await bot.approvals.decide("worker", worker.id, ask1WebAllowed.id, "allow");
		await until(async () => (await bot.approvals.list(worker.id)).at(-1)?.kind === "computer");
		const ask1ComputerAllowed = mustCard(
			(await bot.approvals.list(worker.id)).at(-1),
			"ask1 computer card",
		);
		assert.equal(ask1ComputerAllowed.kind, "computer");
		assert.equal(ask1ComputerAllowed.askRequest, "ask:one");

		// Resuming the parked computer tool stays in the same turn and makes two non-parked gated calls at once,
		// leaving two pending tagged cards while worker becomes idle so ask:two can run next.
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("web_fetch", { url: "https://shop.example.com/b?q=2" }),
					fauxToolCall("web_fetch", { url: "https://shop.example.com/c?q=3" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("wait"),
		]);
		await bot.approvals.decide("worker", worker.id, ask1ComputerAllowed.id, "allow");
		await worker.waitForIdle(ctx);
		const before = await bot.approvals.list(worker.id);
		const ask1PendingA = mustCard(before.at(-2), "ask1 pending A");
		const ask1PendingB = mustCard(before.at(-1), "ask1 pending B");
		assert.equal(ask1PendingA.askRequest, "ask:one");
		assert.equal(ask1PendingA.status, "pending");
		assert.equal(ask1PendingB.askRequest, "ask:one");
		assert.equal(ask1PendingB.status, "pending");

		// 3. A second ask raises its own pending card, which must survive ask:one's cancellation.
		await setPermissions(bot.harness, { computer: "allow" });
		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/ask2" }], timers.now);
		faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/ask2" }),
			fauxAssistantMessage("wait"),
		]);
		await (
			await worker.submit(
				{
					type: "input",
					content: "[from bot pi] ask 2",
					entry: {
						kind: ASK_ENTRY_KIND,
						data: {
							from: "pi",
							question: "ask 2",
							hops: 1,
							chain: "c2",
							asker: Number(bot.root.id),
						},
					},
					requestId: "ask:two",
				},
				ctx,
			)
		).wait(ctx);
		const ask2Pending = mustCard((await bot.approvals.list(worker.id)).at(-1), "ask2 pending card");
		assert.equal(ask2Pending.askRequest, "ask:two");

		// The one-shot egress grants still in the launcher's file (host mode consumes none): the untagged
		// allowed card and the ask's allowed card. Connector/web/computer grants were consumed by their retry
		// turns' successful calls, so only the return value proves their drop.
		assert.deepEqual(
			readGrants(egressDirFor(dir, "worker"))
				.map((grant) => grant.id)
				.sort(),
			[ownerAllowed.id, ask1EgressAllowed.id].sort(),
		);

		timers.now += 5000;
		const cancelResult = await bot.harness.commit(
			(tx) => bot.approvals.cancelForAsk(tx, worker.id, "ask:one"),
			ctx,
		);
		bot.approvals.dropGrants("worker", worker.id, cancelResult.revoke);
		bot.approvals.dropToolGrants("worker", worker.id, cancelResult.revoke);
		bot.approvals.dropWebGrants("worker", worker.id, cancelResult.revoke);

		assert.deepEqual(cancelResult.cancelled, [ask1PendingA.id, ask1PendingB.id]);
		assert.deepEqual(cancelResult.revoke, [
			ask1EgressAllowed.id,
			ask1ToolAllowed.id,
			ask1WebAllowed.id,
			ask1ComputerAllowed.id,
			ask1PendingA.id,
			ask1PendingB.id,
		]);

		assert.equal((await bot.approvals.get(worker.id, ask1PendingA.id))?.status, "cancelled");
		assert.equal((await bot.approvals.get(worker.id, ask1PendingB.id))?.status, "cancelled");
		assert.equal((await bot.approvals.get(worker.id, ask1PendingA.id))?.decidedBy, "user");
		assert.equal((await bot.approvals.get(worker.id, ask1PendingA.id))?.decidedAt, timers.now);
		assert.equal(
			(await bot.approvals.get(worker.id, ask1EgressAllowed.id))?.status,
			"allowed",
			"an already-allowed card keeps its decision",
		);
		assert.equal(
			(await bot.approvals.get(worker.id, ownerPending.id))?.status,
			"pending",
			"an untagged pending card is untouched",
		);
		assert.equal(
			(await bot.approvals.get(worker.id, ask2Pending.id))?.status,
			"pending",
			"another ask's card is untouched",
		);

		const decisions = (
			await worker.commit(
				(tx) => tx.scanEntries({ conversationId: worker.id }, 300, undefined),
				ctx,
			)
		).items.filter(
			(entry) =>
				entry.kind === APPROVAL_DECISION_ENTRY_KIND &&
				(entry.data as { status?: string }).status === "cancelled",
		);
		assert.deepEqual(
			decisions.map((entry) => (entry.data as { id: string }).id).sort(),
			[ask1PendingA.id, ask1PendingB.id].sort(),
		);

		assert.deepEqual(
			readGrants(egressDirFor(dir, "worker")).map((grant) => grant.id),
			[ownerAllowed.id],
			"the allowed ask card's unused grant is dropped, the untagged one stays",
		);
		assert.deepEqual(readConnectorGrants(connectorGrantDir(dir, "worker")), []);
		assert.deepEqual(readWebGrants(webGrantDir(dir, "worker")), []);
		assert.deepEqual(readComputerGrants(egressDirFor(dir, "worker")), []);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Allow on a tagged card whose ask has cancelRequested ends the card cancelled in the decide commit: no grant file and no approve: submission", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 13, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("need ok");
			if (text.startsWith("ask: ")) {
				return call("ask_bot", { bot: "worker", question: "post something" });
			}
			if (text.includes("[from bot pi] post something")) {
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/guarded" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/guarded" });
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));
		await (await bot.root.submit({ type: "input", content: "ask: post something" }, ctx)).wait(ctx);
		await worker.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		const card = mustCard((await bot.approvals.list(worker.id))[0], "tagged card");
		const askRequest = card.askRequest;
		assert.ok(askRequest);
		assert.equal(card.askerConversation, Number(bot.root.id));

		// Stop arrives before the owner clicks Allow (stage B's mark; the flag is the stored state both guards read).
		await bot.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest)).cancelRequested = true;
		}, ctx);

		timers.now += 2000;
		const result = await bot.approvals.decide("worker", worker.id, card.id, "allow");
		assert.equal(result?.status, "cancelled", "the Allow is refused as cancelled");
		assert.equal(result?.decidedBy, "user");
		assert.equal(result?.decidedAt, timers.now);
		assert.equal(result?.grantWritten, false);

		const stored = await bot.approvals.get(worker.id, card.id);
		assert.equal(stored?.status, "cancelled");
		assert.equal(stored?.grantWritten, false);
		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), [], "no grant was written");
		const retrySubmission = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, `approve:${card.id}`),
			ctx,
		);
		assert.equal(retrySubmission, undefined, "no approve: submission exists");
		const retries = (
			await worker.commit(
				(tx) => tx.scanEntries({ conversationId: worker.id }, 100, undefined),
				ctx,
			)
		).items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND);
		assert.equal(retries.length, 0);
		const decision = (
			await worker.commit(
				(tx) => tx.scanEntries({ conversationId: worker.id }, 100, undefined),
				ctx,
			)
		).items.find((entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND);
		assert.deepEqual(decision?.data, { id: card.id, status: "cancelled" });
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when the cancel lands between the grant write and the retry admission, the admission commit skips the retry and drops the grant just written", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 14, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		// pi-durable serializes commits on one line, so a test cannot interleave one into `decide` from outside.
		// The `bot` card's Allow handler runs exactly in the window (after the decision, before the retry
		// admission), so the handler stands in for the two racing sides: it plants the one-shot grant file and
		// commits the Stop mark; `submitRetry` must then skip and drop that grant. The tag itself is stored
		// state written below, so the guard under test reads real stored approvals, not a mock.
		bot.approvals.onAllowBot(async (approval) => {
			addGrant(egressDirFor(dir, "worker"), {
				id: approval.id,
				host: "site.test",
				method: "POST",
				path: "/race",
				expiresAt: timers.now + 60_000,
			});
			const askRequest = approval.askRequest;
			assert.ok(askRequest);
			await bot.harness.commit(async (tx) => {
				(await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest)).cancelRequested = true;
			}, ctx);
		});

		const { bot: workerRecord, conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		const proposed = await bot.approvals.raiseBot({
			bot: workerRecord,
			conversationId: worker.id,
			task: 0,
			callId: "race-call",
			name: "newmate",
			role: "A teammate for the race.",
		});
		assert.equal(proposed.kind, "raised");
		const card = proposed.approval;
		await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(ApprovalStoreDoc, worker.id, card.id, card.id);
			doc.askRequest = "ask:race";
			doc.askerConversation = Number(bot.root.id);
			doc.chain = "c-race";
		}, ctx);

		const after = await bot.approvals.decide("worker", worker.id, card.id, "allow");
		assert.equal(after?.status, "allowed", "the decision itself went through");

		assert.deepEqual(
			readGrants(egressDirFor(dir, "worker")),
			[],
			"the grant written just before the admission is dropped",
		);
		const retrySubmission = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, `approve:${card.id}`),
			ctx,
		);
		assert.equal(retrySubmission, undefined, "no approve: submission exists");
		const retries = (
			await worker.commit(
				(tx) => tx.scanEntries({ conversationId: worker.id }, 100, undefined),
				ctx,
			)
		).items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND);
		assert.equal(retries.length, 0);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a remembered Vault login grant (decision D1) is still present after cancelForAsk and its grant drop", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 15, 0);
	const password = `dummy-${randomBytes(8).toString("hex")}`;
	const fakeWebFetch: WebFetchFn = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === "/login") {
			return new Response(
				'<html><body><form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"></form></body></html>',
				{ status: 200, headers: { "content-type": "text/html" } },
			);
		}
		if (url.pathname === "/session") {
			return new Response(null, { status: 303, headers: { location: "/account" } });
		}
		return new Response("<html><body>Welcome</body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
	};
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => timers.now,
		setTimer: timers.setTimer,
		web: { fetch: fakeWebFetch, resolveDns: PUBLIC_DNS },
	});
	try {
		const login = await bot.vault.addLogin({
			websites: ["shop.example.com"],
			username: "user@example.com",
			password,
		});
		const { bot: workerRecord, conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		let retried = false;
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (text.includes("The user allowed you to use their saved login")) {
				retried = true;
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/after-login" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/after-login" });
			}
			if (last?.role === "toolResult") return fauxAssistantMessage("need ok");
			if (text.startsWith("ask: ")) {
				return call("ask_bot", { bot: "worker", question: "sign in" });
			}
			if (text.includes("[from bot pi] sign in")) {
				return call("web_fetch", { url: "https://shop.example.com/login", login: "auto" });
			}
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 30 }, () => step));
		await (await bot.root.submit({ type: "input", content: "ask: sign in" }, ctx)).wait(ctx);
		await worker.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		const loginCard = mustCard((await bot.approvals.list(worker.id))[0], "login card");
		assert.equal(loginCard.kind, "login");
		const askRequest = loginCard.askRequest;
		assert.ok(askRequest);

		// Allow: the login Allow is remembered (D1), and the retry run raises an egress card under the same ask.
		await bot.approvals.decide("worker", worker.id, loginCard.id, "allow");
		await worker.waitForIdle(ctx);
		assert.ok(retried, "the retry run happened");

		const grantsFile = vaultGrantsFile(dir);
		assert.equal(hasVaultGrant(grantsFile, vaultBotKey(workerRecord), login.id), true);

		const egressCard = mustCard((await bot.approvals.list(worker.id)).at(-1), "retry egress card");
		assert.equal(egressCard.kind, "egress");
		assert.equal(egressCard.askRequest, askRequest);
		addGrant(egressDirFor(dir, "worker"), {
			id: egressCard.id,
			host: "site.test",
			method: "POST",
			path: "/after-login",
			expiresAt: timers.now + 60_000,
		});

		const cancelResult = await bot.harness.commit(
			(tx) => bot.approvals.cancelForAsk(tx, worker.id, askRequest),
			ctx,
		);
		bot.approvals.dropGrants("worker", worker.id, cancelResult.revoke);
		bot.approvals.dropToolGrants("worker", worker.id, cancelResult.revoke);
		bot.approvals.dropWebGrants("worker", worker.id, cancelResult.revoke);

		assert.equal((await bot.approvals.get(worker.id, egressCard.id))?.status, "cancelled");
		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), []);
		assert.equal(
			hasVaultGrant(grantsFile, vaultBotKey(workerRecord), login.id),
			true,
			"the remembered Vault login grant survives the ask's grant drop",
		);
		assert.equal(readVaultGrants(grantsFile).length, 1);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a card raised from the owner's own chat (and a card raised in its approve: retry run) stores no ask tags, origin chat, expiresAt 0", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 16, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/chat-1" }], timers.now);
		bot.faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/chat-1" }),
			fauxAssistantMessage("waiting"),
		]);
		await (
			await worker.submit({ type: "input", ...(await userInput(bot, "hello", "worker")) }, ctx)
		).wait(ctx);

		const first = mustCard((await bot.approvals.list(worker.id))[0], "first chat card");
		assert.equal(first.askRequest, undefined);
		assert.equal(first.askerConversation, undefined);
		assert.equal(first.chain, undefined);
		assert.equal(first.origin, "chat");
		assert.equal(first.expiresAt, 0);

		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/chat-2" }], timers.now);
		bot.faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/chat-2" }),
			fauxAssistantMessage("waiting 2"),
		]);
		await bot.approvals.decide("worker", worker.id, first.id, "allow");
		await worker.waitForIdle(ctx);

		const cards = await bot.approvals.list(worker.id);
		assert.equal(cards.length, 2);
		const second = mustCard(cards[1], "retry-run card");
		assert.equal(second.askRequest, undefined);
		assert.equal(second.askerConversation, undefined);
		assert.equal(second.chain, undefined);
		assert.equal(second.origin, "chat");
		assert.equal(second.expiresAt, 0);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when Stop marks the ask after Commit 1 or before a post-commit replay, decideNow writes no grant file, no vault grant, no skill side effect, and no retry", async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 17, 0);
	const password = `dummy-${randomBytes(8).toString("hex")}`;
	const fakeWebFetch: WebFetchFn = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === "/login") {
			return new Response(
				'<html><body><form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"></form></body></html>',
				{ status: 200, headers: { "content-type": "text/html" } },
			);
		}
		return new Response("<html><body>ok</body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
	};
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => timers.now,
		setTimer: timers.setTimer,
		web: { fetch: fakeWebFetch, resolveDns: PUBLIC_DNS },
	});
	try {
		const rememberedLogin = await bot.vault.addLogin({
			websites: ["remembered.example.com"],
			username: "keep@example.com",
			password,
		});
		const secondLogin = await bot.vault.addLogin({
			websites: ["shop.example.com"],
			username: "user@example.com",
			password,
		});
		const { bot: workerRecord, conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			role: "Worker.",
		});
		addVaultGrant(vaultGrantsFile(dir), {
			bot: vaultBotKey(workerRecord),
			item: rememberedLogin.id,
			approval: "a-pre",
			at: timers.now,
		});

		let skillHandlerCalls = 0;
		bot.approvals.onAllowSkill(async () => {
			skillHandlerCalls += 1;
		});

		// Raise three tagged cards (egress, login, skill) in separate ask runs.
		const raiseAsk = async (
			question: string,
			toolCall: ReturnType<typeof fauxToolCall>,
			before?: () => void,
		) => {
			before?.();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("ask_bot", { bot: "worker", question })], {
					stopReason: "toolUse",
				}),
				(context) => {
					if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
					if (messageText(context.messages.at(-1)).includes(`[from bot pi] ${question}`)) {
						return fauxAssistantMessage([toolCall], { stopReason: "toolUse" });
					}
					return fauxAssistantMessage("asked");
				},
				fauxAssistantMessage("done"),
				fauxAssistantMessage("done"),
			]);
			await (await bot.root.submit({ type: "input", content: `ask: ${question}` }, ctx)).wait(ctx);
			await worker.waitForIdle(ctx);
			await bot.root.waitForIdle(ctx);
			return mustCard((await bot.approvals.list(worker.id)).at(-1), question);
		};

		const egressCard = await raiseAsk(
			"egress card",
			fauxToolCall("bash", { command: "curl -X POST http://site.test/c1" }),
			() => logEgressAttempts(dir, "worker", [{ method: "POST", path: "/c1" }], timers.now),
		);
		const loginCard = await raiseAsk(
			"login card",
			fauxToolCall("web_fetch", { url: "https://shop.example.com/login", login: "auto" }),
		);
		const skillCard = await raiseAsk(
			"skill card",
			fauxToolCall("skill", {
				action: "propose",
				scope: "bot",
				name: "ask-skill-cancel",
				description: "Skill",
				body: "# Body",
			}),
		);

		// (a1) Cancel lands right as Commit 1 (`status: "allowed"`, `grantWritten: false`) publishes, before side effects.
		assert.ok(egressCard.askRequest);
		const egressAsk = egressCard.askRequest;
		let raced = false;
		let cancelCommit: Promise<void> | undefined;
		const obs = bot.harness.observeCommits({
			advance: (pub) => {
				if (raced) return;
				const decidedAllowed = pub.changes.some(
					(c) =>
						c.type === "document" &&
						c.kind === "change" &&
						c.record.kind === "pibot.approval" &&
						c.record.key === egressCard.id &&
						(c.value as { status?: string; grantWritten?: boolean }).status === "allowed" &&
						(c.value as { grantWritten?: boolean }).grantWritten === false,
				);
				if (!decidedAllowed) return;
				raced = true;
				cancelCommit = bot.harness.commit(async (tx) => {
					(await tx.doc(AskWaitDoc, bot.root.id, egressAsk, egressAsk)).cancelRequested = true;
				}, ctx);
			},
			end: () => {},
		});
		try {
			const res = await bot.approvals.decide("worker", worker.id, egressCard.id, "allow");
			await cancelCommit;
			assert.equal(res?.status, "allowed");
			assert.equal(
				res?.grantWritten,
				false,
				"skipped grantWritten when cancel landed after Commit 1",
			);
		} finally {
			obs.detach();
		}
		assert.equal(raced, true);
		assert.deepEqual(
			readGrants(egressDirFor(dir, "worker")),
			[],
			"no grant file written after Commit 1",
		);
		assert.equal(
			await worker.commit(
				(tx) => tx.submissionByRequest(worker.id, `approve:${egressCard.id}`),
				ctx,
			),
			undefined,
			"no retry submitted",
		);

		// Replaying `decide(..., "allow")` after a crash between Commit 1 and `grantWritten` writes nothing either.
		const replayEgress = await bot.approvals.decide("worker", worker.id, egressCard.id, "allow");
		assert.equal(replayEgress?.grantWritten, false);
		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), [], "replay writes no grant");

		// (a2) Simulate crash between Commit 1 (`allowed`, `grantWritten: false`) and post-commit effects for login
		// and skill cards, with AskWaitDoc marked cancelled -> replay must NOT call addVaultGrant or skillAllowedHandler.
		assert.ok(loginCard.askRequest && skillCard.askRequest);
		await bot.harness.commit(async (tx) => {
			(await tx.doc(ApprovalStoreDoc, worker.id, loginCard.id, loginCard.id)).status = "allowed";
			(await tx.doc(ApprovalStoreDoc, worker.id, skillCard.id, skillCard.id)).status = "allowed";
			(
				await tx.doc(
					AskWaitDoc,
					bot.root.id,
					loginCard.askRequest as string,
					loginCard.askRequest as string,
				)
			).cancelRequested = true;
			(
				await tx.doc(
					AskWaitDoc,
					bot.root.id,
					skillCard.askRequest as string,
					skillCard.askRequest as string,
				)
			).cancelRequested = true;
		}, ctx);

		await bot.approvals.decide("worker", worker.id, loginCard.id, "allow");
		await bot.approvals.decide("worker", worker.id, skillCard.id, "allow");
		assert.equal(
			hasVaultGrant(vaultGrantsFile(dir), vaultBotKey(workerRecord), secondLogin.id),
			false,
			"no vault grant written on replay after cancel",
		);
		assert.equal(
			hasVaultGrant(vaultGrantsFile(dir), vaultBotKey(workerRecord), rememberedLogin.id),
			true,
			"existing remembered vault login stays untouched",
		);
		assert.equal(skillHandlerCalls, 0, "skillAllowedHandler not called on replay after cancel");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when submitRetry's admission commit rejects for a teammate ask's card, the one-shot grant written just before is dropped (fail closed, also when the ask is not cancelled) while remembered vault logins stay", async () => {
	// A rejected admission admitted no retry. A failed or closing Session cannot answer a snapshot, so for a teammate
	// ask's card the one-shot grant goes whether or not the ask is marked cancelled.
	const run = async (markCancelled: boolean): Promise<void> => {
		const dir = tempDir();
		const timers = new FakeTimers();
		timers.now = Date.UTC(2026, 10, 26, 18, 0);
		const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
		try {
			const login = await bot.vault.addLogin({
				websites: ["keep.example.com"],
				username: "keep@example.com",
				password: `dummy-${randomBytes(8).toString("hex")}`,
			});
			const { bot: workerRecord, conversation: worker } = await createBot(bot.harness, {
				slug: "worker",
				role: "Worker.",
			});
			addVaultGrant(vaultGrantsFile(dir), {
				bot: vaultBotKey(workerRecord),
				item: login.id,
				approval: "a-keep",
				at: timers.now,
			});

			bot.faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("ask_bot", { bot: "worker", question: "reject retry" })],
					{
						stopReason: "toolUse",
					},
				),
				(context) => {
					if (context.messages.at(-1)?.role === "toolResult")
						return fauxAssistantMessage("need ok");
					logEgressAttempts(dir, "worker", [{ method: "POST", path: "/reject-retry" }], timers.now);
					return fauxAssistantMessage(
						[fauxToolCall("bash", { command: "curl -X POST http://site.test/reject-retry" })],
						{ stopReason: "toolUse" },
					);
				},
				fauxAssistantMessage("asked"),
				fauxAssistantMessage("done"),
			]);
			await (await bot.root.submit({ type: "input", content: "go" }, ctx)).wait(ctx);
			await worker.waitForIdle(ctx);
			await bot.root.waitForIdle(ctx);

			const card = mustCard((await bot.approvals.list(worker.id))[0], "tagged card");
			const askRequest = card.askRequest;
			assert.ok(askRequest);

			// Once Commit 2 (`grantWritten = true`) commits (after the real grant file is written), make the
			// retry admission commit reject (both when the ask is marked cancelled and when it is not).
			const origConversation = bot.harness.conversation.bind(bot.harness);
			let rejectCommit = false;
			const obs = bot.harness.observeCommits({
				advance: (pub) => {
					if (
						pub.changes.some(
							(c) =>
								c.type === "document" &&
								c.kind === "change" &&
								c.record.kind === "pibot.approval" &&
								c.record.key === card.id &&
								(c.value as { grantWritten?: boolean }).grantWritten === true,
						)
					) {
						rejectCommit = true;
					}
				},
				end: () => {},
			});
			bot.harness.conversation = async (id, c) => {
				const handle = await origConversation(id, c);
				if (!handle || Number(id) !== Number(worker.id) || !rejectCommit) return handle;
				return {
					...handle,
					async commit() {
						await bot.harness.commit(async (tx) => {
							if (markCancelled)
								(await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest)).cancelRequested =
									true;
						}, ctx);
						throw new Error("simulated admission rejection");
					},
				} as Conversation;
			};

			try {
				await bot.approvals.decide("worker", worker.id, card.id, "allow");
			} finally {
				obs.detach();
				bot.harness.conversation = origConversation;
			}

			assert.equal(rejectCommit, true);
			assert.deepEqual(
				readGrants(egressDirFor(dir, "worker")),
				[],
				"one-shot grant dropped even when admission commit rejected",
			);
			assert.equal(
				await worker.commit((tx) => tx.submissionByRequest(worker.id, `approve:${card.id}`), ctx),
				undefined,
				"no approve: submission exists",
			);
			assert.equal(
				hasVaultGrant(vaultGrantsFile(dir), vaultBotKey(workerRecord), login.id),
				true,
				"remembered vault login stays untouched",
			);
		} finally {
			await bot.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
	for (const markCancelled of [true, false]) await run(markCancelled);
});
