// Mounted-DOM check of Settings › Permissions › History pagination, lazy-loading, How it works default-open persistence,
// and 2-line request clamping (clamped in History, unclamped in Waiting now). Real headless Chrome; skipped when Chrome is absent.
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
const makeCard = (slug, i) => ({
	id: "c" + i,
	bot: slug,
	conversation: 1,
	origin: "chat",
	kind: "web",
	method: "GET",
	host: "api.open-meteo.com",
	pathPreview: "https://api.open-meteo.com/v1/forecast?item=" + i + "&extra=" + "x".repeat(120),
	status: "allowed",
	decidedBy: "user",
	decidedAt: Date.now() - i * 60_000,
	createdAt: Date.now() - i * 60_000,
	expiresAt: null,
});
const waitingCard = {
	id: "w1",
	bot: "pi",
	conversation: 1,
	origin: "chat",
	kind: "web",
	method: "GET",
	host: "api.open-meteo.com",
	pathPreview: "https://api.open-meteo.com/v1/forecast?pending=1",
	status: "pending",
	decidedBy: "",
	decidedAt: null,
	createdAt: Date.now(),
	expiresAt: null,
};
const piHistory = Array.from({ length: 25 }, (_, idx) => makeCard("pi", idx + 1));
const scoutHistory = Array.from({ length: 3 }, (_, idx) => makeCard("scout", idx + 1));
let historyFetches = 0;

window.fetch = (url) => {
	const p = String(url);
	if (p === "/api/approvals") return Promise.resolve(Response.json({ approvals: [waitingCard] }));
	if (p === "/api/settings/permissions") {
		return Promise.resolve(Response.json({ mode: "auto", computer: "allow", askRules: [], allowRules: [] }));
	}
	if (p === "/api/bots/pi/approvals") {
		historyFetches += 1;
		return Promise.resolve(Response.json({ approvals: piHistory }));
	}
	if (p === "/api/bots/scout/approvals") {
		historyFetches += 1;
		return Promise.resolve(Response.json({ approvals: scoutHistory }));
	}
	return Promise.resolve(Response.json({}));
};

const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};

const bots = [
	{ slug: "pi", name: "Pi", hidden: false, hosts: [] },
	{ slug: "scout", name: "Scout", hidden: false, hosts: [] },
];

void (async () => {
	try {
		const rootEl = document.querySelector("#root");
		const appRoot = createRoot(rootEl);
		flushSync(() => appRoot.render(createElement(PermissionsPage, { bots, onUnauthorized: () => {} })));
		await wait(() => document.querySelector("#perm-waiting-title") !== null);
		await new Promise((resolve) => setTimeout(resolve, 100));

		const ruleDetails = document.querySelector("#perm-rule");
		const historyDetails = document.querySelector("#perm-history");
		note("ruleDefaultOpen=" + Boolean(ruleDetails?.open));
		note("historyDefaultClosed=" + !historyDetails?.open);
		note("lazyBeforeOpen=" + (historyFetches === 0));

		// Waiting row uses unclamped requestLine without duplicated host
		const waitingCode = document.querySelector('[aria-labelledby="perm-waiting-title"] .perm-request');
		note("waitingClean=" + (waitingCode?.textContent === "GET https://api.open-meteo.com/v1/forecast?pending=1"));
		note("waitingUnclamped=" + Boolean(waitingCode && !waitingCode.classList.contains("clamped")));

		// Collapse How it works before opening history/switching bots
		document.querySelector("#perm-rule > summary")?.click();
		await wait(() => document.querySelector("#perm-rule")?.open === false);
		note("ruleCollapsed=" + (document.querySelector("#perm-rule")?.open === false));

		// Open History -> triggers fetch and renders page 1 (10 items)
		document.querySelector("#perm-history > summary")?.click();
		await wait(() => document.querySelectorAll("#perm-history .perm-row").length === 10);
		note("lazyAfterOpen=" + (historyFetches === 1));
		note("page1Count=" + document.querySelectorAll("#perm-history .perm-row").length);
		note("page1Label=" + (document.querySelector("#perm-history .perm-page-status")?.textContent ?? ""));
		const firstCode = document.querySelector("#perm-history .perm-request");
		note("historyCleanNoDup=" + Boolean(firstCode?.textContent?.startsWith("GET https://api.open-meteo.com/")));
		note("historyClamped=" + Boolean(firstCode?.classList.contains("clamped")));
		document.querySelector("#perm-history .perm-request-toggle")?.click();
		await wait(() => document.querySelector("#perm-history .perm-request")?.classList.contains("expanded"));
		note("historyExpandedOnClick=" + Boolean(document.querySelector("#perm-history .perm-request")?.classList.contains("expanded")));

		const prevBtn = () => [...document.querySelectorAll("#perm-history .perm-page-btn")].find((b) => b.textContent === "Previous page");
		const nextBtn = () => [...document.querySelectorAll("#perm-history .perm-page-btn")].find((b) => b.textContent === "Next page");
		note("prevDisabledP1=" + Boolean(prevBtn()?.disabled));

		nextBtn()?.click();
		await wait(() => document.querySelector("#perm-history .perm-page-status")?.textContent === "Page 2 of 3");
		note("page2First=" + (document.querySelector("#perm-history .perm-request")?.textContent?.includes("item=11&") ?? false));

		nextBtn()?.click();
		await wait(() => document.querySelector("#perm-history .perm-page-status")?.textContent === "Page 3 of 3");
		note("page3Count=" + document.querySelectorAll("#perm-history .perm-row").length);
		note("nextDisabledP3=" + Boolean(nextBtn()?.disabled));
		note("focusPreserved=" + (await wait(() => document.activeElement?.tagName === "UL")));

		// Previous page works (Page 3 -> Page 2)
		prevBtn()?.click();
		await wait(() => document.querySelector("#perm-history .perm-page-status")?.textContent === "Page 2 of 3");
		note("prevToPage2=" + (document.querySelector("#perm-history .perm-page-status")?.textContent === "Page 2 of 3"));

		// Closing and reopening History unmounts Log and resets to Page 1
		document.querySelector("#perm-history > summary")?.click();
		await wait(() => document.querySelector("#perm-history .perm-page-status") === null);
		document.querySelector("#perm-history > summary")?.click();
		await wait(() => document.querySelector("#perm-history .perm-page-status")?.textContent === "Page 1 of 3");
		note("reopenResetsP1=" + (document.querySelector("#perm-history .perm-page-status")?.textContent === "Page 1 of 3"));

		// Switch bot to Scout (3 items) -> pager hides and rule stays collapsed
		document.querySelector("#perm-history .perm-pick .perm-mode-btn")?.click();
		await wait(() => document.querySelectorAll('[role="menuitemradio"]').length === 2);
		document.querySelectorAll('[role="menuitemradio"]')[1]?.click();
		await wait(() => document.querySelectorAll("#perm-history .perm-row").length === 3);
		note("scoutNoPager=" + (document.querySelector("#perm-history .perm-pager") === null));
		note("ruleStayedCollapsed=" + (document.querySelector("#perm-rule")?.open === false));

		flushSync(() => appRoot.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Permissions mounts: lazy History pagination, How it works open persistence, and clamped History vs unclamped Waiting", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-perm-history-dom-"));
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
			'<!doctype html><title>History pagination fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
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
		assert.ok(!report.includes("ERROR"), report);
		assert.match(report, /ruleDefaultOpen=true/);
		assert.match(report, /historyDefaultClosed=true/);
		assert.match(report, /lazyBeforeOpen=true/);
		assert.match(report, /waitingClean=true/);
		assert.match(report, /waitingUnclamped=true/);
		assert.match(report, /ruleCollapsed=true/);
		assert.match(report, /lazyAfterOpen=true/);
		assert.match(report, /page1Count=10/);
		assert.match(report, /page1Label=Page 1 of 3/);
		assert.match(report, /historyCleanNoDup=true/);
		assert.match(report, /historyClamped=true/);
		assert.match(report, /historyExpandedOnClick=true/);
		assert.match(report, /prevDisabledP1=true/);
		assert.match(report, /page2First=true/);
		assert.match(report, /page3Count=5/);
		assert.match(report, /nextDisabledP3=true/);
		assert.match(report, /focusPreserved=true/);
		assert.match(report, /prevToPage2=true/);
		assert.match(report, /reopenResetsP1=true/);
		assert.match(report, /scoutNoPager=true/);
		assert.match(report, /ruleStayedCollapsed=true/);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
