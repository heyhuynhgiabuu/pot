// Mounted-App ownership test for the image Lightbox in headless Chrome: one bot's open image stays in that bot's chat
// (docs/info-pane-plan.md, slice 9) across real sidebar switches to another bot and to a group chat. Skipped when
// Chrome is not installed.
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
import { createRoot } from "react-dom/client";
import { App } from "./web/src/App.tsx";

const at = Date.now();
const pi = {
	slug: "pi", name: "Pi", role: "", hosts: [], hostsSource: "bot", primary: true, busy: false,
	failed: false, lastActivityAt: at, preview: "", sandboxed: true, pinned: false, pinnedAt: null,
	hidden: false, nextRun: null,
};
const scout = { ...pi, slug: "scout", name: "Scout", primary: false };
const room = {
	id: "r1", title: "Test group", members: [pi, scout], readOnly: false, busy: false,
	lastActivityAt: at, preview: "", createdAt: at,
};
const image = name => ({
	id: 1, kind: "user", text: "Look", at,
	attachments: [{ path: "uploads/" + name, name, size: 10 }],
});
const streams = {
	"/api/bots/pi/stream": [image("shot.png")],
	"/api/bots/scout/stream": [image("cat.png")],
	"/api/rooms/r1/stream": [{ id: 1, kind: "user", text: "Hello", to: ["scout"], at }],
};
const sent = [];
window.fetch = async (url, init) => {
	if (url === "/api/bots") return Response.json({ bots: [pi, scout] });
	if (url === "/api/rooms") return Response.json({ rooms: [room] });
	if (url === "/api/bots/scout/messages" && init?.method === "POST") {
		sent.push(JSON.parse(init.body));
		return Response.json({ submissionId: 1, requestId: "x", status: "queued", cancelled: 0 });
	}
	return new Response(null, { status: 404 });
};
window.EventSource = class extends EventTarget {
	constructor(url) {
		super();
		const entries = streams[url.split("?")[0]];
		if (!entries) return;
		queueMicrotask(() => this.dispatchEvent(new MessageEvent("snapshot", {
			data: JSON.stringify({ entries, live: { busy: false, tools: [] }, gap: false }), lastEventId: "1",
		})));
	}
	close() {}
};

const find = (selector, text) => [...document.querySelectorAll(selector)]
	.find(element => text === undefined || element.textContent.includes(text));
const waitFor = async (what, check) => {
	for (let i = 0; i < 100; i++) {
		const found = check();
		if (found) return found;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	throw new Error("Timed out: " + what);
};
// Long enough for the lazy lightbox chunk and its effects: an absence read straight after a switch proves nothing.
const settle = () => new Promise(resolve => setTimeout(resolve, 200));
const report = {};
const shown = () => ({
	lightbox: document.querySelector(".lightbox-name")?.textContent ?? "",
	placeholder: find("main textarea")?.placeholder ?? "",
});
const openBot = async name => {
	(await waitFor("row " + name, () => find("button.row, button.dock-slot", name))).click();
	await waitFor("chat " + name, () => find("main h1 .pill-name", name) && !find(".room-chat"));
};
const openImage = async file => {
	(await waitFor("chip " + file, () => find('.transcript button[title="' + file + '"]'))).click();
	await waitFor("lightbox " + file, () => find(".lightbox-name", file));
	await settle();
};

void (async () => {
	createRoot(document.querySelector("#root")).render(createElement(App));
	await openBot("Pi");
	await openImage("shot.png");
	report.own = shown();

	await openBot("Scout");
	await settle();
	report.otherBot = shown();
	const field = find("main textarea");
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "hi");
	field.dispatchEvent(new Event("input", { bubbles: true }));
	(await waitFor("send", () => find("main button.send:not([disabled])"))).click();
	await waitFor("sent", () => sent.length === 1 && field.value === "");
	report.sent = [sent[0].text, sent[0].attachments ?? []];

	(await waitFor("room row", () => find("button.row", "Test group"))).click();
	await waitFor("room", () => find(".room-chat"));
	await settle();
	report.group = shown().lightbox;

	await openBot("Pi");
	await settle();
	report.back = shown();

	await openBot("Scout");
	await openImage("cat.png");
	report.otherOwn = shown();
})()
	.catch(error => report.error = error.message)
	.finally(() => document.body.dataset.report = encodeURIComponent(JSON.stringify(report)));
`;

test("Lightbox (browser DOM): an open image shows only in its own bot's chat, never over another bot or a group chat", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-lightbox-switch-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
			logLevel: "silent",
		});
		await buildUiCss(path.join(dir, "app.css"));
		const page = path.join(dir, "index.html");
		writeFileSync(
			page,
			`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script defer src="fixture.js"></script>`,
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: [
				"--allow-file-access-from-files",
				"--window-size=1200,800",
				"--virtual-time-budget=20000",
			],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = JSON.parse(decodeURIComponent(stdout.match(/data-report="([^"]*)"/)?.[1] ?? ""));
		assert.deepEqual(report, {
			own: { lightbox: "shot.png", placeholder: 'Message about "shot.png"' },
			otherBot: { lightbox: "", placeholder: "Message Scout" },
			sent: ["hi", []],
			group: "",
			back: { lightbox: "shot.png", placeholder: 'Message about "shot.png"' },
			otherOwn: { lightbox: "cat.png", placeholder: 'Message about "cat.png"' },
		});
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
