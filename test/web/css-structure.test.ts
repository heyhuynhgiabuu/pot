// The stylesheet layout (docs/css-structure.md): web/app.css is only a header and an ordered @import list of
// web/styles/*.css, every file there is imported exactly once, and the build serves them as one bundled app.css.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { uiCssFiles } from "../helpers/ui-css.ts";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");

test("web/app.css holds only its header comment, @layer order, and layered @import lines", () => {
	const entry = readFileSync(path.join(web, "app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	const lines = entry.split("\n").filter((l) => l.trim() !== "");
	assert.equal(lines[0], "@layer tokens, base, components;");
	for (const line of lines.slice(1)) {
		const match = /^@import "\.\/styles\/([\w-]+\.css)" layer\((tokens|base|components)\);$/.exec(
			line,
		);
		assert.ok(match, line);
		const [, file, layer] = match;
		if (file === "tokens.css") assert.equal(layer, "tokens", line);
		else if (file === "base.css") assert.equal(layer, "base", line);
		else assert.equal(layer, "components", line);
	}
});

test("every web/styles file is imported exactly once, and none imports another", () => {
	const imported = uiCssFiles();
	assert.equal(new Set(imported).size, imported.length, "a file imported twice");
	const onDisk = readdirSync(path.join(web, "styles"))
		.filter((name) => name.endsWith(".css"))
		.map((name) => `styles/${name}`)
		.sort();
	assert.deepEqual(
		[...imported].sort(),
		onDisk,
		"a file on disk is not imported, or an import has no file",
	);
	for (const file of onDisk) {
		assert.doesNotMatch(readFileSync(path.join(web, file), "utf8"), /@import/, file);
	}
});

test("the build bundles every imported file into one stylesheet, in import order", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-css-"));
	try {
		const outfile = path.join(dir, "app.css");
		await buildUiCss(outfile);
		const css = readFileSync(outfile, "utf8");
		assert.doesNotMatch(css, /@import/);
		assert.match(css, /@layer tokens,\s*base,\s*components;/);
		assert.match(css, /@layer tokens \{/);
		assert.match(css, /@layer base \{/);
		assert.match(css, /@layer components \{/);
		// esbuild marks each source file with a path comment; their order is the cascade order.
		const marks = [...css.matchAll(/^\/\* web\/(styles\/[\w-]+\.css) \*\/$/gm)].map(
			(match) => match[1],
		);
		assert.deepEqual(marks, uiCssFiles());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("every var(--token) referenced in core chat, markdown, and settings stylesheets is defined", () => {
	const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
	const tokensCss = stripComments(readFileSync(path.join(web, "styles/tokens.css"), "utf8"));
	const tokenDefs = [...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1] as string);
	const missing: string[] = [];
	for (const file of [
		"settings.css",
		"markdown.css",
		"chat.css",
		"header.css",
		"group-chat.css",
		"modal.css",
	]) {
		const source = stripComments(readFileSync(path.join(web, "styles", file), "utf8"));
		const defined = new Set([
			...tokenDefs,
			...[...source.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1] as string),
		]);
		source.split("\n").forEach((line, index) => {
			for (const match of line.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
				const name = match[1] as string;
				if (!defined.has(name)) missing.push(`${file}:${index + 1} ${name}`);
			}
		});
	}
	assert.deepEqual(missing, []);
});
