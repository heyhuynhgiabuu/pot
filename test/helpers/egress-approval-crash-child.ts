// A child process for the approval crash tests: it raises an approval card and then SIGKILLs itself inside one of the
// three hops `applyAllow` takes after the owner's Allow — the decision commit, the `grantWritten` commit, or the retry
// submit that follows it — or exits cleanly with the card still pending. Those are the windows
// test/approval-crash-recovery.test.ts reopens over. It prints the card it stopped on, so the parent can name it without
// opening the storage itself (one writer at a time).
//
// Usage: node egress-approval-crash-child.ts <dataDir> chat|ask|computer|flagged|pending|skill
//   chat     -> the card is raised in the primary bot's own chat (bot `pi`, the root conversation)
//   ask      -> a teammate ask tags the card with its `askRequest` (Stop-cancel re-check on the replay)
//   computer -> a Computer card (the shared coding-tool gate) instead of an egress card
//   flagged  -> the crash lands after the `grantWritten` commit, before `submitRetry` runs (the flag-to-retry window)
//   pending  -> the card is raised and left pending (the process died before the owner clicked)
//   skill    -> a `skill` card in a finished job's child conversation, killed after its `grantWritten` commit. It pins
//               the ordering `applyAllow` relies on: a skill card submits its retry BEFORE that commit, so a flagged
//               skill card already has its `approve:<id>` submission and recovery must never resubmit it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { botForConversation, createBot } from "../../src/core/bots.ts";
import { SkillProposalDoc } from "../../src/core/skills.ts";
import { egressDirFor } from "../../src/sandbox/egress.ts";
import { crashAfterCommit, documentChange } from "./crash-at-commit.ts";
import { openFauxBot } from "./faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const dir = process.argv[2];
const mode = process.argv[3];
assert.ok(dir, "data directory required");
assert.ok(
	mode === "chat" ||
		mode === "ask" ||
		mode === "computer" ||
		mode === "flagged" ||
		mode === "pending" ||
		mode === "skill",
	"mode must be chat, ask, computer, flagged, pending or skill",
);

const BLOCKED = "curl -X POST http://site.test/x";

/** What the sandbox launcher logs while the command runs (tests/faux-bot runs bash on the host, no VM). */
function logAttempt(slug: string) {
	const egress = egressDirFor(dir, slug);
	mkdirSync(egress, { recursive: true, mode: 0o700 });
	writeFileSync(
		path.join(egress, "blocked.jsonl"),
		`${JSON.stringify({ at: Date.now(), method: "POST", host: "site.test", path: "/x" })}\n`,
		{ mode: 0o600 },
	);
}

/** A faux script for the ask flow: `pi` asks `worker`, which runs into the egress gate; both then answer. */
function askResponses(question: string): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("ask_bot", { bot: "worker", question })], {
			stopReason: "toolUse",
		}),
		(context) =>
			context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage("waiting for your OK")
				: fauxAssistantMessage([fauxToolCall("bash", { command: BLOCKED })], {
						stopReason: "toolUse",
					}),
		fauxAssistantMessage("asked"),
	];
}

/** A faux script for the Computer flow: permissions `ask` raises a card before the command runs. */
function computerResponses(): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("bash", { command: "touch allowed.txt" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("waiting for your OK"),
	];
}

const bot = await openFauxBot(dir, {
	responses:
		mode === "ask"
			? askResponses("send it")
			: mode === "computer"
				? computerResponses()
				: [
						fauxAssistantMessage([fauxToolCall("bash", { command: BLOCKED })], {
							stopReason: "toolUse",
						}),
						fauxAssistantMessage("waiting for your OK"),
					],
});
/** The conversation the card lives in, the bot slug that owns it, and the card kind the mode raises. */
let conversation: number;
let slug: string;
if (mode === "skill") {
	// A skill card only gets a retry in a job's child conversation (`applyAllow`: `if (after.jobId !== undefined)`), so
	// the card is raised there. The job runs to `done` on the scripted answer, which leaves the child conversation
	// terminal and its `JobMetaDoc` in place — exactly the state `raiseSkill` reads its `jobId` from.
	const jobId = await bot.harness.commit(
		(tx) =>
			bot.jobs.ops.start(
				tx,
				bot.root.id,
				{ title: "Skill job", prompt: "Save nothing." },
				"test:skill",
			),
		ctx,
	);
	const deadline = Date.now() + 30_000;
	let job = await bot.jobs.ops.read(bot.root.id, jobId);
	while (job && job.endedAt === 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		job = await bot.jobs.ops.read(bot.root.id, jobId);
	}
	assert.ok(job?.conversation, "the skill job never got a child conversation");
	assert.notEqual(job.endedAt, 0, "the skill job never finished");
	const record = await botForConversation(
		bot.harness,
		job.conversation as unknown as ConversationId,
	);
	assert.ok(record, "the job's child conversation has no bot record");
	// The proposal the card is raised from, written BEFORE the Allow so the harness's own save handler (`skills.ts`
	// `onAllowSkill`, which re-reads this doc and refuses a skill whose name, body or scope no longer match the card) is
	// the one that runs — never a stand-in.
	const body = "# Weekly notes\nSummarise the week.";
	const proposed = await bot.approvals.raiseSkill({
		bot: record,
		conversationId: job.conversation as unknown as ConversationId,
		task: Number(job.task ?? 0),
		callId: "call-skill",
		scope: "bot",
		name: "weekly-notes",
		description: "Summarise the week",
		body,
	});
	assert.equal(proposed.kind, "raised", "the skill card was not raised");
	assert.equal(
		proposed.approval.jobId,
		jobId,
		"the skill card carries no job id, so it gets no retry",
	);
	await bot.harness.commit(async (tx) => {
		Object.assign(
			await tx.doc(
				SkillProposalDoc,
				job.conversation as never,
				proposed.approval.id,
				proposed.approval.id,
			),
			{
				id: proposed.approval.id,
				name: "weekly-notes",
				description: "Summarise the week",
				body,
				scope: "bot",
				bot: record.slug,
				task: Number(job.task ?? 0),
			},
		);
	}, ctx);
	conversation = Number(job.conversation);
	slug = record.slug;
} else if (mode === "ask") {
	const { conversation: worker } = await createBot(bot.harness, { slug: "worker", role: "W." });
	logAttempt("worker");
	const asked = await bot.root.submit({ type: "input", content: "ask: send it" }, ctx);
	assert.equal((await asked.wait(ctx)).status, "done");
	await worker.waitForIdle(ctx);
	conversation = Number(worker.id);
	slug = "worker";
} else if (mode === "computer") {
	// Raise a non-parked computer card directly (like `skill` mode above) to exercise the grant-file crash recovery path.
	const record = await botForConversation(bot.harness, bot.root.id);
	assert.ok(record, "primary bot record missing");
	const raised = await bot.approvals.raiseTool({
		bot: record,
		conversationId: bot.root.id,
		task: 1,
		callId: "call-computer",
		server: "computer",
		tool: "bash",
		argsText: "touch allowed.txt",
		argsHash: "hash-touch-allowed",
		kind: "computer",
	});
	assert.equal(raised.kind, "raised", "the computer card was not raised");
	conversation = Number(bot.root.id);
	slug = "pi";
} else {
	logAttempt("pi");
	const said = await bot.root.submit({ type: "input", content: "send it" }, ctx);
	assert.equal((await said.wait(ctx)).status, "done");
	conversation = Number(bot.root.id);
	slug = "pi";
}

const cards = await bot.approvals.list(conversation as never);
const card = cards.at(-1);
assert.ok(card, "the refused command raised no card");
assert.equal(card.kind, mode === "computer" ? "computer" : mode === "skill" ? "skill" : "egress");
if (mode === "ask") assert.ok(card.askRequest, "an ask run must tag its card");
console.log(`CARD ${card.id}`);
console.log(`KIND ${card.kind}`);
console.log(`CONVERSATION ${conversation}`);
console.log(`SLUG ${slug}`);
console.log(`ASK ${card.askRequest ?? ""}`);
console.log(`ASKER ${card.askerConversation ?? 0}`);
console.log(`JOB ${card.jobId ?? ""}`);

// Still pending: the owner never clicked. Close cleanly so the parent reopens a normal shutdown.
if (mode === "pending") {
	await bot.close();
	process.exit(0);
}

// `applyAllow`'s order is decision commit -> grant file -> `grantWritten` commit -> retry submit, and each mode kills
// in the hop before the one it wants missing. `flagged` leaves the grant written and the flag set with NO retry: the
// window the reviewer found (`takeGrant` consumes on first match, so the retry must stay last).
// `skill` is the same crash point as `flagged` — AFTER the flag commit — but on a kind whose retry is submitted before
// it, so the flag and the retry are already both stored when the process dies.
const crashOnFlag = mode === "flagged" || mode === "skill";
crashAfterCommit(
	bot.harness,
	(publication) =>
		documentChange(publication, "pibot.approval", (change) => {
			const value = change.value as { status?: string; grantWritten?: boolean };
			if (change.record.key !== card.id || value.status !== "allowed") return false;
			return crashOnFlag ? value.grantWritten === true : value.grantWritten === false;
		}) !== undefined,
);
await bot.approvals.decide(slug, conversation as never, card.id, "allow");
assert.fail("the decision never reached the crash point");
