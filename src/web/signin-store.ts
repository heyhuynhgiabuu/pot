// File-backed one-time sign-in tokens and running-server metadata for no-restart `pot login` (M11): stores only
// HMAC-bound SHA-256 token hashes in `<stateDir>/signin/<hash>.json` (dir 0700, files 0600) and the live server URL/PID
// in `<stateDir>/server.json` (0600). Plaintext tokens are never written to disk.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

/** Default lifetime of a CLI-minted one-time sign-in token (10 minutes). */
export const DEFAULT_SIGNIN_TTL_MS = 10 * 60 * 1000;
/** Maximum number of outstanding disk-backed sign-in tokens kept at once. */
export const MAX_DISK_SIGNIN_TOKENS = 8;

const SERVER_FILE = "server.json";
const SIGNIN_DIR = "signin";
const HEX64 = /^[0-9a-f]{64}$/;

/** Running web server metadata written at start so `pot login` can locate it without restarting. */
export type RunningServerInfo = {
	url: string;
	pid: number;
	/** Optional active `https:` origin (Tailscale Serve or `PI_BOT_EXTERNAL_URL`; never carries a token or path). */
	secureUrl?: string;
};

type StoredTokenRecord = {
	expires: number;
	hmac: string;
};

function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function safeEqualText(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

function writeAtomicPrivate(file: string, content: string): void {
	const tmp = `${file}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	writeFileSync(tmp, content, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, file);
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Validate and return a canonical `https:` origin (no userinfo, path, query, hash, control chars, or port 0). */
export function parseHttpsOrigin(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || !/^https:\/\//i.test(trimmed) || /[\\?#]/.test(trimmed)) return undefined;
	for (let i = 0; i < trimmed.length; i++) {
		const code = trimmed.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f || code === 0x40) return undefined;
	}
	const slash = trimmed.indexOf("/", "https://".length);
	if (slash !== -1 && slash !== trimmed.length - 1) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (
			parsed.protocol !== "https:" ||
			parsed.username !== "" ||
			parsed.password !== "" ||
			parsed.port === "0" ||
			parsed.pathname !== "/" ||
			parsed.search !== "" ||
			parsed.hash !== ""
		) {
			return undefined;
		}
		return parsed.origin;
	} catch {
		return undefined;
	}
}

function parseServerFile(raw: string): RunningServerInfo | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const { url, pid, secureUrl } = parsed as {
		url?: unknown;
		pid?: unknown;
		secureUrl?: unknown;
	};
	if (
		typeof url !== "string" ||
		typeof pid !== "number" ||
		!Number.isSafeInteger(pid) ||
		pid <= 0
	) {
		return undefined;
	}
	try {
		const check = new URL(url);
		if (check.protocol !== "http:" && check.protocol !== "https:") return undefined;
	} catch {
		return undefined;
	}
	const validSecureUrl = parseHttpsOrigin(secureUrl);
	return validSecureUrl ? { url, pid, secureUrl: validSecureUrl } : { url, pid };
}

/** Record the running server's URL, PID, and optional `https:` remote origin at `<stateDir>/server.json` (0600). */
export function writeRunningServer(stateDir: string, info: RunningServerInfo): void {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	chmodSync(stateDir, 0o700);
	const file = path.join(stateDir, SERVER_FILE);
	const validSecureUrl = parseHttpsOrigin(info.secureUrl);
	const payload = validSecureUrl
		? { url: info.url, pid: info.pid, secureUrl: validSecureUrl }
		: { url: info.url, pid: info.pid };
	writeAtomicPrivate(file, `${JSON.stringify(payload)}\n`);
}

/** Return the running server info from `<stateDir>/server.json` when its PID is still alive, else undefined. */
export function readRunningServer(stateDir: string): RunningServerInfo | undefined {
	const file = path.join(stateDir, SERVER_FILE);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const info = parseServerFile(raw);
	if (!info || !isPidAlive(info.pid)) return undefined;
	return info;
}

/** Remove `<stateDir>/server.json`; when `pid` is given, only remove if it still belongs to that process. */
export function clearRunningServer(stateDir: string, pid?: number): void {
	const file = path.join(stateDir, SERVER_FILE);
	if (pid !== undefined) {
		try {
			const info = parseServerFile(readFileSync(file, "utf8"));
			if (info && info.pid !== pid) return;
		} catch {
			return;
		}
	}
	try {
		unlinkSync(file);
	} catch {
		// Already removed.
	}
}

/** File-backed HMAC-authenticated one-time sign-in token store shared between `pot login` and the live server. */
export class SigninTokenStore {
	private readonly dir: string;
	private readonly signinKey: Buffer;
	private readonly now: () => number;

	constructor(stateDir: string, ownerKey: Buffer, now: () => number = Date.now) {
		this.dir = path.join(stateDir, SIGNIN_DIR);
		this.signinKey = createHmac("sha256", ownerKey).update("pibot-signin-token-v1").digest();
		this.now = now;
	}

	/** Issue a fresh one-time sign-in token, storing only its HMAC-bound SHA-256 hash on disk (mode 0600). */
	issue(ttlMs: number = DEFAULT_SIGNIN_TTL_MS): string {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		chmodSync(this.dir, 0o700);
		const live = this.pruneAndList();
		if (live.length >= MAX_DISK_SIGNIN_TOKENS) {
			live.sort((a, b) => a.expires - b.expires);
			const excess = live.length - MAX_DISK_SIGNIN_TOKENS + 1;
			for (let i = 0; i < excess; i++) {
				const drop = live[i];
				if (drop) safeUnlink(drop.file);
			}
		}
		const token = randomBytes(32).toString("base64url");
		const hash = sha256Hex(token);
		const expires = this.now() + ttlMs;
		const record: StoredTokenRecord = { expires, hmac: this.sign(hash, expires) };
		writeAtomicPrivate(path.join(this.dir, `${hash}.json`), `${JSON.stringify(record)}\n`);
		return token;
	}

	/** Redeem `token` once if unexpired and HMAC-valid, calling `createSession` before removing the token file. */
	consume(token: string, createSession: () => string): string | undefined {
		const hash = sha256Hex(token);
		const file = path.join(this.dir, `${hash}.json`);
		if (!existsSync(file)) return undefined;
		const record = this.readValid(file, hash);
		if (!record) {
			safeUnlink(file);
			return undefined;
		}
		const session = createSession();
		try {
			unlinkSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return session;
	}

	/** Remove every outstanding disk-backed sign-in token (called on "Sign out everywhere"). */
	clear(): void {
		let entries: string[];
		try {
			entries = readdirSync(this.dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const name of entries) {
			if (!name.endsWith(".json")) continue;
			try {
				unlinkSync(path.join(this.dir, name));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}

	/** Delete expired, malformed, or tampered token files from `<stateDir>/signin`. */
	prune(): void {
		this.pruneAndList();
	}

	private sign(hash: string, expires: number): string {
		return createHmac("sha256", this.signinKey).update(`${hash}.${expires}`).digest("base64url");
	}

	private readValid(file: string, hash: string): StoredTokenRecord | undefined {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return undefined;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const { expires, hmac } = parsed as { expires?: unknown; hmac?: unknown };
		if (typeof expires !== "number" || !Number.isFinite(expires) || typeof hmac !== "string") {
			return undefined;
		}
		if (!safeEqualText(this.sign(hash, expires), hmac)) return undefined;
		return expires > this.now() ? { expires, hmac } : undefined;
	}

	private pruneAndList(): { file: string; expires: number }[] {
		let entries: string[];
		try {
			entries = readdirSync(this.dir);
		} catch {
			return [];
		}
		const live: { file: string; expires: number }[] = [];
		for (const name of entries) {
			if (!name.endsWith(".json")) continue;
			const file = path.join(this.dir, name);
			const hash = name.slice(0, -".json".length);
			if (!HEX64.test(hash)) {
				safeUnlink(file);
				continue;
			}
			const record = this.readValid(file, hash);
			if (!record) {
				safeUnlink(file);
				continue;
			}
			live.push({ file, expires: record.expires });
		}
		return live;
	}
}

function safeUnlink(file: string): void {
	try {
		unlinkSync(file);
	} catch {
		// Best-effort cleanup.
	}
}
