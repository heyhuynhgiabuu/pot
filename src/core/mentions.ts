// `@name` mentions in a room message (milestone G, docs/group-chat-design.md §3.1): the server is the single parser; the
// result is stored on the log entry as `to`, so history never re-parses.

/** A room member as the parser needs it: the slug and the name the UI shows. */
export type MentionTarget = { slug: string; name: string };

/**
 * `text` folded for matching: lower case, without accents (Vietnamese included: "Đ" is "d"). The same algorithm as the
 * palette's `fold` (web/src/palette.ts): that file lives in the browser bundle (`web/tsconfig.json` includes only
 * `web/src`), so it is reimplemented here, and a test pins the two to the same outputs.
 */
export function fold(text: string): string {
	return text
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/đ/g, "d");
}

/** Characters before an `@` that still count as a mention start (whitespace is checked separately). */
const OPENERS = new Set(["(", ",", ";"]);

/** A mention may be followed by whitespace, the end, or punctuation other than `-` and `_` (those belong to names/slugs). */
function endsMention(char: string | undefined): boolean {
	if (char === undefined) return true;
	if (char === "-" || char === "_" || char === "@") return false;
	return /[\s\p{P}]/u.test(char);
}

/** The text with fenced blocks and inline code spans blanked (same length), so an `@name` inside code is plain text. */
function maskCode(text: string): string {
	const blank = (match: string) => match.replace(/[^\n]/g, " ");
	return text
		.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, blank) // fenced block, open until the end when unclosed
		.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, blank); // inline span of one or more backticks
}

/**
 * Members `text` addresses with `@`, as slugs in order of first appearance, each once. A mention is `@` at the start,
 * after whitespace or after `( , ;`, then a member's slug or display name (longest match first, because names may hold
 * spaces; case- and accent-insensitive), ending at the end of text, whitespace or punctuation. Non-members, `a@b.com`
 * and anything in a code span or fence are plain text.
 */
export function parseMentions(text: string, members: readonly MentionTarget[]): string[] {
	const names: { folded: string; slug: string }[] = [];
	for (const member of members) {
		const shown = member.name.trim() || member.slug.charAt(0).toUpperCase() + member.slug.slice(1);
		for (const label of new Set([shown, member.slug]))
			names.push({ folded: fold(label), slug: member.slug });
	}
	names.sort((a, b) => b.folded.length - a.folded.length);

	const scan = maskCode(text);
	const found: string[] = [];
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
			if (!found.includes(name.slug)) found.push(name.slug);
			break;
		}
	}
	return found;
}
