// The phone menu button's dot: shown when Needs you or unseen finished work waits in the drawer, named for screen readers.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { hasNavDot } from "../../web/src/nav-dot.ts";

const root = path.resolve(import.meta.dirname, "../..");

test("the dot shows for a Needs you item or unseen finished work, not for an empty or unloaded list", () => {
	assert.equal(hasNavDot(undefined, undefined), false);
	assert.equal(hasNavDot(0, 0), false);
	assert.equal(hasNavDot(1, 0), true);
	assert.equal(hasNavDot(0, 3), true);
	assert.equal(hasNavDot(undefined, 2), true);
});

test("NavToggle renders the dot and the longer hidden name only when the context says so", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-navdot-"));
	try {
		const outfile = path.join(dir, "bundle.cjs");
		await build({
			stdin: {
				contents: `
					import { createElement } from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import { NavDotContext, NavToggle } from "./web/src/NavToggle.tsx";
					export const render = (dot) =>
						renderToStaticMarkup(createElement(NavDotContext.Provider, { value: dot }, createElement(NavToggle, { onClick: () => {} })));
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
		const { render } = createRequire(import.meta.url)(outfile) as {
			render: (dot: boolean) => string;
		};
		const quiet = render(false);
		assert.match(quiet, /<span class="sr-only">Bots<\/span>/);
		assert.doesNotMatch(quiet, /nav-dot/);
		const loud = render(true);
		assert.match(loud, /<span class="sr-only">Bots, something needs a look<\/span>/);
		assert.match(loud, /<span class="nav-dot" aria-hidden="true"><\/span>/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
