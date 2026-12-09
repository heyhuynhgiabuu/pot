// The import-direction rules (scripts/check-imports.ts, run by `npm run check`): the layers hold in this tree, and each
// rule really refuses what it names — a rule that cannot fail is not a rule.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkImports } from "../scripts/check-imports.ts";

/**
 * A throwaway repository root with the given files, as `relative path` → source: each rule is pinned without editing the
 * real source tree.
 */
function scratch(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-bot-imports-"));
	for (const [file, source] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), source);
	}
	return root;
}

test("this tree passes: no layer imports the wrong way", () => {
	// The real check, over the real tree: `npm run check` runs the same function.
	assert.deepEqual(checkImports(), []);
});

test("(a) src/shared/ refuses node:*, a package and anything outside src/shared/", () => {
	const root = scratch({
		"src/shared/ok.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
		"src/shared/b.ts": "export const b = 1;\n",
		"src/shared/node.ts":
			'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n',
		"src/shared/outside.ts": 'import { c } from "../core/c.ts";\nexport const x = c;\n',
		"src/shared/pkg.ts": 'import ts from "typescript";\nexport const x = ts;\n',
		"src/core/c.ts": "export const c = 1;\n",
	});
	try {
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, [
			"src/shared/node.ts:1 (a)",
			"src/shared/outside.ts:1 (a)",
			"src/shared/pkg.ts:1 (a)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("(b) src/sandbox/ refuses ../core and ../web, through any path and through import()", () => {
	const root = scratch({
		"src/sandbox/ok.ts":
			'import { oneLine } from "../shared/text.ts";\nexport const a = oneLine;\n',
		"src/sandbox/core.ts": 'import { t } from "../core/text.ts";\nexport const x = t;\n',
		"src/sandbox/web.ts": 'export { appRoutes } from "../web/app.ts";\n',
		"src/sandbox/detour.ts":
			'import { t } from "../shared/../core/text.ts";\nexport const x = t;\n',
		"src/sandbox/lazy.ts": 'export const x = () => import("../core/text.ts");\n',
		"src/shared/text.ts": "export const oneLine = 1;\n",
		"src/core/text.ts": "export const t = 1;\n",
		"src/web/app.ts": "export const appRoutes = 1;\n",
	});
	try {
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, [
			"src/sandbox/core.ts:1 (b)",
			"src/sandbox/detour.ts:1 (b)",
			"src/sandbox/lazy.ts:1 (b)",
			"src/sandbox/web.ts:1 (b)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("(c) src/core/ refuses src/web/", () => {
	const root = scratch({
		"src/core/ok.ts": 'import { t } from "../shared/text.ts";\nexport const x = t;\n',
		"src/core/web.ts": 'import { appRoutes } from "../web/app.ts";\nexport const x = appRoutes;\n',
		"src/shared/text.ts": "export const t = 1;\n",
		"src/web/app.ts": "export const appRoutes = 1;\n",
	});
	try {
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, ["src/core/web.ts:1 (c)"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("(d) web/src/ refuses a VALUE import of server code outside src/shared/, and allows a TYPE import", () => {
	const root = scratch({
		"web/src/ok.ts":
			'import type { R } from "../../src/core/run-receipt.ts";\nimport { type V } from "../../src/core/vault-items.ts";\nimport type * as NS from "../../src/core/text.ts";\nimport { s } from "../../src/shared/s.ts";\nexport type X = [R, V, typeof NS, typeof s];\n',
		"web/src/value.ts": 'import { t } from "../../src/core/text.ts";\nexport const x = t;\n',
		"web/src/mixed.ts":
			'import { type V, t } from "../../src/core/text.ts";\nexport const x = t as unknown as V;\n',
		"web/src/side-effect.ts": 'import "../../src/core/text.ts";\nexport const x = 1;\n',
		"web/src/lazy.ts": 'export const x = () => import("../../src/core/text.ts");\n',
		"web/src/re-export.ts": 'export { t } from "../../src/core/text.ts";\n',
		"web/src/re-export-type.ts": 'export type { V } from "../../src/core/text.ts";\n',
		"src/shared/s.ts": "export const s = 1;\n",
		"src/core/text.ts": "export const t = 1;\nexport type V = string;\n",
		"src/core/run-receipt.ts": "export type R = string;\n",
		"src/core/vault-items.ts": "export type V = number;\n",
	});
	try {
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, [
			"web/src/lazy.ts:1 (d)",
			"web/src/mixed.ts:1 (d)",
			"web/src/re-export.ts:1 (d)",
			"web/src/side-effect.ts:1 (d)",
			"web/src/value.ts:1 (d)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("(d) web/src/ refuses a VALUE import from any directory outside src/shared/, not only src/", () => {
	const root = scratch({
		"web/src/ok.ts":
			'import data from "../../package.json" with { type: "json" };\nimport { own } from "./own.ts";\nimport type { S } from "../../scripts/tool.ts";\nexport const x = [data, own] as unknown as S;\n',
		"web/src/own.ts": "export const own = 1;\n",
		"web/src/script.ts": 'import { s } from "../../scripts/tool.ts";\nexport const x = s;\n',
		"web/src/spec.ts": 'import { s } from "../../test/helper.ts";\nexport const x = s;\n',
		"web/src/lazy-script.ts": 'export const x = () => import("../../scripts/tool.ts");\n',
		"scripts/tool.ts": "export const s = 1;\nexport type S = number;\n",
		"test/helper.ts": "export const s = 1;\n",
		"package.json": "{}\n",
	});
	try {
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, [
			"web/src/lazy-script.ts:1 (d)",
			"web/src/script.ts:1 (d)",
			"web/src/spec.ts:1 (d)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a computed import() is a violation: what it loads cannot be named, so it is not known to be safe", () => {
	const root = scratch({
		"src/shared/ok.ts": 'export const lazy = () => import("./b.ts");\n',
		"src/shared/b.ts": "export const b = 1;\n",
		"src/shared/computed.ts": "export const load = (name: string) => import(name);\n",
		"src/shared/template.ts": "export const load = (n: string) => import(`./" + "$" + "{n}.ts`);\n",
		"src/sandbox/computed.ts": "export const load = (name: string) => import(name);\n",
		"src/core/computed.ts": "export const load = (name: string) => import(name);\n",
		"web/src/computed.ts": "export const load = (name: string) => import(name);\n",
		"src/web/computed.ts": "export const load = (name: string) => import(name);\n",
	});
	try {
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, [
			"src/core/computed.ts:1 (c)",
			"src/sandbox/computed.ts:1 (b)",
			"src/shared/computed.ts:1 (a)",
			"src/shared/template.ts:1 (a)",
			"web/src/computed.ts:1 (d)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("(d) only a real data file is exempt: a directory named *.json and a symlinked *.json are code", () => {
	// The exemption in front of rule (d) claims "a data file is not code". These three import the same way from
	// web/src/, so only what is on disk separates them: a real package.json passes; `smuggle.json/` is a DIRECTORY
	// holding index.ts, and `link.json` is a symlink to a .ts file — esbuild bundles both as code.
	const root = scratch({
		"web/src/data.ts":
			'import data from "../../package.json" with { type: "json" };\nexport const x = data;\n',
		"web/src/dir-json.ts": 'import { evil } from "../../smuggle.json";\nexport const x = evil;\n',
		// Not in this scratch tree: the stat must look under `root`, not beside this checkout's real package.json.
		"web/src/absent-json.ts": 'import data from "../../absent.json";\nexport const x = data;\n',
		"package.json": '{"name":"scratch"}\n',
		"smuggle.json/index.ts": "export const evil = 1;\n",
		"evil.ts": "export const evil = 1;\n",
	});
	try {
		symlinkSync("evil.ts", path.join(root, "link.json"));
		writeFileSync(
			path.join(root, "web/src/link-json.ts"),
			'import { evil } from "../../link.json";\nexport const x = evil;\n',
		);
		const found = checkImports(root).map((v) => `${v.file}:${v.line} ${v.rule}`);
		assert.deepEqual(found, [
			"web/src/absent-json.ts:1 (d)",
			"web/src/dir-json.ts:1 (d)",
			"web/src/link-json.ts:1 (d)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
