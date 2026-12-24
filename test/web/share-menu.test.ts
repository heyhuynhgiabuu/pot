// The Share menu of the chat header (docs/share-plan.md slice S6; "What Grok does": Share top right), the client: the
// items the menu offers per share state (one before a link exists, Grok's three after), the two chat messages it sends on
// the person's behalf, the Delete confirmation, and the card's "staged while published" state that makes Update link
// possible. Pure helpers and server-rendered views through esbuild, plus source text for the parts Node has no DOM for
// (the confirm's focus order, the requests) — the same pattern as test/web/share-card.test.ts.
//
// Two rules from the plan are asserted directly: no item that does nothing (every item the menu offers is one the code
// handles), and nothing the menu shows comes from the model's text.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	CREATE_COPY_MESSAGE,
	DELETE_CONFIRM,
	DELETE_TEXT,
	DELETE_TITLE,
	DELETED_NOTICE,
	SHARE_LABEL,
	SHARE_MENU_LABEL,
	shareMenuItems,
	shareMenuLabels,
	UPDATE_TEMPLATE_MESSAGE,
} from "../../web/src/share-menu.ts";
import {
	draftIsNewer,
	publishedDetails,
	type ShareState,
	STATUS_TEXT,
} from "../../web/src/share-state.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");
const css = uiCss();

// ───────────────────────────── fixtures ─────────────────────────────

/** A bot that staged a draft and published nothing yet. */
function staged(): ShareState {
	return {
		publicUrlConfigured: true,
		warnings: [],
		draft: {
			draftId: "d1",
			callId: "call_share_1",
			at: 1_700_000_000_000,
			name: "Night Shift Editor",
			description: "Reads drafts and says what is unclear.",
			instructions: "You are a night-shift editor.",
			memories: [
				{ id: "b1", text: "Never suggest em dashes." },
				{ id: "b2", text: "Review a pull request: read the diff, then the tests." },
			],
			leftOut: 1,
			contentHash: "sha256-of-the-draft",
		},
	};
}

/** The same bot with a link live under the draft it published. */
function published(overrides: Partial<ShareState> = {}): ShareState {
	const base = staged();
	return {
		...base,
		published: {
			linkId: "L1nK-abcdefghijklmnopqrs",
			url: "https://bots.example.com/t/L1nK-abcdefghijklmnopqrs",
			publishedAt: 1_700_000_100_000,
			updatedAt: 1_700_000_100_000,
			name: "Night Shift Editor",
			description: "Reads drafts and says what is unclear.",
			memoryCount: 2,
		},
		...overrides,
	};
}

/** A link is live, and the bot staged again afterwards: "staged while published". */
function restaged(): ShareState {
	const base = published();
	const draft = base.draft;
	assert.ok(draft);
	return {
		...base,
		draft: { ...draft, draftId: "d2", callId: "call_share_2", at: 1_700_000_200_000 },
	};
}

// ───────────────────────────── the items per state ─────────────────────────────

test("shareMenuItems: nothing published = exactly one item, 'Create a copy / Share a template link'", () => {
	const items = shareMenuItems({ publicUrlConfigured: true, warnings: [] });
	assert.equal(items.length, 1);
	assert.deepEqual(items, [
		{ action: "share-create", label: "Create a copy", hint: "Share a template link" },
	]);
	// A draft that was staged but never published is the same case: publishing happens on the card, not here.
	assert.equal(shareMenuItems(staged()).length, 1);
	// Not loaded yet = no items at all: a menu that cannot say what an item does is not drawn.
	assert.deepEqual(shareMenuItems(undefined), []);
});

test("shareMenuItems: published = exactly Grok's three, in order, Delete apart and destructive", () => {
	const items = shareMenuItems(published());
	assert.deepEqual(shareMenuLabels(published()), [
		"View template details",
		"Update template",
		"Delete template",
	]);
	assert.deepEqual(
		items.map((item) => [item.label, item.hint]),
		[
			["View template details", "See the shared copy"],
			["Update template", "Sync your latest changes"],
			["Delete template", "Turn off the public link"],
		],
	);
	assert.deepEqual(
		items.map((item) => item.action),
		["share-details", "share-update", "share-delete"],
	);
	// Only Delete is destructive, and it is set apart from the other two (the menu's own convention).
	assert.deepEqual(
		items.map((item) => item.danger === true),
		[false, false, true],
	);
	assert.deepEqual(
		items.map((item) => item.separated === true),
		[false, false, true],
	);
	// No Publish in the menu: publishing is the card's action (D8, the tool never publishes).
	assert.ok(items.every((item) => !/publish/i.test(item.label)));
	// A published link with no address (`PI_BOT_PUBLIC_URL` unset after the fact) still offers the three.
	assert.equal(shareMenuItems(published({ publicUrlConfigured: false })).length, 3);
});

test("without a public address the menu is unchanged: Create a copy still works, and the card says why Publish is off", () => {
	// D1: no `PI_BOT_PUBLIC_URL` = Publish is disabled with an explanation and the file downloads instead. The menu does
	// not repeat it: the card it leads to carries the sentence, so the menu item stays exactly one.
	const plain = shareMenuItems({ publicUrlConfigured: false, warnings: [] });
	assert.deepEqual(plain, shareMenuItems({ publicUrlConfigured: true, warnings: [] }));
	assert.equal(plain.length, 1);
	assert.match(source("share-state.ts"), /export const PUBLIC_URL_HINT =/);
	assert.match(
		source("ShareCard.tsx"),
		/state\.publicUrlConfigured \? null : <p className="share-hint">\{(?:tr\()?PUBLIC_URL_HINT\)?\}<\/p>/,
	);
	// And nothing about the address appears in the menu's own labels or hints.
	for (const item of [...plain, ...shareMenuItems(published({ publicUrlConfigured: false }))])
		assert.doesNotMatch(`${item.label} ${item.hint}`, /PI_BOT_PUBLIC_URL|public address/);
});

test("no dead item: every item the menu offers is one the component handles, and none is disabled", () => {
	const menu = source("ShareMenu.tsx");
	const offered = new Set(
		[
			...shareMenuItems({ publicUrlConfigured: true, warnings: [] }),
			...shareMenuItems(published()),
		].map((item) => item.action),
	);
	assert.equal(offered.size, 4);
	for (const action of offered) {
		assert.match(menu, new RegExp(`action === "${action}"`), `ShareMenu.tsx handles ${action}`);
	}
	// Never a `disabled` item: what the menu offers always does something (a failure is the chat's alert, not a dead row).
	for (const state of [{ publicUrlConfigured: true, warnings: [] }, published(), staged()])
		for (const item of shareMenuItems(state))
			assert.notEqual(item.disabled, true, `${item.action} is never disabled`);
});

// ───────────────────────────── the two messages ─────────────────────────────

test("the menu's two messages are exactly the plan's words (the bot's lead prompt recognises them)", () => {
	assert.equal(
		CREATE_COPY_MESSAGE,
		"Create a public template of yourself that I can share with somebody else",
	);
	assert.equal(
		UPDATE_TEMPLATE_MESSAGE,
		"Update my shared template with my latest setup — stage a new version of it",
	);
	// A message, not a command: no slash, so the composer's slash guard has nothing to say about it.
	assert.doesNotMatch(CREATE_COPY_MESSAGE, /^\//);
	assert.doesNotMatch(UPDATE_TEMPLATE_MESSAGE, /^\//);
});

/** Source without its comments: what the code does, not what it says about itself. */
const code = (name: string) => source(name).replace(/^\s*\/\/.*$/gm, "");

test("ShareMenu.tsx: Create a copy and Update template call api.stageShare directly without sending chat messages", () => {
	const menu = code("ShareMenu.tsx");
	assert.match(menu, /const share = await api\.stageShare\(slug\);/);
	assert.doesNotMatch(menu, /api\.send\(/);
	assert.doesNotMatch(menu, /chips|attachment|setText|onQuote/);
	assert.match(menu, /action === "share-create" \|\| action === "share-update"\) void stage\(\)/);
	assert.match(menu, /setStaging\(true\);/);
});

// ───────────────────────────── Delete ─────────────────────────────

test("the Delete confirmation: the plan's words, Delete template last, and nothing deleted before it is pressed", () => {
	assert.equal(DELETE_TITLE, "Delete this template?");
	assert.equal(
		DELETE_TEXT,
		"The link stops working immediately and cannot be turned back on — publishing again makes a new link. Your bot is unchanged.",
	);
	assert.equal(DELETE_CONFIRM, "Delete template");
	assert.equal(DELETED_NOTICE, "Template deleted");
	const dialog = source("ShareDelete.tsx");
	// Cancel is focused when the dialog opens and again after a failure; the destructive button never takes it first.
	assert.match(
		dialog,
		/useEffect\(\(\) => \{\s*if \(!busy\) cancel\.current\?\.focus\(\);\s*\}, \[busy\]\)/,
	);
	// The shared native modal: no role/aria-modal of its own, Esc (its `cancel`) cancels, Tab containment and the focus
	// return come from the element.
	assert.match(
		dialog,
		/<Modal\s+labelledBy="share-delete-title"\s+describedBy="share-delete-text"\s+onClose=\{onCancel\}\s+canClose=\{!busy\}/,
	);
	assert.match(dialog, /describedBy="share-delete-text"/);
	assert.match(dialog, /<p id="share-delete-text">\{(?:tr\()?DELETE_TEXT\)?\}<\/p>/);
	assert.doesNotMatch(dialog, /trapTab|aria-modal|role="alertdialog"/, "no hand-built modal left");
	// Cancel comes BEFORE Delete template in the footer, and the destructive one is the danger button.
	assert.match(
		dialog,
		/className="ghost" ref=\{cancel\}[\s\S]*Cancel[\s\S]*className="danger"[\s\S]*\{(?:tr\()?DELETE_CONFIRM\)?\}/,
	);
	// The dialog itself never calls the API: only its flow does, from the confirmed press.
	assert.doesNotMatch(dialog, /api\.|fetch\(/);
	const menu = source("ShareMenu.tsx");
	assert.match(menu, /onConfirmDelete=\{\(\) => void remove\(\)\}/);
	assert.match(menu, /const share = await api\.deleteShare\(slug\);/);
});

test("Delete: the menu opens the confirmation first; deleteShare runs only from the confirmed press", () => {
	const menu = source("ShareMenu.tsx");
	// The menu item only opens the dialog.
	assert.match(menu, /action === "share-delete"\) \{[\s\S]{0,160}setDeleting\(true\)/);
	// `remove` (the only caller of `api.deleteShare`) is reached from the dialog's Delete template alone.
	const remove = /const remove = async[\s\S]*?\n\t\};/.exec(menu)?.[0] ?? "";
	assert.match(remove, /api\.deleteShare\(slug\)/);
	assert.equal(
		[...menu.matchAll(/api\.deleteShare\(/g)].length,
		1,
		"one call site for DELETE …/share",
	);
	assert.match(menu, /onConfirmDelete=\{\(\) => void remove\(\)\}/, "the press runs the delete");
	// After it: the toast and every card re-reads the state.
	assert.match(remove, /onNotice\((?:tr\()?DELETED_NOTICE\)?\)/);
	assert.match(remove, /onChanged\(\)/);
});

// ───────────────────────────── Update ─────────────────────────────

test("draftIsNewer: a link plus a newer draft is 'staged while published'; a live draft is not", () => {
	const live = published();
	const draft = live.draft;
	assert.ok(draft);
	assert.equal(draftIsNewer(draft, live.published), false, "the draft IS what the link serves");
	assert.equal(draftIsNewer(draft, undefined), false, "nothing published: Publish, not Update");
	const newer = draftIsNewer({ ...draft, at: 1_700_000_200_000 }, live.published);
	assert.equal(newer, true, "a draft staged after the publish is the update case");
	// A draft staged at the very moment of the publish is live (the same rule as `draftIsLive`).
	assert.equal(draftIsNewer({ ...draft, at: 1_700_000_100_000 }, live.published), false);
});

test("the card (SSR): staged while published shows Update link, not Publish", async () => {
	await withSsr(async (ssr) => {
		const state = restaged();
		const html = clean(await ssr.renderCard(state, state.draft?.callId ?? "", { open: false }));
		assert.match(html, /<p class="share-badge staged">Staged<\/p>/);
		assert.match(html, />Update link<\/button>/);
		assert.doesNotMatch(html, />Publish<\/button>/, "Publish would be refused with 409");
		// The card says what the link serves until the press.
		assert.match(
			html,
			/The link still serves the older copy — Update link puts this one in its place\./,
		);
		// The dialog's own primary button says the same.
		const open = clean(await ssr.renderCard(state, state.draft?.callId ?? "", { open: true }));
		assert.match(open, />Update link<\/button>/);
	});
});

test("ShareCard.tsx: the Update press is PUT …/share with the draft's hash and no removals", () => {
	const card = source("ShareCard.tsx");
	assert.match(card, /const update = draftIsNewer\(draft, state\.published\);/);
	// The body is `publishPayload`: the draft's own `contentHash`, and `removedMemoryIds: []` when the card itself presses.
	assert.match(
		card,
		/const body = publishPayload\(\{\s*draft,\s*removed: fromDialog \? \[\.\.\.removed\] : \[\],\s*author: fromDialog \? author : undefined,\s*\}\);/,
	);
	assert.match(
		card,
		/const next = update \? await api\.updateShare\(slug, body\) : await api\.publishShare\(slug, body\);/,
	);
	// The update is the same id (D4): nothing here asks for a new link.
	assert.doesNotMatch(card, /linkId:/);
});

// ───────────────────────────── the published details dialog ─────────────────────────────

test("publishedDetails: the snapshot's name, description, count and date; the text only when the draft is the live one", () => {
	const live = published();
	const details = publishedDetails(live);
	assert.ok(details);
	assert.equal(details.template.name, "Night Shift Editor");
	assert.equal(details.template.description, "Reads drafts and says what is unclear.");
	assert.equal(details.countLine, "2 memories in the shared copy");
	assert.equal(details.template.updatedAt, new Date(1_700_000_100_000).toISOString());
	// The draft IS what the link serves: its own instructions and memories, and no invented fields.
	assert.equal(details.template.instructions, "You are a night-shift editor.");
	assert.deepEqual(details.template.memories, [
		{ text: "Never suggest em dashes." },
		{ text: "Review a pull request: read the diff, then the tests." },
	]);
	assert.equal(details.missingContext, undefined);
	assert.equal(details.template.author, undefined, "never filled from a memory (D14)");

	// A link, and the draft has moved on: the snapshot's fields are shown and the missing text is NAMED, not invented.
	const moved = restaged();
	const partial = publishedDetails(moved);
	assert.ok(partial);
	assert.equal(partial.template.name, "Night Shift Editor");
	assert.equal(partial.template.instructions, "", "no instructions invented");
	assert.deepEqual(partial.template.memories, []);
	assert.match(partial.missingContext ?? "", /open the link to read/);
	assert.equal(partial.countLine, "2 memories in the shared copy");

	// Nothing published: nothing to show.
	assert.equal(publishedDetails({ publicUrlConfigured: true, warnings: [] }), undefined);
	assert.equal(publishedDetails(undefined), undefined);
	// A snapshot with no memories says "0 memories", never "1 memory".
	const empty = published();
	if (empty.published) empty.published = { ...empty.published, memoryCount: 0 };
	assert.equal(publishedDetails(empty)?.countLine, "0 memories in the shared copy");
	const one = published();
	if (one.published) one.published = { ...one.published, memoryCount: 1 };
	assert.equal(publishedDetails(one)?.countLine, "1 memory in the shared copy");
});

// ───────────────────────────── rendered views ─────────────────────────────

const entry = `
import { renderToString } from "react-dom/server";
import { prerender } from "react-dom/static";
import { createElement } from "react";
import { BotMenu } from "./web/src/BotMenu.tsx";
import { Chat } from "./web/src/Chat.tsx";
import { NewRoom } from "./web/src/NewRoom.tsx";
import { RoomChat } from "./web/src/RoomChat.tsx";
import { ShareCardView } from "./web/src/ShareCard.tsx";
import { ShareDeleteDialog } from "./web/src/ShareDelete.tsx";
import { ShareMenuView } from "./web/src/ShareMenu.tsx";
import { shareMenuItems } from "./web/src/share-menu.ts";
import { shareStatus, publishedDetails } from "./web/src/share-state.ts";
import { emptyChat } from "./web/src/state.ts";

const noop = () => {};
const PI = { slug: "pi", name: "Pi", role: "r", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "global", sandboxed: true };

/** The menu itself, as the header draws it (the portal needs a document; the menu does not). */
export function renderMenu(share) {
	return renderToString(createElement(BotMenu, {
		label: "Share this bot", items: shareMenuItems(share), x: 10, y: 10, onClose: noop, onChoose: noop,
	}));
}
/** The Share button and its dialogs, without the portal (menu undefined). */
export async function renderShare(props) {
	const { prelude } = await prerender(createElement(ShareMenuView, {
		bot: { slug: "pi", name: "Pi" },
		menu: undefined,
		onToggleMenu: noop, onCloseMenu: noop, onChoose: noop, onConfirmDelete: noop, onCancelDelete: noop, onCloseDetails: noop, onCopy: noop,
		...props,
	}));
	return await new Response(prelude).text();
}
export function renderShareDelete(busy, error) {
	return renderToString(createElement(ShareDeleteDialog, { busy, error, onDelete: noop, onCancel: noop }));
}
export async function renderCard(share, callId, extra) {
	const status = shareStatus(share, callId ?? share.draft?.callId ?? "call_share_1");
	if (status === undefined) return "";
	const { prelude } = await prerender(createElement(ShareCardView, {
		slug: "pi", bot: { name: "Pi" }, share, status,
		removed: new Set(), author: "", busy: false, copied: false,
		open: extra?.open ?? false,
		onOpen: noop, onClose: noop, onToggle: noop, onAuthor: noop, onPublish: noop, onCopy: noop,
	}));
	return await new Response(prelude).text();
}
export function renderChat() {
	const handle = { chat: emptyChat(), status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {}, react: async () => {} };
	return renderToString(createElement(Chat, { bot: PI, handle, onUnauthorized: noop, onOpenSites: noop, detail: "simple" }));
}
export function renderRoom() {
	const room = { id: "r1", title: "Trip planning", members: [{ slug: "pi", name: "Pi" }], updatedAt: 0 };
	const handle = { log: { entries: [], nextBefore: undefined, cursor: 1, needsRefetch: false, loaded: true }, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	return renderToString(createElement(RoomChat, { room, bots: [PI], busyOf: (b) => b.busy, handle, onUnauthorized: noop, onActivity: noop }));
}
export function renderNewRoom() {
	return renderToString(createElement(NewRoom, { bots: [PI], onCancel: noop, onCreated: noop, onUnauthorized: noop }));
}
`;

type Ssr = {
	renderMenu(share: unknown): string;
	renderShare(props: Record<string, unknown>): Promise<string>;
	renderShareDelete(busy: boolean, error?: { message: string; details?: string }): string;
	renderCard(share: unknown, callId?: string, extra?: Record<string, unknown>): Promise<string>;
	renderChat(): string;
	renderRoom(): string;
	renderNewRoom(): string;
};

async function withSsr(use: (ssr: Ssr) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-share-menu-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "share-menu-entry.ts" },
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

/** Every `menuitem` in a rendered menu: its class and its two lines. */
function menuRows(html: string): { classes: string; label: string; hint?: string }[] {
	return [
		...html.matchAll(
			/<button type="button" role="menuitem" tabindex="-1" class="([^"]*)"[^>]*><span class="menu-text"><span class="menu-label">([^<]*)<\/span><span class="menu-hint">([^<]*)<\/span><\/span><\/button>/g,
		),
	].map((match) => ({ classes: match[1] ?? "", label: match[2] ?? "", hint: match[3] }));
}

test("the menu (SSR), nothing published: one item, with its second line as text", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderMenu({ publicUrlConfigured: true, warnings: [] }));
		assert.match(html, /^<div class="menu" role="menu" aria-label="Share this bot">/);
		const rows = menuRows(html);
		assert.equal(rows.length, 1, "exactly one item before a link exists");
		assert.deepEqual(rows[0], {
			classes: "menu-item",
			label: "Create a copy",
			hint: "Share a template link",
		});
		assert.doesNotMatch(html, /menu-sep|danger-item/);
	});
});

test("the menu (SSR), published: three items in order, Delete last, apart and in the danger colour", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderMenu(published()));
		const rows = menuRows(html);
		assert.deepEqual(
			rows.map((row) => [row.label, row.hint]),
			[
				["View template details", "See the shared copy"],
				["Update template", "Sync your latest changes"],
				["Delete template", "Turn off the public link"],
			],
		);
		assert.deepEqual(
			rows.map((row) => row.classes),
			["menu-item", "menu-item", "menu-item danger-item"],
		);
		// The separator sits between Update template and Delete template.
		const sep = html.indexOf('<hr class="menu-sep"/>');
		assert.ok(sep > html.indexOf("Update template") && sep < html.indexOf("Delete template"));
		assert.equal([...html.matchAll(/<hr class="menu-sep"\/>/g)].length, 1);
	});
});

test("the Share button (SSR): a ghost pill: the word on wide screens, the icon on phones (CSS picks), collapsed until pressed", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderShare({ share: published() }));
		assert.match(
			html,
			/<button type="button" class="ghost share-btn" aria-haspopup="menu" aria-expanded="false" title="Share"><span class="share-icon" aria-hidden="true"><svg class="icon"[^>]*><path d="[^"]*"><\/path><\/svg><\/span><span class="share-word">Share<\/span><\/button>/,
		);
		assert.equal(SHARE_LABEL, "Share");
		assert.equal(SHARE_MENU_LABEL, "Share this bot");
		// Nothing else is drawn while it is closed: no dialog, no menu.
		assert.doesNotMatch(html, /role="dialog"|role="menu"|<dialog/);
	});
});

test("the details dialog (SSR): the published snapshot's name, byline, count and Copy link in the footer", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderShare({ share: published(), details: true }));
		assert.match(html, /<dialog class="modal template-dialog" aria-labelledby="template-title">/);
		assert.doesNotMatch(html, /aria-modal|role="dialog"|modal-backdrop/);
		assert.match(html, /<h2 id="template-title">Night Shift Editor<\/h2>/);
		// The byline is "Last updated …" from the server's `updatedAt`; no author was typed, so no "By …".
		assert.match(html, /<p class="meta">Last updated [^<]*<\/p>/);
		assert.doesNotMatch(html, /By /);
		assert.match(
			html,
			/<p class="template-description">Reads drafts and says what is unclear\.<\/p>/,
		);
		assert.match(html, /<p class="share-count">2 memories in the shared copy<\/p>/);
		// The draft is what the link serves: its own role and memories are here, as text.
		assert.match(html, /You are a night-shift editor\./);
		assert.match(html, /Never suggest em dashes\./);
		// Copy link is in the footer, after Close, and no Add bot / Publish (this is not a moment to create anything).
		assert.match(html, />Close<\/button><button type="button" class="primary">Copy link<\/button>/);
		assert.doesNotMatch(html, />Add bot<|>Publish</);
	});
});

test("the details dialog (SSR): a link whose draft moved on shows the snapshot's fields and NAMES the missing text", async () => {
	await withSsr(async (ssr) => {
		const html = clean(await ssr.renderShare({ share: restaged(), details: true }));
		assert.match(html, /Night Shift Editor/);
		assert.match(html, /2 memories in the shared copy/);
		assert.match(html, /are not in the app&#x27;s share state — open the link to read them\./);
		// No invented instructions, no invented memories.
		assert.doesNotMatch(html, /<pre class="template-text"/);
		assert.doesNotMatch(html, /<ul class="template-memories"/);
	});
});

test("the Delete confirmation (SSR): the plan's words, Cancel then Delete template", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderShareDelete(false));
		assert.match(html, /^<dialog class="modal" aria-labelledby="share-delete-title"/);
		assert.doesNotMatch(html, /aria-modal|role="alertdialog"|modal-backdrop/);
		assert.match(html, /<h2 id="share-delete-title">Delete this template\?<\/h2>/);
		assert.match(
			html,
			/<p id="share-delete-text">The link stops working immediately and cannot be turned back on — publishing again makes a new link\. Your bot is unchanged\.<\/p>/,
		);
		assert.match(
			html,
			/<button type="button" class="ghost" disabled=""><\/button>|<button type="button" class="ghost">Cancel<\/button><button type="button" class="danger">Delete template<\/button>/,
		);
	});
});

test("errors render the app's inline alert: a refused Delete says so inside the confirmation", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderShareDelete(false, {
				message: "Couldn't delete this template.",
				details: "HTTP 500",
			}),
		);
		assert.match(html, /<div class="alert" role="alert"><span class="alert-icon">/);
		assert.match(html, /<p>Couldn&#x27;t delete this template\.<\/p>/);
		// The technical reason stays behind the Details disclosure.
		assert.doesNotMatch(html, /HTTP 500<\/pre>/);
	});
	// A menu failure is the chat's line, not a dead menu item: the flow hands it to the chat's own alert.
	const menu = source("ShareMenu.tsx");
	assert.match(
		menu,
		/onNotice\(\s*(?:tr\()?"Couldn't read the share settings\."\)?,\s*message,\s*true,?\s*\)/,
		"a failed read is the chat's error line",
	);
	assert.match(
		source("Chat.tsx"),
		/onNotice: \(message, details, bad\) => setShareNotice\(\{ message, details, bad \}\)/,
	);
	// The error look for a failure ("bad"), the quiet note tone for "Template deleted".
	assert.match(source("Chat.tsx"), /tone=\{shareNotice\.bad \? "bad" : "note"\}/);
	assert.match(
		source("Chat.tsx"),
		/<Alert\s+message=\{shareNotice\.message\}\s+details=\{shareNotice\.details\}/,
	);
});

test("Share is in a bot's chat header and in neither a group chat nor the New group chat form", async () => {
	await withSsr((ssr) => {
		const chat = clean(ssr.renderChat());
		assert.match(chat, /class="ghost share-btn"/);
		assert.match(chat, />Share<\/span><\/button>/);
		assert.match(chat, /<header class="chat-head with-share">/);
		// The main bot has it too (its own chat is an ordinary bot chat): this render is Pi, the primary bot.
		assert.match(chat, /<span class="pill-name">Pi/);
		const room = clean(ssr.renderRoom());
		assert.doesNotMatch(room, /share-btn|>Share<|head-end/);
		assert.match(room, /<header class="chat-head">/);
		const newRoom = clean(ssr.renderNewRoom());
		assert.doesNotMatch(newRoom, /share-btn|>Share<|head-end/);
	});
	// And in the source: RoomChat and NewRoom never mount it, Chat always does.
	assert.doesNotMatch(source("RoomChat.tsx"), /ShareMenu|share-menu/);
	assert.doesNotMatch(source("NewRoom.tsx"), /ShareMenu|share-menu/);
	assert.match(source("Chat.tsx"), /import \{ ShareTrigger \} from "\.\/ShareTrigger\.tsx"/);
	assert.match(source("Chat.tsx"), /<ShareTrigger\s+slug=\{slug\}/);
	assert.match(
		source("ShareTrigger.tsx"),
		/import\("\.\/ShareMenu\.tsx"\)\.then\(\(m\) => m\.ShareMenu\)/,
	);
});

// ───────────────────────────── the menu's own rules ─────────────────────────────

test("ShareMenu.tsx: the existing menu component, keyboard and Esc and outside-click, and a reread on open", () => {
	const menu = source("ShareMenu.tsx");
	// The app's menu (BotMenuPortal): roving focus, Esc/Tab close, outside click, scroll — nothing reinvented here.
	assert.match(menu, /<BotMenuPortal\s+label=\{(?:tr\()?SHARE_MENU_LABEL\)?\}/);
	assert.match(menu, /items=\{shareMenuItems\(share\)/);
	assert.match(menu, /onClose=\{onCloseMenu\}/);
	// Lazy: the state is read when the menu opens, never at mount (the menu is in every bot's header).
	assert.doesNotMatch(menu, /useEffect\(/);
	assert.match(menu, /setLoad\(\{ kind: "loading" \}\);\s*void refresh\(\);/);
	// After any share action the state is read again, and every card with it.
	assert.match(menu, /const share = await api\.deleteShare\(slug\);[\s\S]*?onChanged\(\);/);
	// No inline styles, no raw HTML, no model text.
	assert.doesNotMatch(menu, /style=\{|dangerouslySetInnerHTML|innerHTML/);
	assert.doesNotMatch(menu, /call\.args|call\.output/);
});

test("ShareMenu.tsx: the Share icon is a real glyph in icons.tsx, and the button is styled from tokens", () => {
	const icons = source("icons.tsx");
	assert.match(icons, /\| "share"/);
	assert.match(icons, /\tshare: "M8 10\.5V2/);
	assert.match(
		css,
		/\.share-btn \{[^}]*border: 1px solid var\(--line\);[^}]*border-radius: 999px;/,
	);
	// Share sits in the right-hand cell with the status words, so the pill keeps two equal side columns.
	assert.match(css, /\.head-end \{[^}]*grid-column: 3;[^}]*display: flex;/);
	// The side columns keep a floor for the button and the pill column shrinks (a long bot name once pushed Share off a phone).
	assert.match(
		css,
		/\.chat-head\.with-share \{[^}]*grid-template-columns: minmax\(96px, 1fr\) minmax\(0, auto\) minmax\(96px, 1fr\);/,
	);
	// The menu's two-line item: the label, then a quiet line under it.
	assert.match(css, /\.menu-hint \{[^}]*font-size: 12px;[^}]*color: var\(--ink-2\);/);
});

test("the committed statuses still read the server's own words (nothing new is invented)", () => {
	assert.equal(STATUS_TEXT.staged, "Staged");
	assert.equal(STATUS_TEXT.published, "Published");
	assert.equal(STATUS_TEXT.replaced, "Replaced by a newer draft");
});
