// Mounted-DOM check of Permissions' "Waiting now" group: absent while nothing waits, the first group when a card waits,
// gone again once it is decided (fails if Waiting's early `return null` is removed). Real headless Chrome, like
// settings-banner-browser.test.ts; skipped when Chrome is not installed.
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
const card = { id: "a1", bot: "pi", conversation: 1, origin: "chat", kind: "computer", method: "bash", host: "computer", pathPreview: "npm test", status: "pending", decidedBy: "", decidedAt: null, createdAt: Date.now(), expiresAt: null };
let waiting = [];
const realFetch = window.fetch;
window.fetch = (url, init) => {
	const p = String(url);
	const method = init?.method ?? "GET";
	if (p === "/api/approvals") return Promise.resolve(Response.json({ approvals: waiting }));
	if (p.endsWith("/approvals/a1") && method === "POST") {
		waiting = [];
		return Promise.resolve(Response.json({ ...card, status: "allowed" }));
	}
	if (p === "/api/settings/permissions") return Promise.resolve(Response.json({ mode: "auto", computer: "allow", askRules: [], allowRules: [] }));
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
const bot = { slug: "pi", name: "Pi", hidden: false, hosts: [] };
const group = () => document.querySelector("#perm-waiting-title");
const firstTitle = () => document.querySelector("section.setting-group h2, section h2")?.id;
const mount = () => {
	const root = createRoot(document.querySelector("#root"));
	flushSync(() => root.render(createElement(PermissionsPage, { bots: [bot], onUnauthorized: () => {} })));
	return root;
};

void (async () => {
	try {
		const first = mount();
		await wait(() => document.querySelector("#perm-approvals-title") !== null);
		await wait(() => document.querySelector("select") !== null && !document.querySelector("select").disabled);
		await new Promise((resolve) => setTimeout(resolve, 100));
		note("emptyHidden=" + (group() === null && !document.body.textContent.includes("Waiting now")));
		flushSync(() => first.unmount());

		waiting = [card];
		const second = mount();
		note("shown=" + (await wait(() => group() !== null)));
		note("firstGroup=" + (firstTitle() === "perm-waiting-title"));
		const allow = [...document.querySelectorAll("button")].find((b) => b.textContent === "Allow once");
		allow?.click();
		note("gone=" + (await wait(() => group() === null && !document.body.textContent.includes("Waiting now"))));
		flushSync(() => second.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Permissions mounts: Waiting now is hidden when empty, first when a card waits, and gone once decided", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-waiting-dom-"));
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
			'<!doctype html><title>Waiting fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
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
		assert.match(report, /emptyHidden=true/, "no Waiting now group when nothing waits");
		assert.match(report, /shown=true/, "the group appears when a card waits");
		assert.match(report, /firstGroup=true/, "and it is the first group");
		assert.match(report, /gone=true/, "deciding the card removes the group");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
