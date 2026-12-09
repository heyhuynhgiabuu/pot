// Real-browser E2E/DOM test for Phase A+ Slice 4 (Library .md/.csv Viewer & Workspace File Delete) against an
// ephemeral in-test server in Light & Dark themes (plus 390px mobile zero horizontal overflow).
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
import { createElement, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { api } from "./web/src/api.ts";
import { BotInfoPane } from "./web/src/InfoPane.tsx";
import { PrimaryContext } from "./web/src/icons.tsx";

const out = [];
const note = (value) => out.push(value);
const wait = async (predicate, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
};

function setNativeValue(el, value) {
	const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
	desc.set.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

const noop = () => {};

function HarnessApp() {
	const [bot, setBot] = useState();
	useEffect(() => {
		void api.bots().then((list) => setBot(list.find((b) => b.slug === "pi") ?? list[0]));
	}, []);
	if (!bot) return createElement("div", { className: "app" }, "Loading");
	return createElement(
		PrimaryContext.Provider,
		{ value: "pi" },
		createElement(
			"div",
			{ className: "app" },
			createElement(
				"main",
				{ className: "main" },
				createElement(
					"div",
					{ className: "workspace" },
					createElement(BotInfoPane, {
						bot,
						defaultTab: "library",
						onAvatar: async () => {},
						onUpload: async () => {},
						onCompose: noop,
						onUnauthorized: noop,
						onProblem: noop,
						onClose: noop,
					}),
				),
			),
		),
	);
}

void (async () => {
	const rootEl = document.querySelector("#root");
	try {
		const mode = new URLSearchParams(location.search).get("mode");
		const appRoot = createRoot(rootEl);
		flushSync(() => appRoot.render(createElement(HarnessApp)));

		const expectedCount = mode === "mobile" ? 3 : 4;
		const rowsLoaded = await wait(
			() => rootEl.querySelectorAll(".library-row").length === expectedCount,
		);
		const rowByName = (name) =>
			[...rootEl.querySelectorAll(".library-row")].find(
				(el) => el.querySelector(".library-name")?.textContent === name,
			);

		if (mode === "mobile") {
			rowByName("sales.csv")?.click();
			const tableShown = await wait(
				() => document.querySelectorAll(".library-table tbody tr").length === 3,
			);
			const sw = document.documentElement.scrollWidth;
			const cw = document.documentElement.clientWidth;
			const overflow = sw > cw;
			note("mobile=" + (rowsLoaded && tableShown && !overflow) + " sw=" + sw + " cw=" + cw);
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// 1. Open .md file in LibraryDocModal and verify Markdown headings, lists, tables, and safe script escaping
		rowByName("summary.md")?.click();
		const mdShown = await wait(
			() => document.querySelector(".library-doc-modal .library-doc-md h3") !== null,
		);
		const mdEl = document.querySelector(".library-doc-modal .library-doc-md");
		const mdHeading = mdEl?.querySelector("h3")?.textContent === "Weekly Summary";
		const mdList = mdEl?.querySelectorAll("ul li").length === 2;
		const mdTable = mdEl?.querySelectorAll("table tbody tr").length === 1;
		const mdNoScript =
			mdEl?.querySelector("script") === null &&
			(mdEl?.textContent ?? "").includes("<script>alert(1)</script>");
		const mdOk = mdShown && mdHeading && mdList && mdTable && mdNoScript;
		const mdCloseBtn = [
			...document.querySelectorAll(".library-doc-modal .library-doc-actions button"),
		].find((b) => b.textContent === "Close");
		mdCloseBtn?.click();
		await wait(() => document.querySelector(".library-doc-modal") === null);

		// 2. Open .csv file in LibraryDocModal and verify searchable + sortable table
		rowByName("sales.csv")?.click();
		const csvShown = await wait(
			() => document.querySelectorAll(".library-table tbody tr").length === 3,
		);
		const firstColTexts = () =>
			[...document.querySelectorAll(".library-table tbody tr")].map(
				(tr) => tr.querySelector("td")?.textContent ?? "",
			);

		const searchInput = document.querySelector("#library-table-search");
		setNativeValue(searchInput, "ban");
		const filteredOk = await wait(
			() =>
				document.querySelectorAll(".library-table tbody tr").length === 1 &&
				firstColTexts()[0] === "Bananas" &&
				document.querySelector(".library-doc-count")?.textContent === "1 of 3 rows",
		);
		setNativeValue(searchInput, "");
		await wait(() => document.querySelectorAll(".library-table tbody tr").length === 3);

		const sortBtn = [...document.querySelectorAll(".library-table thead th button")].find((b) =>
			(b.textContent ?? "").includes("Units"),
		);
		sortBtn?.click();
		const ascOk = await wait(
			() =>
				sortBtn?.closest("th")?.getAttribute("aria-sort") === "ascending" &&
				firstColTexts().join(",") === "Apples,Cherries,Bananas",
		);
		sortBtn?.click();
		const descOk = await wait(
			() =>
				sortBtn?.closest("th")?.getAttribute("aria-sort") === "descending" &&
				firstColTexts().join(",") === "Bananas,Cherries,Apples",
		);
		const csvCloseBtn = [
			...document.querySelectorAll(".library-doc-modal .library-doc-actions button"),
		].find((b) => b.textContent === "Close");
		csvCloseBtn?.click();
		await wait(() => document.querySelector(".library-doc-modal") === null);

		// 3. Open >512 KB file: shows size-limit notice + Download CTA, no parsed markdown
		rowByName("huge.md")?.click();
		const tooLargeShown = await wait(
			() => document.querySelector(".library-doc-modal .library-doc-too-large") !== null,
		);
		const tooLargeText =
			(document.querySelector(".library-doc-too-large")?.textContent ?? "").includes(
				"This file is too large to preview here.",
			) &&
			document.querySelector('.library-doc-too-large a[download="huge.md"]') !== null &&
			document.querySelector(".library-doc-modal .library-doc-md") === null;
		const hugeCloseBtn = [
			...document.querySelectorAll(".library-doc-modal .library-doc-actions button"),
		].find((b) => b.textContent === "Close");
		hugeCloseBtn?.click();
		await wait(() => document.querySelector(".library-doc-modal") === null);

		// 4. Delete temp.txt via Cancel-first <Modal>
		const delBtn = rootEl.querySelector('button[aria-label="Delete temp.txt"]');
		delBtn?.click();
		const delModalShown = await wait(
			() => document.querySelector("#delete-library-file-title") !== null,
		);
		const cancelFocused = document.activeElement?.textContent === "Cancel";
		const confirmDelBtn = [
			...(document.querySelector("#delete-library-file-title")?.closest("dialog")?.querySelectorAll(".modal-actions button") ?? []),
		].find((b) => b.textContent === "Delete");
		confirmDelBtn?.click();
		const deletedOk = await wait(
			() =>
				document.querySelector("#delete-library-file-title") === null &&
				rootEl.querySelectorAll(".library-row").length === 3 &&
				rowByName("temp.txt") === undefined,
		);

		// 5. Light & Dark theme checks + zero horizontal overflow
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(document.body).backgroundColor;
		const lightOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		document.documentElement.dataset.theme = "dark";
		const darkBg = getComputedStyle(document.body).backgroundColor;
		const darkOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		const themesOk = lightBg !== darkBg && !lightOverflow && !darkOverflow;

		note(
			"s4=" +
				(rowsLoaded &&
					mdOk &&
					csvShown &&
					filteredOk &&
					ascOk &&
					descOk &&
					tooLargeShown &&
					tooLargeText &&
					delModalShown &&
					cancelFocused &&
					deletedOk &&
					themesOk),
		);
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 400));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

async function startAuthProxy(
	targetPort: number,
	cookie: string,
): Promise<{ port: number; close(): Promise<void> }> {
	const proxy = http.createServer((req, res) => {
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

test("Phase A+ Slice 4 (browser E2E): Library .md/.csv viewer, >512 KB notice, Cancel-first delete, Light & Dark, and mobile 390px", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pibot-s4-browser-"));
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
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>S4 E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		bot = await openFauxBot(dataDir);
		const wsRoot = bot.workspaceFor("pi");
		mkdirSync(wsRoot, { recursive: true });
		writeFileSync(
			path.join(wsRoot, "summary.md"),
			"# Weekly Summary\n\n- Item one\n- Item two\n\n| Metric | Value |\n| --- | --- |\n| Sales | 42 |\n\n<script>alert(1)</script>\n",
		);
		writeFileSync(
			path.join(wsRoot, "sales.csv"),
			'Product,Units,Revenue\nApples,2,"1,200"\nBananas,10,500\nCherries,5,800\n',
		);
		writeFileSync(path.join(wsRoot, "huge.md"), Buffer.alloc(520 * 1024, 0x61));
		writeFileSync(path.join(wsRoot, "temp.txt"), "temporary file");

		const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie);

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
		assert.match(report, /s4=true/);

		// Verify file was deleted from disk
		assert.equal(existsSync(path.join(wsRoot, "temp.txt")), false);

		// Mobile 390px viewport with CSV table open inside LibraryDocModal: zero horizontal overflow
		const mobileStdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/?mode=mobile`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000", "--window-size=390,844"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const mobileReport = mobileStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`mobileReport: ${mobileReport}`);
		assert.doesNotMatch(mobileReport, /ERROR=/);
		assert.match(mobileReport, /mobile=true/);
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
