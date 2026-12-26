// Outbound sensitive PII & payment detector (PR 1b): catches personal identity, contact, home/street address, bank
// account, card CVV, and money-transfer payloads before they leave the host via connector tools or browser typing.
// Kept separate from `secret-guard.ts` so owner-approved phone numbers and addresses remain allowed in `memory`.

/** A built-in outbound sensitivity match (safe static category, never raw matched text). */
export type OutboundSensitiveHit = {
	kind: "outbound-pii" | "outbound-money";
	category: string;
};

const MAX_WALK_DEPTH = 32;

const CVV_KEY_RE =
	/^(?:cvv|cvc|card[-_ ]?cid|card[-_ ]?security[-_ ]?code|ma[-_ ]?bao[-_ ]?mat)$/iu;
const CVV_TEXT_RE =
	/(?<![A-Za-z0-9])(?:cvv|cvc|card\s+security\s+code|m[ãa]\s+b[ảa]o\s+m[ậa]t\s+th[ẻe])\s*(?:[:=#]|is|l[àa])?\s*\d{3,4}(?!\d)/iu;

const NATIONAL_ID_KEY_RE =
	/^(?:cccd|cmnd|ssn|national[-_ ]?id|identity[-_ ]?(?:number|no|card)|id[-_ ]?number|so[-_ ]?cccd|so[-_ ]?cmnd)$/iu;
const NATIONAL_ID_CUE_RE =
	/(?<![\p{L}\d])(?:cccd|cmnd|c[ăa]n\s+c[ướu][ớo]c|ch[ứu]ng\s+minh|ssn|social\s+security|national\s+id)(?![\p{L}\d])/giu;
const NATIONAL_ID_VALUE_RE = /(?<!\d)(?:\d{3}-\d{2}-\d{4}|\d{9}|\d{12})(?!\d)/u;

const PASSPORT_KEY_RE =
	/^(?:passport|passport[-_ ]?(?:no|number)|ho[-_ ]?chieu|so[-_ ]?ho[-_ ]?chieu)$/iu;
const PASSPORT_CUE_RE = /(?<![\p{L}\d])(?:passport|h[ộo]\s+chi[ếe]u)(?![\p{L}\d])/giu;
const PASSPORT_VALUE_RE =
	/(?<![A-Za-z0-9])(?:[A-Z]\d{7,8}|(?=[A-Z0-9]{7,9}(?![A-Za-z0-9]))(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{7,9})(?![A-Za-z0-9])/u;

const BANK_KEY_RE =
	/^(?:stk|so[-_ ]?tk|so[-_ ]?tai[-_ ]?khoan|bank[-_ ]?account|account[-_ ]?number|iban|routing[-_ ]?number)$/iu;
const BANK_CUE_RE =
	/(?<![\p{L}\d])(?:s[ốo]\s+t[àa]i\s+kho[ảa]n|so\s+tk|stk|bank\s+account|account\s+(?:no|number)|routing\s+number)(?![\p{L}\d])/giu;
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/gu;
const BANK_DIGITS_RE = /(?<!\d)\d(?:[ -]?\d){7,17}(?!\d)/u;

const PHONE_KEY_RE = /^(?:phone|mobile|tel|telephone|sdt|so[-_ ]?dien[-_ ]?thoai|hotline)$/iu;
const PHONE_CUE_RE =
	/(?<![\p{L}\d])(?:phone|mobile|call\s+me|s[đd]t|s[ốo]\s+[đd]i[ệe]n\s+tho[ạa]i)(?![\p{L}\d])/giu;
const VN_MOBILE_RE =
	/(?<!\d)(?:\+84[\s.-]?|0)(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])(?:[\s.-]?\d{3}[\s.-]?\d{4}|\d[\s.-]?\d{3}[\s.-]?\d{3})(?!\d)/u;
const E164_PHONE_RE =
	/(?<!\d)\+[1-9]\d{0,2}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\d)/u;
const GENERAL_PHONE_DIGITS_RE = /(?<!\d)(?:\+?\d[\s.-]?){9,12}\d(?!\d)/u;

const ADDRESS_KEY_RE =
	/^(?:address|home[-_ ]?address|street[-_ ]?address|shipping[-_ ]?address|billing[-_ ]?address|dia[-_ ]?chi)$/iu;
const ADDRESS_CUE_RE =
	/(?:home\s+address|street\s+address|shipping\s+address|billing\s+address|my\s+address\s+is|[đd][ịi]a\s+ch[ỉi]\s+(?:nh[àa]|giao\s+h[àa]ng|c[ủu]a\s+t[ôo]i)?\s*(?:[:=]|l[àa]))/giu;
const ADDRESS_MARKER_RE =
	/(?:\d|\b(?:st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|apt|suite|ward|district)\b|(?:[đd][ưừu][ờo]ng|ng[õo]|h[ẻe]m|ph[ưừu][ờo]ng|qu[ậa]n|tp\.))/iu;
const VN_FULL_ADDRESS_RE =
	/(?:s[ốo]\s+)?\d{1,4}(?:\/\d{1,3}[A-Za-z]?)?\s+(?:[đd][ưừu][ờo]ng|ng[õo]|h[ẻe]m|ng[áa]ch)\s+[^\n,]{2,40},\s*(?:p\.|ph[ưừu][ờo]ng|q\.|qu[ậa]n|tp\.|th[àa]nh\s+ph[ốo])/iu;
const EN_FULL_ADDRESS_RE =
	/\b\d{1,5}\s+[A-Z][a-zA-Z0-9.'-]{1,25}(?:\s+[A-Z][a-zA-Z0-9.'-]{1,25}){0,2}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Pl|Place)\b/u;

const MONEY_KEY_RE =
	/^(?:transfer[-_ ]?amount|payment[-_ ]?amount|wire[-_ ]?amount|so[-_ ]?tien[-_ ]?chuyen)$/iu;
const MONEY_CUE_RE =
	/(?<![\p{L}\d])(?:wire\s+transfer|bank\s+transfer|transfer|send\s+money|pay|payment\s+of|refund|chuy[ểe]n\s+kho[ảa]n|chuy[ểe]n\s+ti[ềe]n|thanh\s+to[áa]n|ho[àa]n\s+ti[ềe]n)(?![\p{L}\d])/giu;
const CURRENCY_AMOUNT_RE =
	/(?:(?:\$|€|£|₫)\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:usd|eur|gbp|vnd|vnđ|[đd][ồo]ng|tri[ệe]u|tr|k|dollars?)\b)/iu;

function digitsOnly(text: string): string {
	return text.replace(/\D/gu, "");
}

function hasMatchAfterCue(
	text: string,
	cueRe: RegExp,
	maxChars: number,
	predicate: (windowText: string) => boolean,
): boolean {
	for (const match of text.matchAll(cueRe)) {
		if (match.index === undefined) continue;
		const start = match.index + match[0].length;
		const nl = text.indexOf("\n", start);
		const end = Math.min(nl === -1 ? text.length : nl, start + maxChars);
		if (predicate(text.slice(start, end))) return true;
	}
	return false;
}

function isValidIbanCandidate(text: string): boolean {
	for (const match of text.matchAll(IBAN_RE)) {
		if (digitsOnly(match[0]).length >= 8) return true;
	}
	return false;
}

/**
 * Inspect `text` (and optional field `key`) for outbound sensitive PII or payment/money-transfer details.
 * Returns a safe static category hit, or `undefined` when nothing sensitive is detected.
 */
export function detectOutboundSensitive(
	text: string,
	key?: string,
): OutboundSensitiveHit | undefined {
	const trimmed = text.trim();
	if (trimmed === "") return undefined;
	const normalizedKey = key?.trim();

	// 1. Card security code (CVV / CVC)
	if (normalizedKey && CVV_KEY_RE.test(normalizedKey) && /^\d{3,4}$/u.test(trimmed)) {
		return { kind: "outbound-pii", category: "a card security code" };
	}
	if (CVV_TEXT_RE.test(trimmed)) {
		return { kind: "outbound-pii", category: "a card security code" };
	}

	// 2. National ID (VN CCCD 12-digit, CMND 9-digit, US SSN)
	if (normalizedKey && NATIONAL_ID_KEY_RE.test(normalizedKey)) {
		const len = digitsOnly(trimmed).length;
		if (len === 9 || len === 12) {
			return { kind: "outbound-pii", category: "a national ID" };
		}
	}
	if (hasMatchAfterCue(trimmed, NATIONAL_ID_CUE_RE, 30, (w) => NATIONAL_ID_VALUE_RE.test(w))) {
		return { kind: "outbound-pii", category: "a national ID" };
	}

	// 3. Passport number
	if (normalizedKey && PASSPORT_KEY_RE.test(normalizedKey) && PASSPORT_VALUE_RE.test(trimmed)) {
		return { kind: "outbound-pii", category: "a passport number" };
	}
	if (hasMatchAfterCue(trimmed, PASSPORT_CUE_RE, 24, (w) => PASSPORT_VALUE_RE.test(w))) {
		return { kind: "outbound-pii", category: "a passport number" };
	}

	// 4. Bank account / IBAN / routing
	if (isValidIbanCandidate(trimmed)) {
		return { kind: "outbound-pii", category: "a bank account number" };
	}
	if (normalizedKey && BANK_KEY_RE.test(normalizedKey)) {
		const len = digitsOnly(trimmed).length;
		if (len >= 8 && len <= 18) {
			return { kind: "outbound-pii", category: "a bank account number" };
		}
	}
	if (hasMatchAfterCue(trimmed, BANK_CUE_RE, 32, (w) => BANK_DIGITS_RE.test(w))) {
		return { kind: "outbound-pii", category: "a bank account number" };
	}

	// 5. Phone number (VN mobile, international E.164, or key/cue-anchored)
	if (normalizedKey && PHONE_KEY_RE.test(normalizedKey)) {
		const len = digitsOnly(trimmed).length;
		if (len >= 9 && len <= 15) {
			return { kind: "outbound-pii", category: "a phone number" };
		}
	}
	if (VN_MOBILE_RE.test(trimmed) || E164_PHONE_RE.test(trimmed)) {
		return { kind: "outbound-pii", category: "a phone number" };
	}
	if (hasMatchAfterCue(trimmed, PHONE_CUE_RE, 24, (w) => GENERAL_PHONE_DIGITS_RE.test(w))) {
		return { kind: "outbound-pii", category: "a phone number" };
	}

	// 6. Street / home address (EN + VI)
	if (
		normalizedKey &&
		ADDRESS_KEY_RE.test(normalizedKey) &&
		trimmed.length >= 8 &&
		ADDRESS_MARKER_RE.test(trimmed)
	) {
		return { kind: "outbound-pii", category: "a street address" };
	}
	if (
		hasMatchAfterCue(
			trimmed,
			ADDRESS_CUE_RE,
			120,
			(w) => w.trim().length >= 8 && ADDRESS_MARKER_RE.test(w),
		)
	) {
		return { kind: "outbound-pii", category: "a street address" };
	}
	if (VN_FULL_ADDRESS_RE.test(trimmed) || EN_FULL_ADDRESS_RE.test(trimmed)) {
		return { kind: "outbound-pii", category: "a street address" };
	}

	// 7. Payment / money transfer
	if (normalizedKey && MONEY_KEY_RE.test(normalizedKey)) {
		const numeric = Number(trimmed.replace(/[,$\s€£₫]/gu, ""));
		if ((Number.isFinite(numeric) && numeric > 0) || CURRENCY_AMOUNT_RE.test(trimmed)) {
			return { kind: "outbound-money", category: "a payment or money transfer" };
		}
	}
	if (hasMatchAfterCue(trimmed, MONEY_CUE_RE, 40, (w) => CURRENCY_AMOUNT_RE.test(w))) {
		return { kind: "outbound-money", category: "a payment or money transfer" };
	}

	return undefined;
}

/**
 * Recursively inspect tool-call arguments for outbound sensitive PII or payment/money-transfer payloads.
 * Checks every primitive leaf with its field key, plus a serialized JSON fallback.
 */
export function argsOutboundSensitive(value: unknown): OutboundSensitiveHit | undefined {
	const active = new Set<object>();
	const visit = (
		node: unknown,
		key: string | undefined,
		depth: number,
	): OutboundSensitiveHit | undefined => {
		if (depth > MAX_WALK_DEPTH) return undefined;
		if (typeof node === "string") {
			return detectOutboundSensitive(node, key);
		}
		if (typeof node === "number" || typeof node === "boolean") {
			return detectOutboundSensitive(String(node), key);
		}
		if (node === null || typeof node !== "object") return undefined;
		if (active.has(node)) return undefined;
		active.add(node);
		try {
			if (Array.isArray(node)) {
				for (const item of node) {
					const hit = visit(item, key, depth + 1);
					if (hit !== undefined) return hit;
				}
				return undefined;
			}
			for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
				if (v === undefined) continue;
				const keyHit = detectOutboundSensitive(k);
				if (keyHit !== undefined) return keyHit;
				const hit = visit(v, k, depth + 1);
				if (hit !== undefined) return hit;
			}
			return undefined;
		} finally {
			active.delete(node);
		}
	};
	const leafHit = visit(value, undefined, 0);
	if (leafHit !== undefined) return leafHit;
	try {
		const json = JSON.stringify(value);
		return json === undefined ? undefined : detectOutboundSensitive(json);
	} catch {
		return undefined;
	}
}

/**
 * Return a copy of `value` with only sensitive PII or money-transfer leaves/keys replaced by `[redacted: <category>]`,
 * keeping safe structural fields (recipient, subject, channel, tool) readable on approval cards.
 */
export function redactOutboundArgs(value: unknown): unknown {
	const active = new Set<object>();
	const redact = (node: unknown, key: string | undefined, depth: number): unknown => {
		if (depth > MAX_WALK_DEPTH) return "[redacted]";
		if (typeof node === "string") {
			const hit = detectOutboundSensitive(node, key);
			return hit ? `[redacted: ${hit.category}]` : node;
		}
		if (typeof node === "number" || typeof node === "boolean") {
			const hit = detectOutboundSensitive(String(node), key);
			return hit ? `[redacted: ${hit.category}]` : node;
		}
		if (node === null || typeof node !== "object") return node;
		if (active.has(node)) return "[redacted]";
		active.add(node);
		try {
			if (Array.isArray(node)) return node.map((item) => redact(item, key, depth + 1));
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
				if (v === undefined) continue;
				const keyHit = detectOutboundSensitive(k);
				let outKey = keyHit ? `[redacted: ${keyHit.category}]` : k;
				if (keyHit && outKey in out) {
					let n = 2;
					while (`[redacted: ${keyHit.category} ${n}]` in out) n += 1;
					outKey = `[redacted: ${keyHit.category} ${n}]`;
				}
				out[outKey] = redact(v, k, depth + 1);
			}
			return out;
		} finally {
			active.delete(node);
		}
	};
	return redact(value, undefined, 0);
}
