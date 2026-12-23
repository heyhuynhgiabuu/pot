// Mounted-DOM verification of PR M2 in real headless Chrome at 390px with the real app.css:
// BrowserPane mobile top/bottom bars + touch drag/tap/cancel + login handoff keyboard bar + viewport-resize freeze/re-sync,
// NeedsYouCard bottom sheet + sticky safe-area footer + full P0-6 URL + horizontal swipe ignoring <pre>,
// and 2-row Live Voice dock geometry. Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrowserPane } from "./web/src/BrowserPane.tsx";
import { NeedsYouCard } from "./web/src/NeedsYouCard.tsx";
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";

const noop = () => {};
const out = [];
const note = (v) => out.push(v);
const wait = async (pred, tries = 100) => {
	for (let i = 0; i < tries; i++) {
		if (pred()) return true;
		await new Promise((r) => setTimeout(r, 20));
	}
	return false;
};

const sentInputs = [];
let viewportPosts = 0;

class FakeEventSource {
	addEventListener() {}
	removeEventListener() {}
	close() {}
}
window.EventSource = FakeEventSource;
window.fetch = async (url, init) => {
	const u = String(url);
	if (u.endsWith("/browser/viewport")) {
		viewportPosts += 1;
		return Response.json(activeStatus);
	}
	if (u.endsWith("/browser/input")) {
		sentInputs.push(JSON.parse(init?.body ?? "{}"));
		return Response.json({ ok: true });
	}
	if (u.includes("/api/voice/status")) {
		return Response.json({
			available: false,
			live: {
				available: true,
				chosen: true,
				provider: "google",
				activeProvider: "google",
				providers: { openai: false, google: true },
				voice: "Puck",
				voicesByBot: {},
			},
		});
	}
	return Response.json({});
};

const activeStatus = {
	active: true,
	url: "https://example.com/login",
	host: "example.com",
	title: "Login",
	tabCount: 1,
	width: 390,
	height: 700,
	control: true,
	canGoBack: true,
	canGoForward: false,
	handoff: { reason: "login", message: "Sign in to continue", at: 1234 },
	downloads: [],
};

const items = [
	{
		kind: "approval",
		approval: {
			id: "a1",
			bot: "pi",
			conversation: 1,
			kind: "web",
			status: "pending",
			origin: "chat",
			title: "Open example.com",
			host: "example.com",
			method: "GET",
			pathPreview: "https://example.com/secret?token=visible-full-url",
			rule: "ask on new hosts",
			createdAt: 1000,
		},
	},
	{
		kind: "approval",
		approval: {
			id: "a2",
			bot: "pi",
			conversation: 1,
			kind: "web",
			status: "pending",
			origin: "chat",
			title: "Open second.example",
			host: "second.example",
			method: "GET",
			pathPreview: "https://second.example/path",
			rule: "ask on new hosts",
			createdAt: 1001,
		},
	},
];

const bots = [{ slug: "pi", name: "Pot", primary: true, pinned: false, hidden: false, busy: false, failed: false, lastActivityAt: 1000, hosts: [], hostsSource: "bot", sandboxed: true, pinnedAt: null, nextRun: null, role: "" }];

const dispatchTouch = (el, type, x, y) => {
	const t = { clientX: x, clientY: y, identifier: 1, target: el };
	const ev = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [t] });
	Object.defineProperty(ev, "changedTouches", { value: [t] });
	el.dispatchEvent(ev);
};

let step = "init";
void (async () => {
	try {
		const rootEl = document.querySelector("#root");
		const appRoot = createRoot(rootEl);

		// 1. BrowserPane mobile chrome, touch drag/tap, login keyboard bar, and viewport-resize freeze.
		step = "browser";
		flushSync(() =>
			appRoot.render(
				createElement(BrowserPane, {
					slug: "pi",
					botName: "Pot",
					initialStatus: activeStatus,
					onUnauthorized: noop,
					onClose: noop,
				}),
			),
		);
		await wait(() => document.querySelector(".browser-kb-bar") !== null);
		const mobileBar = document.querySelector(".browser-mobile-bar");
		const desktopActions = document.querySelector(".browser-bar-actions");
		const mobileBarShown = getComputedStyle(mobileBar).display === "flex";
		const desktopBarHidden = getComputedStyle(desktopActions).display === "none";
		const mobileBtns44 = [...mobileBar.querySelectorAll("button")].every((b) => b.getBoundingClientRect().height >= 43.5);
		const kbInput = document.querySelector(".browser-kb-input");
		const kbFont16 = Number.parseFloat(getComputedStyle(kbInput).fontSize) >= 16;

		// Viewport freeze: resize stage while kb bar is open must NOT post /browser/viewport, then closing re-syncs.
		await new Promise((r) => setTimeout(r, 50));
		const beforeFreeze = viewportPosts;
		const pane = document.querySelector(".browser-pane");
		pane.style.height = "460px";
		window.dispatchEvent(new Event("resize"));
		await new Promise((r) => setTimeout(r, 240));
		const frozenHeld = viewportPosts === beforeFreeze;

		// Close keyboard bar -> re-sync fires once with the changed stage height.
		document.querySelector('[aria-label="Close keyboard bar"]').click();
		await wait(() => document.querySelector(".browser-kb-bar") === null);
		await wait(() => viewportPosts > beforeFreeze, 40);
		const resynced = viewportPosts > beforeFreeze;
		pane.style.height = "";

		// More popover toggles cleanly.
		document.querySelector('.browser-mobile-bar [aria-label="More browser actions"]').click();
		const moreOk = await wait(() => document.querySelector(".browser-more-popover") !== null);
		note("browser=" + (mobileBarShown && desktopBarHidden && mobileBtns44 && kbFont16 && frozenHeld && resynced && moreOk));
		note("browserDetail=" + JSON.stringify({ mobileBarShown, desktopBarHidden, mobileBtns44, kbFont16, frozenHeld, resynced, moreOk }));

		// 2. NeedsYouCard bottom sheet + full P0-6 URL + swipe navigation ignoring <pre>.
		step = "needs-you";
		function SheetHarness() {
			const [idx, setIdx] = useState(0);
			return createElement(
				PrimaryContext.Provider,
				{ value: "pi" },
				createElement(
					AvatarsContext.Provider,
					{ value: new Map() },
					createElement(NeedsYouCard, {
						item: items[idx],
						position: { index: idx, total: items.length },
						snoozedUntil: undefined,
						bots,
						now: 2000,
						decisions: [],
						sending: new Set(),
						sent: {},
						problems: {},
						onDecide: noop,
						onUndo: noop,
						onSnooze: async () => {},
						onUnsnooze: async () => {},
						onReply: async () => {},
						onOpenChat: noop,
						onNavigate: (d) => setIdx((p) => Math.max(0, Math.min(items.length - 1, p + d))),
						onClose: noop,
					}),
				),
			);
		}
		flushSync(() => appRoot.render(createElement(SheetHarness)));
		await wait(() => document.querySelector("dialog.needs-you-dialog[open]") !== null);
		const sheet = document.querySelector("dialog.needs-you-dialog");
		const sheetRect = sheet.getBoundingClientRect();
		const anchoredBottom = Math.abs(sheetRect.bottom - window.innerHeight) <= 1 && sheetRect.width >= window.innerWidth - 1;
		const fullUrlShown = sheet.textContent.includes("https://example.com/secret?token=visible-full-url");
		const headBtns44 = [...sheet.querySelectorAll(".needs-you-dialog-head button")].every((b) => b.getBoundingClientRect().height >= 43.5);
		const footBtns44 = [...sheet.querySelectorAll(".needs-you-actions button")].every((b) => b.getBoundingClientRect().height >= 43.5);
		// Swipe inside <pre> MUST be ignored.
		const pre = sheet.querySelector("pre");
		if (pre) {
			dispatchTouch(pre, "touchstart", 250, 200);
			dispatchTouch(pre, "touchend", 50, 200);
			await new Promise((r) => setTimeout(r, 30));
		}
		const preIgnored = sheet.querySelector(".needs-you-count").textContent === "1/2";
		// Swipe left on sheet header/who moves to 2/2.
		const who = sheet.querySelector(".needs-you-who");
		dispatchTouch(who, "touchstart", 280, 120);
		dispatchTouch(who, "touchend", 120, 120);
		const swipedTo2 = await wait(() => sheet.querySelector(".needs-you-count").textContent === "2/2");
		note("sheet=" + (anchoredBottom && fullUrlShown && headBtns44 && footBtns44 && preIgnored && swipedTo2));
		note("sheetDetail=" + JSON.stringify({ anchoredBottom, fullUrlShown, headBtns44, footBtns44, preIgnored, swipedTo2, bottom: Math.round(sheetRect.bottom), ih: window.innerHeight }));

		// 3. 2-row Live Voice dock geometry (rendered with real CSS classes matching VoiceLive.tsx).
		step = "voice-dock";
		flushSync(() =>
			appRoot.render(
				createElement(
					"div",
					{ className: "composer-area" },
					createElement(
						"section",
						{ className: "voice-live-dock", "aria-label": "Live voice call" },
						createElement("span", { className: "voice-orb mini tone-indigo listening" }),
						createElement(
							"div",
							{ className: "voice-live-meta" },
							createElement(
								"div",
								{ className: "voice-live-head" },
								createElement("span", { className: "voice-live-status" }, "Listening"),
								createElement("span", { className: "voice-live-timer" }, "0:12"),
							),
							createElement("p", { className: "voice-live-caption" }, "Live caption line on row two"),
						),
						createElement(
							"div",
							{ className: "voice-live-actions" },
							createElement(
								"span",
								{ className: "voice-live-secondary" },
								createElement("button", { type: "button", className: "ghost voice-live-chip" }, "Puck"),
								createElement("button", { type: "button", className: "ghost icon-btn voice-live-mute" }, "M"),
							),
							createElement("button", { type: "button", className: "round voice-live-end" }, "X"),
						),
					),
				),
			),
		);
		await new Promise((r) => setTimeout(r, 30));
		const dockHead = document.querySelector(".voice-live-head").getBoundingClientRect();
		const dockEnd = document.querySelector("button.voice-live-end").getBoundingClientRect();
		const dockCap = document.querySelector(".voice-live-caption").getBoundingClientRect();
		const dockMute = document.querySelector("button.voice-live-mute").getBoundingClientRect();
		const dockChip = document.querySelector("button.voice-live-chip").getBoundingClientRect();
		const twoRows = dockCap.top >= dockHead.bottom - 2 && dockMute.top >= dockEnd.bottom - 2;
		const dockBtns44 = dockEnd.height >= 43.5 && dockMute.height >= 43.5 && dockChip.height >= 43.5;
		const dockNoOverflow = document.querySelector(".voice-live-dock").getBoundingClientRect().right <= window.innerWidth + 0.5;
		note("voiceDock=" + (twoRows && dockBtns44 && dockNoOverflow));
		note("voiceDetail=" + JSON.stringify({ twoRows, dockBtns44, dockNoOverflow }));

		document.body.dataset.report = out.join(" | ");
	} catch (err) {
		document.body.dataset.report = "ERROR[" + step + "]=" + String((err && err.stack) || err);
	}
})();
`;

test("PR M2 BrowserPane mobile bars + keyboard freeze, NeedsYouCard bottom sheet + swipe, and 2-row Voice dock (browser E2E)", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (!chrome) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-bot-m2-e2e-"));
	let appCss = "";
	const server = http.createServer((req, res) => {
		const url = (req.url ?? "/").split("?")[0] ?? "/";
		if (url === "/app.css") {
			res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
			res.end(appCss);
			return;
		}
		if (url === "/mobile.html") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><title>PR M2 Mobile</title><iframe id="mobile" width="390" height="760" src="/"></iframe><script>const w=setInterval(()=>{const r=document.getElementById("mobile").contentDocument?.body?.dataset.report;if(r){clearInterval(w);document.body.dataset.report=r;}},50);</script>`,
			);
			return;
		}
		if (url === "/") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><title>PR M2</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/fixture.js"></script>`,
			);
			return;
		}
		const target = path.join(dir, path.basename(url));
		try {
			if (path.extname(target) === ".js") {
				res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
				res.end(readFileSync(target));
				return;
			}
		} catch {
			// Fall through.
		}
		res.writeHead(404).end();
	});

	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			splitting: true,
			format: "esm",
			jsx: "automatic",
			outdir: dir,
			entryNames: "fixture",
		});
		await buildUiCss(path.join(dir, "app.css"));
		appCss = readFileSync(path.join(dir, "app.css"), "utf8");

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const stdout = await dumpDom({
			chrome,
			url: `${baseUrl}/mobile.html`,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--window-size=900,900", "--virtual-time-budget=12000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`mobile: ${report}`);
		assert.doesNotMatch(report, /ERROR\[/);
		assert.match(report, /browser=true/);
		assert.match(report, /sheet=true/);
		assert.match(report, /voiceDock=true/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		removeTempDir(dir);
	}
});
