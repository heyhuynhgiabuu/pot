// Jobs Slice 1: responsibility SSR and interaction wiring, like RoleRow's design tests (no DOM in Node).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotInfo } from "../../web/src/api.ts";

const root = path.resolve(import.meta.dirname, "../..");

test("Responsibility SSR: labelled fields, explicit controls, inline validation and live busy instead of stale bot state", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-responsibility-ui-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: `
					import { createElement } from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import { ResponsibilityRow } from "./web/src/ResponsibilityRow.tsx";
					export const render = (props) => renderToStaticMarkup(createElement(ResponsibilityRow, {
						onChanged: () => {}, onUnauthorized: () => {}, ...props,
					}));
				`,
				resolveDir: root,
				loader: "ts",
				sourcefile: "responsibility-entry.ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const { render } = createRequire(import.meta.url)(outfile) as {
			render(props: { bot: Partial<BotInfo>; busy: boolean; defaultEditing?: boolean }): string;
		};
		const bot = {
			slug: "scribe",
			busy: true,
			responsibility: { goal: "Prepare <draft>", mayDo: "Research" },
		};
		const closed = render({ bot, busy: false });
		assert.match(closed, /Prepare &lt;draft&gt;/);
		assert.match(closed, /Edit responsibility/);
		assert.doesNotMatch(closed, /<textarea/);
		assert.match(render({ bot: { slug: "scribe" }, busy: false }), /No responsibility set/);
		const open = render({ bot, busy: false, defaultEditing: true });
		assert.equal((open.match(/<textarea/g) ?? []).length, 4);
		for (const label of [
			"Goal (required)",
			"How to check it is done (optional)",
			"Allowed on its own (optional)",
			"Always ask first (optional)",
		])
			assert.ok(open.includes(label));
		assert.equal((open.match(/maxLength="1000"/g) ?? []).length, 4);
		assert.match(open, /<form noValidate="" aria-describedby="responsibility-help">/);
		assert.match(open, /<button type="submit" class="primary">Save responsibility<\/button>/);
		assert.match(open, /<button type="button" class="ghost">Clear<\/button>/);
		assert.match(open, /<button type="button" class="ghost">Cancel<\/button>/);
		const busy = render({ bot: { ...bot, busy: false }, busy: true, defaultEditing: true });
		assert.match(
			busy,
			/<button type="submit" class="primary" disabled="">Save responsibility<\/button>/,
		);
		assert.match(busy, /<button type="button" class="ghost" disabled="">Clear<\/button>/);
		assert.match(busy, /<button type="button" class="ghost">Cancel<\/button>/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Responsibility interaction wiring: Cancel/Escape, focus return, successful save/clear close, and failures stay editable", () => {
	const row = readFileSync(path.join(root, "web/src/ResponsibilityRow.tsx"), "utf8");
	assert.match(row, /event\.key !== "Escape"\) return;\s*event\.stopPropagation\(\);/);
	assert.match(row, /focusEdit\.current = true;\s*setEditing\(false\)/);
	assert.match(row, /editButton\.current\?\.focus\(\)/);
	assert.match(row, /goalField\.current\?\.focus\(\)/);
	assert.match(
		row,
		/<button type="button" className="ghost" disabled=\{saving\} onClick=\{close\}>\s*(?:\{tr\(")?Cancel(?:"\)\})?/,
	);
	assert.match(
		row,
		/api\.patchBot\(props\.bot\.slug, \{ responsibility: clear \? null : draft \}\)/,
	);
	assert.match(
		row,
		/setSaved\(clear \? (?:tr\()?"Responsibility cleared\."\)? : (?:tr\()?"Responsibility saved\."\)?\);\s*close\(\)/,
	);
	assert.match(row, /if \(!clear && !draft\.goal\.trim\(\)\)/);
	assert.match(
		row,
		/catch \(cause\) \{\s*if \(cause instanceof UnauthorizedError\) props\.onUnauthorized\(\);\s*else setFailure/,
	);
	assert.doesNotMatch(row, /props\.bot\.busy|style=\{|innerHTML/);
	const page = readFileSync(path.join(root, "web/src/BotPage.tsx"), "utf8");
	assert.match(
		page,
		/<Card id="safety" title=(?:"Safety"|\{tr\("Safety"\)\})>[\s\S]*<ResponsibilityRow[\s\S]*<\/Card>/,
		"Responsibility sits in the Safety card",
	);
	assert.match(page, /<ResponsibilityRow\s+bot=\{bot\}\s+busy=\{busy\}/);
});

test("Responsibility interaction wiring: saving disables Cancel and consumes Escape without closing the editor", () => {
	const row = readFileSync(path.join(root, "web/src/ResponsibilityRow.tsx"), "utf8");
	assert.match(
		row,
		/<button type="button" className="ghost" disabled=\{saving\} onClick=\{close\}>\s*(?:\{tr\(")?Cancel(?:"\)\})?/,
	);
	assert.match(
		row,
		/event\.key !== "Escape"\) return;\s*event\.stopPropagation\(\);\s*if \(saving\) return;\s*close\(\);/,
	);
});
