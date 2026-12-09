// Mounted-DOM check of a bot's "What it does" fold (layout slice 4): closed at first; while the editor is open the fold
// cannot be closed (it would hide Save and Cancel), and a failed save reopens it with the editor and its reason. Real headless
// Chrome, like computer-access-browser.test.ts; skipped when Chrome is not installed.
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
import { RoleRow } from "./web/src/RoleRow.tsx";

const out = [];
const note = (value) => out.push(value);
let release;
const realFetch = window.fetch;
window.fetch = (url, init) => {
	if (String(url) === "/api/bots/pi" && init?.method === "PATCH") {
		return new Promise((resolve) => {
			release = () => resolve(Response.json({ error: "Nope, not now." }, { status: 500 }));
		});
	}
	return realFetch(url, init);
};
const bot = { slug: "pi", name: "Pi", role: "Helps.", hosts: [], hostsSource: "global", sandboxed: true };
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const fold = () => document.querySelector("details");
const area = () => document.querySelector("textarea");

void (async () => {
	try {
		const root = createRoot(document.querySelector("#root"));
		flushSync(() => root.render(createElement(RoleRow, { bot, name: "Pi", onChanged: () => {}, onUnauthorized: () => {} })));
		note("startClosed=" + (fold().open === false));
		fold().querySelector("summary").click();
		await wait(() => fold().open);
		document.querySelector("button.link").click();
		note("editing=" + (await wait(() => area() !== null && document.activeElement === area())));
		fold().querySelector("summary").click();
		await new Promise((resolve) => setTimeout(resolve, 100));
		note("heldOpen=" + (fold().open && area() !== null));
		const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
		setValue.call(area(), "New text");
		area().dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("form").requestSubmit();
		await wait(() => release !== undefined);
		fold().querySelector("summary").click();
		note("closedWhilePending=" + (await wait(() => !fold().open)));
		release();
		note("reopened=" + (await wait(() => fold().open && area() !== null && document.querySelector(".alert, [role=alert]") !== null)));
		flushSync(() => root.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("What it does mounts folded; while editing its fold stays open, and a failed save keeps the editor in sight", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-role-fold-dom-"));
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
			'<!doctype html><title>Role fold fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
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
		assert.match(report, /startClosed=true/, "the fold starts closed");
		assert.match(report, /editing=true/, "Edit opens the editor and focuses it");
		assert.match(
			report,
			/heldOpen=true/,
			"a click on the summary while editing does not hide the editor",
		);
		assert.match(report, /closedWhilePending=true/, "the owner folds it while the save is pending");
		assert.match(
			report,
			/reopened=true/,
			"a failed save reopens the fold with the editor and its reason",
		);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
