// Login validation shared by the owner API and the browser's CSV preview (Vault V3).
//
// Lives in `src/shared/` (code shared by the server and the browser bundle): this module must import nothing outside
// `src/shared/` and nothing from `node:*` — `npm run check` enforces both.

/** Most websites one login may name. */
export const MAX_WEBSITES = 10;
/** Most characters of a password or secret value. */
export const MAX_VALUE_CHARS = 4096;
/** Most characters of a username, a name or a website. */
export const MAX_FIELD_CHARS = 256;
/** Most characters of an item's hints. */
export const MAX_HINTS_CHARS = 500;
/** At most this many selected logins may be saved in one import. */
export const MAX_IMPORT_LOGINS = 2000;
/** The maximum size of a JSON import request. */
export const VAULT_IMPORT_BODY_LIMIT = 8 * 1024 * 1024;

/** An owner input the Vault refuses. Messages must never contain submitted data. */
export class VaultInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VaultInputError";
	}
}

/** A login as the owner submits it (omitting the password on edit retains it). */
export type LoginInput = {
	websites: unknown;
	username?: unknown;
	password?: unknown;
	hints?: unknown;
};

/** Login fields ready for storage, with canonical hosts and the original password. */
export type LoginDraft = { websites: string[]; username: string; password: string; hints: string };

/** Normalize a login and reject bad input without quoting it. */
export function cleanLogin(input: LoginInput, keepPassword?: string): LoginDraft {
	if (!Array.isArray(input.websites) || input.websites.length === 0)
		throw new VaultInputError("a login needs at least one website");
	if (input.websites.length > MAX_WEBSITES)
		throw new VaultInputError(`a login names at most ${MAX_WEBSITES} websites`);
	const websites = [...new Set(input.websites.map(websiteHost))];
	const username = cleanText(input.username, "the username");
	const hints = cleanText(input.hints, "the hints", MAX_HINTS_CHARS);
	const password =
		keepPassword !== undefined && (input.password === undefined || input.password === "")
			? keepPassword
			: cleanValue(input.password, "the password");
	return { websites, username, password, hints };
}

/** Normalize a website to the lowercase host. Reject embedded whitespace, controls and credentials. */
export function websiteHost(raw: unknown): string {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (text === "") throw new VaultInputError("a website cannot be empty");
	if (text.length > MAX_FIELD_CHARS)
		throw new VaultInputError(`a website is at most ${MAX_FIELD_CHARS} characters`);
	if (/[\s\p{Cc}]/u.test(text))
		throw new VaultInputError("a website must not contain spaces or control characters");
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
	} catch {
		throw new VaultInputError("not a website");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new VaultInputError("not a website");
	if (url.username !== "" || url.password !== "")
		throw new VaultInputError("a website must not contain a name or password");
	const host = url.hostname.toLowerCase().replace(/\.+$/, "");
	if (host === "" || !host.includes(".")) throw new VaultInputError("not a website");
	return host;
}

/** Trim a bounded text field while allowing it to be omitted. */
export function cleanText(value: unknown, what: string, limit = MAX_FIELD_CHARS): string {
	if (value === undefined) return "";
	if (typeof value !== "string") throw new VaultInputError(`${what} must be text`);
	const text = value.trim();
	if (text.length > limit) throw new VaultInputError(`${what} is at most ${limit} characters`);
	return text;
}

/** Validate a password or secret without changing its bytes. */
export function cleanValue(value: unknown, what: string): string {
	if (typeof value !== "string" || value.trim() === "")
		throw new VaultInputError(`${what} cannot be empty`);
	if (value.length > MAX_VALUE_CHARS)
		throw new VaultInputError(`${what} is at most ${MAX_VALUE_CHARS} characters`);
	return value;
}

/** The deduplication keys for a login: exact normalized host and case-sensitive username. */
export function loginKeys(login: Pick<LoginDraft, "websites" | "username">): string[] {
	return login.websites.map((host) => loginKey(host, login.username));
}

/** Keep the hosts whose host/username pairs do not already have a login. */
export function newLoginWebsites(
	login: Pick<LoginDraft, "websites" | "username">,
	known: ReadonlySet<string>,
): string[] {
	return login.websites.filter((host) => !known.has(loginKey(host, login.username)));
}

function loginKey(host: string, username: string): string {
	return JSON.stringify([host, username]);
}
