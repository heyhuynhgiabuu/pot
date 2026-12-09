// Child process for the sandbox crash-resume test (port of spikes/s1-gondolin/crash-resume.mjs).
// Run directly by node; the sandbox VM is created through openFauxBot (sandbox: true):
//   node test/sandbox/vm-child.ts open    — open, submit a bash run, print "SUBMISSION <id>", print
//                                           "TOOL_RUNNING" once a tool runs, then hang (gets SIGKILLed)
//   node test/sandbox/vm-child.ts resume  — reopen, reacquire the submission, wait, print
//                                           "SETTLED <status>", "USER_INPUTS <n>", "MARKER_LINES <n>"
//                                           and "TOOL_RESULTS <…>"
import { readFileSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { SubmissionId } from "@earendil-works/pi-durable";
import { ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { childPidsSync, pgrepPidsSync, pidAliveSync } from "./pgrep.ts";

const ctx = BACKGROUND_CONTEXT;
const mode = process.argv[2];
const dataDir = process.env.PI_BOT_DATA;
if (!dataDir) {
	console.error("PI_BOT_DATA is required");
	process.exit(2);
}
const markerPath = path.join(dataDir, "workspace", "pi", "marker");

/** Deterministic across processes: a bash run that writes the marker, then sleeps; then a final answer. */
function responses(): FauxResponseStep[] {
	const step: FauxResponseStep = (context) =>
		context.messages.at(-1)?.role === "toolResult"
			? fauxAssistantMessage("FINAL_ANSWER")
			: fauxAssistantMessage(
					[
						fauxToolCall("bash", {
							command: `echo run >> /workspace/marker; sleep ${process.env.PI_BOT_CHILD_SLEEP ?? "6"}; echo slept-ok`,
						}),
					],
					{ stopReason: "toolUse" },
				);
	return [step, step, step];
}

if (mode === "open") {
	const bot = await openFauxBot(dataDir, { responses: responses(), sandbox: true, allowHosts: [] });
	const watch = await bot.root.watch(ctx);
	let shown = false;
	watch.start(async (call) => {
		if (call.kind !== "value" || shown) return;
		const live = call.value.docs["pi.live"] as
			| { tools?: readonly { status: string }[] }
			| undefined;
		if (live?.tools?.some((slot) => slot.status === "running")) {
			shown = true;
			console.log("TOOL_RUNNING");
		}
	});
	const submission = await bot.root.submit(
		{ type: "input", content: "run bash in the VM", requestId: "vm-crash:1" },
		ctx,
	);
	console.log(`SUBMISSION ${submission.id}`);
	// If this process ever answers (it should be killed first), say so.
	void submission.wait(ctx).then((settled) => console.log(`ANSWERED ${settled.status}`));
	// Never exits on its own: the test SIGKILLs it while bash sleeps in the VM.
	setInterval(() => {}, 3_600_000);
} else if (mode === "resume") {
	const bot = await openFauxBot(dataDir, { responses: responses(), sandbox: true, allowHosts: [] });
	const submission = await bot.harness.submission(
		Number(process.env.PI_BOT_SUBMISSION_ID) as SubmissionId,
		ctx,
	);
	if (!submission) {
		console.log(`SETTLED missing submission ${process.env.PI_BOT_SUBMISSION_ID}`);
		await bot.close();
		process.exit(1);
	}
	const settled = await submission.wait(ctx);
	console.log(`SETTLED ${settled.status}`);
	const page = await bot.root.commit(
		(tx) => tx.scanEntries({ conversationId: bot.root.id }, 200, undefined),
		ctx,
	);
	console.log(`USER_INPUTS ${page.items.filter((entry) => UserEntry.is(entry)).length}`);
	// The guest wrote the marker once before the kill; a rerun would append a second line.
	const markerLines = existsMarker()
		? readFileSync(markerPath, "utf8").split("\n").filter(Boolean).length
		: 0;
	console.log(`MARKER_LINES ${markerLines}`);
	const toolResults = page.items
		.filter((entry) => ToolResultEntry.is(entry))
		.map((entry) =>
			JSON.stringify([
				...(entry.data?.diagnostics?.map((d) => d.message) ?? []),
				...(entry.model?.[0]?.role === "toolResult"
					? entry.model[0].content.map((c) => (c.type === "text" ? c.text : ""))
					: []),
			]),
		);
	console.log(`TOOL_RESULTS ${toolResults.join(" | ")}`);
	await bot.close();
	process.exit(0);
} else if (mode === "sigint") {
	// Mirrors the CLI's Ctrl-C: the whole process group gets SIGINT (the test sends it with
	// kill -INT -<pgid>). Reports whether the VM survived, aborts the in-flight tool through the
	// harness, reports how it ended, then closes (the CLI's shutdown path) and exits 130.
	const disk = path.join(dataDir, "state", "vm", "pi.raw");
	const bot = await openFauxBot(dataDir, { responses: responses(), sandbox: true, allowHosts: [] });
	const watch = await bot.root.watch(ctx);
	let shown = false;
	watch.start(async (call) => {
		if (call.kind !== "value" || shown) return;
		const live = call.value.docs["pi.live"] as
			| { tools?: readonly { status: string }[] }
			| undefined;
		if (live?.tools?.some((slot) => slot.status === "running")) {
			shown = true;
			console.log("TOOL_RUNNING");
		}
	});
	const submission = await bot.root.submit(
		{ type: "input", content: "run bash in the VM", requestId: "vm-sigint:1" },
		ctx,
	);
	const vmAlive = () => {
		const owners = pgrepPidsSync(disk) ?? [];
		const procs = [...owners, ...owners.flatMap((pid) => childPidsSync(pid) ?? [])];
		return procs.length >= 3 && procs.every((pid) => pidAliveSync(pid));
	};
	process.on("SIGINT", () => {
		void (async () => {
			console.log(`SIGINT_VM_ALIVE ${vmAlive()}`);
			await bot.root.abort(ctx);
			const settled = await submission.wait(ctx);
			console.log(`SETTLED ${settled.status}`);
			console.log(`SETTLED_JSON ${JSON.stringify(settled)}`);
			const page = await bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 200, undefined),
				ctx,
			);
			for (const entry of page.items.filter((e) => ToolResultEntry.is(e))) {
				console.log(`TOOL_RESULT ${JSON.stringify(entry.model)}`);
				console.log(`TOOL_DATA ${JSON.stringify(entry.data)}`);
			}
			console.log(`AFTER_ABORT_VM_ALIVE ${vmAlive()}`);
			await bot.close();
			console.log("CLOSED");
			process.exit(130);
		})();
	});
	console.log("READY");
	setInterval(() => {}, 3_600_000);
} else {
	console.error(`unknown mode: ${mode}`);
	process.exit(2);
}

function existsMarker(): boolean {
	try {
		readFileSync(markerPath);
		return true;
	} catch {
		return false;
	}
}
