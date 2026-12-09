// Mounted-DOM check of the "Running now" list: rows freeze while focus is inside and update on release, a Stop the server
// refuses shows its sentence on that row, a Stop that works removes the row and reports the title. Real headless Chrome,
// like role-fold-browser.test.ts; skipped when Chrome is not installed.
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
import { RunningList } from "./web/src/RunningList.tsx";

const out = [];
const note = (value) => out.push(value);
const task = (id, title, extra = {}) => ({ bot: "pi", id, title, kind: "user", status: "running", startedAt: 0, ...extra });
const A = task("j1", "Alpha <b>x</b>", { note: "Reading page 3" });
const B = task("j2", "Beta");
const C = task("j3", "Gamma", { status: "queued" });
const stopped = [];
let j1Posts = 0;
let changed = 0;
window.fetch = (url, init) => {
	if (String(url).endsWith("/jobs/j1/stop") && init?.method === "POST")
		j1Posts++;
	if (String(url).endsWith("/jobs/j1/stop") && init?.method === "POST")
		return new Promise((resolve) =>
			setTimeout(() => resolve(Response.json({ error: "Couldn't confirm that the job stopped." }, { status: 409 })), 300),
		);
	if (String(url).endsWith("/jobs/j3/stop") && init?.method === "POST")
		return Promise.resolve(Response.json({ job: { status: "cancelled" } }));
	if (String(url).endsWith("/jobs/j2/stop") && init?.method === "POST")
		return Promise.resolve(Response.json({ job: { status: "cancelled" } }));
	return Promise.resolve(Response.json({}, { status: 404 }));
};
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const titles = () => [...document.querySelectorAll(".desk-title-line")].map((n) => n.textContent).join(",");
const props = (tasks) => ({
	tasks, bots: undefined, now: 12 * 60_000,
	onOpen: () => {}, onStopped: (t) => stopped.push(t), onChanged: () => { changed++; }, onUnauthorized: () => {},
});
void (async () => {
	try {
		const root = createRoot(document.querySelector("#root"));
		flushSync(() => root.render(createElement(RunningList, props([A, B]))));
		note("first=" + titles());
		note("lines=" + [...document.querySelectorAll(".desk-summary")].map((n) => n.textContent).join(";"));
		note("noHtml=" + (document.querySelector(".running-list b") === null));
		document.querySelector(".desk-row").focus();
		flushSync(() => root.render(createElement(RunningList, props([B, A, C]))));
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("frozen=" + titles());
		document.activeElement.blur();
		note("released=" + (await wait(() => titles() === "Beta,Alpha <b>x</b>,Gamma")));
		note("queued=" + document.querySelectorAll(".desk-summary")[2].textContent);
		const stops = document.querySelectorAll(".running-stop");
		stops[1].focus();
		stops[1].click();
		note("refused=" + (await wait(() => document.querySelector(".running-problem") !== null)) + ":" + document.querySelector(".running-problem")?.textContent);
		note("refusedKeepsFocus=" + (document.activeElement === stops[1]));
		note("stillThere=" + titles());
		note("alert=" + (document.querySelector(".running-problem")?.getAttribute("role") === "alert"));
		const beta = document.querySelectorAll(".running-stop")[0];
		beta.focus();
		beta.click();
		note("gone=" + (await wait(() => !titles().includes("Beta"))));
		note("focusKept=" + (await wait(() => document.activeElement?.classList.contains("desk-row"))));
		const pair = document.querySelectorAll(".running-stop");
		const before = j1Posts;
		pair[0].click();
		pair[0].click();
		pair[1].click();
		note("doubleClickOnePost=" + (j1Posts - before === 1));
		note("secondGone=" + (await wait(() => !titles().includes("Gamma"))));
		note("firstStillBusy=" + (document.querySelector(".running-stop")?.getAttribute("aria-disabled") === "true"));
		note("said=" + stopped.join("|") + " changed=" + changed);
		flushSync(() => root.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Running list: frozen while focus is inside, refused Stop shows the server's sentence, a Stop that works leaves and reports", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-running-dom-"));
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
			'<!doctype html><title>Running fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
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
			.replaceAll("&quot;", '"')
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&amp;", "&");
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /first=Alpha <b>x<\/b>,Beta \|/, "title is text, in the given order");
		assert.match(
			report,
			/lines=Reading page 3;Working · 12m \|/,
			"note first, else Working · time",
		);
		assert.match(report, /noHtml=true/);
		assert.match(
			report,
			/frozen=Alpha <b>x<\/b>,Beta \|/,
			"order and members hold while focus is inside",
		);
		assert.match(report, /released=true/, "the new list lands when focus leaves");
		assert.match(report, /queued=Waiting to start/);
		assert.match(report, /refused=true:Couldn't confirm that the job stopped\./);
		assert.match(
			report,
			/stillThere=Beta,Alpha <b>x<\/b>,Gamma \|/,
			"a refused Stop keeps its row",
		);
		assert.match(report, /gone=true/);
		assert.match(report, /said=Stopped: Beta\|Stopped: Gamma changed=2/);
		assert.match(report, /secondGone=true/);
		assert.match(report, /doubleClickOnePost=true/, "two clicks on one Stop send one request");
		assert.match(
			report,
			/firstStillBusy=true/,
			"one row finishing does not clear another row's busy guard",
		);
		assert.match(report, /alert=true/, "a refused Stop is announced");
		assert.match(report, /refusedKeepsFocus=true/, "a refused Stop leaves focus on its button");
		assert.match(
			report,
			/focusKept=true/,
			"after a Stop the focus stays in the list, not on the body",
		);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
