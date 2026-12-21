// Jobs S5: server-render the job actions, transcript fallbacks, history and sidebar count.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";

const fixture = `
import { createElement as e } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { prerender } from "react-dom/static";
import { Chat } from "./web/src/Chat.tsx";
import { JobCard, JobsPanel, JobTranscriptEntries } from "./web/src/Jobs.tsx";
import { RoutineRow } from "./web/src/Routines.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { emptyChat } from "./web/src/state.ts";

const noop = () => {};
const evil = "<img src=x onerror=alert(1)>";
const bot = { slug: "pi", name: "Pi", role: "Teammate", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], sandboxed: true };
const job = (status, extra = {}) => ({
	id: "j1", title: evil, status, createdAt: Date.now() - 40000, startedAt: Date.now() - 30000,
	endedAt: 0, checkIns: [{ at: 2000, note: evil }], cardEntry: 12, hasTranscript: status !== "queued",
	summary: status === "failed" ? evil : "", quiet: false, ...extra,
});

export function card(status, hasTranscript, extra = {}) {
	const current = job(status, { ...(hasTranscript === undefined ? {} : { hasTranscript }), ...extra });
	return render(e(JobCard, {
		slug: "pi", entry: 12, id: current.id, status: current.status, title: current.title,
		summary: "", job: current, onUnauthorized: noop,
	}));
}

export function liveTranscript() {
	return render(e(JobTranscriptEntries, {
		entries: [{ id: 1, kind: "user", text: "Start work" }],
		live: {
			busy: true,
			partial: "Streaming reply…",
			tools: [{ callId: "t1", name: "bash", status: "running", args: "" }],
			nested: [{ id: "n1", parentCallId: "t2", server: "app-notion", app: "Notion", tool: "search", verb: "read", object: "pages", status: "running" }],
		},
	}));
}

async function chat(entries, jobs = []) {
	const { prelude } = await prerender(e(Chat, {
		bot, handle: { chat: { ...emptyChat(), loaded: true, entries }, status: "live", loadOlder: noop },
		jobs: { data: jobs, loading: false, reload: noop }, onUnauthorized: noop, onOpenSites: noop,
	}));
	return await new Response(prelude).text();
}

export function legacy() {
	return chat([{ id: 10, kind: "job-result", status: "done", title: evil, summary: evil }]);
}

export function appTranscript() {
	return render(e(JobTranscriptEntries, { entries: [
		{ id: 10, kind: "tool", callId: "script", name: "codemode", ok: false, text: "", calls: [
			{ id: "script/c1", parentCallId: "script", server: "app-notion", app: "Notion",
				tool: "notion-create-pages", verb: "create", object: "page", subject: "Meeting notes", status: "done" },
		] },
		{ id: 11, kind: "tool", callId: "other", name: "write", ok: true, text: "Saved" },
	] }));
}

export function needsYou() {
	const pending = {
		bot: "pi", conversation: 22, id: "a2", status: "pending", kind: "web", method: "GET",
		host: "example.com", pathPreview: "https://example.com/", expiresAt: 0, origin: "chat",
	};
	return chat([
		{ id: 10, kind: "approval", approval: { ...pending, id: "a1", jobId: "j9" } },
		{ id: 12, kind: "job-started", jobId: "j1", title: "Research" },
		{ id: 13, kind: "approval", approval: { ...pending, jobId: "j1" } },
	], [job("needs-you", { title: "Research" })]);
}

export function jobsPanel() {
	const jobs = Array.from({ length: 52 }, (_, n) =>
		job("done", { id: "j" + (n + 20), title: "Recent " + (n + 1), cardEntry: undefined }),
	);
	jobs.splice(7, 0,
		job("running", { id: "j2", title: "Quiet scheduled work", cardEntry: 11 }),
		job("needs-you", { title: "Visible research" }),
	);
	// The visible loud result has a different entry from its hidden start. Use the actual timeline entry.
	return render(e(JobsPanel, {
		slug: "pi", state: { loading: false, data: jobs, reload: noop }, onOpenJob: noop, onUnauthorized: noop,
		chatCards: new Map([["j1", 12], ["j20", 99]]),
	}));
}

export function routineReceipt() {
	const receipt = {
		commands: [{ name: "write", preview: evil }],
		review: evil,
		approvals: [{ id: "a1", kind: "computer", status: "allowed", askedAt: 1000, decidedAt: 2000 }],
		web: [{ host: "example.com", count: 3 }], durationMs: 2100, costUsd: 0.125, costKnown: true,
	};
	return render(e(RoutineRow, {
		slug: "pi", onChanged: noop, onUnauthorized: noop,
		routine: {
			id: "r1", name: "Daily check", enabled: true, schedule: "Every day", nextRun: "Tomorrow",
			pausedNote: "", lastRuns: [{ at: 1000, atText: "Tuesday", status: "done", note: "Finished", review: evil, receipt }],
		},
	}));
}

export function routineSuggestion(opened) {
	const entry = {
		id: 10, kind: "routine-suggestion", name: "Daily reports", at: 2000,
		change: "Retry when rows < 10. " + evil,
		runs: [{ at: 1000, atText: "Wed 31 Dec, 16:00", status: "quiet", review: evil }],
	};
	return chat(opened ? [entry, { id: 11, kind: "user", text: "Review this change", answers: 10 }] : [entry]);
}

export function sidebar(count, rail) {
	return render(e(Sidebar, {
		bots: [bot], selected: "pi", busyOf: () => false, seen: {}, now: 1,
		onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop, activeJobs: count, rail,
	}));
}
`;

const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-jobs-ui-"));
const outfile = path.join(dir, "ssr.cjs");
let ssr: {
	appTranscript(): string;
	card(status: string, hasTranscript?: boolean, extra?: Record<string, unknown>): string;
	liveTranscript(): string;
	legacy(): Promise<string>;
	needsYou(): Promise<string>;
	jobsPanel(): string;
	routineReceipt(): string;
	routineSuggestion(opened: boolean): Promise<string>;
	sidebar(count: number, rail: boolean): string;
};

before(async () => {
	await build({
		stdin: {
			contents: fixture,
			resolveDir: path.resolve(import.meta.dirname, "../.."),
			loader: "ts",
		},
		bundle: true,
		platform: "node",
		format: "cjs",
		jsx: "automatic",
		outfile,
		logLevel: "silent",
	});
	ssr = createRequire(import.meta.url)(outfile);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test("job transcript shows plain app steps and a script failure, without changing other tools", () => {
	const html = ssr.appTranscript();
	assert.match(html, /Created a page in Notion/);
	assert.match(html, /Meeting notes/);
	assert.match(html, /That didn&#x27;t work/);
	assert.match(html, /<strong>write<\/strong><p>Saved<\/p>/);
	assert.doesNotMatch(html, /codemode|notion-create-pages/);
});

for (const [status, label, stop, follow] of [
	["queued", "Queued", true, false],
	["running", "Running", true, true],
	["needs-you", "Needs you", true, false],
	["done", "Done", false, false],
	["failed", "Failed", false, false],
	["cancelled", "Cancelled", false, false],
] as const) {
	test(`JobCard renders ${status} with the right controls and escapes title, summary and check-ins`, () => {
		const html = ssr.card(status);
		assert.ok(html.includes(`data-status="${status}">${label}</span>`));
		assert.match(html, /id="job-card-12" tabindex="-1"/);
		assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
		assert.doesNotMatch(html, /<img src=x/);
		assert.equal(html.includes(">Stop</button>"), stop);
		assert.equal(html.includes(">Follow up</button>"), follow);
		assert.equal(html.includes(">Open transcript</button>"), status !== "queued");
		assert.match(html, /<details class="work-receipt"><summary>Work receipt<\/summary><\/details>/);
		assert.doesNotMatch(html, /<textarea/);
		if (status === "cancelled") assert.match(html, />Job cancelled\.<\/p>/);
	});
}

test("legacy results have a readable escaped card without owner actions or a receipt link", async () => {
	const html = (await ssr.legacy()).replaceAll("<!-- -->", "");
	assert.match(html, /id="job-card-10"/);
	assert.equal(html.match(/&lt;img src=x/g)?.length, 2);
	assert.doesNotMatch(html, /<(?:img src=x)|>Stop<|>Follow up<|>Open transcript<|>Work receipt</);
	assert.doesNotMatch(ssr.card("running", false), />Open transcript</);
});

test("needs-you job controls target the focusable pending approval for that job", async () => {
	const html = (await ssr.needsYou()).replaceAll("<!-- -->", "");
	assert.match(html, /aria-controls="approval-22:a2">View approval<\/button>/);
	assert.match(html, /id="approval-22:a2" tabindex="-1"/);
	assert.doesNotMatch(html, /aria-controls="approval-22:a1"/);
});

test("Jobs renders Active first and caps Recent at 50, with only visible cards using jump buttons", () => {
	const html = ssr.jobsPanel();
	assert.ok(html.indexOf("<h3>Active</h3>") < html.indexOf("<h3>Recent</h3>"));
	assert.equal(html.match(/<strong>Recent \d+<\/strong>/g)?.length, 50);
	assert.match(html, /<button[^>]+class="jobs-link"><span[^>]*><strong>Visible research<\/strong>/);
	assert.match(html, /<button[^>]+class="jobs-link"><span[^>]*><strong>Recent 1<\/strong>/);
	assert.match(html, /<details><summary><span[^>]*><strong>Quiet scheduled work<\/strong>/);
	assert.match(html, /<h4[^>]*>Quiet scheduled work<\/h4>/);
	assert.doesNotMatch(html, /Recent 51|Recent 52/);
});

test("routine Last runs renders a collapsed receipt with the same escaped fields as the job receipt", () => {
	const html = ssr.routineReceipt();
	assert.match(
		html,
		/Last runs[\s\S]*<details class="work-receipt"><summary>Work receipt<\/summary>/,
	);
	assert.match(html, /<h5>Commands<\/h5>[\s\S]*<strong>write<\/strong> <code>&lt;img/);
	assert.match(html, /<h5>Approvals<\/h5>[\s\S]*allowed/);
	assert.match(html, /<h5>Web fetches<\/h5>[\s\S]*example\.com[\s\S]*× 3/);
	assert.match(html, /Run time[\s\S]*2s[\s\S]*Model cost/);
	assert.equal(html.match(/<strong>Self-check<\/strong> · &lt;img/g)?.length, 2);
	assert.doesNotMatch(html, /<img src=x/);
});

test("a routine suggestion cites the runs as plain text and marks the owner action once opened", async () => {
	const html = (await ssr.routineSuggestion(false)).replaceAll("<!-- -->", "");
	assert.match(html, /Suggested change for Daily reports/);
	assert.match(
		html,
		/<time class="tnum" dateTime="1970-01-01T00:00:01\.000Z">Wed 31 Dec, 16:00<\/time>/i,
	);
	assert.equal(html.match(/&lt;img src=x/g)?.length, 2);
	assert.doesNotMatch(html, /<img src=x/);
	assert.match(html, /rows &lt; 10/);
	assert.doesNotMatch(html, /&amp;lt;/);
	assert.match(html, />Review suggested changes<\/button>/);
	assert.match(html, /<span class="quiet" role="status" tabindex="-1"><\/span>/i);
	const opened = (await ssr.routineSuggestion(true)).replaceAll("<!-- -->", "");
	assert.match(opened, /role="status" tabindex="-1">Opened in chat<\/span>/i);
	assert.doesNotMatch(opened, />Review suggested changes<\/button>/);
});

test("sidebar job count is singular, plural, and spaced for screen readers in rail mode", () => {
	assert.doesNotMatch(ssr.sidebar(0, false), /sidebar-jobs/);
	assert.match(ssr.sidebar(1, false), />1 active job<\/span>/);
	assert.match(ssr.sidebar(2, false), />2 active jobs<\/span>/);
	assert.match(ssr.sidebar(2, true), />2<\/span><span class="sr-only"> active jobs<\/span>/);
});

test("JobCard shows model badge when overridden and JobTranscriptEntries renders live tool and partial rows", () => {
	const withModel = ssr.card("running", true, {
		model: { provider: "cheap-prov", modelId: "cheap-model" },
	});
	assert.match(withModel, /class="job-model" title="cheap-prov\/cheap-model">cheap-model<\/span>/);
	const liveHtml = ssr.liveTranscript();
	assert.match(liveHtml, /<strong>bash<\/strong><p>running<\/p>/);
	assert.match(liveHtml, /<strong>Notion<\/strong><p>read · pages · running<\/p>/);
	assert.match(liveHtml, /<strong>Bot<\/strong><p>Streaming reply…<\/p>/);
});
