// Jobs S2 spike: task-owned child turns stay isolated and run pibot-usage, including after restart.
// pi-durable dist/types.d.ts:249-255 commits effects with checkpoints; :915-917 creates task-owned conversations.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, SubmissionId } from "@earendil-works/pi-durable";
import { defineExtension, defineTask } from "@earendil-works/pi-durable";
import { botForConversation, configureBotChild } from "../src/core/bots.ts";
import { messageText } from "../src/core/text.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type State =
	| { phase: "create" }
	| { phase: "submit"; child: number }
	| { phase: "await"; child: number; submission: number };

test("background task creates a bound child, submits in a later commit, records usage and leaves parent untouched across restart", {
	timeout: 15000,
}, async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-jobs-spike-"));
	let now = Date.UTC(2026, 10, 21, 12);
	const wake = now + 60000;
	const job = defineTask<null, State, number>({
		name: "test.jobs-spike",
		version: 1,
		initial: () => ({ phase: "create" }),
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
		phases: {
			create: async (task, runtime, context) => {
				await runtime.commit(async (tx) => {
					const child = await tx.createConversation({
						ownership: { kind: "task", taskId: task.id },
					});
					await configureBotChild(tx, child.id, "pi");
					return {
						status: "sleeping",
						until: wake,
						checkpoint: { phase: "submit", child: Number(child.id) },
					};
				}, context);
			},
			submit: async (task, runtime, context) => {
				const state = task.state.checkpoint;
				const child = await runtime.conversation(state.child as ConversationId, context);
				assert.ok(child);
				await runtime.commit(async (tx) => {
					const draft = {
						type: "input" as const,
						content: "child-only question",
						requestId: `jobs-spike:${task.id}`,
					};
					const submission = await child.admit(tx, draft);
					return {
						status: "running",
						checkpoint: { phase: "await", child: state.child, submission: Number(submission) },
					};
				}, context);
			},
			await: async (task, runtime, context) => {
				const state = task.state.checkpoint;
				const child = await runtime.conversation(state.child as ConversationId, context);
				assert.ok(child);
				const submission = await bot.harness.submission(state.submission as SubmissionId, context);
				assert.ok(submission);
				assert.equal((await submission.wait(context)).status, "done");
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: state.child } }),
					context,
				);
			},
		},
	});
	const open = () =>
		openFauxBot(dir, {
			now: () => now,
			responses: [fauxAssistantMessage("child-only answer")],
			extensions: [defineExtension({ name: "test-jobs-spike", tasks: [job] })],
		});
	let bot: Awaited<ReturnType<typeof openFauxBot>> = await open();
	try {
		const before = await bot.root.entries({}, 100, undefined, ctx);
		const task = await bot.harness.commit(
			(tx) =>
				tx.createTask(job, null, {
					ownership: { kind: "conversation" },
					conversationId: bot.root.id,
					background: true,
				}),
			ctx,
		);
		bot.harness.resume();
		await until(async () => (await bot.harness.getTask(task, ctx))?.state.status === "sleeping");
		assert.equal((await bot.harness.getTask(task, ctx))?.background, true);
		await bot.close();
		now = wake;
		bot = await open();
		const settled = await bot.harness.waitForTask(task, ctx);
		assert.equal(settled.state.outcome.status, "completed", JSON.stringify(settled.state.outcome));
		assert.equal(
			settled.state.outcome.status === "completed" && typeof settled.state.outcome.result,
			"number",
		);
		if (settled.state.outcome.status !== "completed") assert.fail("job did not complete");
		const childId = settled.state.outcome.result as ConversationId;
		const record = await bot.harness.commit((tx) => tx.conversation(childId), ctx);
		assert.deepEqual(record?.owner, { conversationId: bot.root.id, taskId: task });
		assert.equal((await botForConversation(bot.harness, childId))?.slug, "pi");
		const child = await bot.harness.conversation(childId, ctx);
		assert.ok(child);
		const entries = await child.entries({}, 100, undefined, ctx);
		assert.ok(
			entries.items.some((entry) => messageText(entry.model?.[0]) === "child-only question"),
		);
		assert.ok(entries.items.some((entry) => messageText(entry.model?.[0]) === "child-only answer"));
		assert.deepEqual(await bot.root.entries({}, 100, undefined, ctx), before);
		// Only the child made a provider call; the persisted pi ledger row therefore came from that child turn.
		const usage = bot.usage.ledger().records("2026-11-21", "2026-11-21");
		assert.equal(usage.length, 1);
		assert.equal(usage[0]?.bot, "pi");
		assert.equal(usage[0]?.calls, 1);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
