// Mounted-DOM verification of Pot UI v5 Slice 3 (Context & Quota Indicator) in real headless Chrome:
// 18px radial ring visibility across off/auto/on, hidden in group chats, lazy-loaded disclosure popover
// (no role="menu"), all 3 billing views (plan-quota, plan-usage, api), inline Compact now action,
// Escape focus restoration, outside click dismissal, zero inline style=, and 390px mobile zero horizontal overflow.
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";

const noop = () => {};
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
};
const room = {
	id: "r1",
	title: "Release Room",
	members: [{ slug: "pi", name: "Pot" }],
	readOnly: false,
	busy: false,
	lastActivityAt: 2000,
	preview: "All green",
	createdAt: 100,
};
const chatHandle = {
	chat: { entries: [], live: { busy: false, tools: [] }, cursor: 0, needsRefetch: false, loaded: true, nextBefore: undefined },
	status: "live",
	error: undefined,
	loadingOlder: false,
	loadOlder: async () => {},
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

function Harness() {
	const [mode, setMode] = useState("bot");
	const [reloadKey, setReloadKey] = useState(0);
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
						{ className: "controls" },
						createElement("button", { id: "to-room", type: "button", onClick: () => setMode("room") }, "Room"),
						createElement("button", { id: "to-bot", type: "button", onClick: () => setMode("bot") }, "Bot"),
						createElement("button", { id: "reload-bot", type: "button", onClick: () => setReloadKey((n) => n + 1) }, "Reload"),
					),
					createElement(
						"div",
						{ className: "workspace", key: reloadKey },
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
									onUnauthorized: noop,
									onOpenSites: noop,
								}),
					),
				),
			),
		),
	);
}

const out = [];
const note = (v) => out.push(v);
const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, tries = 40) => {
	for (let i = 0; i < tries; i++) {
		const res = fn();
		if (res) return res;
		await wait(30);
	}
	return null;
};

void (async () => {
	try {
		const isMobile = new URLSearchParams(location.search).get("view") === "mobile" || window.frameElement?.id === "mobile";
		const rootEl = document.querySelector("#root");

		// Start with calm context (25%) and auto mode -> ring hidden at rest.
		window.__setScenario?.("calm");
		setAppearance({ contextRing: "auto" });
		flushSync(() => createRoot(rootEl).render(createElement(Harness)));
		await wait(120);

		if (isMobile) {
			setAppearance({ contextRing: "on" });
			window.__setScenario?.("plan-quota");
			flushSync(() => document.querySelector("#reload-bot").click());
			const btn = await waitFor(() => document.querySelector(".context-ring-btn"));
			if (!btn) throw new Error("mobile ring missing");
			btn.click();
			const pop = await waitFor(() => document.querySelector("#context-quota-popover"));
			if (!pop) throw new Error("mobile popover missing");
			await wait(50);
			const popRect = pop.getBoundingClientRect();
			const docOverflow = document.documentElement.scrollWidth > window.innerWidth;
			note(
				"mobile=vw:" + window.innerWidth +
					",docOverflow:" + docOverflow +
					",popLeft:" + (popRect.left >= -0.5) +
					",popRight:" + (popRect.right <= window.innerWidth + 0.5),
			);
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// 1. Auto mode with calm usage -> ring hidden; switch to "on" -> ring visible (ok).
		const calmAutoHidden = document.querySelector(".context-ring-btn") === null;
		setAppearance({ contextRing: "on" });
		const onBtn = await waitFor(() => document.querySelector(".context-ring-btn"));
		const onLevel = onBtn?.getAttribute("data-level");

		// 2. Switch to "off" even with high context -> ring hidden.
		window.__setScenario?.("plan-quota");
		setAppearance({ contextRing: "off" });
		flushSync(() => document.querySelector("#reload-bot").click());
		await wait(100);
		const offHidden = document.querySelector(".context-ring-btn") === null;

		// 3. Switch back to "auto" with high context (>=50%) & quota (>=70%) -> auto-surfaces with warn/bad level.
		setAppearance({ contextRing: "auto" });
		const autoBtn = await waitFor(() => document.querySelector(".context-ring-btn"));
		const autoLevel = autoBtn?.getAttribute("data-level");
		const hasMenuRole = autoBtn?.getAttribute("aria-haspopup") === "menu";
		const expandedClosed = autoBtn?.getAttribute("aria-expanded");

		// 4. Hidden in group chats even when contextRing is "on".
		setAppearance({ contextRing: "on" });
		flushSync(() => document.querySelector("#to-room").click());
		await wait(80);
		const hiddenInRoom = document.querySelector(".room-chat .context-ring-btn") === null;
		flushSync(() => document.querySelector("#to-bot").click());
		const ring = await waitFor(() => document.querySelector(".context-ring-btn"));

		// 5. Click opens lazy-loaded ContextQuotaPopover (plan-quota view), no role="menu", no inline style=.
		ring.click();
		const pop1 = await waitFor(() => document.querySelector("#context-quota-popover"));
		if (!pop1) throw new Error("plan-quota popover failed to load");
		await wait(60);
		const popText1 = pop1.textContent;
		const popRole = pop1.getAttribute("role");
		const inlineStyles = [...ring.querySelectorAll("*"), ring, ...pop1.querySelectorAll("*"), pop1]
			.filter((el) => el.hasAttribute("style")).length;

		// 6. Click inline Compact now -> posts to /compact, updates context text to completion message.
		const compactBtn = [...pop1.querySelectorAll("button")].find((b) => b.textContent.includes("Compact now"));
		compactBtn.click();
		const compactedStatus = await waitFor(() =>
			pop1.textContent.includes("Summarized. Earlier messages stay in your chat history.") ? "done" : null,
		);

		// 7. Escape closes popover and restores focus to the ring trigger button.
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await wait(60);
		const closedByEsc = document.querySelector("#context-quota-popover") === null;
		const focusReturned = document.activeElement === ring;

		// 8. Verify plan-usage view + outside pointer click dismissal.
		window.__setScenario?.("plan-usage");
		flushSync(() => document.querySelector("#reload-bot").click());
		const ring2 = await waitFor(() => document.querySelector(".context-ring-btn"));
		ring2.click();
		const pop2 = await waitFor(() => document.querySelector("#context-quota-popover"));
		await wait(60);
		const popText2 = pop2.textContent;
		document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		await wait(50);
		const closedByOutside = document.querySelector("#context-quota-popover") === null;

		// 9. Verify api billing view.
		window.__setScenario?.("api");
		flushSync(() => document.querySelector("#reload-bot").click());
		const ring3 = await waitFor(() => document.querySelector(".context-ring-btn"));
		ring3.click();
		const pop3 = await waitFor(() => document.querySelector("#context-quota-popover"));
		await wait(60);
		const popText3 = pop3.textContent;

		note(
			"desktop=" +
				"calmAutoHidden:" + calmAutoHidden +
				",onLevel:" + onLevel +
				",offHidden:" + offHidden +
				",autoLevel:" + autoLevel +
				",hasMenuRole:" + hasMenuRole +
				",expandedClosed:" + expandedClosed +
				",hiddenInRoom:" + hiddenInRoom +
				",popRole:" + String(popRole) +
				",inlineStyles:" + inlineStyles +
				",compact:" + compactedStatus +
				",escClosed:" + closedByEsc +
				",focusReturned:" + focusReturned +
				",outsideClosed:" + closedByOutside +
				",has5h:" + popText1.includes("5-hour limit") +
				",hasWeekly:" + popText1.includes("Weekly limit") +
				",hasPlanUsage:" + (popText2.includes("Included in your plan") && popText2.includes("Limits appear once observed from responses.")) +
				",hasApiSpend:" + (popText3.includes("Bot weekly spend") && popText3.includes("$2.40 of $10.00") && popText3.includes("Workspace monthly spend") && popText3.includes("$12.50 of $50.00")) +
				",hasFooter:" + (popText1.includes("Asleep") && popText1.includes("Usage settings")),
		);
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 500));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Pot UI v5 Slice 3 (browser DOM): 18px ring off/auto/on, hidden in rooms, lazy popover, 3 billing views, compact now, Esc focus, and 390px mobile check", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-pot-s3-dom-"));
	let scenario = "calm";
	let compacted = false;
	const futureReset = Date.now() + 2 * 3_600_000 + 15 * 60_000;

	const contextPayload = () => {
		if (scenario === "calm") {
			return {
				state: "measured",
				tokens: 50_000,
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: 6,
				canCompact: false,
				compacting: false,
				model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
				computerStatus: "asleep",
				billing: "plan",
				planLabel: "Claude Pro/Max",
			};
		}
		if (scenario === "plan-quota") {
			return {
				state: compacted ? "not-measured" : "measured",
				...(compacted ? {} : { tokens: 120_000 }),
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: compacted ? 4 : 18,
				canCompact: !compacted,
				compacting: false,
				model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
				computerStatus: "asleep",
				billing: "plan",
				planLabel: "Claude Pro/Max",
				quota: {
					provider: "anthropic",
					observedAt: Date.now(),
					status: "allowed_warning",
					windows: [
						{ label: "5h", usedPercent: 72, resetAt: futureReset, observedAt: Date.now() },
						{
							label: "weekly",
							usedPercent: 30,
							resetAt: futureReset + 86_400_000,
							observedAt: Date.now(),
						},
					],
				},
			};
		}
		if (scenario === "plan-usage") {
			return {
				state: "measured",
				tokens: 110_000,
				contextWindow: 200_000,
				autoAt: 151_000,
				blockingAt: 183_616,
				messages: 12,
				canCompact: true,
				compacting: false,
				model: { provider: "kimi-coding", modelId: "k2" },
				computerStatus: "awake",
				billing: "plan",
				planLabel: "Kimi Coding",
				planUsage: { tokens: 12_400, calls: 7 },
			};
		}
		return {
			state: "measured",
			tokens: 110_000,
			contextWindow: 200_000,
			autoAt: 151_000,
			blockingAt: 183_616,
			messages: 12,
			canCompact: true,
			compacting: false,
			model: { provider: "openai", modelId: "gpt-5" },
			computerStatus: "none",
			billing: "api",
			providerLabel: "OpenAI",
			spend: {
				botWeekly: {
					weeklyUsd: 10,
					spent: 2.4,
					week: "2026-12-07",
					resetsOn: "2026-12-14",
					warned: false,
					reached: false,
				},
				monthly: {
					monthlyUsd: 50,
					spent: 12.5,
					month: "2026-12",
					resetsOn: "2027-01-01",
					warned: false,
					reached: false,
				},
			},
		};
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname.startsWith("/__scenario/")) {
			scenario = url.pathname.slice("/__scenario/".length);
			compacted = false;
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
			return;
		}
		if (url.pathname === "/api/bots/pi/context" && req.method === "GET") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(contextPayload()));
			return;
		}
		if (url.pathname === "/api/bots/pi/compact" && req.method === "POST") {
			compacted = true;
			res.writeHead(202, { "content-type": "application/json" });
			res.end(JSON.stringify({ status: "done", taskId: "task-1" }));
			return;
		}
		const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
		const full = path.resolve(dir, rel);
		if (!full.startsWith(`${dir}${path.sep}`)) {
			res.writeHead(404);
			res.end();
			return;
		}
		try {
			const body = readFileSync(full);
			const ext = path.extname(full);
			const type =
				ext === ".html"
					? "text/html; charset=utf-8"
					: ext === ".js"
						? "text/javascript; charset=utf-8"
						: ext === ".css"
							? "text/css; charset=utf-8"
							: "application/octet-stream";
			res.writeHead(200, { "content-type": type });
			res.end(body);
		} catch {
			res.writeHead(404);
			res.end();
		}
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
		writeFileSync(
			path.join(dir, "index.html"),
			`<!doctype html><title>Pot Slice 3</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script>window.__setScenario=(name)=>{const x=new XMLHttpRequest();x.open("GET","/__scenario/"+encodeURIComponent(name),false);x.send();};</script><script type="module" src="/fixture.js"></script>`,
		);
		writeFileSync(
			path.join(dir, "mobile.html"),
			`<!doctype html><title>Pot Slice 3 Mobile</title><iframe id="mobile" width="390" height="760" src="/?view=mobile"></iframe><script>const w=setInterval(()=>{const r=document.getElementById("mobile").contentDocument?.body?.dataset.report;if(r){clearInterval(w);document.body.dataset.report=r;}},50);</script>`,
		);

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const desktopStdout = await dumpDom({
			chrome,
			url: `${baseUrl}/?view=desktop`,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--window-size=900,720", "--virtual-time-budget=10000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const desktopReport = desktopStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`desktop: ${desktopReport}`);
		assert.doesNotMatch(desktopReport, /ERROR=/);
		assert.match(desktopReport, /calmAutoHidden:true/);
		assert.match(desktopReport, /onLevel:ok/);
		assert.match(desktopReport, /offHidden:true/);
		assert.match(desktopReport, /autoLevel:warn/);
		assert.match(desktopReport, /hasMenuRole:false/);
		assert.match(desktopReport, /expandedClosed:false/);
		assert.match(desktopReport, /hiddenInRoom:true/);
		assert.match(desktopReport, /popRole:null/);
		assert.match(desktopReport, /inlineStyles:0/);
		assert.match(desktopReport, /compact:done/);
		assert.match(desktopReport, /escClosed:true/);
		assert.match(desktopReport, /focusReturned:true/);
		assert.match(desktopReport, /outsideClosed:true/);
		assert.match(desktopReport, /has5h:true/);
		assert.match(desktopReport, /hasWeekly:true/);
		assert.match(desktopReport, /hasPlanUsage:true/);
		assert.match(desktopReport, /hasApiSpend:true/);
		assert.match(desktopReport, /hasFooter:true/);

		const mobileStdout = await dumpDom({
			chrome,
			url: `${baseUrl}/mobile.html`,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--window-size=900,900", "--virtual-time-budget=10000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const mobileReport = mobileStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`mobile: ${mobileReport}`);
		assert.doesNotMatch(mobileReport, /ERROR=/);
		assert.match(mobileReport, /mobile=vw:390,docOverflow:false,popLeft:true,popRight:true/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		removeTempDir(dir);
	}
});
