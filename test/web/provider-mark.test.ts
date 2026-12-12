// ProviderMark & brand marks (web/src/ProviderMark.tsx & web/src/provider-logos.ts): all 43 builtin providers plus
// Ollama / LM Studio presets render official inline currentColor SVGs; custom IDs fall back to `--av-0..7` badges.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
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

test("PROVIDER_LOGOS covers every builtin provider (43/43) plus Ollama and LM Studio presets", () => {
	const allBuiltins = builtinProviders();
	assert.ok(allBuiltins.length >= 43);
	for (const provider of allBuiltins) {
		assert.equal(
			Object.hasOwn(PROVIDER_LOGOS, provider.id),
			true,
			`missing logo for builtin provider ${provider.id}`,
		);
	}
	for (const presetId of ["ollama", "lmstudio", "lm-studio"]) {
		assert.equal(
			Object.hasOwn(PROVIDER_LOGOS, presetId),
			true,
			`missing logo for preset ${presetId}`,
		);
	}
});

test("providerInitials and providerTone derive clean deterministic monograms", () => {
	assert.equal(providerInitials("My Local LLM", "my-local-llm"), "ML");
	assert.equal(providerInitials("Phở AI", "pho-ai"), "PA");
	assert.equal(providerInitials(undefined, "vllm-home"), "VH");
	assert.equal(providerInitials("", "---"), "AI");

	const tone = providerTone("my-local-llm");
	assert.ok(tone >= 0 && tone <= 7);
	assert.equal(providerTone("my-local-llm"), tone);
});

test("ProviderMark renders official SVGs (including Radius viewBox and fill-rule) and custom monogram fallback", async () => {
	const deepseek = await renderProviderMark("deepseek", "DeepSeek", 20);
	assert.match(
		deepseek,
		/<svg class="provider-logo"[^>]*width="20"[^>]*height="20"[^>]*fill="currentColor"[^>]*fill-rule="evenodd"/,
	);
	assert.doesNotMatch(deepseek, /provider-badge/);

	const radius = await renderProviderMark("radius", "Radius", 16);
	assert.match(radius, /<svg class="provider-logo"[^>]*viewBox="0 0 560 560"/);

	const ollama = await renderProviderMark("ollama", "Ollama", 16);
	assert.match(ollama, /<svg class="provider-logo"/);
	assert.match(ollama, /fill-rule="evenodd"/);

	const fallback = await renderProviderMark("my-local-llm", "My Local LLM", 16);
	assert.match(fallback, /^<span class="provider-badge" data-tone="[0-7]">ML<\/span>$/);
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
