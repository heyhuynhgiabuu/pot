// Where the phone menu button's dot sits, in real headless Chrome at 390px with the real app.css: in each header that
// holds the button (chat, Needs you, the empty screen) the dot stays inside the button and off the hamburger icon, and
// the empty screen's button keeps its own width. Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { NavDotContext, NavToggle } from "./web/src/NavToggle.tsx";

const out = [];
const note = (value) => out.push(value);
const button = (size) => createElement(NavToggle, { onClick: () => {}, size });
const hosts = {
	chat: createElement("header", { className: "chat-head" }, button()),
	needs: createElement("header", { className: "inbox-head" }, button(20)),
	empty: createElement("main", { className: "main-empty" }, button()),
};
const measure = (name) => {
	const btn = document.querySelector("#" + name + " .nav-toggle");
	const dot = btn.querySelector(".nav-dot").getBoundingClientRect();
	const icon = btn.querySelector("svg").getBoundingClientRect();
	const box = btn.getBoundingClientRect();
	const away = Math.hypot(dot.left + dot.width / 2 - (icon.left + icon.width / 2), dot.top + dot.height / 2 - (icon.top + icon.height / 2));
	const inside = dot.left >= box.left && dot.right <= box.right && dot.top >= box.top && dot.bottom <= box.bottom;
	note(name + "=" + Math.round(box.width) + "x" + Math.round(box.height) + ":away" + Math.round(away) + ":inside" + inside);
};
void (async () => {
	try {
		for (const [name, tree] of Object.entries(hosts)) {
			const host = document.createElement("div");
			host.id = name;
			document.body.append(host);
			flushSync(() => createRoot(host).render(createElement(NavDotContext.Provider, { value: true }, tree)));
			measure(name);
		}
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("The phone menu button's dot sits inside the button and off the icon in every header, and the empty screen's button is not stretched", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-navdot-dom-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		await buildUiCss(path.join(dir, "app.css"));
		const page = path.join(dir, "index.html");
		writeFileSync(
			page,
			'<!doctype html><title>Nav dot fixture</title><iframe id="phone" width="390" height="844" srcdoc="<!doctype html><link rel=stylesheet href=app.css><div id=root></div><script defer src=fixture.js></script>"></iframe><script>const wait = setInterval(() => { const report = document.getElementById("phone").contentDocument?.body?.dataset.report; if (report) { clearInterval(wait); document.body.dataset.report = report; } }, 50);</script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		for (const name of ["chat", "needs", "empty"]) {
			const found = new RegExp(`${name}=(\\d+)x(\\d+):away(\\d+):inside(true|false)`).exec(report);
			assert.ok(found, `${name} measured`);
			assert.equal(found[4], "true", `${name}: the dot stays inside the button`);
			assert.ok(
				Number(found[3]) >= 8,
				`${name}: the dot is ${found[3]}px from the icon's centre, off the icon`,
			);
		}
		const empty = /empty=(\d+)x/.exec(report);
		assert.ok(Number(empty?.[1]) <= 48, "the empty screen's button keeps its own width");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
