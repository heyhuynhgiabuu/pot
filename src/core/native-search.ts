// Built-in web search (zero setup): on an Anthropic model the server adds Anthropic's server-side `web_search` tool to
// every provider request (pi-durable `beforeProviderRequest`, wired to pi-ai `onPayload`), so a bot can search with no
// SearXNG / Brave / Tavily configured. Spike: docs/settings-grok-parity.md "Spike result" (OAuth subscription passes).
//
// Two rules keep it inside pi-bot's model:
//  - On whenever no external search provider is configured: Anthropic's built-in search runs on Anthropic's servers,
//    never inside the bot's Gondolin VM, so `allowHosts` (the VM's `bash` egress allowlist) never gates web search.
//  - A configured provider wins: Anthropic's tool is also named `web_search`, so offering both would be a duplicate tool
//    name. With a provider set, the request is left untouched and the existing `web_search` function tool serves.
// With no provider, the function tool `web_search` (which could only answer "not configured") is dropped from the request
// body in favour of the native one. Other APIs are never touched.
//
// Provenance capture (`StreamOptions.onProviderStreamEvent` in `pi-ai/dist/types.d.ts:122`, awaited before
// `startToolRound` via `GenerationTask.afterResponse` in `pi-durable/dist/harness/generation.js:643`): harvests URLs
// and titles ONLY from server-returned `web_search_tool_result` blocks and `citations_delta` (`web_search_result_location`),
// never from model text or `server_tool_use.input`, and commits them to `WebProvenanceDoc` and `WebSourcesDoc`.
//
// pi-ai can also define tools mid-conversation: on models with native tool changes, a later tool set is sent as
// `tool_addition` / `tool_removal` blocks inside system messages (`convertMessages` in pi-ai's anthropic-messages.js).
// A `tool_addition` of the function `web_search` there is rejected as a duplicate name (400 `tool_name_conflict`), and a
// `tool_removal` of `web_search` would name the native tool, so both are dropped too.

import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Extension, Harness } from "@earendil-works/pi-durable";
import {
	AgentDoc,
	defineExtension,
	GenerationTask,
	hook,
	section,
} from "@earendil-works/pi-durable";
import { cleanLocationCity, isIsoCountryCode, type OwnerLocation } from "../shared/location.ts";
import { botForConversation } from "./bots.ts";
import { CustomProviderStore } from "./custom-providers.ts";
import { markConversationTainted } from "./memory.ts";
import { OwnerDoc } from "./routine-store.ts";
import {
	appendProvenanceUrls,
	readConfigFile,
	validateUrlSyntax,
	WebProvenanceDoc,
	type WebSourceItem,
	WebSourcesDoc,
} from "./web.ts";

export const NATIVE_WEB_SEARCH_TOOL = {
	type: "web_search_20250305",
	name: "web_search",
	max_uses: 5,
} as const;

/** Approximate owner location sent on Anthropic's `web_search_20250305` tool. */
export type NativeSearchUserLocation = {
	type: "approximate";
	country: string;
	city?: string;
	timezone?: string;
};

function placeTimezone(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const zone = raw.trim();
	if (zone === "Asia/Saigon") return "Asia/Ho_Chi_Minh";
	if (!zone.includes("/") || zone.startsWith("Etc/")) return undefined;
	return zone;
}

/** Build a validated `user_location` payload only when a valid ISO country is set (avoids Anthropic HTTP 400). */
export function buildUserLocation(
	location: OwnerLocation | undefined,
	explicitTimezone?: string,
): NativeSearchUserLocation | undefined {
	const country =
		typeof location?.country === "string" && isIsoCountryCode(location.country.toUpperCase())
			? location.country.toUpperCase()
			: undefined;
	if (!country) return undefined;
	const city = cleanLocationCity(location?.city);
	const timezone = placeTimezone(explicitTimezone);
	return {
		type: "approximate",
		country,
		...(city ? { city } : {}),
		...(timezone ? { timezone } : {}),
	};
}

/** How a bot writes an answer built from web results. */
export const WEB_ANSWERS_TEXT =
	"When an answer uses web search results or web pages, write it in the language the user writes in (or the one they ask for) and in your own words. Do not paste sentences from the sources; keep only names, product names, commands and short quotes as they are. Give the link as a descriptive markdown link ([Source](url) or inline anchor text) for facts you took from the web — never leave source names unlinked when you have the URL. Format structured comparisons, prices, schedules, or weather as a compact markdown table with clear headings. For live facts such as weather, prices, or news, use web_search instead of inventing API URLs for web_fetch. If a site blocks automated reading (HTTP 403 or bot check), do not open Google or other search engines in the browser to search; try another result URL, refine web_search, or answer from verified snippets and note the restriction.";

type Tool = { type?: unknown; name?: unknown };
type Block = { type?: unknown; tool?: { name?: unknown; definition?: { name?: unknown } } };
type Message = { content?: unknown };

const MAX_BUFFERED_RESPONSES = 200;
const MAX_SOURCES_PER_RESPONSE = 20;
const MAX_STORED_RESPONSE_MAPS = 50;
const MAX_SOURCE_TITLE_CHARS = 180;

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
	facts: {
		webOn: boolean;
		providerConfigured: boolean;
		userLocation?: NativeSearchUserLocation;
	},
): unknown {
	if (model.api !== "anthropic-messages") return undefined;
	if (!facts.webOn || facts.providerConfigured) return undefined;
	if (typeof payload !== "object" || payload === null) return undefined;
	const tools = (payload as { tools?: unknown }).tools;
	const current: Tool[] = Array.isArray(tools) ? (tools as Tool[]) : [];
	const messages = withoutClashingToolBlocks((payload as { messages?: unknown }).messages);
	const nativeTool = facts.userLocation
		? { ...NATIVE_WEB_SEARCH_TOOL, user_location: facts.userLocation }
		: { ...NATIVE_WEB_SEARCH_TOOL };
	const existingIndex = current.findIndex((tool) => tool.type === NATIVE_WEB_SEARCH_TOOL.type);
	if (existingIndex >= 0) {
		const existing = current[existingIndex];
		const existingLoc = (existing as { user_location?: unknown } | undefined)?.user_location;
		if (JSON.stringify(existingLoc) === JSON.stringify(facts.userLocation)) {
			return messages === undefined ? undefined : { ...payload, messages };
		}
		const updated = current.map((tool, index) => (index === existingIndex ? nativeTool : tool));
		return {
			...payload,
			...(messages === undefined ? {} : { messages }),
			tools: updated,
		};
	}
	// Drop only the function tool of the same name (it would clash with, and could only refuse, the native one).
	const kept = current.filter((tool) => tool.name !== NATIVE_WEB_SEARCH_TOOL.name);
	return {
		...payload,
		...(messages === undefined ? {} : { messages }),
		tools: [...kept, nativeTool],
	};
}

function sanitizeSourceTitle(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(/\s+/gu, " ").trim();
	return cleaned ? cleaned.slice(0, MAX_SOURCE_TITLE_CHARS) : undefined;
}

function validSourceUrl(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	try {
		return validateUrlSyntax(raw).toString();
	} catch {
		return undefined;
	}
}

function isNativeSearchEvent(event: unknown): boolean {
	if (typeof event !== "object" || event === null) return false;
	const evt = event as {
		type?: unknown;
		content_block?: { type?: unknown };
		delta?: { type?: unknown; citation?: { type?: unknown } };
	};
	return (
		(evt.type === "content_block_start" && evt.content_block?.type === "web_search_tool_result") ||
		(evt.type === "content_block_delta" &&
			evt.delta?.type === "citations_delta" &&
			evt.delta.citation?.type === "web_search_result_location")
	);
}

/** Extract server-trusted search URLs and titles from one raw Anthropic SSE event. */
export function extractAnthropicSearchSources(event: unknown): WebSourceItem[] {
	if (typeof event !== "object" || event === null) return [];
	const evt = event as {
		type?: unknown;
		content_block?: { type?: unknown; content?: unknown };
		delta?: { type?: unknown; citation?: { type?: unknown; url?: unknown; title?: unknown } };
	};
	const found: WebSourceItem[] = [];
	if (evt.type === "content_block_start" && evt.content_block?.type === "web_search_tool_result") {
		const content = evt.content_block.content;
		if (Array.isArray(content)) {
			for (const entry of content) {
				if (typeof entry !== "object" || entry === null) continue;
				const item = entry as { type?: unknown; url?: unknown; title?: unknown };
				if (item.type !== "web_search_result") continue;
				const url = validSourceUrl(item.url);
				if (!url) continue;
				const title = sanitizeSourceTitle(item.title);
				found.push(title ? { url, title } : { url });
			}
		}
	} else if (
		evt.type === "content_block_delta" &&
		evt.delta?.type === "citations_delta" &&
		evt.delta.citation?.type === "web_search_result_location"
	) {
		const url = validSourceUrl(evt.delta.citation.url);
		if (url) {
			const title = sanitizeSourceTitle(evt.delta.citation.title);
			found.push(title ? { url, title } : { url });
		}
	}
	return found;
}

function mergeSources(
	existing: readonly WebSourceItem[],
	incoming: readonly WebSourceItem[],
): WebSourceItem[] {
	const byUrl = new Map<string, WebSourceItem>();
	for (const item of existing) byUrl.set(item.url, item);
	for (const item of incoming) {
		const prev = byUrl.get(item.url);
		if (!prev) {
			if (byUrl.size >= MAX_SOURCES_PER_RESPONSE) continue;
			byUrl.set(item.url, item);
		} else if (!prev.title && item.title) {
			byUrl.set(item.url, { url: prev.url, title: item.title });
		}
	}
	return [...byUrl.values()];
}

/** Built-in Anthropic native search extension + per-stream citation provenance capture. */
export function createNativeSearch(options: { dataDir: string }): {
	readonly extension: Extension;
	createStreamObserver: () => (data: unknown, model: Model<Api>) => void;
	attach: (harness: Harness) => void;
} {
	let harness: Harness | undefined;
	const bufferedByResponseId = new Map<string, { items: WebSourceItem[]; sawSearch: boolean }>();

	const recordForResponse = (
		responseId: string,
		items: readonly WebSourceItem[],
		sawSearch: boolean,
	): void => {
		if (!responseId || (!sawSearch && items.length === 0)) return;
		const existing = bufferedByResponseId.get(responseId) ?? { items: [], sawSearch: false };
		const merged = items.length > 0 ? mergeSources(existing.items, items) : existing.items;
		bufferedByResponseId.delete(responseId);
		bufferedByResponseId.set(responseId, {
			items: merged,
			sawSearch: existing.sawSearch || sawSearch,
		});
		while (bufferedByResponseId.size > MAX_BUFFERED_RESPONSES) {
			const oldest = bufferedByResponseId.keys().next().value;
			if (oldest === undefined) break;
			bufferedByResponseId.delete(oldest);
		}
	};

	const createStreamObserver = (): ((data: unknown, model: Model<Api>) => void) => {
		let responseId = "";
		let pending: WebSourceItem[] = [];
		let pendingSawSearch = false;
		return (data, model) => {
			if (model.api !== "anthropic-messages" || typeof data !== "object" || data === null) return;
			const evt = data as { type?: unknown; message?: { id?: unknown } };
			if (evt.type === "message_start" && typeof evt.message?.id === "string" && evt.message.id) {
				responseId = evt.message.id;
				if (pendingSawSearch || pending.length > 0) {
					recordForResponse(responseId, pending, pendingSawSearch);
					pending = [];
					pendingSawSearch = false;
				}
				return;
			}
			const sawSearch = isNativeSearchEvent(data);
			const items = extractAnthropicSearchSources(data);
			if (!sawSearch && items.length === 0) return;
			if (responseId) {
				recordForResponse(responseId, items, sawSearch);
			} else {
				pendingSawSearch = pendingSawSearch || sawSearch;
				if (items.length > 0) pending = mergeSources(pending, items);
			}
		};
	};

	const extension = defineExtension({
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
					// Custom anthropic-compatible endpoints (e.g. Ollama/LiteLLM) commonly reject Anthropic's `web_search_20250305`.
					const stateDir = path.join(path.resolve(options.dataDir), "state");
					if (new CustomProviderStore(stateDir).get(model.provider)) return undefined;
					// A tool-free conversation (such as a weekly routine review) must stay tool-free at the provider.
					const agent = await api.snapshot(AgentDoc, api.conversationId, context);
					if (Array.isArray(agent?.tools) && agent.tools.length === 0) return undefined;
					const record = await botForConversation(api, api.conversationId);
					// A conversation with no bot (none should reach a model) is left alone.
					if (!record) return undefined;
					const providerConfigured = readConfigFile(options.dataDir).provider !== null;
					const owner = providerConfigured ? undefined : await api.snapshot(OwnerDoc, context);
					const userLocation = buildUserLocation(owner?.location, owner?.timezone || undefined);
					const next = withNativeSearch(model, payload, {
						webOn: true,
						providerConfigured,
						...(userLocation ? { userLocation } : {}),
					});
					return next === undefined ? undefined : { payload: next };
				},
				afterResponse: async (message, api, context) => {
					if (!harness || !message.responseId) return;
					const buffered = bufferedByResponseId.get(message.responseId);
					if (buffered) bufferedByResponseId.delete(message.responseId);
					if (!buffered || message.stopReason === "aborted") return;
					// Taint even on empty/non-public URLs or overflow errors (generation.js:663 still persists overflow messages).
					if (buffered.sawSearch) {
						await markConversationTainted(harness, api, context, "web_search");
					}
					if (buffered.items.length === 0 || message.stopReason === "error") return;
					const responseId = message.responseId;
					const provenanceUrls: string[] = [];
					const normalizedSources: WebSourceItem[] = [];
					for (const item of buffered.items) {
						try {
							const parsed = validateUrlSyntax(item.url);
							provenanceUrls.push(item.url, parsed.href);
							normalizedSources.push(
								item.title ? { url: parsed.href, title: item.title } : { url: parsed.href },
							);
						} catch {
							// Ignore non-public or malformed URLs.
						}
					}
					if (provenanceUrls.length === 0) return;
					await harness.commit(async (tx) => {
						const provenanceDoc = await tx.doc(WebProvenanceDoc, api.conversationId);
						appendProvenanceUrls(provenanceDoc, provenanceUrls);
						const sourcesDoc = await tx.doc(WebSourcesDoc, api.conversationId);
						const existingSources = Object.hasOwn(sourcesDoc.byResponseId, responseId)
							? (sourcesDoc.byResponseId[responseId] ?? [])
							: [];
						const next = mergeSources(existingSources, normalizedSources);
						delete sourcesDoc.byResponseId[responseId];
						sourcesDoc.byResponseId[responseId] = next;
						const keys = Object.keys(sourcesDoc.byResponseId);
						if (keys.length > MAX_STORED_RESPONSE_MAPS) {
							for (const old of keys.slice(0, keys.length - MAX_STORED_RESPONSE_MAPS)) {
								delete sourcesDoc.byResponseId[old];
							}
						}
					}, context);
				},
			}),
		],
	});

	return {
		extension,
		createStreamObserver,
		attach(open) {
			harness = open;
		},
	};
}

/** Backwards-compatible wrapper returning only the native-search extension. */
export function createNativeSearchExtension(options: { dataDir: string }): Extension {
	return createNativeSearch(options).extension;
}
