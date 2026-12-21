// Real-browser E2E test for LibraryWidgetModal: sandbox="allow-scripts" iframe, opaque origin isolation, Source toggle, Light & Dark.
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { startWebServer, type WebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { WIDGET_CSP } from "../../src/web/library-api.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { signIn } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { LibraryWidgetModal } from "./web/src/LibraryWidgetModal.tsx";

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
	[...document.querySelectorAll(".library-widget-modal button")].find(
		(el) => el.textContent?.trim() === text,
	);

function Harness() {
	const [open, setOpen] = useState(true);
	if (!open) return createElement("div", { id: "closed" }, "Closed");
	return createElement(LibraryWidgetModal, {
		slug: "pi",
		file: { path: "widgets/demo.html", size: 200, mtime: Date.now() },
		onClose: () => setOpen(false),
	});
}

void (async () => {
	try {
		const appRoot = createRoot(document.querySelector("#root"));
		flushSync(() => appRoot.render(createElement(Harness)));

		const iframe = await wait(() => document.querySelector("iframe.library-widget-frame") !== null)
			? document.querySelector("iframe.library-widget-frame")
			: null;
		let iframeLoaded = false;
		if (iframe) {
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, 1500);
				iframe.addEventListener(
					"load",
					() => {
						iframeLoaded = true;
						clearTimeout(timer);
						setTimeout(resolve, 150);
					},
					{ once: true },
				);
			});
		}
		const darkBg = getComputedStyle(document.querySelector(".library-widget-modal")).backgroundColor;
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(document.querySelector(".library-widget-modal")).backgroundColor;
		const themeSwitchOk = darkBg !== lightBg;
		document.documentElement.dataset.theme = "dark";

		// Verify sandbox attribute and opaque-origin isolation from parent
		const sandboxAttr = iframe?.getAttribute("sandbox");
		const referrerAttr = iframe?.getAttribute("referrerpolicy");
		const srcAttr = iframe?.getAttribute("src") ?? "";
		let crossOriginBlocked = false;
		try {
			const doc = iframe?.contentDocument;
			crossOriginBlocked = doc === null;
		} catch {
			crossOriginBlocked = true;
		}

		// Switch to Source view and confirm plain-text HTML without executing script
		btnByText("Source")?.click();
		const sourceOk = await wait(() => {
			const pre = document.querySelector(".library-widget-source code");
			return Boolean(pre && pre.textContent?.includes("<h1>Widget</h1>") && pre.querySelector("h1") === null);
		});

		const checks = {
			themeSwitchOk,
			hasIframe: iframe !== null,
			iframeLoaded,
			sandboxOk: sandboxAttr === "allow-scripts",
			referrerOk: referrerAttr === "no-referrer",
			srcOk: srcAttr.includes("/api/bots/pi/library/widget?path=widgets%2Fdemo.html"),
			crossOriginBlocked,
			sourceOk,
		};
		note("ok=" + Object.values(checks).every(Boolean) + " checks=" + JSON.stringify(checks));
	} catch (err) {
		note("ERROR=" + (err instanceof Error ? err.message : String(err)));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

type RecordedExchange = {
	url: string;
	method: string;
	status: number;
	csp: string | undefined;
	xfo: string | undefined;
};

async function startAuthProxy(
	targetPort: number,
	cookie: string,
): Promise<{
	port: number;
	requests: { method: string; url: string }[];
	exchanges: RecordedExchange[];
	close: () => Promise<void>;
}> {
	const requests: { method: string; url: string }[] = [];
	const exchanges: RecordedExchange[] = [];
	const proxy = http.createServer((req, res) => {
		requests.push({ method: req.method ?? "", url: req.url ?? "" });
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
				const csp = upRes.headers["content-security-policy"];
				const xfo = upRes.headers["x-frame-options"];
				exchanges.push({
					url: req.url ?? "",
					method: req.method ?? "",
					status: upRes.statusCode ?? 0,
					csp: typeof csp === "string" ? csp : undefined,
					xfo: typeof xfo === "string" ? xfo : undefined,
				});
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
		requests,
		exchanges,
		close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
	};
}

test("LibraryWidgetModal (browser E2E): opaque-origin sandbox iframe, Source view, Light & Dark", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pot-widget-browser-"));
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
			'<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Widget E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		bot = await openFauxBot(dataDir);
		const widgetPath = path.join(bot.workspaceFor("pi"), "widgets", "demo.html");
		mkdirSync(path.dirname(widgetPath), { recursive: true });
		writeFileSync(
			widgetPath,
			'<!doctype html><html><body><h1>Widget</h1><script>fetch("/api/bots").catch(() => {});</script></body></html>',
			"utf8",
		);

		const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie);

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /ok=true/);
		const widgetReq = proxy.exchanges.find(
			(ex) =>
				ex.method === "GET" && ex.url === "/api/bots/pi/library/widget?path=widgets%2Fdemo.html",
		);
		assert.ok(widgetReq, "expected proxy to serve widget request");
		assert.equal(widgetReq.status, 200);
		assert.equal(widgetReq.csp, WIDGET_CSP);
		assert.equal(widgetReq.xfo, "SAMEORIGIN");
		assert.equal(
			proxy.requests.some((req) => req.url === "/api/bots"),
			false,
			"sandboxed widget fetch('/api/bots') must be blocked by connect-src 'none'",
		);
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
