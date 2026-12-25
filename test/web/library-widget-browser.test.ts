// Real-browser E2E test for LibraryWidgetModal: sandbox="allow-scripts" iframe, window.pi bridge, Source toggle, Light & Dark.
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
const sentMessages = [];
const wait = async (predicate, maxTicks = 200) => {
	for (let i = 0; i < maxTicks; i++) {
		if (predicate()) return true;
		await fetch("/__tick");
	}
	return Boolean(predicate());
};
const btnByText = (text) =>
	[...document.querySelectorAll(".library-widget-modal button")].find(
		(el) => el.textContent?.trim() === text,
	);

let savedCount = 0;

function Harness() {
	const [open, setOpen] = useState(true);
	if (!open) return createElement("div", { id: "closed" }, "Closed");
	return createElement(LibraryWidgetModal, {
		slug: "pi",
		botName: "Pot",
		file: { path: "widgets/demo.html", size: 600, mtime: Date.now() },
		onClose: () => setOpen(false),
		onSaved: () => {
			savedCount++;
			document.body.dataset.savedCount = String(savedCount);
		},
		onSendComments: async (text, requestId) => {
			sentMessages.push({ text, requestId });
		},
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
				const timer = setTimeout(resolve, 2500);
				iframe.addEventListener(
					"load",
					() => {
						iframeLoaded = true;
						clearTimeout(timer);
						resolve();
					},
					{ once: true },
				);
			});
		}

		// Wait for widget confirmation banner (proves bridge loaded, saved concurrently, detected error, and asked to send)
		const hasSendBanner = await wait(() => document.querySelector(".library-widget-send-banner") !== null, 200);
		const sendText = document.querySelector(".library-widget-send-banner .library-widget-banner-text")?.textContent ?? "";
		const noAutoSend = sentMessages.length === 0;

		// Simulate an external edit on disk only after the send banner is up, so the next save hits 409 conflict
		let bumpOk = false;
		if (hasSendBanner) {
			const bumpRes = await fetch("/__bump");
			bumpOk = bumpRes.ok;
		}

		// Approve sending the first widget message
		btnByText("Send to Pot")?.click();
		const sendCleared = await wait(
			() => document.querySelector(".library-widget-send-banner .library-widget-banner-text")?.textContent !== "Hello <Pot>",
			60,
		);
		const sendXmlOk =
			sentMessages.length === 1 &&
			sentMessages[0].text.includes('<widget-message path="widgets/demo.html">Hello &lt;Pot&gt;</widget-message>');

		// Wait for the second confirmation banner ("cancel me") and dismiss it (must NOT send)
		const hasDismissBanner = await wait(
			() => document.querySelector(".library-widget-send-banner .library-widget-banner-text")?.textContent === "cancel me",
			100,
		);
		[...document.querySelectorAll(".library-widget-send-banner button")]
			.find((el) => el.textContent?.trim() === "Dismiss")
			?.click();
		const dismissCleared = await wait(() => document.querySelector(".library-widget-send-banner") === null, 60);
		const dismissNoSend = sentMessages.length === 1;

		// Wait for runtime error banner and click "Ask Pot to fix"
		const hasErrorBanner = await wait(() => document.querySelector(".library-widget-banner-error") !== null, 80);
		btnByText("Ask Pot to fix")?.click();
		const errorCleared = await wait(() => document.querySelector(".library-widget-banner-error") === null, 60);
		const errorXmlOk =
			sentMessages.length === 2 &&
			sentMessages[1].text.includes('<widget-error path="widgets/demo.html">') &&
			sentMessages[1].text.includes("boom &lt;script&gt;");

		// Wait until the widget persists its final post-dismiss state (no virtual-time blind sleep)
		await wait(() => savedCount >= 5, 100);

		const darkBg = getComputedStyle(document.querySelector(".library-widget-modal")).backgroundColor;
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(document.querySelector(".library-widget-modal")).backgroundColor;
		const themeSwitchOk = darkBg !== lightBg;
		document.documentElement.dataset.theme = "dark";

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
			srcOk: srcAttr.includes("/api/bots/pi/library/widget?path=widgets%2Fdemo.html&bridge=1"),
			crossOriginBlocked,
			savedCountOk: savedCount >= 4,
			bumpOk,
			hasSendBanner,
			sendTextOk: sendText === "Hello <Pot>",
			noAutoSend,
			sendCleared,
			sendXmlOk,
			hasDismissBanner,
			dismissCleared,
			dismissNoSend,
			hasErrorBanner,
			errorCleared,
			errorXmlOk,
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
	onSidecarExternalWrite?: () => void,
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
		if (req.url === "/__tick") {
			setTimeout(() => {
				res.writeHead(200);
				res.end("ok");
			}, 15);
			return;
		}
		if (req.url === "/__bump" && onSidecarExternalWrite) {
			onSidecarExternalWrite();
			res.writeHead(200);
			res.end("ok");
			return;
		}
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

test("LibraryWidgetModal (browser E2E): opaque-origin sandbox iframe, window.pi bridge, Source view, Light & Dark", async (t) => {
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
		const sidecarPath = path.join(bot.workspaceFor("pi"), "widgets", "demo.json");
		mkdirSync(path.dirname(widgetPath), { recursive: true });
		writeFileSync(
			widgetPath,
			`<!doctype html><html><body><h1>Widget</h1><script>
fetch("/api/bots").catch(() => {});
(async () => {
	const init = await window.pi.load();
	if (document.compatMode !== "CSS1Compat" || !Object.isFrozen(window.pi) || window.pi.version !== 1 || init !== null) {
		throw new Error("bad-init");
	}
	await Promise.all([
		window.pi.save({ count: 1 }),
		window.pi.save({ count: 2 }),
		window.pi.save({ count: 3 }),
	]);
	const after = await window.pi.load();
	if (!after || after.count !== 3) throw new Error("bad-save:" + JSON.stringify(after));
	setTimeout(() => { throw new Error("boom <script>"); }, 0);
	const sent = await window.pi.send("Hello <Pot>");
	if (sent !== true) throw new Error("send-not-true");
	let conflictMsg = "";
	try { await window.pi.save({ count: 99 }); } catch (e) { conflictMsg = e.message; }
	if (conflictMsg !== "conflict") throw new Error("expected-conflict:" + conflictMsg);
	const reloaded = await window.pi.load();
	if (!reloaded || reloaded.count !== 50) throw new Error("bad-reload");
	await window.pi.save({ count: 51, recovered: true });
	let dismissMsg = "";
	try { await window.pi.send("cancel me"); } catch (e) { dismissMsg = e.message; }
	if (dismissMsg !== "dismissed") throw new Error("expected-dismissed:" + dismissMsg);
	await window.pi.save({ count: 52, dismissed: true });
})().catch((err) => { throw err; });
</script></body></html>`,
			"utf8",
		);

		const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie, () => {
			writeFileSync(sidecarPath, '{"count":50}\n', "utf8");
		});

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=25000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /ok=true/);
		const widgetReq = proxy.exchanges.find(
			(ex) =>
				ex.method === "GET" &&
				ex.url === "/api/bots/pi/library/widget?path=widgets%2Fdemo.html&bridge=1",
		);
		assert.ok(widgetReq, "expected proxy to serve bridged widget request");
		assert.equal(widgetReq.status, 200);
		assert.equal(widgetReq.csp, WIDGET_CSP);
		assert.equal(widgetReq.xfo, "SAMEORIGIN");
		assert.equal(
			proxy.requests.some((req) => req.url === "/api/bots"),
			false,
			"sandboxed widget fetch('/api/bots') must be blocked by connect-src 'none'",
		);
		assert.equal(readFileSync(sidecarPath, "utf8"), '{"count":52,"dismissed":true}\n');
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
