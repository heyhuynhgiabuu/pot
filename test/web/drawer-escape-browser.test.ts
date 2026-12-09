// Mounted-DOM check of the phone drawer's close: Esc closes it and the focus returns to the menu button, a scrim tap does
// the same, and an open menu keeps the Esc for itself. Real headless Chrome; skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useCallback, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { closeDrawer, useDrawerEscape } from "./web/src/useDrawerEscape.ts";

const out = [];
const note = (value) => out.push(value);
function Harness() {
	const [open, setOpen] = useState(false);
	const hide = useCallback(() => setOpen(false), []);
	useDrawerEscape(open, hide);
	return createElement("div", null,
		createElement("button", { className: "nav-toggle", id: "toggle", onClick: () => setOpen(true) }, "Bots"),
		open ? createElement("button", { className: "scrim", id: "scrim", onClick: () => closeDrawer(hide) }, "scrim") : null,
		createElement("p", { id: "state" }, open ? "open" : "closed"));
}
const state = () => document.querySelector("#state").textContent;
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const esc = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
void (async () => {
	try {
		const r = createRoot(document.querySelector("#root"));
		flushSync(() => r.render(createElement(Harness)));
		const toggle = document.querySelector("#toggle");
		toggle.focus();
		toggle.click();
		note("opened=" + (await wait(() => state() === "open")));
		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		document.body.append(menu);
		esc();
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("menuKeepsEsc=" + (state() === "open"));
		menu.remove();
		const taken = (event) => event.preventDefault();
		document.addEventListener("keydown", taken);
		esc();
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("usedEscStays=" + (state() === "open"));
		document.removeEventListener("keydown", taken);
		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("composingStays=" + (state() === "open"));
		toggle.style.display = "none";
		esc();
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("hiddenToggleStays=" + (state() === "open"));
		toggle.style.display = "";
		document.activeElement.blur();
		esc();
		note("escCloses=" + (await wait(() => state() === "closed")));
		note("escFocus=" + (document.activeElement === toggle));
		toggle.click();
		await wait(() => state() === "open");
		document.querySelector("#scrim").click();
		note("scrimCloses=" + (await wait(() => state() === "closed")));
		note("scrimFocus=" + (document.activeElement === toggle));
		esc();
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("closedIgnoresEsc=" + (state() === "closed"));
		flushSync(() => r.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Phone drawer: Esc and the scrim close it and return the focus to the menu button; an open menu keeps Esc", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-drawer-esc-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		const page = path.join(dir, "index.html");
		writeFileSync(
			page,
			'<!doctype html><title>Drawer fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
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
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /opened=true/);
		assert.match(report, /menuKeepsEsc=true/, "an open menu takes Esc first");
		assert.match(report, /usedEscStays=true/, "an Esc another handler used is left alone");
		assert.match(
			report,
			/composingStays=true/,
			"an Esc that ends an IME composition is left alone",
		);
		assert.match(
			report,
			/hiddenToggleStays=true/,
			"a drawer left open by a widened window does not swallow Esc",
		);
		assert.match(report, /escCloses=true/, "Esc closes the drawer");
		assert.match(report, /escFocus=true/, "focus returns to the menu button after Esc");
		assert.match(report, /scrimCloses=true/);
		assert.match(report, /scrimFocus=true/, "focus returns to the menu button after a scrim tap");
		assert.match(report, /closedIgnoresEsc=true/);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
