// Stop cancels started teammate work (stage B2): startup `team.revive()` placement after `harness.resume()`,
// crash recovery across SQLite close/reopen (before abortTask, terminal delivery with live unresumed target run,
// post-cards grant/retry cleanup, G1->G2 handover + single `pibot.stopped`, already-done sparing newer turn,
// MAX_REVIVE_ATTEMPTS cap, v1->v2 delivery task migration, absent LiveDoc.run wait, and abortSubmission loop bound).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import type {
	Conversation,
	ConversationId,
	Harness,
	JsonObject,
	RunningTask,
	SubmissionRecord,
	TaskId,
	TaskRuntime,
} from "@earendil-works/pi-durable";
import {
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	InboxDoc,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { ApprovalDoc, ApprovalIndexDoc } from "../src/core/approval-store.ts";
import { runAskCancel } from "../src/core/ask-cancel.ts";
import { createBot, setBotConnectors } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { STOPPED_ENTRY_KIND } from "../src/core/stopped.ts";
import {
	ASK_CANCELLED_ENTRY_KIND,
	ASK_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_REPLY_TASK_KIND,
	AskWaitDoc,
	MAX_REVIVE_ATTEMPTS,
	PendingCancelDoc,
	type ReplyInput,
	type ReplyState,
	Team,
} from "../src/core/team.ts";
import { messageText } from "../src/core/text.ts";
import { userInput } from "../src/core/user-input.ts";
import { hasVaultGrant, vaultBotKey, vaultGrantsFile } from "../src/core/vault-grants.ts";
import { egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-ask-restart-"));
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

async function entriesOf(conversation: Conversation) {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined),
		ctx,
	);
	return [...page.items].reverse();
}

async function tasksOf(conversation: Conversation, kind: string) {
	const page = await conversation.commit(
		(tx) => tx.scanTasks({ conversationId: conversation.id, kind }, 100, undefined),
		ctx,
	);
	return page.items;
}

/** Build a `"team"` extension replacement whose delivery task always throws in `abort()` (for fault/cap tests). */
function failingTeamExtension(onAbort?: () => void) {
	const failingTask = defineTask<ReplyInput, ReplyState, null>({
		name: ASK_REPLY_TASK_KIND,
		version: 2,
		initial: () => ({ phase: "deliver" }),
		migrate: (input, checkpoint) => ({
			input: input as ReplyInput,
			checkpoint: checkpoint as ReplyState,
		}),
		phases: {
			deliver: async () => {
				throw new Error("boom in deliver");
			},
			await: async () => {
				throw new Error("boom in await");
			},
			cancelling: async () => {
				throw new Error("boom in cancelling");
			},
		},
		abort: async () => {
			onAbort?.();
			throw new Error("persistent cancel failure");
		},
	});
	return defineExtension({
		name: "team",
		tools: Team.tools,
		sections: Team.sections,
		tasks: [failingTask],
	});
}

test("openBotHarness calls team.revive() after connectors.restore() and harness.resume()", () => {
	const source = readFileSync(path.join(import.meta.dirname, "../src/core/harness.ts"), "utf8");
	const restoreIdx = source.indexOf("await connectors.restore();");
	const resumeIdx = source.indexOf("harness.resume();");
	const jobsReviveIdx = source.indexOf("await jobs.revive();");
	const teamReviveIdx = source.indexOf("await team.revive();");
	assert.ok(restoreIdx >= 0, "connectors.restore() present");
	assert.ok(resumeIdx > restoreIdx, "harness.resume() follows connectors.restore()");
	assert.ok(jobsReviveIdx > resumeIdx, "jobs.revive() follows harness.resume()");
	assert.ok(teamReviveIdx > resumeIdx, "team.revive() follows harness.resume()");
});

test("reopening after a Stop mark commit (before abortTask) aborts the target run, settles the ask, records pibot.ask-cancelled, and clears PendingCancelDoc", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 10, 0);

	const makeHoldExt = (onEnter: () => void, gate: Promise<void>, onAborted?: () => void) =>
		defineExtension({
			name: "test-restart-hold",
			tools: [
				defineTool({
					name: "hold",
					description: "Wait until released or aborted.",
					parameters: obj({}),
					replay: "safe",
					execute: async (_args, _api, context) => {
						onEnter();
						await new Promise<void>((resolve, reject) => {
							const abort = () => {
								onAborted?.();
								reject(new Error("aborted"));
							};
							if (context.abortSignal?.aborted) {
								abort();
								return;
							}
							context.abortSignal?.addEventListener("abort", abort, { once: true });
							void gate.then(resolve);
						});
						return { output: [{ type: "text" as const, text: "held" }] };
					},
				}),
			],
		});

	let release1!: () => void;
	const gate1 = new Promise<void>((resolve) => {
		release1 = resolve;
	});
	let enter1!: () => void;
	const entered1 = new Promise<void>((resolve) => {
		enter1 = resolve;
	});
	const step: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "work?" });
		if (text.includes("[from bot pi] work?")) return call("hold", {});
		return fauxAssistantMessage("ok");
	};

	// Stage a queued-and-admitted ask whose delivery task is `sleeping` in `phase: "await"`, then commit Stop's
	// mark BEFORE abortTask(T_deliver) runs and close. On reopen only `team.revive()` calling `abortTask` wakes
	// the sleeping delivery task.
	let releaseBusy!: () => void;
	const busyGate = new Promise<void>((resolve) => {
		releaseBusy = resolve;
	});
	let inBusy!: () => void;
	const busyEntered = new Promise<void>((resolve) => {
		inBusy = resolve;
	});
	const stepWithBusy: FauxResponseStep = async (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "busy") {
			inBusy();
			await busyGate;
			return fauxAssistantMessage("free");
		}
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "work?" });
		if (text.includes("[from bot pi] work?")) return call("hold", {});
		return fauxAssistantMessage("ok");
	};

	let askRequest = "";
	let workerId!: ConversationId;
	let deliverTaskId!: TaskId;
	const bot1 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [makeHoldExt(enter1, gate1)],
		responses: Array.from({ length: 20 }, () => stepWithBusy),
	});
	try {
		const { conversation: worker } = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId = worker.id;
		const busyTurn = await worker.submit({ type: "input", content: "busy" }, ctx);
		await busyEntered;

		await (await bot1.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		releaseBusy();
		await busyTurn.wait(ctx);
		await entered1;

		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		assert.equal(deliverTask.state.status, "sleeping", "T_deliver sleeps in await phase");
		deliverTaskId = deliverTask.id;
		const input = deliverTask.input as ReplyInput;
		askRequest = input.askRequest;

		// Stage crash right after Stop's mark commit, BEFORE abortTask(T_deliver) is called.
		await bot1.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot1.root.id, askRequest, askRequest)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askRequest] = {
				taskId: Number(deliverTaskId),
				asker: input.asker,
				target: input.target,
				askRequest,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
	} finally {
		releaseBusy();
		release1();
		await bot1.close();
	}

	let release2!: () => void;
	const gate2 = new Promise<void>((resolve) => {
		release2 = resolve;
	});
	const bot2 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [makeHoldExt(() => {}, gate2)],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		await bot2.harness.waitForTask(deliverTaskId, ctx);
		const worker2 = await bot2.harness.conversation(workerId, ctx);
		assert.ok(worker2);
		await worker2.waitForIdle(ctx);

		const askSub = await worker2.commit((tx) => tx.submissionByRequest(workerId, askRequest), ctx);
		assert.equal(askSub?.status, "unanswered");
		assert.equal(askSub?.reason, "aborted");

		const cancelled = (await entriesOf(bot2.root)).filter(
			(e) => e.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(cancelled.length, 1);
		assert.equal(
			(await entriesOf(bot2.root)).some((e) => e.kind === ASK_REPLY_ENTRY_KIND),
			false,
		);
		const waitDoc = await bot2.harness.snapshot(AskWaitDoc, bot2.root.id, askRequest, ctx);
		assert.equal(waitDoc?.cancelOutcome, "stopped");
		const pendingDoc = await bot2.harness.snapshot(PendingCancelDoc, ctx);
		assert.equal(pendingDoc?.asks[askRequest], undefined);
	} finally {
		release2();
		await bot2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reopening with a terminal delivery task and live unresumed target run restores connectors before any turn, aborts the target, and open() returns without waiting on it", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 10, 30);
	const server = await startFakeMcpServer();

	let release1!: () => void;
	const gate1 = new Promise<void>((resolve) => {
		release1 = resolve;
	});
	let enter1!: () => void;
	const entered1 = new Promise<void>((resolve) => {
		enter1 = resolve;
	});
	const holdExt1 = defineExtension({
		name: "test-d2-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					enter1();
					await new Promise<void>((resolve, reject) => {
						const abort = () => reject(new Error("aborted"));
						if (context.abortSignal?.aborted) {
							abort();
							return;
						}
						context.abortSignal?.addEventListener("abort", abort, { once: true });
						void gate1.then(resolve);
					});
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});
	const stepFn = (
		context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0],
	) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "d2 work?" });
		if (text.includes("[from bot pi] d2 work?")) return call("hold", {});
		return fauxAssistantMessage("ok");
	};
	const step: FauxResponseStep = stepFn;

	let askRequest = "";
	let workerId!: ConversationId;
	const faux1 = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	faux1.setResponses(Array.from({ length: 20 }, () => step));
	const models1 = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models1.setProvider(faux1.provider);
	const bot1 = await openBotHarness({
		models: models1,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => timers.now,
		setTimer: timers.setTimer,
		connectors: { servers: [{ name: "notes", url: server.url }] },
		extraExtensions: [holdExt1],
	});
	try {
		const { conversation: worker } = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId = worker.id;
		await setBotConnectors(bot1, "worker", [{ server: "notes", tools: { lookup: "read" } }]);
		await (await bot1.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await entered1;

		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const input = deliverTask.input as ReplyInput;
		askRequest = input.askRequest;

		// Force T_deliver to fault (terminal) while worker's run is still live, leaving PendingCancelDoc active.
		bot1.addExtension(failingTeamExtension());
		await bot1.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot1.root.id, askRequest, askRequest)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askRequest] = {
				taskId: Number(deliverTask.id),
				asker: input.asker,
				target: input.target,
				askRequest,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
		await bot1.harness.abortTask(deliverTask.id, ctx);
		const faulted = await bot1.harness.waitForTask(deliverTask.id, ctx);
		assert.equal(faulted.state.outcome.status, "faulted");
	} finally {
		release1();
		await bot1.close();
	}

	// On reopen: B's `hold` cannot exit until AFTER `openBotHarness()` returns (`openReturned`), proving
	// `open()` never awaits B's run; and `beforeResume` proves connectors are restored before any turn of B.
	let resolveOpenReturned!: () => void;
	const openReturned = new Promise<void>((resolve) => {
		resolveOpenReturned = resolve;
	});
	let fauxCallsBeforeResume = -1;
	let connectorReadyBeforeResume = false;
	let faux2Calls = 0;
	const holdExt2 = defineExtension({
		name: "test-d2-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold until open() returns, then honor abort.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					await openReturned;
					if (context.abortSignal?.aborted) throw new Error("aborted");
					await new Promise<void>((_resolve, reject) => {
						context.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
							once: true,
						});
					});
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});
	const faux2 = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	faux2.setResponses(
		Array.from({ length: 20 }, () => (context) => {
			faux2Calls += 1;
			return stepFn(context);
		}),
	);
	const models2 = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models2.setProvider(faux2.provider);
	const bot2 = await openBotHarness({
		models: models2,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => timers.now,
		setTimer: timers.setTimer,
		connectors: { servers: [{ name: "notes", url: server.url }] },
		extraExtensions: [holdExt2],
		beforeResume: async (opening) => {
			fauxCallsBeforeResume = faux2Calls;
			connectorReadyBeforeResume = opening.connectors
				.status("worker")
				.some((entry) => entry.server === "notes" && entry.state === "ready");
			const agent = await (await opening.harness.conversation(workerId, ctx))?.agent(ctx);
			assert.ok(
				agent?.tools.some((tool) => tool.name === "codemode"),
				"connector tools installed before any turn can run",
			);
		},
	});
	try {
		// openBotHarness() has already returned while `openReturned` has not resolved yet!
		resolveOpenReturned();
		assert.equal(
			fauxCallsBeforeResume,
			0,
			"zero turns ran before connectors.restore() and resume()",
		);
		assert.equal(connectorReadyBeforeResume, true, "connectors restored before any turn");

		const revivedEntry = (await bot2.harness.snapshot(PendingCancelDoc, ctx))?.asks[askRequest];
		if (revivedEntry) await bot2.harness.waitForTask(revivedEntry.taskId as TaskId, ctx);
		const worker2 = await bot2.harness.conversation(workerId, ctx);
		assert.ok(worker2);
		await worker2.waitForIdle(ctx);
		await bot2.harness.waitForIdle(ctx);

		const askSub = await worker2.commit((tx) => tx.submissionByRequest(workerId, askRequest), ctx);
		assert.equal(askSub?.status, "unanswered");
		assert.equal(askSub?.reason, "aborted");
		assert.equal(
			(await entriesOf(bot2.root)).filter((e) => e.kind === ASK_CANCELLED_ENTRY_KIND).length,
			1,
		);
		assert.equal((await bot2.harness.snapshot(PendingCancelDoc, ctx))?.asks[askRequest], undefined);
	} finally {
		resolveOpenReturned();
		await bot2.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reopening after step cards cancelled cards but before grants dropped and retry withdrawn drops the grant, withdraws the retry, and spares an untagged pending card", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 11, 0);

	const makeHoldExt = (onEnter: () => void, gate: Promise<void>) =>
		defineExtension({
			name: "test-d3-hold",
			tools: [
				defineTool({
					name: "hold",
					description: "Hold.",
					parameters: obj({}),
					replay: "safe",
					execute: async (_args, _api, context) => {
						onEnter();
						await new Promise<void>((resolve, reject) => {
							const abort = () => reject(new Error("aborted"));
							if (context.abortSignal?.aborted) {
								abort();
								return;
							}
							context.abortSignal?.addEventListener("abort", abort, { once: true });
							void gate.then(resolve);
						});
						return { output: [{ type: "text" as const, text: "held" }] };
					},
				}),
			],
		});

	let release1!: () => void;
	const gate1 = new Promise<void>((resolve) => {
		release1 = resolve;
	});
	let enter1!: () => void;
	const entered1 = new Promise<void>((resolve) => {
		enter1 = resolve;
	});
	let workerTurn = 0;
	const step: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "d3 work?" });
		if (last?.role === "toolResult" && text.includes("Asked worker")) {
			return fauxAssistantMessage("asked");
		}
		if (text.includes("[from bot pi] d3 work?")) {
			workerTurn = 1;
			logEgressAttempts(
				dir,
				"worker",
				[
					{ method: "POST", path: "/ask-1" },
					{ method: "POST", path: "/ask-2" },
				],
				timers.now,
			);
			return call("bash", { command: "curl -X POST http://site.test/ask-1" });
		}
		if (last?.role === "toolResult" && workerTurn === 1) {
			workerTurn = 2;
			return call("hold", {});
		}
		return fauxAssistantMessage("ok");
	};

	let ownerCardId = "";
	let card1Id = "";
	let card2Id = "";
	let askRequest = "";
	let workerId!: ConversationId;
	let deliverTaskId!: TaskId;

	const bot1 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [makeHoldExt(enter1, gate1)],
	});
	try {
		const { conversation: worker } = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId = worker.id;

		// Untagged owner pending card.
		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/owner" }], timers.now);
		bot1.faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/owner" }),
			fauxAssistantMessage("wait owner"),
		]);
		await (
			await worker.submit({ type: "input", ...(await userInput(bot1, "owner", "worker")) }, ctx)
		).wait(ctx);
		const ownerCard = (await bot1.approvals.list(workerId))[0];
		assert.ok(ownerCard);
		ownerCardId = ownerCard.id;

		bot1.faux.setResponses(Array.from({ length: 20 }, () => step));
		await (await bot1.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await entered1;

		const allCards = await bot1.approvals.list(workerId);
		assert.equal(allCards.length, 3);
		const c1 = allCards[1];
		const c2 = allCards[2];
		assert.ok(c1 && c2 && c1.askRequest);
		card1Id = c1.id;
		card2Id = c2.id;
		askRequest = c1.askRequest;

		// Allow c1 (writes grant to disk + queues approve:c1), then simulate crash right after step `cards`
		// cancelled c2 in SQLite, BEFORE grants were dropped and retry was withdrawn.
		await bot1.approvals.decide("worker", workerId, card1Id, "allow");
		assert.equal(readGrants(egressDirFor(dir, "worker")).length, 1);

		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		deliverTaskId = deliverTask.id;
		const input = deliverTask.input as ReplyInput;
		await bot1.harness.commit(async (tx) => {
			await bot1.approvals.cancelForAsk(tx, workerId, askRequest);
			(await tx.doc(AskWaitDoc, bot1.root.id, askRequest, askRequest)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askRequest] = {
				taskId: Number(deliverTaskId),
				asker: input.asker,
				target: input.target,
				askRequest,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
		assert.equal((await bot1.approvals.get(workerId, card2Id))?.status, "cancelled");
		assert.equal(
			readGrants(egressDirFor(dir, "worker")).length,
			1,
			"grant still on disk pre-crash",
		);
	} finally {
		release1();
		await bot1.close();
	}

	let release2!: () => void;
	const gate2 = new Promise<void>((resolve) => {
		release2 = resolve;
	});
	const bot2 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [makeHoldExt(() => {}, gate2)],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		await bot2.harness.waitForTask(deliverTaskId, ctx);
		const worker2 = await bot2.harness.conversation(workerId, ctx);
		assert.ok(worker2);
		await worker2.waitForIdle(ctx);

		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), [], "grant dropped after reopen");
		const retryAfter = await worker2.commit(
			(tx) => tx.submissionByRequest(workerId, `approve:${card1Id}`),
			ctx,
		);
		assert.equal(retryAfter?.status, "unanswered");
		assert.equal(retryAfter?.reason, "aborted");
		assert.equal((await bot2.approvals.get(workerId, card2Id))?.status, "cancelled");
		assert.equal(
			(await bot2.approvals.get(workerId, ownerCardId))?.status,
			"pending",
			"untagged pending owner card stays pending",
		);
		assert.equal(
			(await entriesOf(bot2.root)).filter((e) => e.kind === ASK_CANCELLED_ENTRY_KIND).length,
			1,
		);
	} finally {
		release2();
		await bot2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("handover from G1 to G2 followed by mid-cancel crash writes exactly one pibot.stopped on reopen; already-done with a newer owner turn spares the newer turn", {
	timeout: 30000,
}, async () => {
	// Part 1: G1 -> G2 handover + mid-cancel crash -> single pibot.stopped.
	const dir1 = tempDir();
	const timers1 = new FakeTimers();
	timers1.now = Date.UTC(2026, 10, 26, 12, 0);

	const makeTools = (onHold: () => void, gate: Promise<void>) =>
		defineExtension({
			name: "test-d4-tools",
			tools: [
				defineTool({
					name: "ping",
					description: "Finish round 1 so GenerationTask hands over to G2.",
					parameters: obj({}),
					replay: "safe",
					execute: async () => ({ output: [{ type: "text" as const, text: "pong" }] }),
				}),
				defineTool({
					name: "hold",
					description: "Hold G2.",
					parameters: obj({}),
					replay: "safe",
					execute: async (_args, _api, context) => {
						onHold();
						await new Promise<void>((resolve, reject) => {
							const abort = () => reject(new Error("aborted"));
							if (context.abortSignal?.aborted) {
								abort();
								return;
							}
							context.abortSignal?.addEventListener("abort", abort, { once: true });
							void gate.then(resolve);
						});
						return { output: [{ type: "text" as const, text: "held" }] };
					},
				}),
			],
		});

	let releaseA!: () => void;
	const gateA = new Promise<void>((resolve) => {
		releaseA = resolve;
	});
	let inHoldA!: () => void;
	const heldA = new Promise<void>((resolve) => {
		inHoldA = resolve;
	});
	const stepHandover: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "handover?" });
		if (last?.role === "toolResult" && text.includes("Asked worker")) {
			return fauxAssistantMessage("asked");
		}
		if (text.includes("[from bot pi] handover?")) return call("ping", {});
		if (last?.role === "toolResult" && text === "pong") return call("hold", {});
		return fauxAssistantMessage("ok");
	};

	let askReq1 = "";
	let workerId1!: ConversationId;
	let deliverId1!: TaskId;
	const botA = await openFauxBot(dir1, {
		now: () => timers1.now,
		setTimer: timers1.setTimer,
		extensions: [makeTools(inHoldA, gateA)],
		responses: Array.from({ length: 20 }, () => stepHandover),
	});
	try {
		const { conversation: worker } = await createBot(botA.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId1 = worker.id;
		await (await botA.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await heldA;

		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		deliverId1 = deliverTask.id;
		const input = deliverTask.input as ReplyInput;
		askReq1 = input.askRequest;

		// Verify G1 -> G2 handover happened (turns >= 1).
		const live = await botA.harness.snapshot(LiveDoc, workerId1, ctx);
		assert.ok((live?.run?.turns ?? 0) >= 1, "worker handed over to G2");

		// Simulate mid-cancel crash: abort G2, mark `stoppedWritten` + PendingCancelDoc? No, abort G2 via
		// `abortTask`? Even simpler: commit Stop mark, let `stopBackground` run? Wait: to test mid-cancel crash
		// across reopen, close right after Stop mark so reopen aborts G2, then reopen AGAIN with a recreated
		// PendingCancelDoc entry to prove `stoppedWritten` prevents a second `pibot.stopped`!
		await botA.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, botA.root.id, askReq1, askReq1)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askReq1] = {
				taskId: Number(deliverId1),
				asker: input.asker,
				target: input.target,
				askRequest: askReq1,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
	} finally {
		releaseA();
		await botA.close();
	}

	let releaseB!: () => void;
	const gateB = new Promise<void>((resolve) => {
		releaseB = resolve;
	});
	const botB = await openFauxBot(dir1, {
		now: () => timers1.now,
		setTimer: timers1.setTimer,
		extensions: [makeTools(() => {}, gateB)],
		responses: Array.from({ length: 20 }, () => stepHandover),
	});
	try {
		await botB.harness.waitForTask(deliverId1, ctx);
		const workerB = await botB.harness.conversation(workerId1, ctx);
		assert.ok(workerB);
		await workerB.waitForIdle(ctx);
		assert.equal(
			(await entriesOf(workerB)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length,
			1,
			"exactly one pibot.stopped written on B",
		);

		// Simulate a second mid-cancel crash where `stoppedWritten` was already persisted before `finalize`:
		// reopen again with PendingCancelDoc still pointing at the faulted task -> still only 1 pibot.stopped!
		await botB.harness.commit(async (tx) => {
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askReq1] = {
				taskId: Number(deliverId1),
				asker: Number(botB.root.id),
				target: Number(workerId1),
				askRequest: askReq1,
				from: "worker",
				question: "handover?",
				attempts: 0,
			};
		}, ctx);
	} finally {
		releaseB();
		await botB.close();
	}

	const botC = await openFauxBot(dir1, {
		now: () => timers1.now,
		setTimer: timers1.setTimer,
		extensions: [makeTools(() => {}, Promise.resolve())],
	});
	try {
		await botC.harness.waitForIdle(ctx);
		const workerC = await botC.harness.conversation(workerId1, ctx);
		assert.ok(workerC);
		assert.equal(
			(await entriesOf(workerC)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length,
			1,
			"still exactly one pibot.stopped after repeated cancel reopen",
		);
	} finally {
		await botC.close();
		rmSync(dir1, { recursive: true, force: true });
	}

	// Part 2: B finished the ask and owner started U_new (`G_new`); Stop mark + reopen leaves G_new untouched.
	const dir2 = tempDir();
	const timers2 = new FakeTimers();
	timers2.now = Date.UTC(2026, 10, 26, 12, 30);
	let releaseNew1!: () => void;
	const newGate1 = new Promise<void>((resolve) => {
		releaseNew1 = resolve;
	});
	let inNew1!: () => void;
	const enteredNew1 = new Promise<void>((resolve) => {
		inNew1 = resolve;
	});
	const holdNew1 = makeTools(inNew1, newGate1);
	const stepDoneAndNew: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult" && text === "held")
			return fauxAssistantMessage("newer turn ok");
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "quick" });
		if (text.includes("[from bot pi] quick")) return fauxAssistantMessage("done fast");
		if (text.includes("owner new turn")) return call("hold", {});
		return fauxAssistantMessage("ok");
	};

	let askReq2 = "";
	let workerId2!: ConversationId;
	let newSubId!: number;
	const bot2a = await openFauxBot(dir2, {
		now: () => timers2.now,
		setTimer: timers2.setTimer,
		extensions: [holdNew1],
		responses: Array.from({ length: 20 }, () => stepDoneAndNew),
	});
	try {
		const { conversation: worker } = await createBot(bot2a.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId2 = worker.id;
		await (await bot2a.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await worker.waitForIdle(ctx);
		await bot2a.root.waitForIdle(ctx);

		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const input = deliverTask.input as ReplyInput;
		askReq2 = input.askRequest;

		// Start owner's newer turn `G_new` (held on `hold`) and stage Stop mark + PendingCancelDoc while
		// `deliverTask` is terminal/pending for `askReq2` (simulating Stop landing right as S_ask finished).
		const subNew = await worker.submit(
			{ type: "input", ...(await userInput(bot2a, "owner new turn", "worker")) },
			ctx,
		);
		newSubId = Number(subNew.id);
		await enteredNew1;

		await bot2a.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot2a.root.id, askReq2, askReq2)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askReq2] = {
				taskId: Number(deliverTask.id),
				asker: input.asker,
				target: input.target,
				askRequest: askReq2,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
	} finally {
		releaseNew1();
		await bot2a.close();
	}

	let releaseNew2!: () => void;
	const newGate2 = new Promise<void>((resolve) => {
		releaseNew2 = resolve;
	});
	const bot2b = await openFauxBot(dir2, {
		now: () => timers2.now,
		setTimer: timers2.setTimer,
		extensions: [makeTools(() => {}, newGate2)],
		responses: Array.from({ length: 20 }, () => stepDoneAndNew),
	});
	try {
		releaseNew2();
		const worker2b = await bot2b.harness.conversation(workerId2, ctx);
		assert.ok(worker2b);
		const reacquired = await bot2b.harness.submission(newSubId as never, ctx);
		assert.ok(reacquired);
		const settledNew = await reacquired.wait(ctx);
		assert.equal(settledNew.status, "done", "newer owner turn finishes untouched");
		await bot2b.harness.waitForIdle(ctx);

		const wait2 = await bot2b.harness.snapshot(AskWaitDoc, bot2b.root.id, askReq2, ctx);
		assert.equal(wait2?.cancelOutcome, "already-done");
		assert.equal(
			(await entriesOf(worker2b)).some((e) => e.kind === STOPPED_ENTRY_KIND),
			false,
		);
	} finally {
		releaseNew2();
		await bot2b.close();
		rmSync(dir2, { recursive: true, force: true });
	}
});

test("revive stops after MAX_REVIVE_ATTEMPTS on persistent failure, marks not-stopped, drops one-shot grants, clears the entry, and keeps remembered vault grants; a working cancel clears on attempt 1", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 13, 0);

	let releaseHold!: () => void;
	const holdGate = new Promise<void>((resolve) => {
		releaseHold = resolve;
	});
	let inHold!: () => void;
	const holdEntered = new Promise<void>((resolve) => {
		inHold = resolve;
	});
	const holdExt = defineExtension({
		name: "test-d5-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					inHold();
					await new Promise<void>((resolve, reject) => {
						const abort = () => reject(new Error("aborted"));
						if (context.abortSignal?.aborted) {
							abort();
							return;
						}
						context.abortSignal?.addEventListener("abort", abort, { once: true });
						void holdGate.then(resolve);
					});
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});

	let workerTurn = 0;
	const step: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "cap?" });
		if (last?.role === "toolResult" && text.includes("Asked worker")) {
			return fauxAssistantMessage("asked");
		}
		if (text.includes("[from bot pi] cap?")) {
			workerTurn = 1;
			logEgressAttempts(
				dir,
				"worker",
				[
					{ method: "POST", path: "/cap-allowed" },
					{ method: "POST", path: "/cap-pending" },
				],
				timers.now,
			);
			return call("bash", { command: "curl -X POST http://site.test/cap-allowed" });
		}
		if (last?.role === "toolResult" && workerTurn === 1) {
			workerTurn = 2;
			return call("hold", {});
		}
		return fauxAssistantMessage("ok");
	};

	let askRequest = "";
	let workerId!: ConversationId;
	let cardPendingId = "";
	let loginId = "";
	let workerRecord!: Awaited<ReturnType<typeof createBot>>["bot"];

	const bot1 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		const created = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerRecord = created.bot;
		workerId = created.conversation.id;

		// Remembered vault login grant (D1): must survive even when revive exhausts attempts and drops grants.
		const login = await bot1.vault.addLogin({
			websites: ["shop.example.com"],
			username: "user@example.com",
			password: `dummy-${randomBytes(8).toString("hex")}`,
		});
		loginId = login.id;
		const { addVaultGrant } = await import("../src/core/vault-grants.ts");
		addVaultGrant(vaultGrantsFile(dir), {
			bot: vaultBotKey(workerRecord),
			item: loginId,
			approval: "a-login",
			at: timers.now,
		});

		await (await bot1.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await holdEntered;
		const cards = await bot1.approvals.list(workerId);
		assert.equal(cards.length, 2);
		const c1 = cards[0];
		const c2 = cards[1];
		assert.ok(c1 && c2 && c1.askRequest);
		askRequest = c1.askRequest;
		cardPendingId = c2.id;
		await bot1.approvals.decide("worker", workerId, c1.id, "allow");
		assert.equal(readGrants(egressDirFor(dir, "worker")).length, 1);

		const [deliverTask] = await tasksOf(created.conversation, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const input = deliverTask.input as ReplyInput;

		bot1.addExtension(failingTeamExtension());
		await bot1.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot1.root.id, askRequest, askRequest)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askRequest] = {
				taskId: Number(deliverTask.id),
				asker: input.asker,
				target: input.target,
				askRequest,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
		await bot1.harness.abortTask(deliverTask.id, ctx);
		await bot1.harness.waitForTask(deliverTask.id, ctx);
	} finally {
		releaseHold();
		await bot1.close();
	}

	// Reopens 1..3: each creates a recovery task whose abort throws and faults; attempts increments 1 -> 2 -> 3.
	for (let expectedAttempt = 1; expectedAttempt <= MAX_REVIVE_ATTEMPTS; expectedAttempt++) {
		const botN = await openFauxBot(dir, {
			now: () => timers.now,
			setTimer: timers.setTimer,
			extensions: [holdExt],
			beforeResume: (opening) => {
				opening.addExtension(failingTeamExtension());
			},
			responses: Array.from({ length: 10 }, () => step),
		});
		try {
			const pending = await botN.harness.snapshot(PendingCancelDoc, ctx);
			const entry = pending?.asks[askRequest];
			assert.ok(entry, `entry still present at attempt ${expectedAttempt}`);
			assert.equal(entry.attempts, expectedAttempt);
			const faulted = await botN.harness.waitForTask(entry.taskId as TaskId, ctx);
			assert.equal(faulted.state.outcome.status, "faulted");
		} finally {
			await botN.close();
		}
	}

	// Reopen 4: past MAX_REVIVE_ATTEMPTS -> deletes entry, sets not-stopped, cancels pending card, drops one-shot grants,
	// keeps remembered vault login grant, and open() returns cleanly.
	const botCap = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
		beforeResume: (opening) => {
			opening.addExtension(failingTeamExtension());
		},
		responses: Array.from({ length: 10 }, () => step),
	});
	try {
		assert.equal(
			(await botCap.harness.snapshot(PendingCancelDoc, ctx))?.asks[askRequest],
			undefined,
		);
		assert.equal(
			(await botCap.harness.snapshot(AskWaitDoc, botCap.root.id, askRequest, ctx))?.cancelOutcome,
			"not-stopped",
		);
		assert.equal((await botCap.approvals.get(workerId, cardPendingId))?.status, "cancelled");
		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), [], "one-shot grants dropped at cap");
		assert.equal(
			hasVaultGrant(vaultGrantsFile(dir), vaultBotKey(workerRecord), loginId),
			true,
			"remembered vault login grant stays at cap",
		);
	} finally {
		await botCap.close();
		rmSync(dir, { recursive: true, force: true });
	}

	// Part 2: with a working cancel implementation, attempt 1 succeeds and clears PendingCancelDoc.
	const dirOk = tempDir();
	const timersOk = new FakeTimers();
	timersOk.now = Date.UTC(2026, 10, 26, 13, 30);
	let releaseOk1!: () => void;
	const okGate1 = new Promise<void>((resolve) => {
		releaseOk1 = resolve;
	});
	let inOk1!: () => void;
	const enteredOk1 = new Promise<void>((resolve) => {
		inOk1 = resolve;
	});
	const okHold = (onEnter: () => void, gate: Promise<void>) =>
		defineExtension({
			name: "test-d5-ok-hold",
			tools: [
				defineTool({
					name: "hold",
					description: "Hold.",
					parameters: obj({}),
					replay: "safe",
					execute: async (_args, _api, context) => {
						onEnter();
						await new Promise<void>((resolve, reject) => {
							const abort = () => reject(new Error("aborted"));
							if (context.abortSignal?.aborted) {
								abort();
								return;
							}
							context.abortSignal?.addEventListener("abort", abort, { once: true });
							void gate.then(resolve);
						});
						return { output: [{ type: "text" as const, text: "held" }] };
					},
				}),
			],
		});
	const okStep: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "work?" });
		if (text.includes("[from bot pi] work?")) return call("hold", {});
		return fauxAssistantMessage("ok");
	};
	let okAskReq = "";
	let okWorkerId!: ConversationId;
	const botOk1 = await openFauxBot(dirOk, {
		now: () => timersOk.now,
		setTimer: timersOk.setTimer,
		extensions: [okHold(inOk1, okGate1)],
		responses: Array.from({ length: 20 }, () => okStep),
	});
	try {
		const { conversation: worker } = await createBot(botOk1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		okWorkerId = worker.id;
		await (await botOk1.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await enteredOk1;
		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const input = deliverTask.input as ReplyInput;
		okAskReq = input.askRequest;

		botOk1.addExtension(failingTeamExtension());
		await botOk1.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, botOk1.root.id, okAskReq, okAskReq)).cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[okAskReq] = {
				taskId: Number(deliverTask.id),
				asker: input.asker,
				target: input.target,
				askRequest: okAskReq,
				from: input.from,
				question: input.question,
				attempts: 0,
			};
		}, ctx);
		await botOk1.harness.abortTask(deliverTask.id, ctx);
		await botOk1.harness.waitForTask(deliverTask.id, ctx);
	} finally {
		releaseOk1();
		await botOk1.close();
	}

	const botOk2 = await openFauxBot(dirOk, {
		now: () => timersOk.now,
		setTimer: timersOk.setTimer,
		extensions: [okHold(() => {}, Promise.resolve())],
		responses: Array.from({ length: 20 }, () => okStep),
	});
	try {
		const revivedEntry = (await botOk2.harness.snapshot(PendingCancelDoc, ctx))?.asks[okAskReq];
		if (revivedEntry) await botOk2.harness.waitForTask(revivedEntry.taskId as TaskId, ctx);
		const worker2 = await botOk2.harness.conversation(okWorkerId, ctx);
		assert.ok(worker2);
		await botOk2.harness.waitForIdle(ctx);
		await worker2.waitForIdle(ctx);
		assert.equal((await botOk2.harness.snapshot(PendingCancelDoc, ctx))?.asks[okAskReq], undefined);
		assert.equal(
			(await botOk2.harness.snapshot(AskWaitDoc, botOk2.root.id, okAskReq, ctx))?.cancelOutcome,
			"stopped",
		);
	} finally {
		await botOk2.close();
		rmSync(dirOk, { recursive: true, force: true });
	}
});

test("a live version 1 pibot.ask-reply-deliver task in phase deliver migrates to version 2 on reopen and delivers the reply", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 14, 0);

	let release1!: () => void;
	const gate1 = new Promise<void>((resolve) => {
		release1 = resolve;
	});
	let enter1!: () => void;
	const entered1 = new Promise<void>((resolve) => {
		enter1 = resolve;
	});
	const holdExt = (onEnter: () => void, gate: Promise<void>) =>
		defineExtension({
			name: "test-d6-hold",
			tools: [
				defineTool({
					name: "hold",
					description: "Hold.",
					parameters: obj({}),
					replay: "safe",
					execute: async (_args, _api, context) => {
						onEnter();
						await new Promise<void>((resolve, reject) => {
							const abort = () => reject(new Error("aborted"));
							if (context.abortSignal?.aborted) {
								abort();
								return;
							}
							context.abortSignal?.addEventListener("abort", abort, { once: true });
							void gate.then(resolve);
						});
						return { output: [{ type: "text" as const, text: "ready" }] };
					},
				}),
			],
		});

	// Version 1 delivery task matching pre-Stop stored shape ({ phase: "deliver" }).
	const v1Task = defineTask<ReplyInput, { phase: "deliver" }, null>({
		name: ASK_REPLY_TASK_KIND,
		version: 1,
		initial: () => ({ phase: "deliver" }),
		phases: {
			deliver: async (_task, runtime, context) => {
				// Sleep cleanly on the durable clock so the v1 task stays live on disk across close().
				await runtime.sleepUntil(runtime.now() + 60_000, { phase: "deliver" }, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
	const v1Team = defineExtension({
		name: "team",
		tools: Team.tools,
		sections: Team.sections,
		tasks: [v1Task],
	});

	const step: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult" && text === "ready") return fauxAssistantMessage("v1 answer");
		if (last?.role === "toolResult") return fauxAssistantMessage("asked");
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "v1?" });
		if (text.includes("[from bot pi] v1?")) return call("hold", {});
		return fauxAssistantMessage("ok");
	};

	let deliverId!: TaskId;
	let workerId!: ConversationId;
	const bot1 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt(enter1, gate1)],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		const { conversation: worker } = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId = worker.id;
		bot1.addExtension(v1Team);

		// Create a placed ask and a live v1 delivery task in phase `deliver` directly via the v1 definition.
		const askRequest = "ask:v1-upgrade";
		await bot1.harness.commit(async (tx) => {
			await worker.admit(tx, {
				type: "input",
				content: "[from bot pi] v1?",
				entry: {
					kind: ASK_ENTRY_KIND,
					data: { from: "pi", question: "v1?", hops: 1, chain: "s1", asker: Number(bot1.root.id) },
				},
				requestId: askRequest,
			});
			deliverId = await tx.createTask(
				v1Task,
				{
					target: Number(workerId),
					asker: Number(bot1.root.id),
					from: "worker",
					question: "v1?",
					askerSlug: "pi",
					hops: 1,
					chain: "s1",
					askRequest,
				},
				{ ownership: { kind: "conversation" }, conversationId: workerId, background: true },
			);
		}, ctx);
		await entered1;
		const before = await bot1.harness.getTask(deliverId, ctx);
		assert.equal(before?.version, 1);
		assert.equal(
			(before?.state as { checkpoint?: { phase?: string } } | undefined)?.checkpoint?.phase,
			"deliver",
		);
	} finally {
		release1();
		await bot1.close();
	}

	// Reopen under version 2: v1 task migrates cleanly and delivers the reply.
	let release2!: () => void;
	const gate2 = new Promise<void>((resolve) => {
		release2 = resolve;
	});
	const bot2 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt(() => {}, gate2)],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		release2();
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		await timers.advance(60_000);
		await timers.advance(0);
		const settled = await bot2.harness.waitForTask(deliverId, ctx);
		assert.equal(settled.version, 2, "migrated to version 2");
		assert.equal(settled.state.outcome.status, "completed");
		await bot2.harness.waitForIdle(ctx);

		const replies = (await entriesOf(bot2.root)).filter((e) => e.kind === ASK_REPLY_ENTRY_KIND);
		assert.equal(replies.length, 1);
		assert.match(messageText(replies[0]?.model?.[0]), /v1 answer/);
	} finally {
		release2();
		await bot2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("on reopen with a placed ask and an absent LiveDoc.run, abort-run waits across the mismatch window for the run to appear rather than spinning to not-stopped", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 15, 0);

	const askRequest = "ask:absent-run-reopen";
	let workerId!: ConversationId;
	let oldDeliverId!: TaskId;
	const bot1 = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId = worker.id;
		bot1.addExtension(failingTeamExtension());
		oldDeliverId = await bot1.harness.commit(async (tx) => {
			await tx.createSubmission({
				conversationId: workerId,
				type: "input",
				status: "placed",
				entry: (
					await tx.appendEntry(workerId, {
						kind: ASK_ENTRY_KIND,
						data: {
							from: "pi",
							question: "late run?",
							hops: 1,
							chain: "c1",
							asker: Number(bot1.root.id),
						},
					})
				).id,
				requestId: askRequest,
			});
			(await tx.doc(AskWaitDoc, bot1.root.id, askRequest, askRequest)).cancelRequested = true;
			const deliverDef = Team.tasks?.find((t) => t.definition.name === ASK_REPLY_TASK_KIND);
			assert.ok(deliverDef);
			const tId = await tx.createTask(
				deliverDef as never,
				{
					target: Number(workerId),
					asker: Number(bot1.root.id),
					from: "worker",
					question: "late run?",
					askerSlug: "pi",
					hops: 1,
					chain: "c1",
					askRequest,
				},
				{ ownership: { kind: "conversation" }, conversationId: workerId, background: true },
			);
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askRequest] = {
				taskId: Number(tId),
				asker: Number(bot1.root.id),
				target: Number(workerId),
				askRequest,
				from: "worker",
				question: "late run?",
				attempts: 0,
			};
			return tId;
		}, ctx);
		await bot1.harness.abortTask(oldDeliverId, ctx);
		await bot1.harness.waitForTask(oldDeliverId, ctx);
	} finally {
		await bot1.close();
	}

	// Reopen: `LiveDoc.run` is still absent when `revive()` triggers abort-run. Verify it waits via FakeTimers
	// across the mismatch window (500ms+ without immediately failing to `not-stopped`), and wakes when the run appears.
	const holdExt = defineExtension({
		name: "test-d7-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					await new Promise<void>((_resolve, reject) => {
						const abort = () => reject(new Error("aborted"));
						if (context.abortSignal?.aborted) {
							abort();
							return;
						}
						context.abortSignal?.addEventListener("abort", abort, { once: true });
					});
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});
	const bot2 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
		responses: [call("hold", {}), fauxAssistantMessage("ok")],
	});
	try {
		const pendingAfterOpen = await bot2.harness.snapshot(PendingCancelDoc, ctx);
		const revivedEntry = pendingAfterOpen?.asks[askRequest];
		assert.ok(revivedEntry, "revive respawned delivery task");
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));

		// Even after 1,500 ms (more than B1's old 500 ms cap), abort-run is still waiting cleanly for LiveDoc.run!
		await timers.advance(500);
		await timers.advance(500);
		await timers.advance(500);
		assert.equal(
			(await bot2.harness.snapshot(AskWaitDoc, bot2.root.id, askRequest, ctx))?.cancelOutcome,
			undefined,
			"still waiting cleanly past old 500ms budget while run is absent",
		);
		assert.ok(timers.pending > 0, "waiting via FakeTimers without spinning");

		// Now the target's real generation run appears holding the placed ask -> watchDoc wakes abort-run and aborts it!
		await bot2.harness.commit(async (tx) => {
			const sub = await tx.submissionByRequest(workerId, askRequest);
			assert.ok(sub);
			const genId = await tx.createTask(
				GenerationTask,
				{},
				{ ownership: { kind: "conversation" }, conversationId: workerId },
			);
			const live = await tx.doc(LiveDoc, workerId);
			live.run = { taskId: genId, inputs: [sub.id], turns: 0, first: sub.entry };
		}, ctx);
		await timers.advance(500);
		await bot2.harness.waitForTask(revivedEntry.taskId as TaskId, ctx);
		await bot2.harness.waitForIdle(ctx);

		const subAfter = await (await bot2.harness.conversation(workerId, ctx))?.commit(
			(tx) => tx.submissionByRequest(workerId, askRequest),
			ctx,
		);
		assert.equal(subAfter?.status, "unanswered");
		assert.equal(subAfter?.reason, "aborted");
		assert.equal(
			(await bot2.harness.snapshot(AskWaitDoc, bot2.root.id, askRequest, ctx))?.cancelOutcome,
			"stopped",
		);
	} finally {
		await bot2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("abort-run bounds queued withdrawal loops and reports not-stopped when a harness double's abortSubmission leaves the ask queued", async () => {
	let abortSubmissionCalls = 0;
	let queuedTaskEnded = false;
	const queuedSub: SubmissionRecord = {
		id: 42 as unknown as SubmissionRecord["id"],
		conversationId: 2 as unknown as ConversationId,
		type: "input",
		status: "queued",
		requestId: "ask:stuck-queued",
	};
	const waitState: { cancelRequested?: boolean; cancelOutcome?: string } = {
		cancelRequested: true,
	};
	const pendingState: { asks: Record<string, unknown> } = { asks: { "ask:stuck-queued": {} } };

	const fakeHarness = {
		async snapshot() {
			return undefined;
		},
		async abortSubmission() {
			abortSubmissionCalls += 1;
			return "aborted" as const; // intentionally leaves `queuedSub.status === "queued"`
		},
		async abortTask() {
			return "terminal" as const;
		},
		async waitForTask() {
			throw new Error("should not waitForTask");
		},
	} as unknown as Harness;

	let committedTerminal = false;
	const fakeRuntime = {
		now: () => 1000,
		async conversation(id: ConversationId) {
			return {
				id,
				async admit() {
					return 99 as never;
				},
			};
		},
		async commit(
			fn: (tx: unknown) => Promise<{ status: string; outcome?: { status: string } } | undefined>,
		) {
			const tx = {
				async submissionByRequest(_conv: unknown, req: string) {
					return req === "ask:stuck-queued" ? queuedSub : undefined;
				},
				async scanEntries() {
					return { items: [], next: undefined };
				},
				async doc(token: { definition: { kind: string } }) {
					if (token.definition.kind === ApprovalIndexDoc.definition.kind) return { ids: [] };
					if (token.definition.kind === ApprovalDoc.definition.kind) return { host: "" };
					if (token.definition.kind === LiveDoc.definition.kind) return {};
					if (token.definition.kind === InboxDoc.definition.kind) return { items: [] };
					if (token.definition.kind === AskWaitDoc.definition.kind) return waitState;
					if (token.definition.kind === PendingCancelDoc.definition.kind) return pendingState;
					return {};
				},
			};
			const next = await fn(tx);
			if (next?.status === "terminal") {
				committedTerminal = true;
				queuedTaskEnded = true;
			}
		},
	} as unknown as TaskRuntime<ReplyInput, ReplyState, null, object>;

	const task = {
		id: 7 as TaskId<null>,
		conversationId: 2 as unknown as ConversationId,
		kind: ASK_REPLY_TASK_KIND,
		version: 2,
		input: {
			target: 2,
			asker: 1,
			from: "worker",
			question: "stuck?",
			askerSlug: "pi",
			hops: 1,
			chain: "s1",
			askRequest: "ask:stuck-queued",
		},
		background: true,
		abortRequested: true,
		state: { status: "running", checkpoint: { phase: "cancelling", step: "cards" } },
	} as unknown as RunningTask<ReplyInput, ReplyState, null>;

	await runAskCancel(
		task,
		fakeRuntime,
		ctx,
		{ step: "cards" },
		{
			AskWaitDoc,
			PendingCancelDoc,
			releaseQuestion: async () => false,
			cancelApprovalsForAsk: async () => ({ cancelled: [], revoke: [] }),
			dropApprovalGrants: () => {},
			getHarness: () => fakeHarness,
		},
	);

	assert.equal(committedTerminal && queuedTaskEnded, true, "abort-run terminated cleanly");
	assert.ok(
		abortSubmissionCalls >= 1 && abortSubmissionCalls <= 10,
		`bounded calls: ${abortSubmissionCalls}`,
	);
	assert.equal(waitState.cancelOutcome, "not-stopped");
	assert.equal(pendingState.asks["ask:stuck-queued"], undefined);
});

test("reopening after an approve: retry run was aborted (and original ask had settled done) recovers with outcome stopped and one pibot.stopped", {
	timeout: 30000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 16, 0);

	let releaseHold!: () => void;
	const holdGate = new Promise<void>((resolve) => {
		releaseHold = resolve;
	});
	let inHold!: () => void;
	const holdEntered = new Promise<void>((resolve) => {
		inHold = resolve;
	});
	const holdExt = defineExtension({
		name: "test-g2-restart-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold retry.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					inHold();
					await new Promise<void>((resolve, reject) => {
						const abort = () => reject(new Error("aborted"));
						if (context.abortSignal?.aborted) {
							abort();
							return;
						}
						context.abortSignal?.addEventListener("abort", abort, { once: true });
						void holdGate.then(resolve);
					});
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});

	const step: FauxResponseStep = (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "g2 crash?" });
		if (last?.role === "toolResult" && text.includes("Asked worker")) {
			return fauxAssistantMessage("asked");
		}
		if (text.includes("[from bot pi] g2 crash?")) {
			logEgressAttempts(dir, "worker", [{ method: "POST", path: "/g2-crash" }], timers.now);
			return call("bash", { command: "curl -X POST http://site.test/g2-crash" });
		}
		if (last?.role === "toolResult") {
			return fauxAssistantMessage("need approval");
		}
		if (text.includes("The user allowed exactly one")) {
			return call("hold", {});
		}
		return fauxAssistantMessage("ok");
	};

	let askRequest = "";
	let workerId!: ConversationId;
	const bot1 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		const { conversation: worker } = await createBot(bot1.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});
		workerId = worker.id;
		await (await bot1.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await worker.waitForIdle(ctx);
		await bot1.root.waitForIdle(ctx);

		const [card] = await bot1.approvals.list(workerId);
		assert.ok(card?.askRequest);
		askRequest = card.askRequest;

		await bot1.approvals.decide("worker", workerId, card.id, "allow");
		await holdEntered;

		// Abort the retry run directly (simulating `abort-run` having aborted it right before a crash),
		// leaving PendingCancelDoc active with a faulted delivery task.
		const live = await bot1.harness.snapshot(LiveDoc, workerId, ctx);
		assert.ok(live?.run);
		await bot1.harness.abortTask(live.run.taskId, ctx);
		await bot1.harness.waitForTask(live.run.taskId, ctx);

		bot1.addExtension(failingTeamExtension());
		const deliverDef = Team.tasks?.find((t) => t.definition.name === ASK_REPLY_TASK_KIND);
		assert.ok(deliverDef);
		const faultId = await bot1.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot1.root.id, askRequest, askRequest)).cancelRequested = true;
			const tId = await tx.createTask(
				deliverDef as never,
				{
					target: Number(workerId),
					asker: Number(bot1.root.id),
					from: "worker",
					question: "g2 crash?",
					askerSlug: "pi",
					hops: 1,
					chain: "s1",
					askRequest,
				},
				{ ownership: { kind: "conversation" }, conversationId: workerId, background: true },
			);
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[askRequest] = {
				taskId: Number(tId),
				asker: Number(bot1.root.id),
				target: Number(workerId),
				askRequest,
				from: "worker",
				question: "g2 crash?",
				attempts: 0,
			};
			return tId;
		}, ctx);
		await bot1.harness.abortTask(faultId, ctx);
		await bot1.harness.waitForTask(faultId, ctx);
	} finally {
		releaseHold();
		await bot1.close();
	}

	const bot2 = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
		responses: Array.from({ length: 20 }, () => step),
	});
	try {
		const revived = (await bot2.harness.snapshot(PendingCancelDoc, ctx))?.asks[askRequest];
		if (revived) await bot2.harness.waitForTask(revived.taskId as TaskId, ctx);
		const worker2 = await bot2.harness.conversation(workerId, ctx);
		assert.ok(worker2);

		const waitAfter = await bot2.harness.snapshot(AskWaitDoc, bot2.root.id, askRequest, ctx);
		assert.equal(waitAfter?.cancelOutcome, "stopped", "aborted retry snapshot resolves to stopped");
		assert.equal((await entriesOf(worker2)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length, 1);
		const cancelled = (await entriesOf(bot2.root)).filter(
			(e) => e.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(cancelled.length, 1);
		assert.equal((cancelled[0]?.data as { outcome?: string } | undefined)?.outcome, "stopped");
	} finally {
		await bot2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
