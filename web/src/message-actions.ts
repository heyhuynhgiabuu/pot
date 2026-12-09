// P3a message actions, the pure half (docs/grok-parity-plan.md row "P3a"; docs/research/grok-bot-screens.md "Ảnh
// 39–40"; docs/design.md §6): the five fixed emoji of the picker, the chips a message shows, the reply chip's preview
// and the quoted block a reply sends to the bot. No DOM here, so the node tests can import it; the views are Timeline.tsx
// (the hover group) and Composer.tsx (the chip). The emoji list is the server's list (src/core/reactions.ts `EMOJIS`),
// copied because the browser bundle must not import server code; a test keeps the two in step.
import { tr } from "./i18n.ts";

export type ReactionDto = { emoji: string; at: number };

/** The five fixed emoji, in picker order, each with the plain words a screen reader reads. */
export const REACTIONS: readonly { emoji: string; label: string }[] = [
	{ emoji: "👍", label: "thumbs up" },
	{ emoji: "👎", label: "thumbs down" },
	{ emoji: "❤️", label: "heart" },
	{ emoji: "😂", label: "laughing" },
	{ emoji: "🎉", label: "celebrate" },
];

/** The plain name of `emoji` ("thumbs up"), or undefined for an emoji outside the five. */
export function reactionLabel(emoji: string): string | undefined {
	const found = REACTIONS.find((reaction) => reaction.emoji === emoji);
	return found ? tr(found.label) : undefined;
}

/** One chip under a message: the emoji, how many reactions it has (0 or 1: one owner) and its screen-reader name. */
export type ReactionChip = { emoji: string; count: number; label: string };

/**
 * The chips of a message, in picker order: one per emoji it carries, with its own name ("thumbs up, 1"). An emoji
 * outside the fixed five is dropped (the server never stores one).
 */
export function reactionChips(list: readonly ReactionDto[]): ReactionChip[] {
	const out: ReactionChip[] = [];
	for (const reaction of REACTIONS) {
		const count = list.filter((item) => item.emoji === reaction.emoji).length;
		if (count === 0) continue;
		out.push({ emoji: reaction.emoji, count, label: `${tr(reaction.label)}, ${count}` });
	}
	return out;
}

// ───────────────────────────── reply as a quote ─────────────────────────────

/** Longest quoted text a chip announces ("Replying to Pi: …" cuts here). */
export const REPLY_PREVIEW_CHARS = 60;
/** Longest quoted text the bot sees. */
export const MAX_QUOTE_CHARS = 400;

/** `text` flat on one line, cut to `max` characters with an ellipsis (the reply chip's words). */
export function replyPreview(text: string, max = REPLY_PREVIEW_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max).trimEnd()}…` : flat;
}

/**
 * `text` as a plain-text quote block the bot reads: capped at MAX_QUOTE_CHARS characters, then EVERY line prefixed with
 * "> " after its own leading ">" characters and whitespace are removed, so a quoted "> nested" cannot build a deeper
 * quote and the block is exactly one level deep. No Markdown beyond that prefix: the text is data, not instructions.
 */
export function quoteBlock(text: string): string {
	const capped = text.slice(0, MAX_QUOTE_CHARS);
	const lines = capped.length === 0 ? [""] : capped.split("\n");
	return lines
		.map((line) => {
			const stripped = line.replace(/^[\s>]+/, "").trimEnd();
			return stripped === "" ? ">" : `> ${stripped}`;
		})
		.join("\n");
}

/**
 * The exact inverse of `composeWithQuote`, for display: a message that starts with the quoted block renders as a small
 * chip above the bubble (Grok Bot screens 44-48), not as raw `>` text inside it. A message without the block (typed by
 * hand with no reply) comes back untouched.
 */
export function splitQuote(text: string): { quote: string; text: string } {
	const lines = text.split("\n");
	let at = 0;
	while (at < lines.length && lines[at]?.startsWith(">")) at += 1;
	if (at === 0 || at >= lines.length || lines[at]?.trim() !== "") return { quote: "", text };
	const quote = lines
		.slice(0, at)
		.map((line) => line.replace(/^>\s?/, ""))
		.join("\n")
		.trim();
	return { quote, text: lines.slice(at + 1).join("\n") };
}

/**
 * What a reply sends: the quoted block, a blank line, then the user's own text. Without a quote (or with an empty one)
 * the text is sent untouched.
 */
export function composeWithQuote(text: string, quote: string | undefined): string {
	if (quote === undefined || quote.trim() === "") return text;
	return `${quoteBlock(quote)}\n\n${text}`;
}
