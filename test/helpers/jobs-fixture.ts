// The Jobs test fixture: one faux bot over a fresh data dir with a `job_gate` tool the test releases when the child
// turn should finish, FakeTimers as the clock, and `start`/`reopen` helpers shared by the jobs tests.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Extension } from "@earendil-works/pi-durable";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { messageText } from "../../src/core/text.ts";
import { until } from "../web/helpers.ts";
import { FakeTimers } from "./fake-timers.ts";
import { openFauxBot } from "./faux-bot.ts";

export type JobFixtureBot = Awaited<ReturnType<typeof openFauxBot>>;
export type JobBeforeResume = NonNullable<Parameters<typeof openFauxBot>[1]>["beforeResume"];

/** The `f` a jobs test runs against: the open bot, its clock, the gate release and the job helpers. */
export type JobFixture = {
	bot: () => JobFixtureBot;
	timers: FakeTimers;
	release: () => void;
	calls: () => number;
	start: (source?: string, parent?: ConversationId) => Promise<string>;
	wait: (predicate: () => Promise<boolean>) => Promise<void>;
	reopen: (beforeResume?: JobBeforeResume, responses?: FauxResponseStep[]) => Promise<void>;
	dir: string;
};

/** Run a jobs test on a fresh faux bot; closes the bot and removes its data dir when the test ends. */
export async function jobFixture(
	run: (f: JobFixture) => Promise<void>,
	options: {
		deadline?: number;
		api?: string;
		maxRunningVms?: number;
		extensions?: Extension[];
		timer?: (fn: () => void, ms: number, timers: FakeTimers) => () => void;
	} = {},
) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-jobs-"));
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 21, 12);
	let release = () => {};
	let calls = 0;
	const gate = defineExtension({
		name: "test-job-gate",
		tools: [
			defineTool({
				name: "job_gate",
				description: "Wait for the test.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					calls++;
					await new Promise<void>((resolve, reject) => {
						if (context.abortSignal?.aborted) {
							reject(new Error("gate aborted"));
							return;
						}
						const aborted = () => {
							context.abortSignal?.removeEventListener("abort", aborted);
							reject(new Error("gate aborted"));
						};
						release = () => {
							context.abortSignal?.removeEventListener("abort", aborted);
							resolve();
						};
						context.abortSignal?.addEventListener("abort", aborted, { once: true });
					});
					return { output: [{ type: "text", text: "job tool output" }] };
				},
			}),
		],
	});
	const reply: FauxResponseStep = (context) =>
		context.messages.some(
			(message) => message.role === "user" && messageText(message).includes("The result is above;"),
		)
			? fauxAssistantMessage("The background job finished.")
			: context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage("Finished the job with evidence.")
				: fauxAssistantMessage([fauxToolCall("job_gate", {})], { stopReason: "toolUse" });
	const open = (
		beforeResume?: JobBeforeResume,
		responses: FauxResponseStep[] = Array.from({ length: 40 }, () => reply),
	) =>
		openFauxBot(dir, {
			api: options.api,
			now: () => timers.now,
			setTimer: options.timer
				? (fn, ms) => options.timer?.(fn, ms, timers) ?? (() => {})
				: timers.setTimer,
			beforeResume,
			jobDeadlineMs: options.deadline,
			jobQueuePollMs: 1000,
			maxRunningVms: options.maxRunningVms,
			extensions: [gate, ...(options.extensions ?? [])],
			responses,
		});
	let bot = await open();
	let next = 0;
	const wait = async (predicate: () => Promise<boolean>) =>
		until(async () => {
			await timers.advance(0);
			return predicate();
		}, 5000);
	try {
		await run({
			dir,
			bot: () => bot,
			timers,
			release: () => release(),
			calls: () => calls,
			start: (source = `test:${++next}`, parent = bot.root.id) =>
				bot.harness.commit(
					(tx) =>
						bot.jobs.ops.start(
							tx,
							parent,
							{ title: "Research", prompt: "Check the files and summarize." },
							source,
						),
					BACKGROUND_CONTEXT,
				),
			wait,
			reopen: async (beforeResume, responses) => {
				await bot.close();
				bot = await open(beforeResume, responses);
			},
		});
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
}
