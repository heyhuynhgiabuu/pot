// Real-browser E2E test for DeviceTokensSection in AccountGroup (create, one-time reveal/hide, revoke, 409, 401, Light & Dark).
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
const btn = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const secretToken = "pot_dev_" + "x".repeat(43);
const deviceId = "d".repeat(64);
let unauthorized = 0;
let createMode = "ok";
let deleteCalls = 0;

window.fetch = (url, init = {}) => {
	const pathname = new URL(String(url), location.href).pathname;
	const method = init.method ?? "GET";
	if (pathname === "/api/sessions" && method === "GET") {
		return Promise.resolve(Response.json({ sessions: [] }));
	}
	if (pathname === "/api/passkeys" && method === "GET") {
		return Promise.resolve(Response.json({ passkeys: [], supported: false }));
	}
	if (pathname === "/api/devices" && method === "GET") {
		if (createMode === "401-list") return Promise.resolve(Response.json({ error: "unauthorized" }, { status: 401 }));
		return Promise.resolve(Response.json({ devices: [] }));
	}
	if (pathname === "/api/devices" && method === "POST") {
		if (createMode === "409") return Promise.resolve(Response.json({ error: "limit" }, { status: 409 }));
		return Promise.resolve(Response.json({
			device: { id: deviceId, label: "My iPhone", scopes: ["sync:read", "approval:decide"], createdAt: Date.now() },
			token: secretToken,
		}, { status: 201 }));
	}
	if (pathname === "/api/devices/" + deviceId && method === "DELETE") {
		const contentType = new Headers(init.headers).get("content-type") ?? "";
		if (!contentType.includes("application/json")) {
			return Promise.resolve(Response.json({ error: "expected json" }, { status: 415 }));
		}
		deleteCalls += 1;
		return Promise.resolve(Response.json({ ok: true }));
	}
	return Promise.resolve(Response.json({ error: "unexpected" }, { status: 500 }));
};

void (async () => {
	try {
		const container = document.querySelector("#root");
		let root = createRoot(container);
		const render = () => flushSync(() => root.render(createElement(
			"dialog",
			{ className: "settings-modal", open: true },
			createElement(
				"div",
				{ className: "settings" },
				createElement("div", { className: "settings-nav" }),
				createElement(
					"div",
					{ className: "settings-page" },
					createElement(
						"div",
						{ className: "settings-column" },
						createElement(AccountGroup, {
							onSignOutEverywhere: async () => undefined,
							onUnauthorized: () => { unauthorized += 1; },
						}),
					),
				),
			),
		)));
		render();
		note("empty=" + (await wait(() => /No device tokens created yet/.test(document.body.textContent ?? ""))));

		btn("Create token").click();
		await wait(() => Boolean(document.querySelector(".device-token-form")));
		const form = document.querySelector(".device-token-form");
		const grid = document.querySelector(".device-token-scopes-grid");
		const scopeLabels = [...document.querySelectorAll(".device-token-scope-check")];
		const layoutChecks = scopeLabels.map((labelEl) => {
			const box = labelEl.querySelector("input[type='checkbox']");
			const text = labelEl.querySelector("span");
			const boxRect = box.getBoundingClientRect();
			const spanRect = text.getBoundingClientRect();
			const gap = spanRect.left - boxRect.right;
			return {
				boxOk: boxRect.width > 0 && boxRect.width <= 20 && boxRect.height > 0 && boxRect.height <= 20,
				lineOk: spanRect.height <= 24,
				gapOk: gap >= 4 && gap <= 14,
			};
		});
		const checksSizedOk = layoutChecks.length === 4 && layoutChecks.every((c) => c.boxOk);
		const labelsSingleLineOk = layoutChecks.length === 4 && layoutChecks.every((c) => c.lineOk && c.gapOk);
		const textInput = document.querySelector(".device-token-form input[type='text']");
		const expirySelect = document.querySelector(".device-token-form select");
		const scopeCard = scopeLabels[0];
		const isThemedPair = (el) => {
			document.documentElement.dataset.theme = "dark";
			const darkBg = getComputedStyle(el).backgroundColor;
			document.documentElement.dataset.theme = "light";
			const lightBg = getComputedStyle(el).backgroundColor;
			document.documentElement.dataset.theme = "dark";
			return darkBg !== "rgba(0, 0, 0, 0)" && lightBg !== "rgba(0, 0, 0, 0)" && darkBg !== lightBg;
		};
		const surfacesThemedOk = isThemedPair(scopeCard) && isThemedPair(textInput);
		const selectThemedOk = isThemedPair(expirySelect);
		const noOverflow =
			form.scrollWidth <= form.clientWidth + 1 &&
			grid.scrollWidth <= grid.clientWidth + 1 &&
			document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
		note("checksSizedOk=" + checksSizedOk);
		note("labelsSingleLineOk=" + labelsSingleLineOk);
		note("surfacesThemedOk=" + surfacesThemedOk);
		note("selectThemedOk=" + selectThemedOk);
		note("noOverflow=" + noOverflow);
		const input = document.querySelector(".device-token-form input[type='text']");
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
		setter.call(input, "My iPhone");
		input.dispatchEvent(new Event("input", { bubbles: true }));
		const approveLabel = [...document.querySelectorAll(".device-token-scope-check")].find((el) => /Approve requests/.test(el.textContent ?? ""));
		const approveBox = approveLabel?.querySelector("input");
		approveBox?.click();
		await wait(() => Boolean(approveLabel?.classList.contains("checked")));
		note("checkedThemedOk=" + isThemedPair(approveLabel));
		btn("Create").click();

		note("revealed=" + (await wait(() => document.querySelector(".device-token-value")?.textContent === secretToken)));
		note("revealThemedOk=" + isThemedPair(document.querySelector(".device-token-value")));
		note("noIdLeak=" + !document.body.innerHTML.includes(deviceId));
		note("rowShown=" + /My iPhone/.test(document.body.textContent ?? ""));
		note("hideFocused=" + (document.activeElement === btn("Hide")));

		btn("Hide").click();
		note("hidden=" + (await wait(() => document.querySelector(".device-token-value") === null)));
		note("tokenGone=" + !document.body.innerHTML.includes(secretToken));

		// 409 limit message
		createMode = "409";
		btn("Create token").click();
		await wait(() => Boolean(document.querySelector(".device-token-form")));
		const input2 = document.querySelector(".device-token-form input[type='text']");
		setter.call(input2, "Too many");
		input2.dispatchEvent(new Event("input", { bubbles: true }));
		btn("Create").click();
		note("limit409=" + (await wait(() => /up to 32 device tokens/.test(document.body.textContent ?? ""))));
		btn("Cancel").click();

		// Revoke removes row cleanly
		document.querySelector('button[aria-label="Revoke token My iPhone"]').click();
		note("revoked=" + (await wait(() => deleteCalls === 1 && !/My iPhone/.test(document.body.textContent ?? ""))));

		// 401 on GET /api/devices calls onUnauthorized
		flushSync(() => root.unmount());
		root = createRoot(container);
		createMode = "401-list";
		render();
		note("list401=" + (await wait(() => unauthorized === 1)));
		flushSync(() => root.unmount());
	} catch (err) {
		note("ERROR " + String(err?.stack ?? err).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("DeviceTokensSection: create, one-time reveal/hide, no id leak, 409 limit, revoke, and 401 unauthorized", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pot-devtok-dom-"));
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
			'<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Device tokens fixture</title><link rel="stylesheet" href="./app.css"><style>*{transition-duration:0s!important;}</style></head><body><div id="root"></div><script defer src="fixture.js"></script></body></html>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000", "--window-size=900,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-report="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&#x27;", "'")
			.replaceAll("&quot;", '"');
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"));
		assert.match(report, /empty=true/);
		assert.match(report, /checksSizedOk=true/);
		assert.match(report, /labelsSingleLineOk=true/);
		assert.match(report, /surfacesThemedOk=true/);
		assert.match(report, /selectThemedOk=true/);
		assert.match(report, /checkedThemedOk=true/);
		assert.match(report, /revealThemedOk=true/);
		assert.match(report, /noOverflow=true/);
		assert.match(report, /revealed=true/);
		assert.match(report, /noIdLeak=true/);
		assert.match(report, /rowShown=true/);
		assert.match(report, /hideFocused=true/);
		assert.match(report, /hidden=true/);
		assert.match(report, /tokenGone=true/);
		assert.match(report, /limit409=true/);
		assert.match(report, /revoked=true/);
		assert.match(report, /list401=true/);
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
