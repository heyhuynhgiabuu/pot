// Mounted-DOM verification of Pot UI v5 Slice 1 (Sidebar & Living Creatures) in real headless Chrome with app.css:
// Playful π Walker + primary swap without star badge, horizontal π Dock with zero duplication + corner ⋯ menu,
// hover edge pill toggling expanded ↔ compact rail, and narrow 220px row flex truncation without timestamp overlap.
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
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";

const noop = () => {};
const makeBots = (primarySlug) => [
	{ slug: "pi", name: "Pi", role: "Main assistant", busy: false, failed: false, lastActivityAt: 1000, preview: "Ready", hosts: [], hostsSource: "bot", sandboxed: true, primary: primarySlug === "pi", pinned: primarySlug !== "pi", pinnedAt: primarySlug !== "pi" ? 1 : null, hidden: false, nextRun: null, position: 0 },
	{ slug: "amy", name: "Amy", role: "Planner", busy: false, failed: false, lastActivityAt: 2000, preview: "Two items", hosts: [], hostsSource: "bot", sandboxed: true, primary: false, pinned: true, pinnedAt: 2, hidden: false, nextRun: null, position: 1 },
	{ slug: "scout", name: "Scout With An Extraordinarily Long Assistant Name That Must Truncate", role: "Researcher", busy: false, failed: false, lastActivityAt: 1000, preview: "Working on something", hosts: [], hostsSource: "bot", sandboxed: true, primary: primarySlug === "scout", pinned: false, pinnedAt: null, hidden: false, nextRun: null, position: 2 },
];
const ROOMS = [
	{ id: "r1", title: "Weekly Executive Strategy And Release Planning Room", members: [{ slug: "pi", name: "Pi" }, { slug: "amy", name: "Amy" }], readOnly: false, busy: false, lastActivityAt: 1000, preview: "All green", createdAt: 100 },
];

function Harness() {
	const [primary, setPrimary] = useState("pi");
	const [rail, setRail] = useState(false);
	const [widthChanged, setWidthChanged] = useState(false);
	const bots = makeBots(primary);
	const avatars = new Map([[primary, { shape: "circle", color: 0 }], ["amy", { shape: "heart", color: 7 }]]);
	return createElement(
		PrimaryContext.Provider,
		{ value: primary },
		createElement(
			AvatarsContext.Provider,
			{ value: avatars },
			createElement(
				"div",
				null,
				createElement("button", { id: "swap-btn", type: "button", onClick: () => setPrimary("scout") }, "Swap"),
				createElement(
					"div",
					{ id: "shell", className: rail ? "app rail" : "app", "data-width-changed": String(widthChanged) },
					createElement(Sidebar, {
						bots,
						rooms: ROOMS,
						selected: "pi",
						rail,
						width: 220,
						busyOf: (b) => b.busy,
						seen: { pi: 1000, amy: 2000, scout: 1000, "room:r1": 1000 },
						now: 3600_000,
						onSelect: noop,
						onNewBot: noop,
						onConnectApps: noop,
						onLogout: noop,
						onRail: setRail,
						onWidth: () => setWidthChanged(true),
					}),
				),
			),
		),
	);
}

const out = [];
const note = (value) => out.push(value);
void (async () => {
	try {
		const rootEl = document.querySelector("#root");
		flushSync(() => createRoot(rootEl).render(createElement(Harness)));
		const shell = document.querySelector("#shell");
		shell.style.setProperty("--sidebar-width", "220px");

		// 1. Primary bot renders Playful π Walker without .main-badge star.
		const walkerBefore = document.querySelectorAll('.dock-main [data-shape="pi-walker"][data-primary="true"]').length;
		const starBefore = document.querySelectorAll(".main-badge").length;
		note("walker=" + walkerBefore + ":star=" + starBefore);

		// 2. π Dock renders Main Bot + divider + pinned sub-bot (Amy), zero duplication in More bots.
		const dockNames = [...document.querySelectorAll(".pi-dock .dock-name")].map((el) => el.textContent);
		const rowNames = [...document.querySelectorAll('[data-drop="list"] .row-name')].map((el) => el.textContent);
		const dividerCount = document.querySelectorAll(".pi-dock-divider").length;
		note("dock=" + dockNames.join(",") + ":divider=" + dividerCount + ":rows=" + rowNames.length + ":" + rowNames.every((n) => n !== "Amy" && n !== "Pi"));

		// 3. Narrow 220px row flex layout truncates long bot & group names before inline timestamps (no overlap).
		const checkRowLayout = (selector) => {
			const row = document.querySelector(selector);
			const name = row.querySelector(".row-name").getBoundingClientRect();
			const meta = row.querySelector(".row-meta").getBoundingClientRect();
			const nameEl = row.querySelector(".row-name");
			return {
				noOverlap: name.right <= meta.left + 0.5,
				sameLine: Math.abs(name.top - meta.top) < 12,
				truncated: nameEl.scrollWidth > nameEl.clientWidth,
			};
		};
		const botRow = checkRowLayout('[data-drop="list"] .row');
		const roomRow = checkRowLayout(".room-rows .row");
		note("botRow=" + botRow.noOverlap + "/" + botRow.sameLine + "/" + botRow.truncated);
		note("roomRow=" + roomRow.noOverlap + "/" + roomRow.sameLine + "/" + roomRow.truncated);

		// 4. Dock corner ⋯ button stays 20×20 (beats button.icon-btn 32×32) and opens bot menu.
		const dockMore = document.querySelector(".dock-main .dock-more");
		const dockMoreRect = dockMore.getBoundingClientRect();
		const dockMoreSized = dockMoreRect.width <= 20.5 && dockMoreRect.height <= 20.5;
		flushSync(() => dockMore.click());
		const menuOpen = document.querySelectorAll('[role="menu"]').length === 1;
		note("dockMenu=" + menuOpen + ":dockMore20=" + dockMoreSized);
		document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));

		// 5. Resize handle edge pill toggles expanded ↔ compact rail and never triggers a resize drag.
		let resizeSawPointer = false;
		document.querySelector(".sidebar-resize").addEventListener("pointerdown", () => {
			resizeSawPointer = true;
		});
		const pill = document.querySelector(".sidebar-edge-pill");
		const glyphExpanded = pill.textContent;
		pill.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: 220 }));
		pill.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 260 }));
		flushSync(() => pill.click());
		const inRail = document.querySelector(".sidebar.rail") !== null;
		const glyphRail = document.querySelector(".sidebar-edge-pill").textContent;
		const railFirstWalker = document.querySelector('.rail-bots li:first-child [data-shape="pi-walker"][data-primary="true"]') !== null;
		flushSync(() => document.querySelector(".sidebar-edge-pill").click());
		const backExpanded = document.querySelector(".sidebar.rail") === null;
		const noWidthChange = document.querySelector("#shell").dataset.widthChanged === "false";
		note("pill=" + glyphExpanded + "->" + glyphRail + ":inRail=" + inRail + ":back=" + backExpanded + ":stopped=" + (!resizeSawPointer && noWidthChange) + ":railWalker=" + railFirstWalker);

		// 6. Primary swap transfers Playful π Walker from pi to scout.
		flushSync(() => document.querySelector("#swap-btn").click());
		const dockMainName = document.querySelector(".dock-main .dock-name").textContent;
		const scoutHasWalker = document.querySelector('.dock-main [data-shape="pi-walker"][data-primary="true"]') !== null;
		const piWalkerInPinned = document.querySelector('.pi-dock-pinned [data-shape="pi-walker"]') !== null;
		note("swap=" + dockMainName + ":walker=" + scoutHasWalker + ":oldCleared=" + !piWalkerInPinned);
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 400));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Pot sidebar Slice 1 (browser DOM): Playful π Walker swap, π Dock zero duplication, edge pill toggle, and 220px row truncation", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-pot-s1-dom-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		await buildUiCss(path.join(dir, "app.css"));
		const page = path.join(dir, "index.html");
		writeFileSync(
			page,
			'<!doctype html><title>Pot Slice 1</title><iframe id="frame" width="900" height="720" srcdoc="<!doctype html><link rel=stylesheet href=app.css><div id=root></div><script defer src=fixture.js></script>"></iframe><script>const wait = setInterval(() => { const report = document.getElementById("frame").contentDocument?.body?.dataset.report; if (report) { clearInterval(wait); document.body.dataset.report = report; } }, 50);</script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /walker=1:star=0/);
		assert.match(report, /dock=Pi,Amy:divider=1:rows=1:true/);
		assert.match(report, /botRow=true\/true\/true/);
		assert.match(report, /roomRow=true\/true\/true/);
		assert.match(report, /dockMenu=true:dockMore20=true/);
		assert.match(report, /pill=‹-(?:&gt;|>)›:inRail=true:back=true:stopped=true:railWalker=true/);
		assert.match(
			report,
			/swap=Scout With An Extraordinarily Long Assistant Name That Must Truncate:walker=true:oldCleared=true/,
		);
	} finally {
		removeTempDir(dir);
	}
});
