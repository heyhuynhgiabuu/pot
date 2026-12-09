// Jobs S2 restartLimit probe: wait in a child tool while the durable job task remains in its await slice.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, type TaskId } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openFauxBot } from "./faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const dir = process.argv[2];
const crashInWake = process.argv[3] === "wake";
if (!dir) throw new Error("data directory required");
let inTool = false;
const pause = defineExtension({
	name: "test-job-crash",
	tools: [
		defineTool({
			name: "job_pause",
			description: "Wait until interrupted.",
			parameters: obj({}),
			replay: "safe",
			execute: async (_args, _api, context) => {
				inTool = true;
				await new Promise<void>((_resolve, reject) => {
					context.abortSignal?.addEventListener("abort", () => reject(new Error("interrupted")), {
						once: true,
					});
				});
				return { output: [] };
			},
		}),
	],
});
const bot = await openFauxBot(dir, {
	beforeResume: crashInWake
		? async (bot) => {
				bot.harness.observeCommits({
					advance: (publication) => {
						if (
							publication.changes.some(
								(change) =>
									change.type === "task" &&
									change.value.kind === "pibot.job-run" &&
									"checkpoint" in change.value.state &&
									(change.value.state.checkpoint as { phase: string }).phase === "wake",
							)
						)
							process.kill(process.pid, "SIGKILL");
					},
					end: () => {},
				});
			}
		: undefined,
	extensions: [pause],
	responses: Array.from({ length: 20 }, () =>
		crashInWake
			? fauxAssistantMessage("Saved before the crash.")
			: fauxAssistantMessage([fauxToolCall("job_pause", {})], { stopReason: "toolUse" }),
	),
});
if ((await bot.jobs.ops.list(bot.root.id)).length === 0)
	await bot.harness.commit(
		(tx) =>
			bot.jobs.ops.start(
				tx,
				bot.root.id,
				{ title: "Crash test", prompt: "Wait in the tool." },
				"crash-test",
			),
		ctx,
	);
for (;;) {
	const job = (await bot.jobs.ops.list(bot.root.id))[0];
	if (!job) throw new Error("missing job");
	const task = await bot.harness.getTask(job.task as TaskId, ctx);
	if (
		job.status === "failed" ||
		(inTool &&
			task?.state.status === "running" &&
			(task.state.checkpoint as { phase: string }).phase === "await")
	) {
		console.log(`READY ${job.status}`);
		break;
	}
	await new Promise((resolve) => setTimeout(resolve, 25));
}
setInterval(() => {}, 60_000);
