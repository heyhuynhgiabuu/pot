// Real-browser E2E/DOM test for Starter Bot Presets (Slice C) against an ephemeral in-test server:
// verifies NewBotDialog preset list -> click preset -> TemplateImport ("Built-in template" + full instructions) ->
// explicit Add bot -> POST /api/templates/import in Light, Dark, and Mobile 390px with zero horizontal overflow.
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { startWebServer, type WebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { signIn } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { api } from "./web/src/api.ts";
import { NewBotDialog } from "./web/src/NewBot.tsx";
import { PrimaryContext } from "./web/src/icons.tsx";

const out = [];
const note = (value) => out.push(value);
const wait = async (predicate, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
};

function Harness({ onDone }) {
	const [bots, setBots] = useState();
	const [open, setOpen] = useState(true);
	const [created, setCreated] = useState();

	useEffect(() => {
		void api.bots().then((list) => setBots(list));
	}, []);

	if (!bots) return createElement("div", { className: "app" }, "Loading");

	return createElement(
		PrimaryContext.Provider,
		{ value: "pi" },
		createElement(
			"div",
			{ className: "app" },
			open
				? createElement(NewBotDialog, {
						bots,
						onClose: () => setOpen(false),
						onCreated: (bot) => {
							setCreated(bot);
							setOpen(false);
							onDone?.(bot);
						},
						onUnauthorized: () => {},
					})
				: null,
			created ? createElement("div", { id: "created-slug" }, created.slug) : null,
		),
	);
}

function noOverflow() {
	const docOk = document.documentElement.scrollWidth <= document.documentElement.clientWidth;
	const dlg = document.querySelector("dialog[open]");
	const dlgOk = dlg ? dlg.scrollWidth <= dlg.clientWidth : true;
	return docOk && dlgOk;
}

void (async () => {
	const rootEl = document.querySelector("#root");
	try {
		const mode = new URLSearchParams(location.search).get("mode");
		let createdBot = null;
		const appRoot = createRoot(rootEl);
		flushSync(() =>
			appRoot.render(createElement(Harness, { onDone: (bot) => { createdBot = bot; } })),
		);

		const listLoaded = await wait(
			() => document.querySelectorAll(".new-bot-preset").length === 5,
		);
		const headingText = document.querySelector(".new-bot-presets-title")?.textContent ?? "";
		const presetNames = [...document.querySelectorAll(".new-bot-preset-name")].map(
			(el) => el.textContent,
		);
		const presetsMatch =
			headingText === "Start from a template" &&
			JSON.stringify(presetNames) ===
				JSON.stringify(["Morning Brief", "Researcher", "Writing Coach", "Expense Tracker", "Meeting Prep"]);

		if (mode === "mobile") {
			const listOverflowOk = noOverflow();
			const researcherBtn = [...document.querySelectorAll(".new-bot-preset")].find((btn) =>
				(btn.textContent ?? "").includes("Researcher"),
			);
			researcherBtn?.click();
			const detailsShown = await wait(
				() => document.querySelector(".template-dialog .template-unverified") !== null,
			);
			const markerText = document.querySelector(".template-unverified")?.textContent ?? "";
			const hasInstructions =
				(document.querySelector(".template-text")?.textContent ?? "").includes("research assistant");
			const detailsOverflowOk = noOverflow();
			note(
				"mobile=" +
					(listLoaded &&
						presetsMatch &&
						listOverflowOk &&
						detailsShown &&
						markerText === "Built-in template" &&
						hasInstructions &&
						detailsOverflowOk),
			);
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// Desktop Light & Dark check on NewBotDialog preset list
		document.documentElement.dataset.theme = "light";
		const lightDlgBg = getComputedStyle(document.querySelector("dialog")).backgroundColor;
		const lightListOverflowOk = noOverflow();
		document.documentElement.dataset.theme = "dark";
		const darkDlgBg = getComputedStyle(document.querySelector("dialog")).backgroundColor;
		const darkListOverflowOk = noOverflow();
		document.documentElement.dataset.theme = "light";

		// Click "Morning Brief" preset -> opens TemplateImport -> Cancel returns focus to the remounted preset button
		document.querySelector(".new-bot-preset")?.click();
		await wait(
			() => document.querySelector(".template-dialog #template-title")?.textContent === "Morning Brief",
		);
		const cancelBtn = [...document.querySelectorAll(".template-dialog .modal-actions button")].find(
			(btn) => btn.textContent === "Cancel",
		);
		cancelBtn?.click();
		const returnedToList = await wait(
			() => document.querySelectorAll(".new-bot-preset").length === 5,
		);
		const activeEl = document.activeElement;
		const focusReturnedToPreset =
			returnedToList &&
			activeEl instanceof HTMLButtonElement &&
			activeEl.isConnected &&
			activeEl.classList.contains("new-bot-preset") &&
			activeEl.querySelector(".new-bot-preset-name")?.textContent === "Morning Brief";

		// Click "Morning Brief" preset again -> opens TemplateImport (nothing created before Add bot)
		const morningBtn = document.querySelector(".new-bot-preset");
		morningBtn?.click();
		const detailsShown = await wait(
			() => document.querySelector(".template-dialog #template-title")?.textContent === "Morning Brief",
		);
		const markerText = document.querySelector(".template-unverified")?.textContent ?? "";
		const warningText = document.querySelector(".template-warning")?.textContent ?? "";
		const instructionsText = document.querySelector(".template-text")?.textContent ?? "";
		const notCreatedYet = (await api.bots()).length === 1;

		document.documentElement.dataset.theme = "dark";
		const darkDetailsOverflowOk = noOverflow();
		document.documentElement.dataset.theme = "light";
		const lightDetailsOverflowOk = noOverflow();

		// Click "Add bot" -> POST /api/templates/import -> bot created
		const addBtn = [...document.querySelectorAll(".template-dialog .modal-actions button")].find(
			(btn) => btn.textContent === "Add bot",
		);
		addBtn?.click();
		const imported = await wait(() => document.querySelector("#created-slug")?.textContent === "morning-brief");

		note(
			"desktop=" +
				(listLoaded &&
					presetsMatch &&
					lightDlgBg !== darkDlgBg &&
					lightListOverflowOk &&
					darkListOverflowOk &&
					focusReturnedToPreset &&
					detailsShown &&
					markerText === "Built-in template" &&
					!warningText.includes("outside this computer") &&
					instructionsText.includes("morning briefing assistant") &&
					notCreatedYet &&
					darkDetailsOverflowOk &&
					lightDetailsOverflowOk &&
					imported &&
					createdBot?.slug === "morning-brief"),
		);
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 400));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

async function startAuthProxy(
	targetPort: number,
	cookie: string,
): Promise<{ port: number; close(): Promise<void> }> {
	const proxy = http.createServer((req, res) => {
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string") headers[k] = v;
		}
		headers.host = `127.0.0.1:${targetPort}`;
		headers.cookie = cookie;
		if (headers.origin) headers.origin = `http://127.0.0.1:${targetPort}`;
		const upstream = http.request(
			{ hostname: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers },
			(upRes) => {
				res.writeHead(upRes.statusCode ?? 500, upRes.headers);
				upRes.pipe(res);
			},
		);
		upstream.on("error", (err) => {
			res.writeHead(502);
			res.end(String(err));
		});
		req.pipe(upstream);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
	const addr = proxy.address();
	if (!addr || typeof addr === "string") throw new Error("proxy bind failed");
	return {
		port: addr.port,
		close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
	};
}

test("Starter presets (browser E2E): NewBotDialog -> preset -> TemplateImport ('Built-in template') -> Add bot in Light, Dark, and Mobile 390px", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pibot-presets-browser-"));
	const uiDir = path.join(workDir, "ui");
	const dataDir = path.join(workDir, "data");
	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	let web: WebServer | undefined;
	let proxy: Awaited<ReturnType<typeof startAuthProxy>> | undefined;
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			format: "esm",
			jsx: "automatic",
			outfile: path.join(uiDir, "app.js"),
			logLevel: "silent",
		});
		await buildUiCss(path.join(uiDir, "app.css"));
		writeFileSync(
			path.join(uiDir, "index.html"),
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Presets E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		const now = Date.UTC(2026, 11, 8, 12, 0);
		bot = await openFauxBot(dataDir, { now: () => now });
		const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie);

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=12000", "--window-size=1280,800"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /desktop=true/);

		// Verify bot was persisted on the server with allowHosts: []
		const botsRes = await fetch(`http://127.0.0.1:${proxy.port}/api/bots`);
		assert.equal(botsRes.status, 200);
		const botsJson = (await botsRes.json()) as {
			bots: { slug: string; name: string; hosts: string[]; role: string }[];
		};
		const created = botsJson.bots.find((b) => b.slug === "morning-brief");
		assert.ok(created, "morning-brief bot created via /api/templates/import");
		assert.equal(created.name, "Morning Brief");
		assert.deepEqual(created.hosts, []);
		assert.match(created.role, /morning briefing assistant/);

		// Mobile 390x844 viewport: zero horizontal overflow on preset list and TemplateImport
		const mobileStdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/?mode=mobile`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000", "--window-size=390,844"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const mobileReport = mobileStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`mobileReport: ${mobileReport}`);
		assert.doesNotMatch(mobileReport, /ERROR=/);
		assert.match(mobileReport, /mobile=true/);
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
