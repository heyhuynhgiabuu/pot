// Jobs S2: owner-only tool filters preserve existing selection state and deferred tool additions.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { hideJobTools } from "../src/core/job-store.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const hidden = ["job", "start_job", "follow_up_job", "read_job"];

test("hideJobTools preserves stored additions and deferred model tools while retaining exclusions", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-job-store-"));
	const deferred = defineTool({
		name: "deferred_probe",
		description: "A deferred test tool.",
		parameters: obj({}),
		deferred: true,
		replay: "safe",
		execute: async () => ({ output: [] }),
	});
	const bot = await openFauxBot(dir, {
		extensions: [defineExtension({ name: "test-deferred", tools: [deferred] })],
	});
	try {
		const id = await bot.harness.commit(async (tx) => {
			const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const agent = await tx.doc(AgentDoc, child.id);
			const current = { remove: ["bash"], add: ["deferred_probe"] };
			agent.tools = current;
			agent.modelTools = { add: ["deferred_probe"], remove: ["edit"] };
			await hideJobTools(tx, child.id);
			await hideJobTools(tx, child.id);
			return child.id;
		}, ctx);
		const stored = await bot.harness.snapshot(AgentDoc, id, ctx);
		assert.deepEqual(stored?.tools, { remove: ["bash", ...hidden], add: ["deferred_probe"] });
		assert.deepEqual(stored?.modelTools, { add: ["deferred_probe"], remove: ["edit"] });
		const child = await bot.harness.conversation(id, ctx);
		assert.ok(child);
		const agent = await child.agent(ctx);
		assert.ok(agent.tools.some((tool) => tool.name === "deferred_probe"));
		assert.equal(
			agent.tools.some((tool) => [...hidden, "bash", "edit"].includes(tool.name)),
			false,
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hideJobTools keeps an explicit selection narrow and handles an unset filter", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-job-store-"));
	const bot = await openFauxBot(dir);
	try {
		for (const selection of [undefined, ["read", "job", "start_job", "write"]]) {
			const id = await bot.harness.commit(async (tx) => {
				const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
				if (selection) (await tx.doc(AgentDoc, child.id)).tools = selection;
				await hideJobTools(tx, child.id);
				return child.id;
			}, ctx);
			assert.deepEqual(
				(await bot.harness.snapshot(AgentDoc, id, ctx))?.tools,
				selection ? ["read", "write"] : { remove: hidden },
			);
			const child = await bot.harness.conversation(id, ctx);
			assert.ok(child);
			assert.equal(
				(await child.agent(ctx)).tools.some((tool) => hidden.includes(tool.name)),
				false,
			);
		}
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
