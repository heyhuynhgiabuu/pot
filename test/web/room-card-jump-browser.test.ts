// Mounted Needs you navigation to group-chat approval cards (G4 S2).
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

const scenario = new URLSearchParams(location.search).get("scenario");
const deleted = scenario === "deleted";
const older = scenario === "older";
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
const approval = {
	id: "a1", bot: scout.slug, room: room.id, conversation: 10, origin: "chat", kind: "egress",
	method: "POST", host: "example.test", pathPreview: "/", status: "pending", createdAt: at,
	decidedBy: "", decidedAt: null, expiresAt: null,
};
const card = { id: 2, kind: "approval", approval, at };
const message = id => ({ id, kind: "user", text: "Message " + id, to: [scout.slug], at });
let pages = 0;
window.fetch = async url => {
	switch (url) {
		case "/api/bots": return Response.json({ bots: [pi, scout] });
		case "/api/rooms": return Response.json({ rooms: deleted ? [] : [room] });
		// "deleted" is the inbox opened before the room was deleted: the server now stores the card as cancelled and no longer
		// lists it, but this page still holds the row (flagged room: true) while the room list is already empty.
		case "/api/needs-you": return Response.json({
			items: [{ kind: "approval", approval, at, room: true }],
			snoozed: [], resolved: [],
		});
		case "/api/rooms/r1/messages?before=51":
			pages++;
			return Response.json({ entries: [message(1), card], busy: false });
		default: return new Response(null, { status: 404 });
	}
};
window.EventSource = class extends EventTarget {
	constructor(url) {
		super();
		const inRoom = url === "/api/rooms/r1/stream";
		const snapshot = {
			entries: !inRoom ? [] : older ? Array.from({ length: 50 }, (_, i) => message(i + 51)) : [message(1), card],
			live: { busy: false, tools: [] },
			gap: false,
			...(inRoom && older ? { nextBefore: 51 } : {}),
		};
		queueMicrotask(() => this.dispatchEvent(new MessageEvent("snapshot", {
			data: JSON.stringify(snapshot), lastEventId: String(snapshot.entries.at(-1)?.id ?? 0),
		})));
	}
	close() {}
};
const waitFor = async (find) => {
	for (let i = 0; i < 60; i++) {
		const found = find();
		if (found) return found;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	throw new Error("Timed out: " + find);
};
window.addEventListener("error", event => {
	document.body.dataset.error = event.message;
});
void (async () => {
	createRoot(document.querySelector("#root")).render(createElement(App));
	await waitFor(() => document.querySelector(".needs-you-row")).then(row => row.click());
	const label = "Open the group chat";
	const open = await waitFor(() => [...document.querySelectorAll("dialog[open] button")]
		.find(button => button.textContent === label));
	open.click();
	const focused = await waitFor(() => document.activeElement?.id === "approval-10:a1" && document.activeElement);
	const heading = document.querySelector("main h1 .pill-name")?.textContent;
	const scroll = focused.closest(".transcript");
	const rect = focused.getBoundingClientRect();
	const bounds = scroll?.getBoundingClientRect();
	const inView = bounds ? rect.bottom > bounds.top && rect.top < bounds.bottom : false;
	document.body.dataset.jump = [heading, pages, Boolean(focused.closest(".room-chat")), inView,
		focused.querySelector(".approval-waiting")?.textContent ?? ""].join("|");
})().catch(error => document.body.dataset.jump = "ERROR: " + error.message);
`;

test("focused Needs you opens and focuses current, older, and deleted room cards", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-room-card-jump-"));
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
			`<!doctype html><link rel="stylesheet" href="app.css"><div id="root"></div><script defer src="fixture.js"></script>`,
		);
		for (const [scenario, expected] of [
			["current", "Test group|0|true|true|"],
			["older", "Test group|1|true|true|"],
			["deleted", "Scout|0|false|false|Waiting for your OK"],
		]) {
			// Slow CI runners stall Chrome until the timeout or print an incomplete dump; a wrong dump that carries
			// the marker is a real failure and is not retried.
			const stdout = await dumpDom({
				chrome,
				url: `${pathToFileURL(page)}?scenario=${scenario}`,
				workDir: dir,
				readyPattern: /data-jump="[^"]*"/,
				extraArgs: [
					"--allow-file-access-from-files",
					"--window-size=1200,800",
					"--virtual-time-budget=2500",
				],
				diagnostic: (message) => t.diagnostic(message),
			});
			assert.equal(stdout.match(/data-jump="([^"]*)"/)?.[1], expected, scenario);
			assert.doesNotMatch(stdout, /<body[^>]*data-error=/);
		}
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
