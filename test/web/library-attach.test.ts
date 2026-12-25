// Library "Attach to chat" (InfoPane + LibraryDocModal) and drag-and-drop file upload onto 1:1 Chat/Composer (PR 3, 2026-12-09).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
const css = uiCss();

async function renderModule(entry: string, renderExpr: string): Promise<{ html: string }> {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "pibot-library-attach-"));
	try {
		const out = path.join(tmp, "bundle.cjs");
		await build({
			stdin: {
				contents: `
					import React from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import * as Mod from ${JSON.stringify(entry)};
					export const html = renderToStaticMarkup(${renderExpr});
				`,
				resolveDir: root,
				loader: "tsx",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			outfile: out,
			jsx: "automatic",
		});
		const loaded = require(out) as { html: string };
		return { html: loaded.html };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

test("LibraryDocModal renders 'Attach to chat' button when onAttach is provided and omits it when absent", async () => {
	const entry = path.join(root, "web", "src", "LibraryDocModal.tsx");
	const withAttach = await renderModule(
		entry,
		`React.createElement(Mod.LibraryDocModal, {
			slug: "pi",
			file: { path: "notes.md", size: 2048, mtime: 1700000000000 },
			onClose: () => {},
			onAttach: () => {},
		})`,
	);
	assert.match(withAttach.html, /Attach to chat/);
	assert.doesNotMatch(withAttach.html, /style=/);

	const withoutAttach = await renderModule(
		entry,
		`React.createElement(Mod.LibraryDocModal, {
			slug: "pi",
			file: { path: "notes.md", size: 2048, mtime: 1700000000000 },
			onClose: () => {},
		})`,
	);
	assert.doesNotMatch(withoutAttach.html, /Attach to chat/);
});

test("AttachmentChipRow displays restored workspace file displaySize instead of 0 B", async () => {
	const entry = path.join(root, "web", "src", "Composer.tsx");
	const rendered = await renderModule(
		entry,
		`React.createElement(Mod.AttachmentChipRow, {
			chips: [{
				key: 1,
				file: { name: "expenses.csv", size: 0 },
				displaySize: 4096,
				status: "done",
				path: "runs/j1/j1/expenses.csv",
			}],
			sending: false,
			onRemove: () => {},
		})`,
	);
	assert.match(rendered.html, /expenses\.csv/);
	assert.match(rendered.html, /4\.0 KB|4 KB/);
	assert.doesNotMatch(rendered.html, /style=/);
});

test("chat drop overlay CSS uses design tokens and i18n-vi includes both new strings", () => {
	assert.match(css, /\.chat-drop-overlay\s*\{/);
	assert.match(css, /\.chat-drop-card\s*\{/);
	const vi = readFileSync(path.join(root, "web", "src", "i18n-vi.ts"), "utf8");
	assert.match(vi, /"Attach to chat":\s*"Đính kèm vào chat"/);
	assert.match(vi, /"Drop files to attach":\s*"Thả tệp để đính kèm"/);
});

test("Chat resets drag overlay on window dragend/drop/blur and !canDropFiles; InfoPane gates on model and size", () => {
	const chatSrc = readFileSync(path.join(root, "web", "src", "Chat.tsx"), "utf8");
	assert.match(chatSrc, /window\.addEventListener\("dragend", reset\)/);
	assert.match(chatSrc, /window\.addEventListener\("drop", reset\)/);
	assert.match(chatSrc, /window\.addEventListener\("blur", reset\)/);
	assert.match(
		chatSrc,
		/if \(!canDropFiles\) \{\s*dragDepth\.current = 0;\s*setDraggingFiles\(false\);/,
	);

	const infoSrc = readFileSync(path.join(root, "web", "src", "InfoPane.tsx"), "utf8");
	assert.match(infoSrc, /props\.onAttachFile && bot\.model !== null/);
	assert.match(
		infoSrc,
		/menu\.file\.size <= maxAttachmentBytesFor\(\{ name: menu\.file\.path \}\)/,
	);
	assert.match(infoSrc, /previewFile\.size <= MAX_ATTACHMENT_BYTES/);
	assert.match(infoSrc, /mediaFile\.size <= maxAttachmentBytesFor\(\{ name: mediaFile\.path \}\)/);
	assert.match(infoSrc, /if \(lightboxPreviewable\(path\)\) props\.onDismissOverlay\?\.\(\)/);

	const composerSrc = readFileSync(path.join(root, "web", "src", "Composer.tsx"), "utf8");
	assert.match(composerSrc, /existing\.add\(att\.path\)/);
	assert.match(composerSrc, /if \(refused\.length > 0\) setRefused\(refusedNote\(refused\)\)/);
});
