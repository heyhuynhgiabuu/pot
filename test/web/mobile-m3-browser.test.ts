// Mounted-DOM verification of PR M3 in real headless Chrome at 390px (plus 1280px desktop check) with the real app.css:
// full-bleed CommandPalette with Cancel + 48px rows + 16px field (desktop hides Cancel and stays centered),
// full-bleed LibraryDocModal with 44px wrapped actions, LibraryPanel mobile Delete moved into ⋯ menu (inline hidden,
// runs/ omits Delete, 44px menu items), and Sidebar drawer swipe-left dismissing on bot rows while ignoring .pi-dock-pinned and open menus/dialogs.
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
import { CommandPalette } from "./web/src/CommandPalette.tsx";
import { LibraryPanel } from "./web/src/InfoPane.tsx";
import { LibraryDocModal } from "./web/src/LibraryDocModal.tsx";
import { LibraryWidgetModal } from "./web/src/LibraryWidgetModal.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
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

window.fetch = async (url) => {
	const u = String(url);
	if (u.includes("/library/file")) {
		return new Response("# Hello Mobile\\n\\nSome markdown content for full-bleed preview.", {
			status: 200,
			headers: { "Content-Type": "text/markdown; charset=utf-8", ETag: '"abc"' },
		});
	}
	return Response.json({});
};

const makeBot = (slug, name, opts = {}) => ({
	slug,
	name,
	primary: Boolean(opts.primary),
	pinned: Boolean(opts.pinned),
	hidden: false,
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "Say hello",
	hosts: [],
	hostsSource: "bot",
	sandboxed: true,
	pinnedAt: opts.pinned ? 1000 : null,
	nextRun: null,
	role: "",
});

const bots = [
	makeBot("pi", "Pot", { primary: true }),
	makeBot("a1", "Alpha", { pinned: true }),
	makeBot("a2", "Bravo", { pinned: true }),
	makeBot("a3", "Charlie", { pinned: true }),
	makeBot("a4", "Delta", { pinned: true }),
	makeBot("a5", "Echo", { pinned: true }),
	makeBot("a6", "Foxtrot", { pinned: true }),
	makeBot("a7", "Golf", { pinned: true }),
	makeBot("r1", "Regular"),
];

const dispatchTouch = (el, type, x, y) => {
	const t = { clientX: x, clientY: y, identifier: 1, target: el };
	const ev = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [t] });
	Object.defineProperty(ev, "changedTouches", { value: [t] });
	el.dispatchEvent(ev);
};

const isDesktop = new URLSearchParams(window.location.search).get("view") === "desktop";

let step = "init";
void (async () => {
	try {
		const rootEl = document.querySelector("#root");
		const appRoot = createRoot(rootEl);

		if (isDesktop) {
			step = "desktop-palette";
			flushSync(() =>
				appRoot.render(
					createElement(
						PrimaryContext.Provider,
						{ value: "pi" },
						createElement(
							AvatarsContext.Provider,
							{ value: new Map() },
							createElement(CommandPalette, {
								bots,
								busyOf: () => false,
								opener: undefined,
								onClose: noop,
								onSelectBot: noop,
								onNewBot: noop,
								onOpenSettings: noop,
							}),
						),
					),
				),
			);
			await wait(() => document.querySelector("dialog.palette[open]") !== null);
			const rect = document.querySelector("dialog.palette").getBoundingClientRect();
			const cancelDisplay = getComputedStyle(document.querySelector(".palette-cancel")).display;
			const centered = rect.width < window.innerWidth - 100 && rect.height < window.innerHeight - 100;
			note("desktopPalette=" + (centered && cancelDisplay === "none"));
			note("desktopDetail=" + JSON.stringify({ w: Math.round(rect.width), h: Math.round(rect.height), cancelDisplay }));
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// 1. Full-bleed CommandPalette with Cancel + 48px rows + 16px field.
		step = "palette";
		let closedPalette = false;
		function PaletteHarness() {
			const [open, setOpen] = useState(true);
			return open
				? createElement(
						PrimaryContext.Provider,
						{ value: "pi" },
						createElement(
							AvatarsContext.Provider,
							{ value: new Map() },
							createElement(CommandPalette, {
								bots,
								busyOf: () => false,
								opener: undefined,
								onClose: () => {
									closedPalette = true;
									setOpen(false);
								},
								onSelectBot: noop,
								onNewBot: noop,
								onOpenSettings: noop,
							}),
						),
					)
				: null;
		}
		flushSync(() => appRoot.render(createElement(PaletteHarness)));
		await wait(() => document.querySelector("dialog.palette[open]") !== null);
		const pal = document.querySelector("dialog.palette");
		const palRect = pal.getBoundingClientRect();
		const palFullBleed =
			Math.abs(palRect.width - window.innerWidth) <= 1 &&
			Math.abs(palRect.height - window.innerHeight) <= 1;
		const palField = pal.querySelector(".palette-field");
		const palFont16 = Number.parseFloat(getComputedStyle(palField).fontSize) >= 16;
		const palCancel = pal.querySelector(".palette-cancel");
		const palCancelShown = getComputedStyle(palCancel).display !== "none";
		const palCancel44 = palCancel.getBoundingClientRect().height >= 43.5;
		const palRows48 = [...pal.querySelectorAll(".palette-option")].every(
			(el) => el.getBoundingClientRect().height >= 47.5,
		);
		palCancel.click();
		await wait(() => document.querySelector("dialog.palette[open]") === null);
		note(
			"palette=" +
				(palFullBleed && palFont16 && palCancelShown && palCancel44 && palRows48 && closedPalette),
		);
		note(
			"paletteDetail=" +
				JSON.stringify({
					palFullBleed,
					palFont16,
					palCancelShown,
					palCancel44,
					palRows48,
					closedPalette,
					w: Math.round(palRect.width),
					h: Math.round(palRect.height),
				}),
		);

		// 2. Full-bleed LibraryDocModal (Read + Edit modes) and LibraryWidgetModal with 44px wrapped actions and no horizontal overflow.
		step = "library-doc";
		flushSync(() =>
			appRoot.render(
				createElement(LibraryDocModal, {
					slug: "pi",
					file: { path: "notes/report.md", size: 2048, mtime: "2026-12-23T12:00:00Z" },
					onClose: noop,
					onAttach: noop,
				}),
			),
		);
		await wait(() => document.querySelector(".library-doc-md") !== null);
		const docModal = document.querySelector("dialog.library-doc-modal");
		const docRect = docModal.getBoundingClientRect();
		const docFullBleed =
			Math.abs(docRect.width - window.innerWidth) <= 1 &&
			Math.abs(docRect.height - window.innerHeight) <= 1;
		const docActions = docModal.querySelector(".library-doc-actions");
		const docBtns44 = [
			...docActions.querySelectorAll("button, a.library-doc-download"),
		].every((el) => el.getBoundingClientRect().height >= 43.5);
		const docActionsRight = Math.round(docActions.getBoundingClientRect().right);
		const docNoOverflow =
			docActionsRight <= docRect.right + 0.5 &&
			docModal.scrollWidth <= docModal.clientWidth + 1;

		// Switch to Edit mode (adds Save button) and confirm actions wrap cleanly inside modal width.
		[...docModal.querySelectorAll(".library-doc-mode")].find((b) => b.textContent === "Edit")?.click();
		await wait(() => document.querySelector(".library-doc-editor") !== null);
		const editActions = docModal.querySelector(".library-doc-actions");
		const editNoOverflow =
			editActions.getBoundingClientRect().right <= docRect.right + 0.5 &&
			docModal.scrollWidth <= docModal.clientWidth + 1;
		const editFont16 = Number.parseFloat(getComputedStyle(docModal.querySelector(".library-doc-editor")).fontSize) >= 16;

		// Mount LibraryWidgetModal (Preview/Source/Attach/Download/Close) and confirm no horizontal overflow.
		flushSync(() =>
			appRoot.render(
				createElement(LibraryWidgetModal, {
					slug: "pi",
					file: { path: "apps/demo.html", size: 512, mtime: "2026-12-23T12:00:00Z" },
					onClose: noop,
					onAttach: noop,
				}),
			),
		);
		await wait(() => document.querySelector("dialog.library-widget-modal[open]") !== null);
		const widgetModal = document.querySelector("dialog.library-widget-modal");
		const widgetRect = widgetModal.getBoundingClientRect();
		const widgetNoOverflow =
			widgetModal.querySelector(".library-doc-actions").getBoundingClientRect().right <= widgetRect.right + 0.5 &&
			widgetModal.scrollWidth <= widgetModal.clientWidth + 1;

		note("docModal=" + (docFullBleed && docBtns44 && docNoOverflow && editNoOverflow && editFont16 && widgetNoOverflow));
		note(
			"docDetail=" +
				JSON.stringify({
					docFullBleed,
					docBtns44,
					docNoOverflow,
					editNoOverflow,
					editFont16,
					widgetNoOverflow,
					w: Math.round(docRect.width),
					h: Math.round(docRect.height),
					actionsRight: docActionsRight,
				}),
		);

		// 3. LibraryPanel mobile delete: inline hidden, 44px ⋯, menu has Delete for normal file & omits Delete for runs/.
		step = "library-panel";
		flushSync(() =>
			appRoot.render(
				createElement(
					"div",
					{ className: "info-pane" },
					createElement(LibraryPanel, {
						slug: "pi",
						botName: "Pot",
						state: {
							loading: false,
							failed: false,
							list: {
								files: [
									{ path: "notes/report.md", size: 120, mtime: "2026-12-23T12:00:00Z" },
									{ path: "runs/output.txt", size: 80, mtime: "2026-12-23T12:00:00Z" },
								],
								truncated: false,
							},
						},
						onAttachFile: noop,
						onPin: noop,
					}),
				),
			),
		);
		await wait(() => document.querySelectorAll(".library-item").length === 2);
		const inlineDel = document.querySelector("button.library-delete");
		const inlineDelHidden = inlineDel !== null && getComputedStyle(inlineDel).display === "none";
		const moreBtns = [...document.querySelectorAll("button.library-more")];
		const moreBtns44 = moreBtns.every(
			(b) => b.getBoundingClientRect().width >= 43.5 && b.getBoundingClientRect().height >= 43.5,
		);
		// Normal file menu has Delete and >= 44px items; clicking Delete opens confirmation modal.
		moreBtns[0].click();
		await wait(() => document.querySelector(".menu") !== null);
		const menuItems = [...document.querySelectorAll(".menu .menu-item")];
		const menuBtns44 = menuItems.every((el) => el.getBoundingClientRect().height >= 43.5);
		const normalDelItem = menuItems.find((el) => el.textContent.trim() === "Delete");
		const hasDeleteOnNormal = normalDelItem !== undefined;
		normalDelItem.click();
		const confirmOpened = await wait(() => document.querySelector("#delete-library-file-title") !== null);
		document.querySelector("dialog[open] button.ghost")?.click();
		await wait(() => document.querySelector("#delete-library-file-title") === null);

		// runs/ file menu MUST omit Delete.
		moreBtns[1].click();
		await wait(() => document.querySelector(".menu") !== null);
		const runsHasDelete = [...document.querySelectorAll(".menu .menu-item")].some(
			(el) => el.textContent.trim() === "Delete",
		);
		note(
			"libraryDelete=" +
				(inlineDelHidden &&
					moreBtns44 &&
					menuBtns44 &&
					hasDeleteOnNormal &&
					confirmOpened &&
					!runsHasDelete),
		);
		note(
			"libraryDetail=" +
				JSON.stringify({
					inlineDelHidden,
					moreBtns44,
					menuBtns44,
					hasDeleteOnNormal,
					confirmOpened,
					runsHasDelete,
				}),
		);

		// 4. Sidebar drawer swipe-left dismisses on bot row, ignores .pi-dock-pinned, portaled menu, and open modal dialogs.
		step = "sidebar-swipe";
		let closeCount = 0;
		flushSync(() =>
			appRoot.render(
				createElement(
					PrimaryContext.Provider,
					{ value: "pi" },
					createElement(
						AvatarsContext.Provider,
						{ value: new Map() },
						createElement(
							"div",
							{ className: "app nav-open" },
							createElement(Sidebar, {
								bots,
								selected: "pi",
								busyOf: () => false,
								seen: {},
								now: 2000,
								onSelect: noop,
								onNewBot: noop,
								onLogout: noop,
								drawerOpen: true,
								onCloseDrawer: () => {
									closeCount += 1;
								},
							}),
						),
					),
				),
			),
		);
		await wait(() => document.querySelector(".sidebar .row") !== null);
		const dockStrip = document.querySelector(".pi-dock-pinned");
		const dockOverflows = dockStrip !== null && dockStrip.scrollWidth > dockStrip.clientWidth + 1;
		if (dockStrip) {
			dispatchTouch(dockStrip.querySelector("button") ?? dockStrip, "touchstart", 240, 90);
			dispatchTouch(dockStrip.querySelector("button") ?? dockStrip, "touchend", 80, 90);
			await new Promise((r) => setTimeout(r, 30));
		}
		const dockIgnored = dockOverflows && closeCount === 0;

		// Open a portaled bot menu and confirm swiping left on a menu item does NOT dismiss the drawer.
		document.querySelector(".sidebar .row-more").click();
		await wait(() => document.querySelector('.menu [role="menuitem"]') !== null);
		const menuItem = document.querySelector('.menu [role="menuitem"]');
		dispatchTouch(menuItem, "touchstart", 240, 200);
		dispatchTouch(menuItem, "touchend", 80, 200);
		await new Promise((r) => setTimeout(r, 30));
		const menuIgnored = closeCount === 0;

		// Open Rename dialog from the menu and confirm swiping left inside the dialog does NOT dismiss the drawer.
		menuItem.click();
		const renameOpen = await wait(() => document.querySelector("dialog[open]") !== null);
		if (renameOpen) {
			const dialogHeading = document.querySelector("dialog[open] h2") ?? document.querySelector("dialog[open]");
			dispatchTouch(dialogHeading, "touchstart", 260, 260);
			dispatchTouch(dialogHeading, "touchend", 80, 260);
			await new Promise((r) => setTimeout(r, 30));
		}
		const dialogIgnored = renameOpen && closeCount === 0;
		document.querySelector("dialog[open] button.ghost")?.click();
		await wait(() => document.querySelector("dialog[open]") === null);

		const botRow = document.querySelector(".sidebar .row");
		dispatchTouch(botRow, "touchstart", 260, 260);
		dispatchTouch(botRow, "touchend", 80, 260);
		await new Promise((r) => setTimeout(r, 30));
		const rowDismissed = closeCount === 1;
		note("drawerSwipe=" + (dockIgnored && menuIgnored && dialogIgnored && rowDismissed));
		note(
			"drawerDetail=" +
				JSON.stringify({
					dockOverflows,
					dockIgnored,
					menuIgnored,
					dialogIgnored,
					rowDismissed,
					closeCount,
					dockSW: dockStrip ? dockStrip.scrollWidth : -1,
					dockCW: dockStrip ? dockStrip.clientWidth : -1,
				}),
		);

		document.body.dataset.report = out.join(" | ");
	} catch (err) {
		document.body.dataset.report = "ERROR[" + step + "]=" + String((err && err.stack) || err);
	}
})();
`;

test("PR M3 full-bleed CommandPalette & LibraryDocModal, LibraryPanel menu Delete, and Sidebar drawer swipe-left (browser E2E)", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (!chrome) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-bot-m3-e2e-"));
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
				`<!doctype html><title>PR M3 Mobile</title><iframe id="mobile" width="390" height="760" src="/"></iframe><script>const w=setInterval(()=>{const r=document.getElementById("mobile").contentDocument?.body?.dataset.report;if(r){clearInterval(w);document.body.dataset.report=r;}},50);</script>`,
			);
			return;
		}
		if (url === "/") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><title>PR M3</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/fixture.js"></script>`,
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
		assert.match(mobileReport, /palette=true/);
		assert.match(mobileReport, /docModal=true/);
		assert.match(mobileReport, /libraryDelete=true/);
		assert.match(mobileReport, /drawerSwipe=true/);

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
		assert.match(desktopReport, /desktopPalette=true/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		removeTempDir(dir);
	}
});
