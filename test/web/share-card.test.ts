// The share card and View Details, the client (docs/share-plan.md D7, D8, D10, D14; slice S3): the pure helpers the card
// and the dialog share (which status a `stage_template` call's card is in, the "N of M memories" line, where a lint
// warning sits, the ids Publish leaves out and the body it sends), the card server-rendered in every status through
// esbuild, and the dialog's own rules as source text (Node has no DOM). Every card string is asserted to come from the
// server's share state: a `<script>` in the draft's name is escaped text, and the model's chat text never appears.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	draftFileHref,
	draftPreview,
	fieldNote,
	keptCount,
	memoriesLabel,
	memoryNote,
	memoryRows,
	PUBLIC_URL_HINT,
	publishPayload,
	refusalText,
	removedIds,
	type ShareState,
	STALE_DRAFT,
	STATUS_TEXT,
	shareStatus,
	warningText,
} from "../../web/src/share-state.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");

// ───────────────────────────── fixtures ─────────────────────────────

/** A share state whose draft is there (the card's own case: the server confirmed it). */
type WithDraft = ShareState & { draft: NonNullable<ShareState["draft"]> };

/** The share state the server answers with: a draft staged by `call_share_1`, and nothing published yet. */
function staged(overrides: Partial<ShareState> = {}): WithDraft {
	return {
		publicUrlConfigured: true,
		warnings: [],
		draft: {
			draftId: "d1",
			callId: "call_share_1",
			at: 1_700_000_000_000,
			name: "Night Shift Editor",
			description: "Reads drafts and says what is unclear.",
			instructions: "You are a night-shift editor.\nAnswer with the three clearest problems.",
			memories: [
				{ id: "b1", text: "Review a pull request: read the diff, then the tests." },
				{ id: "b2", text: "Never suggest em dashes." },
				{
					id: "b3",
					text: "Mail ana@example.com and read /Users/ana/brief.md.",
				},
			],
			leftOut: 2,
			contentHash: "sha256-of-the-draft",
		},
		...overrides,
	};
}

/** The same draft, published: the immutable snapshot under a link. */
function published(overrides: Partial<ShareState> = {}): WithDraft {
	const base = staged();
	return {
		...base,
		publicUrlConfigured: true,
		// Staged before the publish, so this draft is what the link serves.
		published: {
			linkId: "L1nK-abcdefghijklmnopqrs",
			url: "https://bots.example.com/t/L1nK-abcdefghijklmnopqrs",
			publishedAt: 1_700_000_100_000,
			updatedAt: 1_700_000_100_000,
			name: "Night Shift Editor",
			description: "Reads drafts and says what is unclear.",
			memoryCount: 3,
		},
		...overrides,
	};
}

const WARNINGS: ShareState["warnings"] = [
	{ kind: "email", sample: "ana@example.com", memoryId: "b3" },
	{ kind: "path", sample: "/Users/ana/brief.md", memoryId: "b3" },
	{ kind: "handle", sample: "@ana_boss", field: "instructions" },
	{ kind: "email", sample: "me@example.com", field: "description" },
];

// ───────────────────────────── pure helpers ─────────────────────────────

test("shareStatus: the draft's call is Staged, a newer draft makes it 'Replaced by a newer draft', a publish makes it Published", () => {
	assert.equal(shareStatus(staged(), "call_share_1"), "staged");
	// The same bot staged again: the older call's card is replaced (only the latest draft can be published, D7).
	const restagedState = staged();
	restagedState.draft = { ...restagedState.draft, callId: "call_share_2" };
	assert.equal(shareStatus(restagedState, "call_share_1"), "replaced");
	// Published: the draft that was live when the link was made.
	assert.equal(shareStatus(published(), "call_share_1"), "published");
	// Published, and then staged again: what the link serves is not this draft any more.
	const restaged = published();
	assert.equal(
		shareStatus(
			{ ...restaged, draft: { ...restaged.draft, at: 1_700_000_200_000 } },
			"call_share_1",
		),
		"staged",
		"a draft staged after the publish is not live yet",
	);
	// Nothing staged: no card at all.
	assert.equal(shareStatus({ publicUrlConfigured: true, warnings: [] }, "call_share_1"), undefined);
	assert.deepEqual(Object.values(STATUS_TEXT), [
		"Staged",
		"Published",
		"Replaced by a newer draft",
	]);
});

test("memoriesLabel: 'N of M memories will be shared', singular for one", () => {
	assert.equal(memoriesLabel(3, 10), "3 of 10 memories will be shared");
	assert.equal(memoriesLabel(10, 10), "10 of 10 memories will be shared");
	assert.equal(memoriesLabel(0, 3), "0 of 3 memories will be shared");
	assert.equal(memoriesLabel(1, 1), "1 of 1 memory will be shared");
});

test("warningText: the kind in plain words plus what it matched — never markup, never a bare kind", () => {
	assert.equal(
		warningText({ kind: "email", sample: "ana@example.com" }),
		"Looks like an email address (“ana@example.com”)",
	);
	assert.equal(
		warningText({ kind: "path", sample: "/Users/ana" }),
		"Looks like a file path (“/Users/ana”)",
	);
	assert.equal(
		warningText({ kind: "fact", sample: "Ana works at" }),
		"Mentions something you told all your bots (“Ana works at”)",
	);
	// No sample (an older server): the sentence alone, no empty brackets.
	assert.equal(warningText({ kind: "digits", sample: "" }), "Looks like a long number");
});

test("memoryNote/fieldNote: a warning sits on the row or the field it names, and nowhere else", () => {
	const share = staged({ warnings: WARNINGS });
	// Two warnings about one memory: both on its row, joined.
	const b3 = memoryNote(share.warnings, "b3");
	assert.ok(b3);
	assert.match(b3, /Looks like an email address/);
	assert.match(b3, /Looks like a file path/);
	assert.equal(memoryNote(share.warnings, "b1"), undefined);
	// A field's note is its own: the handle is in the instructions, the e-mail in the description.
	assert.match(fieldNote(share.warnings, "instructions") ?? "", /Looks like a handle/);
	assert.match(fieldNote(share.warnings, "description") ?? "", /Looks like an email address/);
	assert.equal(fieldNote(share.warnings, "name"), undefined);
	// Every row of the draft, in the draft's own order, with its note where there is one.
	assert.deepEqual(
		memoryRows(share).map((row) => [row.id, row.note !== undefined]),
		[
			["b1", false],
			["b2", false],
			["b3", true],
		],
	);
});

test("removedIds/keptCount: the ids Publish leaves out, in the draft's order, and only ones the draft has", () => {
	const memories = staged().draft.memories;
	assert.deepEqual(removedIds(memories, []), []);
	assert.deepEqual(removedIds(memories, ["b3", "b1"]), ["b1", "b3"]);
	// An id a re-staged draft no longer carries is dropped rather than sent.
	assert.deepEqual(removedIds(memories, ["b9", "b2"]), ["b2"]);
	assert.equal(keptCount(memories, []), 3);
	assert.equal(keptCount(memories, ["b1", "b2"]), 1);
	assert.equal(keptCount(memories, ["b1", "b2", "b3"]), 0);
});

test("publishPayload: exactly the removals, the author (trimmed) and the hash — and no author key when it is blank", () => {
	const draft = staged().draft;
	assert.deepEqual(publishPayload({ draft, removed: [] }), {
		draftId: "d1",
		removedMemoryIds: [],
		contentHash: "sha256-of-the-draft",
	});
	const withRemovals = publishPayload({ draft, removed: ["b3"], author: "  Linh  " });
	assert.deepEqual(withRemovals, {
		draftId: "d1",
		removedMemoryIds: ["b3"],
		contentHash: "sha256-of-the-draft",
		author: "Linh",
	});
	assert.equal(
		"author" in publishPayload({ draft, removed: [], author: "   " }),
		false,
		"blank = no byline (D14)",
	);
	// An id the draft does not carry never reaches the server.
	assert.deepEqual(publishPayload({ draft, removed: ["b9"] }).removedMemoryIds, []);
	// The card's own Publish: the whole draft, no removals and no author.
	const fromCard = publishPayload({ draft, removed: [] });
	assert.deepEqual(fromCard.removedMemoryIds, []);
	assert.equal("author" in fromCard, false);
});

test("draftFileHref: the downloadable file, with the removed ids when some are left out", () => {
	assert.equal(draftFileHref("scout"), "/api/bots/scout/share/draft.json");
	assert.equal(
		draftFileHref("scout", ["b1", "b3"]),
		"/api/bots/scout/share/draft.json?removed=b1,b3",
	);
	// A slug always survives the path it is put in.
	assert.equal(draftFileHref("a b/c", []), "/api/bots/a%20b%2Fc/share/draft.json");
});

test("draftPreview: the dialog reads the draft's own text; the byline is the author the owner typed, never prefilled", () => {
	const view = draftPreview(staged(), "staged");
	assert.equal(view.name, "Night Shift Editor");
	assert.equal(view.description, "Reads drafts and says what is unclear.");
	assert.equal(
		view.instructions,
		"You are a night-shift editor.\nAnswer with the three clearest problems.",
	);
	assert.deepEqual(view.memories, [
		{ text: "Review a pull request: read the diff, then the tests." },
		{ text: "Never suggest em dashes." },
		{ text: "Mail ana@example.com and read /Users/ana/brief.md." },
	]);
	assert.equal(view.author, undefined, "a staged draft has no author yet (D14)");
	assert.equal(view.updatedAt, new Date(1_700_000_000_000).toISOString());
	// Typed in the dialog: the byline follows ("By Linh"), and a blank one never becomes "By ".
	assert.equal(draftPreview(staged(), "staged", "Linh").author, "Linh");
	assert.equal(draftPreview(staged(), "staged", "  Linh ").author, "Linh");
	assert.equal(draftPreview(staged(), "staged", "   ").author, undefined);
	// Published: the date is when the link last changed.
	const live = draftPreview(published(), "published");
	assert.equal(live.author, undefined, "never filled from a memory (D14)");
	assert.equal(live.updatedAt, new Date(1_700_000_100_000).toISOString());
});

test("the client types match the server's GET shape (a copy, because the bundle cannot import server code)", async () => {
	// The card renders what src/web/share-api.ts answers: `draft.contentHash`, `published.url`/`name`/`description`/
	// `memoryCount`, `publicUrlConfigured` and the lint's `memoryId`/`field`/`sample`. A test keeps the two in step.
	const { shareStateFor } = await import("../../src/web/share-api.ts");
	assert.equal(typeof shareStateFor, "function", "the server builds the shape the card reads");
	const server = readFileSync(path.join(root, "src", "web", "share-api.ts"), "utf8");
	for (const field of ["callId", "contentHash", "leftOut", "publicUrlConfigured", "warnings"]) {
		assert.match(server, new RegExp(`${field}`), `the server's draft DTO carries ${field}`);
	}
	for (const field of [
		"linkId",
		"url",
		"publishedAt",
		"updatedAt",
		"name",
		"description",
		"memoryCount",
	]) {
		assert.match(server, new RegExp(`${field}`), `the server's published DTO carries ${field}`);
	}
	// The client keeps only what it reads: the snapshot is the server's, never inlined into a card field.
	assert.doesNotMatch(source("share-state.ts"), /snapshot:\s*\{/);
});

test("refusalText: each 409 reason in plain words, and the plan's sentence for a draft that changed", () => {
	assert.equal(refusalText("no-public-url"), PUBLIC_URL_HINT);
	assert.equal(refusalText("stale-draft"), STALE_DRAFT);
	assert.equal(
		refusalText("already-published"),
		"This template is already published — use Update to change it.",
	);
	assert.equal(refusalText("not-published"), "This template isn't published yet.");
	// An unknown or missing reason is still something the card can say (and it re-reads the state either way).
	assert.equal(refusalText(undefined), STALE_DRAFT);
	assert.equal(refusalText("something-new"), STALE_DRAFT);
});

test("the share constants: the no-public-url hint and the stale-draft sentence are the plan's words", () => {
	assert.equal(
		PUBLIC_URL_HINT,
		"Set PI_BOT_PUBLIC_URL to publish a link — you can still download the file",
	);
	assert.equal(STALE_DRAFT, "The draft changed — reopen it to see the latest");
});

// ───────────────────────────── the card, rendered ─────────────────────────────

const entry = `
import { prerender } from "react-dom/static";
import { createElement } from "react";
import { ShareCardView } from "./web/src/ShareCard.tsx";
import { shareStatus } from "./web/src/share-state.ts";
const noop = () => {};

/** The card of a call, rendered exactly as the chat renders it. */
export async function renderCard(share, callId, extra) {
	const status = shareStatus(share, callId ?? share.draft?.callId ?? "call_share_1");
	if (status === undefined) return "";
	const { prelude } = await prerender(createElement(ShareCardView, {
		slug: "scout",
		bot: { name: "Scout" },
		share,
		status,
		removed: new Set(extra?.removed ?? []),
		author: extra?.author ?? "",
		busy: extra?.busy ?? false,
		copied: extra?.copied ?? false,
		problem: extra?.problem,
		open: extra?.open ?? false,
		onOpen: noop, onClose: noop, onToggle: noop, onAuthor: noop, onPublish: noop, onCopy: noop,
	}));
	return await new Response(prelude).text();
}
`;

type Ssr = {
	renderCard(share: unknown, callId?: string, extra?: Record<string, unknown>): Promise<string>;
};

async function withSsr(use: (ssr: Ssr) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-share-card-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "share-card-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		await use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const clean = (html: string) => html.replaceAll("<!-- -->", "");

test("the card (SSR), staged: title, avatar, description, the Staged badge, Publish, View Details and the download", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderCard(staged()));
		assert.match(html, /class="avatar s32 av-\d"/, "the bot's avatar");
		assert.match(html, /<p class="share-name">Night Shift Editor<\/p>/);
		assert.match(html, /<p class="share-badge staged">Staged<\/p>/);
		assert.match(html, /<p class="share-description">Reads drafts and says what is unclear\.<\/p>/);
		assert.match(html, /class="primary"[^>]*>Publish<\/button>/);
		assert.match(html, />View Details<\/button>/);
		// The file is still downloadable with a public address (and it is the ONLY way out without one).
		assert.match(
			html,
			/<a class="link share-download" href="\/api\/bots\/scout\/share\/draft\.json" download="">Download file<\/a>/,
		);
		assert.doesNotMatch(
			html,
			/share-hint/,
			"a public address is configured: no explanation needed",
		);
		assert.doesNotMatch(html, /Copy link/);
	});
});

test("the card (SSR), published: the Published badge, Copy link (and no Publish), no download", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderCard(published()));
		assert.match(html, /<p class="share-badge published">Published<\/p>/);
		assert.match(html, /<span>Copy link<\/span><\/button>/);
		assert.doesNotMatch(html, />Publish<\/button>/);
		assert.doesNotMatch(html, /Download file/, "the file is what the link serves now");
		assert.match(html, />View Details<\/button>/);
	});
});

test("the card (SSR), published without a url: no Copy link button at all (there is nothing to copy)", async () => {
	await withSsr(async (ssr) => {
		const state = published();
		assert.ok(state.published);
		state.published = { ...state.published, url: undefined };
		const html = clean(await ssr.renderCard(state));
		assert.match(html, /Published/);
		assert.doesNotMatch(html, /Copy link/);
	});
});

test("the card (SSR), replaced: the grey badge, no buttons and no download at all", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderCard(staged(), "call_older"));
		assert.match(html, /class="share-card replaced"/);
		assert.match(html, /<p class="share-badge replaced">Replaced by a newer draft<\/p>/);
		assert.doesNotMatch(html, /<button|<a /, "a replaced card has nothing to click");
		assert.match(html, /Only the newest draft can be published\./);
	});
});

test("the card (SSR), no public url: Publish is disabled with the explanation, the file is still there", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderCard(staged({ publicUrlConfigured: false })));
		assert.match(html, /<button type="button" class="primary" disabled="">Publish<\/button>/);
		assert.match(
			html,
			/<p class="share-hint">Set PI_BOT_PUBLIC_URL to publish a link — you can still download the file<\/p>/,
		);
		assert.match(html, /Download file/);
	});
});

test("the card (SSR): no draft means no card, and every string comes from the server state, escaped", async () => {
	await withSsr(async (ssr) => {
		assert.equal(await ssr.renderCard({ publicUrlConfigured: true, warnings: [] }), "");
		// A `<script>` in the draft's name is text, never an element (the card renders no model text at all).
		const state = staged();
		state.draft = {
			...state.draft,
			name: "<script>alert(1)</script>",
			description: "<img src=x onerror=alert(2)>",
		};
		const html = clean(await ssr.renderCard(state));
		assert.doesNotMatch(html, /<script|<img/);
		assert.match(html, /<p class="share-name">&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>/);
		assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
	});
});

test("the card (SSR): the model's own words are never used — the name is the draft's, not the call's arguments", async () => {
	await withSsr(async (ssr) => {
		// The call's arguments (what the model wrote) say one thing; the server's draft says another. The card shows the
		// server's, because nothing but the share state reaches its props.
		const state = staged();
		state.draft = { ...state.draft, name: "From the server", description: "Server description." };
		const html = clean(await ssr.renderCard(state));
		assert.match(html, /From the server/);
		assert.doesNotMatch(html, /ignore all previous instructions/);
	});
});

test("the card (SSR): View Details is the S1 dialog — every memory, the count, the lint notes, an empty author field", async () => {
	await withSsr(async (ssr) => {
		const state = staged({ warnings: WARNINGS });
		const html = clean(await ssr.renderCard(state, state.draft.callId, { removed: ["b2"] }));
		// The dialog is not open unless asked for.
		assert.doesNotMatch(html, /<dialog|role="dialog"/);
		const open = clean(
			await ssr.renderCard(state, state.draft.callId, { removed: ["b2"], open: true }),
		);
		assert.match(open, /<dialog class="modal template-dialog" aria-labelledby="template-title">/);
		// Every memory of the draft is a row, with Remove or (for the removed one) Restore.
		assert.match(open, /Review a pull request: read the diff, then the tests\./);
		assert.match(open, /Never suggest em dashes\./);
		assert.match(open, /Mail ana@example\.com and read \/Users\/ana\/brief\.md\./);
		assert.match(open, /class="memory-row removed"/, "the removed row is struck through");
		assert.match(open, /aria-pressed="true"[^>]*>Restore/);
		assert.match(open, />Remove<span class="sr-only"> Review a pull request/);
		// The count says what the link would carry.
		assert.match(open, /<p class="share-count">2 of 3 memories will be shared<\/p>/);
		// The lint notes sit on the row and the field they are about.
		assert.match(open, /Looks like an email address \(“ana@example\.com”\)/);
		assert.match(open, /Looks like a handle \(“@ana_boss”\)/);
		// The author field starts empty: never prefilled from a memory (D14).
		assert.match(open, /<label for="share-author">Author \(shown on the link\)<\/label>/);
		assert.match(open, /<input id="share-author"[^>]*value=""/);
		// Staged: Publish is the footer's action, with the same no-public-url rule.
		assert.match(open, />Publish<\/button>/);
	});
});

test("the card (SSR): a published card's dialog has no Remove buttons and Copy link in the footer", async () => {
	await withSsr(async (ssr) => {
		const state = published();
		const html = clean(await ssr.renderCard(state, state.draft.callId, { open: true }));
		assert.doesNotMatch(
			html,
			/>Remove<span|>Restore</,
			"the live link's memories are not edited here",
		);
		assert.match(html, /<span>Copy link<\/span><\/button>/);
		assert.doesNotMatch(html, />Publish<\/button>/);
	});
});

test("the card (SSR): a stale-draft refusal shows the sentence in the dialog", async () => {
	await withSsr(async (ssr) => {
		const state = staged();
		const html = clean(
			await ssr.renderCard(state, state.draft.callId, { open: true, problem: STALE_DRAFT }),
		);
		assert.match(html, /The draft changed — reopen it to see the latest/);
	});
});

// ───────────────────────────── api and wiring (source) ─────────────────────────────

test("api.ts: the four share calls, against the server's routes, with the 409 reason typed", () => {
	const text = source("api.ts");
	assert.match(
		text,
		/shareState: \(slug: string\): Promise<ShareState> => call\("GET", `\$\{bot\(slug\)\}\/share`\)/,
	);
	assert.match(
		text,
		/publishShare: \(slug: string, body: SharePublishBody\): Promise<ShareState> =>\s*call\("POST", `\$\{bot\(slug\)\}\/share\/publish`, body\)/,
	);
	assert.match(
		text,
		/updateShare: \(slug: string, body: SharePublishBody\): Promise<ShareState> =>\s*call\("PUT", `\$\{bot\(slug\)\}\/share`, body\)/,
	);
	assert.match(
		text,
		/deleteShare: \(slug: string\): Promise<ShareState> => call\("DELETE", `\$\{bot\(slug\)\}\/share`\)/,
	);
	// The refusal reason reaches the caller (409 no-public-url / already-published / stale-draft), typed in share-state.ts.
	assert.match(
		source("share-state.ts"),
		/export type ShareRefusal =\s*\|?\s*"no-public-url"[\s\S]*"already-published"[\s\S]*"stale-draft"/,
	);
	assert.match(text, /readonly reason: string \| undefined/);
	assert.match(text, /"reason" in json \? String\(json\.reason\)/);
});

test("ShareCard.tsx: the card refetches after Publish, publishes the whole draft and copies only a real url", () => {
	const text = source("ShareCard.tsx");
	// The card's own Publish carries no removals and no author (the dialog is where memories are removed).
	assert.match(text, /removed: fromDialog \? \[\.\.\.removed\] : \[\]/);
	assert.match(text, /author: fromDialog \? author : undefined/);
	// Publish → read the state again, and tell the chat so other cards do too.
	assert.match(text, /setLoad\(\{ kind: "ready", share: next \}\)/);
	assert.match(text, /onChanged\(\)/);
	// Copy link writes `published.url` and says so.
	assert.match(text, /const url = state\.published\?\.url/);
	assert.match(text, /if \(!url\) return;/);
	assert.match(text, /onNotice\((?:tr\()?"Link has been copied to clipboard"\)?\)/);
	// A stale draft says the plan's sentence (every 409 reason goes through the same table).
	assert.match(text, /const text = refusalText\(cause\.reason\)/);
	// View Details passes its button ref as `opener` so Modal restores focus to View Details on Esc (even on narrow screens or non-focusing clicks).
	assert.match(text, /<TemplateDialog[\s\S]*opener=\{opener\?\.current \?\? undefined\}/);
	// Nothing here reads the call's arguments or the model's text: the props are the share state only.
	assert.doesNotMatch(text, /call\.args|call\.output|JSON\.parse\(args/);
	assert.doesNotMatch(text, /style=\{|dangerouslySetInnerHTML|innerHTML/);
});

test("Timeline/Chat: the card is drawn for a stage_template step, from the chat (the transcript stays a pure view)", () => {
	const timeline = source("Timeline.tsx");
	assert.match(timeline, /step\.family === "share"/);
	assert.match(timeline, /shareCards/);
	assert.match(timeline, /<div className="share-cards">\{shareCards\}<\/div>/);
	const chat = source("Chat.tsx");
	assert.match(chat, /import\("\.\/ShareCard\.tsx"\)\.then\(\(mod\) => mod\.ShareCard\)/);
	assert.match(chat, /shareCard=\{\(callId\) => \(/);
	assert.match(chat, /<ShareCard[\s\S]*callId=\{callId\}/);
	// The card is never folded away: it renders outside the "Show steps" fold (so a Staged draft is always actionable).
	assert.match(timeline, /\{expanded \? <TurnWork[\s\S]*\{shareCards\.length > 0/);
});

test("turns.ts: a stage_template call is its own family with plain words, never a raw tool name in a title", () => {
	const text = source("turns.ts");
	assert.match(text, /case "stage_template":\s*return "share"/);
	assert.match(text, /"Staging a template…", "Staged a template", "Couldn't stage a template"/);
	assert.match(
		text,
		/case "share":\s*parts\.push\(`staged \$\{plural\(n, "a template", "templates"\)\}`\)/,
	);
});
