// ProviderMark & brand marks (web/src/ProviderMark.tsx & web/src/provider-logos.ts): known providers render inline
// currentColor SVGs fetched from official marks, others fall back to deterministic `--av-0..7` monogram badges.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUi } from "../../scripts/build-ui.ts";
import { PROVIDER_LOGOS, providerInitials, providerTone } from "../../web/src/provider-logos.ts";

const root = path.resolve(import.meta.dirname, "../..");

async function renderProviderMark(id: string, name?: string, size?: 16 | 20): Promise<string> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pot-provider-mark-"));
	try {
		const out = path.join(dir, "bundle.cjs");
		await build({
			stdin: {
				contents: `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { ProviderMark } from "./web/src/ProviderMark.tsx";
export const render = (id, name, size) => renderToString(createElement(ProviderMark, { id, name, size }));
`,
				resolveDir: root,
				loader: "ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile: out,
			logLevel: "silent",
		});
		const require = createRequire(import.meta.url);
		const mod = require(out) as { render: (id: string, name?: string, size?: 16 | 20) => string };
		return mod.render(id, name, size).replaceAll("<!-- -->", "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("PROVIDER_LOGOS covers 42 official builtin providers cleanly without custom presets", () => {
	const expectedIds = [
		"amazon-bedrock",
		"ant-ling",
		"anthropic",
		"azure",
		"baseten",
		"cerebras",
		"cloudflare-ai-gateway",
		"cloudflare-workers-ai",
		"deepseek",
		"fireworks",
		"github-copilot",
		"google",
		"google-vertex",
		"groq",
		"huggingface",
		"kimi-coding",
		"meta",
		"minimax",
		"minimax-cn",
		"mistral",
		"moonshotai",
		"moonshotai-cn",
		"nvidia",
		"openai",
		"openai-codex",
		"opencode",
		"opencode-go",
		"openrouter",
		"qwen-token-plan",
		"qwen-token-plan-cn",
		"qwen-token-plan-individual",
		"qwen-token-plan-individual-cn",
		"together",
		"typesafe",
		"vercel-ai-gateway",
		"xai",
		"xiaomi",
		"xiaomi-token-plan-ams",
		"xiaomi-token-plan-cn",
		"xiaomi-token-plan-sgp",
		"zai",
		"zai-coding-cn",
	];
	for (const id of expectedIds) {
		assert.equal(Object.hasOwn(PROVIDER_LOGOS, id), true, `missing logo for ${id}`);
	}
	assert.equal(
		Object.hasOwn(PROVIDER_LOGOS, "ollama"),
		false,
		"custom providers stay out of builtin map",
	);
});

test("providerInitials and providerTone derive clean deterministic monograms", () => {
	assert.equal(providerInitials("Radius", "radius"), "RA");
	assert.equal(providerInitials("Phở AI", "pho-ai"), "PA");
	assert.equal(providerInitials(undefined, "my-custom"), "MC");
	assert.equal(providerInitials("", "---"), "AI");

	const tone = providerTone("radius");
	assert.ok(tone >= 0 && tone <= 7);
	assert.equal(providerTone("radius"), tone);
});

test("ProviderMark renders official SVG (including fill-rule) and monogram badge fallback", async () => {
	const deepseek = await renderProviderMark("deepseek", "DeepSeek", 20);
	assert.match(
		deepseek,
		/<svg class="provider-logo"[^>]*width="20"[^>]*height="20"[^>]*fill="currentColor"[^>]*fill-rule="evenodd"/,
	);
	assert.doesNotMatch(deepseek, /provider-badge/);

	const codex = await renderProviderMark("openai-codex", "ChatGPT (Codex)", 16);
	assert.match(codex, /<svg class="provider-logo"/);
	assert.match(codex, /fill-rule="evenodd"/);

	const fallback = await renderProviderMark("radius", "Radius", 16);
	assert.match(fallback, /^<span class="provider-badge" data-tone="[0-7]">RA<\/span>$/);
	assert.doesNotMatch(fallback, /<svg/);
	assert.doesNotMatch(fallback, /style=/);
});

test("PROVIDER_LOGOS stays outside First-load JS manifest", async () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "pot-ui-budget-mark-"));
	try {
		await buildUi(outDir);
		const manifest = JSON.parse(readFileSync(path.join(outDir, "ui-manifest.json"), "utf8")) as {
			firstLoad?: readonly string[];
		};
		const firstLoadFiles = manifest.firstLoad ?? [];
		assert.ok(firstLoadFiles.length > 0, "firstLoad should list built entry assets");
		const bedrockLogo = PROVIDER_LOGOS["amazon-bedrock"];
		assert.ok(bedrockLogo && "path" in bedrockLogo);
		const signature = bedrockLogo.path.slice(0, 32);
		for (const rel of firstLoadFiles) {
			if (!rel.endsWith(".js")) continue;
			const content = readFileSync(path.join(outDir, rel), "utf8");
			assert.equal(
				content.includes(signature),
				false,
				`${rel} in firstLoad should not embed PROVIDER_LOGOS`,
			);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
