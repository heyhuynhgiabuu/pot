// Jobs S4: preserve one routine job and its needs-you approval through repeated process crashes.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TaskId } from "@earendil-works/pi-durable";
import { setPermissions } from "../../src/core/permissions-store.ts";
import { readRoutine } from "../../src/core/routine-store.ts";
import { routineJitterMs } from "../../src/core/routines.ts";
import { until } from "../web/helpers.ts";
import { openFauxBot } from "./faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const dir = process.argv[2];
if (!dir) throw new Error("data directory required");
const now = () => 1_800_000_000_000;
const bot = await openFauxBot(dir, {
	now,
	responses: Array.from(
		{ length: 20 },
		() => (context) =>
			context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage("Waiting for approval")
				: fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], {
						stopReason: "toolUse",
					}),
	),
});
if (!(await readRoutine(bot.harness, bot.root.id, "r1"))) {
	await setPermissions(bot.harness, { computer: "ask" });
	const created = await bot.harness.commit(
		(tx) =>
			bot.routines.ops.create(
				tx,
				bot.root.id,
				{ name: "Needs you", prompt: "Read files", schedule: { kind: "every", minutes: 5 } },
				now() - 5 * 60_000 - routineJitterMs(bot.root.id, "r1"),
				0,
			),
		ctx,
	);
	if (created.error) throw new Error(created.text);
}
await until(async () => {
	const routine = await readRoutine(bot.harness, bot.root.id, "r1");
	const fire = routine?.pending
		? await bot.harness.getTask(routine.pending.task as TaskId, ctx)
		: undefined;
	const job = (await bot.jobs.ops.list(bot.root.id))[0];
	const jobTask = job ? await bot.harness.getTask(job.task as TaskId, ctx) : undefined;
	if (job?.status === "failed") throw new Error(job.error);
	return (
		job?.status === "needs-you" &&
		(jobTask?.restarts ?? 0) === 0 &&
		fire?.state.status === "running" &&
		(fire.state.checkpoint as { phase: string }).phase === "job" &&
		(fire.restarts ?? 0) === 0
	);
}, 10000).catch(async (error) => {
	const routine = await readRoutine(bot.harness, bot.root.id, "r1");
	const fire = routine?.pending
		? await bot.harness.getTask(routine.pending.task as TaskId, ctx)
		: undefined;
	const jobs = await bot.jobs.ops.list(bot.root.id);
	throw new Error(
		`${error.message}: ${JSON.stringify({ pending: routine?.pending, fire: fire?.state, restarts: fire?.restarts, jobs: jobs.map((job) => ({ id: job.id, status: job.status, error: job.error })) })}`,
	);
});
console.log("READY");
setInterval(() => {}, 60_000);
