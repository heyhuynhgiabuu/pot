// Mounted-DOM check of a bot page's Computer access menu (layout slice 4): it is an OptionMenu, not a native select;
// choosing a value sends PATCH { computer } ("Same as your setting" sends null), choosing the shown value sends nothing,
// and a refusal shows its reason and keeps the old value; with the real app.css, the Websites block next to it keeps its
// field and Add on one row. Real headless Chrome, like permissions-waiting-browser.test.ts;
// skipped when Chrome is not installed.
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
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ComputerRow } from "./web/src/ComputerRow.tsx";
import { SitesSection } from "./web/src/Sites.tsx";

const out = [];
const note = (value) => out.push(value);
const patches = [];
let failNext = false;
const realFetch = window.fetch;
window.fetch = (url, init) => {
	const p = String(url);
	const method = init?.method ?? "GET";
	if (p === "/api/bots/pi" && method === "PATCH") {
		const body = JSON.parse(String(init.body));
		patches.push(body);
		if (failNext) return Promise.resolve(Response.json({ error: "Nope, not now." }, { status: 500 }));
		const computer = body.computer === null ? undefined : body.computer;
		return Promise.resolve(Response.json({ bot: { ...base, computer } }));
	}
	return realFetch(url, init);
};
const base = { slug: "pi", name: "Pi", role: "x", hosts: [], hostsSource: "global", sandboxed: true };
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
function Page() {
	const [bot, setBot] = useState(base);
	return createElement(ComputerRow, { bot, busy: false, onChanged: setBot, onUnauthorized: () => {} });
}
const trigger = () => document.querySelector(".perm-mode-btn");
const shown = () => trigger()?.textContent ?? "";
const choose = async (label) => {
	trigger().click();
	await wait(() => document.querySelector('[role="menu"]') !== null);
	const item = [...document.querySelectorAll('[role="menuitemradio"]')].find((el) => el.textContent === label);
	item?.click();
};

void (async () => {
	try {
		const root = createRoot(document.querySelector("#root"));
		flushSync(() => root.render(createElement(Page)));
		note("native=" + (document.querySelector("select") !== null));
		note("start=" + shown());
		await choose("Ask every time");
		note("ask=" + (await wait(() => patches.length === 1)) + JSON.stringify(patches[0]));
		note("askShown=" + (await wait(() => shown() === "Ask every time")));
		await choose("Run on its own");
		note("allow=" + (await wait(() => patches.length === 2)) + JSON.stringify(patches[1]));
		await wait(() => shown() === "Run on its own");
		await choose("Same as your setting");
		note("same=" + (await wait(() => patches.length === 3)) + JSON.stringify(patches[2]));
		await wait(() => shown() === "Same as your setting");
		await choose("Same as your setting");
		await new Promise((resolve) => setTimeout(resolve, 100));
		note("noRepeat=" + (patches.length === 3));
		failNext = true;
		await choose("Never");
		note("failed=" + (await wait(() => document.querySelector(".field-error") !== null)));
		note("failedShown=" + shown());
		flushSync(() => root.unmount());
		// The Websites block inside the same Safety card: its field and Add share one row (app.css, layout slice 4).
		const sitesRoot = createRoot(document.querySelector("#root"));
		flushSync(() =>
			sitesRoot.render(
				createElement(SitesSection, { bot: { ...base, hosts: ["example.com"] }, botName: "Pi", busy: false, onChanged: () => {}, onUnauthorized: () => {} }),
			),
		);
		const field = document.querySelector(".add-field input").getBoundingClientRect();
		const add = document.querySelector(".add-field button").getBoundingClientRect();
		note("addRow=" + (Math.abs(field.top - add.top) < 4 && add.left > field.right - 1));
		flushSync(() => sitesRoot.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Computer access mounts as a menu: each choice PATCHes { computer }, Same as your setting sends null, a refusal shows its reason", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-computer-dom-"));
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
			'<!doctype html><title>Computer access fixture</title><link rel="stylesheet" href="app.css"><div id="root" class="setting-card"></div><script defer src="fixture.js"></script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-report="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&#x27;", "'")
			.replaceAll("&quot;", '"');
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /native=false/, "no native select");
		assert.match(report, /start=Same as your setting/);
		assert.match(report, /ask=true\{"computer":"ask"\}/, "Ask every time sends ask");
		assert.match(report, /askShown=true/, "and the menu shows the saved value");
		assert.match(report, /allow=true\{"computer":"allow"\}/, "Run on its own sends allow");
		assert.match(report, /same=true\{"computer":null\}/, "Same as your setting sends null");
		assert.match(report, /noRepeat=true/, "choosing the value already shown sends nothing");
		assert.match(report, /failed=true/, "a refusal shows its reason");
		assert.match(report, /failedShown=Same as your setting/, "and the menu keeps the old value");
		assert.match(report, /addRow=true/, "Websites' field and Add share one row inside the card");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
