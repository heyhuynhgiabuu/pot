// Tool-group disclosure and staged draft state across live updates in a mounted chat.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { Chat } from "./web/src/Chat.tsx";
import { emptyChat } from "./web/src/state.ts";

const bot = { slug: "pi", name: "Pi", role: "", hosts: [], busy: false, primary: true };
const noop = () => {};
const mount = () => createRoot(document.querySelector("#root"));
const update = (root, entries, busy) => {
	const chat = { ...emptyChat(), loaded: true, entries, live: { busy, tools: [] } };
	const handle = { chat, status: "live", loadingOlder: false, loadOlder: noop, react: noop, refresh: noop };
	flushSync(() => root.render(createElement(Chat, { bot, handle, onUnauthorized: noop, onOpenSites: noop })));
};
const entries = [
	{ id: 1, kind: "user", text: "Read the file" },
	{ id: 2, kind: "assistant", text: "", toolCalls: [{ callId: "read", name: "read", args: '{"path":"notes.md"}' }] },
];
const finished = [...entries,
	{ id: 3, kind: "tool", callId: "read", name: "read", ok: true, text: "Notes" },
	{ id: 4, kind: "assistant", text: "I read the notes.", toolCalls: [] },
];
const fold = () => document.querySelector(".turn .fold");
const state = () => fold().getAttribute("aria-expanded") + ":" + Boolean(document.querySelector(".turn .step-line"));
const results = [];
const focusResults = [];
for (const [clicks, focusOutside] of [[0, false], [1, true], [2, false], [1, false]]) {
	const root = mount();
	update(root, entries, true);
	const start = state();
	const liveButton = fold();
	liveButton.focus();
	for (let i = 0; i < clicks; i++) flushSync(() => fold().click());
	const selected = state();
	const outside = document.querySelector("#outside");
	if (focusOutside) outside.focus();
	const focused = focusOutside ? outside : liveButton;
	const startedFocused = document.activeElement === focused;
	update(root, finished, false);
	results.push([start, selected, state()].join(","));
	focusResults.push(startedFocused && (focusOutside || fold() === liveButton) && document.activeElement === focused);
	root.unmount();
}
document.body.dataset.groupStates = results.join(";");
document.body.dataset.groupFocus = focusResults.join(",");

const draft = {
	draftId: "d1", callId: "stage", at: 1, name: "Local draft", description: "A test draft",
	instructions: "Help with notes.", memories: [], leftOut: 0, contentHash: "fixture",
};
let savedDraft;
let reads = 0;
const fetch = window.fetch;
window.fetch = (url, init) => {
	if (url !== "/api/bots/pi/share" || init?.method !== "GET") return fetch(url, init);
	reads++;
	return Promise.resolve(Response.json({ publicUrlConfigured: true, warnings: [], draft: savedDraft }));
};
const staging = [
	{ id: 1, kind: "user", text: "Prepare a template" },
	{ id: 2, kind: "assistant", text: "", toolCalls: [{ callId: "stage", name: "stage_template", args: "{}" }] },
];
const staged = [...staging,
	{ id: 3, kind: "tool", callId: "stage", name: "stage_template", ok: true, text: "Draft staged" },
	{ id: 4, kind: "assistant", text: "The draft is ready.", toolCalls: [] },
];
const publishButton = () => document.querySelector(".share-card .share-actions button.primary");
const waitFor = async (predicate) => {
	for (let i = 0; i < 30; i++) {
		if (predicate()) return true;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	return false;
};
void (async () => {
	const root = mount();
	update(root, staging, true);
	const loadedEmpty = await waitFor(() => reads === 1 && !document.querySelector(".share-card.loading"));
	const startedWithoutPublish = loadedEmpty && !publishButton();
	savedDraft = draft;
	update(root, staged, false);
	const canPublish = await waitFor(() => publishButton()?.textContent === "Publish" && !publishButton().disabled);
	document.body.dataset.shareDraft = [startedWithoutPublish, reads, canPublish].join(",");
	root.unmount();

	// Long turn: single top fold places chevron after label, step rows are inert (no step-toggle/step-details),
	// and >6 steps activate a bounded scrollable drawer that fits 390px without horizontal overflow.
	const stepRoot = mount();
	const longEntries = [{ id: 1, kind: "user", text: "Run many checks" }];
	for (let i = 1; i <= 12; i++) {
		longEntries.push({
			id: i * 2,
			kind: "assistant",
			text: "",
			toolCalls: [{ callId: "b" + i, name: "bash", args: JSON.stringify({ command: "echo check-" + i }) }],
		});
		longEntries.push({ id: i * 2 + 1, kind: "tool", callId: "b" + i, name: "bash", ok: true, text: "ok" });
	}
	longEntries.push({ id: 99, kind: "assistant", text: "All done.", toolCalls: [] });
	update(stepRoot, longEntries, false);
	const header = fold();
	const label = header?.querySelector(".fold-label");
	const chevron = header?.querySelector(".fold-chevron");
	const chevronAfterLabel = Boolean(
		label && chevron && (label.compareDocumentPosition(chevron) & Node.DOCUMENT_POSITION_FOLLOWING),
	);
	flushSync(() => header?.click());
	await new Promise((resolve) => setTimeout(resolve, 50));
	const drawer = document.querySelector(".turn-work.scrollable");
	const noClickableDetails =
		!document.querySelector(".step-toggle") && !document.querySelector(".step-details") && !document.querySelector(".turn-foot");
	const boundedScroll = Boolean(drawer && drawer.scrollHeight > drawer.clientHeight && drawer.clientHeight <= 245);
	const noOverflow = document.documentElement.scrollWidth <= document.documentElement.clientWidth;
	document.body.dataset.stepCard = [
		chevronAfterLabel,
		noClickableDetails,
		boundedScroll,
		noOverflow,
	].join(",");
	stepRoot.unmount();
})().catch((error) => {
	const msg = "ERROR " + String(error?.stack ?? error).slice(0, 300);
	document.body.dataset.shareDraft = msg;
	document.body.dataset.stepCard = msg;
});
`;

test("mounted chat retains tool-group choices and focus, and reads the completed share draft", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-chat-dom-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		const page = path.join(dir, "index.html");
		const css = readFileSync(path.join(root, "web", "styles", "chat.css"), "utf8");
		writeFileSync(
			page,
			`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Chat fixture</title><style>body{margin:0;width:390px}.transcript{height:320px;overflow-y:auto}${css}</style><button id="outside">Outside</button><div id="root"></div><script defer src="fixture.js"></script>`,
		);
		// The completion marker is the step-card dataset, the fixture script's last write; group states and share draft
		// are written first, so a dump that has it ran the whole script. Slow CI runners stall Chrome or print an incomplete
		// dump; a wrong dump that carries the marker is a real failure and is not retried.
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-step-card="[^"]*"/,
			extraArgs: ["--virtual-time-budget=2000", "--window-size=390,844"],
			diagnostic: (message) => t.diagnostic(message),
		});
		assert.match(
			stdout,
			/data-group-states="true:true,true:true,false:false;true:true,false:false,false:false;true:true,true:true,true:true;true:true,false:false,false:false"/,
		);
		assert.equal(stdout.match(/data-group-focus="([^"]*)"/)?.[1], "true,true,true,true");
		assert.equal(stdout.match(/data-share-draft="([^"]*)"/)?.[1], "true,2,true");
		assert.equal(stdout.match(/data-step-card="([^"]*)"/)?.[1], "true,true,true,true");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
