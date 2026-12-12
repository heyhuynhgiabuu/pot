// P3a message hover actions, the web side: the pure half (web/src/message-actions.ts: the five fixed emoji, the chips,
// the reply preview and the quoted block), what the views render (the group's three buttons with plain words for a
// screen reader, the reaction chips, the reply chip above the composer), and the rules Node cannot exercise without a
// DOM (the picker's five emoji, Esc/focus return, the ⋯ menu's items, the reveal CSS) as source text.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { EMOJIS as SERVER_EMOJIS } from "../../src/core/reactions.ts";
import {
	composeWithQuote,
	MAX_QUOTE_CHARS,
	quoteBlock,
	REACTIONS,
	reactionChips,
	reactionLabel,
	replyPreview,
	splitQuote,
} from "../../web/src/message-actions.ts";
import { applyReactions, type EntryDto, emptyChat } from "../../web/src/state.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");

// ───────────────────────────── pure: emoji, chips ─────────────────────────────

test("message actions: the browser's five emoji are the server's, in the same order, each with plain words", () => {
	assert.deepEqual(
		REACTIONS.map((reaction) => reaction.emoji),
		[...SERVER_EMOJIS],
		"the picker cannot drift from the emoji the server stores",
	);
	assert.deepEqual(
		REACTIONS.map((reaction) => reaction.label),
		["thumbs up", "thumbs down", "heart", "laughing", "celebrate"],
	);
	assert.equal(reactionLabel("🎉"), "celebrate");
	assert.equal(reactionLabel("😀"), undefined);
});

test("message actions: a message's chips are one per emoji with a count and the words a screen reader reads", () => {
	const chips = reactionChips([
		{ emoji: "👍", at: 1 },
		{ emoji: "❤️", at: 2 },
	]);
	assert.deepEqual(chips, [
		{ emoji: "👍", count: 1, label: "thumbs up, 1" },
		{ emoji: "❤️", count: 1, label: "heart, 1" },
	]);
	assert.deepEqual(reactionChips([]), [], "no reactions, no chips");
	assert.deepEqual(
		reactionChips([{ emoji: "😀", at: 1 }]),
		[],
		"an emoji outside the five never becomes a chip",
	);
});

// ───────────────────────────── pure: the reply quote ─────────────────────────────

test("message actions: the reply chip's preview is one line, cut with an ellipsis", () => {
	assert.equal(replyPreview("hello\n  there"), "hello there");
	const long = "x".repeat(100);
	assert.equal(replyPreview(long), `${"x".repeat(60)}…`);
	assert.equal(replyPreview(long).length, 61);
});

test("message actions: the quoted block prefixes every line, strips a leading '>' so it never nests, and is capped", () => {
	assert.equal(quoteBlock("one line"), "> one line");
	assert.equal(quoteBlock("first\nsecond"), "> first\n> second");
	assert.equal(
		quoteBlock("> already quoted\n>> deeper"),
		"> already quoted\n> deeper",
		"leading '>' characters are removed: the block is always one level deep",
	);
	assert.equal(quoteBlock("  indented"), "> indented");
	assert.equal(quoteBlock("a\n\nb"), "> a\n>\n> b", "a blank line stays inside the quote");
	const long = "y".repeat(MAX_QUOTE_CHARS + 100);
	assert.equal(quoteBlock(long), `> ${"y".repeat(MAX_QUOTE_CHARS)}`, "capped at 400 characters");
});

test("message actions: a reply sends the quoted block, a blank line, then the user's text; without a quote nothing changes", () => {
	assert.equal(composeWithQuote("my answer", "their text"), "> their text\n\nmy answer");
	assert.equal(
		composeWithQuote("my answer", undefined),
		"my answer",
		"no chip, the text is sent as typed",
	);
	assert.equal(composeWithQuote("my answer", "   "), "my answer", "an empty quote is no quote");
	assert.ok(
		composeWithQuote("new", "quoted").startsWith("> quoted\n\n"),
		"the payload starts with the quoted block before the new text",
	);
});

// ───────────────────────────── the reaction state reducer ─────────────────────────────

test("message actions: the reply of PUT …/reactions lands on the timeline (and an empty list clears the field)", () => {
	const entries: EntryDto[] = [
		{ id: 1, kind: "user", text: "hi", at: 1 },
		{ id: 2, kind: "assistant", text: "hello", toolCalls: [], at: 2 },
		{ id: 3, kind: "tool", callId: "c", name: "bash", ok: true, text: "x" },
	];
	const chat = { ...emptyChat(), entries };
	/** The reactions of message 2 (undefined when the entry carries none). */
	const reactionsOf = (list: readonly EntryDto[]): unknown => {
		const entry = list.find((item) => item.id === 2);
		return entry?.kind === "assistant" ? entry.reactions : undefined;
	};
	const reacted = applyReactions(chat, 2, [{ emoji: "👍", at: 5 }]);
	assert.deepEqual(reactionsOf(reacted.entries), [{ emoji: "👍", at: 5 }]);
	const back = applyReactions(reacted, 2, []);
	assert.equal(reactionsOf(back.entries), undefined, "toggling off leaves no empty list behind");
});

// ───────────────────────────── what the views render ─────────────────────────────

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { Composer } from "./web/src/Composer.tsx";
import { MessageActions, ReactionChips } from "./web/src/Timeline.tsx";

const noop = () => {};
export function renderActions(reactions) {
	return renderToString(createElement(MessageActions, { id: 42, text: "the answer", kind: "bot", what: "this answer", reactions, onReact: noop, onReply: noop }));
}
export function renderUserActions() {
	return renderToString(createElement(MessageActions, { id: 7, text: "my words", kind: "user", what: "this message", reactions: [], onReact: noop, onReply: noop }));
}
export function renderChips(reactions) {
	return renderToString(createElement(ReactionChips, { reactions, onReact: noop }));
}
export function renderComposer(extra) {
	return renderToString(createElement(Composer, {
		slug: "pi", botName: "Pi", busy: false, text: "", onText: noop,
		inputRef: { current: null }, onUnauthorized: noop, onOpenSites: noop, onQuote: noop,
		...extra,
	}));
}
`;

type Ssr = {
	renderActions(reactions: { emoji: string; at: number }[]): string;
	renderUserActions(): string;
	renderChips(reactions: { emoji: string; at: number }[]): string;
	renderComposer(extra: Record<string, unknown>): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-actions-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: entry,
				resolveDir: root,
				loader: "ts",
				sourcefile: "actions-entry.ts",
			},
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

const clean = (html: string) => html.replaceAll("<!-- -->", "");

test("SSR: hovering or focusing any message reveals three buttons — react, reply, more — each with plain words", async () => {
	await withSsr((ssr) => {
		const bot = clean(ssr.renderActions([]));
		assert.match(bot, /<div class="msg-actions bot">/);
		assert.equal([...bot.matchAll(/class="msg-action"/g)].length, 3, "three buttons");
		assert.match(bot, /<span class="sr-only">React to this answer<\/span>/);
		assert.match(bot, /<span class="sr-only">Reply<\/span>/);
		assert.match(bot, /<span class="sr-only">More actions<\/span>/);
		// Both panels are menu buttons; neither is open yet.
		assert.equal([...bot.matchAll(/aria-haspopup="menu" aria-expanded="false"/g)].length, 2);
		assert.doesNotMatch(bot, /role="menu"/, "nothing is open on the first render");

		const user = clean(ssr.renderUserActions());
		assert.match(user, /<div class="msg-actions user">/);
		assert.match(user, /<span class="sr-only">React to this message<\/span>/);
	});
});

test("SSR: 👍 on an answer shows the chip '👍 1', with the count in its screen-reader name", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderChips([{ emoji: "👍", at: 5 }]));
		assert.match(html, /<div class="reaction-chips">/);
		assert.match(
			html,
			/<button type="button" class="reaction-chip" aria-label="thumbs up, 1" aria-pressed="true">.*👍.*<span class="chip-count" aria-hidden="true">1<\/span>/s,
		);
		assert.doesNotMatch(clean(ssr.renderChips([])), /reaction-chips/, "no reactions, no row");
	});
});

test("SSR: the reply chip above the composer names who is quoted and previews the text; × cancels it", async () => {
	await withSsr((ssr) => {
		const quoted = clean(
			ssr.renderComposer({
				quote: { id: 3, text: "Here is a long answer that keeps going and going", from: "Pi" },
			}),
		);
		assert.match(quoted, /<div class="quote-chip">/);
		assert.match(
			quoted,
			/<span class="quote-text">Replying to Pi: Here is a long answer that keeps going and going<\/span>/,
		);
		assert.match(quoted, /<span class="sr-only">Cancel reply<\/span>/);
		// The field still says what it always said: the chip changes nothing about the composer's keys.
		assert.match(quoted, /<textarea[^>]*aria-label="Message to Pi"/);

		const own = clean(ssr.renderComposer({ quote: { id: 4, text: "my own words" } }));
		assert.match(own, /Replying to You: my own words/, "the user's own message quotes as 'You'");
		assert.doesNotMatch(clean(ssr.renderComposer({})), /quote-chip/, "no reply, no chip");
	});
});

test("SSR: the reply chip carries the quoted bot's 20px avatar, and no avatar when the user quotes themselves", async () => {
	await withSsr((ssr) => {
		// A bot-quoted message (`ReplyTarget.from` = the bot's slug, as a quote of another bot's question carries it).
		const bot = clean(
			ssr.renderComposer({ quote: { id: 3, text: "Two articles about Hue", from: "scout" } }),
		);
		assert.match(bot, /<div class="quote-chip">.*?class="avatar s20 av-\d" aria-hidden="true"/s);
		assert.match(
			bot,
			/<span class="quote-text">Replying to scout: Two articles about Hue<\/span>/,
			"the name still names the bot in words",
		);

		// The owner's own message: no avatar, just the disc-free chip.
		const own = clean(ssr.renderComposer({ quote: { id: 4, text: "my own words" } }));
		assert.doesNotMatch(own, /class="avatar/, "no avatar for the user's own message");
		assert.match(own, /Replying to You: my own words/);
	});
});

test("the composer sends the quoted block, and Esc or × cancels the chip without touching Enter", () => {
	const composer = source("Composer.tsx");
	// The payload is the quote plus the typed text (the pure builder), and the guard sees the same text.
	assert.match(composer, /composeWithQuote\(typed, quote\?\.text\)/);
	assert.match(
		composer,
		/guardSlash\(typed, botName\)/,
		"the slash guard reads the typed text, so a quote never hides a command from it",
	);
	// Esc drops the chip and nothing else: the Enter rule below it is unchanged (Shift+Enter breaks the line).
	assert.match(
		composer,
		/if \(event\.key === "Escape" && quote\) \{\s*event\.preventDefault\(\);\s*onQuote\(undefined\);\s*return;/,
	);
	// Which Enter sends is the per-browser choice of slice K (its own tests are in test/web/send-key.test.ts).
	assert.match(composer, /shouldSend\(/);
	// × cancels and puts the caret back in the field.
	assert.match(composer, /<span className="sr-only">(?:\{tr\(")?Cancel reply(?:"\)\})?<\/span>/);
	assert.match(composer, /onQuote\(undefined\);\s*inputRef\.current\?\.focus\(\)/);
	// A sent reply clears the chip; the chat focuses the field when a reply starts.
	assert.match(composer, /onText\(""\);\s*onQuote\(undefined\)/);
	assert.match(source("Chat.tsx"), /setQuote\(target\);\s*input\.current\?\.focus\(\)/);
});

// ───────────────────────────── the picker, the menu, the rules (source) ─────────────────────────────

test("the reaction picker offers exactly the five fixed emoji, with plain aria names, and no custom-emoji button", () => {
	const menu = source("MessageMenu.tsx");
	assert.match(menu, /export function ReactionPickerPortal/);
	assert.match(menu, /\{REACTIONS\.map\(\(reaction\) =>/);
	assert.match(menu, /role="menuitemradio"/);
	assert.match(menu, /aria-checked=\{on\}/);
	assert.match(menu, /aria-label=\{(?:tr\()?reaction\.label\)?\}/);
	assert.doesNotMatch(
		menu,
		/addEmoji|EmojiPicker|customEmoji|"\+"\s*\)/,
		"the custom-emoji picker is deferred",
	);
	// Esc closes and returns the focus; outside clicks close without stealing it.
	assert.match(menu, /event\.key === "Escape" \|\| event\.key === "Tab"/);
	assert.match(menu, /onClose\(true\)/);
	assert.match(menu, /document\.addEventListener\("pointerdown", outside, true\)/);
	assert.match(menu, /close\.current\(false\)/);
	// Placed in a portal on <body>, through CSS custom properties — never an inline style.
	assert.match(menu, /createPortal\(/);
	assert.match(menu, /setProperty\("--menu-x"/);
	assert.doesNotMatch(menu, /style=\{/);
});

test("the ⋯ menu offers Copy and Copy message ID (the entry id, not a request id), and copies like the code block does", () => {
	const menu = source("MessageMenu.tsx");
	assert.match(menu, /label: "Copy" \}/);
	assert.match(menu, /label: "Copy message ID" \}/);
	assert.match(
		menu,
		/navigator\.clipboard\.writeText\(text\)/,
		"the same clipboard call as Code.tsx",
	);
	// The id it copies is the DTO's `id` (a decimal), not a submission request id: Timeline passes String(id).
	assert.match(source("Timeline.tsx"), /copy\((?:tr\()?"Message ID"\)?, String\(id\)\)/);
	assert.match(
		source("Timeline.tsx"),
		/if \(action === "copy"\) copy\((?:tr\()?"Message"\)?, text\)/,
	);
});

test("the bot stream carries reactions like GET /messages does (a refresh keeps the chips: the first frame overwrites the list)", () => {
	const app = readFileSync(path.join(root, "src/web/app.ts"), "utf8");
	const streamRoute = app.slice(
		// The route table's source text (`new RegExp(`^/api/bots/${SLUG}/stream$`)`), not an interpolation.
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal route pattern in src/web/app.ts
		app.indexOf("bots/${SLUG}/stream"),
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal route pattern in src/web/app.ts
		app.indexOf("rooms/${SLUG}/stream"),
	);
	assert.match(
		streamRoute,
		/toDtos: async \(entries(?:, contextEntries = entries)?\) =>/,
		"the stream maps its own DTOs",
	);
	assert.match(streamRoute, /readReactionMap\(/, "the map includes the owner's reactions");
	assert.match(streamRoute, /record\.conversationId,/);
});

test("the timeline no longer has the turn-foot copy button or duplicate bottom footer (Copy lives in the ⋯ menu; duration lives in the top fold)", () => {
	const timeline = source("Timeline.tsx");
	assert.doesNotMatch(timeline, /CopyButton/);
	assert.doesNotMatch(timeline, /Copy answer/);
	assert.doesNotMatch(css, /\.turn-foot\b/);
	// The live status row keeps its fixed height.
	assert.match(css, /\.status-row \{[^}]*height: 28px;/);
	assert.match(timeline, /formatDuration\(turn\.durationMs\)/);
});

test("css: the group floats outside the message, is revealed on hover and keyboard focus, and is always shown on touch", () => {
	assert.match(css, /\.msg-actions \{[^}]*position: absolute;[^}]*opacity: 0;/);
	// Hidden, the group is not in the way either; revealed, it takes clicks again.
	assert.match(css, /\.msg-actions \{[^}]*pointer-events: none;/);
	assert.match(
		css,
		/\.msg-actions:focus-within,\s*\.msg:hover \.msg-actions,\s*\.msg:focus-within \.msg-actions \{\s*opacity: 1;\s*pointer-events: auto;/,
	);
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 1023px\) \{[^@]*?\.msg-actions \{\s*position: static;\s*margin: 0;\s*opacity: 1;/s,
	);
	assert.match(css, /\.msg-actions \{[^}]*transition: opacity 120ms var\(--ease\);/);
	// No inline styles or raw HTML anywhere in the new views.
	for (const name of [
		"Timeline.tsx",
		"Composer.tsx",
		"MessageMenu.tsx",
		"Chat.tsx",
		"useChatApprovals.ts",
		"useChatAvatar.ts",
		"useComposeFill.ts",
		"useChatScroll.ts",
	]) {
		const text = source(name);
		assert.doesNotMatch(text, /dangerouslySetInnerHTML|innerHTML|outerHTML/, name);
		assert.doesNotMatch(text, /style=\{/, name);
	}
});

test("message actions: the sent quote splits back apart for display (chip above the bubble, plain text inside)", () => {
	const sent = composeWithQuote("còn giờ?", "Bây giờ là 8:15 sáng.");
	const split = splitQuote(sent);
	assert.equal(split.quote, "Bây giờ là 8:15 sáng.");
	assert.equal(split.text, "còn giờ?");
	// Round-trip: composing again from the split parts is byte-identical.
	assert.equal(composeWithQuote(split.text, split.quote), sent);
	// A plain message (no reply) is untouched.
	assert.deepEqual(splitQuote("just a question"), { quote: "", text: "just a question" });
	// A leading ">" line with no text after the block (a quote-only message) still shows only the chip's words.
	const only = splitQuote(composeWithQuote("", "only a quote"));
	assert.equal(only.quote, "only a quote");
	// Strips the ">" even on the bare ">" line a blank quoted line becomes.
	const multiline = splitQuote(composeWithQuote("go on", "first\n\nsecond"));
	assert.equal(multiline.quote, "first\n\nsecond");
	assert.equal(multiline.text, "go on");
});
