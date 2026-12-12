// Web sources sanitization, DTO projection, timeline propagation, and SourcesStrip SSR tests (PR 4).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage, JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	type EntryId,
	type EntryRecord,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { build } from "esbuild";
import { USER_ENTRY_KIND } from "../../src/core/user-input.ts";
import {
	MAX_ENTRY_SOURCES,
	normalizeWebSources,
	sanitizeSourceTitle,
	sanitizeWebSourceUrl,
	sourceHost,
	sourceMonogram,
} from "../../src/shared/web-sources.ts";
import { entryDtos, extractMarkdownSources, extractToolResultSources } from "../../src/web/dto.ts";

const root = path.resolve(import.meta.dirname, "../..");

const CONV_ID = 1 as ConversationId;

function userRecord(id: number, text: string): EntryRecord {
	return {
		id: id as EntryId,
		conversationId: CONV_ID,
		kind: USER_ENTRY_KIND,
		data: { text },
		model: [{ role: "user", content: text, timestamp: id * 1000 }],
	};
}

function assistantRecord(
	id: number,
	text: string,
	options: {
		responseId?: string;
		stopReason?: AssistantMessage["stopReason"];
		toolCalls?: { id: string; name: string; arguments: JsonObject }[];
	} = {},
): EntryRecord {
	const content: AssistantMessage["content"] = [];
	if (text) content.push({ type: "text", text });
	for (const tc of options.toolCalls ?? []) {
		content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
	}
	const message: AssistantMessage = {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		...(options.responseId ? { responseId: options.responseId } : {}),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options.stopReason ?? "stop",
		timestamp: id * 1000,
	};
	return {
		id: id as EntryId,
		conversationId: CONV_ID,
		kind: AssistantEntry.kind,
		data: {},
		model: [message],
	};
}

function toolResultRecord(
	id: number,
	toolCallId: string,
	toolName: string,
	text: string,
	options: { isError?: boolean } = {},
): EntryRecord {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: Boolean(options.isError),
		timestamp: id * 1000,
	};
	return {
		id: id as EntryId,
		conversationId: CONV_ID,
		kind: ToolResultEntry.kind,
		data: {},
		model: [message],
	};
}

test("web-sources helpers: sanitize URLs, upgrade missing titles on dedup, cap at 8, derive host/monogram", () => {
	assert.equal(
		sanitizeWebSourceUrl("https://www.pnj.com.vn/gia-vang"),
		"https://www.pnj.com.vn/gia-vang",
	);
	assert.equal(sanitizeWebSourceUrl("http://example.com/a#frag"), "http://example.com/a#frag");
	for (const unsafe of [
		"",
		"   ",
		"/relative/path",
		"#anchor",
		"javascript:alert(1)",
		"data:text/html,<script>",
		"file:///etc/passwd",
		"mailto:test@example.com",
		"https://user:pass@example.com/secret",
	]) {
		assert.equal(sanitizeWebSourceUrl(unsafe), undefined, unsafe);
	}

	assert.equal(sanitizeSourceTitle("  Bang\n\tgia   PNJ \u0007 "), "Bang gia PNJ");
	const long = "A".repeat(200);
	assert.equal(sanitizeSourceTitle(long)?.length, 160);

	const normalized = normalizeWebSources([
		{ url: "https://example.com/1" },
		{ url: "javascript:alert(1)", title: "Evil" },
		{ url: "https://example.com/1", title: "First Title" },
		...Array.from({ length: 12 }, (_, i) => ({
			url: `https://site${i}.example/page`,
			title: `Site ${i}`,
		})),
	]);
	assert.equal(normalized.length, MAX_ENTRY_SOURCES);
	assert.deepEqual(normalized[0], { url: "https://example.com/1", title: "First Title" });
	assert.equal(sourceHost("https://www.DanTri.com.vn/tin"), "dantri.com.vn");
	assert.equal(sourceMonogram("dantri.com.vn"), "D");
	assert.equal(sourceMonogram("---"), "W");
});

test("extractMarkdownSources extracts inline/table/blockquote links and ignores code blocks and footnotes", () => {
	const md = [
		"Xem [**PNJ**](https://pnj.com.vn/gia) và [bad](javascript:alert(1)) cùng [mail](mailto:hi@pnj.com.vn).",
		"",
		"> Theo [Báo Đầu Tư](https://baodautu.vn/tin)[^1].",
		"",
		"| Sàn | Link |",
		"| --- | --- |",
		"| SJC | [SJC Official](https://sjc.com.vn) |",
		"",
		"Inline `[Ignored](https://ignored.example)` should not count.",
		"",
		"```markdown",
		"[CodeFence](https://code.example/skip)",
		"```",
		"",
		"[^1]: https://footnote.example/skip",
	].join("\n");
	assert.deepEqual(extractMarkdownSources(md), [
		{ url: "https://pnj.com.vn/gia", title: "PNJ" },
		{ url: "https://baodautu.vn/tin", title: "Báo Đầu Tư" },
		{ url: "https://sjc.com.vn/", title: "SJC Official" },
	]);
});

test("entryDtos harvests WebSourcesDoc, web_search, web_fetch, live contextEntries, and resets at turn boundary", () => {
	const entriesTurn1: EntryRecord[] = [
		userRecord(1, "Giá vàng hôm nay?"),
		assistantRecord(2, "", {
			responseId: "resp_search_1",
			stopReason: "toolUse",
			toolCalls: [{ id: "tc1", name: "web_search", arguments: { query: "gia vang" } }],
		}),
		toolResultRecord(
			3,
			"tc1",
			"web_search",
			[
				'<untrusted_web_search provider="tavily" query="gia vang" fetched_at="2026-12-12T00:00:00Z">',
				"1. Bảng giá PNJ 24h",
				"   URL: https://pnj.com.vn/vang",
				"   Snippet: Quoted URL follows:",
				"   URL: https://decoy-inside-snippet.example/fake",
				"2. Bad",
				"   URL: javascript:alert(1)",
				"3. VnExpress Kinh Doanh",
				"   URL: https://vnexpress.net/vang",
				"</untrusted_web_search>",
			].join("\n"),
		),
		assistantRecord(4, "", {
			stopReason: "toolUse",
			toolCalls: [{ id: "tc2", name: "web_fetch", arguments: { url: "https://sjc.com.vn/gia" } }],
		}),
		toolResultRecord(
			5,
			"tc2",
			"web_fetch",
			'<untrusted_web_content url="https://sjc.com.vn/gia" fetched_at="2026-12-12T00:00:00Z">\nbody\n</untrusted_web_content>',
		),
		// Failed web_fetch must not add sources.
		toolResultRecord(
			6,
			"tc3",
			"web_fetch",
			'<untrusted_web_content url="https://err.example/fail" fetched_at="2026-12-12T00:00:00Z">',
			{ isError: true },
		),
		assistantRecord(
			7,
			"Xem thêm tại [Source](https://pnj.com.vn/vang) và [Reuters](https://reuters.com/gold).",
			{ responseId: "resp_final_1" },
		),
		// Next turn must NOT inherit turn 1's sources.
		userRecord(8, "Chào buổi sáng"),
		assistantRecord(9, "Chào bạn!"),
		// Errored assistant entry must NOT carry sources.
		userRecord(10, "Thử lỗi"),
		assistantRecord(11, "[Link](https://broken.example)", { stopReason: "error" }),
	];

	const dtos = entryDtos(entriesTurn1, undefined, undefined, undefined, {
		webSourcesByResponseId: {
			resp_final_1: [{ url: "https://anthropic-cited.example/gold", title: "Anthropic Grounded" }],
		},
		contextEntries: entriesTurn1,
	});
	const ans7 = dtos.find((d) => d.kind === "assistant" && d.id === 7);
	assert.ok(ans7 && ans7.kind === "assistant");
	// Generic "Source" label is upgraded with the server web_search title ("Bảng giá PNJ 24h").
	assert.deepEqual(ans7.sources, [
		{ url: "https://pnj.com.vn/vang", title: "Bảng giá PNJ 24h" },
		{ url: "https://reuters.com/gold", title: "Reuters" },
		{ url: "https://sjc.com.vn/gia" },
		{ url: "https://anthropic-cited.example/gold", title: "Anthropic Grounded" },
		{ url: "https://vnexpress.net/vang", title: "VnExpress Kinh Doanh" },
	]);
	const ans9 = dtos.find((d) => d.kind === "assistant" && d.id === 9);
	assert.ok(ans9 && ans9.kind === "assistant");
	assert.equal(ans9.sources, undefined);
	const ans11 = dtos.find((d) => d.kind === "assistant" && d.id === 11);
	assert.ok(ans11 && ans11.kind === "assistant");
	assert.equal(ans11.sources, undefined);

	const searchEntry = entriesTurn1[2];
	assert.ok(searchEntry);
	assert.equal(extractToolResultSources(searchEntry).length, 2);

	// Live SSE slice containing only entry #7 still sees turn-1 tool results via contextEntries.
	const liveEntry = entriesTurn1[6];
	assert.ok(liveEntry);
	const liveDtos = entryDtos([liveEntry], undefined, undefined, undefined, {
		webSourcesByResponseId: {
			resp_final_1: [{ url: "https://anthropic-cited.example/gold", title: "Anthropic Grounded" }],
		},
		contextEntries: entriesTurn1,
	});
	assert.deepEqual(
		liveDtos[0]?.kind === "assistant" ? liveDtos[0].sources : undefined,
		ans7.sources,
	);
});

const ssrSource = `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SourcesStrip } from "./web/src/SourcesStrip.tsx";
import { buildTimeline } from "./web/src/turns.ts";
import { TurnView } from "./web/src/Timeline.tsx";

export function renderStrip(sources) {
	return renderToStaticMarkup(createElement(SourcesStrip, { sources }));
}

export function renderTimelineSources() {
	const entries = [
		{ id: 1, kind: "user", text: "Check sources", at: 1000 },
		{
			id: 2,
			kind: "assistant",
			text: "First paragraph",
			toolCalls: [],
			sources: [{ url: "https://pnj.com.vn/gia", title: "Bảng giá PNJ" }],
			at: 2000,
		},
		{
			id: 3,
			kind: "assistant",
			text: "Second paragraph with <img src=x>",
			toolCalls: [],
			sources: [
				{ url: "https://pnj.com.vn/gia", title: "Bảng giá PNJ" },
				{ url: "https://sjc.com.vn", title: "<script>SJC</script>" },
				{ url: "javascript:alert(1)", title: "XSS" },
			],
			at: 3000,
		},
	];
	const items = buildTimeline(entries);
	const turn = items.find((item) => item.type === "turn");
	return {
		answerSources: turn?.type === "turn" ? turn.answer?.sources : undefined,
		html: renderToStaticMarkup(
			turn?.type === "turn"
				? createElement(TurnView, { turn, latest: true, botName: "Pi Bot", actions: {} })
				: null,
		),
	};
}
`;

test("SourcesStrip and Timeline SSR: monogram badges, escaped titles, unsafe URLs stripped, zero inline style or external img", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-sources-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: ssrSource, resolveDir: root, loader: "ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			outfile,
		});
		const require = createRequire(import.meta.url);
		const ssr = require(outfile) as {
			renderStrip(sources: { url: string; title?: string }[]): string;
			renderTimelineSources(): {
				answerSources: { url: string; title?: string }[] | undefined;
				html: string;
			};
		};
		assert.equal(ssr.renderStrip([]), "");
		assert.equal(ssr.renderStrip([{ url: "javascript:alert(1)", title: "bad" }]), "");

		const stripHtml = ssr.renderStrip([
			{ url: "https://www.dantri.com.vn/tin", title: "<b>Dân Trí</b>" },
			{ url: "javascript:alert(1)", title: "Evil" },
		]);
		assert.match(stripHtml, /<nav class="sources-strip" aria-label="Sources">/);
		assert.match(stripHtml, /href="https:\/\/www\.dantri\.com\.vn\/tin"/);
		assert.match(stripHtml, /class="source-badge" data-tone="[0-7]"/);
		assert.match(stripHtml, />D<\/span>/);
		assert.match(stripHtml, /&lt;b&gt;Dân Trí&lt;\/b&gt;/);
		assert.doesNotMatch(stripHtml, /javascript:/i);
		assert.doesNotMatch(stripHtml, /\bstyle=|<img\b/i);

		const { answerSources, html } = ssr.renderTimelineSources();
		assert.deepEqual(answerSources, [
			{ url: "https://pnj.com.vn/gia", title: "Bảng giá PNJ" },
			{ url: "https://sjc.com.vn/", title: "<script>SJC</script>" },
		]);
		assert.match(html, /class="sources-strip"/);
		assert.match(html, /&lt;script&gt;SJC&lt;\/script&gt;/);
		assert.doesNotMatch(html, /<script>SJC<\/script>|javascript:/i);
		assert.doesNotMatch(html, /\bstyle=|<img\b/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
