// Stop after the bot creation or approval completion commit reaches storage.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openFauxBot } from "./faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const dir = process.argv[2];
assert.ok(dir);
const point = process.argv[3];
assert.ok(point === "created" || point === "marked");
const bot = await openFauxBot(dir, {
	responses: [
		fauxAssistantMessage(
			[
				fauxToolCall("propose_bot", {
					name: "Report Helper",
					role: "Summarize reports.",
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Proposed."),
	],
});
try {
	const { root } = bot;
	const proposal = await root.submit({ type: "input", content: "Propose a report helper." }, ctx);
	assert.equal((await proposal.wait(ctx)).status, "done");
	const [card] = await bot.approvals.list(root.id);
	assert.equal(card?.kind, "bot");
	bot.harness.observeCommits({
		advance: ({ changes }) => {
			if (
				changes.some(
					(change) =>
						change.type === "document" &&
						change.kind === "change" &&
						change.conversationId === root.id &&
						change.value.id === card.id &&
						(point === "created"
							? change.value.createdSlug === "report-helper"
							: change.value.kind === "bot" && change.value.grantWritten === true),
				)
			)
				process.kill(process.pid, "SIGKILL");
		},
		end: () => {},
	});
	await bot.approvals.decide("pi", root.id, card.id, "allow");
	assert.fail("the approval never reached the crash point");
} finally {
	await bot.close();
}
