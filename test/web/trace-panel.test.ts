// Slice 3 UI tests (docs/tech-layer-design.md Slice 3):
// Pure trace-words state copy & formatters, closed ComputerPage SSR (no banned words, no style=,
// no <h3> inside <summary>), and expanded TracePanel SSR (switch, filters, runs, SVG timing bars, handoffs).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	formatTraceCost,
	formatTraceDuration,
	formatTraceOutcome,
	formatTraceTokens,
	stepBarGeometry,
	traceStatusSentence,
	traceSummaryStatus,
} from "../../web/src/trace-words.ts";

const root = path.resolve(import.meta.dirname, "../..");
const BANNED_SIMPLE_WORDS =
	/\b(slug|allowlist|egress|hosts?|conversation id|livedoc|tool calls?|inherited)\b/i;

test("trace-words covers all four enabled/active states plus stopped", () => {
	assert.equal(traceSummaryStatus({ enabled: false, active: false, stopped: false }), "Off");
	assert.equal(
		traceStatusSentence({ enabled: false, active: false, stopped: false }),
		"Off. Turn on, then restart this server, to record runs.",
	);

	assert.equal(traceSummaryStatus({ enabled: true, active: false, stopped: false }), "Turning on");
	assert.equal(
		traceStatusSentence({ enabled: true, active: false, stopped: false }),
		"Turned on. Recording starts when this server is restarted.",
	);

	assert.equal(traceSummaryStatus({ enabled: true, active: true, stopped: false }), "Recording");
	assert.equal(
		traceStatusSentence({ enabled: true, active: true, stopped: false }),
		"Recording. Kept for 7 days. Never includes message text, prompts or tool arguments.",
	);

	assert.equal(traceSummaryStatus({ enabled: false, active: true, stopped: false }), "Turning off");
	assert.equal(
		traceStatusSentence({ enabled: false, active: true, stopped: false }),
		"Turned off. Recording stops when this server is restarted.",
	);

	assert.equal(traceSummaryStatus({ enabled: true, active: false, stopped: true }), "Stopped");
	assert.equal(
		traceStatusSentence({ enabled: true, active: false, stopped: true }),
		"Recording stopped because of a storage problem.",
	);
});

test("trace-words formatters and SVG bar geometry", () => {
	assert.equal(formatTraceDuration(340), "340ms");
	assert.equal(formatTraceDuration(1250), "1.3s");
	assert.equal(formatTraceDuration(65_000), "1m 5s");
	assert.equal(formatTraceTokens(512), "512");
	assert.equal(formatTraceTokens(7391), "7.4k");
	assert.equal(formatTraceCost(0), "");
	assert.equal(formatTraceCost(0.024), "$0.02");
	assert.equal(formatTraceOutcome("done"), "Done");
	assert.equal(formatTraceOutcome("error"), "Failed");
	assert.equal(formatTraceOutcome("unanswered"), "Stopped");

	assert.deepEqual(stepBarGeometry(250, 500, 1000), { x: 25, width: 50 });
	assert.deepEqual(stepBarGeometry(0, 1, 10_000), { x: 0, width: 2 });
	assert.deepEqual(stepBarGeometry(0, 0, 0), { x: 0, width: 100 });
});

test("ComputerPage closed fold and TracePanel SSR obey plain-language, SVG-attribute, and no-inline-style rules", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: `
					import { createElement } from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import { ComputerPage } from "./web/src/Computer.tsx";
					import { TracePanel } from "./web/src/TracePanel.tsx";
					export function renderComputer(initial) {
						return renderToStaticMarkup(createElement(ComputerPage, { onUnauthorized: () => {}, initial }));
					}
					export function renderTracePanel(initial) {
						return renderToStaticMarkup(createElement(TracePanel, {
							config: initial.config,
							onConfigChange: () => {},
							onUnauthorized: () => {},
							initial,
						}));
					}
				`,
				resolveDir: root,
				loader: "tsx",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
		});
		const require = createRequire(import.meta.url);
		const mod = require(outfile) as {
			renderComputer: (initial: unknown) => string;
			renderTracePanel: (initial: unknown) => string;
		};

		// 1. Closed ComputerPage
		const computerHtml = mod.renderComputer({
			server: { address: "http://127.0.0.1:4100", version: "0.0.0" },
			traceConfig: { enabled: false, active: false, stopped: false },
		});
		assert.ok(computerHtml.includes('id="run-trace"'), "Run trace fold present");
		assert.ok(computerHtml.includes("Run trace"), "Run trace label present");
		assert.ok(computerHtml.includes("Off"), "closed status pill present");
		assert.ok(!computerHtml.includes("style="), "zero inline styles");
		assert.ok(!/<summary[^>]*>[\s\S]*?<h[1-6]/i.test(computerHtml), "no heading inside <summary>");
		const computerText = computerHtml.replace(/<[^>]+>/g, " ");
		assert.ok(
			!BANNED_SIMPLE_WORDS.test(computerText),
			`closed ComputerPage matched banned word: ${computerText}`,
		);

		// 2. Expanded TracePanel
		const traceId = "11111111-1111-4111-8111-111111111111:1";
		const childId = "11111111-1111-4111-8111-111111111111:2";
		const run = {
			traceId,
			shortId: "1111:1",
			bot: "pi",
			startedMs: 1700000000000,
			durationMs: 3400,
			outcome: "done",
			woke: "a message from the user",
			requests: 1,
			input: 4200,
			output: 310,
			cacheRead: 1000,
			cacheWrite: 0,
			cost: 0.02,
		};
		const detail = {
			...run,
			steps: [
				{
					depth: 0,
					kind: "thinking",
					label: "thinking",
					offsetMs: 0,
					durationMs: 900,
					status: "ok",
				},
				{
					depth: 1,
					kind: "model",
					label: "model request",
					offsetMs: 50,
					durationMs: 800,
					status: "ok",
					model: "openai/gpt-4.1",
					input: 4200,
					output: 310,
					cacheRead: 1000,
					cacheWrite: 0,
					cost: 0.02,
				},
				{
					depth: 0,
					kind: "tool",
					label: "ask another bot",
					offsetMs: 1000,
					durationMs: 2200,
					status: "ok",
				},
			],
			linkedFrom: [],
			linkedTo: [{ traceId: childId, shortId: "1111:2", bot: "scout" }],
		};

		const panelHtml = mod.renderTracePanel({
			config: { enabled: true, active: true, stopped: false },
			page: {
				runs: [run],
				cursor: '[1700000000000000,"11111111-1111-4111-8111-111111111111:1"]',
			},
			bots: [
				{ slug: "pi", name: "Pi" },
				{ slug: "scout", name: "Scout" },
			],
			details: { [traceId]: detail },
			expandedId: traceId,
		});

		assert.ok(panelHtml.includes('role="switch"'), "switch present");
		assert.ok(panelHtml.includes('aria-checked="true"'), "switch checked");
		assert.ok(panelHtml.includes("Only runs that failed"), "error filter present");
		assert.ok(panelHtml.includes("Handed off to Scout"), "handoff chip present");
		assert.ok(panelHtml.includes("ask another bot"), "tool step present");
		assert.ok(panelHtml.includes("openai/gpt-4.1"), "model info present");
		assert.ok(panelHtml.includes("<svg"), "SVG timing bar present");
		assert.ok(panelHtml.includes('width="26.5"'), "SVG geometric width attribute present");
		assert.ok(panelHtml.includes("Load older"), "pagination button present");
		assert.ok(!panelHtml.includes("style="), "zero inline styles in TracePanel");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
