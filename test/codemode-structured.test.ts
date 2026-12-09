// Slice 4 (docs/tool-model-redesign.md): typed `structuredOutputSchema` on `web_search`, `search_chat`, `job`, and
// `routine`, verified end-to-end through `pi-codemode` (QuickJS worker) composition and across a SQLite reopen/restart.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { setBotConnectors } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { messageText } from "../src/core/text.ts";
import type { DnsResolver, WebFetchFn } from "../src/core/web.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const PUBLIC_DNS: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const FIXED_NOW = Date.UTC(2026, 11, 5, 10, 0, 0);

const fakeSearxng: WebFetchFn = async (input) => {
	const url = new URL(String(input));
	if (url.hostname === "search.example.test" && url.pathname === "/search") {
		return new Response(
			JSON.stringify({
				results: [
					{
						title: "Pi Bot Overview",
						url: "https://pibot.example.test/docs",
						content: "Durable chat bots with sandboxed VMs.",
					},
					{
						title: "Schema Guide",
						url: "https://pibot.example.test/schema",
						content: "Typed JSON contracts for tools.",
					},
				],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}
	return new Response("not found", { status: 404 });
};

async function openCodemodeBot(dataDir: string, serverUrl: string) {
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(path.join(dataDir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => FIXED_NOW,
		web: { fetch: fakeSearxng, resolveDns: PUBLIC_DNS },
		connectors: {
			servers: [{ name: "notes", url: serverUrl }],
		},
	});
	return { bot, faux };
}

async function lastToolText(
	bot: Awaited<ReturnType<typeof openCodemodeBot>>["bot"],
): Promise<string> {
	const page = await bot.root.commit(
		(tx) => tx.scanEntries({ conversationId: bot.root.id }, 200, undefined),
		ctx,
	);
	const entry = page.items.find((item) => ToolResultEntry.is(item));
	assert.ok(entry, "expected a tool result entry");
	return messageText(entry.model?.[0]);
}

test("codemode consumes typed structuredOutput from web_search, search_chat, job, and routine across a restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-codemode-structured-"));
	const server = await startFakeMcpServer();
	try {
		const first = await openCodemodeBot(dataDir, server.url);
		try {
			await first.bot.web.setConfig({
				provider: "searxng",
				searxngUrl: "https://search.example.test",
			});
			await setBotConnectors(first.bot, "pi", [{ server: "notes", tools: { lookup: "read" } }]);

			// Seed a chat message (for search_chat) and a routine (for routine list).
			first.faux.setResponses([
				fauxAssistantMessage("Noted the Q4 budget target."),
				fauxAssistantMessage(
					[
						fauxToolCall("routine", {
							action: "create",
							name: "Morning check",
							prompt: "Check the Q4 budget.",
							trigger: { kind: "daily", time: "08:00" },
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Routine created."),
			]);
			await (
				await first.bot.root.submit(
					{ type: "input", content: "Our Q4 budget is locked at 50k.", requestId: "seed:1" },
					ctx,
				)
			).wait(ctx);
			await (
				await first.bot.root.submit(
					{ type: "input", content: "Create a morning check routine.", requestId: "seed:2" },
					ctx,
				)
			).wait(ctx);

			// Single QuickJS codemode script composing all four tools directly via typed structuredOutput fields.
			const script = `
				const search = await tools.web_search({ query: "pi bot", count: 2 });
				const chat = await tools.search_chat({ query: "budget", match: "all" });
				const jobs = await tools.job({ action: "read" });
				const routines = await tools.routine({ action: "list" });
				return {
					provider: search.provider,
					topUrl: search.results[0].url,
					resultCount: search.results.length,
					chatWho: chat.matches[0].who,
					chatCapped: chat.capped,
					jobAction: jobs.action,
					jobCount: jobs.jobs.length,
					routineAction: routines.action,
					routineId: routines.routines[0].id,
					routineName: routines.routines[0].name,
					routineEnabled: routines.routines[0].enabled,
				};
			`;
			first.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code: script })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Composed."),
			]);
			await (
				await first.bot.root.submit(
					{ type: "input", content: "run composition", requestId: "compose:1" },
					ctx,
				)
			).wait(ctx);
			const resultText = await lastToolText(first.bot);
			assert.match(resultText, /"provider":\s*"searxng"/);
			assert.match(resultText, /"topUrl":\s*"https:\/\/pibot\.example\.test\/docs"/);
			assert.match(resultText, /"resultCount":\s*2/);
			assert.match(resultText, /"chatWho":\s*"(user|you)"/);
			assert.match(resultText, /"chatCapped":\s*false/);
			assert.match(resultText, /"jobAction":\s*"read"/);
			assert.match(resultText, /"routineAction":\s*"list"/);
			assert.match(resultText, /"routineId":\s*"r1"/);
			assert.match(resultText, /"routineName":\s*"Morning check"/);
			assert.match(resultText, /"routineEnabled":\s*true/);
		} finally {
			await first.bot.close();
		}

		// Restart over the same SQLite dir and verify codemode still reads persisted structured outputs cleanly.
		const second = await openCodemodeBot(dataDir, server.url);
		try {
			second.faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
								const routines = await tools.routine({ action: "list" });
								const chat = await tools.search_chat({ query: "budget" });
								return { routine: routines.routines[0].name, matches: chat.matches.length };
							`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("After restart."),
			]);
			await (
				await second.bot.root.submit(
					{ type: "input", content: "verify after restart", requestId: "compose:2" },
					ctx,
				)
			).wait(ctx);
			const afterRestart = await lastToolText(second.bot);
			assert.match(afterRestart, /"routine":\s*"Morning check"/);
			assert.match(afterRestart, /"matches":\s*[1-9]/);
		} finally {
			await second.bot.close();
		}
	} finally {
		await server.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
