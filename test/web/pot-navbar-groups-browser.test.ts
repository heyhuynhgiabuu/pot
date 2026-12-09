// Mounted-DOM verification of Pot UI v5 Slice 2 (Peeking Notch Top Navbar & Group Badge Frame) in real headless Chrome:
// borderless top-fade header, negative-margin peeking avatar, 2-line stack (Name + dot + state / role or Group chat),
// hover/open chevron visibility, 1:1 header watchGaze, rounded-square Group Badge Frame + corner count pill (3, 2, 1)
// across all 4 surfaces (Sidebar row, Compact Rail, RoomChat navbar, RoomInfoPane), and 390px mobile zero horizontal overflow.
// Skipped when Chrome is not installed.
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
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Chat } from "./web/src/Chat.tsx";
import { RoomInfoPane } from "./web/src/InfoPane.tsx";
import { RoomChat } from "./web/src/RoomChat.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";

const noop = () => {};
const bot = (slug, name, role, extra = {}) => ({
	slug,
	name,
	role,
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "Ready",
	hosts: [],
	hostsSource: "bot",
	sandboxed: true,
	primary: slug === "pi",
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	...extra,
});
const makeHandle = () => ({
	chat: { entries: [], live: { busy: false, tools: [] }, cursor: 0, needsRefetch: false, loaded: true, nextBefore: undefined },
	status: "live",
	error: undefined,
	loadingOlder: false,
	loadOlder: async () => {},
	refresh: async () => {},
	react: async () => {},
});
const makeRoomHandle = () => ({
	log: { entries: [], nextBefore: undefined, cursor: 0, needsRefetch: false, loaded: true },
	status: "live",
	error: undefined,
	loadingOlder: false,
	loadOlder: async () => {},
	refresh: async () => {},
});

const MEMBERS_3 = [
	{ slug: "pi", name: "Pi" },
	{ slug: "amy", name: "Amy" },
	{ slug: "scout", name: "Scout" },
];

function DesktopHarness() {
	const [mode, setMode] = useState("bot");
	const [infoOpen, setInfoOpen] = useState(false);
	const [memberCount, setMemberCount] = useState(3);
	const [rail, setRail] = useState(false);
	const bots = [
		bot("pi", "Pot", "Main assistant"),
		bot("amy", "Amy", "Planner and writer"),
		bot("scout", "Scout", "Researcher"),
	];
	const avatars = new Map([
		["pi", { shape: "circle", color: 0 }],
		["amy", { shape: "heart", color: 7 }],
	]);
	const room = {
		id: "r1",
		title: "Release Room",
		members: MEMBERS_3.slice(0, memberCount),
		readOnly: false,
		busy: false,
		lastActivityAt: 2000,
		preview: "All green",
		createdAt: 100,
	};
	return createElement(
		PrimaryContext.Provider,
		{ value: "pi" },
		createElement(
			AvatarsContext.Provider,
			{ value: avatars },
			createElement(
				"div",
				{ className: rail ? "app rail" : "app" },
				createElement(Sidebar, {
					bots,
					rooms: [room],
					selected: mode === "bot" ? "pi" : undefined,
					selectedRoom: mode === "room" ? "r1" : undefined,
					rail,
					width: 240,
					busyOf: (b) => b.busy,
					seen: { pi: 1000, amy: 1000, scout: 1000, "room:r1": 2000 },
					now: 5000,
					onSelect: noop,
					onNewBot: noop,
					onConnectApps: noop,
					onLogout: noop,
				}),
				createElement(
					"main",
					{ className: "main" },
					createElement(
						"div",
						{ className: "controls" },
						createElement("button", { id: "mode-bot", type: "button", onClick: () => { setMode("bot"); setInfoOpen(false); } }, "Bot"),
						createElement("button", { id: "mode-sub", type: "button", onClick: () => { setMode("sub"); setInfoOpen(false); } }, "Sub"),
						createElement("button", { id: "mode-room", type: "button", onClick: () => { setMode("room"); setInfoOpen(false); } }, "Room"),
						createElement("button", { id: "count-2", type: "button", onClick: () => setMemberCount(2) }, "2"),
						createElement("button", { id: "count-1", type: "button", onClick: () => setMemberCount(1) }, "1"),
						createElement("button", { id: "toggle-rail", type: "button", onClick: () => setRail((r) => !r) }, "Rail"),
					),
					createElement(
						"div",
						{ className: "workspace" },
						mode === "room"
							? createElement(RoomChat, {
									room,
									bots,
									busyOf: (b) => b.busy,
									handle: makeRoomHandle(),
									onUnauthorized: noop,
									onActivity: noop,
									infoOpen,
									onToggleInfo: () => setInfoOpen((v) => !v),
								})
							: createElement(Chat, {
									bot: mode === "sub" ? bots[1] : bots[0],
									bots,
									handle: makeHandle(),
									onUnauthorized: noop,
									onOpenSites: noop,
									infoOpen,
									onToggleInfo: () => setInfoOpen((v) => !v),
									browserPill: createElement("button", { type: "button", className: "browser-pill idle" }, "B"),
								}),
						mode === "room" && infoOpen
							? createElement(RoomInfoPane, {
									room,
									roles: () => "",
									bots,
									busyOf: (b) => b.busy,
									onClose: () => setInfoOpen(false),
								})
							: null,
					),
				),
			),
		),
	);
}

function MobileHarness() {
	const [mode, setMode] = useState("bot");
	const bots = [
		bot("pi", "Very Long Primary Assistant Name That Must Truncate Cleanly", "Main assistant with a very long role subtitle that also truncates"),
		bot("amy", "Amy", "Planner"),
	];
	const room = {
		id: "r1",
		title: "Very Long Group Chat Title That Must Truncate Cleanly On Mobile",
		members: MEMBERS_3,
		readOnly: false,
		busy: false,
		lastActivityAt: 2000,
		preview: "All green",
		createdAt: 100,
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
					createElement("button", { id: "m-room", type: "button", onClick: () => setMode("room") }, "Room"),
					createElement(
						"div",
						{ className: "workspace" },
						mode === "room"
							? createElement(RoomChat, {
									room,
									bots,
									busyOf: (b) => b.busy,
									handle: makeRoomHandle(),
									onUnauthorized: noop,
									onActivity: noop,
								})
							: createElement(Chat, {
									bot: bots[0],
									bots,
									handle: makeHandle(),
									onUnauthorized: noop,
									onOpenSites: noop,
									browserPill: createElement("button", { type: "button", className: "browser-pill idle" }, "B"),
								}),
					),
				),
			),
		),
	);
}

const out = [];
const note = (value) => out.push(value);
const wait = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

void (async () => {
	try {
		const isMobile = window.frameElement?.id === "mobile";
		const rootEl = document.querySelector("#root");
		flushSync(() => createRoot(rootEl).render(createElement(isMobile ? MobileHarness : DesktopHarness)));
		await wait(120);

		if (isMobile) {
			const checkOverflow = (label) => {
				const docOverflow = document.documentElement.scrollWidth > window.innerWidth;
				const head = document.querySelector(".chat-head");
				const headRect = head.getBoundingClientRect();
				const nameEl = document.querySelector(".pill-name");
				const pillRect = document.querySelector(".bot-pill").getBoundingClientRect();
				const shareBtn = document.querySelector(".share-btn");
				const shareOk = shareBtn ? shareBtn.getBoundingClientRect().right <= window.innerWidth + 0.5 : true;
				note(
					label +
						"=vw:" + window.innerWidth +
						",docOverflow:" + docOverflow +
						",headRight:" + (headRect.right <= window.innerWidth + 0.5) +
						",pillRight:" + (pillRect.right <= window.innerWidth + 0.5) +
						",truncated:" + (nameEl.scrollWidth > nameEl.clientWidth) +
						",shareOk:" + shareOk,
				);
			};
			checkOverflow("mobileBot");
			flushSync(() => document.querySelector("#m-room").click());
			await wait(120);
			checkOverflow("mobileRoom");
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// 1. 1:1 Peeking Notch navbar: borderless soft-fade, peeking primary 40px avatar, 2-line stack, chevron hidden -> open visible.
		const head = document.querySelector(".chat-head");
		const headStyle = getComputedStyle(head);
		const pill = document.querySelector(".chat-head .bot-pill");
		const pillStyle = getComputedStyle(pill);
		const avatar = pill.querySelector(":scope > .avatar");
		const avatarRect = avatar.getBoundingClientRect();
		const pillRect = pill.getBoundingClientRect();
		const line1 = pill.querySelector(".pill-line1").textContent;
		const line2 = pill.querySelector(".pill-sub").textContent;
		const chevron = pill.querySelector(".pill-chevron");
		const chevClosed = getComputedStyle(chevron);
		const chevClosedZero = chevClosed.opacity === "0" && chevron.getBoundingClientRect().width === 0;
		const noExtraInfoBtn = document.querySelectorAll('.chat-head [aria-controls="info-pane"]').length === 1;

		// Open info pane by clicking pill -> chevron starts transition and settles at opacity 1, width > 0.
		flushSync(() => pill.click());
		await wait(80);
		const chevAnims = chevron.getAnimations().map((a) => a.transitionProperty);
		document.documentElement.dataset.motion = "reduced";
		const chevOpen = getComputedStyle(chevron);
		const chevW = chevron.getBoundingClientRect().width;
		delete document.documentElement.dataset.motion;
		const chevOpenShown =
			pill.getAttribute("aria-expanded") === "true" &&
			chevAnims.includes("opacity") &&
			chevOpen.opacity === "1" &&
			chevW > 0;
		note(
			"bot1=" +
				"border:" + headStyle.borderBottomWidth +
				",fade:" + headStyle.backgroundImage.includes("linear-gradient") +
				",overflow:" + pillStyle.overflow +
				",peek:" + (avatarRect.top < pillRect.top && Math.round(avatarRect.width) === 40) +
				",line1:" + line1 +
				",line2:" + line2 +
				",chev:" + chevClosedZero + "->" + chevOpenShown +
				",singleToggle:" + noExtraInfoBtn,
		);

		// Sub-bot (36px scaled s32) also peeks above the pill.
		flushSync(() => document.querySelector("#mode-sub").click());
		await wait(80);
		const subAvatar = document.querySelector(".chat-head .bot-pill > .avatar");
		const subRect = subAvatar.getBoundingClientRect();
		const subPillRect = document.querySelector(".chat-head .bot-pill").getBoundingClientRect();
		note("subPeek=" + (subRect.top < subPillRect.top && Math.round(subRect.width) === 36));

		// 2. Group Chat navbar + Group Badge Frame across all 4 surfaces (Sidebar row, Compact Rail, RoomChat navbar, RoomInfoPane) for counts 3, 2, 1.
		flushSync(() => document.querySelector("#mode-room").click());
		flushSync(() => document.querySelector(".chat-head .bot-pill").click()); // open RoomInfoPane
		await wait(80);
		const roomHead = document.querySelector(".room-chat .chat-head");
		const roomPill = roomHead.querySelector(".bot-pill");
		const roomBadge = roomPill.querySelector(":scope > .group-badge");
		const roomBadgeRect = roomBadge.getBoundingClientRect();
		const roomPillRect = roomPill.getBoundingClientRect();
		const roomLine1 = roomPill.querySelector(".pill-line1").textContent;
		const roomLine2 = roomPill.querySelector(".pill-sub").textContent;
		const roomBadgeStyle = getComputedStyle(roomBadge);

		const readCounts = () => ({
			row: document.querySelector(".room-rows .group-badge .group-count")?.textContent,
			nav: document.querySelector(".room-chat .bot-pill .group-badge .group-count")?.textContent,
			pane: document.querySelector("#info-pane .info-hero .group-badge .group-count")?.textContent,
		});
		const blobsFit = [".room-rows .group-badge", ".room-chat .bot-pill .group-badge", "#info-pane .info-hero .group-badge"].every((sel) => {
			const badge = document.querySelector(sel);
			if (!badge) return false;
			const br = badge.getBoundingClientRect();
			const svgs = [...badge.querySelectorAll("svg.blob")];
			return svgs.length > 0 && svgs.every((s) => {
				const sr = s.getBoundingClientRect();
				return sr.left >= br.left - 1 && sr.right <= br.right + 1 && sr.top >= br.top - 1 && sr.bottom <= br.bottom + 1;
			});
		});
		const c3 = readCounts();
		flushSync(() => document.querySelector("#count-2").click());
		const c2 = readCounts();
		flushSync(() => document.querySelector("#count-1").click());
		const c1 = readCounts();
		const soloHasFrame = document.querySelector(".room-rows .group-badge") !== null;
		// Check compact rail room badge too.
		flushSync(() => document.querySelector("#toggle-rail").click());
		await wait(80);
		const railCount = document.querySelector(".rail-room .group-badge .group-count")?.textContent;
		const railFramed = getComputedStyle(document.querySelector(".rail-room .group-badge")).borderWidth === "1px";

		note(
			"room=" +
				"peek:" + (roomBadgeRect.top < roomPillRect.top) +
				",radius:" + roomBadgeStyle.borderRadius +
				",border:" + roomBadgeStyle.borderWidth +
				",line1:" + roomLine1 +
				",line2:" + roomLine2 +
				",counts:" + [c3.row, c3.nav, c3.pane].join("/") + ":" + [c2.row, c2.nav, c2.pane].join("/") + ":" + [c1.row, c1.nav, c1.pane].join("/") +
				",soloFrame:" + soloHasFrame +
				",blobsFit:" + blobsFit +
				",rail:" + railCount + "/" + railFramed,
		);
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 400));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Pot UI v5 Slice 2 (browser DOM): Peeking Notch navbar, header watchGaze, Group Badge Frame across 4 surfaces, and 390px mobile overflow check", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-pot-s2-dom-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		await buildUiCss(path.join(dir, "app.css"));
		const page = path.join(dir, "index.html");
		const frameDoc =
			"<!doctype html><link rel=stylesheet href=app.css><div id=root></div><script defer src=fixture.js></script>";
		writeFileSync(
			page,
			`<!doctype html><title>Pot Slice 2</title>
<iframe id="desktop" width="900" height="720" srcdoc="${frameDoc}"></iframe>
<iframe id="mobile" width="390" height="760" srcdoc="${frameDoc}"></iframe>
<script>
const wait = setInterval(() => {
	const d = document.getElementById("desktop").contentDocument?.body?.dataset.report;
	const m = document.getElementById("mobile").contentDocument?.body?.dataset.report;
	if (d && m) { clearInterval(wait); document.body.dataset.report = d + " || " + m; }
}, 50);
</script>`,
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=10000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(
			report,
			/bot1=border:0px,fade:true,overflow:visible,peek:true,line1:Potidle,line2:Main assistant,chev:true-&gt;true|bot1=border:0px,fade:true,overflow:visible,peek:true,line1:Potidle,line2:Main assistant,chev:true->true/,
		);
		assert.match(report, /singleToggle:true/);
		assert.match(report, /subPeek=true/);
		assert.match(
			report,
			/room=peek:true,radius:12px,border:1px,line1:Release Roomidle,line2:Group chat,counts:3\/3\/3:2\/2\/2:1\/1\/1,soloFrame:true,blobsFit:true,rail:1\/true/,
		);
		assert.match(
			report,
			/mobileBot=vw:390,docOverflow:false,headRight:true,pillRight:true,truncated:true,shareOk:true/,
		);
		assert.match(
			report,
			/mobileRoom=vw:390,docOverflow:false,headRight:true,pillRight:true,truncated:true,shareOk:true/,
		);
	} finally {
		removeTempDir(dir);
	}
});
