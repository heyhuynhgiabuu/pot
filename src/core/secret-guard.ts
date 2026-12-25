// P0-8: does a piece of text look like a secret? One detector, two callers: the `memory` tool refuses to save such a
// note (memory.ts addNote) and a template export drops such a note (share-template.ts draftTemplate).
//
// Detected: card numbers (13-19 digits, spaces/dashes allowed, passing Luhn), private key blocks, well-known key/token
// shapes (sk-, ghp_, xox, AKIA, ...), "password / mật khẩu: <value>", "… password is <value>", "Authorization: Bearer
// <token>", credentials in URLs (scheme://user:pw@host), "api key/token is <token>", and long high-entropy strings.
//
// A password value must look like a credential: one token (no spaces), at least 6 characters, and not an obvious
// non-value ("none", "n/a", "not set"). Bare "pass" is not a key ("prefers pass: window seat" is a fact), a qualifier
// like "password manager" names a tool, not a value, and "the password is saved in the vault" stays fine. Dash-joined
// slugs split at the dashes, and pure hex runs up to 64 characters (commit hashes) are not "high-entropy".
//
// DECISION (owner): phone numbers and addresses are NOT blocked. They are facts about the user that the user may want the
// bot to remember. Dates, order ids and other digit runs under 13 digits are not flagged either.
// This is a heuristic guard against accidents, not a guarantee: the prompt rule stays.

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/u;

const KEY_SHAPES: readonly RegExp[] = [
	/\bsk-[A-Za-z0-9_-]{16,}/u, // OpenAI / Anthropic style
	/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/u, // Stripe
	/\bgh[pousr]_[A-Za-z0-9]{20,}/u, // GitHub
	/\bgithub_pat_[A-Za-z0-9_]{20,}/u,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/u, // Slack
	/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u, // AWS access key id
	/\bAIza[0-9A-Za-z_-]{35}\b/u, // Google API key
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u, // JWT
];

// Values that are facts, not credentials; anything shorter than 6 characters fails the value rule anyway.
const NOT_VALUES = "saved|stored|set|unset|none|n/?a|not set|in the vault|đã lưu";

// "password: x", "gmail password = x", "mật khẩu: x". A colon or "=" is required, and the value must look like a
// credential: one token, ≥6 characters, not an obvious non-value. A qualifier may sit between key and separator
// ("gmail password: x") unless it names a thing, not a secret ("password manager: 1Password"). Bare "pass" is not a
// key, so "prefers pass: window seat" passes.
const PASSWORD = new RegExp(
	`(?<![\\p{L}])(?:password|passwd|passcode|m[ậa]t kh[ẩa]u|mat khau)` +
		`(?:\\s+(?!(?:manager|hint|policy|prompt|rule)\\b)[^\\s:=]+){0,2}\\s*[:=]\\s*` +
		`(?!(?:${NOT_VALUES})\\b)\\S{6,}`,
	"iu",
);

// "the wifi password is hunter2", "mật khẩu của google là abc123456" — natural phrasing, no separator. Same value rule,
// plus the predicate words that turn the sentence into a fact ("the password is saved in the vault").
const PASSWORD_IS = new RegExp(
	`(?<![\\p{L}])(?:password|passwd|passcode|m[ậa]t kh[ẩa]u|mat khau)(?:\\s+[^\\s:=>]+){0,2}\\s+(?:is|là)\\s+` +
		`(?!(?:${NOT_VALUES}|required|needed|optional|unknown|missing|expired|hashed|encrypted|correct|wrong|weak|strong)\\b)\\S{6,}`,
	"iu",
);

// "Authorization: Bearer <20+ chars>".
const BEARER = /authorization:\s*bearer\s+[A-Za-z0-9._~+/=-]{20,}/iu;

// Credentials in a URL: "postgres://user:pw@host/db".
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:@/]+:[^\s:@/]+@/iu;

// "api key is <16+ letters/digits>", "token=abcd1234efgh5678". Short tokens are not flagged (too many false hits).
const KEY_IS =
	/\b(?:api[\s_-]?(?:key|token)|(?:access|auth)[\s_-]?token|token)\s*(?:is|:|=)\s*[A-Za-z0-9]{16,}/iu;

function luhn(digits: string): boolean {
	let sum = 0;
	let double = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let n = digits.charCodeAt(i) - 48;
		if (double) {
			n *= 2;
			if (n > 9) n -= 9;
		}
		sum += n;
		double = !double;
	}
	return sum % 10 === 0;
}

function hasCardNumber(text: string): boolean {
	for (const match of text.matchAll(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/gu)) {
		const digits = match[0].replace(/[ -]/gu, "");
		if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
	}
	return false;
}

function entropy(token: string): number {
	const counts = new Map<string, number>();
	for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
	let bits = 0;
	for (const n of counts.values()) bits -= (n / token.length) * Math.log2(n / token.length);
	return bits;
}

function hasHighEntropyToken(text: string): boolean {
	const withoutUrls = text.replace(/\bhttps?:\/\/\S+/giu, " ");
	// No `-` in the class: a dash-joined slug ("some-long-directory-name-2024-final") is many short words, not one
	// token (UUIDs fall out the same way). A pure hex run up to 64 characters is a commit hash, not a secret.
	for (const match of withoutUrls.matchAll(/[A-Za-z0-9_+=]{32,}/gu)) {
		const token = match[0];
		if (token.length <= 64 && /^[0-9a-f]+$/iu.test(token)) continue;
		if (/[A-Za-z]/u.test(token) && /\d/u.test(token) && entropy(token) >= 3.5) return true;
	}
	return false;
}

/** What kind of secret `text` looks like, or undefined when it does not look like one. */
export function looksLikeSecret(text: string): string | undefined {
	if (PRIVATE_KEY.test(text)) return "a private key";
	if (KEY_SHAPES.some((shape) => shape.test(text))) return "an API key or token";
	if (BEARER.test(text)) return "an API key or token";
	if (KEY_IS.test(text)) return "an API key or token";
	if (URL_CREDENTIALS.test(text)) return "a password";
	if (PASSWORD.test(text)) return "a password";
	if (PASSWORD_IS.test(text)) return "a password";
	if (hasCardNumber(text)) return "a card number";
	if (hasHighEntropyToken(text)) return "a key or token";
	return undefined;
}

function safeDecodeComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/**
 * Whether a URL's hostname labels, path, query, or fragment carry a secret or high-entropy token.
 * `looksLikeSecret` strips `https?://\S+` inside `hasHighEntropyToken` so normal URLs in prose do not trigger,
 * so this helper inspects hostname labels, decoded path segments, query values, and fragment directly without the scheme prefix.
 */
export function urlLooksSensitive(rawUrl: string, parsed?: URL): string | undefined {
	const direct = looksLikeSecret(rawUrl);
	if (direct !== undefined) return direct;
	let url: URL;
	try {
		url = parsed ?? new URL(rawUrl);
	} catch {
		return undefined;
	}
	for (const label of url.hostname.split(".")) {
		if (!label) continue;
		const hit = looksLikeSecret(label);
		if (hit !== undefined) return hit;
	}
	const decodedPath = safeDecodeComponent(url.pathname);
	const pathHit = looksLikeSecret(decodedPath);
	if (pathHit !== undefined) return pathHit;
	for (const segment of url.pathname.split("/")) {
		if (!segment) continue;
		const hit = looksLikeSecret(safeDecodeComponent(segment));
		if (hit !== undefined) return hit;
	}
	if (url.search) {
		const searchHit = looksLikeSecret(safeDecodeComponent(url.search));
		if (searchHit !== undefined) return searchHit;
		for (const [key, value] of url.searchParams.entries()) {
			const pairHit = looksLikeSecret(`${key}=${value}`);
			if (pairHit !== undefined) return pairHit;
			const valHit = looksLikeSecret(value);
			if (valHit !== undefined) return valHit;
		}
	}
	if (url.hash.length > 1) {
		const hashHit = looksLikeSecret(safeDecodeComponent(url.hash.slice(1)));
		if (hashHit !== undefined) return hashHit;
	}
	return undefined;
}

/** Maximum normal web_search query length before requiring explicit owner approval. */
export const MAX_AUTO_SEARCH_QUERY_CHARS = 200;

/**
 * Whether a `web_search` query looks like an exfiltration payload (excessive length, embedded secret/token,
 * URL with query string or token, long percent-encoded payload, or long encoded run).
 */
export function isSuspiciousSearchQuery(query: string): string | undefined {
	if (query.length > MAX_AUTO_SEARCH_QUERY_CHARS) {
		return `query is longer than ${MAX_AUTO_SEARCH_QUERY_CHARS} characters`;
	}
	const secret = looksLikeSecret(query);
	if (secret !== undefined) return `query looks like it contains ${secret}`;
	for (const match of query.matchAll(/\bhttps?:\/\/\S+/giu)) {
		const raw = match[0];
		if (raw.includes("?") || urlLooksSensitive(raw) !== undefined) {
			return "query contains a URL with a query string or token";
		}
	}
	if (/(?:%[0-9a-f]{2}){4,}/iu.test(query)) {
		return "query contains a long percent-encoded payload";
	}
	for (const match of query.matchAll(/(?<![A-Za-z0-9])[A-Za-z0-9+/=_-]{48,}(?![A-Za-z0-9])/gu)) {
		const token = match[0];
		if (/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/iu.test(token)) continue;
		if (/^[0-9a-f]{1,64}$/iu.test(token)) continue;
		if (
			/^[0-9a-f]{65,}$/iu.test(token) ||
			(/[A-Za-z]/u.test(token) && /\d/u.test(token) && entropy(token) >= 3.5)
		) {
			return "query contains a long encoded token";
		}
	}
	return undefined;
}

/**
 * Check tool-call arguments for secrets: inspects every string leaf alone, every `${key}: ${value}` pair for primitive
 * leaves recursively across objects and arrays, and falls back to the serialized JSON string.
 */
export function argsLookLikeSecret(value: unknown): string | undefined {
	const seen = new Set<object>();
	const visit = (node: unknown, key?: string): string | undefined => {
		if (typeof node === "string") {
			const direct = looksLikeSecret(node);
			if (direct !== undefined) return direct;
			if (key !== undefined) return looksLikeSecret(`${key}: ${node}`);
			return undefined;
		}
		if (typeof node === "number" || typeof node === "boolean") {
			const direct = looksLikeSecret(String(node));
			if (direct !== undefined) return direct;
			if (key !== undefined) return looksLikeSecret(`${key}: ${String(node)}`);
			return undefined;
		}
		if (node === null || typeof node !== "object") return undefined;
		if (seen.has(node)) return undefined;
		seen.add(node);
		try {
			if (Array.isArray(node)) {
				for (const item of node) {
					const hit = visit(item, key);
					if (hit !== undefined) return hit;
				}
				return undefined;
			}
			for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
				if (v === undefined) continue;
				const keyHit = looksLikeSecret(k);
				if (keyHit !== undefined) return keyHit;
				const hit = visit(v, k);
				if (hit !== undefined) return hit;
			}
			return undefined;
		} finally {
			seen.delete(node);
		}
	};
	const leafHit = visit(value);
	if (leafHit !== undefined) return leafHit;
	try {
		const json = JSON.stringify(value);
		return json === undefined ? undefined : looksLikeSecret(json);
	} catch {
		return undefined;
	}
}

/** Return a copy of `value` with any secret-looking object key or primitive leaf replaced by `"[redacted]"`. */
export function redactSecretArgs(value: unknown): unknown {
	const seen = new Set<object>();
	const redact = (node: unknown, key?: string): unknown => {
		if (typeof node === "string") {
			if (
				looksLikeSecret(node) !== undefined ||
				(key !== undefined && looksLikeSecret(`${key}: ${node}`) !== undefined)
			)
				return "[redacted]";
			return node;
		}
		if (typeof node === "number" || typeof node === "boolean") {
			if (
				looksLikeSecret(String(node)) !== undefined ||
				(key !== undefined && looksLikeSecret(`${key}: ${String(node)}`) !== undefined)
			)
				return "[redacted]";
			return node;
		}
		if (node === null || typeof node !== "object") return node;
		if (seen.has(node)) return "[redacted]";
		seen.add(node);
		try {
			if (Array.isArray(node)) return node.map((item) => redact(item, key));
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
				if (v === undefined) continue;
				const keyRedacted = looksLikeSecret(k) !== undefined;
				let outKey = keyRedacted ? "[redacted]" : k;
				if (keyRedacted && outKey in out) {
					let n = 2;
					while (`[redacted ${n}]` in out) n += 1;
					outKey = `[redacted ${n}]`;
				}
				out[outKey] = redact(v, k);
			}
			return out;
		} finally {
			seen.delete(node);
		}
	};
	return redact(value);
}

/** The refusal the bot reads when a note is blocked. */
export const SECRET_REFUSAL =
	"rejected: that note looks like a secret (%KIND%). Never store passwords, card numbers, keys or tokens in memory. " +
	'Tell the user to save it in Settings → Vault, and save only a note like "X is saved in the vault" (no value).';
