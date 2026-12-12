// ProviderMark & brand marks (web/src/ProviderMark.tsx & web/src/provider-logos.ts): known providers render inline
// currentColor SVGs, others fall back to deterministic `--av-0..7` monogram badges, and artwork stays outside firstLoad.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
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

test("PROVIDER_LOGOS covers recognizable builtin providers with monochrome currentColor paths", () => {
	const expectedIds = [
		"anthropic",
		"openai",
		"openai-codex",
		"google",
		"google-vertex",
		"openrouter",
		"xai",
		"github-copilot",
		"deepseek",
		"mistral",
		"groq",
		"huggingface",
		"meta",
		"nvidia",
		"amazon-bedrock",
		"azure",
		"cloudflare-ai-gateway",
		"cloudflare-workers-ai",
		"vercel-ai-gateway",
		"together",
		"fireworks",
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
	assert.equal(providerInitials("Cerebras", "cerebras"), "CE");
	assert.equal(providerInitials("Ant Ling", "ant-ling"), "AL");
	assert.equal(providerInitials("MiniMax CN", "minimax-cn"), "MC");
	assert.equal(providerInitials("Phở AI", "pho-ai"), "PA");
	assert.equal(providerInitials(undefined, "my-custom"), "MC");
	assert.equal(providerInitials("", "---"), "AI");

	const tone = providerTone("baseten");
	assert.ok(tone >= 0 && tone <= 7);
	assert.equal(providerTone("baseten"), tone);
});

test("ProviderMark renders inline SVG for branded providers and monogram badge for others", async () => {
	const branded = await renderProviderMark("deepseek", "DeepSeek", 20);
	assert.match(
		branded,
		/<svg class="provider-logo"[^>]*width="20"[^>]*height="20"[^>]*fill="currentColor"/,
	);
	assert.doesNotMatch(branded, /provider-badge/);

	const fallback = await renderProviderMark("cerebras", "Cerebras", 16);
	assert.match(fallback, /^<span class="provider-badge" data-tone="[0-7]">CE<\/span>$/);
	assert.doesNotMatch(fallback, /<svg/);
	assert.doesNotMatch(fallback, /style=/);
});

test("PROVIDER_LOGOS stays outside First-load JS manifest when UI is built", () => {
	const manifestPath = path.join(root, "dist/ui/ui-manifest.json");
	if (!existsSync(manifestPath)) return;
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		firstLoad?: readonly string[];
	};
	const firstLoadFiles = manifest.firstLoad ?? [];
	assert.ok(firstLoadFiles.length > 0, "firstLoad should list built entry assets");
	const deepseekSignature = "M21.2 8.2c-.8-.3-1.7.1-2.2.8";
	for (const rel of firstLoadFiles) {
		if (!rel.endsWith(".js")) continue;
		const content = readFileSync(path.join(root, "dist/ui", rel), "utf8");
		assert.equal(
			content.includes(deepseekSignature),
			false,
			`${rel} in firstLoad should not embed PROVIDER_LOGOS`,
		);
	}
});
