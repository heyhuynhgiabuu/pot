// Jobs S3 (docs/jobs-design.md Slice 3): a blocked job waits needs-you on the card in its CHILD conversation, mirrored
// into the parent chat as a display-only `approval-ref`; Allow resumes the turn, Deny fails the job with the note.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
	APPROVAL_REF_ENTRY_KIND,
	ApprovalDoc,
	ApprovalIndexDoc,
} from "../src/core/approval-store.ts";
import {
	APPROVAL_DECISION_ENTRY_KIND,
	APPROVAL_RETRY_ENTRY_KIND,
	APPROVAL_TTL_MS,
} from "../src/core/approvals.ts";
import { botForConversation, createBot } from "../src/core/bots.ts";
import { addComputerGrant, COMPUTER_GRANT_TTL_MS } from "../src/core/computer-grants.ts";
import { addConnectorGrant, CONNECTOR_GRANT_TTL_MS } from "../src/core/connector-grants.ts";
import { setPermissions } from "../src/core/permissions-store.ts";
import { readRunReceipt } from "../src/core/run-receipt.ts";
import { stopBackground } from "../src/core/stop-all.ts";
import { messageText } from "../src/core/text.ts";
import { egressDirFor } from "../src/sandbox/egress.ts";
import { runDirectory } from "../src/sandbox/run-folders.ts";
import { decideApprovalApi, pendingApprovalsApi } from "../src/web/approvals-api.ts";
import { HttpError } from "../src/web/http.ts";
import { type JobFixture, jobFixture } from "./helpers/jobs-fixture.ts";

const ctx = BACKGROUND_CONTEXT;

/** The child's turn: a `write` that computer:"ask" blocks into a card, then an answer; after Allow, the retry succeeds. */
const reply: FauxResponseStep = (context) => {
	const last = context.messages.at(-1);
	if (last?.role === "toolResult") {
		return messageText(last).includes("needs your approval")
			? fauxAssistantMessage("I need your approval to write the file.")
			: fauxAssistantMessage("Finished the job with evidence.");
	}
	return fauxAssistantMessage(
		[
			fauxToolCall("write", {
				path: "approval-required.txt",
				content: "written after approval",
			}),
		],
		{ stopReason: "toolUse" },
	);
};

async function blockedJob(f: JobFixture) {
	await setPermissions(f.bot().harness, { computer: "ask" });
	f.bot().faux.setResponses(Array.from({ length: 20 }, () => reply));
	const id = await f.start();
	await f.wait(
		async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.status === "needs-you",
	);
	const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
	assert.ok(job);
	return { id, childId: job.conversation as ConversationId };
}

test("a blocked job waits needs-you; the card stays on the child and is mirrored into the parent chat", async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const cards = await f.bot().approvals.list(childId);
		assert.equal(cards.length, 1);
		assert.equal(cards[0]?.status, "pending");
		assert.equal(cards[0]?.jobId, id);
		assert.equal(existsSync(path.join(f.dir, "workspace", "pi", "approval-required.txt")), false);
		// The parent's copy is display-only: a `pibot.approval-ref` entry naming the child conversation and the job.
		const ref = (await f.bot().root.entries({}, 100, undefined, ctx)).items.find(
			(entry) => entry.kind === APPROVAL_REF_ENTRY_KIND,
		);
		assert.ok(ref);
		assert.deepEqual(ref.data, {
			id: cards[0]?.id,
			conversation: Number(childId),
			jobId: id,
		});
		// `GET /api/approvals` covers the job's conversation: the card is pending there, with its job context.
		const listed = await pendingApprovalsApi(f.bot());
		const json = listed.json as { approvals: { id: string; jobId?: string; jobTitle?: string }[] };
		assert.deepEqual(
			json.approvals.map((a) => a.id),
			[cards[0]?.id],
		);
		assert.equal(json.approvals[0]?.jobId, id);
		assert.equal(json.approvals[0]?.jobTitle, "Research");
	});
});

test("Allow resumes the child's turn and the job finishes", { timeout: 15000 }, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const card = (await f.bot().approvals.list(childId))[0];
		assert.ok(card);
		const after = await f.bot().approvals.decide("pi", childId, card.id, "allow");
		assert.equal(after?.status, "allowed");
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "done");
		assert.match(job?.summary ?? "", /Finished the job with evidence\./);
		assert.ok(job);
		const output = runDirectory(path.join(f.dir, "state", "vm", "pi.raw.runs"), id, id, false);
		assert.equal(existsSync(path.join(output, "approval-required.txt")), true);
		const receipt = await readRunReceipt(f.bot().harness, job, f.timers.now);
		assert.deepEqual(receipt.approvals, [
			{
				id: card.id,
				kind: "computer",
				askedAt: card.at,
				status: "allowed",
				decidedAt: after?.decidedAt,
			},
		]);
		assert.ok(
			receipt.commands.some(
				({ name, preview }) => name === "write" && preview === "approval-required.txt",
			),
		);
		// The decision is written to both: the child entry and the parent's mirrored decision entry.
		const parentDecision = (await f.bot().root.entries({}, 100, undefined, ctx)).items.find(
			(entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND,
		);
		assert.deepEqual(parentDecision?.data, {
			id: card.id,
			status: "allowed",
			conversation: Number(childId),
			jobId: id,
		});
	});
});

test("Deny fails the job with the note and leaves nothing written", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const card = (await f.bot().approvals.list(childId))[0];
		assert.ok(card);
		// The same checks the POST route runs: the card's job conversation is one of the bot's card conversations.
		const result = await decideApprovalApi(f.bot(), "pi", card.id, {
			conversation: Number(childId),
			decision: "deny",
		});
		assert.equal(result.status, 200);
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "failed");
		assert.equal(job?.error, "you denied the approval it was waiting for (write computer)");
		assert.equal(existsSync(path.join(f.dir, "workspace", "pi", "approval-required.txt")), false);
	});
});

test("a message in the parent chat leaves the job's card pending", { timeout: 15000 }, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		f.bot().faux.setResponses([fauxAssistantMessage("Just chatting.")]);
		const sent = await f.bot().approvals.submitUserMessage(f.bot().root, {
			type: "input",
			content: "Meanwhile in the parent chat",
			requestId: "parent-chat",
		});
		await sent.wait(ctx);
		const card = (await f.bot().approvals.list(childId))[0];
		assert.equal(card?.status, "pending");
		assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, id))?.status, "needs-you");
	});
});

test("Stop cancels the job and its card", { timeout: 15000 }, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const result = await stopBackground(f.bot().harness, f.bot().root.id);
		assert.ok(result.stopped.some((line) => line.includes("Research")));
		assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, id))?.status, "cancelled");
		const card = (await f.bot().approvals.list(childId))[0];
		assert.equal(card?.status, "cancelled");
		// The parent's mirror hears the cancel live: its own decision entry on the parent stream.
		const decision = (await f.bot().root.entries({}, 100, undefined, ctx)).items.find(
			(entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND,
		);
		assert.deepEqual(decision?.data, {
			id: card?.id,
			status: "cancelled",
			conversation: Number(childId),
			jobId: id,
		});
	});
});

test("a restart while needs-you keeps the card; Allow still resumes", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		await f.reopen();
		// A reopen restores the fixture's default responses; the job's model script must be re-set.
		f.bot().faux.setResponses(Array.from({ length: 20 }, () => reply));
		await f.wait(
			async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.status === "needs-you",
		);
		const card = (await f.bot().approvals.list(childId))[0];
		assert.equal(card?.status, "pending");
		assert.equal(card?.jobId, id);
		await f.bot().approvals.decide("pi", childId, card.id, "allow");
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		assert.equal((await f.bot().jobs.ops.read(f.bot().root.id, id))?.status, "done");
	});
});

test("an unanswered card follows the TTL: expiry fails the job with the note", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		await f.timers.advance(APPROVAL_TTL_MS + 1);
		// The job's own await loop sweeps its due cards: expiry works with no open tab polling.
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "failed");
		assert.equal(job?.error, "the approval it was waiting for expired unanswered");
		const card = (await f.bot().approvals.list(childId))[0];
		assert.equal(card?.status, "expired");
		const decision = (await f.bot().root.entries({}, 100, undefined, ctx)).items.find(
			(entry) => entry.kind === APPROVAL_DECISION_ENTRY_KIND,
		);
		assert.deepEqual(decision?.data, {
			id: card?.id,
			status: "expired",
			conversation: Number(childId),
			jobId: id,
		});
	});
});

test("waiting for a decision counts toward the job deadline", { timeout: 15000 }, async () => {
	await jobFixture(
		async (f) => {
			const { id, childId } = await blockedJob(f);
			await f.timers.advance(60001);
			await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
			const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
			assert.equal(job?.status, "failed");
			assert.match(job?.error ?? "", /took longer than 1 minutes/);
			// Finalizing cancels the waiting card.
			assert.equal((await f.bot().harness.snapshot(ApprovalIndexDoc, childId, ctx))?.ids.length, 1);
			const card = (await f.bot().approvals.list(childId))[0];
			assert.equal(card?.status, "cancelled");
		},
		{ deadline: 60000 },
	);
});

test("denying one card while a sibling is allowed still ends the job failed with the note", async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		const record = await botForConversation(f.bot().harness, childId);
		assert.ok(record);
		const second = await f.bot().approvals.raiseTool({
			bot: record,
			conversationId: childId,
			task: Number(job?.task ?? 0),
			callId: "call-2",
			server: "notes",
			tool: "save",
			argsText: "note-2",
			argsHash: "h2",
		});
		assert.equal(second.kind, "raised");
		await f.bot().approvals.decide("pi", childId, "a1", "deny");
		await f.bot().approvals.decide("pi", childId, second.approval.id, "allow");
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const done = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(done?.status, "failed");
		assert.equal(done?.error, "you denied the approval it was waiting for (write computer)");
	});
});

test("a denied sibling beats an earlier expired card in the job's error", async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const record = await botForConversation(f.bot().harness, childId);
		assert.ok(record);
		const second = await f.bot().approvals.raiseTool({
			bot: record,
			conversationId: childId,
			task: 0,
			callId: "second",
			server: "notes",
			tool: "save",
			argsText: "note",
			argsHash: "hash",
		});
		assert.equal(second.kind, "raised");
		await f.bot().harness.commit(async (tx) => {
			(await tx.doc(ApprovalDoc, childId, "a1", "a1")).status = "expired";
			(await tx.doc(ApprovalDoc, childId, second.approval.id, second.approval.id)).status =
				"denied";
		}, ctx);
		await f.wait(
			async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.status === "failed",
		);
		assert.match(
			(await f.bot().jobs.ops.read(f.bot().root.id, id))?.error ?? "",
			/^you denied the approval/,
		);
	});
});

test("a restart after Deny ends the job failed, never done", { timeout: 15000 }, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		// Deny BEFORE the restart: the reopened task must reconstruct the refusal from stored docs, not memory.
		await f.bot().approvals.decide("pi", childId, "a1", "deny");
		await f.reopen();
		f.bot().faux.setResponses(Array.from({ length: 20 }, () => reply));
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "failed");
		assert.equal(job?.error, "you denied the approval it was waiting for (write computer)");
	});
});

test("Allow on a job's skill card submits the retry that wakes the child turn", async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		const record = await botForConversation(f.bot().harness, childId);
		assert.ok(record);
		// Stand in for the real save handler: the fixture has no skill store to write into.
		f.bot().approvals.onAllowSkill(() => Promise.resolve());
		const proposed = await f.bot().approvals.raiseSkill({
			bot: record,
			conversationId: childId,
			task: Number(job?.task ?? 0),
			callId: "call-1",
			scope: "bot",
			name: "weekly-notes",
			description: "Summarise the week",
			body: "# Weekly notes\nSummarise.",
		});
		assert.equal(proposed.kind, "raised");
		assert.equal(proposed.approval.jobId, id);
		await f.bot().approvals.decide("pi", childId, proposed.approval.id, "allow");
		const retry = await f
			.bot()
			.harness.commit(
				(tx) => tx.submissionByRequest(childId, `approve:${proposed.approval.id}`),
				ctx,
			);
		assert.ok(retry, "the allowed skill card must leave a retry submission for the job to join");
	});
});

test("a restart while needs-you then expiry fails the job with the note", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		await f.reopen();
		f.bot().faux.setResponses(Array.from({ length: 20 }, () => reply));
		await f.timers.advance(APPROVAL_TTL_MS + 1);
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "failed");
		assert.equal(job?.error, "the approval it was waiting for expired unanswered");
		assert.equal((await f.bot().approvals.list(childId))[0]?.status, "expired");
	});
});

test("decisions refuse the wrong slug, the parent conversation and another job's card", async () => {
	await jobFixture(
		async (f) => {
			const { childId } = await blockedJob(f);
			const card = (await f.bot().approvals.list(childId))[0];
			assert.ok(card);
			const notFound = (error: unknown) => error instanceof HttpError && error.status === 404;
			// Another bot's slug knows nothing of pi's job conversation.
			await createBot(f.bot().harness, { slug: "alpha", role: "A." });
			await assert.rejects(
				decideApprovalApi(f.bot(), "alpha", card.id, {
					conversation: Number(childId),
					decision: "allow",
				}),
				notFound,
			);
			// The parent's id names only the display-only mirror ref — never the card's conversation.
			await assert.rejects(
				decideApprovalApi(f.bot(), "pi", card.id, {
					conversation: Number(f.bot().root.id),
					decision: "deny",
				}),
				notFound,
			);
			// Another bot's job card is not decidable through the first job's child conversation
			// (same-bot jobs serialize, so it must be a second bot's).
			const { conversation: scoutChat } = await createBot(f.bot().harness, {
				slug: "scout",
				role: "S.",
			});
			const id2 = await f.start("scout:1", scoutChat.id);
			await f.timers.advance(2000); // the queue poll dispatches it beside the first
			await f.wait(
				async () => (await f.bot().jobs.ops.read(scoutChat.id, id2))?.status === "needs-you",
			);
			const child2 = (await f.bot().jobs.ops.read(scoutChat.id, id2))
				?.conversation as ConversationId;
			const card2 = (await f.bot().approvals.list(child2))[0];
			assert.ok(card2);
			// Approval ids are per-conversation ("a1" everywhere), so give scout's child a second card.
			const scoutRecord = await botForConversation(f.bot().harness, child2);
			assert.ok(scoutRecord);
			const extra = await f.bot().approvals.raiseTool({
				bot: scoutRecord,
				conversationId: child2,
				task: Number(card2.task ?? 0),
				callId: "call-x",
				server: "notes",
				tool: "save",
				argsText: "note-x",
				argsHash: "hx",
			});
			assert.equal(extra.kind, "raised");
			await assert.rejects(
				decideApprovalApi(f.bot(), "pi", extra.approval.id, {
					conversation: Number(childId),
					decision: "deny",
				}),
				notFound,
			);
			// Through its own conversation the first card still decides.
			const ok = await decideApprovalApi(f.bot(), "pi", card.id, {
				conversation: Number(childId),
				decision: "deny",
			});
			assert.equal(ok.status, 200);
		},
		{ maxRunningVms: 3 },
	);
});

test("an imported bot's computer-ask floor holds inside a job's child", async () => {
	await jobFixture(async (f) => {
		// The same shape template import creates: no websites of its own, notes seeded by the caller.
		const { conversation } = await createBot(f.bot().harness, {
			slug: "imported",
			role: "I.",
			allowHosts: [],
		});
		await setPermissions(f.bot().harness, { computer: "ask" });
		f.bot().faux.setResponses(Array.from({ length: 20 }, () => reply));
		const id = await f.start("test:imported", conversation.id);
		await f.wait(
			async () => (await f.bot().jobs.ops.read(conversation.id, id))?.status === "needs-you",
		);
		const job = await f.bot().jobs.ops.read(conversation.id, id);
		const childId = job?.conversation as ConversationId;
		const card = (await f.bot().approvals.list(childId))[0];
		assert.equal(card?.status, "pending");
		assert.equal(card?.jobId, id);
		assert.equal(card?.kind, "computer");
	});
});

test("an Allow whose retry cannot be admitted fails the job promptly", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const card = (await f.bot().approvals.list(childId))[0];
		assert.ok(card);
		// `decide` crashed between the decision and the retry admission: the card is `allowed`, no
		// `approve:<id>` submission exists — the job re-submits it itself.
		await f.bot().harness.commit(async (tx) => {
			const doc = await tx.doc(ApprovalDoc, childId, card.id, card.id);
			doc.status = "allowed";
			doc.decidedBy = "user";
			doc.decidedAt = f.timers.now;
			return undefined;
		}, ctx);
		// A busy child refuses the job's re-submit (`whenBusy: "reject"`): the refusal ends the job.
		f.bot().faux.setResponses([
			fauxAssistantMessage([fauxToolCall("job_gate", {})], { stopReason: "toolUse" }),
		]);
		const child = await f.bot().harness.conversation(childId, ctx);
		await child?.submit({ type: "input", content: "wait on the gate", requestId: "busy" }, ctx);
		await f.wait(async () => f.calls() > 0);
		// Two check-in wakes: the first misses the retry, the second re-submits and is rejected.
		await f.timers.advance(10 * 60_000 + 1);
		await f.timers.advance(10 * 60_000 + 1);
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "failed");
		assert.equal(
			job?.error,
			"the retry after your Allow could not be admitted; the job ended unanswered",
		);
	});
});

test("recovery admits every missed retry: a sibling queues behind the first, never swallowed", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const first = (await f.bot().approvals.list(childId))[0];
		assert.ok(first);
		// A second pending card on the same job child.
		const record = await botForConversation(f.bot().harness, childId);
		assert.ok(record);
		const second = await f.bot().approvals.raiseTool({
			bot: record,
			conversationId: childId,
			task: Number(first.task ?? 0),
			callId: "call-2",
			server: "notes",
			tool: "save",
			argsText: "note-2",
			argsHash: "h2",
		});
		assert.equal(second.kind, "raised");
		// `decide` crashed on both cards after the decision and grant, before its retry admission.
		const grantDir = egressDirFor(f.dir, "pi");
		for (const card of [first, second.approval]) {
			if (card.kind === "computer")
				addComputerGrant(grantDir, {
					id: card.id,
					tool: card.method,
					argsHash: card.argsHash,
					expiresAt: f.timers.now + COMPUTER_GRANT_TTL_MS,
				});
			else
				addConnectorGrant(grantDir, {
					id: card.id,
					server: card.host,
					tool: card.method,
					argsHash: card.argsHash,
					expiresAt: f.timers.now + CONNECTOR_GRANT_TTL_MS,
				});
		}
		await f.bot().harness.commit(async (tx) => {
			for (const cardId of [first.id, second.approval.id]) {
				const doc = await tx.doc(ApprovalDoc, childId, cardId, cardId);
				doc.status = "allowed";
				doc.decidedBy = "user";
				doc.decidedAt = f.timers.now;
				doc.grantWritten = true;
			}
			return undefined;
		}, ctx);
		// The first retry's turn retries the gated `write` (grant in place), then finishes; the queued
		// sibling retry just reports done — no new gated call.
		f.bot().faux.setResponses([
			(context) =>
				context.messages.at(-1)?.role === "toolResult"
					? fauxAssistantMessage("Finished the job with evidence.")
					: fauxAssistantMessage(
							[
								fauxToolCall("write", {
									path: "approval-required.txt",
									content: "written after approval",
								}),
							],
							{ stopReason: "toolUse" },
						),
			fauxAssistantMessage("Finished the job with evidence."),
			fauxAssistantMessage("Finished the job with evidence."),
		]);
		// Two check-in wakes: the first misses the retries, the second re-submits them — the first
		// admission makes the child busy, so the sibling queues instead of rejecting.
		await f.timers.advance(10 * 60_000 + 1);
		await f.timers.advance(10 * 60_000 + 1);
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "done");
		// Both retries were admitted: each carries its own retry entry on the child.
		const child = await f.bot().harness.conversation(childId, ctx);
		const entries = (await child?.entries({}, 200, undefined, ctx))?.items ?? [];
		const retries = entries
			.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND)
			.map((entry) => (entry.data as { id?: string }).id)
			.sort();
		assert.deepEqual(retries, [first.id, second.approval.id].sort());
	});
});

test("a restart between sibling retry admissions still admits the missing retry", {
	timeout: 15000,
}, async () => {
	await jobFixture(async (f) => {
		const { id, childId } = await blockedJob(f);
		const first = (await f.bot().approvals.list(childId))[0];
		assert.ok(first);
		const record = await botForConversation(f.bot().harness, childId);
		assert.ok(record);
		const second = await f.bot().approvals.raiseTool({
			bot: record,
			conversationId: childId,
			task: Number(first.task ?? 0),
			callId: "call-2",
			server: "notes",
			tool: "save",
			argsText: "note-2",
			argsHash: "h2",
		});
		assert.equal(second.kind, "raised");
		// `decide` admits the first card's retry and writes its grant; for the sibling it crashed after
		// the decision and grant, before the retry admission.
		await f.bot().approvals.decide("pi", childId, first.id, "allow");
		addConnectorGrant(egressDirFor(f.dir, "pi"), {
			id: second.approval.id,
			server: second.approval.host,
			tool: second.approval.method,
			argsHash: second.approval.argsHash,
			expiresAt: f.timers.now + CONNECTOR_GRANT_TTL_MS,
		});
		await f.bot().harness.commit(async (tx) => {
			const doc = await tx.doc(ApprovalDoc, childId, second.approval.id, second.approval.id);
			doc.status = "allowed";
			doc.decidedBy = "user";
			doc.decidedAt = f.timers.now;
			doc.grantWritten = true;
			return undefined;
		}, ctx);
		// The restart drops the loop's in-memory miss state; recovery must find the first retry's
		// submission, re-submit the missing sibling behind it and never reject on its own sibling.
		await f.reopen();
		// The child is busy on a gate turn through the recovery poll; the queued turns run in order:
		// the gate, the first retry (its grant retries the write), then the sibling's queued retry.
		f.bot().faux.setResponses([
			fauxAssistantMessage([fauxToolCall("job_gate", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Finished the gate turn."),
			fauxAssistantMessage("Finished the job with evidence."),
			fauxAssistantMessage("Finished the job with evidence."),
		]);
		const childConv = await f.bot().harness.conversation(childId, ctx);
		await childConv?.submit({ type: "input", content: "wait on the gate", requestId: "busy" }, ctx);
		await f.wait(async () => f.calls() > 0);
		// Wakes: miss, then re-submit while the child is busy, then drain the queued turns.
		await f.timers.advance(10 * 60_000 + 1);
		await f.timers.advance(10 * 60_000 + 1);
		f.release();
		await f.timers.advance(10 * 60_000 + 1);
		await f.wait(async () => (await f.bot().jobs.ops.read(f.bot().root.id, id))?.endedAt !== 0);
		const job = await f.bot().jobs.ops.read(f.bot().root.id, id);
		assert.equal(job?.status, "done");
		const child = await f.bot().harness.conversation(childId, ctx);
		const entries = (await child?.entries({}, 200, undefined, ctx))?.items ?? [];
		const retries = entries
			.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND)
			.map((entry) => (entry.data as { id?: string }).id)
			.sort();
		assert.deepEqual(retries, [first.id, second.approval.id].sort());
	});
});
