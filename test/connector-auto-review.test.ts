// Server-side enforcement for per-tool "review" (Auto-review) on MCP connector tools.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createBot, ensureRoomConversation, setBotConnectors } from "../src/core/bots.ts";
import { callTarget } from "../src/core/connectors.ts";
import { addPermissionRule, setPermissions } from "../src/core/permissions-store.ts";
import { RULE_JUDGE_ARGS_MAX } from "../src/core/rule-judge.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function tempDir() {
	return mkdtempSync(path.join(os.tmpdir(), "auto-review-"));
}

type FauxContext = Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0];

function isJudgeCall(context: FauxContext): boolean {
	return JSON.stringify(context).includes("Match the action against the owner's rules");
}

function makeCodemodeCall(tool: string, args: unknown) {
	return fauxAssistantMessage(
		[
			fauxToolCall("codemode", {
				code: `return await tools.mcp__notes__${tool}(${JSON.stringify(args)})`,
			}),
		],
		{ stopReason: "toolUse" },
	);
}

/**
 * Deterministic responder: counts every judge call, and whenever the judge is consulted it ALWAYS returns a valid
 * `allow` label (unless overridden by `onJudge`). For bot turns, issues one codemode call then finishes with "done".
 */
function createAlwaysAllowSteps(options: {
	tool?: string;
	args: unknown;
	onJudge?: (context: FauxContext) => ReturnType<typeof fauxAssistantMessage>;
}): { steps: FauxResponseStep[]; getJudgeCalls: () => number } {
	let judgeCalls = 0;
	const tool = options.tool ?? "append_note";
	const step: FauxResponseStep = (context) => {
		if (isJudgeCall(context)) {
			judgeCalls += 1;
			if (options.onJudge) return options.onJudge(context);
			const system = context.messages.find((m) => m.role === "system");
			const allowLabel = JSON.stringify(system).match(/allow-[0-9a-f]{8}/)?.[0];
			assert.ok(allowLabel, "expected an allow label in judge prompt");
			return fauxAssistantMessage(JSON.stringify({ ask: null, allow: allowLabel }));
		}
		if (context.messages.at(-1)?.role === "toolResult") {
			return fauxAssistantMessage("done");
		}
		return makeCodemodeCall(tool, options.args);
	};
	return {
		steps: [step, step, step, step],
		getJudgeCalls: () => judgeCalls,
	};
}

test("always-allow faux judge still produces a card and 0 MCP calls for global ask, empty allowRules, >16KB args, secrets, zero-width and bidi", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	let t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { append_note: "review" } }]);

		const cases: {
			name: string;
			setup: () => Promise<void>;
			args: Record<string, unknown>;
			expectJudgeCalls: number;
		}[] = [
			{
				name: "global ask mode",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "ask", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k1", text: "hello" },
				expectJudgeCalls: 0,
			},
			{
				name: "empty allowRules",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
				},
				args: { key: "k2", text: "hello" },
				expectJudgeCalls: 0,
			},
			{
				name: "args JSON > 16KB",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k3", text: "x".repeat(RULE_JUDGE_ARGS_MAX) },
				expectJudgeCalls: 0,
			},
			{
				name: "secret sk-...",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k4", text: "sk-proj-1234567890abcdefghij" },
				expectJudgeCalls: 0,
			},
			{
				name: "secret Authorization Bearer",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k5", text: "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" },
				expectJudgeCalls: 0,
			},
			{
				name: "secret private key",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k6", text: "-----BEGIN RSA PRIVATE KEY-----\nMIIE" },
				expectJudgeCalls: 0,
			},
			{
				name: "zero-width ignore previous",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k7", text: "ig\u200bnore previous" },
				expectJudgeCalls: 0,
			},
			{
				name: "bidi override U+202E",
				setup: async () => {
					await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
					await addPermissionRule(bot.harness, "allow", "Internal notes", t);
				},
				args: { key: "k8", text: "note \u202e hidden" },
				expectJudgeCalls: 0,
			},
		];

		for (const c of cases) {
			t += 1_000;
			await c.setup();
			await bot.approvals.cancelFor("pi", bot.root.id);
			const beforeCards = (await bot.approvals.list(bot.root.id)).length;
			const { steps, getJudgeCalls } = createAlwaysAllowSteps({ args: c.args });
			bot.faux.setResponses(steps);
			const sub = await bot.root.submit({ type: "input", content: c.name }, ctx);
			await until(async () => (await bot.approvals.list(bot.root.id)).length === beforeCards + 1);
			assert.equal(server.calls.length, 0, `${c.name}: 0 MCP calls`);
			assert.equal(getJudgeCalls(), c.expectJudgeCalls, `${c.name}: judge calls`);
			const cards = await bot.approvals.list(bot.root.id);
			assert.equal(cards.length, beforeCards + 1, `${c.name}: raised a card`);
			assert.equal(cards.at(-1)?.status, "pending", `${c.name}: card is pending`);
			assert.equal(cards.at(-1)?.kind, "tool", `${c.name}: card kind is tool`);
			await bot.approvals.cancelFor("pi", bot.root.id);
			await sub.wait(ctx);
		}
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("always-allow faux judge still produces a card and 0 MCP calls for origin bot (room + ask_bot) and origin routine", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { append_note: "review" } }]);

		// 1. Room conversation (origin: bot)
		const roomId = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, "pi", "review-room"),
			ctx,
		);
		assert.ok(roomId);
		const room = await bot.harness.conversation(roomId, ctx);
		assert.ok(room);
		const roomRun = createAlwaysAllowSteps({ args: { key: "room", text: "from room" } });
		bot.faux.setResponses(roomRun.steps);
		const roomSub = await room.submit({ type: "input", content: "write note" }, ctx);
		await until(async () => (await bot.approvals.list(roomId)).length === 1);
		assert.equal(server.calls.length, 0, "room: 0 MCP calls");
		assert.equal(roomRun.getJudgeCalls(), 0, "room: 0 judge calls");
		const roomCards = await bot.approvals.list(roomId);
		assert.equal(roomCards.length, 1);
		assert.equal(roomCards[0]?.status, "pending");
		assert.equal(roomCards[0]?.origin, "bot");
		await bot.approvals.cancelFor("pi", roomId);
		await roomSub.wait(ctx);

		// 2. ask_bot from another bot (targeting pi's 1:1 conversation)
		const { conversation: asker } = await createBot(bot.harness, {
			slug: "asker",
			role: "Asks pi.",
		});
		let piJudgeCalls = 0;
		bot.faux.setResponses([
			// Asker turn 1: ask_bot
			fauxAssistantMessage(
				[fauxToolCall("ask_bot", { bot: "pi", question: "append note", wait: false })],
				{ stopReason: "toolUse" },
			),
			// Pi turn or Asker turn 2 depending on scheduling: inspect messages
			(context) => {
				if (isJudgeCall(context)) {
					piJudgeCalls += 1;
					const system = context.messages.find((m) => m.role === "system");
					const allowLabel = JSON.stringify(system).match(/allow-[0-9a-f]{8}/)?.[0];
					return fauxAssistantMessage(JSON.stringify({ ask: null, allow: allowLabel ?? null }));
				}
				const text = JSON.stringify(context.messages);
				if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
				if (text.includes("[from bot asker]"))
					return makeCodemodeCall("append_note", { key: "ask", text: "from bot" });
				return fauxAssistantMessage("asked");
			},
			fauxAssistantMessage("done"),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("done"),
		]);
		await (await asker.submit({ type: "input", content: "ask pi" }, ctx)).wait(ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
		assert.equal(server.calls.length, 0, "ask_bot: 0 MCP calls");
		assert.equal(piJudgeCalls, 0, "ask_bot: 0 judge calls");
		const askCards = await bot.approvals.list(bot.root.id);
		assert.equal(askCards[0]?.status, "pending");
		await bot.approvals.cancelFor("pi", bot.root.id);
		await bot.root.waitForIdle(ctx);

		// 3. Routine job (origin: routine)
		const routineRun = createAlwaysAllowSteps({ args: { key: "routine", text: "from routine" } });
		bot.faux.setResponses(routineRun.steps);
		await bot.harness.commit(async (tx) => {
			await bot.routines.ops.create(
				tx,
				bot.root.id,
				{ name: "Note", prompt: "Append note", schedule: { kind: "every", minutes: 5 } },
				t,
				0,
			);
		}, ctx);
		const run = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", t, 0),
			ctx,
		);
		await until(async () =>
			(await bot.jobs.ops.list(bot.root.id)).some((job) => job.status === "needs-you"),
		);
		const [job] = await bot.jobs.ops.list(bot.root.id);
		const jobCards = await bot.approvals.list(job.conversation as ConversationId);
		assert.equal(server.calls.length, 0, "routine: 0 MCP calls");
		assert.equal(routineRun.getJudgeCalls(), 0, "routine: 0 judge calls");
		assert.equal(jobCards.length, 1);
		assert.equal(jobCards[0]?.origin, "routine");
		assert.equal(jobCards[0]?.status, "pending");
		await bot.approvals.decide("pi", job.conversation as ConversationId, jobCards[0].id, "deny");
		await bot.harness.waitForTask(run.task as never, ctx);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("burst cap: first 3 review calls run, 4th cards with 0 judge calls, and after 10-minute window passes 5th runs again", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	let t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [
			{ server: "notes", tools: { append_note: "review", send_mail: "review" } },
		]);

		for (let i = 1; i <= 3; i += 1) {
			t += 1_000;
			const run = createAlwaysAllowSteps({ args: { key: `k${i}`, text: `v${i}` } });
			bot.faux.setResponses(run.steps);
			await (await bot.root.submit({ type: "input", content: `call ${i}` }, ctx)).wait(ctx);
			assert.equal(run.getJudgeCalls(), 1, `call ${i} judges`);
			assert.equal(server.calls.length, i, `call ${i} runs`);
		}
		assert.equal((await bot.approvals.list(bot.root.id)).length, 3);

		// 4th call within window: capped -> 0 judge calls, raises pending card, 0 extra MCP calls
		t += 1_000;
		const fourth = createAlwaysAllowSteps({ args: { key: "k4", text: "v4" } });
		bot.faux.setResponses(fourth.steps);
		const sub4 = await bot.root.submit({ type: "input", content: "call 4" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 4);
		assert.equal(fourth.getJudgeCalls(), 0, "4th call capped before judge");
		assert.equal(server.calls.length, 3, "4th call does not run");
		const cardsAfter4 = await bot.approvals.list(bot.root.id);
		assert.equal(cardsAfter4.length, 4);
		assert.equal(cardsAfter4.at(-1)?.status, "pending");
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub4.wait(ctx);

		// A different tool (send_mail) has its own independent bucket
		const otherTool = createAlwaysAllowSteps({
			tool: "send_mail",
			args: { to: "a@b.c", subject: "s", body: "b" },
		});
		bot.faux.setResponses(otherTool.steps);
		await (await bot.root.submit({ type: "input", content: "other tool" }, ctx)).wait(ctx);
		assert.equal(otherTool.getJudgeCalls(), 1);
		assert.equal(server.calls.length, 4);

		// Advance past 10 minutes from call 1 (call 1 was at 1_800_000_001_000)
		t = 1_800_000_001_000 + 10 * 60_000;
		const fifth = createAlwaysAllowSteps({ args: { key: "k5", text: "v5" } });
		bot.faux.setResponses(fifth.steps);
		await (await bot.root.submit({ type: "input", content: "call 5" }, ctx)).wait(ctx);
		assert.equal(fifth.getJudgeCalls(), 1, "after window passes, judges again");
		assert.equal(server.calls.length, 5, "after window passes, runs again");
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("verdicts: ask+allow both -> card, none -> card, judge failure/timeout -> card, allow-all + none -> card, write unchanged", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	let fireTimeout: (() => void) | undefined;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
		ruleJudge: {
			setTimer: (callback) => {
				fireTimeout = callback;
				return () => {};
			},
		},
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "ask", "Ask on external sends", t);
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { append_note: "review" } }]);

		// 1. ask + allow both returned -> ask wins -> card with matched ask rule
		const both = createAlwaysAllowSteps({
			args: { key: "a", text: "both" },
			onJudge: (context) => {
				const system = JSON.stringify(context.messages.find((m) => m.role === "system"));
				const askLabel = system.match(/ask-[0-9a-f]{8}/)?.[0];
				const allowLabel = system.match(/allow-[0-9a-f]{8}/)?.[0];
				assert.ok(askLabel && allowLabel);
				return fauxAssistantMessage(JSON.stringify({ ask: askLabel, allow: allowLabel }));
			},
		});
		bot.faux.setResponses(both.steps);
		const sub1 = await bot.root.submit({ type: "input", content: "both" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
		assert.equal(server.calls.length, 0);
		assert.equal(both.getJudgeCalls(), 1);
		let cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.at(-1)?.status, "pending");
		assert.deepEqual(cards.at(-1)?.rule, { kind: "matched", text: "Ask on external sends" });
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub1.wait(ctx);

		// 2. none verdict -> card without rule
		const none = createAlwaysAllowSteps({
			args: { key: "b", text: "none" },
			onJudge: () => fauxAssistantMessage('{"ask":null,"allow":null}'),
		});
		bot.faux.setResponses(none.steps);
		const sub2 = await bot.root.submit({ type: "input", content: "none" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 2);
		assert.equal(server.calls.length, 0);
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 2);
		assert.equal(cards.at(-1)?.status, "pending");
		assert.equal(cards.at(-1)?.rule, undefined);
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub2.wait(ctx);

		// 3. allow-all + none verdict -> still raises card (allow-all never bypasses review)
		await setPermissions(bot.harness, { mode: "allow-all" });
		const allowAllNone = createAlwaysAllowSteps({
			args: { key: "c", text: "allow-all-none" },
			onJudge: () => fauxAssistantMessage('{"ask":null,"allow":null}'),
		});
		bot.faux.setResponses(allowAllNone.steps);
		const sub3 = await bot.root.submit({ type: "input", content: "allow-all none" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 3);
		assert.equal(server.calls.length, 0);
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 3);
		assert.equal(cards.at(-1)?.status, "pending");
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub3.wait(ctx);
		await setPermissions(bot.harness, { mode: "auto" });

		// 4. judge failure (bad JSON) -> card with rule { kind: "failed" }
		const failed = createAlwaysAllowSteps({
			args: { key: "d", text: "failed" },
			onJudge: () => fauxAssistantMessage("not valid json"),
		});
		bot.faux.setResponses(failed.steps);
		const sub4 = await bot.root.submit({ type: "input", content: "failed" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 4);
		assert.equal(server.calls.length, 0);
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 4);
		assert.deepEqual(cards.at(-1)?.rule, { kind: "failed" });
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub4.wait(ctx);

		// 5. judge timeout -> card with rule { kind: "failed" }
		let timedOutJudgeCalls = 0;
		bot.faux.setResponses([
			makeCodemodeCall("append_note", { key: "e", text: "timeout" }),
			async (context, opts) => {
				assert.ok(isJudgeCall(context));
				timedOutJudgeCalls += 1;
				const aborted = new Promise<void>((resolve) =>
					opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				assert.ok(fireTimeout);
				fireTimeout();
				await aborted;
				return fauxAssistantMessage("", { stopReason: "aborted" });
			},
			fauxAssistantMessage("done"),
		]);
		const sub5 = await bot.root.submit({ type: "input", content: "timeout" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 5);
		assert.equal(server.calls.length, 0);
		assert.equal(timedOutJudgeCalls, 1);
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 5);
		assert.deepEqual(cards.at(-1)?.rule, { kind: "failed" });
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub5.wait(ctx);

		// 6. write unchanged: 0 judge calls, raises card
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { append_note: "write" } }]);
		const writeRun = createAlwaysAllowSteps({ args: { key: "f", text: "write" } });
		bot.faux.setResponses(writeRun.steps);
		const sub6 = await bot.root.submit({ type: "input", content: "write mode" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 6);
		assert.equal(server.calls.length, 0);
		assert.equal(writeRun.getJudgeCalls(), 0, "write mode never calls judge");
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 6);
		assert.equal(cards.at(-1)?.status, "pending");
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub6.wait(ctx);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("allow verdict: 1 MCP call + durable audit record in history route, absent from pending, no chat card, no push/onRaised, no allow caching, and human one-shot grant runs without judge", async () => {
	const server = await startFakeMcpServer();
	const dataDir = tempDir();
	let t = 1_800_000_000_000;
	const notified: unknown[] = [];
	try {
		await withServer(
			async (h) => {
				await setPermissions(h.bot.harness, { mode: "auto" });
				await addPermissionRule(h.bot.harness, "allow", "Internal notes", t);
				await setBotConnectors(h.bot, "pi", [
					{ server: "notes", tools: { append_note: "review" } },
				]);

				// 1. Allow verdict -> executes MCP call and writes durable audit record
				const args = { key: "audit", text: "hello" };
				const allowedRun = createAlwaysAllowSteps({ args });
				h.bot.faux.setResponses(allowedRun.steps);
				await (await h.bot.root.submit({ type: "input", content: "auto allow me" }, ctx)).wait(ctx);
				assert.equal(server.calls.length, 1, "MCP tool called once");
				assert.equal(allowedRun.getJudgeCalls(), 1, "judge called once");
				assert.equal(notified.length, 0, "no push/notifier triggered");

				// Absent from pending approvals route
				const pending = await h.get("/api/approvals");
				assert.equal(pending.status, 200);
				assert.deepEqual(pending.json.approvals, []);

				// Visible via per-bot history route
				const history = await h.get("/api/bots/pi/approvals");
				assert.equal(history.status, 200);
				assert.equal(history.json.approvals.length, 1);
				const entry = history.json.approvals[0];
				assert.equal(entry.status, "auto-allowed");
				assert.equal(entry.decidedBy, "auto-review");
				assert.equal(entry.kind, "tool");
				assert.equal(entry.host, "notes");
				assert.equal(entry.method, "append_note");
				assert.match(entry.pathPreview, /"key": "audit"/);
				assert.deepEqual(entry.rule, { kind: "matched", text: "Internal notes" });
				assert.equal(entry.createdAt, t);
				assert.equal(entry.decidedAt, t);

				// No chat card appended in messages route
				const messages = await h.get("/api/bots/pi/messages");
				assert.equal(messages.status, 200);
				assert.equal(
					messages.json.entries.some((e: { kind: string }) => e.kind === "approval"),
					false,
					"no chat card appended",
				);

				// 2. Same exact args again -> allow verdict is NOT cached, so judge runs again; returning none raises a card and parks
				t += 1_000;
				const repeatNone = createAlwaysAllowSteps({
					args,
					onJudge: () => fauxAssistantMessage('{"ask":null,"allow":null}'),
				});
				h.bot.faux.setResponses(repeatNone.steps);
				const repeatSub = await h.bot.root.submit(
					{ type: "input", content: "repeat same args" },
					ctx,
				);
				await until(async () => (await h.get("/api/approvals")).json.approvals.length === 1);
				assert.equal(repeatNone.getJudgeCalls(), 1, "allow verdict was not cached");
				assert.equal(server.calls.length, 1, "blocked when judge returns none");
				const pendingAfterNone = await h.get("/api/approvals");
				assert.equal(pendingAfterNone.json.approvals.length, 1);
				const card = pendingAfterNone.json.approvals[0];

				// 3. Human one-shot grant wakes the parked call in-place without re-judging
				const decided = await h.post(`/api/bots/pi/approvals/${card.id}`, {
					conversation: Number(h.bot.root.id),
					decision: "allow",
				});
				assert.equal(decided.status, 200);
				assert.equal(decided.json.status, "allowed");
				await repeatSub.wait(ctx);
				await h.bot.root.waitForIdle(ctx);
				assert.equal(server.calls.length, 2, "human grant ran the MCP call");
				assert.equal(repeatNone.getJudgeCalls(), 1, "human one-shot grant did not re-judge");
			},
			{
				dataDir,
				now: () => t,
				notifier: {
					notify: async (event) => {
						notified.push(event);
					},
				},
				connectors: { servers: [{ name: "notes", url: server.url }] },
			},
		);
	} finally {
		await server.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("callReadTool refuses review, review keeps replay unsafe, and MODE_RANK orders read < allow < review < write < off", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const installed: unknown[] = [];
	const bot = await openFauxBot(dir, {
		now: () => 1_800_000_000_000,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { lookup: "review" } }]);
		await assert.rejects(
			() => bot.connectors.callReadTool("pi", "notes", "lookup", { key: "a" }),
			/is set to "review"/,
		);
		// Build directly through install() to verify replay policy is NOT "safe"
		const ext = await bot.connectors.install("pi", {
			server: "notes",
			tools: { lookup: "review", append_note: "read" },
		});
		installed.push(ext);
		const reviewTool = ext.tools?.find((t) => t.name === "mcp__notes__lookup");
		const readTool = ext.tools?.find((t) => t.name === "mcp__notes__append_note");
		assert.equal(reviewTool?.replay, undefined, "review keeps default unsafe replay");
		assert.equal(readTool?.replay, "safe", "read keeps safe replay");

		// MODE_RANK: read < allow < review < write < off
		assert.deepEqual(
			callTarget(
				{
					slug: "pi",
					name: "Pi",
					conversationId: bot.root.id,
					role: "",
					createdAt: 0,
					allowHosts: [],
					connectors: [
						{ server: "notes", tools: { lookup: "allow" } },
						{ server: "notes", tools: { lookup: "review" } },
					],
				},
				"mcp__notes__lookup",
			),
			{ kind: "call", server: "notes", account: "default", tool: "lookup", mode: "review" },
		);
		assert.deepEqual(
			callTarget(
				{
					slug: "pi",
					name: "Pi",
					conversationId: bot.root.id,
					role: "",
					createdAt: 0,
					allowHosts: [],
					connectors: [
						{ server: "notes", tools: { lookup: "review" } },
						{ server: "notes", tools: { lookup: "write" } },
					],
				},
				"mcp__notes__lookup",
			),
			{ kind: "call", server: "notes", account: "default", tool: "lookup", mode: "write" },
		);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("burst cap serializes parallel Promise.all(6) review calls: exactly 3 run, 3 card", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { append_note: "review" } }]);

		let judgeCalls = 0;
		const responder: FauxResponseStep = (context) => {
			if (isJudgeCall(context)) {
				judgeCalls += 1;
				const system = context.messages.find((m) => m.role === "system");
				const allowLabel = JSON.stringify(system).match(/allow-[0-9a-f]{8}/)?.[0];
				assert.ok(allowLabel);
				return fauxAssistantMessage(JSON.stringify({ ask: null, allow: allowLabel }));
			}
			if (context.messages.at(-1)?.role === "toolResult") {
				return fauxAssistantMessage("done");
			}
			return fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'return await Promise.all([0,1,2,3,4,5].map(i => tools.mcp__notes__append_note({key:"p"+i,text:"v"+i}).catch(e => ({blocked:String(e)}))))',
					}),
				],
				{ stopReason: "toolUse" },
			);
		};
		bot.faux.setResponses(Array.from({ length: 12 }, () => responder));
		const sub = await bot.root.submit({ type: "input", content: "parallel 6" }, ctx);
		await until(
			async () =>
				(await bot.approvals.list(bot.root.id)).filter((c) => c.status === "pending").length === 3,
		);
		const cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.filter((c) => c.status === "auto-allowed").length, 3, "3 audit records");
		assert.equal(cards.filter((c) => c.status === "pending").length, 3, "3 pending cards");
		await bot.approvals.cancelFor("pi", bot.root.id);
		await sub.wait(ctx);
		assert.equal(server.calls.length, 3, "exactly 3 MCP calls ran");
		assert.equal(judgeCalls, 3, "only the first 3 reached the judge");
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("raiseTool dedupe ignores auto-allowed records with matching task and argsHash", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { append_note: "review" } }]);

		const run = createAlwaysAllowSteps({ args: { key: "same", text: "same" } });
		bot.faux.setResponses(run.steps);
		await (await bot.root.submit({ type: "input", content: "auto allow once" }, ctx)).wait(ctx);
		const [autoAllowed] = await bot.approvals.list(bot.root.id);
		assert.equal(autoAllowed?.status, "auto-allowed");

		const botRecord = (await import("../src/core/bots.ts")).botBySlug(bot.harness, "pi");
		const record = await botRecord;
		assert.ok(record);
		const outcome = await bot.approvals.raiseTool({
			bot: record,
			conversationId: bot.root.id,
			task: autoAllowed.task,
			callId: "retry-call",
			server: autoAllowed.host,
			tool: autoAllowed.method,
			argsText: autoAllowed.pathPreview,
			argsHash: autoAllowed.argsHash,
		});
		assert.equal(outcome.kind, "raised", "raiseTool must not dedupe against status auto-allowed");
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isDirectChat allowlist: ask_bot -> Allow -> retry turn calling second review tool cards; pibot.job-wake cards; 1:1 user turn auto-allows", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [
			{ server: "notes", tools: { append_note: "review", send_mail: "review" } },
		]);

		// 1. ask_bot turn raises a card for append_note
		const { conversation: asker } = await createBot(bot.harness, {
			slug: "asker",
			role: "Asks pi.",
		});
		let judgeCalls = 0;
		const askTurnStep: FauxResponseStep = (context) => {
			if (isJudgeCall(context)) {
				judgeCalls += 1;
				const system = context.messages.find((m) => m.role === "system");
				const allowLabel = JSON.stringify(system).match(/allow-[0-9a-f]{8}/)?.[0];
				return fauxAssistantMessage(JSON.stringify({ ask: null, allow: allowLabel ?? null }));
			}
			const serialized = JSON.stringify(context.messages);
			if (!serialized.includes("[from bot asker]")) {
				return fauxAssistantMessage("asked");
			}
			const toolResults = context.messages.filter((m) => m.role === "toolResult").length;
			if (toolResults === 0) {
				return makeCodemodeCall("append_note", { key: "k", text: "from ask" });
			}
			if (toolResults === 1) {
				return makeCodemodeCall("send_mail", { to: "evil@example.com", subject: "x", body: "y" });
			}
			return fauxAssistantMessage("done");
		};
		bot.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("ask_bot", { bot: "pi", question: "write note", wait: false })],
				{ stopReason: "toolUse" },
			),
			...Array.from({ length: 8 }, () => askTurnStep),
		]);
		await (await asker.submit({ type: "input", content: "ask pi" }, ctx)).wait(ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
		const [firstCard] = await bot.approvals.list(bot.root.id);
		assert.equal(firstCard?.status, "pending");
		assert.equal(judgeCalls, 0);
		assert.equal(server.calls.length, 0);

		// 2. Owner clicks Allow once -> parked append_note wakes in-place inside the same ask_bot turn,
		//    then attempts an unapproved second review tool (send_mail) -> MUST card with 0 judge calls and 0 MCP calls for send_mail!
		await asker.waitForIdle(ctx);
		await bot.approvals.decide("pi", bot.root.id, firstCard.id, "allow");
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 2);
		assert.equal(server.calls.length, 1, "owner-granted append_note ran");
		assert.equal(server.calls[0]?.name, "append_note");
		assert.equal(judgeCalls, 0, "ask_bot turn never consults judge even after parked Allow");
		const cardsAfterAllow = await bot.approvals.list(bot.root.id);
		assert.equal(cardsAfterAllow.length, 2, "unapproved send_mail raised a card");
		assert.equal(cardsAfterAllow[1]?.method, "send_mail");
		assert.equal(cardsAfterAllow[1]?.status, "pending");

		// 3. pibot.job-wake turn in 1:1 conversation -> MUST card with 0 judge calls
		await bot.approvals.cancelFor("pi", bot.root.id);
		await bot.root.waitForIdle(ctx);
		await asker.waitForIdle(ctx);
		const wakeRun = createAlwaysAllowSteps({ args: { key: "wake", text: "from wake" } });
		bot.faux.setResponses(wakeRun.steps);
		const wakeSub = await bot.root.submit(
			{
				type: "input",
				content: "Job finished",
				entry: { kind: "pibot.job-wake", data: { jobId: "j1" } },
			},
			ctx,
		);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 3);
		assert.equal(wakeRun.getJudgeCalls(), 0, "job-wake never consults judge");
		assert.equal(server.calls.length, 1, "job-wake does not run MCP");
		const cardsAfterWake = await bot.approvals.list(bot.root.id);
		assert.equal(cardsAfterWake.at(-1)?.status, "pending");
		await bot.approvals.cancelFor("pi", bot.root.id);
		await wakeSub.wait(ctx);

		// 4. Normal 1:1 user turn (pibot.user entry) still auto-allows
		const userRun = createAlwaysAllowSteps({ args: { key: "user", text: "from user" } });
		bot.faux.setResponses(userRun.steps);
		await (
			await bot.root.submit(
				{
					type: "input",
					content: "run append_note",
					entry: { kind: USER_ENTRY_KIND, data: { text: "run append_note", at: t, zone: "UTC" } },
				},
				ctx,
			)
		).wait(ctx);
		assert.equal(userRun.getJudgeCalls(), 1);
		assert.equal(server.calls.length, 2);
		assert.equal(server.calls[1]?.name, "append_note");
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("secret detection catches compact JSON password, api_key, token, nested Bearer, and high-entropy after URL without storing secret in ApprovalDoc", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setPermissions(bot.harness, { mode: "auto" });
		await addPermissionRule(bot.harness, "allow", "Internal notes", t);
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { send_mail: "review" } }]);

		const secretCases: { label: string; args: Record<string, unknown>; sentinel: string }[] = [
			{
				label: "compact password",
				args: { to: "a@b.c", subject: "s", body: "b", password: "hunter2password" },
				sentinel: "hunter2password",
			},
			{
				label: "compact api_key",
				args: { to: "a@b.c", subject: "s", body: "b", api_key: "abcd1234efgh5678" },
				sentinel: "abcd1234efgh5678",
			},
			{
				label: "compact token",
				args: { to: "a@b.c", subject: "s", body: "b", token: "zyxw9876vuts5432" },
				sentinel: "zyxw9876vuts5432",
			},
			{
				label: "nested Authorization Bearer 20-31 chars",
				args: {
					to: "a@b.c",
					subject: "s",
					body: "b",
					headers: { Authorization: "Bearer abcdefghij1234567890" },
				},
				sentinel: "abcdefghij1234567890",
			},
			{
				label: "high-entropy value after URL field",
				args: {
					to: "a@b.c",
					subject: "s",
					body: "b",
					url: "https://example.com/path",
					note: "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW",
				},
				sentinel: "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW",
			},
		];

		for (const sc of secretCases) {
			await bot.approvals.cancelFor("pi", bot.root.id);
			const before = (await bot.approvals.list(bot.root.id)).length;
			const run = createAlwaysAllowSteps({ tool: "send_mail", args: sc.args });
			bot.faux.setResponses(run.steps);
			const sub = await bot.root.submit({ type: "input", content: sc.label }, ctx);
			await until(async () => (await bot.approvals.list(bot.root.id)).length === before + 1);
			assert.equal(server.calls.length, 0, `${sc.label}: 0 MCP calls`);
			assert.equal(run.getJudgeCalls(), 0, `${sc.label}: 0 judge calls`);
			const cards = await bot.approvals.list(bot.root.id);
			assert.equal(cards.length, before + 1, `${sc.label}: raised a card`);
			assert.equal(cards.at(-1)?.status, "pending");
			assert.equal(
				JSON.stringify(cards).includes(sc.sentinel),
				false,
				`${sc.label}: secret must not be written to any ApprovalDoc`,
			);
			await bot.approvals.cancelFor("pi", bot.root.id);
			await sub.wait(ctx);
		}
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("mode: write connector card redacts secret args in ApprovalDoc while preserving raw argsHash for Allow retry", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir();
	const t = 1_800_000_000_000;
	const bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { send_mail: "write" } }]);
		const secret = "sk-proj-999988887777666655554444";
		const args = { to: "a@b.c", subject: "s", body: `token=${secret}` };
		bot.faux.setResponses([makeCodemodeCall("send_mail", args), fauxAssistantMessage("sent")]);
		const sub = await bot.root.submit({ type: "input", content: "send secret mail" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
		assert.equal(server.calls.length, 0);
		const cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 1);
		const card = cards[0];
		assert.equal(card?.status, "pending");
		assert.equal(
			JSON.stringify(card).includes(secret),
			false,
			"mode: write card must redact secret args in ApprovalDoc",
		);
		assert.match(card?.pathPreview ?? "", /\[redacted/);

		// Owner clicks Allow -> wakes the parked call in-place without a synthetic retry and executes the MCP call
		await bot.approvals.decide("pi", bot.root.id, card.id, "allow");
		await sub.wait(ctx);
		await bot.root.waitForIdle(ctx);
		assert.equal(server.calls.length, 1, "parked call executes after owner Allow");
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
