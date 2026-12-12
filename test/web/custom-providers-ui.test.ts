// Custom AI providers UI (web/src/CustomProviderModal.tsx & web/src/ModelsPage.tsx): SSR rendering for create
// presets, edit state with saved key checkbox, CustomProvidersSection with official preset SVGs + monogram badges,
// delete confirmation notice, and zero inline styles.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { CustomProviderModal } from "./web/src/CustomProviderModal.tsx";
import { CustomProvidersSection } from "./web/src/ModelsPage.tsx";
const noop = () => {};
export const renderModal = (existing) =>
	renderToString(createElement(CustomProviderModal, { existing, onSaved: noop, onClose: noop, onUnauthorized: noop }));
export const renderSection = (providers) =>
	renderToString(createElement(CustomProvidersSection, { providers, onAdd: noop, onEdit: noop, onDelete: noop }));
`;

async function withSsr<T>(
	fn: (ssr: {
		renderModal: (existing?: unknown) => string;
		renderSection: (providers: unknown[]) => string;
	}) => T,
): Promise<T> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pot-custom-ui-"));
	try {
		const out = path.join(dir, "bundle.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "custom-ui.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile: out,
			logLevel: "silent",
		});
		const require = createRequire(import.meta.url);
		return fn(require(out));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("CustomProviderModal SSR renders create presets and edit controls cleanly with zero inline styles", async () => {
	await withSsr((ssr) => {
		const createHtml = ssr.renderModal(undefined).replaceAll("<!-- -->", "");
		assert.match(createHtml, /Add custom provider/);
		assert.match(createHtml, /Ollama/);
		assert.match(createHtml, /LM Studio/);
		assert.match(createHtml, /Fetch models/);
		assert.doesNotMatch(createHtml, /style=/);

		const editHtml = ssr
			.renderModal({
				id: "ollama",
				name: "Ollama",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:11434/v1",
				hasKey: true,
				models: [{ id: "llama3.2", reasoning: false }],
			})
			.replaceAll("<!-- -->", "");
		assert.match(editHtml, /Edit custom provider/);
		assert.match(editHtml, /Remove saved key/);
		assert.match(editHtml, /llama3\.2/);
		assert.doesNotMatch(editHtml, /Quick presets/);
		assert.doesNotMatch(editHtml, /style=/);
	});
});

test("CustomProvidersSection SSR renders preset official SVG for Ollama and monogram fallback for custom IDs", async () => {
	await withSsr((ssr) => {
		const emptyHtml = ssr.renderSection([]).replaceAll("<!-- -->", "");
		assert.match(emptyHtml, /Custom providers/);
		assert.match(emptyHtml, /Add custom provider/);

		const html = ssr
			.renderSection([
				{
					id: "ollama",
					name: "Ollama",
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:11434/v1",
					hasKey: false,
					models: [{ id: "llama3.2" }],
				},
				{
					id: "my-local",
					name: "My Local",
					api: "anthropic-messages",
					baseUrl: "http://127.0.0.1:8080",
					hasKey: true,
					models: [{ id: "m1" }, { id: "m2" }],
				},
			])
			.replaceAll("<!-- -->", "");
		assert.match(html, /<svg class="provider-logo"/);
		assert.match(html, /<span class="provider-badge" data-tone="[0-7]">ML<\/span>/);
		assert.match(html, /http:\/\/127\.0\.0\.1:11434\/v1/);
		assert.match(html, /1 model/);
		assert.match(html, /2 models/);
		assert.doesNotMatch(html, /style=/);
	});
});
