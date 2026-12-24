// Mounted-DOM verification of PR M1 mobile polish in real headless Chrome at 390px with the real app.css:
// useVisualViewport threshold/pinch-zoom/cleanup, centered mobile header with .pill-state visible and .share-btn hidden,
// 2-tier Composer (1:1 with/without ring, RoomChat, .has-draft hiding .live-voice-btn, 44px touch targets),
// ShareMenu mobile openRef positioning below .bot-pill + TemplateDialog close focus return to .bot-pill,
// and jump-to-latest clearing an in-flight "Load older" anchor and restoring focus to .transcript.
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
import { createElement, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { setAppearance } from "./web/src/appearance.ts";
import { Chat } from "./web/src/Chat.tsx";
import { RoomChat } from "./web/src/RoomChat.tsx";
import { useVisualViewport } from "./web/src/useVisualViewport.ts";
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";

const noop = () => {};
const out = [];
const note = (value) => out.push(value);
const wait = async (predicate, tries = 120) => {
	for (let i = 0; i < tries; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const setTextarea = (el, value) => {
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
	setter.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
};

function makeEntries(start, count) {
	const list = [];
	for (let i = 0; i < count; i++) {
		const id = start + i;
		list.push({
			id,
			kind: i % 2 === 0 ? "user" : "assistant",
			text: "Message line " + id + " " + "word ".repeat(24),
			at: 1000 + id * 1000,
			...(i % 2 === 1 ? { toolCalls: [] } : {}),
		});
	}
	return list;
}

const bot = {
	slug: "pi",
	name: "Pot",
	role: "Main assistant",
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "Ready",
	hosts: [],
	hostsSource: "bot",
	sandboxed: true,
	primary: true,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	model: "claude-sonnet-4-5",
};
const room = {
	id: "r1",
	title: "Team Room",
	members: [{ slug: "pi", name: "Pot" }],
	readOnly: false,
	busy: false,
	lastActivityAt: 2000,
	preview: "Hi",
	createdAt: 100,
};

function VvProbe() {
	useVisualViewport();
	return null;
}

const stagedDraft = {
	callId: "c1",
	name: "Pot Copy",
	description: "Test copy",
	instructions: "Help the user.",
	memories: [],
	hash: "h1",
};
const shareReady = {
	draft: stagedDraft,
	published: undefined,
	warnings: [],
	publicUrlConfigured: true,
};

const origFetch = window.fetch;
window.fetch = (url, init) => {
	const u = String(url);
	if (u.includes("/api/bots/pi/context")) {
		return Promise.resolve(
			Response.json({
				contextWindow: 100000,
				tokens: 60000,
				billing: "api",
				spend: {
					monthly: { spent: 1, monthlyUsd: 10, warned: false, reached: false },
					botWeekly: { spent: 0.5, weeklyUsd: 5, warned: false, reached: false },
				},
			}),
		);
	}
	if (u.includes("/api/bots/pi/share/stage")) {
		return Promise.resolve(Response.json(shareReady));
	}
	if (u.includes("/api/bots/pi/share")) {
		return Promise.resolve(Response.json({ ...shareReady, draft: undefined }));
	}
	return origFetch(url, init);
};

let resolveOlder;
let olderCalled = false;

function Harness() {
	const shareOpenRef = useRef(null);
	const [mode, setMode] = useState("bot");
	const [entries, setEntries] = useState(() => makeEntries(100, 30));
	const [nextBefore, setNextBefore] = useState(100);
	const [loadingOlder, setLoadingOlder] = useState(false);
	window.__openShare = () => shareOpenRef.current?.();
	window.__setMode = (next) => flushSync(() => setMode(next));
	const chatHandle = {
		chat: {
			entries,
			live: { busy: false, tools: [] },
			cursor: entries.at(-1)?.id ?? 0,
			needsRefetch: false,
			loaded: true,
			nextBefore,
		},
		status: "live",
		error: undefined,
		loadingOlder,
		loadOlder: () => {
			olderCalled = true;
			setLoadingOlder(true);
			return new Promise((resolve) => {
				resolveOlder = () => {
					flushSync(() => {
						setEntries((prev) => [...makeEntries(60, 20), ...prev]);
						setNextBefore(undefined);
						setLoadingOlder(false);
					});
					resolve();
				};
			});
		},
		refresh: async () => {},
		react: async () => {},
	};
	const roomHandle = {
		log: { entries: [], nextBefore: undefined, cursor: 0, needsRefetch: false, loaded: true },
		status: "live",
		error: undefined,
		loadingOlder: false,
		loadOlder: async () => {},
		refresh: async () => {},
	};
	const avatars = new Map([["pi", { shape: "circle", color: 0 }]]);
	return createElement(
		PrimaryContext.Provider,
		{ value: "pi" },
		createElement(
			AvatarsContext.Provider,
			{ value: avatars },
			createElement(
				"div",
				{ className: "app" },
				createElement(
					"main",
					{ className: "main" },
					createElement(
						"div",
						{ className: "workspace" },
						mode === "room"
							? createElement(RoomChat, {
									room,
									bots: [bot],
									busyOf: () => false,
									handle: roomHandle,
									onUnauthorized: noop,
									onActivity: noop,
								})
							: createElement(Chat, {
									bot,
									bots: [bot],
									handle: chatHandle,
									shareOpenRef,
									onUnauthorized: noop,
									onOpenSites: noop,
								}),
					),
				),
			),
		),
	);
}

void (async () => {
	let step = "init";
	try {
		// 1. useVisualViewport threshold, pinch-zoom guard, and cleanup on unmount.
		step = "vv";
		const listeners = new Map();
		const vvMock = {
			height: 760,
			scale: 1,
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
		};
		const emitVv = (type) => {
			for (const fn of listeners.get(type) ?? []) fn();
		};
		const origVv = Object.getOwnPropertyDescriptor(window, "visualViewport");
		Object.defineProperty(window, "visualViewport", { configurable: true, get: () => vvMock });
		const vvHost = document.createElement("div");
		document.body.append(vvHost);
		const vvRoot = createRoot(vvHost);
		flushSync(() => vvRoot.render(createElement(VvProbe)));
		vvMock.height = 500;
		vvMock.scale = 1;
		emitVv("resize");
		const kbOn = document.documentElement.dataset.kbOpen === "true" && document.documentElement.style.getPropertyValue("--vvh") === "500px";
		vvMock.scale = 1.5;
		emitVv("resize");
		const kbZoomOff = document.documentElement.dataset.kbOpen === undefined && document.documentElement.style.getPropertyValue("--vvh") === "";
		vvMock.scale = 1;
		vvMock.height = 520;
		emitVv("resize");
		flushSync(() => vvRoot.unmount());
		vvHost.remove();
		const kbClean =
			document.documentElement.dataset.kbOpen === undefined &&
			document.documentElement.style.getPropertyValue("--vvh") === "" &&
			(listeners.get("resize")?.size ?? 0) === 0 &&
			(listeners.get("scroll")?.size ?? 0) === 0;
		if (origVv) Object.defineProperty(window, "visualViewport", origVv);
		else delete window.visualViewport;
		note("vv=" + (kbOn && kbZoomOff && kbClean));

		// 2. Mount mobile app with context ring off first, then on.
		step = "mount";
		setAppearance({ contextRing: "off" });
		const rootEl = document.querySelector("#root");
		const appRoot = createRoot(rootEl);
		flushSync(() => appRoot.render(createElement(Harness)));
		await wait(() => document.querySelector(".composer textarea") !== null);

		step = "header";
		const shareBtnEl = document.querySelector(".share-btn");
		if (!shareBtnEl) throw new Error("missing .share-btn");
		const docOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		const shareBtnStyle = getComputedStyle(shareBtnEl);
		const pillStateRect = document.querySelector(".pill-state").getBoundingClientRect();
		const pillRect = document.querySelector(".bot-pill").getBoundingClientRect();
		const pillCenterDelta = Math.abs((pillRect.left + pillRect.right) / 2 - window.innerWidth / 2);
		note("docOverflow=" + docOverflow);
		note("shareHidden=" + (shareBtnStyle.display === "none"));
		note("pillStateVisible=" + (pillStateRect.width > 10));
		note("pillCentered=" + (pillCenterDelta <= 2) + ":" + pillCenterDelta.toFixed(1));

		const checkTwoTier = (label) => {
			step = label;
			const comp = document.querySelector(".composer").getBoundingClientRect();
			const ta = document.querySelector(".composer textarea").getBoundingClientRect();
			const btns = [...document.querySelectorAll(".composer button")].filter(
				(b) => getComputedStyle(b).display !== "none",
			);
			const allBelow = btns.every((b) => ta.bottom <= b.getBoundingClientRect().top + 4);
			const all44 = btns.every((b) => b.getBoundingClientRect().height >= 43.5);
			const fullWidth = ta.width >= comp.width * 0.85;
			note(label + "=" + (allBelow && all44 && fullWidth));
		};
		checkTwoTier("twoTierNoRing");

		step = "draft";
		const taEl = document.querySelector(".composer textarea");
		flushSync(() => setTextarea(taEl, "hello"));
		const hasDraft = document.querySelector(".composer").classList.contains("has-draft");
		const liveBtnEl = document.querySelector(".live-voice-btn");
		if (!liveBtnEl) throw new Error("missing .live-voice-btn");
		const liveHidden = getComputedStyle(liveBtnEl).display === "none";
		flushSync(() => setTextarea(taEl, ""));
		const liveRestored = getComputedStyle(liveBtnEl).display !== "none";
		note("draftHideLive=" + (hasDraft && liveHidden && liveRestored));

		// With context ring visible.
		step = "ring";
		flushSync(() => setAppearance({ contextRing: "on" }));
		await wait(() => document.querySelector(".composer .context-ring-btn") !== null);
		checkTwoTier("twoTierWithRing");

		// RoomChat 2-tier (no +, no live voice).
		step = "room";
		window.__setMode("room");
		await wait(() => document.querySelector(".composer button.composer-plus") === null);
		checkTwoTier("twoTierRoom");
		const voiceRect = document.querySelector(".composer button.voice-btn").getBoundingClientRect();
		const sendRect = document.querySelector(".composer button.send, .composer button.stop").getBoundingClientRect();
		note("roomRightAligned=" + (sendRect.left - voiceRect.right < 20 && sendRect.right > window.innerWidth - 40));

		// Back to 1:1 bot chat for ShareMenu + jump-to-latest checks.
		step = "backToBot";
		window.__setMode("bot");
		await wait(() => document.querySelector(".share-btn") !== null);

		// 3. ShareMenu mobile openRef positioning below .bot-pill + TemplateDialog close focus return to .bot-pill.
		step = "share";
		const pillNow = document.querySelector(".bot-pill").getBoundingClientRect();
		flushSync(() => window.__openShare());
		const menuOk = await wait(() => document.querySelector('[role="menu"]') !== null);
		const menuRect = menuOk ? document.querySelector('[role="menu"]').getBoundingClientRect() : null;
		const menuBelowPill = menuRect !== null && menuRect.top >= pillNow.bottom && menuRect.left >= 0 && menuRect.right <= window.innerWidth;
		note("menuBelowPill=" + menuBelowPill);
		document.querySelector('[role="menuitem"]').click();
		const dialogOk = await wait(() => document.querySelector("dialog.template-dialog[open]") !== null);
		const closeBtn = dialogOk ? [...document.querySelectorAll("dialog.template-dialog button")].find((b) => b.textContent.includes("Close") || b.textContent.includes("Cancel")) : null;
		closeBtn?.click();
		await wait(() => document.querySelector("dialog.template-dialog[open]") === null);
		await new Promise((r) => setTimeout(r, 30));
		const activeClass = document.activeElement?.className ?? "";
		note("shareFocusReturned=" + activeClass.includes("bot-pill") + ":" + activeClass);

		// 4. useChatScroll jump-to-latest cancels in-flight Load older anchor and focuses .transcript.
		step = "jump";
		const scroller = document.querySelector(".transcript");
		scroller.scrollTop = 0;
		scroller.dispatchEvent(new Event("scroll"));
		const jumpAppeared = await wait(() => document.querySelector(".jump-bottom-btn") !== null);
		const olderBtn = document.querySelector("button.older");
		olderBtn.click();
		await wait(() => olderCalled);
		const jumpBtn = document.querySelector(".jump-bottom-btn");
		jumpBtn.focus();
		jumpBtn.click();
		await wait(() => document.querySelector(".jump-bottom-btn") === null);
		const distBefore = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
		const jumpFocusedTranscript = document.activeElement === scroller;
		resolveOlder();
		await new Promise((r) => setTimeout(r, 80));
		const distAfter = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
		note("jumpInFlight=" + (jumpAppeared && distBefore < 40 && distAfter < 40 && jumpFocusedTranscript));
		note("jumpDetail=b:" + Math.round(distBefore) + ",a:" + Math.round(distAfter) + ",focus:" + (document.activeElement?.className ?? ""));

		document.body.dataset.report = out.join(" | ");
	} catch (err) {
		document.body.dataset.report = "ERROR[" + step + "]=" + String(err && err.stack || err);
	}
})();
`;

test("PR M1 mobile viewport, centered header, 2-tier composer, ShareMenu focus, and jump-to-latest (browser E2E)", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (!chrome) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-bot-m1-e2e-"));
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
				`<!doctype html><title>PR M1 Mobile</title><iframe id="mobile" width="390" height="760" src="/"></iframe><script>const w=setInterval(()=>{const r=document.getElementById("mobile").contentDocument?.body?.dataset.report;if(r){clearInterval(w);document.body.dataset.report=r;}},50);</script>`,
			);
			return;
		}
		if (url === "/") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><title>PR M1</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/fixture.js"></script>`,
			);
			return;
		}
		const target = path.join(dir, path.basename(url));
		try {
			const data = path.extname(target) === ".js" ? readFileSync(target) : undefined;
			if (data !== undefined) {
				res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
				res.end(data);
				return;
			}
		} catch {
			// Fall through to 404.
		}
		res.writeHead(404).end();
	});

	let appCss = "";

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
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /vv=true/);
		assert.match(report, /docOverflow=false/);
		assert.match(report, /shareHidden=true/);
		assert.match(report, /pillStateVisible=true/);
		assert.match(report, /pillCentered=true/);
		assert.match(report, /twoTierNoRing=true/);
		assert.match(report, /draftHideLive=true/);
		assert.match(report, /twoTierWithRing=true/);
		assert.match(report, /twoTierRoom=true/);
		assert.match(report, /roomRightAligned=true/);
		assert.match(report, /menuBelowPill=true/);
		assert.match(report, /shareFocusReturned=true/);
		assert.match(report, /jumpInFlight=true/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		removeTempDir(dir);
	}
});
