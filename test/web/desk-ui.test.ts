// "Done while you were away" UI logic, SSR rendering, Sidebar placement/rail omission, and hold-freeze tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotInfo, DeskItem } from "../../web/src/api.ts";
import {
	buildDeskRows,
	DESK_COLLAPSED_MAX,
	DESK_FAILED_TEXT,
	DESK_HEADING,
	DESK_LOAD_FAILED_MESSAGE,
	DESK_NOT_FOUND_MESSAGE,
	deskCountLine,
	deskItemKey,
	deskMoreCount,
	deskToggleLabel,
	deskVisibleRows,
	nextDeskSnapshot,
} from "../../web/src/desk.ts";

const root = path.resolve(import.meta.dirname, "../..");

const BOTS: BotInfo[] = [
	{
		slug: "pi",
		name: "Pi Bot",
		role: "Assistant",
		primary: true,
		busy: false,
		failed: false,
		lastActivityAt: 1_000,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: false,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
	},
	{
		slug: "scout",
		name: "",
		role: "Scout",
		primary: false,
		busy: false,
		failed: false,
		lastActivityAt: 1_000,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: false,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
	},
];

function item(extra: Partial<DeskItem> & { jobId: string }): DeskItem {
	return {
		bot: "pi",
		kind: "user",
		status: "done",
		title: `Task ${extra.jobId}`,
		summary: `Summary for ${extra.jobId}`,
		endedAt: 60 * 60_000,
		entry: 10,
		fallbackEntry: 12,
		...extra,
	};
}

test("desk.ts builds rows with displayName, relativeTime, 5-row cap, toggle wording, and frozen snapshot", () => {
	const now = 3 * 60 * 60_000;
	const items = [
		item({ jobId: "j1", bot: "pi", endedAt: now - 15 * 60_000 }),
		item({
			jobId: "j2",
			bot: "scout",
			status: "failed",
			summary: "",
			endedAt: now - 2 * 60 * 60_000,
		}),
		item({ jobId: "j3", bot: "unknown", endedAt: now - 10_000 }),
	];
	const rows = buildDeskRows(items, BOTS, now);
	assert.deepEqual(
		rows.map((r) => [r.key, r.botName, r.timeLabel, r.detail, r.failed]),
		[
			["scout:j2", "Scout", "2h", DESK_FAILED_TEXT, true],
			["pi:j1", "Pi Bot", "15m", "Summary for j1", false],
			["unknown:j3", "unknown", "now", "Summary for j3", false],
		],
	);
	assert.equal(deskItemKey(items[0] as DeskItem), "pi:j1");
	assert.equal(deskCountLine(items), "1 didn't finish · 2 done");
	assert.equal(deskCountLine([items[0] as DeskItem]), "1 done");
	assert.equal(deskCountLine([items[1] as DeskItem]), "1 didn't finish");

	// A failed row is never pushed past the cap by newer finished ones; each group keeps the server's order.
	const crowded = [
		...Array.from({ length: 6 }, (_, i) => item({ jobId: `ok${i}` })),
		item({ jobId: "bad", status: "failed", summary: "" }),
	];
	const cappedKeys = deskVisibleRows(buildDeskRows(crowded, BOTS, now), false).map((r) => r.key);
	assert.equal(cappedKeys.length, 5);
	assert.deepEqual(cappedKeys.slice(0, 2), ["pi:bad", "pi:ok0"]);
	assert.equal(DESK_HEADING, "Done while you were away");
	assert.equal(DESK_FAILED_TEXT, "Didn't finish");
	assert.equal(DESK_NOT_FOUND_MESSAGE, "That task is no longer in this chat.");
	assert.equal(DESK_LOAD_FAILED_MESSAGE, "That task couldn't be opened right now. Try again.");
	assert.equal(DESK_COLLAPSED_MAX, 5);

	const seven = Array.from({ length: 7 }, (_, i) => item({ jobId: `j${i + 1}` }));
	const sevenRows = buildDeskRows(seven, BOTS, now);
	assert.equal(deskVisibleRows(sevenRows, false).length, 5);
	assert.equal(deskVisibleRows(sevenRows, true).length, 7);
	assert.equal(deskMoreCount(7), 2);
	assert.equal(deskToggleLabel(5, false), undefined);
	assert.equal(deskToggleLabel(7, false), "Show 2 more");
	assert.equal(deskToggleLabel(7, true), "Show fewer");

	// Held snapshot keeps existing rows and expanded state; releasing applies new poll and auto-collapses <=5.
	const heldSnap = { items: seven, now, expanded: true };
	const three = seven.slice(0, 3);
	const whileHeld = nextDeskSnapshot(heldSnap, { items: three, now: now + 1_000 }, true);
	assert.equal(whileHeld, heldSnap, "rows and expanded state stay frozen while held");

	const afterReleaseSameBig = nextDeskSnapshot(
		heldSnap,
		{ items: seven.slice(0, 6), now: now + 1_000 },
		false,
	);
	assert.equal(afterReleaseSameBig.items.length, 6);
	assert.equal(afterReleaseSameBig.expanded, true, "still >5 rows keeps expanded state");

	const afterReleaseSmall = nextDeskSnapshot(heldSnap, { items: three, now: now + 2_000 }, false);
	assert.equal(afterReleaseSmall.items.length, 3);
	assert.equal(afterReleaseSmall.expanded, false, "auto-collapses when <=5 rows remain");
});

const ssrSource = `
import { createElement as e } from "react";
import { renderToString } from "react-dom/server";
import { Notice } from "./web/src/App.tsx";
import { DeskSection } from "./web/src/DeskSection.tsx";
import { PrimaryContext } from "./web/src/icons.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";

const render = (node) => renderToString(e(PrimaryContext.Provider, { value: "pi" }, node));
const noop = () => {};
const BOTS = [
	{ slug: "pi", name: "Pi Bot", role: "Assistant", primary: true, busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: [], hostsSource: "global", sandboxed: false },
	{ slug: "scout", name: "", role: "Scout", busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: [], hostsSource: "global", sandboxed: false },
];

export function renderEmpty() {
	return render(e(DeskSection, { items: [], bots: BOTS, now: 100000, onOpenItem: noop }));
}

export function renderTwo() {
	const now = 3 * 60 * 60_000;
	return render(e(DeskSection, {
		items: [
			{ bot: "pi", jobId: "j1", kind: "user", status: "done", title: 'Check <suppliers> & "quotes"', summary: "Found <3> better offers", endedAt: now - 15 * 60_000, entry: 5, fallbackEntry: 9 },
			{ bot: "scout", jobId: "j2", kind: "routine", status: "failed", title: "Morning run", summary: "", endedAt: now - 2 * 60 * 60_000, entry: 11, fallbackEntry: 11 },
		],
		bots: BOTS,
		now,
		onOpenItem: noop,
	}));
}

export function renderSeven(expanded) {
	const now = 60 * 60_000;
	const items = Array.from({ length: 7 }, (_, i) => ({
		bot: "pi",
		jobId: "j" + (i + 1),
		kind: "user",
		status: "done",
		title: "Task " + (i + 1),
		summary: "Summary " + (i + 1),
		endedAt: now - (i + 1) * 60_000,
		entry: i + 1,
		fallbackEntry: i + 10,
	}));
	return render(e(DeskSection, { items, bots: BOTS, now, onOpenItem: noop, defaultExpanded: expanded }));
}

export function renderSidebarWithDesk(rail) {
	const now = 3 * 60 * 60_000;
	return render(e(Sidebar, {
		bots: BOTS,
		selected: "pi",
		rail,
		width: 272,
		busyOf: () => false,
		seen: {},
		now,
		deskItems: [
			{ bot: "pi", jobId: "j1", kind: "user", status: "done", title: "Check suppliers", summary: "Done", endedAt: now - 60_000, entry: 5, fallbackEntry: 9 },
		],
		onOpenDeskItem: noop,
		onSelect: noop,
		onNewBot: noop,
		onConnectApps: noop,
		onLogout: noop,
	}));
}

export function renderNotice(message, tone, live) {
	return render(e(Notice, { message, tone, live, onDismiss: noop }));
}
`;

type DeskSsr = {
	renderEmpty(): string;
	renderTwo(): string;
	renderSeven(expanded: boolean): string;
	renderSidebarWithDesk(rail: boolean): string;
	renderNotice(message: string, tone?: "note" | "warn", live?: boolean): string;
};

async function withSsr(use: (ssr: DeskSsr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-desk-ui-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: ssrSource, resolveDir: root, loader: "ts", sourcefile: "desk-ssr.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("DeskSection (SSR): empty renders nothing, rows render 20px avatar/<time>/escaped text/failed wording, 5-row cap + aria-expanded, and Sidebar mounts under Needs you (omitted in rail)", async () => {
	await withSsr((ssr) => {
		assert.equal(ssr.renderEmpty(), "");

		const two = ssr.renderTwo().replaceAll("<!-- -->", "");
		assert.match(two, /<section class="desk-section" aria-label="Done while you were away">/);
		assert.match(
			two,
			/<h2 class="desk-head"><span class="desk-title">Done while you were away<\/span><\/h2><p class="desk-count tnum">1 didn&#x27;t finish · 1 done<\/p>/,
		);
		assert.match(two, /class="avatar s20 av-\d"/);
		assert.match(two, /<time class="desk-when tnum">15m<\/time>/);
		assert.match(two, /Check &lt;suppliers&gt; &amp; &quot;quotes&quot;/);
		assert.match(two, /Found &lt;3&gt; better offers/);
		assert.doesNotMatch(two, /<suppliers>|<3>/);
		assert.match(two, /class="desk-row failed".*Didn&#x27;t finish/);
		assert.doesNotMatch(two, /role="status"|aria-live=/, "calm information: no live region");

		const collapsed = ssr.renderSeven(false).replaceAll("<!-- -->", "");
		assert.equal([...collapsed.matchAll(/class="desk-row/g)].length, 5);
		assert.match(
			collapsed,
			/<button type="button" class="ghost desk-more" aria-expanded="false" aria-controls="[^"]+">Show 2 more<\/button>/,
		);

		const expanded = ssr.renderSeven(true).replaceAll("<!-- -->", "");
		assert.equal([...expanded.matchAll(/class="desk-row/g)].length, 7);
		assert.match(
			expanded,
			/<button type="button" class="ghost desk-more" aria-expanded="true" aria-controls="[^"]+">Show fewer<\/button>/,
		);

		const wideSidebar = ssr.renderSidebarWithDesk(false).replaceAll("<!-- -->", "");
		assert.match(wideSidebar, /class="desk-section"/);
		assert.ok(
			wideSidebar.indexOf('class="desk-section"') < wideSidebar.indexOf('aria-label="Pinned bots"'),
			"mounted above bot tiles",
		);

		const railSidebar = ssr.renderSidebarWithDesk(true).replaceAll("<!-- -->", "");
		assert.doesNotMatch(railSidebar, /desk-section|Done while you were away/);
	});

	const sectionSrc = readFileSync(path.join(root, "web/src/DeskSection.tsx"), "utf8");
	assert.match(sectionSrc, /onPointerEnter=\{onPointerEnter\}/);
	assert.match(sectionSrc, /onPointerLeave=\{onPointerLeave\}/);
	assert.match(sectionSrc, /onFocus=\{onFocus\}/);
	assert.match(sectionSrc, /onBlur=\{onBlur\}/);
	assert.match(sectionSrc, /event\.currentTarget\.contains\(event\.relatedTarget\)/);
	assert.match(sectionSrc, /nextDeskSnapshot\(current,/);
	assert.doesNotMatch(sectionSrc, /role="status"|aria-live/);

	const sidebarSrc = readFileSync(path.join(root, "web/src/Sidebar.tsx"), "utf8");
	assert.ok(
		sidebarSrc.indexOf("<NeedsYouSection") < sidebarSrc.indexOf("<DeskSection"),
		"DeskSection is mounted directly under NeedsYouSection",
	);
	assert.match(
		sidebarSrc,
		/!rail && props\.deskItems !== undefined && props\.onOpenDeskItem !== undefined/,
	);
});

test("Desk jump notices render as warnings (warn-tone, alert icon, role=status) with plain sentences while quiet notices stay note-tone with check icon", async () => {
	await withSsr((ssr) => {
		const notFound = ssr.renderNotice(DESK_NOT_FOUND_MESSAGE, "warn").replaceAll("<!-- -->", "");
		assert.match(notFound, /<div class="alert warn-tone" role="status">/);
		assert.match(notFound, /M8 2l6\.5 11\.5h-13z M8 6\.5v3 M8 11\.5h\.01/, "alert icon");
		assert.match(notFound, /That task is no longer in this chat\./);

		// Also verify when live={false} is passed explicitly as App.tsx does in <main>.
		const loadFailed = ssr
			.renderNotice(DESK_LOAD_FAILED_MESSAGE, "warn", false)
			.replaceAll("<!-- -->", "");
		assert.match(loadFailed, /<div class="alert warn-tone" role="status">/);
		assert.match(loadFailed, /M8 2l6\.5 11\.5h-13z M8 6\.5v3 M8 11\.5h\.01/, "alert icon");
		assert.match(loadFailed, /That task couldn&#x27;t be opened right now\. Try again\./);

		// A regular notice (e.g. a rename) keeps note-tone and check icon.
		const regular = ssr.renderNotice("Renamed to Scout.").replaceAll("<!-- -->", "");
		assert.match(regular, /<div class="alert note-tone" role="alert">/);
		assert.match(regular, /M3 8\.5l3\.5 3\.5L13 4\.5/, "check icon");
		assert.doesNotMatch(regular, /warn-tone/);
	});
});
