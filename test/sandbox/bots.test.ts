// M1a VM check: every bot gets its own Gondolin VM and its own /workspace (host `<dataDir>/workspace/<slug>`);
// neither sees the other's files; closing the bot harness leaves no VM behind. Skipped unless PI_BOT_VM_TESTS=1.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { createBot } from "../../src/core/bots.ts";
import { messageText } from "../../src/core/text.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { pgrepPidsSync } from "./pgrep.ts";

const VM_TESTS = process.env.PI_BOT_VM_TESTS === "1";
const SKIP = VM_TESTS ? false : "set PI_BOT_VM_TESTS=1";

/** Text of the first bash tool result in the conversation. */
async function bashResult(conversation: Conversation): Promise<string> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined),
		ctx,
	);
	for (const entry of page.items) {
		if (!ToolResultEntry.is(entry)) continue;
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "bash") return messageText(message);
	}
	throw new Error("no bash tool result");
}

test("two bots: own VM, own /workspace, no cross-visibility, both VMs gone after close", {
	timeout: 600_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-bots-"));
	const diskOf = (slug: string) => path.join(dataDir, "state", "vm", `${slug}.raw`);
	let closed = false;
	const bot = await openFauxBot(dataDir, { sandbox: true, allowHosts: [] });
	try {
		const { conversation: other } = await createBot(bot.harness, { slug: "other", role: "Other." });

		const run = async (conversation: Conversation, file: string, requestId: string) => {
			bot.faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("bash", {
							command: `echo ${file} > /workspace/${file}.txt; ls /workspace`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			const settled = await (
				await conversation.submit({ type: "input", content: `write ${file}`, requestId }, ctx)
			).wait(ctx);
			assert.equal(settled.status, "done");
			return bashResult(conversation);
		};

		const piListing = await run(bot.root, "pi-file", "vm-bots:pi");
		const otherListing = await run(other, "other-file", "vm-bots:other");

		// Each guest sees only its own file.
		assert.match(piListing, /pi-file\.txt/);
		assert.equal(piListing.includes("other-file"), false, `pi sees other's file: ${piListing}`);
		assert.match(otherListing, /other-file\.txt/);
		assert.equal(otherListing.includes("pi-file"), false, `other sees pi's file: ${otherListing}`);

		// Host side: each file landed in its bot's own workspace directory.
		assert.equal(
			readFileSync(path.join(dataDir, "workspace", "pi", "pi-file.txt"), "utf8"),
			"pi-file\n",
		);
		assert.equal(
			readFileSync(path.join(dataDir, "workspace", "other", "other-file.txt"), "utf8"),
			"other-file\n",
		);
		assert.equal(existsSync(path.join(dataDir, "workspace", "pi", "other-file.txt")), false);
		assert.equal(existsSync(path.join(dataDir, "workspace", "other", "pi-file.txt")), false);

		// Two distinct VMs (launcher argv carries each bot's own disk path).
		for (const slug of ["pi", "other"]) {
			assert.ok(existsSync(diskOf(slug)), `${slug} has its own raw disk`);
			const pids = pgrepPidsSync(diskOf(slug));
			assert.ok(pids && pids.length > 0, `${slug} VM launcher should be running: ${pids}`);
		}

		await bot.close();
		closed = true;
		for (const slug of ["pi", "other"]) {
			assert.deepEqual(pgrepPidsSync(diskOf(slug)), [], `${slug} VM must be gone after close`);
		}
	} finally {
		if (!closed) await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});
