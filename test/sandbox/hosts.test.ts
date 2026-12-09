// M2.1 per-bot egress allowlist in real VMs: bot A has `example.com` allowed, bot B inherits the (empty) global list.
// A's `curl https://example.com` gets through the request policy; B's is refused. Changing a bot's list closes its old
// VM (launcher gone) and the next tool call boots one with the new policy. Skipped unless PI_BOT_VM_TESTS=1
// (boots Linux micro-VMs; the allowed request needs real network access to example.com).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { createBot, setBotAllowHosts } from "../../src/core/bots.ts";
import { messageText } from "../../src/core/text.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { pgrepPidsSync } from "./pgrep.ts";

const VM_TESTS = process.env.PI_BOT_VM_TESTS === "1";
const SKIP = VM_TESTS ? false : "set PI_BOT_VM_TESTS=1";

/** `<http_code>` + curl exit code of `curl https://example.com` run by the bot's bash tool. */
const CURL =
	"curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com; echo \" rc=$?\"";

let counter = 0;

/** Run CURL through the conversation's bash tool (faux model) and return the newest bash result text. */
async function curlIn(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	conversation: Conversation,
): Promise<{ code: string; rc: number; text: string }> {
	bot.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: CURL })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const settled = await (
		await conversation.submit(
			{ type: "input", content: "curl", requestId: `vm-hosts:${++counter}` },
			ctx,
		)
	).wait(ctx);
	assert.equal(settled.status, "done");
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined), // newest first
		ctx,
	);
	for (const entry of page.items) {
		if (!ToolResultEntry.is(entry)) continue;
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || message.toolName !== "bash") continue;
		const text = messageText(message);
		const m = /(\d{3}) rc=(\d+)/.exec(text);
		return { code: m?.[1] ?? "ERR", rc: m ? Number(m[2]) : -1, text };
	}
	throw new Error("no bash tool result");
}

const refused = (r: { code: string; rc: number }) => r.code === "403" || r.rc !== 0;

test("per-bot allowlist: A (example.com) passes the policy, B (inherits the empty global list) is refused; changing A's list restarts its VM", {
	timeout: 900_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-hosts-"));
	const diskOf = (slug: string) => path.join(dataDir, "state", "vm", `${slug}.raw`);
	const bot = await openFauxBot(dataDir, { sandbox: true, allowHosts: [] });
	try {
		const { conversation: alpha } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		const { conversation: beta } = await createBot(bot.harness, { slug: "beta", role: "B." });
		await setBotAllowHosts(bot, "alpha", ["example.com"]);

		const a = await curlIn(bot, alpha);
		assert.equal(
			a.code,
			"200",
			`alpha: example.com is on its list and must get through: ${a.text}`,
		);
		assert.equal(a.rc, 0, `alpha: curl must succeed: ${a.text}`);
		const b = await curlIn(bot, beta);
		assert.ok(
			refused(b),
			`beta inherits the empty global list: example.com must be refused: ${b.text}`,
		);

		// Remove A's own list (inherit = empty): its old VM is closed before setBotAllowHosts returns, and the next
		// tool call boots a fresh VM whose policy now refuses example.com.
		const before = pgrepPidsSync(diskOf("alpha"));
		assert.ok(before && before.length > 0, "alpha's VM launcher is running before the change");
		await setBotAllowHosts(bot, "alpha", undefined);
		assert.deepEqual(
			pgrepPidsSync(diskOf("alpha")),
			[],
			"alpha's old launcher is gone after the change",
		);
		const again = await curlIn(bot, alpha);
		assert.ok(refused(again), `alpha now inherits the empty list: ${again.text}`);

		// And back: a new own list is honored by the VM booted for it.
		await setBotAllowHosts(bot, "alpha", ["example.com"]);
		assert.deepEqual(pgrepPidsSync(diskOf("alpha")), []);
		const third = await curlIn(bot, alpha);
		assert.equal(third.code, "200", `alpha again allowed: ${third.text}`);

		await bot.close();
		for (const slug of ["alpha", "beta"]) {
			assert.deepEqual(pgrepPidsSync(diskOf(slug)), [], `${slug} VM must be gone after close`);
		}
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});
