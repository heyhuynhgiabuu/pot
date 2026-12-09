// The bash tool must not inherit the host environment: only the allow-list reaches commands.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { messageText } from "../src/core/text.ts";
import { openFauxBot, settledAnswerText } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

// The probe must be in the test process's env: if the bash tool inherited the host env, it would show up.
process.env.PI_BOT_SECRET_PROBE = "leaked-secret";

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

test("bash runs with the allow-listed env only", { timeout: 30_000 }, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-env-"));
	try {
		const bot = await openFauxBot(dataDir, {
			responses: [
				fauxAssistantMessage([fauxToolCall("bash", { command: "env" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			],
		});
		const submission = await bot.root.submit(
			{ type: "input", content: "show the environment", requestId: "env:1" },
			ctx,
		);
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done");

		const output = await toolResultText(bot, "bash");
		assert.ok(output, "no bash tool result");
		assert.match(output, /^PATH=/m, "allow-listed PATH missing from bash env");
		assert.equal(
			output.includes("PI_BOT_SECRET_PROBE"),
			false,
			`host env leaked into the bash tool: ${output}`,
		);
		assert.equal(await settledAnswerText(bot, settled), "done");
		await bot.harness.close(ctx);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
