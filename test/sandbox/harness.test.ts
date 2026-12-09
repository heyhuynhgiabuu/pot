// M0.5 harness-level sandbox check: the REAL bash tool, driven by a faux tool call, must run
// with the guest's fixed environment in sandbox mode — the host-derived allow-list must not
// leak host PATH/HOME/TMPDIR/... into the guest (it broke mktemp). Skipped unless
// PI_BOT_VM_TESTS=1.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { messageText } from "../../src/core/text.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";

const VM_TESTS = process.env.PI_BOT_VM_TESTS === "1";
const SKIP = VM_TESTS ? false : "set PI_BOT_VM_TESTS=1";

/** The text of the first tool result named `toolName` in the root transcript. */
async function toolResultText(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	toolName: string,
): Promise<string | undefined> {
	const page = await bot.root.commit(
		(tx) => tx.scanEntries({ conversationId: bot.root.id }, 200, undefined),
		ctx,
	);
	for (const entry of page.items) {
		if (!ToolResultEntry.is(entry)) continue;
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === toolName)
			return messageText(message);
	}
	return undefined;
}

test("sandboxed bash runs with the guest's fixed env and a working mktemp", {
	timeout: 300_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-harness-"));
	try {
		const bot = await openFauxBot(dataDir, {
			responses: [
				fauxAssistantMessage([fauxToolCall("bash", { command: "echo $HOME $TMPDIR; mktemp" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			],
			sandbox: true,
			allowHosts: [],
		});
		const submission = await bot.root.submit(
			{ type: "input", content: "check the bash environment", requestId: "vm-harness:1" },
			ctx,
		);
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done");

		const output = await toolResultText(bot, "bash");
		assert.ok(output, "no bash tool result");
		assert.match(
			output,
			/^\/root ?$/m,
			`$HOME must be the guest's /root: ${JSON.stringify(output)}`,
		);
		assert.match(
			output,
			/\/tmp\/\S+/,
			`mktemp must produce a guest tmp path: ${JSON.stringify(output)}`,
		);
		assert.equal(
			output.includes("/Users/"),
			false,
			`host paths must not leak into the guest: ${JSON.stringify(output)}`,
		);
		assert.equal(
			output.includes("/var/folders"),
			false,
			`the host TMPDIR must not leak into the guest: ${JSON.stringify(output)}`,
		);
		assert.equal(
			output.includes("mktemp:"),
			false,
			`mktemp must succeed: ${JSON.stringify(output)}`,
		);
		await bot.close();
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
