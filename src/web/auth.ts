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
import { type SessionStore, sessionId } from "./session-store.ts";
import type { SigninTokenStore } from "./signin-store.ts";

export const SESSION_COOKIE = "pibot_session";
export const SIGNIN_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_REFRESH_THRESHOLD_MS = SESSION_TTL_MS / 2;
const MAX_OUTSTANDING_TOKENS = 8;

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
	private readonly now: () => number;
	/** SHA-256 of each outstanding sign-in token → expiry (epoch ms). */
	private readonly tokens: { hash: Buffer; expires: number }[] = [];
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
		this.store = store;
		this.now = now;
		this.signinStore = signinStore;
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
	signIn(token: string): string | undefined {
		this.prune();
		const presented = sha256(token);
		let found = -1;
		// No early exit: compare against every outstanding token so timing does not depend on a match position.
		this.tokens.forEach((entry, index) => {
			if (safeEqual(entry.hash, presented)) found = index;
		});
		if (found < 0) {
			return this.signinStore?.consume(token, () => this.createSession());
		}
		const session = this.createSession();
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
	createSession(ttlMs: number = SESSION_TTL_MS): string {
		const createdAt = this.now();
		const expiresAt = createdAt + ttlMs;
		const nonce = randomBytes(12).toString("base64url");
		const payload = `v2.${expiresAt}.${nonce}`;
		this.store.add({ id: sessionId(nonce), createdAt, expiresAt });
		return `${payload}.${this.sign(payload)}`;
	}

	/** Whether `value` is an unexpired v2 cookie signed with our key whose session is still in the store. */
	verifySession(value: string | undefined): boolean {
		const parsed = this.parse(value);
		return parsed !== undefined && this.store.has(sessionId(parsed.nonce), this.now());
	}

	/**
	 * Verify `value` and, once past half its lifetime, slide `expiresAt` in place (keeping `nonce` fixed so concurrent
	 * requests, SSE heartbeats, and OAuth callbacks stay valid). Disk writes trigger only when the stored record is
	 * past the threshold; `refreshedCookie` is returned whenever the presented cookie is behind the stored expiry.
	 */
	verifyAndRefreshSession(value: string | undefined): { valid: boolean; refreshedCookie?: string } {
		const parsed = this.parse(value);
		if (!parsed) return { valid: false };
		const now = this.now();
		const id = sessionId(parsed.nonce);
		let record = this.store.get(id, now);
		if (!record) return { valid: false };
		if (record.expiresAt - now < SESSION_REFRESH_THRESHOLD_MS) {
			const touched = this.store.touch(id, now + SESSION_TTL_MS, now);
			if (!touched) return { valid: false };
			record = touched;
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

	/** Log out: a valid `value` stops verifying, also after a restart. Anything else is ignored. */
	revokeSession(value: string | undefined): void {
		const parsed = this.parse(value);
		if (parsed) this.store.remove(sessionId(parsed.nonce));
	}

	/** Sign out everywhere: every cookie stops verifying and every unused sign-in link stops working. */
	revokeAll(): void {
		this.store.clear();
		this.tokens.length = 0;
		this.signinStore?.clear();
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
