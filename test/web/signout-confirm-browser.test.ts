// Mounted-DOM check of Settings › General › Account (owner 2026-12-03): Sign out everywhere asks first in a native modal,
// Cancel has the focus, Cancel and Esc send nothing, and a failure keeps the dialog open with its reason. Real headless
// Chrome, like role-fold-browser.test.ts; skipped when Chrome is not installed.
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
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AccountGroup } from "./web/src/AccountGroup.tsx";
import { Modal } from "./web/src/Modal.tsx";

const out = [];
const note = (value) => out.push(value);
let calls = 0;
let answer = "Network down";
let release;
const signOut = () => {
	calls += 1;
	if (calls === 1) return new Promise((resolve) => (release = resolve));
	return Promise.resolve(answer);
};
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const dialog = () => document.querySelector("dialog:not(#settings-dialog)");
const settingsOpen = () => document.querySelector("#settings-dialog")?.open === true;
const button = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent === text);

void (async () => {
	try {
		const root = createRoot(document.querySelector("#root"));
		// Inside a stand-in for the Settings dialog, as the app has it: its own Esc is the app's (escapeCloses false).
		const settings = createElement(Modal, { id: "settings-dialog", label: "Settings", escapeCloses: false, onClose: () => note("settingsClosed") }, createElement(AccountGroup, { onSignOutEverywhere: signOut }));
		flushSync(() => root.render(settings));
		button("Sign out").click();
		note("asks=" + ((await wait(() => dialog()?.open === true)) && calls === 0));
		note("modal=" + dialog().matches(":modal"));
		note("cancelFocused=" + (await wait(() => document.activeElement === button("Cancel"))));
		button("Cancel").click();
		note("cancelled=" + ((await wait(() => dialog() === null)) && calls === 0));
		button("Sign out").click();
		await wait(() => dialog()?.open === true);
		dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
		note("escCancels=" + ((await wait(() => dialog() === null)) && calls === 0 && settingsOpen()));
		note("focusBack=" + (await wait(() => document.activeElement === button("Sign out"))));
		button("Sign out").click();
		await wait(() => dialog()?.open === true);
		button("Sign out everywhere").click();
		await wait(() => calls === 1);
		dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 100));
		note("busyHolds=" + (dialog()?.open === true && settingsOpen()));
		release("Network down");
		note("failedStaysOpen=" + ((await wait(() => calls === 1 && /Could not sign out everywhere/.test(dialog()?.textContent ?? ""))) && dialog()?.open === true));
		note("refocused=" + (await wait(() => document.activeElement === button("Cancel"))));
		answer = undefined;
		button("Sign out everywhere").click();
		note("secondTry=" + (await wait(() => calls === 2)));
		flushSync(() => root.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Sign out everywhere asks first: a native modal with Cancel focused; Cancel and Esc send nothing; a failure stays open with the reason", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-signout-dom-"));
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
			'<!doctype html><title>Sign out fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-report="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&#x27;", "'")
			.replaceAll("&quot;", '"');
		t.diagnostic(`page: ${report}`);
		assert.doesNotMatch(report, /settingsClosed/, "Settings never closes");
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /asks=true/, "Sign out opens a dialog and sends nothing yet");
		assert.match(report, /modal=true/, "the dialog is a native modal");
		assert.match(report, /cancelFocused=true/, "Cancel has the focus");
		assert.match(report, /cancelled=true/, "Cancel closes it and sends nothing");
		assert.match(report, /escCancels=true/, "Esc closes it, not Settings, and sends nothing");
		assert.match(report, /focusBack=true/, "the focus goes back to Sign out");
		assert.match(report, /busyHolds=true/, "Esc while the request runs leaves both dialogs open");
		assert.match(report, /failedStaysOpen=true/, "a failure keeps the dialog open with the reason");
		assert.match(report, /refocused=true/, "and Cancel has the focus again");
		assert.match(report, /secondTry=true/, "and Sign out everywhere can be pressed again");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
