// HTTP tests for `GET /api/search`: auth gate, query/scope/limit validation, Vietnamese folding, and deleted targets.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createBot, deleteBot } from "../../src/core/bots.ts";
import { withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

test("GET /api/search enforces auth, validates params, searches bot messages, and drops deleted bots", async () => {
	await withServer(async (h) => {
		// Unauthenticated request gets 401.
		const unauth = await h.request("GET", "/api/search?q=hello", { cookie: false });
		assert.equal(unauth.status, 401);

		// Invalid scope or limit returns 400.
		assert.equal((await h.get("/api/search?q=hello&scope=invalid")).status, 400);
		assert.equal((await h.get("/api/search?q=hello&scope=bot:")).status, 400);
		assert.equal((await h.get("/api/search?q=hello&limit=0")).status, 400);
		assert.equal((await h.get("/api/search?q=hello&limit=99")).status, 400);
		assert.equal((await h.get("/api/search?q=hello&limit=abc")).status, 400);

		// Short query returns empty list cleanly.
		const shortRes = await h.get("/api/search?q=a");
		assert.equal(shortRes.status, 200);
		assert.deepEqual((shortRes.json as { results: unknown[] }).results, []);

		// Create a bot and submit a Vietnamese message.
		const alpha = await createBot(h.bot.harness, { slug: "alpha", name: "Alpha", role: "Helper" });
		const sub = await alpha.conversation.submit(
			{ type: "input", content: "Chốt giá vé máy bay đi Đà Nẵng", requestId: "api-search-1" },
			ctx,
		);
		await sub.wait(ctx);
		await h.bot.search.flush();

		const hit = await h.get("/api/search?q=chot%20gia%20da%20nang&scope=bot:alpha&limit=5");
		assert.equal(hit.status, 200);
		const results = (hit.json as { results: Array<{ target: string; snippet: string }> }).results;
		assert.equal(results.length, 1);
		assert.equal(results[0]?.target, "alpha");
		assert.match(results[0]?.snippet ?? "", /Đà Nẵng/);

		// Wrong room scope returns empty list.
		const wrongScope = await h.get("/api/search?q=chot%20gia&scope=room:r999");
		assert.equal(wrongScope.status, 200);
		assert.deepEqual((wrongScope.json as { results: unknown[] }).results, []);

		// Deleting the bot removes it from search results.
		await deleteBot(h.bot, alpha.bot.slug);
		h.bot.notifications.forget(alpha.bot.slug);
		await h.bot.search.flush();
		const afterDelete = await h.get("/api/search?q=chot%20gia");
		assert.equal(afterDelete.status, 200);
		assert.deepEqual((afterDelete.json as { results: unknown[] }).results, []);
	});
});
