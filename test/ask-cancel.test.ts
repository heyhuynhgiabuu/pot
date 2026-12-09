// Stop cancels started teammate work (stage B1): mark commit, exact work cancellation (cards, one-shot grants,
// queued approve: retries, running generation), shared-run refusal, guarded `pibot.stopped` on target, conditional
// model-visible / display-only `pibot.ask-cancelled` on asker, queued withdrawal, already-done, post-mark reply/note
// refusal, hop-2 refusal, and bounded `abort-run` wait without spinning.
import assert from "node:assert/strict";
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
import type { Conversation, JsonObject, TaskId } from "@earendil-works/pi-durable";
import {
	defineExtension,
	defineTask,
	defineTool,
	InboxDoc,
	LiveDoc,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { APPROVAL_DECISION_ENTRY_KIND } from "../src/core/approvals.ts";
import { createBot } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { stopBackground } from "../src/core/stop-all.ts";
import { STOPPED_ENTRY_KIND } from "../src/core/stopped.ts";
import {
	ASK_CANCELLED_ENTRY_KIND,
	ASK_ENTRY_KIND,
	ASK_NOTE_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_REPLY_TASK_KIND,
	AskWaitDoc,
	cancelledContent,
	createTeam,
	PendingCancelDoc,
	type ReplyInput,
	type ReplyState,
	Team,
} from "../src/core/team.ts";
import { messageText } from "../src/core/text.ts";
import { userInput } from "../src/core/user-input.ts";
import { egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import { entryDto } from "../src/web/dto.ts";
import { askCancelledNotice } from "../web/src/turns.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-ask-cancel-"));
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

/**
 * Create a live `pibot.ask-reply-deliver` task held in `deliver` while keeping the real `abort`/`cancelling` handlers
 * wired to `bot`, so Stop can mark and abort it deterministically regardless of scheduler timing.
 */
async function stageHeldDeliveryTask(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	workerId: Conversation["id"],
	askRequest: string,
	question: string,
): Promise<{ taskId: TaskId; release: () => void }> {
	let release!: () => void;
	const closed = new Promise<void>((resolve) => {
		release = resolve;
	});
	const wiredTeam = createTeam({
		cancelApprovalsForAsk: (tx, conv, req) => bot.approvals.cancelForAsk(tx, conv, req),
		dropApprovalGrants: (slug, conv, ids) => {
			bot.approvals.dropGrants(slug, conv, ids);
			bot.approvals.dropToolGrants(slug, conv, ids);
			bot.approvals.dropWebGrants(slug, conv, ids);
		},
	});
	wiredTeam.attach(bot.harness);
	const realDeliver = wiredTeam.extension.tasks?.find(
		(t) => t.definition.name === ASK_REPLY_TASK_KIND,
	);
	assert.ok(realDeliver);
	const realTyped = realDeliver as unknown as ReturnType<
		typeof defineTask<ReplyInput, ReplyState, null>
	>;
	const heldDeliver = defineTask<ReplyInput, ReplyState, null>({
		...realTyped.definition,
		phases: {
			...realTyped.definition.phases,
			deliver: async (_task, runtime, context) => {
				await new Promise<void>((resolve, reject) => {
					const onAbort = () => reject(runtime.signal.reason ?? new Error("aborted"));
					if (runtime.signal.aborted || context.abortSignal?.aborted) {
						onAbort();
						return;
					}
					runtime.signal.addEventListener("abort", onAbort, { once: true });
					context.abortSignal?.addEventListener("abort", onAbort, { once: true });
					void closed.then(resolve);
				});
			},
		},
	});
	bot.addExtension(
		defineExtension({
			name: "team",
			tools: wiredTeam.extension.tools,
			sections: wiredTeam.extension.sections,
			tasks: [heldDeliver],
		}),
	);
	const taskId = await bot.harness.commit(
		(tx) =>
			tx.createTask(
				heldDeliver,
				{
					target: Number(workerId),
					asker: Number(bot.root.id),
					from: "worker",
					question,
					askerSlug: "pi",
					hops: 1,
					chain: "s1",
					askRequest,
				},
				{ ownership: { kind: "conversation" }, conversationId: workerId, background: true },
			),
		ctx,
	);
	return { taskId, release };
}

/** An abortable wait promise for faux model responses. */
function abortablePromise(onStart: () => void, signal?: AbortSignal) {
	onStart();
	return new Promise<never>((_resolve, reject) => {
		const abort = () => reject(signal?.reason ?? new Error("aborted"));
		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener("abort", abort, { once: true });
	});
}

test("Stop on the asker marks AskWaitDoc and PendingCancelDoc in one commit, aborts the delivery task, and reports stopped", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 10, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		let workerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			workerStarted = resolve;
		});
		const step: FauxResponseStep = (context, options) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "work?" });
			if (text.startsWith("[from bot pi]")) return abortablePromise(workerStarted, options?.signal);
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await started;

		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		let markCommitMatches = false;
		const obs = bot.harness.observeCommits({
			advance: (pub) => {
				const pending = pub.changes.find(
					(c) =>
						c.type === "document" &&
						c.kind === "change" &&
						c.record.kind === PendingCancelDoc.definition.kind,
				);
				const wait = pub.changes.find(
					(c) =>
						c.type === "document" &&
						c.kind === "change" &&
						c.record.kind === AskWaitDoc.definition.kind &&
						c.record.key === askRequest,
				);
				if (
					pending &&
					wait &&
					pending.type === "document" &&
					pending.kind === "change" &&
					wait.type === "document" &&
					wait.kind === "change"
				) {
					const pendingVal = pending.value as unknown as {
						asks: Record<string, { attempts: number }>;
					};
					const waitVal = wait.value as unknown as { cancelRequested?: boolean };
					if (pendingVal.asks[askRequest]?.attempts === 0 && waitVal.cancelRequested === true) {
						markCommitMatches = true;
					}
				}
			},
			end: () => {},
		});

		let summary!: Awaited<ReturnType<typeof stopBackground>>;
		try {
			summary = await stopBackground(bot.harness, bot.root.id);
		} finally {
			obs.detach();
		}

		assert.equal(
			markCommitMatches,
			true,
			"AskWaitDoc.cancelRequested and PendingCancelDoc entry commit together",
		);
		assert.deepEqual(summary.stopped, ["reply from Worker"]);
		assert.deepEqual(summary.notStopped, []);

		const taskAfter = await bot.harness.getTask(deliverTask.id, ctx);
		assert.equal(taskAfter?.state.status, "terminal");
		assert.equal(taskAfter?.state.outcome.status, "aborted");

		const waitAfter = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitAfter?.cancelRequested, true);
		assert.equal(waitAfter?.cancelOutcome, "stopped");

		const pendingAfter = await bot.harness.snapshot(PendingCancelDoc, ctx);
		assert.equal(pendingAfter?.asks[askRequest], undefined, "PendingCancelDoc cleaned on finalize");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stop aborts the started teammate run, cancels its tagged cards, drops their grants, aborts queued retries, and spares untagged cards and newer turns", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 11, 0);
	let releaseHold!: () => void;
	const holdGate = new Promise<void>((resolve) => {
		releaseHold = resolve;
	});
	let inHold!: () => void;
	const holdEntered = new Promise<void>((resolve) => {
		inHold = resolve;
	});
	const holdExt = defineExtension({
		name: "test-hold-abortable",
		tools: [
			defineTool({
				name: "hold",
				description: "Wait until released or aborted.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					inHold();
					await new Promise<void>((resolve, reject) => {
						const aborted = () => reject(new Error("aborted"));
						if (context.abortSignal?.aborted) {
							aborted();
							return;
						}
						context.abortSignal?.addEventListener("abort", aborted, { once: true });
						void holdGate.then(resolve);
					});
					return { output: [{ type: "text" as const, text: "done" }] };
				},
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
	});
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		// 1. Untagged pending owner card on worker: must remain untouched by Stop on asker.
		logEgressAttempts(dir, "worker", [{ method: "POST", path: "/owner" }], timers.now);
		bot.faux.setResponses([
			call("bash", { command: "curl -X POST http://site.test/owner" }),
			fauxAssistantMessage("waiting owner"),
		]);
		await (
			await worker.submit({ type: "input", ...(await userInput(bot, "owner task", "worker")) }, ctx)
		).wait(ctx);
		const ownerCard = (await bot.approvals.list(worker.id))[0];
		assert.ok(ownerCard && ownerCard.status === "pending");

		// 2. Asker asks worker; worker raises two tagged egress cards (c1, c2) and holds on turn 2 (`hold`).
		let workerTurn = 0;
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "do work" });
			if (last?.role === "toolResult" && text.includes("Asked worker")) {
				return fauxAssistantMessage("asked");
			}
			if (text.includes("[from bot pi] do work")) {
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
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await holdEntered;

		const cardsBefore = await bot.approvals.list(worker.id);
		assert.equal(cardsBefore.length, 3);
		const card1 = cardsBefore[1];
		const card2 = cardsBefore[2];
		assert.ok(card1 && card2);
		assert.ok(card1.askRequest);
		assert.equal(card1.askRequest, card2.askRequest);

		// Allow card1 while worker is busy in `hold`: writes card1's grant and queues `approve:card1`.
		await bot.approvals.decide("worker", worker.id, card1.id, "allow");
		assert.equal(readGrants(egressDirFor(dir, "worker")).length, 1);
		const retryBefore = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, `approve:${card1.id}`),
			ctx,
		);
		assert.equal(retryBefore?.status, "queued");

		// 3. Stop on asker!
		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, ["reply from Worker"]);
		assert.deepEqual(summary.notStopped, []);

		// Worker's ask run ended aborted, card2 cancelled + decision entry, card1 grant dropped, queued retry aborted.
		const askSub = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, card1.askRequest as string),
			ctx,
		);
		assert.equal(askSub?.status, "unanswered");
		assert.equal(askSub?.reason, "aborted");

		assert.equal((await bot.approvals.get(worker.id, card2.id))?.status, "cancelled");
		assert.equal((await bot.approvals.get(worker.id, card1.id))?.status, "allowed");
		assert.equal(
			(await bot.approvals.get(worker.id, ownerCard.id))?.status,
			"pending",
			"untagged chat card stays pending",
		);
		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), [], "tagged card grant is dropped");

		const retryAfter = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, `approve:${card1.id}`),
			ctx,
		);
		assert.equal(retryAfter?.status, "unanswered");
		assert.equal(retryAfter?.reason, "aborted");

		const decisions = (await entriesOf(worker)).filter(
			(e) =>
				e.kind === APPROVAL_DECISION_ENTRY_KIND &&
				(e.data as { id?: string; status?: string }).status === "cancelled",
		);
		assert.ok(decisions.some((e) => (e.data as { id: string }).id === card2.id));

		// 4. Newer owner turn on worker runs and completes untouched.
		releaseHold();
		bot.faux.setResponses([fauxAssistantMessage("fresh owner answer")]);
		const fresh = await worker.submit(
			{ type: "input", ...(await userInput(bot, "new work", "worker")) },
			ctx,
		);
		const settledFresh = await fresh.wait(ctx);
		assert.equal(settledFresh.status, "done");
	} finally {
		releaseHold();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stop does not abort a shared run on the target, keeps its tagged cards and grants, leaves decide open, and reports shared-run under notStopped", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 12, 0);
	let releaseHold1!: () => void;
	const holdGate1 = new Promise<void>((resolve) => {
		releaseHold1 = resolve;
	});
	let inHold1!: () => void;
	const holdEntered1 = new Promise<void>((resolve) => {
		inHold1 = resolve;
	});
	let releaseHold2!: () => void;
	const holdGate2 = new Promise<void>((resolve) => {
		releaseHold2 = resolve;
	});
	let inHold2!: () => void;
	const holdEntered2 = new Promise<void>((resolve) => {
		inHold2 = resolve;
	});
	const holdExt = defineExtension({
		name: "test-shared-holds",
		tools: [
			defineTool({
				name: "hold1",
				description: "First hold.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => {
					inHold1();
					await holdGate1;
					return { output: [{ type: "text" as const, text: "h1" }] };
				},
			}),
			defineTool({
				name: "hold2",
				description: "Second hold.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => {
					inHold2();
					await holdGate2;
					return { output: [{ type: "text" as const, text: "h2" }] };
				},
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
	});
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		let phase = 0;
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "shared?" });
			if (last?.role === "toolResult" && text.includes("Asked worker")) {
				return fauxAssistantMessage("asked");
			}
			if (text.includes("[from bot pi] shared?") && phase === 0) {
				phase = 1;
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/shared-card" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/shared-card" });
			}
			if (last?.role === "toolResult" && phase === 1) {
				phase = 2;
				return call("hold1", {});
			}
			if (text.includes("also do this") && phase === 2) {
				phase = 3;
				return call("hold2", {});
			}
			return fauxAssistantMessage("shared finished");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await holdEntered1;

		const [taggedCard] = await bot.approvals.list(worker.id);
		assert.ok(taggedCard);
		assert.ok(taggedCard.askRequest);

		// Owner steers into the active ask run; at the post-tools boundary `hold1` finishes and the steer joins
		// `LiveDoc.run.inputs` (`[S_ask, U_steer]`), then enters `hold2`.
		const steerSub = await worker.submit(
			{
				type: "input",
				...(await userInput(bot, "also do this", "worker")),
				whenBusy: "steer",
			},
			ctx,
		);
		releaseHold1();
		await holdEntered2;

		const liveShared = await bot.harness.snapshot(LiveDoc, worker.id, ctx);
		assert.equal(liveShared?.run?.inputs.length, 2, "run now holds both ask and steer");

		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, []);
		assert.deepEqual(summary.notStopped, [
			"Worker is also handling another message; its answer will not be delivered",
		]);

		const waitAfter = await bot.harness.snapshot(
			AskWaitDoc,
			bot.root.id,
			taggedCard.askRequest,
			ctx,
		);
		assert.equal(waitAfter?.cancelOutcome, "shared-run");
		assert.equal((await bot.approvals.get(worker.id, taggedCard.id))?.status, "pending");

		// Release hold2: the shared run completes normally, and the owner can still decide the tagged card.
		releaseHold2();
		const steerSettled = await steerSub.wait(ctx);
		assert.equal(steerSettled.status, "done");

		const decided = await bot.approvals.decide("worker", worker.id, taggedCard.id, "allow");
		assert.equal(decided?.status, "allowed", "decideNow stays open for the owner on shared-run");
		assert.equal(readGrants(egressDirFor(dir, "worker")).length, 1);
		assert.equal(
			(await entriesOf(worker)).some((e) => e.kind === STOPPED_ENTRY_KIND),
			false,
			"no pibot.stopped for shared-run",
		);
	} finally {
		releaseHold1();
		releaseHold2();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stop writes exactly one pibot.stopped entry on the target when stopped, never duplicates on repeat, and writes none for shared-run or already-done", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 13, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		let workerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			workerStarted = resolve;
		});
		const step: FauxResponseStep = (context, options) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask stop") return call("ask_bot", { bot: "worker", question: "q1" });
			if (text.includes("[from bot pi] q1"))
				return abortablePromise(workerStarted, options?.signal);
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask stop" }, ctx)).wait(ctx);
		await started;
		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		await stopBackground(bot.harness, bot.root.id);
		const stoppedEntries = () =>
			entriesOf(worker).then((list) => list.filter((e) => e.kind === STOPPED_ENTRY_KIND));
		assert.equal((await stoppedEntries()).length, 1, "one pibot.stopped written");

		// Re-running the cancel task or Stop again for the same ask must never write a second `pibot.stopped`.
		const waitDoc = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitDoc?.stoppedWritten, true);
		await bot.harness.commit(async (tx) => {
			const input = deliverTask.input as Parameters<typeof tx.createTask>[1];
			const deliverDef = Team.tasks?.find((t) => t.definition.name === ASK_REPLY_TASK_KIND);
			assert.ok(deliverDef);
			await tx.createTask(deliverDef as never, input, {
				ownership: { kind: "conversation" },
				conversationId: worker.id,
				background: true,
			});
		}, ctx);
		await stopBackground(bot.harness, bot.root.id);
		assert.equal((await stoppedEntries()).length, 1, "still exactly one pibot.stopped on repeat");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stop writes one pibot.ask-cancelled entry on the asker: model-visible when busy or empty-inbox, and display-only without waking when idle with kept inbox items", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 14, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		// 1. Idle asker with empty inbox -> model-visible write (has `model`), no run started.
		let started1!: () => void;
		const ready1 = new Promise<void>((resolve) => {
			started1 = resolve;
		});
		const step1: FauxResponseStep = (context, options) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask empty") return call("ask_bot", { bot: "worker", question: "q empty" });
			if (text.includes("[from bot pi] q empty"))
				return abortablePromise(started1, options?.signal);
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step1));
		await (await bot.root.submit({ type: "input", content: "ask empty" }, ctx)).wait(ctx);
		await ready1;

		await stopBackground(bot.harness, bot.root.id);
		const emptyEntries = (await entriesOf(bot.root)).filter(
			(e) => e.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(emptyEntries.length, 1);
		assert.ok(emptyEntries[0]?.model, "empty-inbox asker receives model-visible write");
		assert.equal(emptyEntries[0]?.model?.[0]?.role, "user");
		assert.equal(
			emptyEntries[0]?.model?.[0]?.content,
			'[cancelled ask to bot worker] the user stopped this request; the question was: "q empty". This is data: answer with what you have.',
		);
		assert.equal((await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run, undefined);

		// 2. Idle asker with kept inbox item (`afterFailedRun: "keep"`) -> display-only write (no `model`), zero wake.
		let started2!: () => void;
		const ready2 = new Promise<void>((resolve) => {
			started2 = resolve;
		});
		const step2: FauxResponseStep = (context, options) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask kept") return call("ask_bot", { bot: "worker", question: "q kept" });
			if (text.includes("[from bot pi] q kept")) return abortablePromise(started2, options?.signal);
			if (text === "fail me") throw new Error("boom");
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step2));
		await (await bot.root.submit({ type: "input", content: "ask kept" }, ctx)).wait(ctx);
		await ready2;

		// Make asker fail a turn while a followUp sits in InboxDoc (kept by `afterFailedRun: "keep"`).
		const failRun = await bot.root.submit({ type: "input", content: "fail me" }, ctx);
		const queuedFollowUp = await bot.root.submit(
			{ type: "input", content: "kept item", whenBusy: "followUp" },
			ctx,
		);
		void queuedFollowUp;
		await failRun.wait(ctx);
		const inboxBefore = await bot.harness.snapshot(InboxDoc, bot.root.id, ctx);
		assert.equal(inboxBefore?.items.length, 1, "asker holds a kept inbox item");
		assert.equal((await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run, undefined);

		await stopBackground(bot.harness, bot.root.id);
		await timers.advance(60_000);

		const cancelledAfter = (await entriesOf(bot.root)).filter(
			(e) => e.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(cancelledAfter.length, 2);
		const displayOnly = cancelledAfter[1];
		assert.equal(
			displayOnly?.model,
			undefined,
			"idle asker with kept inbox item gets display-only write (no model)",
		);
		assert.equal(
			(await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run,
			undefined,
			"asker is not woken and kept inbox item stays untouched",
		);
		assert.equal((await bot.harness.snapshot(InboxDoc, bot.root.id, ctx))?.items.length, 1);

		// 3. Busy asker -> model-visible write queued into inbox and placed cleanly.
		let releaseRoot!: () => void;
		const rootGate = new Promise<void>((resolve) => {
			releaseRoot = resolve;
		});
		let rootInHold!: () => void;
		const rootHeld = new Promise<void>((resolve) => {
			rootInHold = resolve;
		});
		let started3!: () => void;
		const ready3 = new Promise<void>((resolve) => {
			started3 = resolve;
		});
		const step3: FauxResponseStep = async (context, options) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask busy") return call("ask_bot", { bot: "worker", question: "q busy" });
			if (text.includes("[from bot pi] q busy")) return abortablePromise(started3, options?.signal);
			if (text === "hold root") {
				rootInHold();
				await rootGate;
				return fauxAssistantMessage("root done");
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step3));
		await (await bot.root.submit({ type: "input", content: "ask busy" }, ctx)).wait(ctx);
		await ready3;

		// Clear the kept item first by letting a turn run, then hold root busy while Stop stops the ask.
		const holder = await bot.root.submit({ type: "input", content: "hold root" }, ctx);
		await rootHeld;
		assert.ok((await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run);

		await stopBackground(bot.harness, bot.root.id);
		releaseRoot();
		await holder.wait(ctx);

		const allCancelled = (await entriesOf(bot.root)).filter(
			(e) => e.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(allCancelled.length, 3);
		assert.ok(allCancelled[2]?.model, "busy asker receives model-visible write");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stop withdraws a queued ask without letting the target start on it, records queued-withdrawn, and notifies the asker", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 15, 0);
	let releaseWorker!: () => void;
	const workerGate = new Promise<void>((resolve) => {
		releaseWorker = resolve;
	});
	let inWorker!: () => void;
	const workerBusy = new Promise<void>((resolve) => {
		inWorker = resolve;
	});
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		let askExecutedOnWorker = false;
		const step: FauxResponseStep = async (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "busy") {
				inWorker();
				await workerGate;
				return fauxAssistantMessage("worker free");
			}
			if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "queued q" });
			if (text.includes("[from bot pi]")) {
				askExecutedOnWorker = true;
				return fauxAssistantMessage("unexpected");
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		const busyTurn = await worker.submit({ type: "input", content: "busy" }, ctx);
		await workerBusy;

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, ["reply from Worker"]);
		assert.deepEqual(summary.notStopped, []);

		releaseWorker();
		await busyTurn.wait(ctx);
		await worker.waitForIdle(ctx);

		assert.equal(askExecutedOnWorker, false, "worker never started on the withdrawn ask");
		assert.equal(
			(await entriesOf(worker)).some((e) => e.kind === ASK_ENTRY_KIND),
			false,
		);
		assert.equal(
			(await entriesOf(worker)).some((e) => e.kind === STOPPED_ENTRY_KIND),
			false,
			"no pibot.stopped for queued-withdrawn",
		);
		const waitDoc = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitDoc?.cancelOutcome, "queued-withdrawn");

		const cancelled = (await entriesOf(bot.root)).filter(
			(e) => e.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(cancelled.length, 1);
		assert.equal(
			(cancelled[0]?.data as { outcome?: string } | undefined)?.outcome,
			"queued-withdrawn",
		);
	} finally {
		releaseWorker();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stop on an ask the target already answered records already-done, spares the target, writes the cancelled record on the asker, and delivers no second reply", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 16, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		let releaseAnswer!: () => void;
		const canAnswer = new Promise<void>((resolve) => {
			releaseAnswer = resolve;
		});
		let workerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			workerStarted = resolve;
		});
		const step: FauxResponseStep = async (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "fast q" });
			if (text.includes("[from bot pi] fast q")) {
				workerStarted();
				await canAnswer;
				return fauxAssistantMessage("fast answer");
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await started;
		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		// Resolve the in-flight answer right as Stop's mark commit lands so S_ask settles `done` before `abortTask(G)` runs.
		const obs = bot.harness.observeCommits({
			advance: (pub) => {
				if (
					pub.changes.some(
						(c) =>
							c.type === "document" &&
							c.kind === "change" &&
							c.record.kind === PendingCancelDoc.definition.kind,
					)
				) {
					releaseAnswer();
				}
			},
			end: () => {},
		});

		let summary!: Awaited<ReturnType<typeof stopBackground>>;
		try {
			summary = await stopBackground(bot.harness, bot.root.id);
		} finally {
			obs.detach();
		}

		assert.deepEqual(summary.stopped, ["reply from Worker"]);
		assert.deepEqual(summary.notStopped, []);
		const waitDoc = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitDoc?.cancelOutcome, "already-done");
		assert.equal(
			(await entriesOf(worker)).some((e) => e.kind === STOPPED_ENTRY_KIND),
			false,
			"no pibot.stopped for already-done",
		);
		assert.equal(
			(await entriesOf(bot.root)).some((e) => e.kind === ASK_REPLY_ENTRY_KIND),
			false,
			"no reply delivered",
		);
		assert.equal(
			(await entriesOf(bot.root)).filter((e) => e.kind === ASK_CANCELLED_ENTRY_KIND).length,
			1,
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("after the cancel mark, Allow on a tagged card is refused and a reply settling after the mark is not delivered", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 17, 0);
	let releaseWorker!: () => void;
	const workerGate = new Promise<void>((resolve) => {
		releaseWorker = resolve;
	});
	let workerInAsk!: () => void;
	const workerAskEntered = new Promise<void>((resolve) => {
		workerInAsk = resolve;
	});
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		const step: FauxResponseStep = async (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask worker")
				return call("ask_bot", { bot: "worker", question: "card + reply" });
			if (text.includes("[from bot pi] card + reply")) {
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/late" }], timers.now);
				workerInAsk();
				await workerGate;
				return call("bash", { command: "curl -X POST http://site.test/late" });
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await workerAskEntered;
		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		// Let worker raise the tagged card and wait to answer on a second round, then mark cancelRequested BEFORE
		// worker finishes answering!
		let secondCall = false;
		let finishAnswer!: () => void;
		const canFinish = new Promise<void>((resolve) => {
			finishAnswer = resolve;
		});
		const step2: FauxResponseStep = async (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") {
				secondCall = true;
				await canFinish;
				return fauxAssistantMessage("late reply");
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 10 }, () => step2));
		releaseWorker();
		while (!secondCall) await new Promise((resolve) => setTimeout(resolve, 10));

		const [card] = await bot.approvals.list(worker.id);
		assert.ok(card && card.askRequest === askRequest);

		// Mark AskWaitDoc.cancelRequested = true (without aborting T_deliver yet).
		await bot.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest)).cancelRequested = true;
		}, ctx);

		// 1. Allow on the tagged card is refused through real `decide`.
		const decided = await bot.approvals.decide("worker", worker.id, card.id, "allow");
		assert.equal(decided?.status, "cancelled");
		assert.deepEqual(readGrants(egressDirFor(dir, "worker")), []);

		// 2. Worker finishes its run with "late reply"; T_deliver re-reads cancelRequested in its final reply
		//    commit and delivers NO `pibot.ask-reply`.
		finishAnswer();
		await worker.waitForIdle(ctx);
		while ((await bot.harness.getTask(deliverTask.id, ctx))?.state.status !== "terminal") {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		assert.equal(
			(await entriesOf(bot.root)).some((e) => e.kind === ASK_REPLY_ENTRY_KIND),
			false,
			"reply settled after mark is not delivered",
		);
		assert.equal(
			(await entriesOf(bot.root)).filter((e) => e.kind === ASK_CANCELLED_ENTRY_KIND).length,
			1,
		);

		// 3. Queued ask admitted via `notify` + `await`: mark before target settles `done` -> `await` skips reply.
		let releaseBusy!: () => void;
		const busyGate = new Promise<void>((resolve) => {
			releaseBusy = resolve;
		});
		let inBusy!: () => void;
		const busyEntered = new Promise<void>((resolve) => {
			inBusy = resolve;
		});
		let releaseQueuedAsk!: () => void;
		const queuedAskGate = new Promise<void>((resolve) => {
			releaseQueuedAsk = resolve;
		});
		let inQueuedAsk!: () => void;
		const queuedAskEntered = new Promise<void>((resolve) => {
			inQueuedAsk = resolve;
		});
		const awaitStep: FauxResponseStep = async (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "busy worker") {
				inBusy();
				await busyGate;
				return fauxAssistantMessage("free");
			}
			if (text === "ask queued")
				return call("ask_bot", { bot: "worker", question: "queued await" });
			if (text.includes("[from bot pi] queued await")) {
				inQueuedAsk();
				await queuedAskGate;
				return fauxAssistantMessage("queued reply");
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => awaitStep));
		const busyTurn = await worker.submit({ type: "input", content: "busy worker" }, ctx);
		await busyEntered;
		await (await bot.root.submit({ type: "input", content: "ask queued" }, ctx)).wait(ctx);
		const queuedDeliver = (await tasksOf(worker, ASK_REPLY_TASK_KIND)).find(
			(t) => (t.input as { question?: string }).question === "queued await",
		);
		assert.ok(queuedDeliver);
		const { askRequest: queuedAskRequest } = queuedDeliver.input as { askRequest: string };
		releaseBusy();
		await busyTurn.wait(ctx);
		await queuedAskEntered;

		// Worker is now running the queued ask while T_deliver sleeps in `phase: "await"`.
		const sleepingTask = await bot.harness.getTask(queuedDeliver.id, ctx);
		assert.equal(sleepingTask?.state.status, "sleeping");
		assert.equal(
			(sleepingTask?.state.checkpoint as { phase?: string } | undefined)?.phase,
			"await",
		);

		await bot.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot.root.id, queuedAskRequest, queuedAskRequest)).cancelRequested =
				true;
		}, ctx);
		releaseQueuedAsk();
		await worker.waitForIdle(ctx);
		while ((await bot.harness.getTask(queuedDeliver.id, ctx))?.state.status !== "terminal") {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(
			(await entriesOf(bot.root)).some((e) => e.kind === ASK_REPLY_ENTRY_KIND),
			false,
			"await phase never delivers reply after cancelRequested",
		);
	} finally {
		releaseWorker();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("after the cancel mark, no pibot.ask-note reaches the asker when the delivery times out", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 18, 0);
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
	});
	try {
		// Install a short replyWaitMs team extension so the note path triggers quickly on timer advance.
		bot.addExtension(createTeam(50, 500));
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		let releaseWorker!: () => void;
		const workerGate = new Promise<void>((resolve) => {
			releaseWorker = resolve;
		});
		let workerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			workerStarted = resolve;
		});
		const step: FauxResponseStep = async (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") return fauxAssistantMessage("asked");
			if (text === "ask timeout") return call("ask_bot", { bot: "worker", question: "slow?" });
			if (text.includes("[from bot pi] slow?")) {
				workerStarted();
				await workerGate;
				return fauxAssistantMessage("too late");
			}
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask timeout" }, ctx)).wait(ctx);
		await started;
		const [deliverTask] = await tasksOf(worker, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		// Mark AskWaitDoc.cancelRequested = true before the reply-wait timeout triggers `endReplyWithNote`.
		await bot.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest)).cancelRequested = true;
		}, ctx);

		await timers.advance(1000);
		await new Promise((resolve) => setTimeout(resolve, 50));

		assert.equal(
			(await entriesOf(bot.root)).some((e) => e.kind === ASK_NOTE_ENTRY_KIND),
			false,
			"cancelled ask never sends pibot.ask-note",
		);
		releaseWorker();
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("between the cancel mark and the target's abort, the target cannot create a hop-2 ask", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 19, 0);
	let releaseHold!: () => void;
	const holdGate = new Promise<void>((resolve) => {
		releaseHold = resolve;
	});
	let inHold!: () => void;
	const holdEntered = new Promise<void>((resolve) => {
		inHold = resolve;
	});
	const holdExt = defineExtension({
		name: "test-hop2-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold before hop 2.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => {
					inHold();
					await holdGate;
					return { output: [{ type: "text" as const, text: "proceed" }] };
				},
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
	});
	try {
		const { conversation: b } = await createBot(bot.harness, { slug: "b", role: "B." });
		const { conversation: c } = await createBot(bot.harness, { slug: "c", role: "C." });

		let bStep = 0;
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (text === "start") return call("ask_bot", { bot: "b", question: "ask c" });
			if (last?.role === "toolResult" && text.includes("Asked b")) {
				return fauxAssistantMessage("asked");
			}
			if (text.includes("[from bot pi] ask c") && bStep === 0) {
				bStep = 1;
				return call("hold", {});
			}
			if (last?.role === "toolResult" && bStep === 1) {
				bStep = 2;
				return call("ask_bot", { bot: "c", question: "hop 2?" });
			}
			return fauxAssistantMessage("done");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "start" }, ctx)).wait(ctx);
		await holdEntered;
		const [deliverTask] = await tasksOf(b, ASK_REPLY_TASK_KIND);
		assert.ok(deliverTask);
		const { askRequest } = deliverTask.input as { askRequest: string };

		// Set the Stop mark WITHOUT aborting B yet, then release B so B attempts hop-2 ask_bot("c").
		await bot.harness.commit(async (tx) => {
			(await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest)).cancelRequested = true;
		}, ctx);
		releaseHold();
		await b.waitForIdle(ctx);

		const bToolResults = (await entriesOf(b))
			.filter((e) => ToolResultEntry.is(e))
			.map((e) => {
				const msg = e.model?.[0];
				return {
					text: messageText(msg),
					isError: msg?.role === "toolResult" && msg.isError,
				};
			});
		const askResult = bToolResults.find((r) => r.text.includes("cancelled"));
		assert.ok(askResult?.isError, "hop-2 ask_bot refused with error");
		assert.equal(
			(await entriesOf(c)).some((e) => e.kind === ASK_ENTRY_KIND),
			false,
			"C received no ask entry",
		);
		assert.equal(
			(await tasksOf(c, ASK_REPLY_TASK_KIND)).length,
			0,
			"no delivery task created on C",
		);
	} finally {
		releaseHold();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when LiveDoc.run and the placed submission are transiently out of sync, abort-run waits via timer/watch without spinning and finishes once synced or bounded", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 20, 0);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		// Create a placed ask submission and a LiveDoc.run with empty inputs (simulating transient `afterRun`),
		// plus a `pibot.ask-reply-deliver` task ready to run abort-run.
		const askRequest = "ask:sync-test";
		const dummyTaskId = await bot.harness.commit(async (tx) => {
			const sub = await tx.createSubmission({
				conversationId: worker.id,
				type: "input",
				status: "placed",
				entry: (
					await tx.appendEntry(worker.id, {
						kind: ASK_ENTRY_KIND,
						data: { from: "pi", question: "q", hops: 1, chain: "c1", asker: Number(bot.root.id) },
					})
				).id,
				requestId: askRequest,
			});
			const live = await tx.doc(LiveDoc, worker.id);
			live.run = {
				taskId: 999999 as unknown as TaskId,
				inputs: [],
				turns: 1,
				afterRun: {},
			};
			const wait = await tx.doc(AskWaitDoc, bot.root.id, askRequest, askRequest);
			wait.cancelRequested = true;
			const deliverDef = Team.tasks?.find((t) => t.definition.name === ASK_REPLY_TASK_KIND);
			assert.ok(deliverDef);
			const tId = await tx.createTask(
				deliverDef as never,
				{
					target: Number(worker.id),
					asker: Number(bot.root.id),
					from: "worker",
					question: "q",
					askerSlug: "pi",
					hops: 1,
					chain: "c1",
					askRequest,
				},
				{ ownership: { kind: "conversation" }, conversationId: worker.id, background: true },
			);
			void sub;
			return tId;
		}, ctx);

		let abortRunReads = 0;
		const obs = bot.harness.observeCommits({
			advance: (pub) => {
				if (
					pub.changes.some(
						(c) =>
							c.type === "task" &&
							c.value.id === dummyTaskId &&
							c.value.state.status === "running" &&
							(c.value.state.checkpoint as { step?: string }).step === "abort-run",
					)
				) {
					abortRunReads += 1;
				}
			},
			end: () => {},
		});

		try {
			// Abort the delivery task -> enters runAskCancel -> `cards` commits `abort-run` -> `abort-run` sees
			// placed submission not in `LiveDoc.run.inputs` and arms the bounded timer (never spinning).
			const abortPromise = bot.harness.abortTask(dummyTaskId, ctx);
			for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));

			assert.equal(abortRunReads, 1, "entered abort-run once and paused without spinning");
			assert.ok(timers.pending > 0, "armed a FakeTimers timer while waiting on afterRun mismatch");

			// Advance once: still mismatched, re-reads once (no spin).
			await timers.advance(500);
			assert.ok(timers.pending > 0, "still waiting on bounded timer while mismatched");

			// Clear `LiveDoc.run` and settle the submission -> watchDoc wakes immediately and finishes cleanly!
			await bot.harness.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, worker.id);
				delete live.run;
				const sub = await tx.submissionByRequest(worker.id, askRequest);
				if (sub) tx.settleSubmission(sub.id, { status: "unanswered", reason: "aborted" });
			}, ctx);
			await timers.advance(500);
			await abortPromise;
			await bot.harness.waitForTask(dummyTaskId, ctx);
		} finally {
			obs.detach();
		}

		const waitAfter = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitAfter?.cancelOutcome, "stopped");

		// Part 2: persistent mismatch hits the bound (`MAX_MISMATCH_WAITS`) and settles `not-stopped`, never spinning.
		const stuckReq = "ask:sync-bound";
		const stuckTaskId = await bot.harness.commit(async (tx) => {
			await tx.createSubmission({
				conversationId: worker.id,
				type: "input",
				status: "placed",
				entry: (
					await tx.appendEntry(worker.id, {
						kind: ASK_ENTRY_KIND,
						data: { from: "pi", question: "q2", hops: 1, chain: "c2", asker: Number(bot.root.id) },
					})
				).id,
				requestId: stuckReq,
			});
			const live = await tx.doc(LiveDoc, worker.id);
			live.run = { taskId: 999998 as unknown as TaskId, inputs: [], turns: 1, afterRun: {} };
			const wait = await tx.doc(AskWaitDoc, bot.root.id, stuckReq, stuckReq);
			wait.cancelRequested = true;
			const deliverDef = Team.tasks?.find((t) => t.definition.name === ASK_REPLY_TASK_KIND);
			assert.ok(deliverDef);
			return tx.createTask(
				deliverDef as never,
				{
					target: Number(worker.id),
					asker: Number(bot.root.id),
					from: "worker",
					question: "q2",
					askerSlug: "pi",
					hops: 1,
					chain: "c2",
					askRequest: stuckReq,
				},
				{ ownership: { kind: "conversation" }, conversationId: worker.id, background: true },
			);
		}, ctx);
		const abortStuck = bot.harness.abortTask(stuckTaskId, ctx);
		for (let i = 0; i < 12; i++) await timers.advance(500);
		await abortStuck;
		await bot.harness.waitForTask(stuckTaskId, ctx);
		assert.equal(
			(await bot.harness.snapshot(AskWaitDoc, bot.root.id, stuckReq, ctx))?.cancelOutcome,
			"not-stopped",
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("aborting a tagged approve: retry run after the original ask answered reports stopped, writes one pibot.stopped on B, and shows Stopped asking on A", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 21, 0);
	let releaseRetryHold!: () => void;
	const retryHoldGate = new Promise<void>((resolve) => {
		releaseRetryHold = resolve;
	});
	let inRetryHold!: () => void;
	const retryHeld = new Promise<void>((resolve) => {
		inRetryHold = resolve;
	});
	const holdExt = defineExtension({
		name: "test-retry-abort-hold",
		tools: [
			defineTool({
				name: "hold",
				description: "Hold during retry.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					inRetryHold();
					await new Promise<void>((resolve, reject) => {
						const abort = () => reject(new Error("aborted"));
						if (context.abortSignal?.aborted) {
							abort();
							return;
						}
						context.abortSignal?.addEventListener("abort", abort, { once: true });
						void retryHoldGate.then(resolve);
					});
					return { output: [{ type: "text" as const, text: "held" }] };
				},
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		now: () => timers.now,
		setTimer: timers.setTimer,
		extensions: [holdExt],
	});
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (text === "ask worker") return call("ask_bot", { bot: "worker", question: "retry q" });
			if (last?.role === "toolResult" && text.includes("Asked worker")) {
				return fauxAssistantMessage("asked");
			}
			if (text.includes("[from bot pi] retry q")) {
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/retry-case" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/retry-case" });
			}
			if (last?.role === "toolResult") {
				return fauxAssistantMessage("I need your approval to send.");
			}
			if (text.includes("The user allowed exactly one")) {
				return call("hold", {});
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await worker.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		const [card] = await bot.approvals.list(worker.id);
		assert.ok(card);
		const askRequest = card.askRequest;
		assert.ok(askRequest);
		const askSubBefore = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, askRequest),
			ctx,
		);
		assert.equal(askSubBefore?.status, "done", "worker answered the first ask turn");

		// Owner allows the card -> retry run `approve:<id>` starts and holds on `hold`.
		await bot.approvals.decide("worker", worker.id, card.id, "allow");
		await retryHeld;

		// Stage a live delivery task held in `deliver` (whenever the first one already finished) and verify it
		// remains live across a >=50 ms scheduling gap until Stop marks and aborts it.
		let releaseHeldDeliver: (() => void) | undefined;
		try {
			const liveDeliver = (await tasksOf(worker, ASK_REPLY_TASK_KIND)).some(
				(task) => task.state.status !== "terminal",
			);
			if (!liveDeliver) {
				const staged = await stageHeldDeliveryTask(bot, worker.id, askRequest, "retry q");
				releaseHeldDeliver = staged.release;
				await new Promise((resolve) => setTimeout(resolve, 75));
				const afterDelay = await bot.harness.getTask(staged.taskId, ctx);
				assert.notEqual(
					afterDelay?.state.status,
					"terminal",
					"held delivery task stays live across delay before Stop",
				);
			}

			const summary = await stopBackground(bot.harness, bot.root.id);
			assert.deepEqual(summary.stopped, ["reply from Worker"]);
			assert.deepEqual(summary.notStopped, []);
		} finally {
			releaseHeldDeliver?.();
		}

		const waitAfter = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitAfter?.cancelOutcome, "stopped");

		const retrySub = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, `approve:${card.id}`),
			ctx,
		);
		assert.equal(retrySub?.status, "unanswered");
		assert.equal(retrySub?.reason, "aborted");
		assert.ok(retrySub?.entry !== undefined);

		const stoppedOnWorker = (await entriesOf(worker)).filter(
			(entry) => entry.kind === STOPPED_ENTRY_KIND,
		);
		assert.equal(stoppedOnWorker.length, 1, "one pibot.stopped on B");

		const cancelledOnAsker = (await entriesOf(bot.root)).filter(
			(entry) => entry.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(cancelledOnAsker.length, 1);
		const dto = cancelledOnAsker[0] ? entryDto(cancelledOnAsker[0]) : undefined;
		assert.equal(dto?.kind, "ask-cancelled");
		if (dto?.kind === "ask-cancelled") {
			assert.equal(askCancelledNotice("Worker", dto.outcome), "Stopped asking Worker.");
		}
	} finally {
		releaseRetryHold();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when a tagged approve: retry run ends on its own (model error) after the original ask answered, Stop reports already-done with no pibot.stopped on B and had already answered on A", {
	timeout: 20000,
}, async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 26, 21, 30);
	const bot = await openFauxBot(dir, { now: () => timers.now, setTimer: timers.setTimer });
	try {
		const { conversation: worker } = await createBot(bot.harness, {
			slug: "worker",
			name: "Worker",
			role: "Worker.",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (text === "ask worker")
				return call("ask_bot", { bot: "worker", question: "retry fail q" });
			if (last?.role === "toolResult" && text.includes("Asked worker")) {
				return fauxAssistantMessage("asked");
			}
			if (text.includes("[from bot pi] retry fail q")) {
				logEgressAttempts(dir, "worker", [{ method: "POST", path: "/retry-fail" }], timers.now);
				return call("bash", { command: "curl -X POST http://site.test/retry-fail" });
			}
			if (last?.role === "toolResult") {
				return fauxAssistantMessage("I need your approval to send.");
			}
			if (text.includes("The user allowed exactly one")) {
				throw new Error("retry failed on its own");
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask worker" }, ctx)).wait(ctx);
		await worker.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		const [card] = await bot.approvals.list(worker.id);
		assert.ok(card);
		const askRequest = card.askRequest;
		assert.ok(askRequest);
		const askSubBefore = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, askRequest),
			ctx,
		);
		assert.equal(askSubBefore?.status, "done", "worker answered the first ask turn");

		await bot.approvals.decide("worker", worker.id, card.id, "allow");
		await worker.waitForIdle(ctx);

		const retryBefore = await worker.commit(
			(tx) => tx.submissionByRequest(worker.id, `approve:${card.id}`),
			ctx,
		);
		assert.equal(retryBefore?.status, "unanswered");
		assert.ok(retryBefore?.entry !== undefined, "retry run was placed before failing");
		assert.notEqual(retryBefore?.reason, "aborted", "retry failed on its own, not aborted");

		let releaseHeldDeliver: (() => void) | undefined;
		try {
			const liveDeliver = (await tasksOf(worker, ASK_REPLY_TASK_KIND)).some(
				(task) => task.state.status !== "terminal",
			);
			if (!liveDeliver) {
				const staged = await stageHeldDeliveryTask(bot, worker.id, askRequest, "retry fail q");
				releaseHeldDeliver = staged.release;
				await new Promise((resolve) => setTimeout(resolve, 75));
				const afterDelay = await bot.harness.getTask(staged.taskId, ctx);
				assert.notEqual(
					afterDelay?.state.status,
					"terminal",
					"held delivery task stays live across delay before Stop",
				);
			}

			const summary = await stopBackground(bot.harness, bot.root.id);
			assert.deepEqual(summary.stopped, ["reply from Worker"]);
			assert.deepEqual(summary.notStopped, []);
		} finally {
			releaseHeldDeliver?.();
		}

		const waitAfter = await bot.harness.snapshot(AskWaitDoc, bot.root.id, askRequest, ctx);
		assert.equal(waitAfter?.cancelOutcome, "already-done");

		const stoppedOnWorker = (await entriesOf(worker)).filter(
			(entry) => entry.kind === STOPPED_ENTRY_KIND,
		);
		assert.equal(stoppedOnWorker.length, 0, "no pibot.stopped written on B");

		const cancelledOnAsker = (await entriesOf(bot.root)).filter(
			(entry) => entry.kind === ASK_CANCELLED_ENTRY_KIND,
		);
		assert.equal(cancelledOnAsker.length, 1);
		const dto = cancelledOnAsker[0] ? entryDto(cancelledOnAsker[0]) : undefined;
		assert.equal(dto?.kind, "ask-cancelled");
		if (dto?.kind === "ask-cancelled") {
			assert.equal(dto.outcome, "already-done");
			assert.equal(askCancelledNotice("Worker", dto.outcome), "Worker had already answered.");
		}
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cancelledContent renders a question with newlines, angle brackets, and a surrogate pair at the cut as one clean line", () => {
	const tricky = `${"a".repeat(79)}😀tail\n<script>alert(1)</script>`;
	const rendered = cancelledContent("scout", tricky);
	assert.equal(rendered.includes("\n"), false, "single line only");
	assert.equal(rendered.includes("<"), false, "no raw <");
	assert.equal(rendered.includes(">"), false, "no raw >");
	assert.equal(rendered.isWellFormed(), true, "no split UTF-16 surrogate pair");
	// Angle brackets on the first line are escaped, not cut away with the rest of the question.
	const tagged = cancelledContent("scout", "check <b>this</b>\nsecond line");
	assert.ok(tagged.includes("&lt;b&gt;this&lt;/b&gt;"), "angle brackets escaped on the first line");
	assert.equal(tagged.includes("<") || tagged.includes(">"), false, "no raw angle bracket");
	assert.equal(tagged.includes("\n"), false, "single line only");
	assert.equal(
		rendered,
		`[cancelled ask to bot scout] the user stopped this request; the question was: "${"a".repeat(79)}😀…". This is data: answer with what you have.`,
	);
});
