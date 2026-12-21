// Real-browser E2E test for interactive Markdown editing, If-Match conflicts, dirty guards, and inline review comments.
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { startWebServer, type WebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { signIn } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { LibraryDocModal } from "./web/src/LibraryDocModal.tsx";

const out = [];
const note = (value) => out.push(value);
const wait = async (predicate, timeoutMs = 2500) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const btnByText = (text) =>
	[...document.querySelectorAll(".library-doc-modal button")].find(
		(el) => el.textContent?.trim() === text,
	);
const setTextarea = (el, value) => {
	const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
	desc.set.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
};

const sentCalls = [];
let failNextSend = true;
let closedCount = 0;

function Harness() {
	const [open, setOpen] = useState(true);
	if (!open) return createElement("div", { id: "closed" }, "Closed");
	return createElement(LibraryDocModal, {
		slug: "pi",
		file: { path: "notes/plan.md", size: 64, mtime: Date.now() },
		onClose: () => {
			closedCount += 1;
			setOpen(false);
		},
		onAttach: () => note("attached"),
		onSendComments: async (text, requestId) => {
			sentCalls.push({ text, requestId });
			if (failNextSend) {
				failNextSend = false;
				throw new Error("network blip");
			}
			await new Promise((resolve) => setTimeout(resolve, 120));
		},
	});
}

void (async () => {
	const rootEl = document.querySelector("#root");
	try {
		const appRoot = createRoot(rootEl);
		flushSync(() => appRoot.render(createElement(Harness)));

		// 1. Wait for Read mode markdown (Markdown shifts h1 headings to h3)
		const mdReady = await wait(() => document.querySelector(".library-doc-md h3") !== null);
		if (!mdReady) throw new Error("markdown did not render");
		const darkBg = getComputedStyle(document.querySelector(".library-doc-modal")).backgroundColor;
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(document.querySelector(".library-doc-modal")).backgroundColor;
		const themeSwitchOk = darkBg !== lightBg;
		document.documentElement.dataset.theme = "dark";

		// 2. Selection capture -> Comment on selection button preserved across pointerdown
		const para = document.querySelector(".library-doc-md p");
		const range = document.createRange();
		range.selectNodeContents(para.firstChild);
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		document.dispatchEvent(new Event("selectionchange"));
		const quoteBtnShown = await wait(() => Boolean(btnByText("Comment on selection")));
		const quoteBtn = btnByText("Comment on selection");
		const pd = new Event("pointerdown", { bubbles: true, cancelable: true });
		quoteBtn.dispatchEvent(pd);
		quoteBtn.click();
		const composerReady = await wait(() => document.querySelector("#library-doc-comment-input") !== null);
		const quoteShown =
			document.querySelector(".library-doc-comment-quote")?.textContent?.includes("Review target") === true;
		setTextarea(document.querySelector("#library-doc-comment-input"), "Tighten wording");

		// 3. Drafted comment blocks Attach to chat and Close; openCommentComposer preserves non-empty draft
		const attachDisabledOnDraft = await wait(() => btnByText("Attach to chat")?.disabled === true);
		btnByText("Add comment")?.click();
		const draftPreserved = await wait(
			() => document.querySelector("#library-doc-comment-input")?.value === "Tighten wording",
		);
		btnByText("Close")?.click();
		const commentDiscardShown = await wait(() =>
			(document.querySelector(".library-doc-banner")?.textContent ?? "").includes("Discard unsaved changes?"),
		);
		btnByText("Keep editing")?.click();
		btnByText("Add")?.click();
		await wait(() => Boolean(btnByText("Send 1 comment to chat")));

		// 4. Draft text blocks Send when queued comment already exists; composer stays locked while sending
		btnByText("Add comment")?.click();
		await wait(() => document.querySelector("#library-doc-comment-input") !== null);
		setTextarea(document.querySelector("#library-doc-comment-input"), "Second draft");
		const sendBlockedWithDraft = await wait(
			() => btnByText("Send 1 comment to chat")?.disabled === true,
		);
		btnByText("Cancel")?.click();
		await wait(() => btnByText("Send 1 comment to chat")?.disabled === false);
		const attachDisabledOnQueued = await wait(() => btnByText("Attach to chat")?.disabled === true);

		// 5. Retry reuses exact same requestId and locks controls while in flight
		btnByText("Send 1 comment to chat")?.click();
		const retryErr = await wait(() =>
			(document.body.textContent ?? "").includes("Couldn't send comments."),
		);
		btnByText("Details")?.click();
		const retryDetail = await wait(() => (document.body.textContent ?? "").includes("network blip"));
		btnByText("Add comment")?.click();
		await wait(() => document.querySelector("#library-doc-comment-input") !== null);
		btnByText("Send 1 comment to chat")?.click();
		const composerLockedWhileSending = await wait(
			() =>
				document.querySelector("#library-doc-comment-input")?.disabled === true &&
				btnByText("Add")?.disabled === true &&
				btnByText("Cancel")?.disabled === true,
		);
		const sendClosed = await wait(() => document.querySelector("#closed") !== null);
		const sameRequestId =
			sentCalls.length === 2 &&
			sentCalls[0].requestId === sentCalls[1].requestId &&
			sentCalls[1].text.includes('<document-comments path="notes/plan.md">') &&
			sentCalls[1].text.includes("<quote>Review target sentence.</quote>") &&
			sentCalls[1].text.includes("<text>Tighten wording</text>");

		// 6. Remount for Edit + dirty guard + 409 conflict (Overwrite) + Save
		flushSync(() => appRoot.render(createElement("div")));
		flushSync(() => appRoot.render(createElement(Harness)));
		await wait(() => Boolean(btnByText("Edit")));
		btnByText("Edit")?.click();
		const editor = await wait(() => document.querySelector("#library-doc-editor") !== null);
		setTextarea(document.querySelector("#library-doc-editor"), "# Plan\\n\\nBrowser edited.\\n");
		const attachDisabledOnEdit = await wait(() => btnByText("Attach to chat")?.disabled === true);
		btnByText("Read")?.click();
		const modeDiscardShown = await wait(() =>
			(document.querySelector(".library-doc-banner")?.textContent ?? "").includes("Discard unsaved changes?"),
		);
		btnByText("Keep editing")?.click();

		// Trigger external update -> 409 -> Overwrite
		await fetch("/__test/mutate", { method: "POST" });
		btnByText("Save")?.click();
		const conflictShown = await wait(() =>
			(document.querySelector(".library-doc-banner")?.textContent ?? "").includes(
				"This file changed on disk since you opened it.",
			),
		);
		btnByText("Overwrite")?.click();
		const savedOk = await wait(() =>
			(document.querySelector(".library-doc-saved")?.textContent ?? "").includes("Saved."),
		);

		// 7. Second conflict -> Reload loads external text
		setTextarea(document.querySelector("#library-doc-editor"), "# Plan\\n\\nStale draft.\\n");
		await wait(() => btnByText("Save")?.disabled === false);
		await fetch("/__test/mutate2", { method: "POST" });
		btnByText("Save")?.click();
		const secondConflict = await wait(() =>
			(document.querySelector(".library-doc-banner")?.textContent ?? "").includes(
				"This file changed on disk since you opened it.",
			),
		);
		btnByText("Reload")?.click();
		const reloadOk = await wait(() =>
			(document.querySelector(".library-doc-md")?.textContent ?? "").includes("Reloaded from disk."),
		);

		const checks = {
			themeSwitchOk,
			quoteBtnShown,
			defaultPrevented: pd.defaultPrevented,
			composerReady,
			quoteShown,
			attachDisabledOnDraft,
			draftPreserved,
			commentDiscardShown,
			sendBlockedWithDraft,
			attachDisabledOnQueued,
			retryErr,
			retryDetail,
			composerLockedWhileSending,
			sendClosed,
			sameRequestId,
			editor,
			attachDisabledOnEdit,
			modeDiscardShown,
			conflictShown,
			savedOk,
			secondConflict,
			reloadOk,
		};
		const ok = Object.values(checks).every(Boolean);
		note("ok=" + ok + " closed=" + closedCount + " checks=" + JSON.stringify(checks));
	} catch (err) {
		note("ERROR=" + (err instanceof Error ? err.message : String(err)));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

async function startAuthProxy(
	targetPort: number,
	cookie: string,
	onMutate: (step: "first" | "second") => void,
): Promise<{ port: number; close: () => Promise<void> }> {
	const proxy = http.createServer((req, res) => {
		if (req.url === "/__test/mutate" && req.method === "POST") {
			onMutate("first");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end('{"ok":true}');
			return;
		}
		if (req.url === "/__test/mutate2" && req.method === "POST") {
			onMutate("second");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end('{"ok":true}');
			return;
		}
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string") headers[k] = v;
		}
		headers.host = `127.0.0.1:${targetPort}`;
		headers.cookie = cookie;
		if (headers.origin) headers.origin = `http://127.0.0.1:${targetPort}`;
		const upstream = http.request(
			{ hostname: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers },
			(upRes) => {
				res.writeHead(upRes.statusCode ?? 500, upRes.headers);
				upRes.pipe(res);
			},
		);
		upstream.on("error", (err) => {
			res.writeHead(502);
			res.end(String(err));
		});
		req.pipe(upstream);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
	const addr = proxy.address();
	if (!addr || typeof addr === "string") throw new Error("proxy bind failed");
	return {
		port: addr.port,
		close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
	};
}

test("LibraryDocModal (browser E2E): selection comments, requestId retry, dirty guards, Attach lock, 409 Overwrite & Reload", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pot-doc-browser-"));
	const uiDir = path.join(workDir, "ui");
	const dataDir = path.join(workDir, "data");
	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	let web: WebServer | undefined;
	let proxy: Awaited<ReturnType<typeof startAuthProxy>> | undefined;
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			format: "esm",
			jsx: "automatic",
			outfile: path.join(uiDir, "app.js"),
			logLevel: "silent",
		});
		await buildUiCss(path.join(uiDir, "app.css"));
		writeFileSync(
			path.join(uiDir, "index.html"),
			'<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Doc E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		bot = await openFauxBot(dataDir);
		const docPath = path.join(bot.workspaceFor("pi"), "notes", "plan.md");
		mkdirSync(path.dirname(docPath), { recursive: true });
		writeFileSync(docPath, "# Plan\n\nReview target sentence.\n", "utf8");

		const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie, (step) => {
			if (step === "first") {
				writeFileSync(docPath, "# External\n\nChanged outside the browser.\n", "utf8");
			} else {
				writeFileSync(docPath, "# External Two\n\nReloaded from disk.\n", "utf8");
			}
		});

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=12000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /ok=true/);
		assert.equal(readFileSync(docPath, "utf8"), "# External Two\n\nReloaded from disk.\n");
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
