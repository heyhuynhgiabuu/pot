// Pure URL sanitization, deduplication, and host display helpers for grounded assistant web sources (PR 4).

/** One external web source pill attached to an assistant reply. */
export type WebSourceDto = { url: string; title?: string };

/** Maximum number of source pills attached to one assistant entry. */
export const MAX_ENTRY_SOURCES = 8;

const MAX_SOURCE_TITLE_CHARS = 160;
const SPACE_RE = /\s+/g;
const MONOGRAM_CHAR_RE = /[\p{L}\p{N}]/u;

function stripControlToSpace(input: string): string {
	let out = "";
	for (let i = 0; i < input.length; i++) {
		const code = input.charCodeAt(i);
		out += code < 0x20 || code === 0x7f ? " " : input[i];
	}
	return out;
}

/** Normalize and validate an external http/https URL without embedded credentials; otherwise undefined. */
export function sanitizeWebSourceUrl(raw: string): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") return undefined;
		return parsed.toString();
	} catch {
		return undefined;
	}
}

/** Collapse whitespace and control characters in a source title and clip to a safe display length. */
export function sanitizeSourceTitle(raw?: string): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = stripControlToSpace(raw).replace(SPACE_RE, " ").trim();
	if (!clean) return undefined;
	return clean.length > MAX_SOURCE_TITLE_CHARS
		? `${clean.slice(0, MAX_SOURCE_TITLE_CHARS - 1).trimEnd()}…`
		: clean;
}

/** Sanitize, deduplicate by canonical URL, and cap a list of candidate web sources. */
export function normalizeWebSources(
	candidates: readonly { url: string; title?: string }[],
	max = MAX_ENTRY_SOURCES,
): WebSourceDto[] {
	const limit = Math.max(0, max);
	if (limit === 0) return [];
	const byUrl = new Map<string, WebSourceDto>();
	for (const candidate of candidates) {
		if (!candidate || typeof candidate.url !== "string") continue;
		const url = sanitizeWebSourceUrl(candidate.url);
		if (!url) continue;
		const rawTitle = sanitizeSourceTitle(candidate.title);
		const title =
			rawTitle && rawTitle !== url && rawTitle !== candidate.url.trim() ? rawTitle : undefined;
		const existing = byUrl.get(url);
		if (existing) {
			if (!existing.title && title) existing.title = title;
			continue;
		}
		if (byUrl.size >= limit) continue;
		byUrl.set(url, title ? { url, title } : { url });
	}
	return [...byUrl.values()];
}

/** Lowercase display hostname for an external http/https URL without leading `www.`. */
export function sourceHost(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
	} catch {
		return "";
	}
}

/** Single uppercase badge glyph derived from a source hostname (never an external favicon). */
export function sourceMonogram(host: string): string {
	const match = MONOGRAM_CHAR_RE.exec(host.trim());
	return match ? match[0].toUpperCase() : "W";
}

/** Deterministic 0..7 palette slot for a source domain (FNV-1a). */
export function sourceTone(host: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < host.length; i++) {
		hash ^= host.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % 8;
}
