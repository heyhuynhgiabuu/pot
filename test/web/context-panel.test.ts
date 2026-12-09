// Slice 2 UI tests: pure wording (no banned words when closed), SVG bar attributes, and SSR of ContextPanel & BotPage.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotContextInfo } from "../../web/src/api.ts";
import {
	closedContextStatus,
	contextBarGeometry,
	contextHeadline,
	formatTokenCount,
	lastSummarizedText,
} from "../../web/src/context-words.ts";

const root = path.resolve(import.meta.dirname, "../..");
const BANNED = /\b(slug|allowlist|egress|hosts?|conversation id|livedoc|tool calls?|inherited)\b/i;
const CLOSED_TECHNICAL = /\b(context|tokens?|compaction|compact)\b/i;

test("closedContextStatus uses plain words with zero banned or technical terms", () => {
	const cases: [BotContextInfo | undefined, string][] = [
		[undefined, ""],
		[{ state: "not-measured", messages: 0, canCompact: false, compacting: false }, "Fresh chat"],
		[
			{ state: "not-measured", messages: 4, canCompact: false, compacting: false },
			"Plenty of room",
		],
		[
			{
				state: "measured",
				tokens: 30_000,
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: 8,
				canCompact: false,
				compacting: false,
			},
			"Plenty of room",
		],
		[
			{
				state: "measured",
				tokens: 112_000,
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: 20,
				canCompact: true,
				compacting: false,
			},
			"Getting long",
		],
		[
			{
				state: "measured",
				tokens: 145_000,
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: 30,
				canCompact: true,
				compacting: false,
			},
			"Summarizing soon",
		],
		[
			{
				state: "measured",
				tokens: 145_000,
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: 30,
				canCompact: true,
				compacting: true,
			},
			"Summarizing…",
		],
	];
	for (const [info, expected] of cases) {
		const status = closedContextStatus(info);
		assert.equal(status, expected);
		assert.doesNotMatch(status, BANNED);
		assert.doesNotMatch(status, CLOSED_TECHNICAL);
	}
});

test("contextHeadline, formatTokenCount, lastSummarizedText, and SVG geometry across all three honest states", () => {
	assert.equal(formatTokenCount(850), "850");
	assert.equal(formatTokenCount(1420), "1.4K");
	assert.equal(formatTokenCount(112_000), "112K");
	assert.equal(lastSummarizedText(undefined), "Last summarized: never");

	const measured: BotContextInfo = {
		state: "measured",
		tokens: 112_000,
		contextWindow: 200_000,
		autoAt: 151_000,
		blockingAt: 183_616,
		messages: 14,
		canCompact: true,
		compacting: false,
	};
	assert.equal(contextHeadline(measured), "About 112K of 200K · auto-summarizes near 151K");
	assert.deepEqual(contextBarGeometry(measured), { pct: 56, fillWidth: 112, autoX: 151 });

	const notMeasured: BotContextInfo = {
		state: "not-measured",
		messages: 2,
		canCompact: false,
		compacting: false,
	};
	assert.equal(contextHeadline(notMeasured), "Measured after the next reply");
	assert.equal(contextBarGeometry(notMeasured), undefined);

	const unknownWindow: BotContextInfo = {
		state: "unknown-window",
		tokens: 42_000,
		messages: 10,
		canCompact: true,
		compacting: false,
	};
	assert.equal(contextHeadline(unknownWindow), "About 42K used");
	assert.equal(contextBarGeometry(unknownWindow), undefined);
});

test("ContextPanel SSR: inline SVG uses geometric attributes only, no style=, honest states render cleanly", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ctx-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: `
					import { createElement } from "react";
					import { renderToString } from "react-dom/server";
					import { ContextPanel } from "./web/src/ContextPanel.tsx";
					export function renderPanel(info) {
						return renderToString(createElement(ContextPanel, {
							slug: "scout",
							info,
							loading: false,
							error: undefined,
							onUpdated: () => {},
							onUnauthorized: () => {},
						}));
					}
				`,
				resolveDir: root,
				loader: "ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const ssr = createRequire(import.meta.url)(outfile) as {
			renderPanel(info: BotContextInfo): string;
		};

		const measuredHtml = ssr.renderPanel({
			state: "measured",
			tokens: 112_000,
			contextWindow: 200_000,
			autoAt: 151_000,
			blockingAt: 183_616,
			messages: 14,
			canCompact: true,
			compacting: false,
			model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
		});
		assert.match(measuredHtml, /<svg[^>]*class="context-bar"[^>]*viewBox="0 0 200 8"/);
		assert.match(measuredHtml, /width="112"/);
		assert.match(measuredHtml, /x1="151"/);
		assert.match(measuredHtml, /About 112K of 200K/);
		assert.match(measuredHtml, /Compact now/);
		assert.doesNotMatch(measuredHtml, /\bstyle=/);

		const notMeasuredHtml = ssr.renderPanel({
			state: "not-measured",
			messages: 2,
			canCompact: false,
			compacting: false,
		});
		assert.doesNotMatch(notMeasuredHtml, /<svg/);
		assert.match(notMeasuredHtml, /Measured after the next reply/);
		assert.match(notMeasuredHtml, /Not enough earlier messages yet\./);
		assert.doesNotMatch(notMeasuredHtml, /\bstyle=/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
