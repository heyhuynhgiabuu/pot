// Stop Slice 2 (stop-all.ts, team.ts, approvals.ts): multi-hop ask cancellation (A→B→C, both live and async-default
// terminal intermediate hop), shared-run preservation on C, crash/restart recovery via PendingCancelDoc, and
// cancelling pending approval cards left behind after an ask delivery task has already finished (1-hop and 2-hop).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { APPROVAL_DECISION_ENTRY_KIND } from "../src/core/approvals.ts";
import { ASK_CANCELLED_ENTRY_KIND } from "../src/core/ask-cancel.ts";
import { createBot } from "../src/core/bots.ts";
import { stopBackground } from "../src/core/stop-all.ts";
import { STOPPED_ENTRY_KIND } from "../src/core/stopped.ts";
import {
	ASK_REPLY_TASK_KIND,
	AskWaitDoc,
	PendingCancelDoc,
	type ReplyInput,
} from "../src/core/team.ts";
import { messageText } from "../src/core/text.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const call = (name: string, args: Record<string, string>) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

function tempDir(prefix = "pibot-stop-s2-"): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function entriesOf(conv: Conversation) {
	return (await conv.commit((tx) => tx.scanEntries({ conversationId: conv.id }, 200), ctx)).items;
}

async function tasksOf(conv: Conversation, kind: string) {
	return (await conv.commit((tx) => tx.scanTasks({ conversationId: conv.id, kind }, 100), ctx))
		.items;
}

async function waitUntil(
	fn: () => Promise<boolean>,
	timeoutMs = 5000,
	label = "condition",
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await fn()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error(`timed out waiting for ${label}`);
}

/** A hold tool that signals `onEnter` and waits until `gate` resolves or `context.abortSignal` aborts. */
function holdExtension(name: string, onEnter: () => void, gate: Promise<void>) {
	return defineExtension({
		name: `test-hold-${name}`,
		tools: [
			defineTool({
				name,
				description: "Test hold tool.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					onEnter();
					await new Promise<void>((resolve) => {
						if (context.abortSignal?.aborted) return resolve();
						const onAbort = () => resolve();
						context.abortSignal?.addEventListener("abort", onAbort, { once: true });
						void gate.then(() => {
							context.abortSignal?.removeEventListener("abort", onAbort);
							resolve();
						});
					});
					return { output: [{ type: "text", text: "held" }] };
				},
			}),
		],
	});
}

test("multi-hop A→B→C (live AB + live BC): Stop on A cancels both B and C, cancels C's card, and reports both stopped", async () => {
	const dir = tempDir();
	let releaseB!: () => void;
	const gateB = new Promise<void>((r) => {
		releaseB = r;
	});
	let releaseC!: () => void;
	const gateC = new Promise<void>((r) => {
		releaseC = r;
	});
	let bEntered!: () => void;
	const bInHold = new Promise<void>((r) => {
		bEntered = r;
	});
	let cEntered!: () => void;
	const cInHold = new Promise<void>((r) => {
		cEntered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [
			holdExtension("hold_b", bEntered, gateB),
			holdExtension("hold_c", cEntered, gateC),
		],
	});
	try {
		const { conversation: botB } = await createBot(bot.harness, { name: "Beta", role: "helper B" });
		const { conversation: botC, bot: recC } = await createBot(bot.harness, {
			name: "Gamma",
			role: "helper C",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text.includes("Asked gamma")) return call("hold_b", {});
				return fauxAssistantMessage("done");
			}
			if (text === "start chain") return call("ask_bot", { bot: "beta", question: "ask C for me" });
			if (text.includes("[from bot pi] ask C for me"))
				return call("ask_bot", { bot: "gamma", question: "do work C" });
			if (text.includes("[from bot beta] do work C")) return call("hold_c", {});
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "start chain" }, ctx)).wait(ctx);
		await Promise.all([bInHold, cInHold]);

		// Raise a pending approval card on C while C is running B's ask.
		const raised = await bot.approvals.raiseTool({
			bot: recC,
			conversationId: botC.id,
			server: "mail",
			tool: "send",
			argsText: "to=a@b.com",
			argsHash: "h1",
			task: 1,
			callId: "c1",
		});
		assert.equal(raised.kind, "raised");
		assert.equal(raised.approval.status, "pending");
		assert.equal(raised.approval.rootAskerConversation, Number(bot.root.id));

		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.ok(
			summary.stopped.includes("reply from Beta"),
			`expected Beta stopped: ${summary.stopped}`,
		);
		assert.ok(
			summary.stopped.includes("reply from Gamma"),
			`expected Gamma stopped: ${summary.stopped}`,
		);
		assert.deepEqual(summary.notStopped, []);

		await Promise.all([botB.waitForIdle(ctx), botC.waitForIdle(ctx)]);

		// C's pending card must be cancelled.
		const [cardAfter] = await bot.approvals.list(botC.id);
		assert.equal(cardAfter?.status, "cancelled");

		// Both B and C should have pibot.stopped, and PendingCancelDoc must be empty.
		assert.equal(
			(await entriesOf(botB)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length,
			1,
			"Beta got pibot.stopped",
		);
		assert.equal(
			(await entriesOf(botC)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length,
			1,
			"Gamma got pibot.stopped",
		);
		const pending = await bot.harness.snapshot(PendingCancelDoc, ctx);
		assert.deepEqual(Object.keys(pending?.asks ?? {}), []);
	} finally {
		releaseB();
		releaseC();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("multi-hop A→B→C (async default: AB already terminal while BC is still live on C): Stop on A cancels BC", async () => {
	const dir = tempDir();
	let releaseC!: () => void;
	const gateC = new Promise<void>((r) => {
		releaseC = r;
	});
	let cEntered!: () => void;
	const cInHold = new Promise<void>((r) => {
		cEntered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [holdExtension("hold_c", cEntered, gateC)],
	});
	try {
		const { conversation: botB } = await createBot(bot.harness, { name: "Beta", role: "helper B" });
		const { conversation: botC } = await createBot(bot.harness, {
			name: "Gamma",
			role: "helper C",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text.includes("Asked gamma")) return fauxAssistantMessage("I asked Gamma for you.");
				return fauxAssistantMessage("done");
			}
			if (text === "start async chain")
				return call("ask_bot", { bot: "beta", question: "delegate to C" });
			if (text.includes("[from bot pi] delegate to C"))
				return call("ask_bot", { bot: "gamma", question: "slow work on C" });
			if (text.includes("[from bot beta] slow work on C")) return call("hold_c", {});
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "start async chain" }, ctx)).wait(ctx);
		await cInHold;
		await botB.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		// Confirm AB delivery task is already terminal while BC is still live!
		await waitUntil(
			async () => {
				const abTasks = await tasksOf(botB, ASK_REPLY_TASK_KIND);
				return abTasks.length > 0 && abTasks.every((t) => t.state.status === "terminal");
			},
			5000,
			"AB terminal",
		);
		const bcTasks = await tasksOf(botC, ASK_REPLY_TASK_KIND);
		assert.ok(
			bcTasks.some((t) => t.state.status !== "terminal"),
			"BC must still be live",
		);

		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, ["reply from Gamma"]);
		assert.deepEqual(summary.notStopped, []);

		await botC.waitForIdle(ctx);
		assert.equal(
			(await entriesOf(botC)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length,
			1,
			"Gamma was stopped",
		);
		assert.equal(
			(await entriesOf(botB)).filter((e) => e.kind === ASK_CANCELLED_ENTRY_KIND).length,
			1,
			"Beta recorded cancelled ask to Gamma without waking Beta",
		);
	} finally {
		releaseC();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("multi-hop A→B→C with shared-run on C: Stop on A stops B, leaves C and C's card open, and reports C in notStopped", async () => {
	const dir = tempDir();
	let releaseB!: () => void;
	const gateB = new Promise<void>((r) => {
		releaseB = r;
	});
	let bEntered!: () => void;
	const bInHold = new Promise<void>((r) => {
		bEntered = r;
	});
	let releaseC1!: () => void;
	const gateC1 = new Promise<void>((r) => {
		releaseC1 = r;
	});
	let c1Entered!: () => void;
	const c1InHold = new Promise<void>((r) => {
		c1Entered = r;
	});
	let releaseC2!: () => void;
	const gateC2 = new Promise<void>((r) => {
		releaseC2 = r;
	});
	let c2Entered!: () => void;
	const c2InHold = new Promise<void>((r) => {
		c2Entered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [
			holdExtension("hold_b", bEntered, gateB),
			holdExtension("hold_c_1", c1Entered, gateC1),
			holdExtension("hold_c_2", c2Entered, gateC2),
		],
	});
	try {
		await createBot(bot.harness, { name: "Beta", role: "helper B" });
		const { conversation: botC, bot: recC } = await createBot(bot.harness, {
			name: "Gamma",
			role: "helper C",
		});

		let cPhase = 0;
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text.includes("Asked gamma")) return call("hold_b", {});
				return fauxAssistantMessage("done");
			}
			if (text === "start shared") return call("ask_bot", { bot: "beta", question: "ask C" });
			if (text.includes("[from bot pi] ask C"))
				return call("ask_bot", { bot: "gamma", question: "shared work C" });
			if (text.includes("[from bot beta] shared work C") && cPhase === 0) {
				cPhase = 1;
				return call("hold_c_1", {});
			}
			if (text.includes("also do this") && cPhase === 1) {
				cPhase = 2;
				return call("hold_c_2", {});
			}
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 40 }, () => step));

		// 1. Start A→B→C: B asks C and enters hold_b; C starts B's ask and enters hold_c_1.
		await (await bot.root.submit({ type: "input", content: "start shared" }, ctx)).wait(ctx);
		await Promise.all([bInHold, c1InHold]);

		// 2. Raise a pending approval card on C while C is running B's ask.
		const raisedC = await bot.approvals.raiseTool({
			bot: recC,
			conversationId: botC.id,
			server: "mail",
			tool: "send",
			argsText: "to=shared@example.com",
			argsHash: "h-shared",
			task: 3,
			callId: "c-shared",
		});
		assert.equal(raisedC.kind, "raised");
		assert.equal(raisedC.approval.status, "pending");

		// 3. Owner steers into C's active run; releasing hold_c_1 merges the steer into LiveDoc.run.inputs (length 2).
		void botC.submit({ type: "input", content: "also do this", whenBusy: "steer" }, ctx);
		releaseC1();
		await c2InHold;
		const liveShared = await bot.harness.snapshot(LiveDoc, botC.id, ctx);
		assert.equal(liveShared?.run?.inputs.length, 2, "Gamma run must hold both ask and owner steer");

		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.ok(summary.stopped.includes("reply from Beta"), `Beta stopped: ${summary.stopped}`);
		assert.ok(
			summary.notStopped.some(
				(s) => s.includes("Gamma") && s.includes("also handling another message"),
			),
			`Gamma reported shared-run in notStopped: ${summary.notStopped}`,
		);

		// C's shared run must stay active and C's pending card must stay pending!
		const liveC = await bot.harness.snapshot(LiveDoc, botC.id, ctx);
		assert.ok(liveC?.run !== undefined, "Gamma shared run must remain active");
		const [cardAfter] = await bot.approvals.list(botC.id);
		assert.equal(cardAfter?.status, "pending", "Gamma's card must stay open on shared-run");

		releaseC2();
		await botC.waitForIdle(ctx);
	} finally {
		releaseB();
		releaseC1();
		releaseC2();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("multi-hop crash/restart: PendingCancelDoc recovers hop-2 BC cancel on reopen and clears PendingCancelDoc", async () => {
	const dir = tempDir();
	let releaseC1!: () => void;
	const gateC1 = new Promise<void>((r) => {
		releaseC1 = r;
	});
	let c1Entered!: () => void;
	const c1InHold = new Promise<void>((r) => {
		c1Entered = r;
	});

	let botBId!: ConversationId;
	let botCId!: ConversationId;
	let bcAskReq!: string;

	const first = await openFauxBot(dir, {
		extensions: [holdExtension("hold_c", c1Entered, gateC1)],
	});
	try {
		const { conversation: botB } = await createBot(first.harness, {
			name: "Beta",
			role: "helper B",
		});
		const { conversation: botC } = await createBot(first.harness, {
			name: "Gamma",
			role: "helper C",
		});
		botBId = botB.id;
		botCId = botC.id;

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text.includes("Asked gamma")) return fauxAssistantMessage("asked gamma");
				return fauxAssistantMessage("done");
			}
			if (text === "start") return call("ask_bot", { bot: "beta", question: "ask C" });
			if (text.includes("[from bot pi] ask C"))
				return call("ask_bot", { bot: "gamma", question: "work C" });
			if (text.includes("[from bot beta] work C")) return call("hold_c", {});
			return fauxAssistantMessage("ok");
		};
		first.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await first.root.submit({ type: "input", content: "start" }, ctx)).wait(ctx);
		await c1InHold;

		const [bcTask] = await tasksOf(botC, ASK_REPLY_TASK_KIND);
		assert.ok(bcTask);
		const bcInput = bcTask.input as ReplyInput;
		bcAskReq = bcInput.askRequest;
		assert.equal(bcInput.rootAsker, Number(first.root.id));
		assert.equal(bcInput.parentAsk?.asker, Number(first.root.id));

		// Simulate crash right after Stop's atomic mark commit (before abortTask runs).
		await first.harness.commit(async (tx) => {
			const wait = await tx.doc(AskWaitDoc, botBId, bcAskReq, bcAskReq);
			wait.cancelRequested = true;
			const pending = await tx.doc(PendingCancelDoc);
			pending.asks[bcAskReq] = {
				taskId: Number(bcTask.id),
				asker: bcInput.asker,
				target: bcInput.target,
				askRequest: bcAskReq,
				from: bcInput.from,
				question: bcInput.question,
				attempts: 0,
				...(bcInput.parentAsk ? { parentAsk: bcInput.parentAsk } : {}),
				...(bcInput.rootAsker !== undefined ? { rootAsker: bcInput.rootAsker } : {}),
			};
		}, ctx);
	} finally {
		releaseC1();
		await first.close();
	}

	// Reopen: team.revive() must complete BC's cancel and empty PendingCancelDoc.
	const second = await openFauxBot(dir, {
		extensions: [holdExtension("hold_c", () => {}, Promise.resolve())],
	});
	try {
		await waitUntil(
			async () => {
				const pending = await second.harness.snapshot(PendingCancelDoc, ctx);
				return Object.keys(pending?.asks ?? {}).length === 0;
			},
			5000,
			"PendingCancelDoc cleared on reopen",
		);

		const waitAfter = await second.harness.snapshot(AskWaitDoc, botBId, bcAskReq, ctx);
		assert.ok(
			waitAfter?.cancelOutcome === "stopped" || waitAfter?.cancelOutcome === "already-done",
			`unexpected cancelOutcome: ${waitAfter?.cancelOutcome}`,
		);
		const botC2 = await second.harness.conversation(botCId, ctx);
		assert.ok(botC2);
		await botC2.waitForIdle(ctx);
	} finally {
		await second.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("finished-ask pending card (1-hop A→B): Stop on A cancels B's pending card and blocks later Allow", async () => {
	const dir = tempDir();
	let releaseB!: () => void;
	const gateB = new Promise<void>((r) => {
		releaseB = r;
	});
	let bEntered!: () => void;
	const bInHold = new Promise<void>((r) => {
		bEntered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [holdExtension("hold_b", bEntered, gateB)],
	});
	try {
		const { conversation: botB, bot: recB } = await createBot(bot.harness, {
			name: "Beta",
			role: "helper B",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text === "held") return fauxAssistantMessage("I need owner approval first.");
				return fauxAssistantMessage("ok");
			}
			if (text === "ask beta") return call("ask_bot", { bot: "beta", question: "send email" });
			if (text.includes("[from bot pi] send email")) return call("hold_b", {});
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 20 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask beta" }, ctx)).wait(ctx);
		await bInHold;

		// Raise a pending approval card on B during B's ask run, then let B finish so task AB becomes TERMINAL!
		const raisedB = await bot.approvals.raiseTool({
			bot: recB,
			conversationId: botB.id,
			server: "mail",
			tool: "send",
			argsText: "to=test@example.com",
			argsHash: "h-fin-1",
			task: 1,
			callId: "c-fin-1",
		});
		assert.equal(raisedB.kind, "raised");
		const card = raisedB.approval;
		assert.equal(card.status, "pending");
		assert.equal(card.askerConversation, Number(bot.root.id));

		releaseB();
		await botB.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);

		// Confirm task AB is terminal while B's card is STILL pending!
		await waitUntil(
			async () => {
				const abTasks = await tasksOf(botB, ASK_REPLY_TASK_KIND);
				return abTasks.length > 0 && abTasks.every((t) => t.state.status === "terminal");
			},
			5000,
			"AB terminal",
		);
		const [pendingBefore] = await bot.approvals.list(botB.id);
		assert.equal(pendingBefore?.status, "pending");

		// Stop on A must cancel B's pending card from the finished ask!
		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, ["pending approval for Beta"]);
		assert.deepEqual(summary.notStopped, []);

		const [afterStop] = await bot.approvals.list(botB.id);
		assert.equal(afterStop?.status, "cancelled");
		assert.ok(
			(await entriesOf(botB)).some((e) => e.kind === APPROVAL_DECISION_ENTRY_KIND),
			"pibot.approval-decision written on B",
		);

		// AskWaitDoc must be marked cancelled so a racing/late decide("allow") cannot grant or retry.
		assert.ok(card.askRequest);
		const waitAfter = await bot.harness.snapshot(AskWaitDoc, bot.root.id, card.askRequest, ctx);
		assert.equal(waitAfter?.cancelRequested, true);
		const lateDecide = await bot.approvals.decide("beta", botB.id, card.id, "allow");
		assert.equal(lateDecide?.status, "cancelled");
	} finally {
		releaseB();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("finished-ask pending card (2-hop A→B→C): Stop on A cancels C's pending card via rootAskerConversation", async () => {
	const dir = tempDir();
	let releaseC!: () => void;
	const gateC = new Promise<void>((r) => {
		releaseC = r;
	});
	let cEntered!: () => void;
	const cInHold = new Promise<void>((r) => {
		cEntered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [holdExtension("hold_c", cEntered, gateC)],
	});
	try {
		const { conversation: botB } = await createBot(bot.harness, { name: "Beta", role: "helper B" });
		const { conversation: botC, bot: recC } = await createBot(bot.harness, {
			name: "Gamma",
			role: "helper C",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text === "held") return fauxAssistantMessage("Need approval on C.");
				return fauxAssistantMessage("done");
			}
			if (text === "start 2hop") return call("ask_bot", { bot: "beta", question: "ask C" });
			if (text.includes("[from bot pi] ask C"))
				return call("ask_bot", { bot: "gamma", question: "send from C" });
			if (text.includes("[from bot beta] send from C")) return call("hold_c", {});
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "start 2hop" }, ctx)).wait(ctx);
		await cInHold;

		const raisedC = await bot.approvals.raiseTool({
			bot: recC,
			conversationId: botC.id,
			server: "mail",
			tool: "send",
			argsText: "to=c@example.com",
			argsHash: "h-fin-2",
			task: 2,
			callId: "c-fin-2",
		});
		assert.equal(raisedC.kind, "raised");
		const cardC = raisedC.approval;
		assert.equal(cardC.status, "pending");
		assert.equal(cardC.askerConversation, Number(botB.id));
		assert.equal(cardC.rootAskerConversation, Number(bot.root.id));

		// Release C so BOTH AB and BC become terminal, leaving cardC pending!
		releaseC();
		await Promise.all([botC.waitForIdle(ctx), botB.waitForIdle(ctx), bot.root.waitForIdle(ctx)]);
		await waitUntil(
			async () => {
				const ab = await tasksOf(botB, ASK_REPLY_TASK_KIND);
				const bc = await tasksOf(botC, ASK_REPLY_TASK_KIND);
				return (
					ab.length > 0 &&
					bc.length > 0 &&
					ab.every((t) => t.state.status === "terminal") &&
					bc.every((t) => t.state.status === "terminal")
				);
			},
			5000,
			"both AB and BC terminal",
		);

		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, ["pending approval for Gamma"]);
		assert.deepEqual(summary.notStopped, []);

		const [afterC] = await bot.approvals.list(botC.id);
		assert.equal(afterC?.status, "cancelled");
	} finally {
		releaseC();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("finished-ask pending card (2-hop A→B→C): Stop on intermediate bot B cancels C's pending card", async () => {
	const dir = tempDir();
	let releaseC!: () => void;
	const gateC = new Promise<void>((r) => {
		releaseC = r;
	});
	let cEntered!: () => void;
	const cInHold = new Promise<void>((r) => {
		cEntered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [holdExtension("hold_c", cEntered, gateC)],
	});
	try {
		const { conversation: botB } = await createBot(bot.harness, { name: "Beta", role: "helper B" });
		const { conversation: botC, bot: recC } = await createBot(bot.harness, {
			name: "Gamma",
			role: "helper C",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text === "held") return fauxAssistantMessage("Need approval on C.");
				return fauxAssistantMessage("done");
			}
			if (text === "start 2hop mid") return call("ask_bot", { bot: "beta", question: "ask C" });
			if (text.includes("[from bot pi] ask C"))
				return call("ask_bot", { bot: "gamma", question: "send from C" });
			if (text.includes("[from bot beta] send from C")) return call("hold_c", {});
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "start 2hop mid" }, ctx)).wait(ctx);
		await cInHold;

		const raisedC = await bot.approvals.raiseTool({
			bot: recC,
			conversationId: botC.id,
			server: "mail",
			tool: "send",
			argsText: "to=mid@example.com",
			argsHash: "h-mid-1",
			task: 4,
			callId: "c-mid-1",
		});
		assert.equal(raisedC.kind, "raised");
		assert.equal(raisedC.approval.askerConversation, Number(botB.id));
		assert.equal(raisedC.approval.rootAskerConversation, Number(bot.root.id));

		releaseC();
		await Promise.all([botC.waitForIdle(ctx), botB.waitForIdle(ctx), bot.root.waitForIdle(ctx)]);
		await waitUntil(
			async () => {
				const bc = await tasksOf(botC, ASK_REPLY_TASK_KIND);
				return bc.length > 0 && bc.every((t) => t.state.status === "terminal");
			},
			5000,
			"BC terminal",
		);

		// Press Stop on intermediate bot B (not A): must still cancel C's pending card!
		const summary = await stopBackground(bot.harness, botB.id);
		assert.deepEqual(summary.stopped, ["pending approval for Gamma"]);
		assert.deepEqual(summary.notStopped, []);

		const [afterC] = await bot.approvals.list(botC.id);
		assert.equal(afterC?.status, "cancelled");
	} finally {
		releaseC();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("finished-ask active retry run: Stop on A aborts B's placed approve: retry run and writes pibot.stopped", async () => {
	const dir = tempDir();
	let releaseB1!: () => void;
	const gateB1 = new Promise<void>((r) => {
		releaseB1 = r;
	});
	let b1Entered!: () => void;
	const b1InHold = new Promise<void>((r) => {
		b1Entered = r;
	});
	let releaseB2!: () => void;
	const gateB2 = new Promise<void>((r) => {
		releaseB2 = r;
	});
	let b2Entered!: () => void;
	const b2InHold = new Promise<void>((r) => {
		b2Entered = r;
	});

	const bot = await openFauxBot(dir, {
		extensions: [
			holdExtension("hold_b_1", b1Entered, gateB1),
			holdExtension("hold_b_2", b2Entered, gateB2),
		],
	});
	try {
		const { conversation: botB, bot: recB } = await createBot(bot.harness, {
			name: "Beta",
			role: "helper B",
		});

		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			const text = messageText(last);
			if (last?.role === "toolResult") {
				if (text === "held") return fauxAssistantMessage("done");
				return fauxAssistantMessage("ok");
			}
			if (text === "ask retry") return call("ask_bot", { bot: "beta", question: "run gated" });
			if (text.includes("[from bot pi] run gated")) return call("hold_b_1", {});
			if (text.includes("approved") || text.includes("mail")) return call("hold_b_2", {});
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses(Array.from({ length: 30 }, () => step));

		await (await bot.root.submit({ type: "input", content: "ask retry" }, ctx)).wait(ctx);
		await b1InHold;

		const raisedB = await bot.approvals.raiseTool({
			bot: recB,
			conversationId: botB.id,
			server: "mail",
			tool: "send",
			argsText: "to=retry@example.com",
			argsHash: "h-retry-1",
			task: 5,
			callId: "c-retry-1",
		});
		assert.equal(raisedB.kind, "raised");

		// Finish initial ask so task AB becomes terminal.
		releaseB1();
		await botB.waitForIdle(ctx);
		await bot.root.waitForIdle(ctx);
		await waitUntil(
			async () => {
				const ab = await tasksOf(botB, ASK_REPLY_TASK_KIND);
				return ab.length > 0 && ab.every((t) => t.state.status === "terminal");
			},
			5000,
			"AB terminal",
		);

		// Owner allows the card -> B starts a placed `approve:<id>` retry run and enters hold_b_2.
		await bot.approvals.decide("beta", botB.id, raisedB.approval.id, "allow");
		await b2InHold;

		// Stop on A must abort B's active placed retry run and record pibot.stopped on B!
		const summary = await stopBackground(bot.harness, bot.root.id);
		assert.deepEqual(summary.stopped, ["reply from Beta"]);
		assert.deepEqual(summary.notStopped, []);

		await botB.waitForIdle(ctx);
		assert.equal(
			(await entriesOf(botB)).filter((e) => e.kind === STOPPED_ENTRY_KIND).length,
			1,
			"Beta received pibot.stopped for the aborted retry run",
		);
	} finally {
		releaseB1();
		releaseB2();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
