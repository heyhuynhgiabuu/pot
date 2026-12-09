// New-bot form logic (docs/design.md §12), pure: the address (slug) derived from the name; name and role rules.

const SLUG_MAX = 32;

/** Longest bot name the form accepts (mirrors nuphos; the server's `MAX_NAME_CHARS` is the same number, test-checked). */
export const NAME_MAX = 120;

/**
 * Addresses no bot may take: the primary bot's ("pi") and the `/bot` subcommands. A copy of `PRIMARY_SLUG` +
 * `RESERVED_SLUGS` in src/core/bots.ts (the browser bundle must not import server code; a test keeps them equal).
 */
export const RESERVED_ADDRESSES: readonly string[] = ["pi", "new", "hosts", "delete", "rename"];

/** "Research Scout!" → "research-scout"; a lowercase letter first, then letters/digits/-, ≤ 32 chars; "" if nothing usable. */
export function slugFromName(name: string): string {
	let slug = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (slug === "") return "";
	if (!/^[a-z]/.test(slug)) slug = `bot-${slug}`;
	return slug.slice(0, SLUG_MAX).replace(/-+$/, "");
}

/** Websites typed into an add field: split at spaces, commas and newlines; trimmed, lowercased, deduped, no empties. */
export function parseSites(input: string): string[] {
	const out: string[] = [];
	for (const part of input.split(/[\s,]+/)) {
		const site = part.trim().toLowerCase();
		if (site && !out.includes(site)) out.push(site);
	}
	return out;
}

/** A website as a chip label: `*` is "Any website". */
export function siteLabel(site: string): string {
	return site === "*" ? "Any website" : site;
}

/** True when `name` (trimmed, any case) is the display name of one of `names`. */
export function nameTaken(name: string, names: readonly string[]): boolean {
	const wanted = name.trim().toLowerCase();
	return wanted !== "" && names.some((other) => other.trim().toLowerCase() === wanted);
}

/** The refusal shown for a name another bot already has. */
export const NAME_TAKEN = "Another bot already uses this name.";

/** What is wrong with a bot name (New bot, Rename), in plain words; undefined when it is fine. `others` = the other bots' shown names. */
export function nameProblem(name: string, others: readonly string[]): string | undefined {
	const trimmed = name.trim();
	if (trimmed === "") return "Give it a name.";
	if (trimmed.length > NAME_MAX) return `Use at most ${NAME_MAX} characters.`;
	if (nameTaken(trimmed, others)) return NAME_TAKEN;
	return undefined;
}

/** Longest "What it does" text the form accepts (the server's `MAX_ROLE_CHARS` is the same number, test-checked). */
export const ROLE_MAX = 4000;

/** What is wrong with a bot's "What it does" text (About), in plain words; undefined when it is fine. */
export function roleProblem(role: string): string | undefined {
	const trimmed = role.trim();
	if (trimmed === "") return "Say what it does.";
	if (trimmed.length > ROLE_MAX) return `Use at most ${ROLE_MAX} characters.`;
	return undefined;
}
