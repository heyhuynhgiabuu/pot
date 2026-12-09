// Phone layout of Settings (layout slice 5), in real headless Chrome at 390px with the real app.css: Usage (with data
// and empty) and Vault mounted from the real components never scroll sideways, the Vault "More" menu stays on the
// screen, every primary control is 44px, the Usage chart is not drawn while the week is empty and the detail fold starts
// closed. Skipped when Chrome is not installed.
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
import { SpendLimitForm, UsageView } from "./web/src/SettingsPages.tsx";
import { UsageSection } from "./web/src/Panels.tsx";
import { VaultPage } from "./web/src/VaultPage.tsx";

const out = [];
const note = (value) => out.push(value);
const totals = (cost, tokens, calls = 1) => ({ input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, tokens, cost, calls, costKnown: true });
const none = () => ({ chat: totals(0, 0, 0), routine: totals(0, 0, 0), room: totals(0, 0, 0), helper: totals(0, 0, 0), job: totals(0, 0, 0) });
const days = ["16", "17", "18", "19", "20", "21", "22"].map((d) => ({ day: "2026-11-" + d, cost: d === "21" ? 2.5 : 0, tokens: 0, bySource: none(), byBot: {} }));
const report = {
	timezone: "Asia/Ho_Chi_Minh", from: "2026-11-16", to: "2026-11-22", today: "2026-11-21",
	total: totals(2.5, 1500, 4), apiCost: 2.5, days,
	byBot: [{ slug: "pi", bySource: none(), ...totals(2.5, 1500, 4) }],
	byModel: [{ provider: "anthropic", model: "claude-sonnet-with-a-long-name", billing: "api", ...totals(2.5, 1500, 4) }],
	bySource: { ...none(), chat: totals(2.5, 1500, 4) }, plans: [],
	limit: { monthlyUsd: 5, spent: 2.5, month: "2026-11", resetsOn: "2026-12-01", reached: false }, names: { pi: "Pi" },
};
const emptyReport = { ...report, total: totals(0, 0, 0), apiCost: 0, byBot: [], byModel: [], bySource: none(), days: days.map((d) => ({ ...d, cost: 0 })) };
const bots = [{ slug: "pi", name: "Pi", primary: true, pinned: false, hidden: false }];
const items = [
	{ id: "l1", kind: "login", name: "example.com", websites: ["example.com", "mail.example.com"], username: "someone.with.a.long.address@example-company.com", hints: "Use this for the invoices portal when asked to download a monthly statement" },
	{ id: "c1", kind: "card", name: "Visa", last4: "4242" },
	{ id: "k1", kind: "contact", name: "Home" },
	{ id: "s1", kind: "secret", name: "wifi" },
];
const realFetch = window.fetch;
window.fetch = (url, init) => String(url) === "/api/vault" ? Promise.resolve(Response.json({ items })) : realFetch(url, init);
const wait = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};
// clientWidth, not innerWidth: a classic scrollbar makes innerWidth wider than the layout, which reads as a negative
// overflow (CI saw -15) and would hide up to a scrollbar's width of real overflow.
const sideways = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;
const offScreen = (scope) => [...scope.querySelectorAll("*")].filter((el) => {
	if (el.closest("svg, .sr-only, .table-wrap")) return false;
	const r = el.getBoundingClientRect();
	return r.width > 0 && (r.right > innerWidth + 0.5 || r.left < -0.5);
}).map((el) => el.tagName + "." + el.className);
const small = (scope) => [...scope.querySelectorAll("button, select, summary, input:not([type=checkbox]):not([type=radio])")].filter((el) => {
	const r = el.getBoundingClientRect();
	return r.width > 0 && !el.closest(".sr-only") && !el.classList.contains("switch") && r.height < 43.5;
}).map((el) => (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 24) + " " + Math.round(el.getBoundingClientRect().height));
const mount = (tree) => {
	const host = document.createElement("div");
	host.className = "settings-modal narrow";
	const page = document.createElement("div");
	page.className = "settings-page";
	host.append(page);
	document.body.append(host);
	const r = createRoot(page);
	flushSync(() => r.render(tree));
	return { host, page, unmount: () => { flushSync(() => r.unmount()); host.remove(); } };
};

void (async () => {
	try {
		note("width=" + innerWidth);
		const withData = mount(createElement(UsageView, { report, bots, providers: [], limitControl: createElement("button", { type: "button" }, "Save") }));
		note("usageChart=" + (withData.page.querySelector(".usage-chart") !== null));
		note("usageFoldClosed=" + (withData.page.querySelector("details#usage-details")?.open === false));
		note("usageSideways=" + sideways() + " off=" + offScreen(withData.page).join(","));
		note("usageSmall=" + small(withData.page).join(","));
		withData.page.querySelector("details#usage-details").open = true;
		note("usageOpenSideways=" + sideways() + " off=" + offScreen(withData.page).join(","));
		withData.unmount();
		const empty = mount(createElement(UsageView, { report: emptyReport, bots, providers: [] }));
		note("emptyChart=" + (empty.page.querySelector(".usage-chart, .usage-stack, .usage-toggle") !== null));
		note("emptyHeight=" + Math.round(empty.page.querySelector("#usage-week").getBoundingClientRect().height));
		note("emptySentence=" + (empty.page.querySelector("#usage-week .quiet")?.textContent ?? ""));
		empty.unmount();
		const vault = mount(createElement(VaultPage, { onUnauthorized: () => {} }));
		note("vaultLoaded=" + (await wait(() => vault.page.querySelectorAll(".vault-item").length === 4)));
		note("vaultSideways=" + sideways() + " off=" + offScreen(vault.page).join(","));
		note("vaultSmall=" + small(vault.page).join(","));
		const more = [...vault.page.querySelectorAll("[aria-haspopup=menu]")].find((b) => b.textContent.includes("More"));
		more.click();
		await wait(() => vault.page.querySelector(".vault-chips [role=menu]") !== null);
		const menu = vault.page.querySelector(".vault-chips [role=menu]").getBoundingClientRect();
		note("moreMenu=" + Math.round(menu.left) + ".." + Math.round(menu.right));
		note("moreGap=" + Math.round(menu.top - more.getBoundingClientRect().bottom));
		note("moreItems=" + [...vault.page.querySelectorAll(".vault-chips [role=menuitem]")].map((e) => Math.round(e.getBoundingClientRect().height)).join(","));
		vault.unmount();
		const bare = mount(createElement("div", null,
			createElement("a", { className: "back-arrow", href: "#" }, "<"),
			createElement("button", { type: "button", className: "ghost icon-btn" }, "x"),
			createElement("select", null, createElement("option", null, "Light")),
			createElement("details", { className: "notify-details" }, createElement("summary", null, "Why it might not arrive"), "text"),
			createElement("details", { className: "perm-how" }, createElement("summary", null, "History"), "text"),
			createElement("button", { type: "button", className: "link" }, "Edit"),
			createElement("a", { className: "link", href: "#" }, "See all usage"),
			createElement("nav", { className: "settings-links" }, createElement("a", { href: "#" }, "General")),
			createElement("ul", { className: "chips" }, createElement("li", { className: "chip" }, "example.com", createElement("button", { type: "button", className: "chip-x", "aria-label": "Remove example.com" }, "x"))),
		));
		// The real limit forms, at 390: the monthly one from Settings › Usage, and the one UsageSection builds for a bot's
		// page (in the app that page is inside the Settings dialog too, so one scoped rule reaches both).
		const monthly = mount(createElement(SpendLimitForm, { limit: report.limit, onSaved: () => {}, onUnauthorized: () => {} }));
		note("radios=" + [...monthly.page.querySelectorAll(".limit-form label")].map((e) => Math.round(e.getBoundingClientRect().height)).join(","));
		monthly.unmount();
		window.fetch = () => Promise.resolve(Response.json({ ...report, limit: report.limit, botLimits: { pi: { weeklyUsd: 5, spent: 1 } } }));
		const weekly = mount(createElement(UsageSection, { slug: "pi", botName: "Pi", onUnauthorized: () => {} }));
		await wait(() => weekly.page.querySelector(".limit-form") !== null);
		note("weeklyRadios=" + [...weekly.page.querySelectorAll(".limit-form label")].map((e) => Math.round(e.getBoundingClientRect().height)).join(","));
		note("seeAll=" + Math.round(weekly.page.querySelector("a.link").getBoundingClientRect().height));
		note("weeklySideways=" + sideways() + " off=" + offScreen(weekly.page).join(","));
		weekly.unmount();
		window.fetch = realFetch;
		note("nav=" + Math.round(bare.page.querySelector(".settings-links a").getBoundingClientRect().height));
		note("chip=" + Math.round(bare.page.querySelector(".chip").getBoundingClientRect().height));
		bare.page.querySelector(".chip").remove();
		const arrow = bare.page.querySelector(".back-arrow").getBoundingClientRect();
		note("arrow=" + Math.round(arrow.width) + "x" + Math.round(arrow.height));
		note("bareSmall=" + small(bare.page).join(",") + " edit=" + Math.round(bare.page.querySelector("button.link").getBoundingClientRect().width));
		bare.unmount();
	} catch (error) {
		note("ERROR " + String(error?.stack ?? error).slice(0, 300));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

test("Settings on a 390px phone, real app.css: Usage and Vault never scroll sideways, menus stay on screen, primary controls are 44px, an empty Usage week draws no chart", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-settings-phone-"));
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			jsx: "automatic",
			outfile: path.join(dir, "fixture.js"),
		});
		await buildUiCss(path.join(dir, "app.css"));
		const page = path.join(dir, "index.html");
		// Headless Chrome will not make a window narrower than 500px, so the fixture runs in a 390px frame: its media
		// queries see 390. The dialog's opening scale is switched off so sizes are measured at rest. A srcdoc frame keeps the page's origin, so the page can read its report.
		writeFileSync(
			page,
			'<!doctype html><title>Settings phone fixture</title><iframe id="phone" width="390" height="844" srcdoc="<!doctype html><link rel=stylesheet href=app.css><style>*{animation:none!important}</style><script defer src=fixture.js></script>"></iframe><script>const wait = setInterval(() => { const report = document.getElementById("phone").contentDocument?.body?.dataset.report; if (report) { clearInterval(wait); document.body.dataset.report = report; } }, 50);</script>',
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
		assert.match(report, /width=390 /, "the page is a 390px phone");
		assert.match(report, /usageChart=true/, "with data the chart is drawn");
		assert.match(report, /usageFoldClosed=true/, "the detail tables start folded");
		assert.match(report, /usageSideways=0 off= \|/, "Usage does not scroll sideways");
		assert.match(report, /usageSmall= \|/, "Usage's controls are 44px");
		assert.match(
			report,
			/usageOpenSideways=0 off= \|/,
			"Usage with its tables open does not scroll sideways",
		);
		assert.match(report, /emptyChart=false/, "an empty week draws no chart, bar or toggle");
		assert.match(report, /emptySentence=No usage this week\./);
		const emptyHeight = Number(report.match(/emptyHeight=(\d+)/)?.[1]);
		assert.ok(emptyHeight > 0 && emptyHeight < 250, `the empty card is short (${emptyHeight}px)`);
		assert.match(report, /vaultLoaded=true/);
		assert.match(report, /vaultSideways=0 off= \|/, "Vault does not scroll sideways");
		assert.match(report, /vaultSmall= \|/, "Vault's controls are 44px");
		const [left, right] = (report.match(/moreMenu=(-?\d+\.\.\d+)/)?.[1] ?? "-1..9999")
			.split("..")
			.map(Number);
		assert.ok(left >= 0 && right <= 390, `the More menu is on the screen (${left}..${right})`);
		const gap = Number(report.match(/moreGap=(-?\d+)/)?.[1]);
		assert.ok(gap >= 0 && gap <= 8, `the More menu opens right under its chip (${gap}px)`);
		assert.match(report, /radios=4[4-9],4[4-9]/, "a spend-limit radio's label is a 44px target");
		assert.match(
			report,
			/weeklyRadios=4[4-9],4[4-9]/,
			"so is the limit UsageSection builds for a bot's page",
		);
		assert.match(report, /seeAll=4[4-9]\b/, "the See all usage link is a 44px target");
		const weeklyOver = Number(report.match(/weeklySideways=(\d+) off=([^|]*)/)?.[1]);
		assert.equal(
			weeklyOver,
			0,
			`the bot page's Usage card fits the window at 390 (${weeklyOver}px past)`,
		);
		assert.match(report, /weeklySideways=\d+ off= \|/, "and no part of it is off the screen");
		assert.match(report, /nav=4[4-9]\b/, "the nav's links are 44px");
		const chip = Number(report.match(/chip=(\d+)/)?.[1]);
		assert.ok(chip > 0 && chip < 32, `a website chip stays compact (${chip}px)`);
		assert.match(report, /moreItems=44,44/, "its entries are 44px");
		assert.match(report, /arrow=4[4-9]x4[4-9]/, "the back arrow is a 44px target");
		assert.match(report, /bareSmall= edit=4[4-9]/, "close, select, folds and Edit are 44px");
	} finally {
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
