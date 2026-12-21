// Owner authentication for the web server (docs/history/plan-log.md "M2 design"/"Auth"): one owner secret on disk, one-time sign-in
// tokens, HMAC-signed session cookies. Node built-ins only.
//
//  - `<stateDir>/owner.key`: 32 random bytes (hex), mode 0600, created on first start. Deleting it (and restarting)
//    signs every session out: the cookie signing key is derived from it.
//  - sign-in token: 32 random bytes (base64url), valid once, 10 minutes (in memory, plus optional HMAC-bound
//    SHA-256 files in `<stateDir>/signin/` via `signin-store.ts` for no-restart `pot login`).
//    Only its SHA-256 is kept; presented tokens are hashed and compared in constant time.
//  - session cookie `pibot_session` = `v2.<expiresAtMs>.<nonce>.<hmac>`; HMAC-SHA256 over the first three parts
//    with a key derived from the owner secret; checked in constant time; HttpOnly, SameSite=Lax, Path=/.
//  - a cookie only works while SHA-256(nonce) is in `<stateDir>/sessions.json` (session-store.ts). Logout deletes the
//    record, "sign out everywhere" deletes all of them, and both survive a restart. Rotating `owner.key` also signs
//    everyone out. v1 cookies (stateless) are refused. Active sessions slide their expiry (keeping the same nonce)
//    once past half their lifetime so phones/browsers stay signed in without breaking concurrent requests or SSE.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { LAST_SEEN_PERSIST_MS, type SessionStore, sessionId } from "./session-store.ts";
import type { SigninTokenStore } from "./signin-store.ts";

export const SESSION_COOKIE = "pibot_session";
export const SIGNIN_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_REFRESH_THRESHOLD_MS = SESSION_TTL_MS / 2;
/** Hex SHA-256 format of a stored session id (`sessionId(nonce)`). */
export const SESSION_ID_PATTERN = /^[0-9a-f]{64}$/;
const MAX_OUTSTANDING_TOKENS = 8;

/** Safe session summary returned by `GET /api/sessions` (never contains cookie or nonce). */
export type SessionSummary = {
	id: string;
	label: string;
	createdAt: number;
	lastSeenAt: number;
	expiresAt: number;
	current: boolean;
};

/** Map a `User-Agent` header to a closed, plain-language device label without storing raw UA text. */
export function sessionLabelFromUserAgent(ua: string | undefined): string {
	if (!ua) return "Browser";
	if (/PotMac\//i.test(ua)) return "Pot for macOS";
	if (/EdgiOS\//i.test(ua)) return /iPad/i.test(ua) ? "Edge on iPad" : "Edge on iPhone";
	if (/EdgA?\//i.test(ua)) {
		if (/Windows/i.test(ua)) return "Edge on Windows";
		if (/Macintosh|Mac OS X/i.test(ua)) return "Edge on macOS";
		if (/Android/i.test(ua)) return "Edge on Android";
		if (/Linux/i.test(ua)) return "Edge on Linux";
		return "Edge";
	}
	if (/CriOS\//i.test(ua)) return /iPad/i.test(ua) ? "Chrome on iPad" : "Chrome on iPhone";
	if (/FxiOS\//i.test(ua)) return /iPad/i.test(ua) ? "Firefox on iPad" : "Firefox on iPhone";
	if (/Android/i.test(ua)) {
		if (/Chrome\//i.test(ua)) return "Chrome on Android";
		if (/Firefox\//i.test(ua)) return "Firefox on Android";
		return "Android Browser";
	}
	if (/Chrome\//i.test(ua)) {
		if (/Macintosh|Mac OS X/i.test(ua)) return "Chrome on macOS";
		if (/Windows/i.test(ua)) return "Chrome on Windows";
		if (/Linux/i.test(ua)) return "Chrome on Linux";
		return "Chrome";
	}
	if (/Firefox\//i.test(ua)) {
		if (/Macintosh|Mac OS X/i.test(ua)) return "Firefox on macOS";
		if (/Windows/i.test(ua)) return "Firefox on Windows";
		if (/Linux/i.test(ua)) return "Firefox on Linux";
		return "Firefox";
	}
	if (/Safari\//i.test(ua)) {
		if (/iPhone/i.test(ua)) return "Safari on iPhone";
		if (/iPad/i.test(ua)) return "Safari on iPad";
		if (/Macintosh|Mac OS X/i.test(ua)) return "Safari on macOS";
		return "Safari";
	}
	return "Browser";
}

/** Read `<stateDir>/owner.key`, creating it (mode 0600, exclusive create) when missing. A bad file fails closed. */
export function loadOwnerKey(stateDir: string): Buffer {
	const file = path.join(stateDir, "owner.key");
	let text: string;
	try {
		text = readFileSync(file, "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const key = randomBytes(32);
		let fd: number;
		try {
			fd = openSync(file, "wx", 0o600);
		} catch (raced) {
			if ((raced as NodeJS.ErrnoException).code === "EEXIST") return loadOwnerKey(stateDir);
			throw raced;
		}
		try {
			writeSync(fd, `${key.toString("hex")}\n`);
		} finally {
			closeSync(fd);
		}
		chmodSync(file, 0o600);
		return key;
	}
	if (!/^[0-9a-f]{64}$/.test(text)) {
		throw new Error(`pi-bot: ${file} is not a 32-byte hex key; delete it to create a new one`);
	}
	if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600); // never leave the secret group/world readable
	return Buffer.from(text, "hex");
}

function sha256(text: string): Buffer {
	return createHash("sha256").update(text).digest();
}

function safeEqual(a: Buffer, b: Buffer): boolean {
	return a.length === b.length && timingSafeEqual(a, b);
}

export class Auth {
	private readonly cookieKey: Buffer;
	private readonly webauthnUserKey: Buffer;
	private readonly now: () => number;
	/** SHA-256 of each outstanding sign-in token → expiry (epoch ms). */
	private readonly tokens: { hash: Buffer; expires: number }[] = [];
	/** In-memory latest activity timestamp per session id so `GET /api/sessions` stays fresh between throttled disk writes. */
	private readonly lastSeen = new Map<string, number>();
	private readonly revokeAllListeners = new Set<() => void>();
	private readonly store: SessionStore;
	private readonly signinStore?: SigninTokenStore;

	constructor(
		ownerKey: Buffer,
		store: SessionStore,
		now: () => number = Date.now,
		signinStore?: SigninTokenStore,
	) {
		// The label stays v1: the cookie's `v2` prefix, not the key, is what refuses stateless v1 cookies.
		this.cookieKey = createHmac("sha256", ownerKey).update("pibot-session-cookie-v1").digest();
		this.webauthnUserKey = createHmac("sha256", ownerKey).update("pot-webauthn-user-v1").digest();
		this.store = store;
		this.now = now;
		this.signinStore = signinStore;
	}

	/** Opaque deterministic WebAuthn `user.id` bytes derived from `owner.key`. */
	passkeyUserHandle(): Buffer {
		return Buffer.from(this.webauthnUserKey);
	}

	/** Unpadded base64url form of `passkeyUserHandle()` for WebAuthn options JSON. */
	passkeyUserId(): string {
		return this.webauthnUserKey.toString("base64url");
	}

	/** Subscribe to `revokeAll()` so ephemeral ceremonies (e.g. passkey challenges) clear immediately. */
	onRevokeAll(listener: () => void): () => void {
		this.revokeAllListeners.add(listener);
		return () => {
			this.revokeAllListeners.delete(listener);
		};
	}

	/** A fresh one-time sign-in token (the caller prints it inside a URL; it is never stored in clear). */
	issueSigninToken(ttlMs: number = SIGNIN_TTL_MS): string {
		this.prune();
		while (this.tokens.length >= MAX_OUTSTANDING_TOKENS) this.tokens.shift();
		const token = randomBytes(32).toString("base64url");
		this.tokens.push({ hash: sha256(token), expires: this.now() + ttlMs });
		return token;
	}

	/**
	 * Redeem `token` for a new session cookie: a value exactly once, and only before the token expires. The token is
	 * spent only after the session is recorded, so a failed write leaves the link usable.
	 */
	signIn(token: string, options?: { label?: string }): string | undefined {
		this.prune();
		const presented = sha256(token);
		let found = -1;
		// No early exit: compare against every outstanding token so timing does not depend on a match position.
		this.tokens.forEach((entry, index) => {
			if (safeEqual(entry.hash, presented)) found = index;
		});
		if (found < 0) {
			return this.signinStore?.consume(token, () => this.createSession(SESSION_TTL_MS, options));
		}
		const session = this.createSession(SESSION_TTL_MS, options);
		this.tokens.splice(found, 1);
		return session;
	}

	private prune(): void {
		const now = this.now();
		for (let i = this.tokens.length - 1; i >= 0; i--) {
			if ((this.tokens[i] as { expires: number }).expires <= now) this.tokens.splice(i, 1);
		}
	}

	private sign(payload: string): string {
		return createHmac("sha256", this.cookieKey).update(payload).digest("base64url");
	}

	/** A new signed session cookie value; its nonce hash is recorded in the store. */
	createSession(ttlMs: number = SESSION_TTL_MS, options?: { label?: string }): string {
		const createdAt = this.now();
		const expiresAt = createdAt + ttlMs;
		const nonce = randomBytes(12).toString("base64url");
		const payload = `v2.${expiresAt}.${nonce}`;
		this.store.add({
			id: sessionId(nonce),
			createdAt,
			expiresAt,
			...(options?.label ? { label: options.label } : {}),
		});
		return `${payload}.${this.sign(payload)}`;
	}

	/** Return the stored session id for a valid live cookie, or undefined. */
	sessionIdOf(value: string | undefined): string | undefined {
		const parsed = this.parse(value);
		if (!parsed) return undefined;
		const id = sessionId(parsed.nonce);
		return this.store.has(id, this.now()) ? id : undefined;
	}

	/** Whether `value` is an unexpired v2 cookie signed with our key whose session is still in the store. */
	verifySession(value: string | undefined): boolean {
		const parsed = this.parse(value);
		return parsed !== undefined && this.store.has(sessionId(parsed.nonce), this.now());
	}

	/**
	 * Verify `value` and, once past half its lifetime, slide `expiresAt` in place (keeping `nonce` fixed so concurrent
	 * requests, SSE heartbeats, and OAuth callbacks stay valid). Disk writes trigger only when the stored record is
	 * past the threshold or `lastSeenAt` is past its throttle; `refreshedCookie` is returned whenever the presented
	 * cookie is behind the stored expiry.
	 */
	verifyAndRefreshSession(value: string | undefined): { valid: boolean; refreshedCookie?: string } {
		const parsed = this.parse(value);
		if (!parsed) return { valid: false };
		const now = this.now();
		const id = sessionId(parsed.nonce);
		let record = this.store.get(id, now);
		if (!record) return { valid: false };
		this.lastSeen.set(id, Math.max(this.lastSeen.get(id) ?? 0, now));
		if (record.expiresAt - now < SESSION_REFRESH_THRESHOLD_MS) {
			const touched = this.store.touch(id, now + SESSION_TTL_MS, now);
			if (!touched) return { valid: false };
			record = touched;
		} else if (now - (record.lastSeenAt ?? record.createdAt) >= LAST_SEEN_PERSIST_MS) {
			this.store.recordLastSeen(id, now);
		}
		if (
			parsed.expiresAt - now < SESSION_REFRESH_THRESHOLD_MS ||
			record.expiresAt > parsed.expiresAt
		) {
			const payload = `v2.${record.expiresAt}.${parsed.nonce}`;
			return { valid: true, refreshedCookie: `${payload}.${this.sign(payload)}` };
		}
		return { valid: true };
	}

	/** Live sessions sorted newest-active first, with `current` marking the caller's cookie. */
	listSessions(currentCookie: string | undefined): SessionSummary[] {
		const now = this.now();
		const parsedCurrent = this.parse(currentCookie);
		const currentId = parsedCurrent ? sessionId(parsedCurrent.nonce) : undefined;
		const live = this.store.list(now);
		const liveIds = new Set(live.map((record) => record.id));
		for (const id of this.lastSeen.keys()) {
			if (!liveIds.has(id)) this.lastSeen.delete(id);
		}
		return live
			.map((record) => ({
				id: record.id,
				label: record.label ?? "Browser",
				createdAt: record.createdAt,
				lastSeenAt: Math.max(
					record.lastSeenAt ?? record.createdAt,
					this.lastSeen.get(record.id) ?? 0,
				),
				expiresAt: record.expiresAt,
				current: record.id === currentId,
			}))
			.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
	}

	/** Log out: a valid `value` stops verifying, also after a restart. Anything else is ignored. */
	revokeSession(value: string | undefined): void {
		const parsed = this.parse(value);
		if (!parsed) return;
		const id = sessionId(parsed.nonce);
		this.lastSeen.delete(id);
		this.store.removeById(id);
	}

	/** Revoke one stored session by its SHA-256 id; returns false for bad format or unknown session. */
	revokeSessionById(id: string): boolean {
		if (!SESSION_ID_PATTERN.test(id)) return false;
		this.lastSeen.delete(id);
		return this.store.removeById(id);
	}

	/** Sign out everywhere: every cookie stops verifying and every unused sign-in link stops working. */
	revokeAll(): void {
		this.store.clear();
		this.lastSeen.clear();
		this.tokens.length = 0;
		this.signinStore?.clear();
		for (const listener of this.revokeAllListeners) listener();
	}

	/** The nonce and expiry of a well-formed, correctly signed, unexpired v2 cookie (the store is not asked). */
	private parse(value: string | undefined): { nonce: string; expiresAt: number } | undefined {
		if (!value || value.length > 256) return undefined;
		const parts = value.split(".");
		if (parts.length !== 4 || parts[0] !== "v2") return undefined;
		const [version, expires, nonce, signature] = parts as [string, string, string, string];
		const expected = Buffer.from(this.sign(`${version}.${expires}.${nonce}`));
		if (!safeEqual(expected, Buffer.from(signature))) return undefined;
		const expiresAt = Number(expires);
		return Number.isFinite(expiresAt) && expiresAt > this.now() ? { nonce, expiresAt } : undefined;
	}
}

/** Extract a sign-in token from either a bare token or a pasted `/signin?token=...` URL. */
export function extractSigninToken(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/^(?:https?:\/\/|\/signin\?)/i.test(trimmed)) {
		try {
			const parsed = new URL(trimmed, "http://localhost");
			if (parsed.pathname !== "/signin") return undefined;
			const token = parsed.searchParams.get("token")?.trim();
			return token || undefined;
		} catch {
			return undefined;
		}
	}
	return trimmed;
}

/** The value of cookie `name` in a `Cookie` header, if present exactly as one pair. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
	if (!header) return undefined;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
	}
	return undefined;
}

export function sessionCookieHeader(value: string, options: { secure: boolean }): string {
	const attributes = [
		`${SESSION_COOKIE}=${value}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
	];
	if (options.secure) attributes.push("Secure");
	return attributes.join("; ");
}

/** The `Set-Cookie` that makes the browser drop the session cookie (same attributes as when it was set). */
export function clearSessionCookieHeader(options: { secure: boolean }): string {
	const attributes = [
		`${SESSION_COOKIE}=`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		"Max-Age=0",
		"Expires=Thu, 01 Jan 1970 00:00:00 GMT",
	];
	if (options.secure) attributes.push("Secure");
	return attributes.join("; ");
}
