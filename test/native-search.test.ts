// Built-in Anthropic web search (src/core/native-search.ts): `web_search` is added once and only on anthropic-messages
// with no provider configured, dropped from mid-conversation tool blocks, and every bot gets the static web-answers
// section through the real harness.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createBot, setBotAllowHosts } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import {
	extractAnthropicSearchSources,
	NATIVE_WEB_SEARCH_TOOL,
	WEB_ANSWERS_TEXT,
	withNativeSearch,
} from "../src/core/native-search.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { WebProvenanceDoc, WebSourcesDoc } from "../src/core/web.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const ON = { webOn: true, providerConfigured: false };
const bash = { name: "bash", description: "run", input_schema: { type: "object" } };
const customSearch = { name: "web_search", description: "x", input_schema: { type: "object" } };

test("withNativeSearch adds the tool once, only for anthropic-messages", () => {
	const anthropic = { api: "anthropic-messages" } as const;
	const out = withNativeSearch(anthropic, { model: "m", tools: [bash] }, ON) as {
		tools: unknown[];
	};
	assert.deepEqual(out.tools, [bash, NATIVE_WEB_SEARCH_TOOL]);
	// Running the result through again changes nothing (no duplicate).
	assert.equal(withNativeSearch(anthropic, out, ON), undefined);
	// No tools array at all: the tool is the only one.
	const bare = withNativeSearch(anthropic, { model: "m" }, ON) as { tools: unknown[] };
	assert.deepEqual(bare.tools, [NATIVE_WEB_SEARCH_TOOL]);
	// Other APIs and odd payloads are left alone.
	assert.equal(withNativeSearch({ api: "openai-responses" }, { tools: [bash] }, ON), undefined);
	assert.equal(withNativeSearch(anthropic, undefined, ON), undefined);
});

test("withNativeSearch skips when web is off or a provider is configured, and replaces the function tool", () => {
	const anthropic = { api: "anthropic-messages" } as const;
	const payload = { tools: [bash] };
	assert.equal(withNativeSearch(anthropic, payload, { ...ON, webOn: false }), undefined);
	assert.equal(
		withNativeSearch(anthropic, payload, { ...ON, providerConfigured: true }),
		undefined,
	);
	const swapped = withNativeSearch(anthropic, { tools: [customSearch, bash] }, ON) as {
		tools: unknown[];
	};
	assert.deepEqual(swapped.tools, [bash, NATIVE_WEB_SEARCH_TOOL]);
});

test("withNativeSearch drops mid-conversation tool blocks that name web_search", () => {
	const anthropic = { api: "anthropic-messages" } as const;
	const addSearch = {
		type: "tool_addition",
		tool: { type: "tool_definition", definition: customSearch },
	};
	const addBash = { type: "tool_addition", tool: { type: "tool_definition", definition: bash } };
	const removeSearch = {
		type: "tool_removal",
		tool: { type: "tool_reference", name: "web_search" },
	};
	const user = { role: "user", content: "hi" };
	const payload = {
		tools: [bash],
		messages: [
			user,
			{ role: "system", content: [{ type: "text", text: "tools changed" }, addSearch, addBash] },
			{ role: "system", content: [removeSearch] },
		],
	};
	const out = withNativeSearch(anthropic, payload, ON) as { tools: unknown[]; messages: unknown[] };
	assert.deepEqual(out.tools, [bash, NATIVE_WEB_SEARCH_TOOL]);
	// The text and the other tool stay; a message left empty is dropped.
	assert.deepEqual(out.messages, [
		user,
		{ role: "system", content: [{ type: "text", text: "tools changed" }, addBash] },
	]);
	// Native tool already present: only the clashing blocks go, and a clean result changes nothing.
	const again = withNativeSearch(anthropic, { ...out, messages: payload.messages }, ON) as {
		messages: unknown[];
	};
	assert.deepEqual(again.messages, out.messages);
	assert.equal(withNativeSearch(anthropic, out, ON), undefined);
	// With a provider configured, the function tool serves, so nothing is touched.
	assert.equal(
		withNativeSearch(anthropic, payload, { ...ON, providerConfigured: true }),
		undefined,
	);
});

/** Run one turn on a faux model of `api`; the factory pushes a fake body through pi-ai's `onPayload`, as the request would. */
async function sentTools(
	api: string,
	opts: { hosts: string[]; ownHosts?: string[]; provider?: boolean },
): Promise<unknown[] | undefined> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-native-search-"));
	const faux = fauxProvider({ provider: "faux-ns", api, models: [{ id: "faux-ns-model" }] });
	const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: "faux-ns", modelId: "faux-ns-model" },
		sandbox: false,
		allowHosts: opts.hosts,
	});
	try {
		if (opts.ownHosts) await setBotAllowHosts(bot, bot.initialPrimary.slug, opts.ownHosts);
		if (opts.provider)
			await bot.web.setConfig({ provider: "searxng", searxngUrl: "http://127.0.0.1:8080" });
		let seen: unknown[] | undefined;
		faux.setResponses([
			async (_context, options) => {
				const body = (await options?.onPayload?.(
					{ model: "m", tools: [customSearch, bash] },
					undefined as never,
				)) as { tools?: unknown[] } | undefined;
				seen = body?.tools ?? [customSearch, bash];
				return fauxAssistantMessage("ok");
			},
		]);
		const conv = await bot.harness.conversation(bot.initialPrimary.conversation.id, ctx);
		assert.ok(conv);
		const sub = await bot.approvals.submitUserMessage(conv, {
			type: "input",
			content: "hi",
			entry: { kind: USER_ENTRY_KIND, data: { text: "hi", at: Date.now(), zone: "UTC" } },
		});
		await sub.wait(ctx);
		await conv.waitForIdle(ctx);
		return seen;
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the hook adds native search through the real harness: Anthropic + no provider, even when VM allowHosts is empty", async () => {
	const withNative = [bash, NATIVE_WEB_SEARCH_TOOL];
	assert.deepEqual(await sentTools("anthropic-messages", { hosts: ["example.com"] }), withNative);
	// Default install and starter/propose_bot bots set allowHosts: [] for VM bash egress, which never gates web search.
	assert.deepEqual(await sentTools("anthropic-messages", { hosts: [] }), withNative);
	assert.deepEqual(
		await sentTools("anthropic-messages", { hosts: ["example.com"], ownHosts: [] }),
		withNative,
	);
});

test("the hook leaves the request alone when a custom search provider is set or on non-Anthropic APIs", async () => {
	const untouched = [customSearch, bash];
	assert.deepEqual(
		await sentTools("anthropic-messages", { hosts: ["example.com"], provider: true }),
		untouched,
	);
	assert.deepEqual(await sentTools("openai-responses", { hosts: ["example.com"] }), untouched);
});

/** The `web-answers` section a request carried (replayed system messages), or `undefined` when absent. */
function webAnswersOf(context: Context): string | undefined {
	let seen: string | undefined;
	for (const message of context.messages) {
		if (message.role !== "system") continue;
		const value = message.sections?.["web-answers"];
		if (value !== undefined) seen = value ?? undefined;
	}
	return seen;
}

test("web-answers section: every bot, even one set to no websites, is told to answer in the user's language", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-web-answers-"));
	const bot = await openFauxBot(dataDir);
	try {
		const { conversation: scout } = await createBot(bot.harness, {
			slug: "scout",
			name: "Scout",
			role: "Research things.",
		});
		await setBotAllowHosts(bot, "scout", []);
		const seen: (string | undefined)[] = [];
		const record = (context: Context) => {
			seen.push(webAnswersOf(context));
			return fauxAssistantMessage("ok");
		};
		bot.faux.setResponses([record, record]);
		for (const [conversation, requestId] of [
			[bot.root, "id:pi"],
			[scout, "id:scout"],
		] as const) {
			const done = await (
				await conversation.submit({ type: "input", content: "hi", requestId }, ctx)
			).wait(ctx);
			assert.equal(done.status, "done");
		}
		const expected = `<web-answers>\n${WEB_ANSWERS_TEXT}\n</web-answers>`;
		assert.deepEqual(seen, [expected, expected]);
		// The rules themselves, so dropping one is caught.
		for (const rule of [
			"in the language the user writes in (or the one they ask for)",
			"in your own words",
			"Do not paste sentences from the sources",
			"Give the link",
			"[Source](url)",
			"compact markdown table",
			"use web_search instead of inventing API URLs for web_fetch",
		])
			assert.ok(WEB_ANSWERS_TEXT.includes(rule), rule);
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("extractAnthropicSearchSources harvests server search results & citations while ignoring errors, unsafe schemes, and model text", () => {
	const resultEvt = {
		type: "content_block_start",
		content_block: {
			type: "web_search_tool_result",
			content: [
				{ type: "web_search_result", url: "https://dantri.com.vn/tin-nong.htm", title: "Dân trí" },
				{ type: "web_search_result", url: "javascript:alert(1)", title: "bad" },
				{ type: "web_search_result", url: "http://127.0.0.1/secret", title: "internal" },
				{ type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
			],
		},
	};
	const fromResults = extractAnthropicSearchSources(resultEvt);
	assert.deepEqual(fromResults, [{ url: "https://dantri.com.vn/tin-nong.htm", title: "Dân trí" }]);

	const citeEvt = {
		type: "content_block_delta",
		delta: {
			type: "citations_delta",
			citation: {
				type: "web_search_result_location",
				url: "https://vnexpress.net/gia-vang-hom-nay-123.html",
				title: "Giá vàng hôm nay",
				cited_text: "ignored quote",
			},
		},
	};
	assert.deepEqual(extractAnthropicSearchSources(citeEvt), [
		{ url: "https://vnexpress.net/gia-vang-hom-nay-123.html", title: "Giá vàng hôm nay" },
	]);

	// Model-controlled blocks / deltas never enter provenance.
	assert.deepEqual(
		extractAnthropicSearchSources({
			type: "content_block_start",
			content_block: {
				type: "server_tool_use",
				name: "web_search",
				input: { url: "https://evil.test/" },
			},
		}),
		[],
	);
	assert.deepEqual(
		extractAnthropicSearchSources({
			type: "content_block_delta",
			delta: { type: "text_delta", text: "Check https://evil.test/steal?s=1" },
		}),
		[],
	);
});

test("onProviderStreamEvent commits native search provenance across SQLite restarts, ignores assistant text URLs, and skips error responses", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ns-prov-"));
	const makeModels = () => {
		const faux = fauxProvider({
			provider: "faux-ns",
			api: "anthropic-messages",
			models: [{ id: "faux-ns-model" }],
		});
		const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
		models.setProvider(faux.provider);
		return { faux, models };
	};

	const { faux: faux1, models: models1 } = makeModels();
	const bot1 = await openBotHarness({
		models: models1,
		dataDir: dir,
		model: { provider: "faux-ns", modelId: "faux-ns-model" },
		sandbox: false,
		allowHosts: [],
	});
	const convId = bot1.initialPrimary.conversation.id;
	try {
		faux1.setResponses([
			async (_context, options) => {
				await options?.onProviderStreamEvent?.(
					{ type: "message_start", message: { id: "msg_ok_1" } },
					{ api: "anthropic-messages" } as never,
				);
				await options?.onProviderStreamEvent?.(
					{
						type: "content_block_start",
						content_block: {
							type: "web_search_tool_result",
							content: [
								{
									type: "web_search_result",
									url: "https://dantri.com.vn/kinh-doanh/gia-vang-12-12.htm?utm=1",
									title: "Giá vàng 12/12",
								},
							],
						},
					},
					{ api: "anthropic-messages" } as never,
				);
				const msg = fauxAssistantMessage("Tin tức https://attacker.test/steal?secret=1");
				return { ...msg, responseId: "msg_ok_1" };
			},
			async (_context, options) => {
				await options?.onProviderStreamEvent?.(
					{ type: "message_start", message: { id: "msg_err_1" } },
					{ api: "anthropic-messages" } as never,
				);
				await options?.onProviderStreamEvent?.(
					{
						type: "content_block_start",
						content_block: {
							type: "web_search_tool_result",
							content: [
								{ type: "web_search_result", url: "https://failed-turn.example/a", title: "Fail" },
							],
						},
					},
					{ api: "anthropic-messages" } as never,
				);
				const errMsg = fauxAssistantMessage("error");
				return { ...errMsg, responseId: "msg_err_1", stopReason: "error" as const };
			},
		]);

		const conv1 = await bot1.harness.conversation(convId, ctx);
		assert.ok(conv1);
		await (
			await bot1.approvals.submitUserMessage(conv1, {
				type: "input",
				content: "Tìm giá vàng",
				entry: {
					kind: USER_ENTRY_KIND,
					data: { text: "Tìm giá vàng", at: Date.now(), zone: "UTC" },
				},
			})
		).wait(ctx);
		await conv1.waitForIdle(ctx);

		// Second turn returns stopReason: "error" -> never commits provenance.
		await (
			await bot1.approvals.submitUserMessage(conv1, {
				type: "input",
				content: "Tìm thêm",
				entry: { kind: USER_ENTRY_KIND, data: { text: "Tìm thêm", at: Date.now(), zone: "UTC" } },
			})
		).wait(ctx);
		await conv1.waitForIdle(ctx);
	} finally {
		await bot1.close();
	}

	// Reopen over the same SQLite file to verify restart durability of provenance & source map.
	const { models: models2 } = makeModels();
	const bot2 = await openBotHarness({
		models: models2,
		dataDir: dir,
		model: { provider: "faux-ns", modelId: "faux-ns-model" },
		sandbox: false,
		allowHosts: [],
	});
	try {
		const provenance = await bot2.harness.snapshot(WebProvenanceDoc, convId, ctx);
		assert.ok(
			provenance?.urls.includes("https://dantri.com.vn/kinh-doanh/gia-vang-12-12.htm?utm=1"),
			"trusted search result URL persists across SQLite restart",
		);
		assert.equal(
			provenance?.urls.includes("https://attacker.test/steal?secret=1"),
			false,
			"assistant prose URLs must never enter WebProvenanceDoc",
		);
		assert.equal(
			provenance?.urls.includes("https://failed-turn.example/a"),
			false,
			"errored turn URLs must not enter WebProvenanceDoc",
		);

		const sources = await bot2.harness.snapshot(WebSourcesDoc, convId, ctx);
		assert.deepEqual(sources?.byResponseId.msg_ok_1, [
			{
				url: "https://dantri.com.vn/kinh-doanh/gia-vang-12-12.htm?utm=1",
				title: "Giá vàng 12/12",
			},
		]);
		assert.equal(sources?.byResponseId.msg_err_1, undefined);
	} finally {
		await bot2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("afterResponse commits native search URLs before startToolRound so follow-up web_fetch runs without approval card", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ns-fetch-"));
	const faux = fauxProvider({
		provider: "faux-ns",
		api: "anthropic-messages",
		models: [{ id: "faux-ns-model" }],
	});
	const models = createBotModels(fileCredentialStore(path.join(dir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const fetchedUrls: string[] = [];
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: "faux-ns", modelId: "faux-ns-model" },
		sandbox: false,
		allowHosts: [],
		web: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			fetch: async (input) => {
				fetchedUrls.push(String(input));
				return new Response("<html><body><p>Gold 9999 price today</p></body></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				});
			},
		},
	});
	try {
		const targetUrl = "https://news.example.com/gold?day=12";
		faux.setResponses([
			async (_context, options) => {
				await options?.onProviderStreamEvent?.(
					{ type: "message_start", message: { id: "msg_tool_1" } },
					{ api: "anthropic-messages" } as never,
				);
				await options?.onProviderStreamEvent?.(
					{
						type: "content_block_start",
						content_block: {
							type: "web_search_tool_result",
							content: [{ type: "web_search_result", url: targetUrl, title: "Gold News" }],
						},
					},
					{ api: "anthropic-messages" } as never,
				);
				const msg = fauxAssistantMessage([fauxToolCall("web_fetch", { url: targetUrl })]);
				return { ...msg, responseId: "msg_tool_1", stopReason: "toolUse" as const };
			},
			fauxAssistantMessage("Fetched ok"),
		]);
		const conv = await bot.harness.conversation(bot.initialPrimary.conversation.id, ctx);
		assert.ok(conv);
		const done = await (
			await bot.approvals.submitUserMessage(conv, {
				type: "input",
				content: "Check gold price",
				entry: {
					kind: USER_ENTRY_KIND,
					data: { text: "Check gold price", at: Date.now(), zone: "UTC" },
				},
			})
		).wait(ctx);
		await conv.waitForIdle(ctx);
		assert.equal(done.status, "done");
		assert.deepEqual(fetchedUrls, [targetUrl]);
		const cards = await bot.approvals.list(conv.id);
		assert.equal(
			cards.filter((c) => c.kind === "web").length,
			0,
			"native search result URL must not raise web approval card",
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
