// Headless Chrome DOM test for CustomProviderModal (web/src/CustomProviderModal.tsx + real app.css):
// covers progressive-disclosure inline editing, focus preservation on Model ID edit, uniform submit validation
// with auto-expanding collapsed invalid rows and focus transfer, duplicate-ID resolution, remove cleanup,
// fetchModels smart-merge + React 19 error clearing/flagging, light/dark token rendering, and true 390x844
// mobile viewport layout (via iframe to bypass macOS Chrome's 500px window floor). Skipped when Chrome is absent.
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
import { CustomProviderModal } from "./web/src/CustomProviderModal.tsx";

const out = [];
const note = (value) => out.push(value);
const setNativeValue = (el, value) => {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
	setter.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
};
const blurEl = (el) => {
	el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
	el.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
};
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};

let discoverReply = { models: [] };
window.fetch = (url) => {
	const target = String(url);
	if (target === "/api/settings/models/custom/discover") {
		return Promise.resolve(Response.json(discoverReply));
	}
	if (target.startsWith("/api/settings/models/custom")) {
		return Promise.resolve(Response.json({ provider: { id: "hive", hasKey: true, models: [] } }));
	}
	return Promise.resolve(Response.json({}));
};

const existing = {
	id: "hive",
	name: "Hive",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:11434/v1",
	hasKey: true,
	models: [
		{ id: "alpha", reasoning: true, contextWindow: 200000, maxTokens: 16000 },
		{ id: "beta", reasoning: false, contextWindow: 256000, maxTokens: 200000 },
	],
};

void (async () => {
	try {
		const isMobile = window.__MODE__ === "mobile";
		const mount = document.querySelector("#root");
		const appRoot = createRoot(mount);
		const render = (provider) => {
			flushSync(() =>
				appRoot.render(
					createElement(CustomProviderModal, {
						existing: provider,
						onSaved: () => note("saved"),
						onClose: () => {},
						onUnauthorized: () => {},
					}),
				),
			);
		};

		if (isMobile) {
			document.documentElement.setAttribute("data-theme", "light");
			render(existing);
			const mounted = await wait(() => document.querySelectorAll(".custom-provider-model-row").length === 2);
			note("mobileMounted=" + mounted);
			note("mobileInnerW=" + window.innerWidth);
			// Expand first row so spec inputs, reasoning label, and remove button are all measured at 390px.
			document.querySelector(".custom-provider-model-edit").click();
			const expanded = await wait(() => document.querySelectorAll(".custom-provider-model-editor").length === 1);
			note("mobileExpanded=" + expanded);
			const fetchBtn = document.querySelector(".custom-provider-secondary.small");
			const editBtn = document.querySelector(".custom-provider-model-edit");
			const addBtn = document.querySelector(".custom-provider-model-add button");
			const removeBtn = document.querySelector(".custom-provider-model-remove");
			const urlInput = document.querySelector("#custom-provider-url");
			const apiSelect = document.querySelector("#custom-provider-api");
			const clearCb = document.querySelector("#custom-provider-clear-key");
			const clearLabel = document.querySelector('label[for="custom-provider-clear-key"]');
			const reasonCb = document.querySelector(".custom-provider-reasoning input[type='checkbox']");
			const reasonLabel = document.querySelector(".custom-provider-reasoning label");
			const specInputs = [...document.querySelectorAll(".custom-provider-spec-input")];
			const dialog = document.querySelector("dialog");
			const overflow =
				dialog.scrollWidth > dialog.clientWidth ||
				document.documentElement.scrollWidth > window.innerWidth;
			note("mobileFetchH=" + fetchBtn.offsetHeight);
			note("mobileEditH=" + editBtn.offsetHeight);
			note("mobileAddH=" + addBtn.offsetHeight);
			note("mobileRemoveH=" + removeBtn.offsetHeight);
			note("mobileUrlFont=" + getComputedStyle(urlInput).fontSize);
			note("mobileApiFont=" + getComputedStyle(apiSelect).fontSize);
			note("mobileSpecAllOk=" + (specInputs.length === 4 && specInputs.every((el) => el.offsetHeight >= 44 && getComputedStyle(el).fontSize === "16px")));
			note("mobileClearCbW=" + clearCb.offsetWidth);
			note("mobileClearLabelH=" + clearLabel.offsetHeight);
			note("mobileReasonCbW=" + reasonCb.offsetWidth);
			note("mobileReasonLabelH=" + reasonLabel.offsetHeight);
			note("mobileOverflow=" + overflow);
			document.body.dataset.done = "1";
			document.body.textContent = out.join("\\n");
			return;
		}

		// Desktop dark + interactive checks
		document.documentElement.setAttribute("data-theme", "dark");
		render(existing);
		const mounted = await wait(() => document.querySelectorAll(".custom-provider-model-row").length === 2);
		note("mounted=" + mounted);

		const editButtons = () => [...document.querySelectorAll(".custom-provider-model-edit")];
		note("initialCollapsed=" + editButtons().every((b) => b.getAttribute("aria-expanded") === "false"));
		note("noDanglingAriaControls=" + editButtons().every((b) => !b.hasAttribute("aria-controls")));
		note("checkboxDarkW=" + document.querySelector("#custom-provider-clear-key").offsetWidth);
		note("desktopRemoveH=" + document.querySelector(".custom-provider-model-remove").offsetHeight);

		// Expand alpha and edit Model ID without losing focus
		editButtons()[0].click();
		const alphaExpanded = await wait(() => document.querySelectorAll(".custom-provider-model-editor").length === 1);
		note("alphaExpanded=" + alphaExpanded);
		const alphaIdInput = document.querySelector(".custom-provider-mono-input");
		note("expandedAriaControls=" + Boolean(editButtons()[0].getAttribute("aria-controls")));
		alphaIdInput.focus();
		setNativeValue(alphaIdInput, "alpha-renamed");
		const renamed = await wait(() => document.querySelector(".custom-provider-mono-input")?.value === "alpha-renamed");
		note("renamed=" + renamed);
		note("focusPreservedOnRename=" + (document.activeElement === document.querySelector(".custom-provider-mono-input")));

		// Duplicate ID check + clearing both rows on resolution
		setNativeValue(alphaIdInput, "beta");
		blurEl(alphaIdInput);
		const dupShown = await wait(() => document.querySelector(".custom-provider-model-errors .field-error")?.textContent === "Duplicate model ID.");
		note("dupErrorShown=" + dupShown);
		setNativeValue(alphaIdInput, "alpha-1");
		const dupCleared = await wait(() => !document.querySelector(".custom-provider-model-errors .field-error"));
		note("dupErrorCleared=" + dupCleared);

		// Clearing Context limit on beta (pre-existing maxTokens: 200000) flags maxTokens on blur
		editButtons()[1].click();
		await wait(() => document.querySelectorAll(".custom-provider-model-editor").length === 2);
		const betaEditor = document.querySelectorAll(".custom-provider-model-editor")[1];
		const betaCtx = betaEditor.querySelectorAll(".custom-provider-spec-input.tnum")[0];
		setNativeValue(betaCtx, "");
		blurEl(betaCtx);
		const betaFlagged = await wait(() => Boolean(betaEditor.querySelector(".field-error")?.textContent?.includes("exceed context window")));
		note("betaPreexistingMaxFlagged=" + betaFlagged);

		// Fetch models smart-merge: backfilling larger contextWindow clears stale beta error;
		// backfilling smaller contextWindow on gamma flags gamma maxTokens immediately (React 19 batching!).
		const addInput = document.querySelector("#custom-provider-model-input");
		setNativeValue(addInput, "gamma");
		document.querySelector(".custom-provider-model-add button").click();
		await wait(() => document.querySelectorAll(".custom-provider-model-row").length === 3);
		const gammaEditor = document.querySelectorAll(".custom-provider-model-editor")[2];
		const gammaMax = gammaEditor.querySelectorAll(".custom-provider-spec-input.tnum")[1];
		setNativeValue(gammaMax, "100k");
		blurEl(gammaMax);
		discoverReply = {
			models: [
				{ id: "beta", contextWindow: 256000 },
				{ id: "gamma", contextWindow: 64000 },
			],
		};
		document.querySelector(".custom-provider-secondary.small").click();
		await wait(() => Boolean(document.querySelector('[role="status"]')?.textContent?.includes("Found 2 models.")));
		note("betaErrorClearedByFetch=" + !betaEditor.querySelector(".field-error"));
		note("gammaErrorFlaggedByFetch=" + Boolean(gammaEditor.querySelector(".field-error")?.textContent?.includes("exceed context window")));

		// Remove gamma cleans up error & row
		document.querySelectorAll(".custom-provider-model-remove")[2].click();
		const gammaRemoved = await wait(() => document.querySelectorAll(".custom-provider-model-row").length === 2);
		note("gammaRemoved=" + gammaRemoved);

		// Re-open beta with an invalid limit while collapsed, clear expanded alpha Model ID to "",
		// and submit: submit() must run uniform inline validation, auto-expand collapsed beta, and focus alpha ID.
		setNativeValue(betaCtx, "64k");
		blurEl(betaCtx);
		editButtons()[1].click();
		const betaCollapsed = await wait(() => document.querySelectorAll(".custom-provider-model-editor").length === 1);
		note("betaCollapsedBeforeSubmit=" + betaCollapsed);
		setNativeValue(alphaIdInput, "");
		document.querySelector(".custom-provider-form").requestSubmit();
		const uniformOk = await wait(
			() =>
				document.querySelectorAll(".custom-provider-model-editor").length === 2 &&
				document.querySelector(".custom-provider-model-errors .field-error")?.textContent === "Enter a model ID." &&
				document.activeElement === alphaIdInput,
		);
		note("uniformSubmitAutoExpandedAndFocused=" + uniformOk);

		// Switch to light theme check & verify token contrast surface changed
		const darkBg = getComputedStyle(document.querySelector("dialog")).backgroundColor;
		document.documentElement.setAttribute("data-theme", "light");
		const lightBg = getComputedStyle(document.querySelector("dialog")).backgroundColor;
		note("themeChanged=" + (darkBg !== lightBg));

		document.body.dataset.done = "1";
		document.body.textContent = out.join("\\n");
	} catch (error) {
		document.body.dataset.done = "1";
		document.body.textContent = "ERROR: " + (error instanceof Error ? error.stack || error.message : String(error));
	}
})();
`;

async function runMode(
	t: import("node:test").TestContext,
	mode: "desktop" | "mobile",
): Promise<string> {
	const chrome = findChromeOrSkip(t);
	if (!chrome) return "";
	const dir = mkdtempSync(path.join(os.tmpdir(), `pot-custom-modal-${mode}-`));
	try {
		await buildUiCss(path.join(dir, "app.css"));
		const jsOut = path.join(dir, "bundle.js");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "modal-browser.ts" },
			bundle: true,
			platform: "browser",
			format: "iife",
			jsx: "automatic",
			outfile: jsOut,
			logLevel: "silent",
		});
		const pageFile = path.join(dir, "index.html");
		let targetUrl = pathToFileURL(pageFile).href;
		if (mode === "mobile") {
			// Headless Chrome floors window width at 500px; a same-origin srcdoc iframe forces true 390x844 media queries.
			const hostFile = path.join(dir, "host.html");
			writeFileSync(
				hostFile,
				'<!doctype html><title>CustomProviderModal mobile fixture</title><iframe id="phone" width="390" height="844" srcdoc="<!doctype html><html><head><meta charset=utf-8><meta name=viewport content=\'width=device-width,initial-scale=1\'><link rel=stylesheet href=app.css><style>*{animation:none!important}</style></head><body><div id=root></div><script>window.__MODE__=\'mobile\';</script><script defer src=bundle.js></script></body></html>"></iframe><script>const poll=setInterval(()=>{const b=document.getElementById("phone").contentDocument?.body;if(b?.dataset.done==="1"){clearInterval(poll);document.body.textContent=b.textContent;document.body.dataset.done="1";}},25);</script>',
			);
			targetUrl = pathToFileURL(hostFile).href;
		} else {
			writeFileSync(
				pageFile,
				`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script>window.__MODE__=${JSON.stringify(mode)};</script><script src="bundle.js"></script></body></html>`,
			);
		}
		const winSize = mode === "mobile" ? "--window-size=600,900" : "--window-size=1280,800";
		return await dumpDom({
			chrome,
			url: targetUrl,
			workDir: dir,
			readyPattern: /data-done="1"/,
			extraArgs: [winSize, "--virtual-time-budget=10000"],
			diagnostic: (msg) => t.diagnostic(msg),
		});
	} finally {
		const warn = await removeTempDir(dir);
		if (warn) t.diagnostic(warn);
	}
}

test("CustomProviderModal browser desktop: inline edit, focus preservation, duplicate/blur/fetch validation, and light/dark themes", async (t) => {
	const dom = await runMode(t, "desktop");
	if (!dom) return;
	for (const expected of [
		"mounted=true",
		"initialCollapsed=true",
		"noDanglingAriaControls=true",
		"checkboxDarkW=16",
		"desktopRemoveH=28",
		"alphaExpanded=true",
		"expandedAriaControls=true",
		"renamed=true",
		"focusPreservedOnRename=true",
		"dupErrorShown=true",
		"dupErrorCleared=true",
		"betaPreexistingMaxFlagged=true",
		"betaErrorClearedByFetch=true",
		"gammaErrorFlaggedByFetch=true",
		"gammaRemoved=true",
		"betaCollapsedBeforeSubmit=true",
		"uniformSubmitAutoExpandedAndFocused=true",
		"themeChanged=true",
	]) {
		assert.ok(dom.includes(expected), `missing ${expected} in:\n${dom.slice(-1400)}`);
	}
	assert.doesNotMatch(dom, /ERROR:/);
});

test("CustomProviderModal browser mobile (true 390x844 iframe): 44px targets, 16px inputs, 16px checkboxes, and zero horizontal overflow", async (t) => {
	const dom = await runMode(t, "mobile");
	if (!dom) return;
	for (const expected of [
		"mobileMounted=true",
		"mobileInnerW=390",
		"mobileExpanded=true",
		"mobileFetchH=44",
		"mobileEditH=44",
		"mobileAddH=44",
		"mobileRemoveH=44",
		"mobileUrlFont=16px",
		"mobileApiFont=16px",
		"mobileSpecAllOk=true",
		"mobileClearCbW=16",
		"mobileClearLabelH=44",
		"mobileReasonCbW=16",
		"mobileReasonLabelH=44",
		"mobileOverflow=false",
	]) {
		assert.ok(dom.includes(expected), `missing ${expected} in:\n${dom.slice(-1400)}`);
	}
	assert.doesNotMatch(dom, /ERROR:/);
});
