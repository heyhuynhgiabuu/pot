// Mounted-DOM check of the Autonomy dial on Settings › Permissions: choosing writes nothing, Esc and Cancel go back, Save
// writes exactly the stop's patch, the menus under More options follow, and a stored Never asks before it is turned on.
// Real headless Chrome, like permissions-waiting-browser.test.ts; skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PermissionsPage } from "./web/src/Permissions.tsx";

const out = [];
const note = (value) => out.push(value);
let stored = { mode: "auto", computer: "allow", askRules: [], allowRules: [] };
const puts = [];
const realFetch = window.fetch;
window.fetch = (url, init) => {
	const p = String(url);
	const method = init?.method ?? "GET";
	if (p === "/api/approvals") return Promise.resolve(Response.json({ approvals: [] }));
	if (p === "/api/settings/permissions" && method === "PUT") {
		const patch = JSON.parse(init.body);
		puts.push(patch);
		stored = { ...stored, ...patch };
		return Promise.resolve(Response.json(stored));
	}
	if (p === "/api/settings/permissions") return Promise.resolve(Response.json(stored));
	if (p.startsWith("/api/bots/")) return Promise.resolve(Response.json({ approvals: [] }));
	return realFetch(url, init);
};
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const bot = { slug: "pi", name: "Pi", hidden: false, hosts: [], sandboxed: true, computer: "allow", connectors: [] };
const radios = () => [...document.querySelectorAll(".autonomy-stops input[type=radio]")];
const checked = () => radios().findIndex((r) => r.checked) + 1;
const button = (text) => [...document.querySelectorAll(".autonomy button")].find((b) => b.textContent === text);
const computerSelect = () => [...document.querySelectorAll("select")].find((s) => s.labels?.[0]?.textContent === "Run commands and change files");
const lists = () => document.querySelector(".autonomy-lists")?.textContent ?? "";
const mount = () => {
	const r = createRoot(document.querySelector("#root"));
	flushSync(() => r.render(createElement(PermissionsPage, { bots: [bot], onUnauthorized: () => {} })));
	return r;
};

void (async () => {
	try {
		const first = mount();
		note("loaded=" + (await wait(() => radios().length === 3 && checked() === 3)));
		note("startsOn3=" + (checked() === 3 && button("Save") === undefined));

		radios()[0].click();
		await wait(() => checked() === 1);
		note("pickedNoWrite=" + (checked() === 1 && puts.length === 0 && button("Save") !== undefined));
		note("previewMoved=" + (await wait(() => /Asks you first \\(\\d+\\)[\\s\\S]*Commands and file changes/.test(lists()))));

		document.querySelector(".autonomy-stops").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		note("escReverts=" + (await wait(() => checked() === 3 && button("Save") === undefined)) + ":" + puts.length);

		radios()[1].click();
		await wait(() => button("Save") !== undefined);
		button("Cancel").click();
		note("cancelReverts=" + (await wait(() => checked() === 3 && button("Save") === undefined)) + ":" + puts.length);

		radios()[1].click();
		await wait(() => button("Save") !== undefined);
		button("Save").click();
		note("saved=" + (await wait(() => puts.length === 1)));
		note("patch=" + JSON.stringify(puts[0]));
		note("focusKept=" + (await wait(() => document.activeElement === radios()[1])));
		note("status=" + (await wait(() => document.querySelector(".autonomy-status")?.textContent.startsWith("Saved: Ask before changes."))));
		note("menusFollow=" + (await wait(() => computerSelect()?.value === "ask")));
		const menu = computerSelect();
		menu.value = "never";
		menu.dispatchEvent(new Event("change", { bubbles: true }));
		note("staleStatusGone=" + (await wait(() => checked() === 0 && document.querySelector(".autonomy-status")?.textContent === "")));
		note("radioNamesShort=" + (radios()[0].labels?.length === 1 && document.querySelector("#" + CSS.escape(radios()[0].getAttribute("aria-labelledby")))?.textContent === "Ask me first"));
		flushSync(() => first.unmount());

		stored = { mode: "auto", computer: "never", askRules: [], allowRules: [] };
		puts.length = 0;
		const second = mount();
		note("customLoaded=" + (await wait(() => radios().length === 3)));
		note("customNoneChecked=" + (checked() === 0 && document.body.textContent.includes("Commands and file changes are turned off.")));
		radios()[1].click();
		await wait(() => button("Save") !== undefined);
		button("Save").click();
		note("confirmAsks=" + (await wait(() => document.body.textContent.includes("This turns commands and file changes back on."))) + ":" + puts.length);
		button("Turn on and save").click();
		note("confirmSaves=" + (await wait(() => puts.length === 1)) + ":" + JSON.stringify(puts[0]));
		flushSync(() => second.unmount());

		stored = { mode: "auto", computer: "allow", askRules: [], allowRules: [] };
		puts.length = 0;
		const third = mount();
		note("thirdLoaded=" + (await wait(() => radios().length === 3 && checked() === 3)));
		const select = computerSelect();
		select.value = "never";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		note("dialFollowsMenu=" + (await wait(() => checked() === 0 && document.body.textContent.includes("Commands and file changes are turned off."))) + ":" + JSON.stringify(puts));
		radios()[0].click();
		await wait(() => button("Save") !== undefined);
		button("Save").click();
		note("stop1Confirms=" + (await wait(() => document.body.textContent.includes("This turns commands and file changes back on."))));
		button("Cancel").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		note("escOnButton=" + (await wait(() => button("Save") === undefined && !document.body.textContent.includes("This turns commands"))));
		radios()[0].click();
		await wait(() => button("Save") !== undefined);
		button("Save").click();
		await wait(() => button("Turn on and save") !== undefined);
		button("Turn on and save").click();
		note("stop1Patch=" + (await wait(() => checked() === 1)) + ":" + JSON.stringify(puts[1]));
		flushSync(() => third.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Autonomy dial: choosing writes nothing, Save writes the stop, the menus follow, Never asks first", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-dial-dom-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		const page = path.join(dir, "index.html");
		writeFileSync(
			page,
			'<!doctype html><title>Dial fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=15000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-report="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&#x27;", "'")
			.replaceAll("&quot;", '"')
			.replaceAll("&amp;", "&");
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(
			report,
			/startsOn3=true/,
			"today's default reads as the last stop, nothing to save",
		);
		assert.match(report, /pickedNoWrite=true/, "choosing a stop writes nothing and shows Save");
		assert.match(report, /previewMoved=true/, "the preview follows the pending stop");
		assert.match(report, /escReverts=true:0/, "Esc goes back to the saved stop without a write");
		assert.match(report, /cancelReverts=true:0/, "Cancel goes back without a write");
		assert.match(
			report,
			/patch=\{"mode":"auto","computer":"ask"\}/,
			"Save writes exactly the stop's patch",
		);
		assert.match(report, /focusKept=true/, "focus returns to the chosen stop after Save");
		assert.match(
			report,
			/staleStatusGone=true/,
			"the saved line goes once the setting changes elsewhere",
		);
		assert.match(report, /radioNamesShort=true/, "a stop's name is its label, not its description");
		assert.match(report, /status=true/, "the status line says what was saved");
		assert.match(
			report,
			/menusFollow=true/,
			"the Computer menu under More options shows the saved value",
		);
		assert.match(
			report,
			/dialFollowsMenu=true:\[\{"computer":"never"\}\]/,
			"the dial follows the Computer menu",
		);
		assert.match(report, /stop1Confirms=true/, "stop 1 over a stored Never asks first");
		assert.match(report, /escOnButton=true/, "Esc on a button inside the card goes back");
		assert.match(
			report,
			/stop1Patch=true:\{"mode":"ask","computer":"ask"\}/,
			"stop 1 over Never lands on stop 1",
		);
		assert.match(report, /customNoneChecked=true/, "a stored Never checks no stop");
		assert.match(report, /confirmAsks=true:0/, "turning commands back on asks before writing");
		assert.match(
			report,
			/confirmSaves=true:\{"mode":"auto","computer":"ask"\}/,
			"and writes after the confirm",
		);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
