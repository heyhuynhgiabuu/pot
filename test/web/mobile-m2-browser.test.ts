// Mounted-DOM verification of PR M2 in real headless Chrome at 390px (plus 1280px desktop order check) with the real app.css:
// BrowserPane mobile top/bottom bars + touch pointer drag/tap/cancel/synthetic-click guard + login keyboard bar +
// viewport-resize freeze + focused kb unmount unfreeze + More popover dismiss/position,
// NeedsYouCard bottom sheet + sticky safe-area footer + full P0-6 URL + Snooze menu bounds + horizontal swipe ignoring <pre>
// + desktop action order, and 2-row Live Voice dock geometry with resumePlayback + error.
// Skipped when Chrome is not installed.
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
let currentStatus;

class FakeEventSource {
	addEventListener(type, fn) {
		if (type === "frame") {
			setTimeout(() => fn({ data: JSON.stringify({ seq: 1, width: 390, height: 700 }) }), 0);
		}
	}
	removeEventListener() {}
	close() {}
}
window.EventSource = FakeEventSource;
window.fetch = async (url, init) => {
	const u = String(url);
	if (u.endsWith("/browser/viewport")) {
		viewportPosts += 1;
		return Response.json(currentStatus);
	}
	if (u.endsWith("/browser/control")) {
		const body = JSON.parse(init?.body ?? "{}");
		currentStatus = { ...currentStatus, control: Boolean(body.enabled), handoff: undefined };
		return Response.json(currentStatus);
	}
	if (u.endsWith("/browser/input")) {
		sentInputs.push(JSON.parse(init?.body ?? "{}"));
		return Response.json({ ok: true });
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
currentStatus = activeStatus;

const items = [
	{
		kind: "approval",
		room: true,
		approval: {
			id: "a1",
			bot: "pi",
			conversation: 1,
			kind: "web",
			status: "pending",
			origin: "bot",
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
			kind: "computer",
			status: "pending",
			origin: "chat",
			title: "Run echo hello",
			host: "computer",
			method: "bash",
			pathPreview: "echo hello-from-computer-card",
			rule: "ask before running commands",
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
const dispatchPointer = (el, type, id, x, y) => {
	const ev = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, pointerType: "touch", clientX: x, clientY: y });
	el.dispatchEvent(ev);
};

const isDesktop = new URLSearchParams(window.location.search).get("view") === "desktop";

let step = "init";
void (async () => {
	try {
		const rootEl = document.querySelector("#root");
		const appRoot = createRoot(rootEl);

		if (isDesktop) {
			step = "desktop-sheet-order";
			flushSync(() =>
				appRoot.render(
					createElement(
						PrimaryContext.Provider,
						{ value: "pi" },
						createElement(
							AvatarsContext.Provider,
							{ value: new Map() },
							createElement(NeedsYouCard, {
								item: items[1],
								position: { index: 1, total: 2 },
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
								onNavigate: noop,
								onClose: noop,
							}),
						),
					),
				),
			);
			await wait(() => document.querySelector("dialog.needs-you-dialog[open]") !== null);
			const actionsTop = document.querySelector(".needs-you-actions").getBoundingClientRect().top;
			const safeTop = document.querySelector(".approval-safe").getBoundingClientRect().top;
			const replyTop = document.querySelector(".needs-you-reply").getBoundingClientRect().top;
			note("desktopOrder=" + (actionsTop < safeTop && safeTop < replyTop));
			note("desktopDetail=" + JSON.stringify({ actionsTop: Math.round(actionsTop), safeTop: Math.round(safeTop), replyTop: Math.round(replyTop) }));
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// 1. BrowserPane mobile chrome, touch pointer drag/tap/cancel/click guard, login keyboard bar, freeze + focused unmount unfreeze.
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
		await wait(() => document.querySelector(".browser-kb-bar") !== null && document.querySelector(".browser-frame")?.complete);
		const mobileBar = document.querySelector(".browser-mobile-bar");
		const desktopActions = document.querySelector(".browser-bar-actions");
		const mobileBarShown = getComputedStyle(mobileBar).display === "flex";
		const desktopBarHidden = getComputedStyle(desktopActions).display === "none";
		const mobileBtns44 = [...mobileBar.querySelectorAll("button")].every((b) => b.getBoundingClientRect().height >= 43.5);
		const kbInput = document.querySelector(".browser-kb-input");
		const kbFont16 = Number.parseFloat(getComputedStyle(kbInput).fontSize) >= 16;
		const kbControls44 = [kbInput, ...document.querySelectorAll(".browser-kb-key"), document.querySelector(".browser-url-form")].every((el) => el.getBoundingClientRect().height >= 43.5);

		// Touch pointer checks on .browser-stage: tap + mapped coords + synthetic click guard + drag wheel (positive deltaY) + cancel.
		const stage = document.querySelector(".browser-stage");
		const sr = stage.getBoundingClientRect();
		const cx = Math.round(sr.left + sr.width / 2);
		const cy = Math.round(sr.top + sr.height / 2);
		dispatchPointer(stage, "pointerdown", 10, cx, cy);
		dispatchPointer(stage, "pointerup", 10, cx + 2, cy + 2);
		stage.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: cx + 2, clientY: cy + 2 }));
		dispatchPointer(stage, "pointerdown", 11, cx, cy + 40);
		dispatchPointer(stage, "pointermove", 11, cx, cy - 10);
		dispatchPointer(stage, "pointerup", 11, cx, cy - 10);
		dispatchPointer(stage, "pointerdown", 12, cx, cy);
		dispatchPointer(stage, "pointercancel", 12, cx, cy);
		dispatchPointer(stage, "pointerup", 12, cx, cy);
		await new Promise((r) => setTimeout(r, 40));
		const clickInputs = sentInputs.filter((i) => i.kind === "click");
		const touchClicks = clickInputs.length;
		const mappedCoordsOk = touchClicks === 1 && clickInputs[0].x >= 100 && clickInputs[0].x <= 290 && clickInputs[0].y >= 200 && clickInputs[0].y <= 500;
		const touchWheels = sentInputs.filter((i) => i.kind === "wheel" && i.deltaY > 0).length;
		const touchOk = touchClicks === 1 && mappedCoordsOk && touchWheels === 1;

		// Viewport freeze while kb bar is focused, AND mid-touch interactive transition must cancel activeId instead of wedging touch.
		await new Promise((r) => setTimeout(r, 50));
		const beforeFreeze = viewportPosts;
		const pane = document.querySelector(".browser-pane");
		pane.style.height = "460px";
		kbInput.focus();
		window.dispatchEvent(new Event("resize"));
		await new Promise((r) => setTimeout(r, 240));
		const frozenHeld = viewportPosts === beforeFreeze;

		dispatchPointer(stage, "pointerdown", 13, cx, cy);
		document.querySelector(".browser-ctrl-btn").click();
		await wait(() => document.querySelector(".browser-kb-bar") === null);
		await wait(() => viewportPosts > beforeFreeze, 40);
		const resynced = viewportPosts > beforeFreeze;
		pane.style.height = "";

		// Re-take control and ensure touch still works after the interrupted touch gesture.
		document.querySelector(".browser-ctrl-btn").click();
		await wait(() => document.querySelector(".browser-ctrl-btn")?.getAttribute("aria-pressed") === "true");
		await wait(() => document.querySelector(".browser-stage.interactive") !== null);
		const clicksBeforeReTap = sentInputs.filter((i) => i.kind === "click").length;
		dispatchPointer(stage, "pointerdown", 14, cx, cy);
		dispatchPointer(stage, "pointerup", 14, cx, cy);
		await new Promise((r) => setTimeout(r, 30));
		const touchRecoveredAfterFlip = sentInputs.filter((i) => i.kind === "click").length === clicksBeforeReTap + 1;

		// More popover is position: absolute inside .browser-pane, closes on outside pointerdown & Escape, and Escape returns focus.
		const moreBtn = document.querySelector('.browser-mobile-bar [aria-label="More browser actions"]');
		moreBtn.click();
		const moreOk = await wait(() => document.querySelector(".browser-more-popover") !== null);
		const moreEl = document.querySelector(".browser-more-popover");
		const morePos = getComputedStyle(moreEl).position;
		const paneRect = pane.getBoundingClientRect();
		const moreRect = moreEl.getBoundingClientRect();
		const moreInBounds = moreRect.left >= paneRect.left && moreRect.right <= paneRect.right + 0.5;
		document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		const moreOutsideClosed = await wait(() => document.querySelector(".browser-more-popover") === null);
		moreBtn.click();
		await wait(() => document.querySelector(".browser-more-popover") !== null);
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		const moreEscClosed = await wait(() => document.querySelector(".browser-more-popover") === null);
		const moreFocusReturned = document.activeElement === moreBtn;

		note("browser=" + (mobileBarShown && desktopBarHidden && mobileBtns44 && kbFont16 && kbControls44 && touchOk && frozenHeld && resynced && touchRecoveredAfterFlip && moreOk && morePos === "absolute" && moreInBounds && moreOutsideClosed && moreEscClosed && moreFocusReturned));
		note("browserDetail=" + JSON.stringify({ mobileBarShown, desktopBarHidden, mobileBtns44, kbFont16, kbControls44, touchClicks, mappedCoordsOk, touchWheels, frozenHeld, resynced, touchRecoveredAfterFlip, moreOk, morePos, moreInBounds, moreOutsideClosed, moreEscClosed, moreFocusReturned }));

		// 2. NeedsYouCard bottom sheet + full P0-6 URL + Snooze bounds on room card + swipe navigation ignoring <pre>.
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

		// Open Snooze menu on room card and confirm it stays inside the sheet width.
		[...sheet.querySelectorAll("button")].find((b) => b.textContent === "Snooze").click();
		const snoozeOpen = await wait(() => sheet.querySelector(".needs-you-snooze-menu") !== null);
		const snoozeRect = snoozeOpen ? sheet.querySelector(".needs-you-snooze-menu").getBoundingClientRect() : null;
		const snoozeInBounds = snoozeRect !== null && snoozeRect.left >= sheetRect.left && snoozeRect.right <= sheetRect.right + 0.5;

		// Swipe left on sheet header/who moves to 2/2 (computer card with <pre>).
		const who = sheet.querySelector(".needs-you-who");
		dispatchTouch(who, "touchstart", 280, 120);
		dispatchTouch(who, "touchend", 120, 120);
		const swipedTo2 = await wait(() => sheet.querySelector(".needs-you-count").textContent === "2/2");

		// On card 2/2, <pre> MUST exist and swiping right inside <pre> MUST be ignored.
		const pre = sheet.querySelector("pre");
		const prePresent = pre !== null;
		if (pre) {
			dispatchTouch(pre, "touchstart", 50, 200);
			dispatchTouch(pre, "touchend", 250, 200);
			await new Promise((r) => setTimeout(r, 30));
		}
		const preIgnored = prePresent && sheet.querySelector(".needs-you-count").textContent === "2/2";
		note("sheet=" + (anchoredBottom && fullUrlShown && headBtns44 && footBtns44 && snoozeInBounds && prePresent && preIgnored && swipedTo2));
		note("sheetDetail=" + JSON.stringify({ anchoredBottom, fullUrlShown, headBtns44, footBtns44, snoozeInBounds, prePresent, preIgnored, swipedTo2, bottom: Math.round(sheetRect.bottom), ih: window.innerHeight, snoozeR: snoozeRect ? Math.round(snoozeRect.right) : -1 }));

		// 3. 2-row Live Voice dock geometry WITH resumePlayback chip and error line.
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
							createElement("p", { className: "voice-live-error" }, "Microphone lost briefly"),
						),
						createElement(
							"div",
							{ className: "voice-live-actions" },
							createElement("button", { type: "button", className: "ghost voice-live-chip voice-live-resume" }, "Tap to enable audio"),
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
		const dockRect = document.querySelector(".voice-live-dock").getBoundingClientRect();
		const dockHead = document.querySelector(".voice-live-head").getBoundingClientRect();
		const dockEnd = document.querySelector("button.voice-live-end").getBoundingClientRect();
		const dockCap = document.querySelector(".voice-live-caption").getBoundingClientRect();
		const dockMute = document.querySelector("button.voice-live-mute").getBoundingClientRect();
		const dockChip = document.querySelector(".voice-live-secondary button.voice-live-chip").getBoundingClientRect();
		const dockResume = document.querySelector("button.voice-live-resume").getBoundingClientRect();
		const dockError = document.querySelector(".voice-live-error").getBoundingClientRect();
		const twoRows = dockCap.top >= dockHead.bottom - 2 && dockMute.top >= dockEnd.bottom - 2;
		const headUncrushed = dockHead.width >= 120 && dockCap.width >= 150;
		const stackedExtra = dockError.top >= dockCap.bottom - 2 && dockResume.top >= dockError.bottom - 2;
		const dockBtns44 = dockEnd.height >= 43.5 && dockMute.height >= 43.5 && dockChip.height >= 43.5 && dockResume.height >= 43.5;
		const dockNoOverflow = dockRect.right <= window.innerWidth + 0.5;
		note("voiceDock=" + (twoRows && headUncrushed && stackedExtra && dockBtns44 && dockNoOverflow));
		note("voiceDetail=" + JSON.stringify({ twoRows, headUncrushed, stackedExtra, dockBtns44, dockNoOverflow, headW: Math.round(dockHead.width), capW: Math.round(dockCap.width) }));

		document.body.dataset.report = out.join(" | ");
	} catch (err) {
		document.body.dataset.report = "ERROR[" + step + "]=" + String((err && err.stack) || err);
	}
})();
`;

test("PR M2 BrowserPane mobile bars + touch + keyboard freeze/unfreeze, NeedsYouCard bottom sheet + snooze + desktop order, and 2-row Voice dock (browser E2E)", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (!chrome) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-bot-m2-e2e-"));
	let appCss = "";
	const server = http.createServer((req, res) => {
		const url = (req.url ?? "/").split("?")[0] ?? "/";
		if (url.includes("/browser/frame/")) {
			res.writeHead(200, { "Content-Type": "image/svg+xml" });
			res.end('<svg xmlns="http://www.w3.org/2000/svg" width="390" height="700"/>');
			return;
		}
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

		const mobileStdout = await dumpDom({
			chrome,
			url: `${baseUrl}/mobile.html`,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--window-size=900,900", "--virtual-time-budget=12000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const mobileReport = mobileStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`mobile: ${mobileReport}`);
		assert.doesNotMatch(mobileReport, /ERROR\[/);
		assert.match(mobileReport, /browser=true/);
		assert.match(mobileReport, /sheet=true/);
		assert.match(mobileReport, /voiceDock=true/);

		const desktopStdout = await dumpDom({
			chrome,
			url: `${baseUrl}/?view=desktop`,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--window-size=1280,800", "--virtual-time-budget=10000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const desktopReport = desktopStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`desktop: ${desktopReport}`);
		assert.doesNotMatch(desktopReport, /ERROR\[/);
		assert.match(desktopReport, /desktopOrder=true/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		removeTempDir(dir);
	}
});
