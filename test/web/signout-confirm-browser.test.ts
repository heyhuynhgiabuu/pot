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

const devicesEntry = `
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AccountGroup } from "./web/src/AccountGroup.tsx";

const out = [];
const note = (value) => out.push(value);
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
let listCalls = 0;
let deleteCalls = 0;
let listBehavior = "error";
let deleteBehavior = "ok";
let unauthorizedCount = 0;
let releaseDelete;

const mkSessions = (extra = []) => [
	{ id: "a".repeat(64), label: "Chrome on macOS", createdAt: Date.now() - 1000, lastSeenAt: Date.now() - 1000, expiresAt: Date.now() + 86400000, current: true },
	{ id: "b".repeat(64), label: "Safari on iPhone", createdAt: Date.now() - 2000, lastSeenAt: Date.now() - 2000, expiresAt: Date.now() + 86400000, current: false },
	...extra,
];

window.fetch = (url, init = {}) => {
	const pathname = new URL(String(url), location.href).pathname;
	if (pathname === "/api/sessions" && (!init.method || init.method === "GET")) {
		listCalls += 1;
		if (listBehavior === "error") return Promise.resolve(Response.json({ error: "boom" }, { status: 500 }));
		if (listBehavior === "401") return Promise.resolve(Response.json({ error: "not signed in" }, { status: 401 }));
		if (listBehavior === "ok-two") return Promise.resolve(Response.json({ sessions: mkSessions([{ id: "c".repeat(64), label: "Pot for macOS", createdAt: Date.now() - 3000, lastSeenAt: Date.now() - 3000, expiresAt: Date.now() + 86400000, current: false }]) }));
		return Promise.resolve(Response.json({ sessions: mkSessions() }));
	}
	if (pathname === "/api/devices" && (!init.method || init.method === "GET")) {
		return Promise.resolve(Response.json({ devices: [] }));
	}
	if (pathname === "/api/passkeys" && (!init.method || init.method === "GET")) {
		return Promise.resolve(Response.json({ passkeys: [], supported: false }));
	}
	if (pathname.startsWith("/api/sessions/") && init.method === "DELETE") {
		deleteCalls += 1;
		if (deleteBehavior === "hold") return new Promise((resolve) => { releaseDelete = () => resolve(Response.json({ ok: true, signedOut: false })); });
		if (deleteBehavior === "404") return Promise.resolve(Response.json({ error: "session not found" }, { status: 404 }));
		if (deleteBehavior === "401") return Promise.resolve(Response.json({ error: "not signed in" }, { status: 401 }));
		return Promise.resolve(Response.json({ ok: true, signedOut: false }));
	}
	return Promise.resolve(Response.json({ error: "unexpected" }, { status: 500 }));
};

void (async () => {
	try {
		const container = document.querySelector("#root");
		let root = createRoot(container);
		const render = () => flushSync(() => root.render(createElement(AccountGroup, { onSignOutEverywhere: async () => undefined, onUnauthorized: () => { unauthorizedCount += 1; } })));
		render();
		// 1. Load error + Retry recovers.
		note("loadErr=" + (await wait(() => /Could not load signed-in devices/.test(document.body.textContent ?? ""))));
		listBehavior = "ok-two";
		[...document.querySelectorAll("button")].find((b) => b.textContent === "Retry").click();
		note("retried=" + (await wait(() => listCalls === 2 && /Safari on iPhone/.test(document.body.textContent ?? "") && /Pot for macOS/.test(document.body.textContent ?? ""))));
		const iphoneBtn = document.querySelector('button[aria-label="Sign out Safari on iPhone"]');
		const macBtn = document.querySelector('button[aria-label="Sign out Pot for macOS"]');
		note("ariaOk=" + Boolean(iphoneBtn && macBtn));
		const iphoneDesc = iphoneBtn?.getAttribute("aria-describedby");
		const macDesc = macBtn?.getAttribute("aria-describedby");
		const iphoneSub = iphoneDesc ? document.getElementById(iphoneDesc) : null;
		const macSub = macDesc ? document.getElementById(macDesc) : null;
		note(
			"descOk=" +
				Boolean(
					iphoneSub?.classList.contains("account-device-sub") &&
						macSub?.classList.contains("account-device-sub") &&
						iphoneSub !== macSub &&
						iphoneBtn?.closest("li")?.contains(iphoneSub) &&
						macBtn?.closest("li")?.contains(macSub),
				),
		);
		const html = document.body.innerHTML;
		note(
			"noIdLeak=" +
				(!html.includes("a".repeat(64)) &&
					!html.includes("b".repeat(64)) &&
					!html.includes("c".repeat(64))),
		);
		// 2. Synchronous double-click fires only one DELETE.
		deleteBehavior = "hold";
		iphoneBtn.click();
		macBtn.click();
		await wait(() => deleteCalls >= 1);
		await new Promise((resolve) => setTimeout(resolve, 60));
		note("singleDelete=" + (deleteCalls === 1));
		releaseDelete();
		note("rowRemoved=" + (await wait(() => !/Safari on iPhone/.test(document.body.textContent ?? ""))));
		// 3. 404 removes stale row silently without revoke error.
		deleteBehavior = "404";
		document.querySelector('button[aria-label="Sign out Pot for macOS"]').click();
		note("404Removed=" + (await wait(() => !/Pot for macOS/.test(document.body.textContent ?? "") && !/Could not sign out that device/.test(document.body.textContent ?? ""))));
		// 4. 401 on DELETE triggers onUnauthorized immediately (UnauthorizedError).
		flushSync(() => root.unmount());
		root = createRoot(container);
		listBehavior = "ok";
		deleteBehavior = "401";
		render();
		await wait(() => Boolean(document.querySelector('button[aria-label="Sign out Safari on iPhone"]')));
		document.querySelector('button[aria-label="Sign out Safari on iPhone"]').click();
		note("del401=" + (await wait(() => unauthorizedCount === 1)));
		// 5. 401 on GET /api/sessions triggers onUnauthorized immediately (UnauthorizedError).
		flushSync(() => root.unmount());
		root = createRoot(container);
		listBehavior = "401";
		render();
		note("get401=" + (await wait(() => unauthorizedCount === 2)));
		flushSync(() => root.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("SignedInDevices handles load error/retry, aria-labels, double-click guard, 404 prune, and 401 UnauthorizedError", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-devices-dom-"));
	try {
		await build({
			stdin: { contents: devicesEntry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		const page = path.join(dir, "index.html");
		writeFileSync(
			page,
			'<!doctype html><title>Devices fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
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
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /loadErr=true/);
		assert.match(report, /retried=true/);
		assert.match(report, /ariaOk=true/);
		assert.match(report, /descOk=true/);
		assert.match(report, /noIdLeak=true/);
		assert.match(report, /singleDelete=true/);
		assert.match(report, /rowRemoved=true/);
		assert.match(report, /404Removed=true/);
		assert.match(report, /del401=true/);
		assert.match(report, /get401=true/);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
