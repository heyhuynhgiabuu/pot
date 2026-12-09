// M3b egress approval loop in a real VM, end to end: the model's `bash` POST is refused by the launcher's request
// policy, one approval card appears with the reason the model reads, `allow` writes the one-shot grant and the retry it
// submits really reaches the website. The same loop without a VM (a local HTTP server counts what went out) is in
// `test/approvals.test.ts`; the measurements are in `docs/m3b-spike.md`. Skipped unless PI_BOT_VM_TESTS=1 (boots a
// Linux micro-VM; the allowed request needs real network access to example.com).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { APPROVAL_ENTRY_KIND } from "../../src/core/approval-store.ts";
import { createBot } from "../../src/core/bots.ts";
import { messageText } from "../../src/core/text.ts";
import { egressDirFor, readBlocked, readGrants } from "../../src/sandbox/egress.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";

const VM_TESTS = process.env.PI_BOT_VM_TESTS === "1";
const SKIP = VM_TESTS ? false : "set PI_BOT_VM_TESTS=1";

// The body is what the model reads, so it is NOT discarded (a client that hides it loses the reason, docs/m3b-spike.md).
// `example.com` answers a POST with 405: the number proves the request left the VM and the site answered it (a policy
// refusal is a 403 with the approval sentence, so the two are never confused).
const POST =
	"curl -sS -w '\\ncode=%{http_code}' -X POST -d a=b --max-time 20 https://example.com/post; echo \" rc=$?\"";

let counter = 0;

/** The newest bash tool result text of a conversation (the guest's output, as the model read it). */
async function lastBashText(conversation: Conversation): Promise<string> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined), // newest first
		ctx,
	);
	for (const entry of page.items) {
		if (!ToolResultEntry.is(entry)) continue;
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "bash") return messageText(message);
	}
	throw new Error("no bash tool result");
}

/** Run POST through the bot's bash tool (faux model: one tool call, then a plain answer). */
async function postIn(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	conversation: Conversation,
): Promise<string> {
	bot.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: POST })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const settled = await (
		await conversation.submit(
			{ type: "input", content: "post it", requestId: `vm-egress:${++counter}` },
			ctx,
		)
	).wait(ctx);
	assert.equal(settled.status, "done");
	return lastBashText(conversation);
}

test("a bash POST in a real VM is refused, becomes one card, and the retry after 'allow' reaches the website", {
	timeout: 900_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-egress-"));
	const bot = await openFauxBot(dataDir, { sandbox: true, allowHosts: ["example.com"] });
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const dir = egressDirFor(dataDir, "alpha");

		// 1. Refused: nothing reached the site, the model reads a plain sentence, the launcher logged one attempt.
		const blocked = await postIn(bot, alpha);
		assert.match(blocked, /needs the user's approval/, `the guest must read why: ${blocked}`);
		assert.match(blocked, /Nothing was sent/);
		assert.match(blocked, /code=403/);
		// The card is the proof of the log line: the wrapper reads the channel and CLEARS it (so one command cannot
		// raise the same card twice), which is why the file is empty again here.
		assert.deepEqual(readBlocked(dir), [], "the channel is drained into the card");

		// 2. One card, naming what would be sent, pending, with the display entry in the thread.
		const cards = await bot.approvals.list(alpha.id);
		assert.equal(cards.length, 1, `one card: ${JSON.stringify(cards)}`);
		const card = cards[0];
		assert.ok(card);
		assert.equal(card.status, "pending");
		assert.equal(card.origin, "chat");
		assert.equal(card.host, "example.com");
		assert.equal(card.method, "POST");
		const page = await alpha.commit(
			(tx) => tx.scanEntries({ conversationId: alpha.id }, 50, undefined),
			ctx,
		);
		assert.ok(page.items.some((entry) => entry.kind === APPROVAL_ENTRY_KIND));

		// 3. Allow: the grant is in the launcher's file and the retry it submits really goes out (405 = the site
		//    answered a POST; a policy refusal would be a 403). The retry is a run of its own, so it needs its own
		//    scripted answers.
		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: POST })], { stopReason: "toolUse" }),
			fauxAssistantMessage("sent it"),
		]);
		const allowed = await bot.approvals.decide("alpha", alpha.id, card.id, "allow");
		assert.equal(allowed?.status, "allowed");
		await alpha.waitForIdle(ctx);
		const retried = await lastBashText(alpha);
		assert.match(retried, /code=405/, `the granted POST must reach example.com: ${retried}`);
		assert.match(retried, /rc=0/, `curl must exit cleanly: ${retried}`);
		assert.deepEqual(readGrants(dir), [], "the grant opened exactly one request");
		assert.equal(readBlocked(dir).length, 0, "the granted attempt is not logged as blocked");
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a venv's Python requests POST reaches the gate (the guest CA env is set): exactly one refusal, one card", {
	timeout: 900_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-egress-py-"));
	const bot = await openFauxBot(dataDir, {
		sandbox: true,
		allowHosts: ["example.com", "pypi.org", "files.pythonhosted.org"],
	});
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const run = async (command: string): Promise<string> => {
			bot.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const settled = await (
				await alpha.submit(
					{ type: "input", content: "go", requestId: `vm-egress-py:${++counter}` },
					ctx,
				)
			).wait(ctx);
			assert.equal(settled.status, "done");
			return lastBashText(alpha);
		};
		// requests brings its own certifi bundle; only REQUESTS_CA_BUNDLE (from guestEnv) makes it trust the sandbox CA.
		await run(
			"python3 -m venv /workspace/.venv && /workspace/.venv/bin/pip install -q requests 2>&1 | tail -2",
		);
		const out = await run(
			`/workspace/.venv/bin/python -c "import requests;r=requests.post('https://example.com/post',data={'a':'b'},timeout=20);print(r.status_code);print(r.text[:200])"`,
		);
		assert.doesNotMatch(
			out,
			/CERTIFICATE_VERIFY_FAILED|SSLError/,
			`TLS must not fail first: ${out}`,
		);
		assert.match(out, /needs the user's approval/, `the model reads why: ${out}`);
		const cards = await bot.approvals.list(alpha.id);
		assert.equal(cards.length, 1, `exactly one card: ${JSON.stringify(cards)}`);
		assert.equal(cards[0]?.host, "example.com");
		assert.equal(cards[0]?.method, "POST");
		assert.deepEqual(readBlocked(egressDirFor(dataDir, "alpha")), [], "drained into that one card");
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});
