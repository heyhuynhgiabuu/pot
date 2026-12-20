// Server-side session allowlist (PLAN M11): `<stateDir>/sessions.json`, mode 0600, written temp file + rename like
// the other private state files (core/push.ts). Holds only SHA-256 hashes of cookie nonces, never a nonce or
// a cookie value. A missing file is an empty list; an unreadable or corrupt one is an empty list too (fail closed:
// everyone is signed out) and is reported once; a logout then overwrites it with an empty list. The clock is the
// caller's: every method takes the time it needs.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Most sessions kept; adding one past this drops the oldest. */
export const MAX_SESSIONS = 50;
/** Minimum gap between disk writes of `lastSeenAt` for ordinary requests (sliding `touch()` writes immediately). */
export const LAST_SEEN_PERSIST_MS = 15 * 60 * 1000;
const MAX_LABEL_CHARS = 80;

/** One signed-in browser: SHA-256 hex of its cookie nonce, lifetime, and optional plain-language label/activity time. */
export type SessionRecord = {
	id: string;
	createdAt: number;
	expiresAt: number;
	label?: string;
	lastSeenAt?: number;
};

function cleanLabel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code >= 0x20 && code !== 0x7f) out += raw[i];
	}
	const trimmed = out.trim();
	if (!trimmed) return undefined;
	return Array.from(trimmed).slice(0, MAX_LABEL_CHARS).join("");
}

let tempSeq = 0;

/** The id stored for a cookie nonce: SHA-256 hex, so the file cannot be used as a cookie. */
export function sessionId(nonce: string): string {
	return createHash("sha256").update(nonce).digest("hex");
}

/** The file-backed list of live sessions. */
export class SessionStore {
	private readonly file: string;
	private readonly log: (line: string) => void;
	private warned = false;

	constructor(
		stateDir: string,
		log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
	) {
		this.file = path.join(stateDir, "sessions.json");
		this.log = log;
	}

	/** Return the live record for session `id` at `now`, or undefined when missing/expired. */
	get(id: string, now: number): SessionRecord | undefined {
		return this.read().find((record) => record.id === id && record.expiresAt > now);
	}

	/** Whether session `id` is recorded and not past its end at `now`. */
	has(id: string, now: number): boolean {
		return this.get(id, now) !== undefined;
	}

	/** Return all live sessions at `now`, newest-active first. */
	list(now: number): SessionRecord[] {
		return this.read()
			.filter((record) => record.expiresAt > now)
			.sort((a, b) => (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt));
	}

	/**
	 * Extend an existing live session's expiry in place (keeping its id), stamp `lastSeenAt`, and move it to the tail
	 * so active sessions are not evicted by `MAX_SESSIONS`. Returns undefined when the session is absent or already expired.
	 */
	touch(id: string, newExpiresAt: number, now: number): SessionRecord | undefined {
		const live = this.read().filter((existing) => existing.expiresAt > now);
		const index = live.findIndex((existing) => existing.id === id);
		if (index < 0) return undefined;
		const existing = live[index] as SessionRecord;
		const updated: SessionRecord = {
			...existing,
			expiresAt: Math.max(existing.expiresAt, newExpiresAt),
			lastSeenAt: Math.max(existing.lastSeenAt ?? existing.createdAt, now),
		};
		live.splice(index, 1);
		live.push(updated);
		this.write(live.slice(-MAX_SESSIONS));
		return updated;
	}

	/**
	 * Persist `lastSeenAt` for a live session at most once per `LAST_SEEN_PERSIST_MS`. Never touches `expiresAt`
	 * or reorders `sessions.json`; missing/corrupt files return false without overwriting.
	 */
	recordLastSeen(id: string, now: number): boolean {
		const records = this.read();
		const index = records.findIndex((existing) => existing.id === id && existing.expiresAt > now);
		if (index < 0) return false;
		const existing = records[index] as SessionRecord;
		if (now - (existing.lastSeenAt ?? existing.createdAt) < LAST_SEEN_PERSIST_MS) return false;
		records[index] = { ...existing, lastSeenAt: now };
		this.write(records);
		return true;
	}

	/** Record a session, drop the ended ones (as of `record.createdAt`) and the oldest beyond `MAX_SESSIONS`. */
	add(record: SessionRecord): void {
		const label = cleanLabel(record.label);
		const stored: SessionRecord = {
			id: record.id,
			createdAt: record.createdAt,
			expiresAt: record.expiresAt,
			...(label ? { label } : {}),
			...(typeof record.lastSeenAt === "number" &&
			Number.isFinite(record.lastSeenAt) &&
			record.lastSeenAt > 0
				? { lastSeenAt: record.lastSeenAt }
				: {}),
		};
		const live = this.read().filter(
			(existing) => existing.expiresAt > stored.createdAt && existing.id !== stored.id,
		);
		live.push(stored);
		this.write(live.slice(-MAX_SESSIONS));
	}

	/** Forget session `id`; returns true when removed. An unreadable file is replaced by an empty list (fail closed). */
	removeById(id: string): boolean {
		const all = this.load();
		// Unreadable now may be readable later with this id still in it: a logout must not leave that behind.
		if (all === undefined) {
			this.write([]);
			return false;
		}
		const kept = all.filter((record) => record.id !== id);
		if (kept.length !== all.length) {
			this.write(kept);
			return true;
		}
		return false;
	}

	/** Forget session `id`; unknown ids are ignored. An unreadable file is replaced by an empty list. */
	remove(id: string): void {
		this.removeById(id);
	}

	/** Forget every session. */
	clear(): void {
		this.write([]);
	}

	private read(): SessionRecord[] {
		return this.load() ?? [];
	}

	/** The records, or undefined when the file exists but cannot be read or parsed (reported once). */
	private load(): SessionRecord[] | undefined {
		let text: string;
		try {
			text = readFileSync(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			return this.corrupt();
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return this.corrupt();
		}
		const list = (parsed as { version?: unknown; sessions?: unknown } | null)?.sessions;
		if ((parsed as { version?: unknown } | null)?.version !== 1 || !Array.isArray(list)) {
			return this.corrupt();
		}
		const records: SessionRecord[] = [];
		for (const item of list as Record<string, unknown>[]) {
			if (
				typeof item?.id === "string" &&
				typeof item.createdAt === "number" &&
				typeof item.expiresAt === "number"
			) {
				const label = cleanLabel(item.label);
				const lastSeenAt =
					typeof item.lastSeenAt === "number" &&
					Number.isFinite(item.lastSeenAt) &&
					item.lastSeenAt > 0
						? item.lastSeenAt
						: undefined;
				records.push({
					id: item.id,
					createdAt: item.createdAt,
					expiresAt: item.expiresAt,
					...(label ? { label } : {}),
					...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
				});
			}
		}
		return records;
	}

	private corrupt(): undefined {
		if (!this.warned) {
			this.warned = true;
			this.log(
				"pi-bot: sessions.json is unreadable; everyone is signed out until the next sign-in",
			);
		}
		return undefined;
	}

	private write(records: SessionRecord[]): void {
		const dir = path.dirname(this.file);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.tmp-${process.pid}-${tempSeq++}`;
		const body = `${JSON.stringify({ version: 1, sessions: records }, null, 2)}\n`;
		try {
			writeFileSync(tmp, body, { mode: 0o600 });
			renameSync(tmp, this.file);
			chmodSync(this.file, 0o600);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
	}
}
