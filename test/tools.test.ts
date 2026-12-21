// Tool model invariants (docs/tool-model-redesign.md Slice 3):
//  - Core + context-gated tool matrix: 4 coding tools (bash/write/edit hidden when Computer is Never, read kept) +
//    7 core server tools + 2 context-gated server tools (ask_bot when team >= 2; propose_bot for lead bot 1:1 only).
//  - AGENTS.md and README.md stay in sync with the offered tool matrix.
//  - Historical transcripts referencing removed tools (subagent, stage_template, vault_login, start_job) still open,
//    resume, and return `not available` cleanly.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { defineExtension, ToolResultEntry } from "@earendil-works/pi-durable";
import { createBot, deleteBot, ensureRoomConversation, setPrimaryBot } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { setPermissions } from "../src/core/permissions-store.ts";
import { messageText } from "../src/core/text.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

const CODING_TOOLS = ["bash", "edit", "read", "write"] as const;
const CORE_SERVER_TOOLS = [
	"browser",
	"job",
	"memory",
	"routine",
	"search_chat",
	"skill",
	"web_fetch",
	"web_search",
] as const;
const DOCUMENTED_TOOLS = [
	...CODING_TOOLS,
	...CORE_SERVER_TOOLS,
	"ask_bot",
	"generate_image",
	"propose_app",
	"propose_bot",
].sort();

const PRIMARY_SINGLE_ALLOW = [
	...CODING_TOOLS,
	...CORE_SERVER_TOOLS,
	"propose_app",
	"propose_bot",
].sort();
const PRIMARY_SINGLE_NEVER = ["read", ...CORE_SERVER_TOOLS, "propose_app", "propose_bot"].sort();
const PRIMARY_MULTI_ALLOW = [
	...CODING_TOOLS,
	...CORE_SERVER_TOOLS,
	"ask_bot",
	"propose_app",
	"propose_bot",
].sort();
const SECONDARY_MULTI_ALLOW = [
	...CODING_TOOLS,
	...CORE_SERVER_TOOLS,
	"ask_bot",
	"propose_app",
].sort();
const ROOM_MULTI_ALLOW = [
	...CODING_TOOLS,
	...CORE_SERVER_TOOLS.filter((name) => name !== "job"),
	"ask_bot",
].sort();

const root = path.join(import.meta.dirname, "..");

/** The backticked tool names of the sentence that opens at `opening`, deduplicated and sorted. */
function documentedTools(text: string, opening: RegExp): string[] {
	const sentence = opening.exec(text)?.[0] ?? "";
	const known = new Set([
		...DOCUMENTED_TOOLS,
		"stage_template",
		"vault_login",
		"start_job",
		"follow_up_job",
		"read_job",
	]);
	return [
		...new Set(
			[...sentence.matchAll(/`([a-z_]+)`/g)]
				.map((match) => match[1] as string)
				.filter((name) => known.has(name)),
		),
	].sort();
}

/** A reply that records the names of the tools the request offered (system messages replayed in order). */
function offering(seen: string[][], reply: FauxResponseStep): FauxResponseStep {
	return (context, options, state, model) => {
		const tools = new Set<string>();
		for (const message of context.messages) {
			if (message.role !== "system") continue;
			for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
			for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
		}
		seen.push([...tools].sort());
		return typeof reply === "function" ? reply(context, options, state, model) : reply;
	};
}

async function withDir(fn: (dataDir: string) => Promise<void>) {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-tools-"));
	try {
		await fn(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

const ask = async (conversation: Conversation, content: string, requestId: string) =>
	(await conversation.submit({ type: "input", content, requestId }, ctx)).wait(ctx);

test("contextual tool gating: single bot, computer never, multi-bot, primary swap, room, and delete back to 1 bot", async () => {
	await withDir(async (dataDir) => {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`), {
			authContext: { env: async () => undefined, fileExists: async () => false },
		});
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
		});
		try {
			const seen: string[][] = [];

			// 1. Single primary bot (computer: allow): 12 tools (no ask_bot, has propose_bot).
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "tools:single-allow")).status, "done");
			assert.deepEqual(seen.at(-1), PRIMARY_SINGLE_ALLOW);

			// 2. Single primary bot (computer: never): 9 tools (bash/write/edit hidden, read kept).
			await setPermissions(bot.harness, { computer: "never" });
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "tools:single-never")).status, "done");
			assert.deepEqual(seen.at(-1), PRIMARY_SINGLE_NEVER);
			await setPermissions(bot.harness, { computer: "allow" });

			// 3. Create 2nd bot: both gain ask_bot; primary keeps propose_bot, secondary does not.
			const { conversation: scout } = await createBot(bot.harness, {
				slug: "scout",
				role: "Scout.",
			});
			faux.setResponses([
				offering(seen, fauxAssistantMessage("ok")),
				offering(seen, fauxAssistantMessage("ok")),
			]);
			assert.equal((await ask(bot.root, "hi", "tools:multi-pi")).status, "done");
			assert.equal((await ask(scout, "hi", "tools:multi-scout")).status, "done");
			assert.deepEqual(seen.slice(-2), [PRIMARY_MULTI_ALLOW, SECONDARY_MULTI_ALLOW]);

			// 4. Primary's room conversation excludes propose_bot and job.
			const roomId = await bot.harness.commit((tx) => ensureRoomConversation(tx, "pi", "r1"), ctx);
			assert.ok(roomId !== undefined);
			const roomConv = await bot.harness.conversation(roomId, ctx);
			assert.ok(roomConv);
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(roomConv, "hi", "tools:room")).status, "done");
			assert.deepEqual(seen.at(-1), ROOM_MULTI_ALLOW);

			// 5. Swapping primary hands propose_bot from pi to scout.
			await setPrimaryBot(bot, "scout");
			faux.setResponses([
				offering(seen, fauxAssistantMessage("ok")),
				offering(seen, fauxAssistantMessage("ok")),
			]);
			assert.equal((await ask(bot.root, "hi", "tools:swap-pi")).status, "done");
			assert.equal((await ask(scout, "hi", "tools:swap-scout")).status, "done");
			assert.deepEqual(seen.slice(-2), [SECONDARY_MULTI_ALLOW, PRIMARY_MULTI_ALLOW]);

			// 6. Deleting pi drops team back to 1 bot: scout loses ask_bot.
			await deleteBot(bot, "pi");
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(scout, "hi", "tools:after-delete")).status, "done");
			assert.deepEqual(seen.at(-1), PRIMARY_SINGLE_ALLOW);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("generate_image is dynamically gated by API-key provider availability, computer rule, and room scope", async () => {
	await withDir(async (dataDir) => {
		const credentials = fileCredentialStore(`${dataDir}/model-auth.json`);
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(credentials, {
			authContext: { env: async () => undefined, fileExists: async () => false },
		});
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
		});
		try {
			const seen: string[][] = [];
			// 1. Absent when no image provider is connected.
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "img-gate:none")).status, "done");
			assert.equal(seen.at(-1)?.includes("generate_image"), false);

			// 2. OpenAI OAuth alone must NOT enable generate_image.
			await credentials.modify("openai", async () => ({
				type: "oauth",
				access: "oauth-access-token",
				refresh: "oauth-refresh-token",
				expires: Date.now() + 60_000,
			}));
			assert.equal(await bot.refreshImageTools(), false);
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "img-gate:oauth")).status, "done");
			assert.equal(seen.at(-1)?.includes("generate_image"), false);
			await credentials.delete("openai");

			// 3. Google API key enables generate_image in 1:1, not in rooms or Computer=Never.
			await credentials.modify("google", async () => ({ type: "api_key", key: "test-key" }));
			assert.equal(await bot.refreshImageTools(), true);
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "img-gate:google")).status, "done");
			assert.equal(seen.at(-1)?.includes("generate_image"), true);

			const roomId = await bot.harness.commit((tx) => ensureRoomConversation(tx, "pi", "r1"), ctx);
			assert.ok(roomId !== undefined);
			const roomConv = await bot.harness.conversation(roomId, ctx);
			assert.ok(roomConv);
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(roomConv, "hi", "img-gate:room")).status, "done");
			assert.equal(seen.at(-1)?.includes("generate_image"), false);

			await setPermissions(bot.harness, { computer: "never" });
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "img-gate:never")).status, "done");
			assert.equal(seen.at(-1)?.includes("generate_image"), false);
			await setPermissions(bot.harness, { computer: "allow" });

			// 4. Signing out hides generate_image again.
			await credentials.delete("google");
			assert.equal(await bot.refreshImageTools(), false);
			faux.setResponses([offering(seen, fauxAssistantMessage("ok"))]);
			assert.equal((await ask(bot.root, "hi", "img-gate:signed-out")).status, "done");
			assert.equal(seen.at(-1)?.includes("generate_image"), false);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("the docs list exactly the tools a bot may be offered (AGENTS.md's invariant pins it)", () => {
	const agents = readFileSync(path.join(root, "AGENTS.md"), "utf8");
	assert.deepEqual(
		documentedTools(agents, /Bots have at most sixteen tools:[^.]*\./),
		DOCUMENTED_TOOLS,
		"AGENTS.md's tool list",
	);
	const readme = readFileSync(path.join(root, "README.md"), "utf8");
	assert.deepEqual(
		documentedTools(readme, /A bot has at most sixteen tools:[^.]*\./),
		DOCUMENTED_TOOLS,
		"README.md's tool list",
	);
	assert.match(agents, /POST \/api\/bots\/:slug\/share\/stage/);
	assert.match(agents, /web_fetch\.login/);
});

test("restart safety: conversations configured with removed extensions/tools open, resume and take a new turn", async () => {
	await withDir(async (dataDir) => {
		const old = (name: string) => defineExtension({ name });
		const first = await openFauxBot(dataDir);
		const { conversation: scout } = await createBot(first.harness, {
			slug: "scout",
			role: "Scout.",
		});
		await first.root.configure(
			{
				extensions: ["coding-tools", "identity", "memory", "team", "subagent"].map(old),
			},
			ctx,
		);
		await scout.configure({ extensions: { remove: [old("subagent")] } }, ctx);
		const scoutId = scout.id;
		await first.close();

		const second = await openFauxBot(dataDir);
		try {
			const seen: string[][] = [];
			second.faux.setResponses([
				offering(
					seen,
					fauxAssistantMessage(
						[
							fauxToolCall("subagent", { task: "t" }),
							fauxToolCall("stage_template", {
								name: "x",
								description: "x",
								instructions: "x",
								keepMemoryIds: [],
							}),
							fauxToolCall("vault_login", { action: "list" }),
							fauxToolCall("start_job", { title: "t", input: "i" }),
						],
						{ stopReason: "toolUse" },
					),
				),
				offering(seen, fauxAssistantMessage("carried on")),
				offering(seen, fauxAssistantMessage("scout ok")),
			]);
			const settled = await ask(second.root, "hello", "tools:old");
			assert.equal(settled.status, "done");
			const page = await second.root.commit(
				(tx) => tx.scanEntries({ conversationId: second.root.id }, 100, undefined),
				ctx,
			);
			const results = page.items
				.filter((entry) => ToolResultEntry.is(entry))
				.map((entry) => entry.model?.[0])
				.filter((message) => message?.role === "toolResult");
			assert.equal(results.length, 4);
			for (const result of results) {
				assert.equal(result?.isError, true);
				assert.match(messageText(result), /not available/);
			}
			const reopenedScout = await second.harness.conversation(scoutId, ctx);
			assert.ok(reopenedScout);
			assert.equal((await ask(reopenedScout, "hello", "tools:old-scout")).status, "done");
			const OLD_LIST = [...CODING_TOOLS, "memory", "ask_bot"].sort();
			assert.deepEqual(seen, [OLD_LIST, OLD_LIST, [...SECONDARY_MULTI_ALLOW, "slow"].sort()]);
		} finally {
			await second.close().catch(() => {});
		}
	});
});
