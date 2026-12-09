// M0 basic loop: submit an input, the faux model answers, the submission settles done.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openFauxBot, settledAnswerText } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

test("submit settles done with the faux answer", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-basic-"));
	try {
		const bot = await openFauxBot(dataDir, {
			responses: [fauxAssistantMessage("hello from faux")],
		});
		const submission = await bot.root.submit(
			{ type: "input", content: "hi", requestId: "basic:1" },
			ctx,
		);
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done");
		assert.equal(await settledAnswerText(bot, settled), "hello from faux");
		await bot.harness.close(ctx);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
