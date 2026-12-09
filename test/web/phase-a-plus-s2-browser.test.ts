// Real-browser E2E/DOM test for Phase A+ Slice 2 against an ephemeral in-test server (Light & Dark themes):
// verifies Memory Add/Edit/Delete + `until` + `by` in Settings › <Bot> › Memory, Skills View/Create/Edit/Delete/
// Duplicate-from-bundled in Settings › Skills, and RoutineRow skill jump link with zero horizontal overflow.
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
import { BotMemoryDoc } from "../../src/core/memory.ts";
import { listBundledSkills, writeSkillFile } from "../../src/core/skills.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { signIn } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemorySection } from "./web/src/Panels.tsx";
import { SettingsView } from "./web/src/Settings.tsx";
import { parsePlace } from "./web/src/settings.ts";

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

function setNativeValue(el, value) {
	const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	const desc = Object.getOwnPropertyDescriptor(proto, "value");
	desc.set.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function HarnessApp({ bots }) {
	const [place, setPlace] = useState(() => {
		const p = parsePlace(location.hash);
		return p.page === "chat" ? { page: "bot", slug: "pi" } : p;
	});
	useEffect(() => {
		const onHash = () => {
			const p = parsePlace(location.hash);
			if (p.page !== "chat") setPlace(p);
		};
		window.addEventListener("hashchange", onHash);
		return () => window.removeEventListener("hashchange", onHash);
	}, []);
	return createElement(SettingsView, {
		place,
		bots,
		narrow: false,
		busyOf: () => false,
		onBack: () => {},
		onReplace: () => {},
		onChanged: () => {},
		onDeleted: () => {},
		onUnauthorized: () => {},
		focusSites: 0,
		onFocusedSites: () => {},
	});
}

void (async () => {
	const rootEl = document.querySelector("#root");
	try {
		const bots = [
			{
				slug: "pi",
				name: "Pi",
				role: "Assistant",
				busy: false,
				failed: false,
				lastActivityAt: 0,
				preview: "",
				hosts: [],
				hostsSource: "bot",
				sandboxed: true,
				primary: true,
				pinned: false,
				pinnedAt: null,
				hidden: false,
				nextRun: null,
			},
		];
		const appRoot = createRoot(rootEl);
		location.hash = "#/settings/bots/pi";
		flushSync(() => appRoot.render(createElement(HarnessApp, { bots })));

		// 1. Memory CRUD in Settings › Pi › Memory
		const memLoaded = await wait(() => rootEl.querySelectorAll("#memory .note-row").length === 1);
		const initialText = rootEl.querySelector("#memory .note-row")?.textContent ?? "";
		const showsByAndUntil = initialText.includes("Saved by Pi") && initialText.includes("Until 2026-12-01");

		// Add a shared note with expiry
		const sharedRadio = [...rootEl.querySelectorAll("#memory .memory-scope-fieldset input[type=radio]")][1];
		sharedRadio?.click();
		const addArea = rootEl.querySelector("#memory .memory-add-form textarea");
		const addDate = rootEl.querySelector("#memory .memory-add-form input[type=date]");
		setNativeValue(addArea, "In Da Nang for sprint");
		setNativeValue(addDate, "2026-12-05");
		rootEl.querySelector("#memory .memory-add-form button[type=submit]")?.click();
		const addedShared = await wait(() =>
			[...rootEl.querySelectorAll("#memory .note-row")].some((el) =>
				el.textContent?.includes("In Da Nang for sprint") &&
				el.textContent?.includes("Saved by you") &&
				el.textContent?.includes("Until 2026-12-05"),
			),
		);

		// Edit the initial bot note (update text and clear until)
		const piNoteRow = [...rootEl.querySelectorAll("#memory .note-row")].find((el) =>
			el.textContent?.includes("Initial bot note"),
		);
		const editBtn = [...(piNoteRow?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Edit");
		editBtn?.click();
		const editFormShown = await wait(() => rootEl.querySelector("#memory .memory-edit-form") !== null);
		const editArea = rootEl.querySelector("#memory .memory-edit-form textarea");
		setNativeValue(editArea, "Updated bot note");
		const clearExpiryBtn = [...rootEl.querySelectorAll("#memory .memory-edit-form button")].find(
			(b) => b.textContent === "Clear",
		);
		clearExpiryBtn?.click();
		await wait(() => rootEl.querySelector('#memory .memory-edit-form input[type="date"]')?.value === "");
		rootEl.querySelector("#memory .memory-edit-form button[type=submit]")?.click();
		const editedOk = await wait(() =>
			[...rootEl.querySelectorAll("#memory .note-row")].some(
				(el) => el.textContent?.includes("Updated bot note") && !el.textContent?.includes("Until 2026-12-01"),
			),
		);

		// Delete the updated bot note via Cancel-first <Modal>
		const updatedRow = [...rootEl.querySelectorAll("#memory .note-row")].find((el) =>
			el.textContent?.includes("Updated bot note"),
		);
		const delBtn = [...(updatedRow?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Delete");
		delBtn?.click();
		const delModal = await wait(() =>
			[...document.querySelectorAll("dialog[open]")].some((d) =>
				d.textContent?.includes("Delete this note?"),
			),
		);
		const memDialog = [...document.querySelectorAll("dialog[open]")].find((d) =>
			d.textContent?.includes("Delete this note?"),
		);
		const memCancelFocused = document.activeElement?.textContent === "Cancel";
		const memConfirmDel = [...(memDialog?.querySelectorAll(".modal-actions button") ?? [])].find(
			(b) => b.textContent === "Delete",
		);
		memConfirmDel?.click();
		const deletedNoteOk = await wait(() =>
			![...rootEl.querySelectorAll("#memory .note-row")].some((el) =>
				el.textContent?.includes("Updated bot note"),
			),
		);
		note(
			"memory=" +
				(memLoaded &&
					showsByAndUntil &&
					addedShared &&
					editFormShown &&
					editedOk &&
					delModal &&
					memCancelFocused &&
					deletedNoteOk),
		);

		// 2. RoutineRow skill jump link -> Settings › Skills focused on that skill
		const skillLink = await wait(() => rootEl.querySelector(".routine-skill-link") !== null);
		const linkEl = rootEl.querySelector(".routine-skill-link");
		linkEl?.click();
		const jumpedToSkills = await wait(
			() =>
				location.hash.includes("#/settings/skills/") &&
				rootEl.querySelector("#skills .skill-detail") !== null &&
				(rootEl.querySelector("#skills .skill-preview")?.textContent ?? "").includes("Check calendar and inbox."),
		);
		note("routineJump=" + (skillLink && jumpedToSkills));

		// 3. Skills UI: Back to list, tabs (Bundled, Shared, Per bot), Duplicate from bundled, Create, Edit, Delete
		const backBtn = [...rootEl.querySelectorAll("#skills button")].find((b) =>
			b.textContent?.includes("All skills"),
		);
		backBtn?.click();
		await wait(() => rootEl.querySelector("#skills .skills-tabs") !== null);

		const bundledTab = [...rootEl.querySelectorAll("#skills .skills-tabs button")].find((b) =>
			b.textContent?.includes("Bundled"),
		);
		bundledTab?.click();
		const bundledListed = await wait(() => rootEl.querySelectorAll("#skills .skill-row").length > 0);
		const firstBundledRow = rootEl.querySelector("#skills .skill-row");
		const bundledName = firstBundledRow?.querySelector("strong")?.textContent ?? "";
		const viewBundledBtn = [...(firstBundledRow?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "View",
		);
		viewBundledBtn?.click();
		const bundledReadOnly = await wait(
			() =>
				rootEl.querySelector("#skills .skill-detail")?.textContent?.includes("Bundled (read-only)") &&
				rootEl.querySelector("#skills .skill-detail")?.textContent?.includes("Duplicate to customize"),
		);
		const dupBtn = [...rootEl.querySelectorAll("#skills button")].find((b) =>
			b.textContent?.includes("Duplicate to customize"),
		);
		dupBtn?.click();
		const dupFormShown = await wait(() => rootEl.querySelector("#skills .skill-form") !== null);
		const dupNameInput = rootEl.querySelector('#skills .skill-form input[type="text"]');
		const dupPrefilled = dupNameInput?.value === bundledName + "-custom";
		rootEl.querySelector('#skills .skill-form button[type="submit"]')?.click();
		const dupSaved = await wait(
			() =>
				rootEl.querySelector("#skills .skill-detail h3")?.textContent === bundledName + "-custom",
		);

		// Return to list, switch to Shared tab, Create a new skill, Edit it, Delete it
		const backBtn2 = [...rootEl.querySelectorAll("#skills button")].find((b) =>
			b.textContent?.includes("All skills"),
		);
		backBtn2?.click();
		await wait(() => rootEl.querySelector("#skills .skills-tabs") !== null);

		// Create new skill
		const newSkillBtn = [...rootEl.querySelectorAll("#skills button")].find((b) =>
			b.textContent?.includes("New skill"),
		);
		newSkillBtn?.click();
		await wait(() => rootEl.querySelector("#skills .skill-form") !== null);
		const formInputs = [...rootEl.querySelectorAll('#skills .skill-form input[type="text"]')];
		setNativeValue(formInputs[0], "temp-notes");
		setNativeValue(formInputs[1], "Short description");
		setNativeValue(rootEl.querySelector("#skills .skill-form textarea"), "## Steps\\n- Step 1");
		rootEl.querySelector('#skills .skill-form button[type="submit"]')?.click();
		const createdSkillView = await wait(
			() => rootEl.querySelector("#skills .skill-detail h3")?.textContent === "temp-notes",
		);

		// Edit created skill
		const editSkillBtn = [...rootEl.querySelectorAll("#skills .skill-detail button")].find(
			(b) => b.textContent === "Edit",
		);
		editSkillBtn?.click();
		await wait(() => rootEl.querySelector("#skills .skill-form") !== null);
		setNativeValue(rootEl.querySelector("#skills .skill-form textarea"), "## Steps\\n- Step 1 updated");
		rootEl.querySelector('#skills .skill-form button[type="submit"]')?.click();
		const editedSkillView = await wait(() =>
			(rootEl.querySelector("#skills .skill-preview")?.textContent ?? "").includes("Step 1 updated"),
		);

		// Delete created skill via Cancel-first <Modal>
		const delSkillBtn = [...rootEl.querySelectorAll("#skills .skill-detail button")].find(
			(b) => b.textContent === "Delete",
		);
		delSkillBtn?.click();
		const skillDelModal = await wait(() =>
			[...document.querySelectorAll("dialog[open]")].some((d) =>
				d.textContent?.includes('Delete "temp-notes"?'),
			),
		);
		const skillDialog = [...document.querySelectorAll("dialog[open]")].find((d) =>
			d.textContent?.includes('Delete "temp-notes"?'),
		);
		const skillCancelFocused = document.activeElement?.textContent === "Cancel";
		const skillConfirmDel = [...(skillDialog?.querySelectorAll(".modal-actions button") ?? [])].find(
			(b) => b.textContent === "Delete",
		);
		skillConfirmDel?.click();
		const deletedSkillOk = await wait(
			() =>
				rootEl.querySelector("#skills .skills-tabs") !== null &&
				![...rootEl.querySelectorAll("#skills .skill-row strong")].some(
					(el) => el.textContent === "temp-notes",
				),
		);
		note(
			"skills=" +
				(bundledListed &&
					bundledReadOnly &&
					dupFormShown &&
					dupPrefilled &&
					dupSaved &&
					createdSkillView &&
					editedSkillView &&
					skillDelModal &&
					skillCancelFocused &&
					deletedSkillOk),
		);

		// 4. Light & Dark theme checks + zero horizontal overflow
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(rootEl.querySelector("#skills")).backgroundColor;
		const lightOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;

		document.documentElement.dataset.theme = "dark";
		const darkBg = getComputedStyle(rootEl.querySelector("#skills")).backgroundColor;
		const darkOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		note("themes=" + (lightBg !== darkBg && !lightOverflow && !darkOverflow));
		document.documentElement.dataset.theme = "light";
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

test("Phase A+ Slice 2 (browser E2E): Memory CRUD, Skills UI, and RoutineRow skill jump in Light & Dark", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pibot-s2-browser-"));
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
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>S2 E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		const now = Date.UTC(2026, 10, 15, 12, 0);
		const opened = await openFauxBot(dataDir, { now: () => now });
		bot = opened;
		await opened.setOwnerTimezone("Asia/Ho_Chi_Minh");

		// Seed 1 bot memory note with `by` & `until`, 1 bot skill, and 1 routine referencing that skill
		writeSkillFile(dataDir, "bot", "pi", {
			name: "morning-check",
			description: "Daily check routine guide",
			body: "## Steps\n1. Check calendar and inbox.",
		});
		await opened.harness.commit(async (tx) => {
			const mem = await tx.doc(BotMemoryDoc, opened.root.id);
			mem.notes.push({
				id: "b1",
				text: "Initial bot note",
				at: now,
				by: "pi",
				until: "2026-12-01",
			});
			mem.next = 2;
			await opened.routines.ops.create(
				tx,
				opened.root.id,
				{
					name: "Morning check",
					prompt: "Run morning check.",
					skill: "morning-check",
					notify: "on_change",
					schedule: { kind: "daily", time: "08:00" },
				},
				now,
				1,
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
			extraArgs: ["--virtual-time-budget=12000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /memory=true/);
		assert.match(report, /routineJump=true/);
		assert.match(report, /skills=true/);
		assert.match(report, /themes=true/);

		// Verify server persisted memory & skills mutations
		const memRes = await fetch(`http://127.0.0.1:${proxy.port}/api/memory`);
		assert.equal(memRes.status, 200);
		const memJson = (await memRes.json()) as {
			user: { text: string; by?: string; until?: string }[];
			bots: { pi: { text: string }[] };
		};
		assert.equal(memJson.bots.pi.length, 0);
		assert.equal(memJson.user.length, 1);
		assert.equal(memJson.user[0]?.text, "In Da Nang for sprint");
		assert.equal(memJson.user[0]?.by, "owner");
		assert.equal(memJson.user[0]?.until, "2026-12-05");

		const bundled = listBundledSkills()[0]?.name as string;
		const skillsRes = await fetch(`http://127.0.0.1:${proxy.port}/api/skills?include=all`);
		assert.equal(skillsRes.status, 200);
		const skillsJson = (await skillsRes.json()) as {
			shared: { name: string }[];
			bots: { pi: { name: string }[] };
		};
		assert.ok(skillsJson.shared.some((s) => s.name === `${bundled}-custom`));
		assert.ok(!skillsJson.shared.some((s) => s.name === "temp-notes"));
		assert.ok(skillsJson.bots.pi.some((s) => s.name === "morning-check"));
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
