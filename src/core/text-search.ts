// Shared Vietnamese-aware text normalization, tokenization, and snippet extraction for chat recall and message search.

const DEFAULT_SNIPPET_CHARS = 160;
const DEFAULT_SNIPPET_CONTEXT = 40;
const DEFAULT_MAX_TERMS = 16;

/** Lowercase, width-folded, accent-stripped search form: `tieng` finds `tiếng`, `ĐẠI` finds `dai`. */
export function normalizeSearchText(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.replace(/đ/gu, "d");
}

/** The normalized projection of `text` plus, per normalized character, the original UTF-16 index it came from. */
export function projectSearchText(text: string): { norm: string; starts: number[] } {
	let norm = "";
	const starts: number[] = [];
	let at = 0;
	for (const ch of text) {
		const part = normalizeSearchText(ch);
		norm += part;
		for (let i = 0; i < part.length; i++) starts.push(at);
		at += ch.length;
	}
	return { norm, starts };
}

/** Split `query` into unique normalized letter/number tokens (safe for quoted FTS5 prefix queries). */
export function tokenizeSearchQuery(query: string, maxTerms = DEFAULT_MAX_TERMS): string[] {
	const seen = new Set<string>();
	const terms: string[] = [];
	for (const part of normalizeSearchText(query).split(/[^\p{L}\p{N}]+/gu)) {
		if (part === "" || seen.has(part)) continue;
		seen.add(part);
		terms.push(part);
		if (terms.length >= maxTerms) break;
	}
	return terms;
}

/** Text around the earliest query-term match, whitespace-collapsed, clipped with `[…]` markers when cut. */
export function buildSearchSnippet(
	text: string,
	terms: readonly string[],
	options: { maxChars?: number; contextChars?: number } = {},
): string {
	const maxChars = options.maxChars ?? DEFAULT_SNIPPET_CHARS;
	const contextChars = options.contextChars ?? DEFAULT_SNIPPET_CONTEXT;
	const flat = text.replace(/\s+/gu, " ").trim();
	const { norm, starts } = projectSearchText(flat);
	let at = -1;
	for (const term of terms) {
		const found = norm.indexOf(term);
		if (found >= 0 && (at < 0 || found < at)) at = found;
	}
	const from = at < 0 ? 0 : (starts[at] ?? 0);
	const start = Math.max(0, from - contextChars);
	let cut = flat.slice(start, start + maxChars);
	if (start > 0) cut = `[…] ${cut}`;
	if (start + maxChars < flat.length) cut = `${cut} […]`;
	return cut;
}
