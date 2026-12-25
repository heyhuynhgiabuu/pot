// Connector & App Pack output scrubber (PR 1a): deterministically removes one-time codes (2FA/OTP), password-reset /
// magic-login links, and raw auth credentials/headers from untrusted app responses before they reach the model, a
// transcript, or a poll routine cursor. Preserves valid JSON structure and pagination tokens (`next_page_token`,
// `pageToken`, `cursor`) as well as ordinary 6-digit IDs (orders, invoices, timestamps, ZIP codes).

/** Replacement for a scrubbed one-time verification code / OTP. */
export const OTP_REDACTED = "[one-time code removed — check your email or app]";

/** Replacement for a scrubbed password-reset, magic-login, or email-verification URL. */
export const AUTH_LINK_REDACTED = "[auth link removed — check your email or app]";

/** Replacement for a scrubbed raw auth credential, session header, or token. */
export const AUTH_CREDENTIAL_REDACTED = "[auth credential removed]";

const MAX_JSON_DEPTH = 32;

const SENSITIVE_AUTH_HEADERS: ReadonlySet<string> = new Set([
	"set-cookie",
	"set-cookie2",
	"authorization",
	"proxy-authorization",
	"www-authenticate",
	"proxy-authenticate",
	"x-api-key",
	"x-auth-token",
	"x-csrf-token",
]);

const REDIRECT_PARAM_NAMES: ReadonlySet<string> = new Set([
	"url",
	"u",
	"target",
	"redirect",
	"redirect_uri",
	"next",
	"continue",
	"link",
	"dest",
	"destination",
	"r",
]);

const EXPLICIT_AUTH_PATH_RE =
	/(?:reset[-_]?password|password[-_]?reset|forgot[-_]?password|magic[-_]?link|login[-_]?link|auth\/(?:callback|verify|confirm|magic)|verify[-_]?email|confirm[-_]?email|email[-_]?verify|activate[-_]?account|signin\/email|login\/token|one[-_]?time|sso\/callback|oauth\/callback)/iu;

const GENERIC_AUTH_PATH_RE =
	/(?:^|\/)(?:reset|verify|confirm|magic|signin|sign-in|login|log-in|activate|recover)(?:\/|$)/iu;

const TOKEN_PARAM_NAMES: ReadonlySet<string> = new Set([
	"token",
	"code",
	"oobcode",
	"otp",
	"key",
	"secret",
	"sig",
	"signature",
	"hash",
	"ticket",
	"nonce",
	"auth",
	"jwt",
	"session",
	"challenge",
	"passcode",
	"t",
	"c",
]);

const EXPLICIT_ONE_TIME_PARAM_NAMES: ReadonlySet<string> = new Set([
	"oobcode",
	"reset_token",
	"recovery_token",
	"magic_token",
	"login_token",
	"auth_token",
	"verification_token",
	"verify_token",
	"confirmation_token",
	"otp_token",
	"one_time_token",
	"signin_token",
]);

const EXPLICIT_AUTH_MODE_VALUES: ReadonlySet<string> = new Set([
	"resetpassword",
	"signin",
	"verifyemail",
	"recoveremail",
]);

const URL_CANDIDATE_RE = /https?:\/\/[^\s<>'"`)\]]+/giu;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/u;

// Context-anchored OTP cues (English + Vietnamese with and without diacritics).
const OTP_CUE_RE =
	/(?:verification\s+code|security\s+code|confirmation\s+code|login\s+code|sign[- ]?in\s+code|auth(?:entication)?\s+code|one[- ]?time\s+(?:code|passcode|password|pin)|2fa\s+code|mfa\s+code|totp(?:\s+code)?|\bpasscode\b|\botp\b|recovery\s+code|backup\s+code|m[ãa]\s+x[áa]c\s+(?:th[ựư]c|minh|nh[ậa]n)|m[ãa]\s+[đd][ăa]ng\s+nh[ậa]p|m[ãa]\s+b[ảa]o\s+m[ậa]t|m[ãa]\s+otp|m[ãa]\s+d[ùu]ng\s+m[ộo]t\s+l[ầa]n|m[ãa]\s+kh[ôo]i\s+ph[ụu]c)/giu;

// Case-sensitive code token matched inside the bounded window after an OTP cue:
// prefixed (G-829104), grouped digits (482 910 / 482-910), plain 4-8 digits, or 6-8 uppercase alnum with a digit.
const OTP_CODE_RE =
	/(?<![A-Za-z0-9])(?:[A-Z]{1,3}-\d{4,8}|\d{3,4}[ -]\d{3,4}|\d{4,8}|(?=[A-Z0-9-]{6,9}(?![A-Za-z0-9]))(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,4}-?[A-Z0-9]{2,5})(?![A-Za-z0-9])/u;

const OTP_STANDALONE_LINE_RE =
	/^((?:\r?\n[ \t]*){1,2})([A-Z]{1,3}-\d{4,8}|\d{3,4}[ -]\d{3,4}|\d{4,8}|(?=[A-Z0-9-]{6,9}(?![A-Za-z0-9]))(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,4}-?[A-Z0-9]{2,5})([ \t]*(?=\r?\n|$))/u;

const PEM_BLOCK_RE =
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gu;

const BEARER_HEADER_RE = /(\bauthorization:\s*bearer\s+)[A-Za-z0-9._~+/=-]{20,}/giu;

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s:@/]+:[^\s:@/]+@/giu;

const EMBEDDED_CREDENTIAL_SHAPES: readonly RegExp[] = [
	/\bsk-[A-Za-z0-9_-]{16,}/gu,
	/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/gu,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/gu,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/gu,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu,
	/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
	/\bAIza[0-9A-Za-z_-]{35}\b/gu,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
];

const STRICT_OTP_KEY_RE =
	/^(?:otp|verification[-_]?code|security[-_]?code|confirmation[-_]?code|login[-_]?code|signin[-_]?code|auth[-_]?code|one[-_]?time[-_]?(?:code|passcode|password)|passcode|totp|mfa[-_]?code|2fa[-_]?code|ma[-_]?(?:xac[-_]?(?:thuc|minh|nhan)|otp|bao[-_]?mat|dang[-_]?nhap))$/iu;

const STRICT_CREDENTIAL_KEY_RE =
	/^(?:access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|api[-_]?key|session[-_]?id|password|passwd|cookie|set[-_]?cookie)$/iu;

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function hasLongTokenSegment(pathname: string): boolean {
	for (const seg of pathname.split("/")) {
		if (seg.length >= 16 && /[A-Za-z]/u.test(seg) && /\d/u.test(seg)) return true;
	}
	return false;
}

function inspectParams(params: URLSearchParams, checkGenericTokens: boolean): boolean {
	for (const [rawKey, rawVal] of params.entries()) {
		const key = rawKey.toLowerCase();
		const val = rawVal.trim();
		if (EXPLICIT_ONE_TIME_PARAM_NAMES.has(key) && val.length > 0) return true;
		if ((key === "mode" || key === "action") && EXPLICIT_AUTH_MODE_VALUES.has(val.toLowerCase())) {
			return true;
		}
		if (checkGenericTokens && TOKEN_PARAM_NAMES.has(key) && val.length >= 6) {
			return true;
		}
	}
	return false;
}

function isAuthUrlDirect(url: URL): boolean {
	const path = url.pathname;
	if (EXPLICIT_AUTH_PATH_RE.test(path)) return true;

	const genericPath = GENERIC_AUTH_PATH_RE.test(path);
	if (inspectParams(url.searchParams, genericPath)) return true;
	if (url.hash.includes("=")) {
		const hashQuery = url.hash.slice(1).replace(/^[/?#]+/u, "");
		if (inspectParams(new URLSearchParams(hashQuery), genericPath)) return true;
	}
	if (genericPath && hasLongTokenSegment(path)) return true;

	return false;
}

function isAuthUrl(rawUrl: string, depth = 0): boolean {
	const normalized = rawUrl.replace(/&amp;/giu, "&");
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	if (isAuthUrlDirect(parsed)) return true;
	if (depth >= 2) return false;

	for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
		if (!REDIRECT_PARAM_NAMES.has(rawKey.toLowerCase())) continue;
		const decoded = safeDecode(rawVal.trim());
		if (/^https?:\/\//iu.test(decoded) && isAuthUrl(decoded, depth + 1)) return true;
		const decodedTwice = safeDecode(decoded);
		if (
			decodedTwice !== decoded &&
			/^https?:\/\//iu.test(decodedTwice) &&
			isAuthUrl(decodedTwice, depth + 1)
		) {
			return true;
		}
	}
	return false;
}

function scrubAuthLinks(text: string): string {
	return text.replace(URL_CANDIDATE_RE, (match) => {
		const punctMatch = TRAILING_PUNCT_RE.exec(match);
		const trailing = punctMatch ? punctMatch[0] : "";
		const candidate = trailing ? match.slice(0, -trailing.length) : match;
		return isAuthUrl(candidate) ? `${AUTH_LINK_REDACTED}${trailing}` : match;
	});
}

function scrubOtps(text: string): string {
	OTP_CUE_RE.lastIndex = 0;
	let out = "";
	let cursor = 0;
	for (;;) {
		const cue = OTP_CUE_RE.exec(text);
		if (!cue) break;
		const cueEnd = cue.index + cue[0].length;
		if (cue.index < cursor) continue;

		// Inspect up to 60 non-newline chars on the same line after the cue.
		const nlOffset = text.indexOf("\n", cueEnd);
		const lineEnd = nlOffset === -1 ? text.length : nlOffset;
		const sameLineWindowEnd = Math.min(lineEnd, cueEnd + 60);
		const sameLineSlice = text.slice(cueEnd, sameLineWindowEnd);
		const sameMatch = OTP_CODE_RE.exec(sameLineSlice);
		if (sameMatch && sameMatch.index !== undefined) {
			const codeStart = cueEnd + sameMatch.index;
			const codeEnd = codeStart + sameMatch[0].length;
			out += text.slice(cursor, codeStart) + OTP_REDACTED;
			cursor = codeEnd;
			OTP_CUE_RE.lastIndex = codeEnd;
			continue;
		}

		// Otherwise check if the cue ends a short line followed by 1-2 newlines and a standalone code line.
		if (nlOffset !== -1 && lineEnd - cueEnd <= 40) {
			const afterLine = text.slice(lineEnd, lineEnd + 40);
			const multiMatch = OTP_STANDALONE_LINE_RE.exec(afterLine);
			if (multiMatch?.[1] !== undefined && multiMatch[2] !== undefined) {
				const codeStart = lineEnd + multiMatch[1].length;
				const codeEnd = codeStart + multiMatch[2].length;
				out += text.slice(cursor, codeStart) + OTP_REDACTED;
				cursor = codeEnd;
				OTP_CUE_RE.lastIndex = codeEnd;
				continue;
			}
		}

		// Finally check code-before-cue on the same line (e.g. "G-829104 is your Google verification code",
		// "482 910 là mã xác thực của bạn"), bounded to 32 chars and disallowing clause-breaking punctuation.
		const prevNl = text.lastIndexOf("\n", cue.index - 1);
		const lineStart = prevNl === -1 ? 0 : prevNl + 1;
		const beforeStart = Math.max(cursor, lineStart, cue.index - 32);
		const beforeSlice = text.slice(beforeStart, cue.index);
		let lastBefore: RegExpExecArray | null = null;
		const globalCodeRe = new RegExp(OTP_CODE_RE.source, "gu");
		for (;;) {
			const m = globalCodeRe.exec(beforeSlice);
			if (!m) break;
			lastBefore = m;
		}
		if (lastBefore && lastBefore.index !== undefined) {
			const between = beforeSlice.slice(lastBefore.index + lastBefore[0].length);
			if (!/[.!?;—–]/u.test(between)) {
				const codeStart = beforeStart + lastBefore.index;
				const codeEnd = codeStart + lastBefore[0].length;
				out += text.slice(cursor, codeStart) + OTP_REDACTED;
				cursor = codeEnd;
				OTP_CUE_RE.lastIndex = cueEnd;
			}
		}
	}
	return cursor === 0 ? text : out + text.slice(cursor);
}

function scrubEmbeddedCredentials(text: string): string {
	let out = text
		.replace(PEM_BLOCK_RE, AUTH_CREDENTIAL_REDACTED)
		.replace(BEARER_HEADER_RE, `$1${AUTH_CREDENTIAL_REDACTED}`)
		.replace(URL_USERINFO_RE, `$1${AUTH_CREDENTIAL_REDACTED}@`);
	for (const shape of EMBEDDED_CREDENTIAL_SHAPES) {
		out = out.replace(shape, AUTH_CREDENTIAL_REDACTED);
	}
	return out;
}

/**
 * Scrub password-reset/magic-login links, context-anchored 2FA/OTP codes (EN + VI), and embedded raw auth credentials
 * from untrusted connector/app text while preserving ordinary IDs, timestamps, normal URLs, and pagination tokens.
 */
export function scrubAuthText(text: string): string {
	if (text === "") return text;
	return scrubEmbeddedCredentials(scrubOtps(scrubAuthLinks(text)));
}

/**
 * Scrub sensitive auth response headers (`Set-Cookie`, `Authorization`, `X-API-Key`, etc.) and run `scrubAuthText` on
 * remaining header values so non-auth headers stay usable unless they embed auth links or credentials.
 */
export function scrubAuthHeaders(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const lower = key.toLowerCase();
		out[key] = SENSITIVE_AUTH_HEADERS.has(lower) ? AUTH_CREDENTIAL_REDACTED : scrubAuthText(value);
	}
	return out;
}

function isOtpJsonValue(value: unknown): boolean {
	if (typeof value === "number") {
		return Number.isInteger(value) && value >= 1000 && value <= 99_999_999;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		return (
			/^\d{3,4}[ -]\d{3,4}$/u.test(trimmed) ||
			(trimmed.length >= 4 && trimmed.length <= 12 && !/\s/u.test(trimmed))
		);
	}
	return false;
}

/**
 * Recursively scrub a parsed JSON value (cycle-safe, depth-bounded) without corrupting JSON structure or pagination
 * fields (`next_page_token`, `pageToken`, `cursor`). Returns `{ value, changed }` so callers can avoid re-serializing
 * unchanged payloads.
 */
export function scrubAuthJson(value: unknown): { value: unknown; changed: boolean } {
	let changed = false;
	const active = new Set<object>();

	const walk = (node: unknown, depth: number): unknown => {
		if (depth > MAX_JSON_DEPTH) return node;
		if (typeof node === "string") {
			const cleaned = scrubAuthText(node);
			if (cleaned !== node) changed = true;
			return cleaned;
		}
		if (node === null || typeof node !== "object") return node;
		if (active.has(node)) return node;
		active.add(node);
		try {
			if (Array.isArray(node)) {
				let arrayChanged = false;
				const next = node.map((item) => {
					const walked = walk(item, depth + 1);
					if (walked !== item) arrayChanged = true;
					return walked;
				});
				return arrayChanged ? next : node;
			}
			let objChanged = false;
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
				if (STRICT_OTP_KEY_RE.test(key) && isOtpJsonValue(item)) {
					out[key] = OTP_REDACTED;
					changed = true;
					objChanged = true;
					continue;
				}
				if (STRICT_CREDENTIAL_KEY_RE.test(key) && typeof item === "string" && item.trim() !== "") {
					out[key] = AUTH_CREDENTIAL_REDACTED;
					changed = true;
					objChanged = true;
					continue;
				}
				const walked = walk(item, depth + 1);
				if (walked !== item) objChanged = true;
				out[key] = walked;
			}
			return objChanged ? out : node;
		} finally {
			active.delete(node);
		}
	};

	const cleaned = walk(value, 0);
	return { value: cleaned, changed };
}
