// Jobs Slice 1: real owner-only PATCH, validation, busy refusal and explicit clearing.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { botBySlug } from "../../src/core/bots.ts";
import { until, withServer } from "./helpers.ts";

test("responsibility PATCH validates, requires the owner, refuses while busy and null clears", async () => {
	await withServer(
		async (h) => {
			const empty = await h.request("PATCH", "/api/bots/pi", { body: {} });
			assert.equal(empty.status, 400);
			assert.match(empty.json.error, /responsibility/);
			const patch = (responsibility: unknown, cookie = true) =>
				h.request("PATCH", "/api/bots/pi", { body: { responsibility }, cookie });
			assert.equal((await patch({ goal: "Help" }, false)).status, 401);
			assert.equal((await botBySlug(h.bot.harness, "pi"))?.responsibility, undefined);
			for (const value of [
				"Help",
				[],
				{},
				{ goal: " " },
				{ goal: "x".repeat(1001) },
				{ goal: "Help", mayDo: 4 },
			])
				assert.equal((await patch(value)).status, 400);
			const full = {
				goal: "g".repeat(1000),
				successCheck: "c".repeat(1000),
				mayDo: "m".repeat(1000),
				mustAsk: "a".repeat(1000),
			};
			assert.equal((await patch(full)).status, 200);
			assert.equal((await patch({ ...full, mustAsk: `${full.mustAsk}a` })).status, 400);
			assert.deepEqual((await botBySlug(h.bot.harness, "pi"))?.responsibility, full);
			const trimmed = await patch({
				goal: "  Help  ",
				mayDo: "  Draft  ",
				successCheck: " ",
				mustAsk: "",
			});
			assert.equal(trimmed.status, 200);
			assert.deepEqual(trimmed.json.bot.responsibility, { goal: "Help", mayDo: "Draft" });
			const run = await h.bot.root.submit(
				{ type: "input", content: "Work", requestId: "responsibility:busy" },
				BACKGROUND_CONTEXT,
			);
			await until(async () => (await h.get("/api/bots")).json.bots[0].busy);
			assert.equal((await patch({ goal: "Changed" })).status, 409);
			assert.equal((await patch(null)).status, 409);
			assert.deepEqual((await botBySlug(h.bot.harness, "pi"))?.responsibility, {
				goal: "Help",
				mayDo: "Draft",
			});
			assert.equal((await run.wait(BACKGROUND_CONTEXT)).status, "done");
			assert.equal((await patch(null)).status, 200);
			assert.equal((await botBySlug(h.bot.harness, "pi"))?.responsibility, undefined);
		},
		{
			now: () => Date.UTC(2026, 10, 19, 9),
			slowToolMs: 1000,
			responses: [
				fauxAssistantMessage([fauxToolCall("slow", { ms: "1000" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			],
		},
	);
});
