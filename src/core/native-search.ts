// Built-in web search (zero setup): on an Anthropic model the server adds Anthropic's server-side `web_search` tool to
// every provider request (pi-durable `beforeProviderRequest`, wired to pi-ai `onPayload`), so a bot can search with no
// SearXNG / Brave / Tavily configured. Spike: docs/settings-grok-parity.md "Spike result" (OAuth subscription passes).
//
// Two rules keep it inside pi-bot's model:
//  - On by default (owner: search must work with no setup, like Grok Bot). The search runs on Anthropic's servers, not
//    from the bot's VM, so the global `PI_BOT_ALLOW_HOSTS` (empty by default = the VM has no egress) does not gate it.
//    Only a bot whose OWN list was set to none (`allowHosts: []`, "no websites") gets no search.
//  - A configured provider wins: Anthropic's tool is also named `web_search`, so offering both would be a duplicate tool
//    name. With a provider set, the request is left untouched and the existing `web_search` function tool serves.
// With no provider, the function tool `web_search` (which could only answer "not configured") is dropped from the request
// body in favour of the native one. Other APIs are never touched.
//
// pi-ai can also define tools mid-conversation: on models with native tool changes, a later tool set is sent as
// `tool_addition` / `tool_removal` blocks inside system messages (`convertMessages` in pi-ai's anthropic-messages.js).
// A `tool_addition` of the function `web_search` there is rejected as a duplicate name (400 `tool_name_conflict`), and a
// `tool_removal` of `web_search` would name the native tool, so both are dropped too.
//
// Every bot also gets the `web-answers` prompt section: search results and pages are mostly English, and without it a
// bot pastes source sentences into an answer the user asked for in Vietnamese. Not gated on the website list: a bot set
// to no websites can still fetch a link the user gives and search a configured provider (web.ts). The text is static,
// so the prompt cache stays stable between requests.

import type { Api, Model } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	defineExtension,
	GenerationTask,
	hook,
	section,
} from "@earendil-works/pi-durable";
import { botForConversation } from "./bots.ts";
import { readConfigFile } from "./web.ts";

export const NATIVE_WEB_SEARCH_TOOL = {
	type: "web_search_20250305",
	name: "web_search",
	max_uses: 5,
} as const;

/** How a bot writes an answer built from web results. */
export const WEB_ANSWERS_TEXT =
	"When an answer uses web search results or web pages, write it in the language the user writes in (or the one they ask for) and in your own words. Do not paste sentences from the sources; keep only names, product names, commands and short quotes as they are. Give the link for facts you took from the web.";

type Tool = { type?: unknown; name?: unknown };
type Block = { type?: unknown; tool?: { name?: unknown; definition?: { name?: unknown } } };
type Message = { content?: unknown };

/** A mid-conversation block that adds or removes a tool named like the native one. */
function clashes(block: Block): boolean {
	if (block.type === "tool_addition")
		return block.tool?.definition?.name === NATIVE_WEB_SEARCH_TOOL.name;
	if (block.type === "tool_removal") return block.tool?.name === NATIVE_WEB_SEARCH_TOOL.name;
	return false;
}

/** The messages without clashing tool blocks (a message left with no content is dropped), or `undefined` if none. */
function withoutClashingToolBlocks(messages: unknown): unknown[] | undefined {
	if (!Array.isArray(messages)) return undefined;
	let changed = false;
	const out: unknown[] = [];
	for (const message of messages as Message[]) {
		const content = message?.content;
		if (!Array.isArray(content) || !(content as Block[]).some(clashes)) {
			out.push(message);
			continue;
		}
		changed = true;
		const kept = (content as Block[]).filter((block) => !clashes(block));
		if (kept.length > 0) out.push({ ...message, content: kept });
	}
	return changed ? out : undefined;
}

/**
 * The request body with the native tool added, or `undefined` when nothing changes: not Anthropic Messages, web off,
 * a provider configured, or the tool already there with no clashing mid-conversation tool block. Pure; the caller
 * supplies the two facts it cannot see.
 */
export function withNativeSearch(
	model: Pick<Model<Api>, "api">,
	payload: unknown,
	facts: { webOn: boolean; providerConfigured: boolean },
): unknown {
	if (model.api !== "anthropic-messages") return undefined;
	if (!facts.webOn || facts.providerConfigured) return undefined;
	if (typeof payload !== "object" || payload === null) return undefined;
	const tools = (payload as { tools?: unknown }).tools;
	const current: Tool[] = Array.isArray(tools) ? (tools as Tool[]) : [];
	const messages = withoutClashingToolBlocks((payload as { messages?: unknown }).messages);
	if (current.some((tool) => tool.type === NATIVE_WEB_SEARCH_TOOL.type)) {
		return messages === undefined ? undefined : { ...payload, messages };
	}
	// Drop only the function tool of the same name (it would clash with, and could only refuse, the native one).
	const kept = current.filter((tool) => tool.name !== NATIVE_WEB_SEARCH_TOOL.name);
	return {
		...payload,
		...(messages === undefined ? {} : { messages }),
		tools: [...kept, { ...NATIVE_WEB_SEARCH_TOOL }],
	};
}

export function createNativeSearchExtension(options: { dataDir: string }) {
	return defineExtension({
		name: "pibot-native-search",
		sections: [
			section(
				"web-answers",
				async (input) => {
					const record = await botForConversation(input.read, input.conversationId);
					return record ? WEB_ANSWERS_TEXT : undefined;
				},
				{ tag: true },
			),
		],
		hooks: [
			hook(GenerationTask, {
				beforeProviderRequest: async ({ model, payload }, api, context) => {
					if (model.api !== "anthropic-messages") return undefined;
					// A tool-free conversation (such as a weekly routine review) must stay tool-free at the provider.
					const agent = await api.snapshot(AgentDoc, api.conversationId, context);
					if (Array.isArray(agent?.tools) && agent.tools.length === 0) return undefined;
					const record = await botForConversation(api, api.conversationId);
					// A conversation with no bot (none should reach a model) is left alone.
					if (!record) return undefined;
					const webOn = record.allowHosts === undefined || record.allowHosts.length > 0;
					const providerConfigured = readConfigFile(options.dataDir).provider !== null;
					const next = withNativeSearch(model, payload, { webOn, providerConfigured });
					return next === undefined ? undefined : { payload: next };
				},
			}),
		],
	});
}
