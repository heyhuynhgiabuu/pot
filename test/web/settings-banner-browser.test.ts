// Mounted-DOM check of GeneralPage's live fetch path for the "Connect an AI account" banner (fails if
// `available.data ?? initialModelGroups` is mutated to `initialModelGroups`). Real headless Chrome; skipped when
// Chrome is not installed.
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
import { GeneralPage } from "./web/src/SettingsPages.tsx";

const out = [];
const note = (value) => out.push(value);
let availableGroups = [];
const realFetch = window.fetch;
window.fetch = (url, init) => {
	const path = String(url);
	if (path === "/api/settings/models/available") {
		return Promise.resolve(Response.json({ groups: availableGroups }));
	}
	if (path === "/api/settings/timezone") {
		return Promise.resolve(Response.json({ timezone: "UTC", autoDetected: true, detected: "UTC" }));
	}
	if (path === "/api/server") {
		return Promise.resolve(Response.json({ online: true, address: "http://127.0.0.1:8787", version: "0.0.0" }));
	}
	if (path === "/api/sessions") {
		return Promise.resolve(Response.json({ sessions: [] }));
	}
	return realFetch(url, init);
};
const waitFor = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
const bannerLink = () => document.querySelector('a[href="#/settings/models"]');

void (async () => {
	try {
		const root = createRoot(document.querySelector("#root"));
		flushSync(() => root.render(createElement(GeneralPage, {
			onUnauthorized: () => {},
			onSignOutEverywhere: async () => undefined,
		})));
		note("emptyBanner=" + (await waitFor(() => bannerLink()?.textContent === "Connect an AI account")));
		flushSync(() => root.unmount());

		availableGroups = [{ provider: "anthropic", providerLabel: "Anthropic", models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }] }];
		const root2 = createRoot(document.querySelector("#root"));
		flushSync(() => root2.render(createElement(GeneralPage, {
			onUnauthorized: () => {},
			onSignOutEverywhere: async () => undefined,
		})));
		await waitFor(() => document.querySelector(".tz-button") !== null);
		await new Promise((resolve) => setTimeout(resolve, 50));
		note("connectedBanner=" + Boolean(bannerLink()));
		flushSync(() => root2.unmount());
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.banner = out.join(" | ");
})();
`;

test("GeneralPage live fetch shows Connect an AI account banner when available models is empty and hides it once connected", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-banner-dom-"));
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
			'<!doctype html><title>General banner fixture</title><div id="root"></div><script defer src="fixture.js"></script>',
		);
		const stdout = await dumpDom({
			chrome,
			url: pathToFileURL(page).href,
			workDir: dir,
			readyPattern: /data-banner="[^"]*"/,
			extraArgs: ["--virtual-time-budget=5000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-banner="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&#x27;", "'")
			.replaceAll("&quot;", '"');
		t.diagnostic(`page: ${report}`);
		assert.ok(!report.includes("ERROR"), "the page script ran to its end");
		assert.match(report, /emptyBanner=true/, "live fetch of empty availableModels shows banner");
		assert.match(report, /connectedBanner=false/, "live fetch with a model hides banner");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
