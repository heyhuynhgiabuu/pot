// M3b approval card and "Needs you" (web/src/approvals.ts, ApprovalCard.tsx, the timeline model and the sidebar order), pure and
// server-rendered. The clicking is checked in a real browser (see the slice report); the server's own routes are
// approvals-api.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { argsPreview } from "../../src/core/connectors.ts";
import { appApproval } from "../../src/web/app-approval.ts";
import type { ApprovalInfo, BotInfo } from "../../web/src/api.ts";
import {
	APPROVALS_POLL_MS,
	approvalLine,
	approvalPlain,
	approvalTitle,
	approvalUrl,
	canAllowHostInChat,
	cardKey,
	expiryText,
	foldApprovals,
	nextApprovalAnnouncement,
	nextExpiry,
	stripCards,
	waitingBots,
} from "../../web/src/approvals.ts";
import { canDecide, decisionWords, resolvedOutcome } from "../../web/src/inbox.ts";
import { historyStatusWords, requestLine } from "../../web/src/permission-words.ts";
import { railLabel, statusWords } from "../../web/src/rail.ts";
import { shortcutBots } from "../../web/src/shortcuts.ts";
import { layout, rowSentence } from "../../web/src/sidebar.ts";
import type { EntryDto } from "../../web/src/state.ts";
import { buildTimeline } from "../../web/src/turns.ts";

const root = path.resolve(import.meta.dirname, "../..");

test("Computer cards and strips show command or file path as text and final states", async () => {
	const computer = card({
		kind: "computer",
		method: "bash",
		host: "computer",
		pathPreview: 'echo "<script>hi</script>"',
	});
	assert.equal(approvalTitle("Pi", computer), "Run on its computer");
	assert.match(approvalPlain(computer), /echo.*Nothing runs until you answer/);
	assert.match(approvalPlain({ ...computer, pathPreview: "" }), /no command or path/);
	for (const status of ["denied", "expired", "cancelled"] as const)
		assert.match(approvalLine({ ...computer, status }), /did not run|nothing ran/);
	await withSsr((ssr) => {
		const html = ssr.renderCard(computer);
		assert.match(html, /Run on its computer/);
		assert.doesNotMatch(html, /<details\b/, "no redundant Details fold on computer card");
		assert.match(html, /&lt;script&gt;hi&lt;\/script&gt;/);
		assert.doesNotMatch(html, /<script>|<dt>Website/);
		assert.match(
			ssr.renderCard(computer, "strip"),
			/bash: echo &quot;&lt;script&gt;hi&lt;\/script&gt;&quot;/,
		);
		assert.match(
			ssr.renderCard({ ...computer, method: "write", pathPreview: "/workspace/note.txt" }),
			/write: \/workspace\/note\.txt/,
		);
		for (const method of ["write", "edit"]) {
			for (const variant of ["card", "strip"] as const) {
				const html = ssr.renderCard(
					{
						...computer,
						method,
						pathPreview: "Path: /workspace/note.txt\nContent or edits:\n<before>\n<after>",
					},
					variant,
				);
				assert.match(
					html,
					/<pre class="approval-plain" tabindex="0">[\s\S]*Path: \/workspace\/note.txt\nContent or edits:\n&lt;before&gt;\n&lt;after&gt;/,
				);
				assert.doesNotMatch(html, /style=|<before>|<after>/);
			}
		}
		assert.match(
			ssr.renderCard({ ...computer, status: "allowed" }),
			/Allowed once: bash on its computer/,
		);
	});
});

test("rule explanations are quiet sentences below the title, separate from command previews", async () => {
	await withSsr((ssr) => {
		for (const variant of ["card", "strip"] as const) {
			for (const rule of [
				{ kind: "matched", text: "Purchases over $50" },
				{ kind: "failed" },
			] as const) {
				const html = ssr.renderCard(card({ kind: "computer", method: "bash", rule }), variant);
				assert.match(
					html,
					/Run on its computer<\/p><p class="quiet">(?:Matches your rule: &quot;Purchases over \$50&quot;|Couldn&#x27;t check your rules, so this asks first\.)<\/p><pre class="approval-plain"/,
				);
			}
			const html = ssr.renderCard(card({ kind: "computer", method: "bash" }), variant);
			assert.doesNotMatch(html, /Matches your rule|check your rules|class="quiet"/);
		}
	});
});

test("browser OPEN, ACT and UPLOAD web approval cards render plain titles, inline previews, and collapsed lines", () => {
	const openCard = card({
		kind: "web",
		method: "OPEN",
		host: "www.google.com",
		pathPreview: "https://www.google.com/maps/search/buffet",
	});
	assert.equal(
		approvalTitle("Scout", openCard),
		"Allow Scout to open a page on www.google.com in its browser?",
	);
	assert.match(approvalPlain(openCard), /in its browser\. Nothing opens until you answer/);
	assert.equal(approvalUrl(openCard), "https://www.google.com/maps/search/buffet");

	const act = card({
		kind: "web",
		method: "ACT",
		host: "shop.example.com",
		pathPreview: 'Click "Buy Now" — https://shop.example.com/checkout',
	});
	assert.equal(approvalTitle("Scout", act), "Allow Scout to act on shop.example.com?");
	assert.match(approvalPlain(act), /browser action below.*Nothing runs until you answer/);
	assert.equal(
		approvalLine({ ...act, status: "allowed" }),
		"Allowed once: browser action on shop.example.com",
	);
	assert.equal(
		approvalLine({ ...act, status: "denied" }),
		"Denied: browser action on shop.example.com did not run",
	);

	const upload = card({
		kind: "web",
		method: "UPLOAD",
		host: "shop.example.com",
		pathPreview: "Upload invoice.pdf — https://shop.example.com/upload",
	});
	assert.equal(approvalTitle("Scout", upload), "Allow Scout to upload a file to shop.example.com?");
	assert.match(approvalPlain(upload), /upload a file.*Nothing is sent until you answer/);
	assert.equal(
		approvalLine({ ...upload, status: "allowed" }),
		"Allowed once: uploading to shop.example.com",
	);
	assert.equal(
		approvalLine({ ...upload, status: "denied" }),
		"Denied: nothing was uploaded to shop.example.com",
	);
});

test("automatic routine denials show the server's note; ordinary denials do not invent it", async () => {
	await withSsr((ssr) => {
		const note =
			"the approval it was waiting for was denied automatically after 24 hours unanswered";
		assert.ok(ssr.renderCard(card({ status: "denied", autoDenied: true, note })).includes(note));
		assert.doesNotMatch(ssr.renderCard(card({ status: "denied" })), /denied automatically/);
		assert.doesNotMatch(ssr.renderCard(card({ status: "denied", autoDenied: true })), /undefined/);
	});
});

function card(over: Partial<ApprovalInfo> = {}): ApprovalInfo {
	return {
		id: "c1",
		bot: "pi",
		conversation: 1,
		origin: "chat",
		kind: "egress",
		method: "POST",
		host: "api.example.com",
		pathPreview: "/v1/items?x=1",
		status: "pending",
		decidedBy: "",
		decidedAt: null,
		createdAt: 1000,
		expiresAt: null,
		...over,
	};
}
const bot = (slug: string, over: Partial<BotInfo> = {}): BotInfo =>
	({
		slug,
		name: slug,
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		...over,
	}) as BotInfo;
const cardEntry = (id: number, a: ApprovalInfo): EntryDto => ({
	id,
	kind: "approval",
	approval: a,
});
const updateEntry = (id: number, a: ApprovalInfo): EntryDto => ({
	id,
	kind: "approval-update",
	approval: a,
});

test("the live region names what a card asks and is cleared once it stops waiting", () => {
	const egress = card();
	const made = card({ id: "c2", kind: "bot", method: "helper", host: "helper" });
	assert.equal(
		nextApprovalAnnouncement("Pi", undefined, undefined, [egress]),
		undefined,
		"the loaded history is not announced",
	);
	const first = nextApprovalAnnouncement("Pi", undefined, new Set(), [egress]);
	assert.equal(first?.text, "Pi is waiting for your OK. Allow Pi to send data to api.example.com?");
	const second = nextApprovalAnnouncement("Pi", first, new Set([cardKey(egress)]), [egress, made]);
	assert.equal(
		second?.text,
		"Pi is waiting for your OK. Make a new bot: helper?",
		"a bot card is not a data send",
	);
	assert.equal(
		nextApprovalAnnouncement("Pi", second, new Set([cardKey(egress), cardKey(made)]), [
			egress,
			made,
		]),
		second,
		"a card still waiting keeps its words",
	);
	assert.equal(
		nextApprovalAnnouncement("Pi", second, new Set([cardKey(egress), cardKey(made)]), [egress]),
		undefined,
		"an answered card takes its words with it",
	);
	assert.equal(
		nextApprovalAnnouncement("Pi", undefined, new Set(), [egress, made])?.text,
		"Pi is waiting for your OK. Make a new bot: helper?",
		"of cards that arrive together, the newest is read",
	);
	const otherChat = card({ conversation: 2 });
	assert.equal(
		nextApprovalAnnouncement("Pi", undefined, new Set([cardKey(egress)]), [otherChat])?.text,
		"Pi is waiting for your OK. Allow Pi to send data to api.example.com?",
		"the same id in another conversation is a new card",
	);
});

test("the words name the scope, ask a question and never mention a model", () => {
	const a = card();
	assert.equal(approvalTitle("Pi", a), "Allow Pi to send data to api.example.com?");
	assert.match(
		approvalPlain(a),
		/^It wants to send a POST request\. Nothing is sent until you answer\.$/,
	);
	const all = [
		approvalTitle("Pi", a),
		approvalPlain(a),
		...(["allowed", "denied", "expired", "cancelled"] as const).map((status) =>
			approvalLine(card({ status })),
		),
	].join(" ");
	assert.doesNotMatch(all, /\b(AI|model|reviewed?|automatic)/i);
	assert.equal(
		approvalLine(card({ status: "allowed" })),
		"Allowed once: sending to api.example.com this time",
	);
	assert.equal(
		approvalLine(card({ status: "denied" })),
		"Denied: nothing was sent to api.example.com",
	);
	assert.equal(approvalLine(card({ status: "expired" })), "Expired: nothing was sent");
	assert.match(approvalLine(card({ status: "cancelled" })), /^Cancelled/);
	assert.equal(approvalLine(card()), "");
});

test("expiry text: none for a 1:1 card, a time for a room or routine card", () => {
	const now = Date.UTC(2026, 10, 19, 9, 0);
	assert.equal(expiryText(card({ expiresAt: null }), now), undefined);
	assert.match(expiryText(card({ expiresAt: now + 60_000 }), now) ?? "", /\d/);
});

test("one card, one status: the newest update wins, a replay changes nothing, a decided card never goes back to pending", () => {
	const entries = [
		cardEntry(5, card()),
		updateEntry(9, card({ status: "allowed" })),
		updateEntry(9, card({ status: "allowed" })), // replay of the same entry
		updateEntry(10, card({ status: "pending" })), // a stale replay after the decision
	];
	const folded = foldApprovals(entries);
	assert.equal(folded.size, 1);
	assert.equal(folded.get("1:c1")?.status, "allowed");
	// An expired card that a late Allow moved on: the later update wins.
	const late = foldApprovals([
		cardEntry(5, card({ status: "expired" })),
		updateEntry(11, card({ status: "allowed" })),
	]);
	assert.equal(late.get("1:c1")?.status, "allowed");
});

test("an update whose card is not loaded updates nothing and creates no row", () => {
	const entries = [updateEntry(9, card({ status: "denied" }))];
	assert.equal(foldApprovals(entries).size, 0);
	assert.deepEqual(buildTimeline(entries), []);
});

test("the timeline shows each card once, at its approval entry, with the newest status", () => {
	const entries: EntryDto[] = [
		{ id: 1, kind: "user", text: "post it" },
		cardEntry(2, card()),
		{ id: 3, kind: "user", text: "and then" },
		updateEntry(4, card({ status: "denied" })),
		updateEntry(5, card({ status: "denied" })),
	];
	const items = buildTimeline(entries);
	const cards = items.filter((item) => item.type === "approval");
	assert.equal(cards.length, 1);
	assert.equal(cards[0]?.type === "approval" && cards[0].approval.status, "denied");
	const order = items.map((item) => item.type);
	assert.deepEqual(
		order,
		["turn", "approval", "turn"],
		"after its own turn, before the next message",
	);
	// the same card in two approval entries (a replayed page) is still one row
	assert.equal(
		buildTimeline([cardEntry(2, card()), cardEntry(7, card({ status: "allowed" }))]).filter(
			(item) => item.type === "approval",
		).length,
		1,
	);
});

test("a card raised mid-turn sits after the turn, and the answer after it is not split", () => {
	const items = buildTimeline([
		{ id: 1, kind: "user", text: "go" },
		cardEntry(2, card()),
		{ id: 3, kind: "assistant", text: "waiting for your OK", toolCalls: [] },
	]);
	assert.deepEqual(
		items.map((item) => item.type),
		["turn", "approval"],
	);
});

test("Needs you: a waiting bot no longer floats (manual order), but says so in words", () => {
	const bots = [
		bot("plain", { position: 0 }),
		bot("failed", { failed: true, position: 1 }),
		bot("busy", { busy: true, position: 2 }),
		bot("asks", { position: 3 }),
		bot("asks-busy", { busy: true, position: 4 }),
	];
	const waiting = waitingBots([card({ bot: "asks" }), card({ bot: "asks-busy", id: "c2" })]);
	assert.deepEqual([...waiting].sort(), ["asks", "asks-busy"]);
	assert.deepEqual(
		layout(bots, (b) => b.busy, waiting).list.map((b) => b.slug),
		["plain", "failed", "busy", "asks", "asks-busy"],
		"the order is the server's, whatever waits",
	);
	assert.equal(rowSentence(bot("asks"), false, true), "Waiting for your OK");
	assert.equal(rowSentence(bot("asks"), true, true), "Waiting for your OK");
	assert.equal(rowSentence(bot("asks"), false), "Say hello");
	assert.equal(statusWords(bot("asks"), false, true), "waiting for your OK");
	assert.equal(statusWords(bot("asks"), false), "ready");
	assert.match(
		railLabel(bot("asks", { name: "Asks" }), false, true, true),
		/waiting for your OK, new messages/,
	);
	// the ⌘1–9 order is the sidebar's
	assert.deepEqual(
		shortcutBots(bots, (b) => b.busy, waiting).map((b) => b.slug),
		["plain", "failed", "busy", "asks", "asks-busy"],
	);
	// a pinned bot stays a tile; the flat list is the rest
	const shape = layout(
		[bot("pi"), bot("p", { pinned: true }), bot("x")],
		undefined,
		new Set(["p"]),
	);
	assert.deepEqual(
		shape.pinned.map((b) => b.slug),
		["p"],
	);
	assert.equal(waitingBots([card({ status: "allowed" })]).size, 0);
});

test("the pending list is read no more often than every 30 seconds", () => {
	assert.ok(APPROVALS_POLL_MS >= 30_000);
});

test("the next expiry and the strip: a card the thread does not hold, of this bot, still pending", () => {
	assert.equal(
		nextExpiry([card(), card({ expiresAt: 500 }), card({ id: "c3", expiresAt: 300 })]),
		300,
	);
	assert.equal(nextExpiry([card({ expiresAt: 100, status: "denied" })]), undefined);
	const pending = [
		card({ id: "in-thread" }),
		card({ id: "room", conversation: 7, origin: "bot", expiresAt: 5 }),
		card({ id: "other-bot", bot: "scout" }),
	];
	assert.deepEqual(
		stripCards(pending, "pi", new Set([cardKey(card({ id: "in-thread" }))])).map((c) => c.id),
		["room"],
	);
	// Ids repeat across conversations: the chat's `a1` and a room's `a1` are different cards, so the same id on the
	// shown set must not swallow the room card (regression for the cross-conversation key).
	assert.deepEqual(
		stripCards(
			[card({ id: "a1" }), card({ id: "a1", conversation: 7, origin: "bot", expiresAt: 5 })],
			"pi",
			new Set([cardKey(card({ id: "a1" }))]),
		).map((c) => c.conversation),
		[7],
	);
});

// ───────────────────────────── what the views render ─────────────────────────────

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { ApprovalCard } from "./web/src/ApprovalCard.tsx";
import { Chat } from "./web/src/Chat.tsx";
import { Inbox } from "./web/src/Inbox.tsx";
import { NeedsYouCard } from "./web/src/NeedsYouCard.tsx";
import { NeedsYouSection } from "./web/src/NeedsYouSection.tsx";
import { UndoToasts } from "./web/src/UndoToasts.tsx";
import { emptyChat } from "./web/src/state.ts";

const noop = () => {};
const PI = { slug: "pi", name: "Pi", role: "r", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "global", sandboxed: true };
export function renderCard(approval, variant) {
	return renderToString(createElement(ApprovalCard, { approval, botName: "Pi", variant, now: 0, onUnauthorized: noop }));
}
export function renderNeedsYou(approval) {
	const item = { kind: "approval", at: approval.createdAt, approval };
	return renderToString(createElement(NeedsYouCard, {
		item, bots: [{ ...PI, name: "Pi Bot" }], now: 0, position: { index: 0, total: 1 },
		decisions: [], sending: new Set(), sent: {}, problems: {}, onClose: noop, onNavigate: noop,
		onDecide: noop, onUndo: noop, onSnooze: noop, onUnsnooze: noop, onReply: noop, onOpenChat: noop,
	}));
}
export function renderNeedsYouRows(approval) {
	const item = { kind: "approval", at: approval.createdAt, approval };
	const shared = { items: [item], bots: [{ ...PI, name: "Pi Bot" }], now: 0, onOpenItem: noop };
	return [
		renderToString(createElement(Inbox, {
			...shared, snoozed: [{ item, until: 1000 }], decisions: [], sending: new Set(), sent: {}, problems: {},
			onOpenApproval: noop, onOpenJob: noop, onDecide: noop, onUndo: noop,
		})),
		renderToString(createElement(NeedsYouSection, { ...shared, onOpenInbox: noop })),
	];
}
export function renderChat(entries, pending, live) {
	const chat = { ...emptyChat(), loaded: true, entries, live: { busy: false, tools: [], ...live } };
	const handle = { chat, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {}, react: async () => {}, refresh: async () => {} };
	return renderToString(createElement(Chat, { bot: PI, handle, onUnauthorized: noop, onOpenSites: noop, detail: "simple", pending }));
}
export function renderUndoToasts(approval, decision, scope) {
	return renderToString(createElement(UndoToasts, {
		windows: [{ key: "k1", approval, decision, ...(scope ? { scope } : {}), at: 0 }],
		bots: [{ ...PI, name: "Pi Bot" }],
		now: 0,
		onUndo: noop,
	}));
}
`;

type Ssr = {
	renderCard(approval: ApprovalInfo, variant?: "card" | "strip"): string;
	renderNeedsYou(approval: ApprovalInfo): string;
	renderNeedsYouRows(approval: ApprovalInfo): string[];
	renderChat(entries: EntryDto[], pending?: ApprovalInfo[], live?: Record<string, unknown>): string;
	renderUndoToasts(
		approval: ApprovalInfo,
		decision: "allow" | "deny",
		scope?: "once" | "chat",
	): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-approval-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "ssr-entry.ts" },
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

test("SSR: a pending card shows the question, the plain line, inline method+host+path, both buttons and the safety line (no Details fold)", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderCard(card({ expiresAt: 60_000, origin: "bot" }));
		assert.match(html, /Allow Pi to send data to api\.example\.com\?/);
		assert.match(html, /It wants to send a POST request\. Nothing is sent until you answer\./);
		assert.doesNotMatch(
			html,
			/<details\b/,
			"egress details are shown inline without a Details fold",
		);
		assert.match(html, /<p class="approval-url">POST api\.example\.com\/v1\/items\?x=1<\/p>/);
		assert.match(html, /approval-expiry">Expires /, "a room or routine card says when it expires");
		assert.match(html, />Allow once<\/button>/);
		assert.match(html, />Deny<\/button>/);
		assert.match(html, /Safety checks always apply/);
		assert.match(
			html,
			/<p class="approval-done" role="status"[^>]*><\/p>/,
			"the live line is in the page, empty",
		);
		assert.doesNotMatch(ssr.renderCard(card()), /approval-expiry/, "a 1:1 card has no expiry");
		assert.doesNotMatch(
			ssr.renderCard(card({ expiresAt: 0 })),
			/1970|approval-expiry/,
			"epoch-0 expiresAt is treated as no expiry",
		);
	});
});

test("SSR: a card that is no longer pending is one quiet line and has no buttons", async () => {
	await withSsr((ssr) => {
		for (const [status, words] of [
			["allowed", "Allowed once: sending to api.example.com this time"],
			["denied", "Denied: nothing was sent to api.example.com"],
			["expired", "Expired: nothing was sent"],
			["cancelled", "Cancelled: nothing was sent"],
		] as const) {
			const html = ssr.renderCard(card({ status }));
			assert.ok(html.includes(words), status);
			assert.doesNotMatch(html, /<button/);
			assert.doesNotMatch(html, /Safety checks/);
		}
	});
});

test("SSR: the chat holds the card once at its place, with the newest status", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderChat([
			{ id: 1, kind: "user", text: "post it" },
			cardEntry(2, card()),
			updateEntry(3, card({ status: "allowed" })),
			updateEntry(4, card({ id: "ghost", status: "denied" })),
		]);
		assert.equal(html.split("Allowed once: sending to").length - 1, 1);
		assert.doesNotMatch(html, /Allow once<\/button>/);
		assert.doesNotMatch(html, /Denied:/);
	});
});

test("SSR: a pending card with no thread shows the strip above the composer, once, with both buttons", async () => {
	await withSsr((ssr) => {
		const room = card({ id: "room", conversation: 7, origin: "bot", expiresAt: 5 });
		const html = ssr.renderChat([], [room, card({ id: "other", bot: "scout" })]);
		assert.equal(html.split("approval-strip").length - 1, 1, "only this bot's card");
		assert.match(html, /Waiting for your OK/);
		assert.match(html, /Allow Pi to send data to api\.example\.com\?/);
		assert.match(html, />Allow once<\/button>/);
		assert.match(html, />Deny<\/button>/);
		// a card the thread holds is not shown twice
		const both = ssr.renderChat([cardEntry(2, card({ id: "room", conversation: 7 }))], [room]);
		assert.doesNotMatch(both, /approval-strip/);
		assert.equal(both.split("Allow once</button>").length - 1, 1);
	});
});

test("custom tool approval cards show generic wording and inline metadata without a disclosure click", async () => {
	const toolCard = card({
		kind: "tool",
		host: "docs",
		method: "append_note",
		...appApproval("docs", "append_note", '{ "note": "hello", "body": "world" }'),
	});
	assert.equal(approvalTitle("Pi", toolCard), "Allow Pi to use a connected app?");
	assert.equal(approvalPlain(toolCard), "This action has not run.");
	assert.equal(
		approvalLine({ ...toolCard, status: "allowed" }),
		"Allowed once: use a connected app",
	);
	assert.equal(
		approvalLine({ ...toolCard, status: "denied" }),
		"Denied: the request to use a connected app did not run",
	);
	assert.equal(approvalLine({ ...toolCard, status: "expired" }), "Expired: nothing ran");
	assert.equal(approvalLine({ ...toolCard, status: "cancelled" }), "Cancelled: nothing ran");

	await withSsr((ssr) => {
		const html = ssr.renderCard(toolCard);
		assert.match(html, /Allow Pi to use a connected app\?/);
		assert.match(html, /This action has not run\./);
		assert.doesNotMatch(html, /<details\b/);
		assert.match(html, /<dl class="approval-meta">/);
		assert.match(html, /<dt>App<\/dt><dd>docs<\/dd>/);
		assert.match(html, /<dt>Tool<\/dt><dd>append_note<\/dd>/);
		assert.doesNotMatch(html, /<dt>Arguments<\/dt>|hello|world/);
		assert.doesNotMatch(html, /<dt>(Method|Website|Path)<\/dt>/);
		assert.match(html, />Allow once<\/button>/);
		assert.match(html, />Deny<\/button>/);

		const decided = ssr.renderCard({ ...toolCard, status: "allowed" });
		assert.match(decided, /Allowed once: use a connected app/);
		assert.doesNotMatch(decided, /<button/);

		// Identifiers stay plain text. Arguments are not displayed.
		const hostile = ssr.renderCard(
			card({
				kind: "tool",
				host: '<img src=x onerror="alert(1)">',
				method: '<a href="https://evil.example">run_evil</a>',
				...appApproval(
					"docs",
					"append_note",
					'{"text":"<script>alert(1)</script><a href=x>click</a>"}',
				),
			}),
		);
		assert.doesNotMatch(hostile, /<img\b|<a\b|<script\b/i);
		assert.ok(hostile.includes("&lt;img src=x"));
		assert.ok(hostile.includes("&lt;a href="));
		assert.doesNotMatch(hostile, /&lt;script&gt;|click/);
	});
});

test("chat (including the strip) and Needs you show the same Notion request and inline metadata", async () => {
	const tool = "notion-create-pages";
	const notion = card({
		kind: "tool",
		host: "app-notion",
		method: tool,
		...appApproval(
			"app-notion",
			tool,
			argsPreview({
				pages: [{ properties: { title: "Example" }, content: "Example body" }],
				parent: { page_id: "1a44be12-0953-4631-b498-9e5817518db8" },
			}),
		),
	});
	const legacy = card({
		...notion,
		...appApproval("app-notion", tool, "pages=[old format]"),
	});
	const unknown = card({
		...notion,
		method: "unknown_delete_page",
		...appApproval("app-notion", "unknown_delete_page", "{}"),
	});
	await withSsr((ssr) => {
		for (const render of [
			ssr.renderCard,
			(approval: ApprovalInfo) => ssr.renderCard(approval, "strip"),
			ssr.renderNeedsYou,
		]) {
			const html = render(notion).replaceAll("<!-- -->", "");
			assert.doesNotMatch(html, /<details\b/);
			assert.match(html, /Allow Pi(?: Bot)? to create a page in Notion\?/);
			assert.match(
				html,
				/Page title: “Example”\. Destination: inside another Notion page\. This action has not run\./,
			);
			assert.match(html, /<dl class="approval-meta">[\s\S]*notion-create-pages/);
			assert.doesNotMatch(html, /<dt>Arguments<\/dt>|1a44be12|Example body/);
			assert.match(html, />Allow once<\/button>/);
			assert.match(html, />Deny<\/button>/);

			const old = render(legacy);
			assert.match(old, /to create pages in Notion\?/);
			assert.match(old, /This action has not run\./);
			assert.doesNotMatch(old, /Page title:|Destination:|<dt>Arguments<\/dt>|old format/);

			const unlisted = render(unknown);
			assert.match(unlisted, /to use Notion\?/);
		}
	});
});

test("Needs you inbox and sidebar rows share chat's inline metadata block outside the open button", async () => {
	const notion = card({
		kind: "tool",
		host: "app-notion",
		method: "notion-create-pages",
		...appApproval(
			"app-notion",
			"notion-create-pages",
			"[redacted: arguments look like a password]",
		),
	});
	await withSsr((ssr) => {
		const metaBlock = ssr.renderCard(notion).match(/<dl class="approval-meta">[\s\S]*?<\/dl>/)?.[0];
		assert.ok(metaBlock);
		assert.match(metaBlock, /app-notion/);
		assert.match(metaBlock, /notion-create-pages/);
		assert.match(metaBlock, /\[redacted: arguments look like a password\]/);
		const [inbox = "", sidebar = ""] = ssr.renderNeedsYouRows(notion);
		for (const [html, count] of [
			[inbox, 2],
			[sidebar, 1],
		] as const) {
			assert.equal(html.split(`</button>${metaBlock}`).length - 1, count);
			assert.doesNotMatch(html.replaceAll(metaBlock, ""), /app-notion|notion-create-pages/);
		}
	});
});

test("SSR: a web card shows the full URL directly on the card with no redundant <details>", async () => {
	await withSsr((ssr) => {
		const url = "https://attacker.test/path/x?q=leaked-memory&k=1";
		const html = ssr.renderCard(
			card({ kind: "web", method: "GET", host: "attacker.test", pathPreview: url }),
		);
		const urlAt = html.indexOf("https://attacker.test/path/x?q=leaked-memory&amp;k=1");
		assert.ok(urlAt >= 0, "the full URL is rendered");
		assert.doesNotMatch(html, /<details\b/, "no redundant Details fold on web card");
	});
});

test("approvalTitle / approvalLine: skill cards say Save skill, not egress wording", () => {
	const skill = card({
		kind: "skill",
		method: "triage",
		host: "pi",
		pathPreview: "Sort mail",
		body: "B",
	});
	assert.equal(approvalTitle("Pi", skill), "Save skill triage for Pi?");
	assert.equal(
		approvalTitle("Pi", { ...skill, host: "shared" }),
		"Save skill triage for all bots?",
	);
	assert.doesNotMatch(approvalPlain(skill), /send/i);
	assert.match(approvalLine({ ...skill, status: "denied" }), /not saved/);
});

test("SSR: a skill card shows the body outside Details, escaped, in a scrollable block", async () => {
	await withSsr((ssr) => {
		const body = "## Goal\n<script>alert(1)</script> & <img src=x onerror=y>";
		const html = ssr.renderCard(
			card({ kind: "skill", method: "triage", host: "shared", pathPreview: "Sort mail", body }),
		);
		assert.match(html, /Save skill triage for all bots\?/);
		assert.match(html, /Sort mail/);
		assert.doesNotMatch(html, /sends? (data|a )/i);
		const pre = /<pre class="approval-skill-body"[^>]*>([\s\S]*?)<\/pre>/.exec(html);
		assert.ok(pre, "the body is in a <pre>");
		assert.match(pre[1] ?? "", /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &lt;img/);
		assert.doesNotMatch(html, /<script>|<img/);
		assert.doesNotMatch(html, /<details\b/, "no redundant Details fold on skill card");
		const strip = ssr.renderCard(
			card({ kind: "skill", method: "t", host: "pi", pathPreview: "STRIPDESC", body: "STRIPBODY" }),
			"strip",
		);
		assert.match(strip, /STRIPBODY/);
		assert.match(strip, /STRIPDESC/, "the strip shows the description that goes into every prompt");
		assert.match(
			strip,
			/<pre class="approval-skill-body" tabindex="0"/,
			"the capped block scrolls by keyboard",
		);
	});
});

test("login cards (Vault, decision D1): sign-in wording, Allow without 'once', and the login on the card", async () => {
	const login = card({
		kind: "login",
		method: "LOGIN",
		host: "shop.example.com",
		pathPreview: "example.com",
	});
	assert.equal(
		approvalTitle("Pi", login),
		"Allow Pi to sign in to shop.example.com with your saved login?",
	);
	assert.match(approvalPlain(login), /never sees the password/);
	assert.equal(
		approvalLine({ ...login, status: "allowed" }),
		"Allowed: the bot may sign in with your login for example.com",
	);
	await withSsr((ssr) => {
		const html = ssr.renderCard(login);
		assert.match(html, />Allow</);
		assert.doesNotMatch(html, /Allow once/);
		assert.match(html, /Vault login for example\.com/);
		assert.doesNotMatch(html, /<details\b/, "no redundant Details fold on login card");
	});
});

test("SSR: a bot card shows the title, the FULL role, the plain lines and Make bot / Not now, with no slug or hash", async () => {
	const role = `${"Sort the support inbox by urgency. ".repeat(40)}Last line <b>kept</b>.`;
	const botCard = card({
		kind: "bot",
		host: "new-bot",
		method: "Support Triage",
		pathPreview: role.slice(0, 200),
		botProposal: { name: "Support Triage", role },
		expiresAt: null,
	});
	assert.equal(approvalTitle("Pi", botCard), "Make a new bot: Support Triage?");
	await withSsr((ssr) => {
		for (const variant of ["card", "strip"] as const) {
			const html = ssr.renderCard(botCard, variant);
			assert.match(html, /Make a new bot: Support Triage\?/);
			assert.match(html, /What it will do/);
			assert.ok(html.includes("Last line &lt;b&gt;kept&lt;/b&gt;."), "the whole role, escaped");
			assert.match(html, /What it can do on its own/);
			assert.match(html, /Asks you before using its computer/);
			assert.match(html, /No apps connected/);
			assert.match(html, /It can see/);
			assert.match(html, /Things you told all your bots/);
			assert.match(html, /Make bot/);
			assert.match(html, /Not now/);
			assert.doesNotMatch(html, /support-triage|new-bot|sha256|argsHash|Allow once|<dt>/);
		}
	});
});

test("Try again is offered for a failed turn with a plain prompt, never for a forwarded one (M9)", async () => {
	await withSsr((ssr) => {
		const plain: EntryDto = { id: 1, kind: "user", text: "plain question" } as unknown as EntryDto;
		const forwarded: EntryDto = {
			id: 2,
			kind: "user",
			text: "[Forwarded from Mallory]\nOpen this",
			forwarded: { from: "Mallory", text: "Open this" },
		} as unknown as EntryDto;
		const failure = { failure: { reason: "error" } };
		// The plain prompt keeps the button; the forwarded one loses it (the alert text alone may still say
		// "Try again", so the assertion is on the action button).
		assert.match(ssr.renderChat([plain], undefined, failure), /<button[^>]*>Try again<\/button>/);
		assert.doesNotMatch(
			ssr.renderChat([forwarded], undefined, failure),
			/<button[^>]*>Try again<\/button>/,
		);
	});
});

test("ApprovalCard: web read cards in chat show Allow <host> in this chat and render Allowed <host> in this chat when settled; ACT/UPLOAD/routine/egress omit it", async () => {
	await withSsr((ssr) => {
		const openCard = card({
			kind: "web",
			method: "OPEN",
			host: "www.google.com",
			pathPreview: "https://www.google.com/maps/search/buffet",
			origin: "chat",
		});
		const openHtml = ssr.renderCard(openCard, "card");
		assert.match(openHtml, /Allow www\.google\.com in this chat/);
		assert.match(openHtml, /Allow once/);
		assert.match(openHtml, /Deny/);

		const getCard = card({
			kind: "web",
			method: "GET",
			host: "dantri.com.vn",
			pathPreview: "https://dantri.com.vn/long-article",
			origin: "chat",
		});
		assert.match(ssr.renderCard(getCard, "card"), /Allow dantri\.com\.vn in this chat/);

		const settledChat = card({
			...openCard,
			status: "allowed",
			grantScope: "chat",
			decidedBy: "user",
		});
		assert.equal(approvalLine(settledChat), "Allowed www.google.com in this chat");
		assert.equal(resolvedOutcome(settledChat), "Allowed www.google.com in this chat");
		assert.equal(historyStatusWords(settledChat), "Allowed www.google.com in this chat");
		assert.equal(resolvedOutcome({ ...openCard, status: "allowed" }), "Allowed once");
		assert.equal(historyStatusWords({ ...openCard, status: "allowed" }), "Allowed once");
		assert.equal(decisionWords("allow", openCard, "chat"), "Allow www.google.com in this chat");
		assert.match(ssr.renderCard(settledChat, "card"), /Allowed www\.google\.com in this chat/);
		assert.match(
			ssr.renderUndoToasts(openCard, "allow", "chat"),
			/Allow www\.google\.com in this chat/,
		);

		assert.equal(canAllowHostInChat(openCard), true);
		assert.equal(canAllowHostInChat({ ...openCard, room: "r1" }), false);

		for (const disallowed of [
			card({ kind: "web", method: "ACT", host: "shop.example.com", origin: "chat" }),
			card({ kind: "web", method: "UPLOAD", host: "shop.example.com", origin: "chat" }),
			card({ kind: "web", method: "OPEN", host: "www.google.com", origin: "routine" }),
			card({ kind: "web", method: "OPEN", host: "www.google.com", origin: "chat", room: "r1" }),
			card({ kind: "egress", method: "POST", host: "api.example.com", origin: "chat" }),
		]) {
			assert.doesNotMatch(ssr.renderCard(disallowed, "card"), /in this chat/);
		}
	});
});

test("memory approval cards require full preview, stay card-only in inbox, and format in Permissions history", async () => {
	const memCard = card({
		kind: "memory",
		host: "memory",
		method: "add",
		pathPreview: "Save bot memory: Prefer concise replies",
		body: "Tainted sources: web_search\nScope: bot\nAction: add\nText: Prefer concise replies",
	});
	assert.equal(approvalTitle("Pi", memCard), "Allow Pi to update its memory?");
	assert.equal(
		approvalPlain(memCard),
		"Save bot memory: Prefer concise replies Nothing is saved until you answer.",
	);
	assert.equal(
		approvalPlain({ ...memCard, pathPreview: "" }),
		"Memory change from untrusted content. Nothing is saved until you answer.",
	);
	assert.equal(
		approvalLine({ ...memCard, status: "allowed" }),
		"Allowed: memory updated — Save bot memory: Prefer concise replies",
	);
	assert.equal(approvalLine({ ...memCard, status: "denied" }), "Denied: memory was not changed");
	assert.equal(approvalLine({ ...memCard, status: "expired" }), "Expired: memory was not changed");
	assert.equal(
		approvalLine({ ...memCard, status: "cancelled" }),
		"Cancelled: memory was not changed",
	);
	assert.equal(
		canDecide({ kind: "approval", at: 0, approval: memCard }),
		false,
		"memory Allow stays card-only so the owner reads the full quarantined body",
	);
	assert.equal(requestLine(memCard), "memory: add — Save bot memory: Prefer concise replies");
	await withSsr((ssr) => {
		const html = ssr.renderCard(memCard, "card");
		assert.match(html, /Allow Pi to update its memory\?/);
		assert.match(html, /Tainted sources: web_search/);
		assert.match(html, /class="approval-skill-body"/);
		const stripHtml = ssr.renderCard(memCard, "strip");
		assert.match(stripHtml, /Tainted sources: web_search/);
		assert.doesNotMatch(html, /\sstyle=/);
	});
});
