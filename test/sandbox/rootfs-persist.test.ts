// Sandbox teardown: a write to the VM's own root disk (outside /workspace) must survive closing the bot and opening it
// again. gondolin's vm.close() only signals the VM runner, so without a guest `sync` first the ext4 changes still in
// the guest page cache are lost and the disk can even stop booting. Skipped unless PI_BOT_VM_TESTS=1.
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

/** Runs one bash command through the real sandboxed tool, closes the bot, and returns every bash output so far. */
async function runBash(dataDir: string, command: string, requestId: string): Promise<string> {
	const bot = await openFauxBot(dataDir, {
		responses: [
			fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		],
		sandbox: true,
		allowHosts: [],
	});
	try {
		const submission = await bot.root.submit({ type: "input", content: "run it", requestId }, ctx);
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done");
		const page = await bot.root.commit(
			(tx) => tx.scanEntries({ conversationId: bot.root.id }, 200, undefined),
			ctx,
		);
		const results = page.items.filter(ToolResultEntry.is).map((entry) => {
			const message = entry.model?.[0];
			return message?.role === "toolResult" ? messageText(message) : "";
		});
		return results.join("\n");
	} finally {
		await bot.close();
	}
}

test("a root-disk write in the VM survives closing and reopening the bot", {
	timeout: 300_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-rootfs-"));
	try {
		const first = await runBash(
			dataDir,
			"mkdir -p /opt/persist-check && echo kept-after-restart > /opt/persist-check/marker && echo written",
			"vm-rootfs:1",
		);
		assert.match(first, /written/, `the root-disk write itself failed: ${JSON.stringify(first)}`);
		const after = await runBash(
			dataDir,
			"echo MARKER:$(cat /opt/persist-check/marker 2>&1)",
			"vm-rootfs:2",
		);
		assert.match(
			after,
			/MARKER:kept-after-restart/,
			`root-disk write lost on restart: ${JSON.stringify(after)}`,
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
