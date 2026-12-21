// M2b server-side render smoke: the React tree mounts without throwing and renders model/bot text as escaped text.
// Node cannot run .tsx directly, so the components are bundled with esbuild (the same tool the UI build uses).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");

test("job wake uses the unbordered ask provenance row, never a card or user bubble", async () => {
	await withSsr(async (ssr) => {
		const html = await ssr.renderTimeline("job-wake");
		assert.match(html, /<div class="bubble-row ask"><div class="bubble-label">/);
		assert.match(html, /Job.*finished/);
		assert.doesNotMatch(html, /ask-reply-card/);
		assert.doesNotMatch(html, /bubble-row user/);
	});
});

test("an ask reply renders a closed disclosure with escaped text and a link to its question", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("ask-reply")).replaceAll("<!-- -->", "");
		assert.match(html, /<details class="ask-reply-card"><summary>/);
		assert.match(html, /Answer from scout/);
		assert.match(html, /href="#\/open\/scout\/12">View question<\/a>/);
		assert.match(html, /The answer is &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
		assert.match(html, /I have the result\./);
	});
});

test("an approval-only app turn keeps Show steps in the single top fold with no duplicate footer", async () => {
	await withSsr((ssr) => {
		const closed = ssr.renderAskedApp(false).replaceAll("<!-- -->", "");
		assert.match(
			closed,
			/<button type="button" class="fold" aria-expanded="false"><span class="fold-label">Show steps<\/span>.*<span class="fold-chevron"/,
		);
		assert.doesNotMatch(closed, /class="turn-foot"|Waiting for your answer/);
		const expanded = ssr.renderAskedApp(true);
		assert.match(expanded, /class="step asked"/);
		assert.match(expanded, /class="step-note">Waiting for your answer on the card/);
	});
});

const entry = `
import { renderToString as renderRaw } from "react-dom/server";
import { prerender } from "react-dom/static";
import { PrimaryContext as PrimaryAvatarContext } from "./web/src/icons.tsx";
// The app provides the primary's slug to every avatar; these renders stand in for it ("pi" holds the role in the fixtures).
const renderToString = (element) => renderRaw(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, element));
const renderAsync = async (element) => {
	const { prelude } = await prerender(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, element));
	return await new Response(prelude).text();
};
import { createElement } from "react";
import { App, SignedOut, Workspace } from "./web/src/App.tsx";
import { Chat } from "./web/src/Chat.tsx";
import { DeleteBotDialog } from "./web/src/DeleteBot.tsx";
import { Inbox } from "./web/src/Inbox.tsx";
import { NeedsYouCard } from "./web/src/NeedsYouCard.tsx";
import { NeedsYouSection } from "./web/src/NeedsYouSection.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { itemKey } from "./web/src/inbox.ts";
import { UndoToasts } from "./web/src/UndoToasts.tsx";
import { MemorySection, UsageSection } from "./web/src/Panels.tsx";
import { SettingsView } from "./web/src/Settings.tsx";
import { SitesSection } from "./web/src/Sites.tsx";
import { stepIconFor, TurnView } from "./web/src/Timeline.tsx";
export { stepIconFor };
import { emptyChat } from "./web/src/state.ts";
import { buildTimeline } from "./web/src/turns.ts";

const PI = { slug: "pi", name: "Pi", role: "You are Pi, the primary teammate. Second sentence.", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "global", sandboxed: true, primary: true };

const evil = "<script>alert(1)</script>";
const markdown = [
	"# Heading",
	"Some **strong** and *emphasis* with \`code\` and a line",
	"break.",
	"",
	"- item one",
	"- item two",
	"",
	"1. first",
	"2. second",
	"",
	"> quoted",
	"",
	"\`\`\`",
	"fenced  <b>kept</b>",
	"  indented",
	"\`\`\`",
	"",
	"[ok](https://example.com/x?a=1&b=2) bare https://example.org/y.",
	"[bad](javascript:alert(1)) [bad2](JaVaScRiPt:alert(2)) [bad3](data:text/html,x)",
	"<img src=x onerror=alert(3)> <script>alert(4)</script>",
].join("\\n");
export function renderSites() {
	const noop = () => {};
	const render = (bot, busy = false) => renderToString(createElement(SitesSection, { bot: { ...PI, ...bot }, botName: "Pi", busy, onChanged: noop, onUnauthorized: noop }));
	return [
		render({ hosts: ["example.com", "*.github.com"], hostsSource: "bot" }),
		render({ hosts: ["example.com"], hostsSource: "global" }),
		render({ hosts: ["<img src=x onerror=alert(1)>"], hostsSource: "bot", sandboxed: false }),
		render({ hosts: ["*"], hostsSource: "bot" }, true),
		render({ hosts: [], hostsSource: "bot" }),
	];
}
export async function renderMarkdownChat() {
	const chat = {
		...emptyChat(),
		loaded: true,
		entries: [
			{ id: 1, kind: "user", text: "**not bold** <i>x</i>" },
			{ id: 2, kind: "ask", from: "coder", text: "**ask is plain** too" },
			{ id: 3, kind: "assistant", text: markdown, toolCalls: [] },
		],
		live: { busy: true, partial: "typing **unclosed and \`tick and [link](https://a.test", tools: [] },
	};
	const handle = { chat, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	return renderAsync(createElement(Chat, { bot: PI, handle, onUnauthorized: () => {}, onOpenSites: () => {} }));
}
const timelineEntries = [
	{ id: 1, kind: "user", text: "Please check the site", at: 1000 },
	{ id: 2, kind: "assistant", text: "I'll look at the files first.", at: 2000, toolCalls: [
		{ callId: "r1", name: "read", args: '{"path":"/workspace/notes/a.ts"}' },
		{ callId: "r2", name: "read", args: '{"path":"/workspace/notes/b.ts"}' },
		{ callId: "c1", name: "bash", args: '{"command":"curl -s https://blocked.example/data"}' },
	] },
	{ id: 3, kind: "tool", callId: "r1", name: "read", ok: true, text: "file a contents" },
	{ id: 4, kind: "tool", callId: "r2", name: "read", ok: true, text: "file b contents" },
	{ id: 5, kind: "tool", callId: "c1", name: "bash", ok: false, text: "curl: (22) 403 blocked by request policy" },
	{ id: 6, kind: "assistant", text: "Here is **the answer**.", at: 33000, toolCalls: [] },
	{ id: 7, kind: "ask", from: "coder", text: "Can you help?", at: 40000 },
	{ id: 8, kind: "assistant", text: "Sure.", at: 41000, toolCalls: [] },
];
/** A chat with finished turns (and, for "running", an open one asking scout). */
export async function renderTimeline(variant) {
	let entries = timelineEntries;
	let live = { busy: false, tools: [] };
	if (variant.startsWith("job-")) entries = [{id: 99, kind: "job-result", title: "Routine: " + evil, status: variant.slice(4), summary: "**plain**\\n" + evil}];
	if (variant === "job-started") entries = [{id: 99, kind: "job-started", jobId: "j1", title: "Research " + evil}];
	if (variant === "job-wake") entries = [{id: 99, kind: "job-wake", text: "Job 'Research' finished"}, {id: 100, kind: "assistant", text: "Reported.", toolCalls: []}];
	if (variant === "missed" || variant === "missed-handled") entries = [{id: 99, kind: "routine-missed", routineId: "r1", name: "Daily " + evil, at: 10000, timezone: "Asia/Ho_Chi_Minh", pending: variant === "missed"}];
	if (variant === "ask-reply") {
		entries = [
			{ id: 19, kind: "ask-reply", from: "scout", text: "The answer is " + evil, askId: 12 },
			{ id: 20, kind: "assistant", text: "I have the result.", toolCalls: [] },
		];
	}
	if ((variant as string) === "quoted") {
		entries = [{ id: 1, kind: "user", text: "> Bây giờ là 8:15 sáng.\\n\\ncòn giờ?" }];
	}
	if (variant === "running" || variant === "just-finished") {
		entries = [...timelineEntries,
			{ id: 9, kind: "user", text: "Now ask scout", at: Date.now() - 12000 },
			{ id: 10, kind: "assistant", text: "Asking scout.", at: 51000, toolCalls: [{ callId: "t1", name: "team_ask", args: '{"bot":"scout","question":"q"}' }] },
		];
		if (variant === "running") {
			live = { busy: true, partial: "Working on **it", tools: [{ callId: "t1", name: "team_ask", status: "running", args: '{"bot":"scout","question":"q"}' }] };
		} else {
			entries.push(
				{ id: 11, kind: "tool", callId: "t1", name: "team_ask", ok: true, text: "All good" },
				{ id: 12, kind: "assistant", text: "I heard back.", toolCalls: [] },
			);
		}
	}
	if ((variant as string) === "thinking") {
		entries = [{ id: 1, kind: "user", text: "Do it", at: Date.now() - 2000 }];
		live = { busy: true, tools: [] };
	}
	if (variant === "failed") {
		entries = [{ id: 1, kind: "user", text: "Do it" }, { id: 2, kind: "assistant", text: "", toolCalls: [], error: "provider 503 overloaded" }];
	}
	if (variant === "failed-then-answered") {
		entries = [
			{ id: 1, kind: "user", text: "Do it" },
			{ id: 2, kind: "assistant", text: "", toolCalls: [], error: "provider 503 overloaded" },
			{ id: 3, kind: "user", text: "Try again" },
			{ id: 4, kind: "assistant", text: "Here is the answer.", toolCalls: [] },
		];
	}
	if (variant === "failed-with-job") {
		entries = [{id: 1, kind: "user", text: "Do it"}, {id: 2, kind: "job-result", title: "Daily check", status: "done", summary: "All good"}];
		live = {busy: false, tools: [], failure: {reason: "model_error", detail: "provider 503 overloaded"}};
	}
	if (variant === "stopped") {
		entries = [{ id: 1, kind: "user", text: "Do it" }];
		live = { busy: false, tools: [], failure: { reason: "aborted", detail: "by user" } };
	}
	if (variant === "stopped-then-answered") {
		// A Stop while the bot answered (the cut-off text stays, then the server's marker), then a later message answered;
		// read back with no live failure, as after a reload (core stopped.ts).
		entries = [
			{ id: 1, kind: "user", text: "Do it" },
			{ id: 2, kind: "assistant", text: "Word Word Wor", toolCalls: [] },
			{ id: 3, kind: "stopped", at: 9000 },
			{ id: 4, kind: "user", text: "And now?" },
			{ id: 5, kind: "assistant", text: "Here is the answer.", toolCalls: [] },
		];
	}
	if (variant === "ask-cancelled") {
		entries = [
			{ id: 1, kind: "user", text: "Ask scout" },
			{ id: 2, kind: "assistant", text: "Asked scout.", toolCalls: [] },
			{ id: 3, kind: "ask-cancelled", from: "scout", outcome: "stopped", at: 9000 },
			{ id: 4, kind: "user", text: "Next" },
			{ id: 5, kind: "assistant", text: "Here is the answer.", toolCalls: [] },
		];
	}
	if (variant === "empty" || variant === "loading") entries = [];
	const chat = { ...emptyChat(), loaded: variant !== "loading", entries, live };
	const handle = { chat, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	return renderAsync(createElement(Chat, { bot: PI, handle, onUnauthorized: () => {}, onOpenSites: () => {} }));
}
export function renderWorkspaceAskCancelled() {
	const scout = { ...PI, slug: "travel-planner", name: "Scout", primary: false };
	const initialChat = {
		...emptyChat(),
		loaded: true,
		entries: [
			{ id: 1, kind: "user", text: "Check flights" },
			{ id: 2, kind: "assistant", text: "Asked Scout.", toolCalls: [] },
			{ id: 3, kind: "ask-cancelled", from: "travel-planner", outcome: "stopped", at: 9000 },
		],
		live: { busy: false, tools: [] },
	};
	return renderToString(
		createElement(Workspace, {
			bot: PI,
			bots: [PI, scout],
			initialChat,
			onOpenEntry: () => {},
			onJobCountChanged: () => {},
			onOpenSites: () => {},
			onOpenNav: () => {},
			onBusy: () => {},
			onUnauthorized: () => {},
			onChanged: () => {},
			infoOpen: false,
			onInfo: () => {},
			onAvatar: async () => {},
			onUpload: async () => {},
			onProblem: () => {},
			pending: [],
			onApprovalsChanged: () => {},
		}),
	);
}
export function renderTurn(options) {
	const turn = {
		type: "turn",
		key: "t1",
		open: false,
		prompt: { id: 1, kind: "user", text: "Do it" },
		items: [],
		steps: [],
		summary: "",
		failure: { reason: options.reason, detail: options.detail },
	};
	return renderToString(
		createElement(TurnView, {
			turn,
			latest: options.latest,
			expanded: false,
			onToggle: () => {},
		}),
	);
}
export function renderMixedSteps() {
	const items = [
			{
				type: "step",
				key: "s-run-1",
				step: {
					key: "s-run-1",
					family: "web_search",
					status: "running",
					title: "Searching the web…",
					calls: [{ callId: "c1", name: "web_search", category: "web_search", status: "running" }],
				},
			},
			{
				type: "step",
				key: "s-run-2",
				step: {
					key: "s-run-2",
					family: "bash",
					status: "running",
					title: "Running tests…",
					calls: [{ callId: "c2", name: "bash", category: "bash", status: "running" }],
				},
			},
			{
				type: "step",
				key: "s-asked-pending",
				step: {
					key: "s-asked-pending",
					family: "app",
					status: "asked",
					title: "Waiting to create a page in Notion",
					explanation: { text: "Waiting for your answer on the card" },
					calls: [{
						callId: "c3",
						name: "codemode",
						category: "app",
						status: "asked",
						appCall: { id: "c3", parentCallId: "p", server: "app-notion", app: "Notion", tool: "notion-create-pages", verb: "create", object: "page", status: "asked" },
					}],
				},
			},
			{
				type: "step",
				key: "s-asked-done",
				step: {
					key: "s-asked-done",
					family: "app",
					status: "asked",
					title: "Approved creating a task in Todoist",
					calls: [{
						callId: "c4",
						name: "codemode",
						category: "app",
						status: "asked",
						appDecision: "allow",
						appCall: { id: "c4", parentCallId: "p", server: "app-todoist", app: "Todoist", tool: "todoist-add-task", verb: "create", object: "task", status: "asked" },
					}],
				},
			},
			{
				type: "step",
				key: "s-custom-app",
				step: {
					key: "s-custom-app",
					family: "app",
					status: "done",
					title: "Used todoist",
					calls: [{
						callId: "c6",
						name: "codemode",
						category: "app",
						status: "done",
						appCall: { id: "c6", parentCallId: "p", server: "todoist", app: "todoist", tool: "list", verb: "list", object: "task", status: "done" },
					}],
				},
			},
			{
				type: "step",
				key: "s-err-app",
				step: {
					key: "s-err-app",
					family: "app",
					status: "error",
					title: "Couldn't update Linear",
					calls: [{
						callId: "c5",
						name: "codemode",
						category: "app",
						status: "error",
						appCall: { id: "c5", parentCallId: "p", server: "app-linear", app: "Linear", tool: "linear-update-issue", verb: "update", object: "issue", status: "error" },
					}],
				},
			},
	];
	const turn = {
		type: "turn",
		key: "t-steps",
		open: false,
		prompt: { id: 1, kind: "user", text: "Sync tasks" },
		steps: items.map((item) => item.step),
		summary: "",
		items,
	};
	return renderToString(
		createElement(TurnView, { turn, latest: true, expanded: true, onToggle: () => {} }),
	);
}
/** Renders a live turn with one successful read followed by a failed read. */
export function renderLiveToolFailure(expanded) {
	const [turn] = buildTimeline([
		{ id: 1, kind: "user", text: "Read both files" },
		{ id: 2, kind: "assistant", text: "", toolCalls: [
			{ callId: "first", name: "read", args: '{"path":"notes.md"}' },
			{ callId: "second", name: "read", args: '{"path":"missing.md"}' },
		] },
		{ id: 3, kind: "tool", callId: "first", name: "read", ok: true, text: "Notes" },
		{ id: 4, kind: "tool", callId: "second", name: "read", ok: false, text: "ENOENT" },
	], { busy: true, tools: [] });
	return renderToString(createElement(TurnView, { turn, latest: true, expanded, onToggle: () => {} }));
}
export function renderAskedApp(expanded) {
	const [turn] = buildTimeline([
		{ id: 1, kind: "user", text: "Make a page" },
		{ id: 2, kind: "tool", callId: "script", name: "codemode", ok: true, text: "", calls: [{
			id: "script/c1", parentCallId: "script", server: "app-notion", app: "Notion", tool: "notion-create-pages",
			verb: "create", object: "page", status: "asked",
		}] },
	]);
	return renderToString(createElement(TurnView, { turn, latest: true, expanded, onToggle: () => {} }));
}
export function renderLongTurn(expanded) {
	const entries = [{ id: 1, kind: "user", text: "Run many checks" }];
	for (let i = 1; i <= 7; i++) {
		entries.push({
			id: i * 2,
			kind: "assistant",
			text: i === 4 ? "Halfway done checking." : "",
			toolCalls: [{ callId: "c" + i, name: "bash", args: JSON.stringify({ command: "echo " + i }) }],
		});
		entries.push({ id: i * 2 + 1, kind: "tool", callId: "c" + i, name: "bash", ok: true, text: "ok" });
	}
	entries.push({ id: 99, kind: "assistant", text: "All checks passed.", toolCalls: [] });
	const [turn] = buildTimeline(entries);
	return renderToString(createElement(TurnView, { turn, latest: true, expanded, onToggle: () => {} }));
}
export function renderApp() {
	return renderToString(createElement(App));
}
const noop = () => {};
/** A bot's Settings page (the page that replaced the right-hand panel). */
export function renderBotPageOf(bot, busy) {
	const target = { ...PI, primary: (bot.slug ?? "pi") === "pi", ...bot };
	return renderToString(createElement(SettingsView, { place: { page: "bot", slug: target.slug }, bots: target.slug === PI.slug ? [target] : [PI, target], narrow: false, busyOf: () => busy, onBack: noop, onReplace: noop, onChanged: noop, onDeleted: noop, onUnauthorized: noop, focusSites: 0, onFocusedSites: noop }));
}
export function renderDeleteDialog(name, busy, error) {
	return renderToString(createElement(DeleteBotDialog, { name, busy, error: error ? { message: error } : undefined, onDelete: () => {}, onCancel: () => {} }));
}
export function renderPanels() {
	const noop = () => {};
	return renderToString(createElement(MemorySection, { slug: "pi", botName: "Pi", onUnauthorized: noop })) +
		renderToString(createElement(UsageSection, { slug: "pi", botName: "Pi", onUnauthorized: noop }));
}
export async function renderChat() {
	const chat = {
		...emptyChat(),
		loaded: true,
		nextBefore: 3,
		entries: [
			{ id: 4, kind: "user", text: evil + "\\n  indented" },
			{ id: 5, kind: "ask", from: "coder", text: "[from bot coder] " + evil },
			{ id: 6, kind: "assistant", text: "", toolCalls: [{ callId: "c1", name: "bash", args: '{"command":"' + evil + '"}' }] },
			{ id: 7, kind: "tool", callId: "c1", name: "bash", ok: false, text: evil },
			{ id: 8, kind: "assistant", text: "answer " + evil, toolCalls: [] },
			{ id: 9, kind: "reset" },
		],
		live: {
			busy: true,
			partial: "<img src=x onerror=alert(1)>",
			tools: [{ callId: "c2", name: "read", status: "running", args: evil }],
			failure: { reason: "error", detail: evil },
			retry: { at: 0, error: evil },
		},
	};
	const handle = { chat, status: "open", error: evil, loadingOlder: false, loadOlder: async () => {} };
	return renderAsync(createElement(Chat, { bot: PI, handle, onUnauthorized: () => {}, onOpenSites: () => {} }));
}
export function renderInbox() {
	const noop = () => {};
	const web = { kind: "approval", at: 1000, approval: { id: "w1", bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "https://example.com/a?b=1&x=<script>alert(1)</script>", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, rule: { kind: "matched", text: "example.com" } } };
	const skill = { kind: "approval", at: 1500, approval: { id: "s1", bot: "pi", conversation: 1, origin: "chat", kind: "skill", method: "review", host: "", pathPreview: "", body: "a long skill body the row must not decide on", status: "pending", createdAt: 1500, expiresAt: null, decidedBy: "", decidedAt: null } };
	const job = { kind: "job", at: 2000, job: { bot: "pi", id: "j1", title: "<b>tidy</b>", createdAt: 1500, startedAt: 2000 } };
	return renderToString(createElement(Inbox, { items: [web, skill, job], bots: [PI], now: 5000, decisions: [], sending: new Set(), sent: {}, problems: {}, onDecide: noop, onUndo: noop, onOpenApproval: noop, onOpenJob: noop, onOpenNav: noop }));
}
const inboxProps = () => {
	const noop = () => {};
	const web = { kind: "approval", at: 1000, approval: { id: "w1", bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "https://example.com/a?b=1", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, rule: { kind: "matched", text: "example.com" } } };
	const job = { kind: "job", at: 2000, job: { bot: "pi", id: "j1", title: "Nightly tidy", createdAt: 1500, startedAt: 2000 } };
	// A snooze saved with no end (before "Until I unsnooze" left the menu) must still read.
	const snoozed = [{ item: job, until: null }];
	const decided = (id, status, at) => ({ at, approval: { id, bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "/", status, createdAt: 900, expiresAt: null, decidedBy: "user", decidedAt: at - 1000, rule: { kind: "matched", text: "example.com" } } });
	// now is 5000 in this fixture (Jan 1, 1970): one card resolved today, one yesterday.
	const resolved = [decided("d1", "allowed", 4000), decided("d0", "denied", 4000 - 86_400_000)];
	return { items: [web], snoozed, resolved, bots: [PI], now: 5000, decisions: [], sending: new Set(), sent: {}, problems: {}, onDecide: noop, onUndo: noop, onOpenApproval: noop, onOpenJob: noop, onOpenNav: noop };
};
/** The inbox page with a pending row, a snoozed job and a resolved card from today (one from yesterday must not show). */
export function renderInboxGroups(pending = true) {
	return renderToString(createElement(Inbox, { ...inboxProps(), items: pending ? inboxProps().items : [] }));
}
/** Clicks every Snoozed row of the inbox page and returns the keys of the asks it asked to open. The page is called inside
 *  a server render (so its hooks have a dispatcher) and its element tree is kept instead of being rendered. */
export function clickInboxSnoozed() {
	const opened = [];
	const props = { ...inboxProps(), items: [], onOpenItem: (item) => opened.push(item) };
	let tree;
	const Probe = () => {
		tree = Inbox(props);
		return null;
	};
	renderToString(createElement(Probe));
	const nodes = (value) =>
		Array.isArray(value)
			? value.flatMap(nodes)
			: value && typeof value === "object"
				? [value, ...nodes(value.props?.children)]
				: [];
	for (const node of nodes(tree)) if (node.props?.className === "needs-you-row snoozed") node.props.onClick();
	return opened.map(itemKey);
}
export function renderSignedOut(loggedOut, notice) {
	return renderToString(createElement(SignedOut, { loggedOut, notice, onDismissNotice: noop }));
}
export function renderUndoToasts() {
	const approval = { id: "w1", bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "https://example.com/a?b=1", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, rule: { kind: "matched", text: "example.com" } };
	const waiting = { key: "pi:1:w1", decision: "allow", approval, at: 9000 };
	return renderToString(createElement(UndoToasts, { windows: [waiting], bots: [PI], now: 9500, onUndo: noop }));
}

const sectionItem = (i) => ({ kind: "approval", at: 1000 + i, approval: { id: "w" + i, bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "https://example.com/a?b=1", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, rule: { kind: "matched", text: "example.com" } } });
const renderSection = (items, extra) => renderToString(createElement(NeedsYouSection, { items, bots: [PI], now: Date.now(), onOpenItem: () => {}, onOpenInbox: () => {}, ...extra }));
export function renderNeedsYouSection() {
	return renderSection([sectionItem(1)]);
}
/** Nothing pending (only snoozed or resolved asks exist, and they live on the inbox page now): nothing at all. */
export function renderNeedsYouSectionEmpty() {
	return renderSection([]);
}
/** The sidebar holds the section after its last ask left (useHeldWhileHovered): the heading stays, without rows. */
export function renderNeedsYouSectionHeld() {
	return renderSection([], { held: true });
}
/** Eight pending asks: six rows, then "View all". */
export function renderNeedsYouSectionMany() {
	return renderSection(Array.from({ length: 8 }, (_, i) => sectionItem(i)));
}
/** The wide sidebar with the Needs you section (a pending ask and its opener). */
export function renderSidebarSection() {
	return renderSidebarNeedsYou(1, { needsYouItems: [sectionItem(1)], onOpenNeedsYouItem: () => {} });
}
/** The sidebar with the inbox opener: in the rail it is the bell (the wide sidebar has the section instead). */
export function renderSidebarNeedsYou(needsYou, extra) {
	return renderToString(createElement(Sidebar, { bots: [PI], selected: undefined, busyOf: () => false, seen: {}, now: 5000, onSelect: () => {}, onNewBot: () => {}, onConnectApps: () => {}, onLogout: () => {}, needsYou, onOpenInbox: () => {}, ...extra }));
}
/** The bell's drawing (web/src/icons.tsx): what the rail renders for Needs you. */
export const BELL_PATH = "M4 11.5V7a4 4 0 018 0v4.5l1 1.5H3z M6.5 14a1.5 1.5 0 003 0";
const cardProps = (item, position, snoozedUntil) => {
	const noop = () => {};
	return { item, position, snoozedUntil, bots: [PI], now: 5000, decisions: [], sending: new Set(), sent: {}, problems: {}, onDecide: noop, onUndo: noop, onSnooze: async () => {}, onUnsnooze: async () => {}, onReply: async () => {}, onOpenChat: noop, onNavigate: noop, onClose: noop };
};
export function renderNeedsYouCard() {
	const web = { kind: "approval", at: 1000, approval: { id: "w1", bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "https://example.com/a?b=1&x=<script>alert(1)</script>", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, rule: { kind: "matched", text: "example.com" } } };
	return renderToString(createElement(NeedsYouCard, cardProps(web, { index: 0, total: 2 }, undefined)));
}
export function renderNeedsYouCardSkill() {
	const skill = { kind: "approval", at: 1500, approval: { id: "s1", bot: "pi", conversation: 1, origin: "chat", kind: "skill", method: "review", host: "", pathPreview: "", body: "<script>alert(1)</script> do the thing", status: "pending", createdAt: 1500, expiresAt: null, decidedBy: "", decidedAt: null } };
	return renderToString(createElement(NeedsYouCard, cardProps(skill, { index: 1, total: 2 }, undefined)));
}
export function renderNeedsYouCardComputer() {
	const computer = { kind: "approval", at: 1000, approval: { id: "c1", bot: "pi", conversation: 1, origin: "chat", kind: "computer", method: "bash", host: "", pathPreview: "rm -rf /tmp/stage", body: "", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null } };
	return renderToString(createElement(NeedsYouCard, cardProps(computer, { index: 0, total: 1 }, undefined)));
}
export function renderNeedsYouCardTool() {
	const tool = { kind: "approval", at: 1000, approval: { id: "t1", bot: "pi", conversation: 1, origin: "chat", kind: "tool", method: "create_issue", host: "github", pathPreview: "[redacted: arguments look like a password]", appApproval: { action: "use a connected app" }, body: "", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null } };
	return renderToString(createElement(NeedsYouCard, cardProps(tool, { index: 0, total: 1 }, undefined)));
}
export function renderNeedsYouCardEgress(variant) {
	const egress = { kind: "approval", at: 1000, approval: { id: "e1", bot: "pi", conversation: 1, origin: "chat", kind: "egress", method: "POST", host: "api.example.com", pathPreview: "/v1/charges", body: "", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, rule: { kind: "matched", text: "api.example.com" } } };
	if (variant === "room") egress.room = true;
	if (variant === "unknown") egress.approval.kind = "future";
	return renderToString(createElement(NeedsYouCard, cardProps(egress, { index: 0, total: 1 }, undefined)));
}
export function renderNeedsYouCardWebNoAddress() {
	const web = { kind: "approval", at: 1000, approval: { id: "w0", bot: "pi", conversation: 1, origin: "chat", kind: "web", method: "GET", host: "", pathPreview: "", body: "", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null } };
	return renderToString(createElement(NeedsYouCard, cardProps(web, { index: 0, total: 1 }, undefined)));
}
export function renderNeedsYouCardJob() {
	const job = { kind: "job", at: 2000, job: { bot: "pi", id: "j1", title: "Nightly tidy", createdAt: 1500, startedAt: 2000 } };
	return renderToString(createElement(NeedsYouCard, cardProps(job, { index: 0, total: 1 }, undefined)));
}
export function renderNeedsYouCardJobApproval() {
	const item = { kind: "approval", at: 1000, approval: { id: "j1a", bot: "pi", conversation: 2, origin: "chat", kind: "web", method: "GET", host: "example.com", pathPreview: "https://example.com/", status: "pending", createdAt: 1000, expiresAt: null, decidedBy: "", decidedAt: null, jobId: "j1", jobTitle: "Nightly tidy" } };
	return renderToString(createElement(NeedsYouCard, cardProps(item, { index: 0, total: 1 }, undefined)));
}
export function renderNeedsYouCardSnoozed() {
	const job = { kind: "job", at: 2000, job: { bot: "pi", id: "j1", title: "Nightly tidy", createdAt: 1500, startedAt: 2000 } };
	return renderToString(createElement(NeedsYouCard, cardProps(job, undefined, null)));
}
`;

/** Bundle the SSR entry and run `use` on the loaded module (temp dir removed afterwards). */
type Ssr = {
	stepIconFor(family: string): string;
	renderMixedSteps(): string;
	renderAskedApp(expanded: boolean): string;
	renderLongTurn(expanded: boolean): string;
	renderWorkspaceAskCancelled(): string;
	renderApp(): string;
	renderPanels(): string;
	renderChat(): Promise<string>;
	renderInbox(): string;
	renderSignedOut(loggedOut: boolean, notice?: string): string;
	renderUndoToasts(): string;
	renderInboxGroups(pending?: boolean): string;
	clickInboxSnoozed(): string[];
	renderSidebarSection(): string;
	renderSidebarNeedsYou(needsYou: number | undefined, extra?: Record<string, unknown>): string;
	BELL_PATH: string;
	renderNeedsYouSection(): string;
	renderNeedsYouSectionEmpty(): string;
	renderNeedsYouSectionHeld(): string;
	renderNeedsYouSectionMany(): string;
	renderNeedsYouCard(): string;
	renderNeedsYouCardSkill(): string;
	renderNeedsYouCardComputer(): string;
	renderNeedsYouCardTool(): string;
	renderNeedsYouCardEgress(variant?: "room" | "unknown"): string;
	renderNeedsYouCardWebNoAddress(): string;
	renderNeedsYouCardJob(): string;
	renderNeedsYouCardJobApproval(): string;
	renderNeedsYouCardSnoozed(): string;
	renderMarkdownChat(): Promise<string>;
	renderTurn(options: { latest: boolean; reason: string; detail?: string }): string;
	renderLiveToolFailure(expanded: boolean): string;
	renderTimeline(
		variant:
			| "finished"
			| "running"
			| "just-finished"
			| "thinking"
			| "failed"
			| "failed-then-answered"
			| "stopped-then-answered"
			| "ask-cancelled"
			| "failed-with-job"
			| "job-started"
			| "missed"
			| "missed-handled"
			| "stopped"
			| "empty"
			| "loading"
			| "ask-reply"
			| "quoted"
			| "job-done"
			| "job-failed"
			| "job-cancelled"
			| "job-wake",
	): Promise<string>;
	renderSites(): string[];
	renderBotPageOf(bot: { slug: string; name: string }, busy: boolean): string;
	renderDeleteDialog(name: string, busy: boolean, error?: string): string;
};

for (const [variant, status] of [
	["job-done", "Done"],
	["job-failed", "Failed"],
	["job-cancelled", "Cancelled"],
] as const)
	test(`chat renders ${variant} summary with safe Markdown and escapes hostile HTML`, async () => {
		await withSsr(async (ssr) => {
			const html = (await ssr.renderTimeline(variant)).replaceAll("<!-- -->", "");
			assert.match(html, /class="job-card"/);
			assert.ok(html.includes(status.replaceAll("'", "&#x27;")));
			assert.match(html, /Routine:/);
			assert.match(html, /<strong>plain<\/strong>/);
			assert.match(html, /&lt;script&gt;/);
			assert.doesNotMatch(html, /<script>/);
		});
	});

async function withSsr(use: (ssr: Ssr) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "ssr-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs", // react is CommonJS; an ESM bundle cannot require node built-ins
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		await use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("chat missed-run times use the owner's timezone even when the browser uses UTC", async () => {
	await withSsr(async (ssr) => {
		const previous = process.env.TZ;
		process.env.TZ = "UTC";
		try {
			const expected = new Date(10000).toLocaleString(undefined, { timeZone: "Asia/Ho_Chi_Minh" });
			const browser = new Date(10000).toLocaleString();
			assert.notEqual(expected, browser);
			for (const variant of ["missed", "missed-handled"] as const) {
				const html = (await ssr.renderTimeline(variant)).replaceAll("<!-- -->", "");
				assert.ok(html.includes(expected), html);
				assert.ok(!html.includes(browser), html);
			}
		} finally {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});
});

test("chat shows safe background starts and current missed-run controls, retaining handled notices", async () => {
	await withSsr(async (ssr) => {
		assert.match(await ssr.renderTimeline("job-started"), /data-status="queued">Queued/);
		const html = await ssr.renderTimeline("missed");
		assert.match(html, /aria-label="Missed routine run"/);
		assert.match(html, />Run now</);
		assert.match(html, />Skip</);
		assert.match(html, /&lt;script&gt;/);
		assert.doesNotMatch(html, /<script>/);
		const handled = await ssr.renderTimeline("missed-handled");
		assert.match(handled, /Handled/);
		assert.doesNotMatch(handled, />Run now<|>Skip</);
	});
});

test("a failed unanswered chat still shows its failure and Try again after a passive job result", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("failed-with-job")).replaceAll("<!-- -->", "");
		assert.match(html, /The AI service is busy right now\. Try again in a moment\./);
		assert.match(html, /Try again/);
		assert.match(html, /Daily check/);
	});
});

test("SSR smoke: App, Chat (every entry kind + live state), the sections of a bot's page and its Settings page render; hostile text is escaped", async () => {
	await withSsr(async (ssr) => {
		assert.ok(ssr.renderApp().length > 0);
		assert.ok(ssr.renderPanels().length > 0);
		assert.ok(ssr.renderBotPageOf({ slug: "scout", name: "Scout" }, false).length > 0);

		const html: string = (await ssr.renderChat()).replaceAll("<!-- -->", "");
		assert.doesNotMatch(html, /<script>alert/, "no raw script tag from data");
		assert.doesNotMatch(html, /<img src=x/, "no raw img tag from the live partial");
		assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
		assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
		assert.match(html, /coder/, "the asking bot is shown");
		assert.match(html, /answer &lt;script&gt;/);
	});
});

test("SSR markdown: assistant text renders strong/code/lists/quote/pre and safe links; no javascript: href, no raw HTML", async () => {
	await withSsr(async (ssr) => {
		const html: string = (await ssr.renderMarkdownChat()).replaceAll("<!-- -->", "");
		assert.match(html, /<strong>strong<\/strong>/);
		assert.match(html, /<em>emphasis<\/em>/);
		assert.match(html, /<code>code<\/code>/);
		assert.match(html, /<h3>Heading<\/h3>/);
		assert.match(html, /<ul><li>item one<\/li><li>item two<\/li><\/ul>/);
		assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
		assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
		assert.match(
			html,
			/<pre class="hljs"><code>fenced {2}&lt;b&gt;kept&lt;\/b&gt;\n {2}indented<\/code><\/pre>/,
			"fence keeps whitespace, markup inside is text",
		);
		assert.match(html, /line<br\/>break\./, "a newline is a line break");

		// Safe links: https/mailto only, new tab, no opener.
		assert.match(
			html,
			/<a href="https:\/\/example\.com\/x\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">ok<\/a>/,
		);
		assert.match(
			html,
			/<a href="https:\/\/example\.org\/y" target="_blank" rel="noopener noreferrer">/,
		);
		assert.doesNotMatch(html, /href="javascript:/i);
		assert.doesNotMatch(html, /href="data:/i);
		const allHrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
		assert.ok(allHrefs.length >= 2);
		for (const href of allHrefs)
			assert.match(href ?? "", /^(https?:\/\/|mailto:)/i, `href ${href}`);
		assert.match(
			html,
			/bad bad2 bad3/,
			"a refused link is shown as its label, without a destination",
		);
		assert.equal(
			[...html.matchAll(/<a /g)].every((m) =>
				html.slice(m.index, m.index + 200).includes('rel="noopener noreferrer"'),
			),
			true,
		);

		// Raw HTML in the message is escaped text.
		assert.doesNotMatch(html, /<img src=x/);
		assert.doesNotMatch(html, /<script>alert\(4\)/);
		assert.match(
			html,
			/&lt;img src=x onerror=alert\(3\)&gt; &lt;script&gt;alert\(4\)&lt;\/script&gt;/,
		);

		// The live partial goes through the same renderer; its unclosed markers stay literal.
		assert.match(html, /typing \*\*unclosed and `tick and \[link\]\(<a href="https:\/\/a\.test"/);
		assert.doesNotMatch(html, /<strong>unclosed/);

		// User and ask text are not markdown: shown as written.
		assert.match(html, /\*\*not bold\*\* &lt;i&gt;x&lt;\/i&gt;/);
		assert.match(html, /\*\*ask is plain\*\* too/);
		assert.doesNotMatch(html, /<strong>not bold/);
		assert.doesNotMatch(html, /<strong>ask is plain/);
	});
});

test("SSR websites section: chips (removable only on the bot's own list), default-list switch, 'Any website', sandbox-off note, busy lock; hostile text escaped", async () => {
	await withSsr((ssr) => {
		const [own, inherited, hostile, anyBusy, empty] = ssr
			.renderSites()
			.map((html) => html.replaceAll("<!-- -->", ""));
		assert.match(
			own ?? "",
			/<div class="role-row" id="sites"><h4>Websites scripts &amp; commands may reach<\/h4>/,
		);
		assert.match(
			own ?? "",
			/<li class="chip"><span>example\.com<\/span><button[^>]*aria-label="Remove example\.com"/,
		);
		assert.match(own ?? "", /<li class="chip"><span>\*\.github\.com<\/span>/);
		assert.match(
			own ?? "",
			/Other websites are blocked for commands \(web search and browser still work\)\./,
		);
		assert.equal(
			[...(own ?? "").matchAll(/<p class="quiet">/g)].length,
			1,
			"one status line, not one per fact",
		);
		assert.match(own ?? "", />Use the default list<\/button>/);
		assert.match(inherited ?? "", /Uses the default list\./);
		assert.match(inherited ?? "", />Use its own list<\/button>/);
		assert.doesNotMatch(inherited ?? "", /chip-x/, "the default list is not edited chip by chip");
		assert.doesNotMatch(inherited ?? "", /isn&#x27;t enforced/);
		assert.match(hostile ?? "", /isn&#x27;t enforced/, "says when the sandbox is off");
		assert.match(
			hostile ?? "",
			/<p class="quiet">Other websites are blocked for commands \(web search and browser still work\)\. The sandbox is off/,
			"the facts share one line",
		);
		assert.doesNotMatch(hostile ?? "", /<img src=x/);
		assert.match(hostile ?? "", /&lt;img src=x onerror=alert\(1\)&gt;/);
		assert.match(anyBusy ?? "", /<span>Any website<\/span>/);
		assert.match(anyBusy ?? "", /Scripts and commands may reach any website\./);
		assert.match(anyBusy ?? "", /Pi is busy\. Change this when it&#x27;s done\./);
		assert.match(anyBusy ?? "", /class="chip-x" disabled=""/, "locked while the bot works");
		assert.match(empty ?? "", /None yet\./);
		assert.match(
			empty ?? "",
			/No direct network access for commands yet \(web search and browser still work\)\./,
		);
		assert.match(
			own ?? "",
			/<input placeholder="example\.com or \*\.example\.com" aria-label="Add a website for Pi"/,
		);
	});
});

test("SSR timeline (Simple): a finished turn folds to one summary + duration header (trailing chevron), then the answer with no duplicate footer; no raw tool names or JSON", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("finished")).replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<button type="button" class="fold" aria-expanded="false"><span class="fold-label">Looked at 2 files and 1 step didn&#x27;t work<\/span><span class="fold-meta">· 32s<\/span><span class="fold-chevron" aria-hidden="true"><svg/,
		);
		assert.match(
			html,
			/<div class="answer"><div class="md"><p>Here is <strong>the answer<\/strong>\.<\/p>/,
		);
		assert.doesNotMatch(html, /class="turn-foot"/, "duplicate bottom turn-foot is gone");
		assert.doesNotMatch(
			html,
			/class="copy icon-only"/,
			"the turn-foot copy button is gone (P3a: Copy lives in the message's ⋯ menu)",
		);
		// The answer carries the message group: react, reply, ⋯ — plain words for a screen reader, never hover-only.
		assert.match(
			html,
			/<div class="msg-actions bot"><button[^>]*>.*<span class="sr-only">React to this answer<\/span>.*<\/button><button[^>]*>.*<span class="sr-only">Reply<\/span>.*<\/button><button[^>]*>.*<span class="sr-only">More actions<\/span>/s,
		);
		assert.match(
			html,
			/<div class="msg-actions user"><button[^>]*>.*<span class="sr-only">React to this message<\/span>/s,
			"the user's own bubbles get the group too",
		);
		// Folded: the steps themselves are not in the page at all.
		assert.doesNotMatch(html, /class="step /);
		assert.doesNotMatch(html, /look at the files first/, "commentary lives inside the steps");
		// Nothing technical anywhere in the default view.
		assert.doesNotMatch(
			html,
			/\bbash\b|\bread\b|team_ask|"path"|"command"|curl|workspace\/notes|blocked by request policy|\{&quot;/,
		);
		// User and ask messages are bubbles; the ask is labelled with the asking bot.
		assert.match(html, /<div class="bubble user">Please check the site<\/div>/);
		assert.match(
			html,
			/<div class="bubble-label"><span class="avatar s20 av-\d" aria-hidden="true">C<\/span><span>From coder<\/span>.*<\/div><div class="msg-inner ask"><div class="bubble ask">Can you help\?<\/div>/,
		);
		// One answer column, no nested scroll container.
		assert.equal([...html.matchAll(/class="column"/g)].length, 1);
		// The header has no view switch any more (it moved to the bot's Settings page).
		assert.doesNotMatch(html, /segmented|>Simple<|>Detailed</);
	});
});

test("SSR timeline: with no step running yet, the one working line shows the 24px live avatar and says 'Thinking…'", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("thinking")).replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<div class="status-row"><span class="avatar s24 (?:blob-avatar|av-\d+)"[^>]*data-state="thinking"[^>]*>.*<span class="live-status-label shimmer">Thinking…<\/span>/,
		);
		assert.doesNotMatch(html, /role="status">Working…</);
		assert.doesNotMatch(html, /Making progress|Still on it|Taking a bit/);
		assert.match(html, /<div class="status-words" role="status"><\/div>/, "the header stays quiet");
	});
});

test("SSR timeline: the running turn opens its live steps, shows the ack as prose, one working line with the 24px avatar and elapsed time — no typing row, no 1:1 busy hint, no header words", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("running")).replaceAll("<!-- -->", "");
		assert.match(html, /<section class="turn open">/);
		assert.match(
			html,
			/aria-expanded="true"><span class="fold-label">Hide steps<\/span>.*<span class="fold-chevron"/,
			"live steps start open with trailing chevron",
		);
		assert.match(html, /class="steps".*?step-title/, "live step rows are rendered");
		assert.match(
			html,
			/<div class="status-row"><span class="avatar s24 (?:blob-avatar|av-\d+)"[^>]*data-state="tool"[^>]*>.*<span class="live-status-label shimmer">Asking scout…<\/span><span class="muted" aria-hidden="true"> · \d{1,2}s<\/span><\/div>/,
		);
		assert.match(
			html,
			/<div class="answer partial"><div class="md"><p>Working on \*\*it<\/p>/,
			"streamed text renders through markdown as plain prose; the unclosed marker stays literal",
		);
		assert.match(
			html,
			/<div class="answer" id="entry-\d+" tabindex="-1"><div class="md"><p>Asking scout\.<\/p>/,
			"the acknowledgement streams as prose, not a step line",
		);
		assert.doesNotMatch(
			html,
			/helper-pill|typing-row/,
			"one working line, nothing above the composer",
		);
		assert.doesNotMatch(html, /team_ask|"bot"|question/, "no raw tool name or JSON while it runs");
		assert.doesNotMatch(html, /class="turn-foot"/, "no duplicate bottom turn footer");
		// Composer while busy in 1:1 chat: no separate busy-hint line (status lives in the transcript); Stop button stays.
		assert.doesNotMatch(html, /busy-hint|your message will be added/);
		assert.match(
			html,
			/placeholder="Add to what Pi is doing"/,
			"the placeholder follows the state",
		);
		assert.match(
			html,
			/<button type="button" class="round stop">.*<span class="sr-only">Stop<\/span><\/button>/,
		);
		assert.match(
			html,
			/<div class="status-words" role="status"><\/div>/,
			"the header carries no working phrase (owner decision 2026-11-22)",
		);
		assert.doesNotMatch(html, />Queue<|>Steer<|>Abort</);
		const idle = await ssr.renderTimeline("finished");
		assert.doesNotMatch(idle, /busy-hint|helper-pill|round stop/);
		assert.match(idle, /placeholder="Message Pi"/);
		assert.match(idle, /<button type="button" class="round send" disabled="">/);
		assert.doesNotMatch(idle, /Reset/, "Start over lives on the bot's page, not in the composer");
	});
});

test("SSR timeline: a turn that failed shows a plain message, offers Try again, and never renders technical details", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("failed")).replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<div class="alert"><span class="alert-icon">.*<p>The AI service is busy right now\. Try again in a moment\.<\/p>/,
		);
		assert.match(html, />Try again<\/button>/);
		assert.match(
			html,
			/<div class="status-words" role="status" title="Didn&#x27;t finish">Didn&#x27;t finish<\/div>/,
		);
		assert.doesNotMatch(html, />Details<\/button>/);
		assert.doesNotMatch(html, /503|overloaded|provider/);

		const raw = ssr
			.renderTurn({
				latest: true,
				reason: "error",
				detail: "400 invalid_request_error request_id=req_abc",
			})
			.replaceAll("<!-- -->", "");
		assert.match(raw, /<p>Something went wrong on our side\. Try again\.<\/p>/);
		assert.doesNotMatch(raw, /400|invalid_request_error|request_id|req_abc|Details/);
	});
});

test("SSR timeline: a turn the user stopped says 'Stopped.' — no failure text, no Try again", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("stopped")).replaceAll("<!-- -->", "");
		assert.match(html, />Stopped\.<\/p>/);
		assert.doesNotMatch(html, /Something went wrong|Try again|aborted/);
	});
});

test("SSR timeline: a stopped turn keeps 'Stopped.' under its cut-off answer after a later message was sent and answered (Devin QA 2026-11-23)", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("stopped-then-answered")).replaceAll("<!-- -->", "");
		assert.equal(html.match(/>Stopped\.<\/p>/g)?.length, 1, "exactly one Stopped. line");
		assert.match(
			html,
			/Word Word Wor[\s\S]*?<p class="muted stopped">Stopped\.<\/p>[\s\S]*?And now\?[\s\S]*?Here is the answer\./,
			"under the cut-off answer, before the later exchange",
		);
		assert.doesNotMatch(html, /Something went wrong|Try again|Couldn&#x27;t answer|aborted/);
	});
});

test("SSR timeline: an ask-cancelled entry renders one quiet notice line under its turn and escapes text", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("ask-cancelled")).replaceAll("<!-- -->", "");
		assert.match(
			html,
			/Asked scout\.[\s\S]*?<div class="notice">Stopped asking scout\.<\/div>[\s\S]*?Next/,
		);
		assert.doesNotMatch(html, /askRequest|taskId/);
	});
});

test("SSR Workspace (App.tsx -> Chat): ask-cancelled notice shows the bot display name, not its slug", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderWorkspaceAskCancelled().replaceAll("<!-- -->", "");
		assert.match(html, /<div class="notice">Stopped asking Scout\.<\/div>/);
		assert.doesNotMatch(html, /Stopped asking travel-planner/);
	});
});

test("SSR timeline: an older failed turn followed by an answered turn renders the bare muted line and no alert or Details", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("failed-then-answered")).replaceAll("<!-- -->", "");
		assert.match(html, /<p class="muted stopped">Couldn&#x27;t answer this one\.<\/p>/);
		assert.doesNotMatch(html, />Details<\/button>/);
		assert.match(html, /Here is the answer\./);
		assert.doesNotMatch(html, /class="alert"/);
		assert.doesNotMatch(html, />Try again<\/button>/);
		assert.doesNotMatch(html, /503|overloaded|provider/);
	});
});

test("SSR timeline: an older aborted turn still says 'Stopped.' and a newest failed turn without retry still keeps the Alert", async () => {
	await withSsr((ssr) => {
		const olderAborted = ssr
			.renderTurn({ latest: false, reason: "aborted", detail: "by user" })
			.replaceAll("<!-- -->", "");
		assert.match(olderAborted, />Stopped\.<\/p>/);
		assert.doesNotMatch(olderAborted, /Couldn&#x27;t answer this one\.|class="alert"|aborted/);

		const newestNoRetry = ssr
			.renderTurn({ latest: true, reason: "model_error", detail: "503 Service Unavailable" })
			.replaceAll("<!-- -->", "");
		assert.match(
			newestNoRetry,
			/class="alert".*The AI service is busy right now\. Try again in a moment\./,
		);
		assert.doesNotMatch(
			newestNoRetry,
			/Couldn&#x27;t answer this one\.|503|Service Unavailable|Details/,
		);
	});
});

test("SSR bot page: no technical-details switch anywhere in the bot page or chat header", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderApp();
		assert.doesNotMatch(html, /segmented/);
		const page = ssr.renderBotPageOf({ slug: "pi", name: "Pi" }, false).replaceAll("<!-- -->", "");
		assert.doesNotMatch(page, /Show technical details|Hide technical details|detail-switch/);
	});
});

test("SSR timeline: live steps stay plain inert rows and the same turn returns to the collapsed default once finished", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("running")).replaceAll("<!-- -->", "");
		assert.match(html, /<span class="fold-label">Hide steps<\/span>/);
		assert.match(html, /<div class="step-line"><span class="step-ico">/);
		assert.doesNotMatch(
			html,
			/step-toggle|class="step-details"|class="raw-name"|class="call"|>Arguments<|>Output</,
		);
		const finished = (await ssr.renderTimeline("just-finished")).replaceAll("<!-- -->", "");
		assert.match(finished, /aria-expanded="false"><span class="fold-label">Asked scout<\/span>/);
		assert.match(finished, /I heard back\./);
		assert.doesNotMatch(finished, /class="step-line"|class="turn open"/);
	});
});

test("SSR timeline: long expanded turn activates bounded scrollable drawer and separates commentary prose from step lists", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderLongTurn(true).replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<section class="turn-work scrollable" tabindex="0" aria-label="Working steps">/,
		);
		assert.match(
			html,
			/<\/ul><div class="turn-commentary"><div class="md"><p>Halfway done checking\.<\/p><\/div><\/div><ul class="steps">/,
		);
	});
});

test("SSR timeline: a later failed step follows the successful step when open and stays visible when folded", async () => {
	await withSsr((ssr) => {
		const open = ssr.renderLiveToolFailure(true);
		assert.match(open, />Looked at a file<.*>Couldn&#x27;t open that file</s);
		assert.equal(open.match(/>Couldn&#x27;t open that file</g)?.length, 1);

		const folded = ssr.renderLiveToolFailure(false);
		assert.match(folded, />Couldn&#x27;t open that file</);
		assert.doesNotMatch(folded, />Looked at a file</);
	});
});

test("SSR delete bot: 'Delete bot' in the bot's Danger zone for other bots, an explanation (no button) for the main bot; the confirm dialog says it in plain words", async () => {
	await withSsr((ssr) => {
		const clean = (html: string) => html.replaceAll("<!-- -->", "");
		const primary = clean(ssr.renderBotPageOf({ slug: "pi", name: "Pi" }, false));
		assert.doesNotMatch(primary, /Delete bot/, "the primary bot cannot be deleted");
		assert.match(primary, /Pi is your main bot, so it can&#x27;t be deleted\./);

		const scout = clean(ssr.renderBotPageOf({ slug: "scout", name: "Scout" }, false));
		assert.match(scout, /<button type="button" class="link quiet-danger">Delete bot<\/button>/);
		assert.ok(
			scout.indexOf("Delete bot") > scout.indexOf('id="danger"') &&
				scout.indexOf("Delete bot") > scout.indexOf('id="usage"'),
			"in the Danger zone, the last card of the page",
		);
		assert.ok(
			scout.indexOf("Start over…") < scout.indexOf("Delete bot"),
			"Start over, then Delete",
		);
		assert.doesNotMatch(scout, /role="alertdialog"/, "the dialog is closed until asked for");
		assert.doesNotMatch(scout, /Stop Scout first/);

		const working = clean(ssr.renderBotPageOf({ slug: "scout", name: "Scout" }, true));
		assert.match(
			working,
			/<button type="button" class="link quiet-danger" disabled="">Delete bot<\/button>/,
		);
		assert.match(working, /Stop Scout first\./);

		const dialog = clean(ssr.renderDeleteDialog("Scout", false));
		// A native confirmation dialog: the modality is the element's, not an attribute.
		assert.match(dialog, /^<dialog class="modal" aria-labelledby="delete-bot-title"/);
		assert.doesNotMatch(dialog, /aria-modal|role="alertdialog"|modal-backdrop/);
		assert.match(dialog, /<h2 id="delete-bot-title">Delete Scout\?<\/h2>/);
		assert.match(
			dialog,
			/It will disappear from Pot with its notes and files\. Its files are kept in the trash folder on this computer\./,
		);
		assert.ok(dialog.indexOf(">Cancel<") < dialog.indexOf(">Delete<"), "Cancel first, Delete last");
		assert.match(dialog, /<button type="button" class="danger">Delete<\/button>/);
		assert.match(dialog, /class="ghost">Cancel<\/button>/);
		assert.doesNotMatch(
			dialog,
			/slug|conversation|trash\/|sqlite|chat/i,
			"the chat is not claimed removed",
		);

		// A refusal is shown inside it, in plain words, escaped.
		const failed = clean(
			ssr.renderDeleteDialog("Scout", false, "Scout is working. <b>Stop</b> it first"),
		);
		assert.match(failed, /Scout is working\. &lt;b&gt;Stop&lt;\/b&gt; it first/);
		assert.doesNotMatch(failed, /<b>/);
		assert.match(clean(ssr.renderDeleteDialog("Scout", true)), /disabled=""[^>]*>Cancel/);
	});
});

test("delete bot dialog: focus starts on Cancel, Esc cancels through the native modal, no inline style", () => {
	const source = readFileSync(path.join(root, "web/src/DeleteBot.tsx"), "utf8");
	assert.match(source, /cancel\.current\?\.focus\(\)/, "focus on Cancel");
	assert.match(
		source,
		/useEffect\(\(\) => \{\s*if \(!busy\) cancel\.current\?\.focus\(\);\s*\}, \[busy\]\)/,
		"focus returns to Cancel when the buttons are enabled again after a failure",
	);
	// Esc is the dialog's `cancel` event (Modal.tsx): this dialog only says what closing means, and Tab containment is the
	// browser's.
	assert.match(source, /onClose=\{onCancel\}/, "Esc cancels");
	assert.match(source, /canClose=\{!busy\}/, "not while the request is in flight");
	assert.doesNotMatch(source, /trapTab|aria-modal|role="alertdialog"|event\.key !== "Tab"/);
	assert.doesNotMatch(source, /style=\{|innerHTML/);
});

test("SSR reply render: a sent quote shows as a chip above the user's bubble, and the bubble holds only the new words", async () => {
	await withSsr(async (ssr) => {
		const html = (await ssr.renderTimeline("quoted")).replaceAll("<!-- -->", "");
		assert.match(html, /<div class="quote-chip">Bây giờ là 8:15 sáng\.<\/div>/);
		assert.match(html, /<div class="bubble user">còn giờ\?<\/div>/);
		assert.doesNotMatch(html, /bubble user">&gt; /);
	});
});

test("SSR inbox: a web card's full address and rule line are on the row, escaped; a skill card offers no Allow; a job row is named", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderInbox().replaceAll("<!-- -->", "");
		// P0-6: the FULL address (query included) is on the row itself, as escaped text — never raw HTML.
		assert.match(
			html,
			/https:\/\/example\.com\/a\?b=1&amp;x=&lt;script&gt;alert\(1\)&lt;\/script&gt;/,
		);
		assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
		assert.match(html, /Matches your rule:/);
		// Only the web card can be decided here: the skill card's body is long, so its row only opens the card.
		assert.equal(
			html.split(">Allow once<").length - 1,
			1,
			"one Allow button, on the web card's row only",
		);
		assert.match(html, /Open card/);
		assert.match(html, /aria-label="Deny — /, "each row's buttons name their row");
		assert.match(html, /&lt;b&gt;tidy&lt;\/b&gt;/, "the job's title is escaped text");
	});
});

test("SSR inbox page: under the pending list, Snoozed rows open the focused card and Done today rows are read-only with the outcome words; no toggles", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderInboxGroups().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<section class="inbox-group" aria-label="Snoozed"><h2 class="inbox-group-head">Snoozed<\/h2>/,
		);
		assert.match(html, /<button type="button" class="needs-you-row snoozed">/);
		assert.match(html, /Nightly tidy/, "the snoozed job's title");
		assert.match(html, /Snoozed until you unsnooze/, "a snooze saved with no end still reads");
		assert.match(
			html,
			/<section class="inbox-group" aria-label="Done today"><h2 class="inbox-group-head">Done today<\/h2>/,
		);
		assert.match(html, /<div class="needs-you-row resolved">/, "read-only: not a button");
		assert.match(html, /Allowed once/, "the outcome words");
		assert.doesNotMatch(html, />Denied</, "yesterday's resolved card is not in Done today");
		assert.doesNotMatch(html, /needs-you-group-head|aria-expanded/, "both groups are always open");
		assert.ok(
			html.indexOf('class="inbox-list"') < html.indexOf('aria-label="Snoozed"') &&
				html.indexOf('aria-label="Snoozed"') < html.indexOf('aria-label="Done today"'),
			"pending, then Snoozed, then Done today",
		);
		// With nothing pending the groups are still the way to a snoozed ask.
		const quiet = ssr.renderInboxGroups(false).replaceAll("<!-- -->", "");
		assert.match(quiet, /Nothing needs you right now\./);
		assert.match(quiet, /class="needs-you-row snoozed"/);
		assert.deepEqual(
			ssr.clickInboxSnoozed(),
			["job:pi:j1"],
			"a Snoozed row's click opens that ask",
		);
	});
});

test("SSR needs-you section: one button to the inbox page (name, count badge, chevron) over the pending rows; no group heads; nothing while nothing waits", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouSection().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/<section class="needs-you-section" aria-label="Needs you"><h2 class="needs-you-head"><button type="button" class="needs-you-open" aria-label="Needs you, 1 waiting">/,
			"the heading is one button, in an h2, named with the count",
		);
		assert.match(
			html,
			/<span class="needs-you-title">Needs you<\/span><span class="inbox-badge tnum">1<\/span>/,
		);
		assert.match(
			html,
			/<svg class="icon"[^>]*><path d="M6 3\.5L10\.5 8 6 12\.5"><\/path><\/svg>/,
			"the chevron that ends the heading",
		);
		assert.equal([...html.matchAll(/class="needs-you-row"/g)].length, 1, "one pending row");
		assert.doesNotMatch(
			html,
			/needs-you-group|aria-expanded|snoozed|resolved|Nothing waiting|needs-you-all/,
			"no snoozed or resolved group, no toggles, no empty state",
		);
		// More than six asks: six rows, then "View all" hands over to the inbox page.
		const many = ssr.renderNeedsYouSectionMany().replaceAll("<!-- -->", "");
		assert.equal([...many.matchAll(/class="needs-you-row"/g)].length, 6, "six rows at most");
		assert.match(many, /View all 8<\/button>/);
	});
});

test("SSR needs-you section is not there while nothing waits: only snoozed or resolved asks (they live on the inbox page) render nothing; held, the heading stays", async () => {
	await withSsr((ssr) => {
		assert.equal(ssr.renderNeedsYouSectionEmpty(), "", "no pending ask: no markup at all");
		// While the sidebar holds the section (the pointer or the focus is still in it), the heading has nothing under it.
		const held = ssr.renderNeedsYouSectionHeld();
		assert.match(
			held,
			/<h2 class="needs-you-head"><button type="button" class="needs-you-open" aria-label="Needs you, 0 waiting">/,
		);
		assert.doesNotMatch(held, /inbox-badge|needs-you-row|needs-you-all/);
	});
});

test("SSR sidebar: the wide one shows the Needs you section and no bell; the rail's bell is there only while something waits or the inbox page is open, capped at 9+", async () => {
	await withSsr((ssr) => {
		const wide = ssr.renderSidebarSection();
		assert.match(wide, /class="needs-you-open"/, "the section is the wide sidebar's entry");
		assert.doesNotMatch(wide, /inbox-btn/, "no second entry beside the section");
		const rail = (needsYou: number, extra: Record<string, unknown> = {}): string =>
			ssr.renderSidebarNeedsYou(needsYou, { rail: true, ...extra }).replaceAll("<!-- -->", "");
		const none = rail(0);
		assert.doesNotMatch(none, /inbox-btn/, "nothing waits: no bell");
		assert.ok(!none.includes(ssr.BELL_PATH));
		const three = rail(3);
		assert.match(three, /<button type="button" class="ghost side-btn inbox-btn">/);
		assert.ok(three.includes(ssr.BELL_PATH), "the bell icon from the icon set");
		assert.doesNotMatch(three, /M8 2l6\.5 11\.5h-13z/, "the alert triangle is gone");
		assert.match(three, /<span class="inbox-badge tnum" aria-hidden="true">3<\/span>/, "the badge");
		assert.match(
			three,
			/<span class="sr-only">Needs you, 3 waiting<\/span>/,
			"the screen-reader text",
		);
		assert.match(
			three,
			/<span class="side-tip" aria-hidden="true">Needs you \(3\)<\/span>/,
			"the tooltip",
		);
		assert.doesNotMatch(three, /nothing waiting|aria-current/);
		assert.match(
			rail(12),
			/<span class="inbox-badge tnum" aria-hidden="true">9\+<\/span>/,
			"capped at 9+",
		);
		assert.match(
			rail(12),
			/<span class="sr-only">Needs you, 12 waiting<\/span>/,
			"the count itself is still said",
		);
		// Nothing waits but the inbox page is open: the bell marks the current page.
		const open = rail(0, { inboxOpen: true });
		assert.match(
			open,
			/<button type="button" class="ghost side-btn inbox-btn open" aria-current="page">/,
		);
		assert.doesNotMatch(open, /inbox-badge/, "no badge for zero");
		// One always-mounted live region, empty until a rise is announced (never "nothing waiting").
		for (const html of [none, three, open]) {
			assert.match(html, /<p class="sr-only" role="status" aria-live="polite"><\/p>/);
			assert.equal([...html.matchAll(/role="status"/g)].length, 1, "exactly one live region");
		}
	});
});

test("SSR wide sidebar waits for its first Needs you response without flashing the rail opener", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderApp();
		assert.match(html, /<aside class="sidebar"/);
		assert.doesNotMatch(html, /inbox-btn|Nothing waiting on you/);
	});
});

test("SSR focused card: the full URL and rule line render exactly like ApprovalCard, hostile text escaped; the counter and actions are there", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCard().replaceAll("<!-- -->", "");
		assert.match(html, /1\/2/, "the k/N counter");
		assert.match(html, /<dialog[^>]* tabindex="-1"/, "clicks on the dialog can keep focus inside");
		assert.match(
			html,
			/<dialog[^>]*><p class="sr-only" role="status" aria-live="polite" aria-atomic="true">Allow Pi[^<]*example\.com\?, 1 of 2<\/p>/,
			"the current request and position are announced inside the dialog",
		);
		assert.match(
			html,
			/<h2 class="approval-title" tabindex="-1">Allow Pi[^<]*example\.com\?<\/h2>/,
			"the dialog can focus the named request without tabbing to an action",
		);
		assert.doesNotMatch(html, /\sautofocus(?=[\s=>])/i, "no action claims initial focus");
		assert.match(
			html,
			/https:\/\/example\.com\/a\?b=1&amp;x=&lt;script&gt;alert\(1\)&lt;\/script&gt;/,
			"full URL with query, escaped",
		);
		assert.match(html, /Matches your rule:/);
		assert.match(html, /needs-you-actions/);
		assert.match(html, /Replying to Pi/);
		assert.match(html, /Sending this cancels the waiting requests in this chat\./);
		assert.match(html, /Snooze/);
		assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
	});
});

test("SSR focused card for a skill: the full body is escaped, with Deny and Open in chat", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCardSkill().replaceAll("<!-- -->", "");
		assert.match(html, /2\/2/);
		assert.match(
			html,
			/&lt;script&gt;alert\(1\)&lt;\/script&gt; do the thing/,
			"the skill body, escaped",
		);
		assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
		assert.match(html, /Open in chat/, "the card keeps the route to the conversation card");
		assert.match(html, />Deny</);
		assert.doesNotMatch(
			html,
			/>Allow once</,
			"canDecide: a skill is decided on the full card, not from here",
		);
	});
});

test("SSR focused card shows the shared ask body for computer, tool, egress and a web card with no address", async () => {
	await withSsr((ssr) => {
		const strip = (html: string) => html.replaceAll("<!-- -->", "");
		const computer = strip(ssr.renderNeedsYouCardComputer());
		assert.match(computer, /rm -rf \/tmp\/stage/, "the command, as plain text");
		assert.doesNotMatch(computer, /<details\b/, "no redundant Details fold on computer card");
		assert.match(computer, />Deny</);
		assert.match(computer, />Open in chat</);
		assert.doesNotMatch(computer, />Allow once</, "computer is decided on the card, not from here");

		const tool = strip(ssr.renderNeedsYouCardTool());
		assert.match(tool, /\[redacted: arguments look like a password\]/, "the redaction notice");
		assert.match(tool, /<dt>Arguments<\/dt>/, "inline metadata: Arguments");
		assert.match(tool, />Allow once</, "a tool ask is decidable from the card");

		const egress = strip(ssr.renderNeedsYouCardEgress());
		assert.match(
			egress,
			/<p class="approval-url">POST api\.example\.com\/v1\/charges<\/p>/,
			"inline egress target",
		);
		assert.doesNotMatch(egress, /<details\b/, "no Details fold on egress card");
		assert.match(egress, /<p class="approval-plain">It wants to send a POST request\./);
		assert.match(egress, />Allow once</);

		const noAddress = strip(ssr.renderNeedsYouCardWebNoAddress());
		assert.match(
			noAddress,
			/\(no address\)/,
			"a web card with no address says so, like ApprovalCard",
		);
	});
});

test("SSR focused room card opens the group chat and offers no reply", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCardEgress("room");
		assert.match(html, />Open the group chat</);
		assert.doesNotMatch(html, /class="needs-you-reply"|>Send</);
	});
});

test("SSR focused unknown approval kind has a chat link and no decision buttons", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCardEgress("unknown");
		assert.match(html, />Open in chat</);
		assert.doesNotMatch(html, />Allow once<|>Deny</);
	});
});
test("SSR focused card for a paused job: no reply box, the job itself is the way on", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCardJob().replaceAll("<!-- -->", "");
		assert.match(html, /<h2 class="approval-title" tabindex="-1">Nightly tidy<\/h2>/);
		assert.doesNotMatch(
			html,
			/class="needs-you-reply"/,
			"followUp rejects a job that is not running, so a paused job is answered through its card",
		);
		assert.match(html, />Open job</, "the way on is the job itself");
		assert.doesNotMatch(html, />Send</, "no reply to send");
	});
});

test("SSR focused approval from a background job names the job and omits the 1:1 reply", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCardJobApproval().replaceAll("<!-- -->", "");
		assert.match(html, /From the background job “Nightly tidy”\./);
		assert.match(html, />Allow once</);
		assert.doesNotMatch(html, /class="needs-you-reply"|>Send</);
	});
});

test("SSR focused card in snoozed mode: no counter, Bring back now instead of the Snooze menu", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNeedsYouCardSnoozed().replaceAll("<!-- -->", "");
		assert.match(html, /Snoozed/);
		assert.match(html, /Bring back now/);
		assert.doesNotMatch(html, /\/2/, "no k/N counter outside the pending list");
	});
});

test("SSR signed-out: the cancelled-decisions notice shows on logout and on an expired session", async () => {
	await withSsr((ssr) => {
		const notice = "2 waiting decisions were cancelled — nothing was sent.";
		const logout = ssr.renderSignedOut(true, notice).replaceAll("<!-- -->", "");
		assert.match(logout, /2 waiting decisions were cancelled — nothing was sent\./);
		assert.match(logout, /You signed out\./);
		assert.match(logout, /pot login/);
		assert.match(logout, /<form class="signed-out-form"/);
		assert.match(logout, /name="token"/);
		const expired = ssr.renderSignedOut(false, notice).replaceAll("<!-- -->", "");
		assert.match(expired, /2 waiting decisions were cancelled/);
		assert.match(expired, /You are not signed in \(or the session expired\)\./);
		assert.ok(
			!ssr.renderSignedOut(true, undefined).includes("waiting decisions"),
			"no cancelled decisions, no note",
		);
	});
});

test("SSR undo toast: one status region with an aria-hidden countdown, outside the inert shell", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderUndoToasts().replaceAll("<!-- -->", "");
		assert.match(html, /class="undo-toasts" role="status"/, "one persistent live region");
		assert.match(
			html,
			/aria-hidden="true">\s*5s</,
			"the ticking countdown is hidden from screen readers",
		);
		assert.match(html, />Undo</);
	});
	// App places the toast after the shell that carries inert={settingsOpen}: Settings must never hide Undo.
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.ok(
		app.indexOf("inert={settingsOpen}") < app.indexOf("<UndoToasts"),
		"the toast sits outside the inert shell",
	);
});

test("SSR step icons: semantic Standard Icon 16px mapping, single primary running ring, distinct pending asked vs error, and app logos", async () => {
	await withSsr((ssr) => {
		assert.equal(ssr.stepIconFor("read"), "file");
		assert.equal(ssr.stepIconFor("change"), "pencil");
		assert.equal(ssr.stepIconFor("bash"), "terminal");
		assert.equal(ssr.stepIconFor("script"), "terminal");
		assert.equal(ssr.stepIconFor("web"), "globe");
		assert.equal(ssr.stepIconFor("web_fetch"), "globe");
		assert.equal(ssr.stepIconFor("browser"), "globe");
		assert.equal(ssr.stepIconFor("web_search"), "search");
		assert.equal(ssr.stepIconFor("search_chat"), "search");
		assert.equal(ssr.stepIconFor("team_ask"), "bot");
		assert.equal(ssr.stepIconFor("remember"), "note");
		assert.equal(ssr.stepIconFor("start_job"), "clock");
		assert.equal(ssr.stepIconFor("routine"), "clock");
		assert.equal(ssr.stepIconFor("share"), "share");
		assert.equal(ssr.stepIconFor("other"), "dot");

		const html = ssr.renderMixedSteps().replaceAll("<!-- -->", "");
		// Only the last running step gets data-primary="true" so concurrent steps do not spin multiple rings.
		assert.equal((html.match(/data-primary="true"/g) ?? []).length, 1);
		assert.match(
			html,
			/<div class="step running"><div class="step-line"><span class="step-ico"><svg class="icon step-glyph"[^>]*>.*<span class="sr-only">In progress: <\/span>Searching the web…/,
		);
		assert.match(
			html,
			/<div class="step running" data-primary="true"><div class="step-line"><span class="step-ico"><svg class="icon step-glyph"[^>]*>.*<span class="sr-only">In progress: <\/span>Running tests…/,
		);
		// Unresolved asked keeps the Notion logo + data-pending="true" + sr-only status; resolved asked drops data-pending.
		assert.match(
			html,
			/<div class="step asked" data-pending="true"><div class="step-line"><span class="step-ico"><svg class="step-app-logo"[^>]*>.*<span class="sr-only">Waiting for approval: <\/span>Waiting to create a page in Notion/,
		);
		assert.match(
			html,
			/<div class="step asked"><div class="step-line"><span class="step-ico"><svg class="step-app-logo"[^>]*fill="#E44332"[^>]*>.*<span class="step-title">Approved creating a task in Todoist<\/span>/,
		);
		// Custom server named "todoist" (without the catalog "app-" prefix) keeps the generic globe glyph, not Todoist's brand logo.
		assert.match(
			html,
			/<div class="step done"><div class="step-line"><span class="step-ico"><svg class="icon step-glyph"[^>]*>.*?d="M1\.83 8H14\.17".*?<\/svg><\/span><span class="step-title">Used todoist<\/span>/,
		);
		// Failed app step renders the static alert glyph (step-glyph) rather than the app logo, plus Failed sr-only prefix.
		assert.match(
			html,
			/<div class="step error"><div class="step-line"><span class="step-ico"><svg class="icon step-glyph"[^>]*>.*<span class="sr-only">Failed: <\/span>Couldn&#x27;t update Linear/,
		);
	});
});
