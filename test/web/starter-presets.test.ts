// Starter bot presets (Slice C): validates all 5 curated presets against server `parseTemplate` and client `readTemplate`,
// verifies lazy-chunk isolation (bot-presets.ts imported only in NewBot.tsx), full Vietnamese i18n coverage, and
// TemplateDialog rendering for `source: "preset"` ("Built-in template" note + full instructions).
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	BOT_TEMPLATE_FORMAT,
	BOT_TEMPLATE_VERSION,
	parseTemplate,
} from "../../src/core/bot-template.ts";
import { BOT_PRESETS } from "../../web/src/bot-presets.ts";
import { permissionNotes, readTemplate } from "../../web/src/bot-template.ts";
import { VI_MESSAGES } from "../../web/src/i18n-vi.ts";

const root = path.resolve(import.meta.dirname, "../..");

test("BOT_PRESETS defines the 5 starter presets in order, strictly conforming to pibot.template v1", () => {
	assert.deepEqual(
		BOT_PRESETS.map((preset) => preset.name),
		["Morning Brief", "Researcher", "Writing Coach", "Expense Tracker", "Meeting Prep"],
	);
	assert.equal(new Set(BOT_PRESETS.map((preset) => preset.id)).size, 5);

	for (const preset of BOT_PRESETS) {
		const server = parseTemplate(preset.preview.value);
		assert.equal(server.ok, true, `${preset.id}: ${server.ok ? "" : server.message}`);
		if (!server.ok) continue;
		assert.equal(server.template.format, BOT_TEMPLATE_FORMAT);
		assert.equal(server.template.version, BOT_TEMPLATE_VERSION);
		assert.equal(server.template.name, preset.name);
		assert.equal(server.template.description, preset.summary);
		assert.ok(server.template.instructions.trim().length > 0, `${preset.id} has instructions`);
		assert.deepEqual(server.template.memories, []);
		assert.deepEqual(server.template.permissions?.allowHosts, []);

		const client = readTemplate(preset.preview.value);
		assert.equal(client.ok, true, `${preset.id}: client readTemplate`);
		assert.equal(preset.preview.source, "preset");
		assert.deepEqual(
			permissionNotes(preset.preview, { mode: "auto", computer: "allow", servers: [] }),
			[],
		);
	}
});

test("bot-presets.ts is imported ONLY inside the lazy NewBot chunk (0 B added to First-load JS)", () => {
	const webSrc = path.join(root, "web", "src");
	const importers: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
				const content = readFileSync(full, "utf8");
				if (content.includes("bot-presets")) {
					importers.push(path.relative(webSrc, full));
				}
			}
		}
	};
	walk(webSrc);
	assert.deepEqual(importers, ["NewBot.tsx"]);
});

test("every starter preset name and summary has a Vietnamese translation in VI_MESSAGES", () => {
	for (const preset of BOT_PRESETS) {
		const viName = VI_MESSAGES[preset.name];
		const viSummary = VI_MESSAGES[preset.summary];
		assert.ok(
			typeof viName === "string" && viName.trim().length > 0,
			`missing vi name for ${preset.name}`,
		);
		assert.ok(
			typeof viSummary === "string" && viSummary.trim().length > 0,
			`missing vi summary for ${preset.summary}`,
		);
	}
});

test("TemplateDialog renders 'Built-in template' and full instructions for source: 'preset'", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-preset-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: `
					import { renderToString } from "react-dom/server";
					import { createElement } from "react";
					import { TemplateDialog } from "./web/src/TemplateDetails.tsx";
					import { BOT_PRESETS } from "./web/src/bot-presets.ts";
					const noop = () => {};
					export function renderPreset(index) {
						const preset = BOT_PRESETS[index];
						return renderToString(createElement(TemplateDialog, {
							template: preset.preview,
							name: preset.preview.name,
							onNameChange: noop,
							onAdd: noop,
							onCancel: noop,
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
		const ssr = createRequire(import.meta.url)(outfile) as { renderPreset(index: number): string };
		const html = ssr.renderPreset(0).replaceAll("<!-- -->", "");
		assert.match(html, /<p class="template-unverified">Built-in template<\/p>/);
		assert.doesNotMatch(html, /Unverified template/);
		assert.doesNotMatch(html, /This file came from outside this computer/);
		assert.match(html, /Morning Brief will follow these instructions\./);
		assert.match(
			html,
			/<pre class="template-text" tabindex="0">You are a calm, practical morning briefing assistant\./,
		);
		assert.match(html, />Add bot<\/button>/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
