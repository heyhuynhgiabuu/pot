// Plain-English tool-name formatter for Connect apps and Bot Settings: turns raw MCP/REST identifiers (snake_case,
// kebab-case, camelCase, dotted/slashed names) into everyday readable labels for non-technical users while keeping
// the underlying `tool.name` untouched for API payloads and permission records.
import type { ConnectorToolInfo } from "./api.ts";

const LEADING_VERBS: Readonly<Record<string, string>> = {
	fetch: "get",
	query: "search",
	upsert: "save",
	patch: "update",
	exec: "run",
	execute: "run",
	del: "delete",
	rm: "delete",
	ls: "list",
};

const WORD_REPLACEMENTS: Readonly<Record<string, string>> = {
	metadata: "details",
	params: "options",
	config: "settings",
	doc: "document",
	docs: "documents",
	repo: "repository",
	repos: "repositories",
	pr: "pull request",
	prs: "pull requests",
	auth: "sign-in",
	self: "your account",
	url: "link",
	urls: "links",
};

const ACRONYMS: Readonly<Record<string, string>> = {
	id: "ID",
	ids: "IDs",
	api: "API",
	pdf: "PDF",
	csv: "CSV",
	html: "HTML",
	json: "JSON",
	ai: "AI",
	rsvp: "RSVP",
	cc: "CC",
	bcc: "BCC",
	oauth: "OAuth",
};

function isCodeIdentifier(text: string): boolean {
	if (/\s/.test(text)) return false;
	if (/^[a-z0-9]+(?:[_.:/-][a-z0-9]+)+$/i.test(text)) return true;
	if (/^[a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*$/.test(text)) return true;
	return false;
}

function splitTokens(raw: string): string[] {
	return raw
		.replace(/[_.:/-]+/g, " ")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.trim()
		.split(/\s+/)
		.filter((token) => token.length > 0);
}

function stripAppPrefix(tokens: string[], appPrefix: string | undefined): string[] {
	if (!appPrefix) return tokens;
	const prefix = splitTokens(appPrefix.replace(/^app-/, "")).map((token) => token.toLowerCase());
	if (prefix.length === 0 || tokens.length < prefix.length + 2) return tokens;
	for (let i = 0; i < prefix.length; i += 1) {
		if (tokens[i]?.toLowerCase() !== prefix[i]) return tokens;
	}
	return tokens.slice(prefix.length);
}

/** Convert a raw tool identifier (e.g. `get_values`, `notion-query-data-sources`, `fetchOrderById`) into plain English. */
export function humanizeToolName(name: string, appPrefix?: string): string {
	const rawTokens = splitTokens(name);
	if (rawTokens.length === 0) return name.trim() || name;
	const tokens = stripAppPrefix(rawTokens, appPrefix);
	const words: string[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const lower = (tokens[i] as string).toLowerCase();
		if (i === 0 && Object.hasOwn(LEADING_VERBS, lower)) {
			words.push(LEADING_VERBS[lower] as string);
			continue;
		}
		if (Object.hasOwn(WORD_REPLACEMENTS, lower)) {
			words.push(WORD_REPLACEMENTS[lower] as string);
			continue;
		}
		if (Object.hasOwn(ACRONYMS, lower)) {
			words.push(ACRONYMS[lower] as string);
			continue;
		}
		words.push(lower);
	}
	const phrase = words.join(" ");
	return phrase.length > 0 ? phrase.charAt(0).toUpperCase() + phrase.slice(1) : name;
}

/**
 * What a tool is called on screen: its server-provided title when it is already human prose, else a plain-English
 * conversion of its identifier. Rendered as text only (never markup).
 */
export function shownToolName(
	tool: Pick<ConnectorToolInfo, "name" | "title">,
	appPrefix?: string,
): string {
	const title = tool.title?.trim();
	if (title !== undefined && title !== "") {
		return isCodeIdentifier(title) ? humanizeToolName(title, appPrefix) : title;
	}
	return humanizeToolName(tool.name, appPrefix);
}
