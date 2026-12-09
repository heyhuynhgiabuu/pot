// Real-browser E2E/DOM test for Phase A+ Slice 1 against an ephemeral in-test server (Light & Dark themes):
// verifies JobCard Markdown rendering from GET /api/bots/pi/messages, Quiet Hours toggle & save in
// Settings › General › On your phone, and Routine card notify/skill badges, Instructions fold, and confirmed Delete.
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { signIn } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JobCard } from "./web/src/Jobs.tsx";
import { RoutinesSection } from "./web/src/Routines.tsx";
import { GeneralPage } from "./web/src/SettingsPages.tsx";
import { api } from "./web/src/api.ts";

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

function setNativeInput(input, value) {
	const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
	desc.set.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	input.dispatchEvent(new Event("change", { bubbles: true }));
}

void (async () => {
	const rootEl = document.querySelector("#root");
	try {
		// 1. JobCard Markdown rendering from real /api/bots/pi/messages
		const msgPage = await api.messages("pi");
		const jobEntry = msgPage.entries.find((e) => e.kind === "job-result");
		const jobHost = document.createElement("div");
		jobHost.className = "transcript";
		rootEl.append(jobHost);
		const jobRoot = createRoot(jobHost);
		flushSync(() =>
			jobRoot.render(
				createElement(JobCard, {
					slug: "pi",
					entry: jobEntry.id,
					title: jobEntry.title,
					status: jobEntry.status,
					summary: jobEntry.summary,
					onUnauthorized: () => {},
				}),
			),
		);
		await new Promise((resolve) => setTimeout(resolve, 40));
		const summaryEl = jobHost.querySelector(".job-summary");
		const strongText = summaryEl?.querySelector("strong")?.textContent ?? "";
		const tableRows = summaryEl?.querySelectorAll("table tbody tr").length ?? 0;
		const hasCodeBlock = summaryEl?.querySelector("pre code") !== null;
		const hasRawScript = summaryEl?.querySelector("script") !== null;
		const escapedScript = (summaryEl?.textContent ?? "").includes("<script>alert(1)</script>");
		note(
			"jobMd=" +
				(strongText === "Daily Digest" &&
					tableRows === 1 &&
					hasCodeBlock &&
					!hasRawScript &&
					escapedScript),
		);

		// Check Light & Dark themes on JobCard
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(jobHost.querySelector(".job-card")).backgroundColor;
		const lightInk = getComputedStyle(document.body).color;
		const lightOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;

		document.documentElement.dataset.theme = "dark";
		const darkBg = getComputedStyle(jobHost.querySelector(".job-card")).backgroundColor;
		const darkInk = getComputedStyle(document.body).color;
		const darkOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		note(
			"themes=" +
				(lightBg !== darkBg && lightInk !== darkInk && !lightOverflow && !darkOverflow),
		);
		document.documentElement.dataset.theme = "light";

		// 2. Quiet Hours toggle & save in Settings › General › On your phone
		const settingsModal = document.createElement("div");
		settingsModal.className = "settings-modal";
		const settingsPage = document.createElement("div");
		settingsPage.className = "settings-page";
		settingsModal.append(settingsPage);
		rootEl.append(settingsModal);
		const settingsRoot = createRoot(settingsPage);
		flushSync(() =>
			settingsRoot.render(
				createElement(GeneralPage, {
					onUnauthorized: () => {},
					onSignOutEverywhere: async () => undefined,
					pushStatus: "off",
					pushState: { iosInstall: false, secure: true },
					initialModelGroups: [{ provider: "test", providerLabel: "Test", models: [{ id: "m1", name: "M1" }] }],
					bots: [{ slug: "pi", name: "Pi", role: "", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "bot", sandboxed: true, primary: true, pinned: false, pinnedAt: null, hidden: false, nextRun: null }],
				}),
			),
		);

		const qhLoaded = await wait(() => settingsPage.querySelector('[aria-label="Quiet hours"]') !== null);
		const qhSwitch = settingsPage.querySelector('[aria-label="Quiet hours"]');
		const initialOff = qhSwitch?.getAttribute("aria-checked") === "false";
		qhSwitch?.click();
		const qhInputsShown = await wait(() => settingsPage.querySelector('input[name="quietHoursStart"]') !== null);
		const startInput = settingsPage.querySelector('input[name="quietHoursStart"]');
		const endInput = settingsPage.querySelector('input[name="quietHoursEnd"]');
		const defaultTimes = startInput?.value === "22:00" && endInput?.value === "07:00";
		setNativeInput(startInput, "21:30");
		setNativeInput(endInput, "06:30");
		const saveBtn = settingsPage.querySelector('.quiet-hours-form button[type="submit"]');
		await wait(() => saveBtn && !saveBtn.disabled);
		saveBtn.click();
		const savedNotice = await wait(() =>
			[...settingsPage.querySelectorAll('.quiet-hours [role="status"]')].some((el) =>
				el.textContent?.includes("Saved."),
			),
		);
		note("quietHours=" + (qhLoaded && initialOff && qhInputsShown && defaultTimes && savedNotice));

		// 3. Routine card badges, Instructions fold, and confirmed Delete
		const routinesHost = document.createElement("div");
		routinesHost.className = "settings-page";
		rootEl.append(routinesHost);
		const routinesRoot = createRoot(routinesHost);
		flushSync(() =>
			routinesRoot.render(
				createElement(RoutinesSection, {
					slug: "pi",
					botName: "Pi",
					onUnauthorized: () => {},
				}),
			),
		);
		const routinesLoaded = await wait(() => routinesHost.querySelectorAll("li.routine").length === 2);
		const rows = [...routinesHost.querySelectorAll("li.routine")];
		const r1Row = rows[0];
		const r2Row = rows[1];
		const r1Badges = [...(r1Row?.querySelectorAll(".routine-badge") ?? [])].map((el) => el.textContent);
		const r2Badges = [...(r2Row?.querySelectorAll(".routine-badge") ?? [])].map((el) => el.textContent);
		const foldSummary = r1Row?.querySelector(".routine-instructions summary");
		foldSummary?.click();
		const promptShown = r1Row?.querySelector(".routine-prompt")?.textContent === "Read inbox and summarize.";

		const delBtn = [...(r1Row?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Delete");
		delBtn?.click();
		const dialogShown = await wait(() => document.querySelector("dialog[open]") !== null);
		const dialog = document.querySelector("dialog[open]");
		const cancelFocused = document.activeElement?.textContent === "Cancel";
		const confirmBtn = [...(dialog?.querySelectorAll(".modal-actions button") ?? [])].find(
			(b) => b.textContent === "Delete",
		);
		confirmBtn?.click();
		const deletedFromDom = await wait(() => routinesHost.querySelectorAll("li.routine").length === 1);
		const remainingName = routinesHost.querySelector("li.routine h4")?.textContent ?? "";
		note(
			"routines=" +
				(routinesLoaded &&
					r1Badges.includes("Silent") &&
					r1Badges.includes("Skill: inbox-triage") &&
					r2Badges.includes("Always") &&
					promptShown &&
					dialogShown &&
					cancelFocused &&
					deletedFromDom &&
					remainingName === "Daily news"),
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

test("Phase A+ Slice 1 (browser E2E): JobCard Markdown, Quiet Hours UI, Routine badges/Instructions/Delete in Light & Dark", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pibot-s1-browser-"));
	const uiDir = path.join(workDir, "ui");
	const dataDir = path.join(workDir, "data");
	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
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
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>S1 E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		const now = Date.UTC(2026, 10, 15, 12, 0);
		const opened = await openFauxBot(dataDir, { now: () => now });
		bot = opened;
		await opened.setOwnerTimezone("Asia/Ho_Chi_Minh");
		await opened.harness.commit(async (tx) => {
			await tx.appendEntry(opened.root.id, {
				kind: "pibot.job-result",
				data: {
					jobId: "j1",
					title: "Routine: Morning check",
					status: "done",
					summary:
						"**Daily Digest**\n\n| Item | Status |\n| --- | --- |\n| Mail | Ok |\n\n```ts\nconst ok = true;\n```\n\n<script>alert(1)</script>",
					routine: true,
					at: now,
				},
			});
			await opened.routines.ops.create(
				tx,
				opened.root.id,
				{
					name: "Inbox watch",
					prompt: "Read inbox and summarize.",
					skill: "inbox-triage",
					notify: "silent",
					schedule: { kind: "daily", time: "08:00" },
				},
				now,
				1,
			);
			await opened.routines.ops.create(
				tx,
				opened.root.id,
				{
					name: "Daily news",
					prompt: "Fetch headlines.",
					notify: "always",
					schedule: { kind: "daily", time: "09:00" },
				},
				now,
				2,
			);
		}, ctx);

		const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie);

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=10000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /jobMd=true/);
		assert.match(report, /themes=true/);
		assert.match(report, /quietHours=true/);
		assert.match(report, /routines=true/);

		// Verify server persisted both mutations
		const qhRes = await fetch(`http://127.0.0.1:${proxy.port}/api/settings/quiet-hours`);
		assert.equal(qhRes.status, 200);
		assert.deepEqual(await qhRes.json(), {
			enabled: true,
			start: "21:30",
			end: "06:30",
			timezone: "Asia/Ho_Chi_Minh",
		});

		const routinesRes = await fetch(`http://127.0.0.1:${proxy.port}/api/bots/pi/routines`);
		assert.equal(routinesRes.status, 200);
		const routinesBody = (await routinesRes.json()) as { routines: { id: string; name: string }[] };
		assert.deepEqual(
			routinesBody.routines.map((r) => r.id),
			["r2"],
		);
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
