// Child process for the crash-resume test. Run directly by node:
//   node test/helpers/bot-child.ts open    — open, submit, print "SUBMISSION <id>", print "ANSWERED" if the
//                                            submission ever settles, then hang (gets SIGKILLed)
//   node test/helpers/bot-child.ts resume  — reopen, reacquire the submission, wait, print
//                                            "SETTLED <status> <text>" and "USER_INPUTS <n>"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SubmissionId } from "@earendil-works/pi-durable";
import { UserEntry } from "@earendil-works/pi-durable";
import { openFauxBot, settledAnswerText } from "./faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const mode = process.argv[2];
const dataDir = process.env.PI_BOT_DATA;
if (!dataDir) {
	console.error("PI_BOT_DATA is required");
	process.exit(2);
}

if (mode === "open") {
	const bot = await openFauxBot(dataDir, {
		slowToolMs: 2000,
		toolMarkerFile: process.env.PI_BOT_TOOL_MARKER,
	});
	// Print a marker when a tool call is running, observed via conversation.watch().
	const watch = await bot.root.watch(ctx);
	let printed = false;
	watch.start(async (call) => {
		if (call.kind !== "value" || printed) return;
		const live = call.value.docs["pi.live"] as
			| { tools?: readonly { status: string }[] }
			| undefined;
		if (live?.tools?.some((slot) => slot.status === "running")) {
			printed = true;
			console.log("TOOL_RUNNING");
		}
	});
	const submission = await bot.root.submit(
		{ type: "input", content: "run the slow tool", requestId: "crash-resume:1" },
		ctx,
	);
	console.log(`SUBMISSION ${submission.id}`);
	// If this process ever answers (it should be killed first), say so.
	void submission.wait(ctx).then((settled) => console.log(`ANSWERED ${settled.status}`));
	// Never exits on its own: the test SIGKILLs it mid-tool-call.
	setInterval(() => {}, 3_600_000);
} else if (mode === "resume") {
	const bot = await openFauxBot(dataDir, { toolMarkerFile: process.env.PI_BOT_TOOL_MARKER });
	const rawId = Number(process.env.PI_BOT_SUBMISSION_ID);
	const submission =
		Number.isFinite(rawId) && rawId > 0
			? await bot.harness.submission(rawId as SubmissionId, ctx)
			: undefined;
	if (!submission) {
		console.log(`SETTLED missing submission ${process.env.PI_BOT_SUBMISSION_ID}`);
		process.exit(1);
	}
	const settled = await submission.wait(ctx);
	const answer = await settledAnswerText(bot, settled);
	console.log(
		`SETTLED ${settled.status} ${answer ?? (settled.status === "unanswered" ? settled.reason : "")}`,
	);
	// The transcript must hold exactly one user input: the run resumed, nothing was resubmitted.
	const page = await bot.root.commit(
		(tx) => tx.scanEntries({ conversationId: bot.root.id }, 200, undefined),
		ctx,
	);
	console.log(`USER_INPUTS ${page.items.filter((entry) => UserEntry.is(entry)).length}`);
	await bot.harness.close(ctx);
	process.exit(0);
} else {
	console.error(`unknown mode: ${mode}`);
	process.exit(2);
}
