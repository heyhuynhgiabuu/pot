// Mounted-DOM check of the sidebar's one live region with "Running now": a Stop is spoken, a later Needs you rise is
// still spoken (a Stop never masks it), and the same words after a second Stop change the text so they are spoken again.
// Real headless Chrome, like running-list-browser.test.ts; skipped when Chrome is not installed.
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
import { Sidebar } from "./web/src/Sidebar.tsx";

const out = [];
const note = (value) => out.push(value);
window.fetch = (url, init) => {
	if (/\\/jobs\\/j[12]\\/stop$/.test(String(url)) && init?.method === "POST")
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
const bots = [{ slug: "pi", name: "Pi Bot", role: "Assistant", primary: true, busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: [], hostsSource: "global", sandboxed: false }];
const task = (id) => ({ bot: "pi", id, title: "Same title", kind: "user", status: "running", startedAt: 0 });
const region = () => document.querySelector("aside p.sr-only[role=status]")?.textContent ?? "";
const props = (needsYou) => ({
	bots, selected: "pi", width: 272, busyOf: () => false, seen: {}, now: 60_000,
	needsYou, running: { active: 2, running: [task("j1"), task("j2")] }, activeJobs: 2,
	onSelect: () => {}, onNewBot: () => {}, onConnectApps: () => {}, onLogout: () => {},
	onOpenRunning: () => {}, onRunningChanged: () => {},
});
void (async () => {
	try {
		const r = createRoot(document.querySelector("#root"));
		flushSync(() => r.render(createElement(Sidebar, props(0))));
		note("button=" + (document.querySelector(".running-toggle")?.textContent ?? ""));
		document.querySelector(".running-toggle").click();
		note("listed=" + (await wait(() => document.querySelectorAll(".running-stop").length === 2)));
		document.querySelectorAll(".running-stop")[0].click();
		note("stop1=" + (await wait(() => region().startsWith("Stopped: Same title"))));
		const first = region();
		flushSync(() => r.render(createElement(Sidebar, props(1))));
		note("needsYouAfterStop=" + (await wait(() => region() === "1 thing needs you")));
		document.querySelectorAll(".running-stop")[0].click();
		note("stop2=" + (await wait(() => region().startsWith("Stopped: Same title"))));
		note("sameWordsDiffer=" + (first !== region()));
		document.querySelector(".running-toggle").focus();
		flushSync(() => r.render(createElement(Sidebar, { ...props(1), running: { active: 0, running: [] }, activeJobs: 0 })));
		note("lastStopFocus=" + (document.activeElement?.closest("aside") !== null && document.activeElement?.getAttribute("aria-current") === "true"));
		flushSync(() => r.render(createElement(Sidebar, { ...props(0), selected: undefined })));
		await wait(() => document.querySelector(".running-toggle") !== null);
		document.querySelector(".running-toggle").focus();
		flushSync(() => r.render(createElement(Sidebar, { ...props(0), selected: undefined, running: { active: 0, running: [] }, activeJobs: 0 })));
		note("noChatFocus=" + (document.activeElement !== document.body && document.activeElement?.closest("aside") !== null));
		flushSync(() => r.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Running now: a Stop is spoken, never masks a later Needs you announcement, and repeats are spoken again", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-running-announce-"));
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
			'<!doctype html><title>Announce fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=10000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-report="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&#x27;", "'")
			.replaceAll("&quot;", '"');
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /button=2 tasks running/);
		assert.match(report, /stop1=true/, "a Stop is spoken");
		assert.match(report, /needsYouAfterStop=true/, "a Needs you rise after a Stop is still spoken");
		assert.match(report, /stop2=true/);
		assert.match(
			report,
			/lastStopFocus=true/,
			"when the control goes, focus lands on the open chat's row",
		);
		assert.match(report, /noChatFocus=true/, "with no chat open, focus still lands in the sidebar");
		assert.match(report, /sameWordsDiffer=true/, "the same words twice change the text");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
