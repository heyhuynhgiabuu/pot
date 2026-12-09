// `@name` in a room message, browser side (milestone G1; docs/group-chat-design.md §3.1, §7), pure. The server is the single
// parser (src/core/mentions.ts `parseMentions`: it decides who answers); this file only draws — a chip with the member's avatar
// wherever a message names one, with or without the `@` (`chipRanges`) — and drives the composer's `@` picker. The browser bundle cannot import src/, so the rule is
// written out again here and test/web/rooms-ui.test.ts runs both over one fixture table (`mentionedSlugs` must equal
// `parseMentions`). `fold` is the palette's, which the server's own test already pins to its copy.
import { fold } from "./palette.ts";
import type { RoomMember } from "./rooms.ts";

/** Characters before an `@` that still count as a mention start (whitespace is checked separately). */
const OPENERS = new Set(["(", ",", ";"]);

/** A mention may be followed by whitespace, the end, or punctuation other than `-` and `_` (those belong to names). */
function endsMention(char: string | undefined): boolean {
	if (char === undefined) return true;
	if (char === "-" || char === "_" || char === "@") return false;
	return /[\s\p{P}]/u.test(char);
}

/** The text with fenced blocks and inline code spans blanked (same length): an `@name` inside code is plain text. */
function maskCode(text: string): string {
	const blank = (match: string) => match.replace(/[^\n]/g, " ");
	return text
		.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, blank)
		.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, blank);
}

/** One mention found in a text: `start` (the `@`) up to `end` (exclusive), in UTF-16 units, and the member it names. */
export type MentionRange = { start: number; end: number; slug: string };

/**
 * Every mention of a member in `text`, in order of appearance (the same one may appear again): `@` at the start, after
 * whitespace or after `( , ;`, then a member's address or name (longest first; case and accents do not matter), ending at
 * the end of the text, whitespace or punctuation. Non-members, `a@b.com` and anything in code are plain text.
 */
export function mentionRanges(text: string, members: readonly RoomMember[]): MentionRange[] {
	const names: { folded: string; slug: string }[] = [];
	for (const member of members) {
		const shown = member.name.trim() || member.slug.charAt(0).toUpperCase() + member.slug.slice(1);
		for (const label of new Set([shown, member.slug]))
			names.push({ folded: fold(label), slug: member.slug });
	}
	names.sort((a, b) => b.folded.length - a.folded.length);

	const scan = maskCode(text);
	const found: MentionRange[] = [];
	for (let at = scan.indexOf("@"); at >= 0; at = scan.indexOf("@", at + 1)) {
		const before = at > 0 ? scan.charAt(at - 1) : "";
		if (before !== "" && !/\s/u.test(before) && !OPENERS.has(before)) continue;
		// Fold code point by code point so every folded character knows where it ends in the original text.
		const rest = Array.from(scan.slice(at + 1));
		let folded = "";
		const ends: number[] = []; // folded index → index (in `rest`) just after its source code point
		for (let i = 0; i < rest.length && folded.length < 130; i++) {
			const piece = fold(rest[i] as string);
			for (let k = 0; k < piece.length; k++) ends.push(i + 1);
			folded += piece;
		}
		for (const name of names) {
			if (name.folded === "" || !folded.startsWith(name.folded)) continue;
			const end = ends[name.folded.length - 1] as number;
			if (!endsMention(rest[end])) continue;
			const length = rest.slice(0, end).join("").length;
			found.push({ start: at, end: at + 1 + length, slug: name.slug });
			break;
		}
	}
	return found;
}

/** The members `text` addresses, as addresses in order of first appearance, each once: what the server will answer with. */
export function mentionedSlugs(text: string, members: readonly RoomMember[]): string[] {
	const slugs: string[] = [];
	for (const range of mentionRanges(text, members))
		if (!slugs.includes(range.slug)) slugs.push(range.slug);
	return slugs;
}

/** A piece of a message: plain text, or a mention chip (`slug` set). */
export type TextPart = { text: string; slug?: string };

/** A character that makes the name after it part of a longer word, address or `a@b.com`: no bare name starts there. */
const WORD_BEFORE = /[\p{L}\p{N}\p{M}_@-]/u;

/**
 * What a room message draws as chips (display only; who answers is `mentionedSlugs`, the server's rule). Every place a
 * member is named gets one: `@` + a member's address or name (exactly the rule of `mentionRanges`) and, new here, a
 * member's bare display name as a whole word ("Scout" in "Scout said", not "scouts", "Scout-2", "a@scout.com"). Case and
 * accents do not matter; code (fenced or inline) is plain text. The longest name wins; ranges never overlap.
 */
export function chipRanges(text: string, members: readonly RoomMember[]): MentionRange[] {
	const at: { folded: string; slug: string }[] = [];
	const bare: { folded: string; slug: string }[] = [];
	for (const member of members) {
		const shown = member.name.trim() || member.slug.charAt(0).toUpperCase() + member.slug.slice(1);
		for (const label of new Set([shown, member.slug])) {
			const folded = fold(label);
			if (folded === "") continue;
			at.push({ folded, slug: member.slug });
			if (label === shown) bare.push({ folded, slug: member.slug });
		}
	}
	if (at.length === 0) return [];
	at.sort((a, b) => b.folded.length - a.folded.length);
	bare.sort((a, b) => b.folded.length - a.folded.length);

	// Fold code point by code point, so every folded character knows which source code points it came from.
	const chars = Array.from(maskCode(text));
	const offsets: number[] = []; // code point index → UTF-16 offset in `text`
	const foldedAt: number[] = []; // code point index → folded index where its folding starts
	const cutAt = new Map<number, number>(); // folded index → index of the first code point after it
	let folded = "";
	let offset = 0;
	for (let i = 0; i < chars.length; i++) {
		offsets.push(offset);
		foldedAt.push(folded.length);
		cutAt.set(folded.length, i);
		offset += (chars[i] as string).length;
		folded += fold(chars[i] as string);
	}
	offsets.push(offset);
	foldedAt.push(folded.length);
	cutAt.set(folded.length, chars.length);

	const found: MentionRange[] = [];
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i] as string;
		const before = i > 0 ? (chars[i - 1] as string) : "";
		const isAt = char === "@";
		if (isAt && before !== "" && !/\s/u.test(before) && !OPENERS.has(before)) continue;
		if (!isAt && WORD_BEFORE.test(before)) continue;
		const from = isAt ? (foldedAt[i + 1] as number) : (foldedAt[i] as number);
		for (const name of isAt ? at : bare) {
			if (!folded.startsWith(name.folded, from)) continue;
			const end = cutAt.get(from + name.folded.length);
			if (end === undefined || !endsMention(chars[end])) continue;
			found.push({ start: offsets[i] as number, end: offsets[end] as number, slug: name.slug });
			i = end - 1;
			break;
		}
	}
	return found;
}

/** `text` cut into plain pieces and mention chips (`chipRanges`), in order; the pieces put back together are exactly `text`. */
export function splitMentions(text: string, members: readonly RoomMember[]): TextPart[] {
	const parts: TextPart[] = [];
	let from = 0;
	for (const range of chipRanges(text, members)) {
		if (range.start < from) continue;
		if (range.start > from) parts.push({ text: text.slice(from, range.start) });
		parts.push({ text: text.slice(range.start, range.end), slug: range.slug });
		from = range.end;
	}
	if (from < text.length) parts.push({ text: text.slice(from) });
	return parts;
}

// ───────────────────────────── the composer's `@` picker ─────────────────────────────

/** The longest name the picker looks back over (names are at most 120 characters; a longer query is not a name). */
const QUERY_MAX = 60;

/**
 * Is the caret inside a mention being typed? The nearest `@` before the caret, at the start or after whitespace or `( , ;`,
 * with no line break between: `start` is where the `@` is and `query` what follows it up to the caret. Undefined otherwise.
 */
export function mentionQuery(
	text: string,
	caret: number,
): { start: number; query: string } | undefined {
	const at = text.lastIndexOf("@", caret - 1);
	if (at < 0 || caret - at - 1 > QUERY_MAX) return undefined;
	const before = at > 0 ? text.charAt(at - 1) : "";
	if (before !== "" && !/\s/u.test(before) && !OPENERS.has(before)) return undefined;
	const query = text.slice(at + 1, caret);
	if (query.includes("\n")) return undefined;
	return { start: at, query };
}

/** The members whose name or address starts with what was typed after the `@` (accents and case ignored), in room order. */
export function mentionMatches(members: readonly RoomMember[], query: string): RoomMember[] {
	const needle = fold(query);
	return members.filter(
		(member) => fold(member.name).startsWith(needle) || fold(member.slug).startsWith(needle),
	);
}

/** `text` with the half-typed mention (from `start` to `caret`) replaced by "@Name " and where the caret goes after it. */
export function insertMention(
	text: string,
	start: number,
	caret: number,
	name: string,
): { text: string; caret: number } {
	const inserted = `@${name} `;
	return {
		text: text.slice(0, start) + inserted + text.slice(caret),
		caret: start + inserted.length,
	};
}
