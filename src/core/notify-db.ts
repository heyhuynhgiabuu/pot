// Durable SQLite state for notifications (`<stateDir>/notify.sqlite`, non-secret) and Web Push outbox
// (`<stateDir>/push-outbox.sqlite`, 0600, secret because endpoints are bearer capabilities).
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BlockedKind, PushKind } from "../shared/program-status.ts";
import type { PendingNotify } from "./notify-policy.ts";

/** One row in the durable push outbox (`push_outbox`). */
export type PushOutboxRow = {
	id: string;
	dedupeKey: string;
	target: string;
	endpoint: string;
	topic: string;
	payloadJson: string;
	status: "pending" | "delivered" | "dead";
	attempts: number;
	nextAttemptAt: number;
	lastError?: string;
	createdAt: number;
	updatedAt: number;
};

/** Summary counts of the durable push outbox. */
export type PushOutboxStats = {
	pending: number;
	delivered: number;
	dead: number;
};

/** Non-secret durable SQLite store for notification state (`<stateDir>/notify.sqlite`). */
export type NotifyDb = {
	readonly path: string;
	loadSeen(): Map<string, number>;
	setSeen(target: string, entryId: number, now: number): void;
	deleteSeen(target: string): void;
	loadUnread(): Map<string, number>;
	setUnread(target: string, entryId: number, now: number): void;
	deleteUnread(target: string): void;
	loadPending(): PendingNotify[];
	replacePending(rows: readonly PendingNotify[]): void;
	hasNotified(key: string): boolean;
	markNotified(key: string, target: string, now: number, maxKept?: number): void;
	forgetTargetState(target: string): void;
	getReplyCooldown(target: string): { at: number; seen: number } | undefined;
	setReplyCooldown(target: string, at: number, seen: number): void;
	close(): void;
};

/** Private durable SQLite store for Web Push delivery outbox (`<stateDir>/push-outbox.sqlite`). */
export type PushOutboxDb = {
	readonly path: string;
	enqueuePush(row: {
		id: string;
		dedupeKey: string;
		target: string;
		endpoint: string;
		topic: string;
		payloadJson: string;
		now: number;
	}): boolean;
	duePushRows(now: number, limit?: number): PushOutboxRow[];
	nextPushAttemptAt(): number | undefined;
	markPushDelivered(id: string, now: number): void;
	markPushRetry(
		id: string,
		attempts: number,
		nextAttemptAt: number,
		error: string,
		now: number,
	): void;
	markPushDead(id: string, attempts: number, error: string, now: number): void;
	dropPushEndpoint(endpoint: string): void;
	clearDeadForEndpoint(endpoint: string): void;
	forgetTarget(target: string): void;
	pruneFinished(olderThanMs: number, now: number): number;
	outboxStats(): PushOutboxStats;
	listDeadLetters(limit?: number): PushOutboxRow[];
	close(): void;
};

function chmodPrivate(filePath: string): void {
	try {
		if (existsSync(filePath)) chmodSync(filePath, 0o600);
	} catch {
		// ignore if chmod fails on an unusual filesystem
	}
}

function isSqliteBusy(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"errcode" in error &&
		((error as { errcode?: unknown }).errcode === 5 ||
			(error as { errcode?: unknown }).errcode === 6)
	);
}

// SQLite returns SQLITE_BUSY immediately (ignoring busy_timeout) when two rollback-mode connections race
// to enable WAL mode on a fresh database, so retry with bounded backoff until the winner finishes.
function enableWalMode(db: DatabaseSync): void {
	const waitCell = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + 5_000;
	let delayMs = 5;
	for (;;) {
		try {
			db.exec("PRAGMA journal_mode = WAL;");
			return;
		} catch (error) {
			if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
			Atomics.wait(waitCell, 0, 0, delayMs);
			delayMs = Math.min(50, delayMs * 2);
		}
	}
}

/** Open (or create) a `0600` WAL SQLite database inside a `0700` state directory with busy retries. */
export function openPrivateWalDb(
	stateDir: string,
	fileName: string,
): { db: DatabaseSync; dbPath: string } {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(stateDir, 0o700);
	} catch {
		// ignore if chmod fails on an unusual filesystem
	}
	const dbPath = path.join(stateDir, fileName);
	const db = new DatabaseSync(dbPath, { timeout: 5_000 });
	try {
		chmodPrivate(dbPath);
		db.exec("PRAGMA busy_timeout = 5000;");
		enableWalMode(db);
		db.exec("PRAGMA synchronous = NORMAL;");
		chmodPrivate(dbPath);
		chmodPrivate(`${dbPath}-wal`);
		chmodPrivate(`${dbPath}-shm`);
		return { db, dbPath };
	} catch (error) {
		try {
			db.close();
		} catch {
			// ignore close failure while propagating init error
		}
		throw error;
	}
}

function isPendingRow(value: unknown): value is PendingNotify {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<PendingNotify>;
	const validBlockedKind =
		row.blockedKind === undefined ||
		row.blockedKind === "permission" ||
		row.blockedKind === "question" ||
		row.blockedKind === "auth";
	return (
		validBlockedKind &&
		typeof row.target === "string" &&
		typeof row.entryId === "string" &&
		Number.isSafeInteger(Number(row.entryId)) &&
		Number(row.entryId) > 0 &&
		typeof row.deadline === "number" &&
		Number.isSafeInteger(row.deadline) &&
		(row.kind === "reply" ||
			row.kind === "error" ||
			(row.kind === "approval" &&
				Number.isSafeInteger(row.approval?.conversation) &&
				typeof row.approval?.id === "string"))
	);
}

function getMeta(db: DatabaseSync, key: string): string | undefined {
	const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
		| { value: string }
		| undefined;
	return row?.value;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
	db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

/** Open (or create) `<stateDir>/notify.sqlite` with WAL mode, 0600 permissions, and one-time legacy JSON import. */
export function openNotifyDb(stateDir: string, now: () => number = Date.now): NotifyDb {
	const { db, dbPath } = openPrivateWalDb(stateDir, "notify.sqlite");
	try {
		db.exec(`
		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS seen_markers (
			target TEXT PRIMARY KEY,
			entry_id INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS unread_overrides (
			target TEXT PRIMARY KEY,
			entry_id INTEGER NOT NULL,
			marked_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS pending_notifies (
			key TEXT PRIMARY KEY,
			target TEXT NOT NULL,
			kind TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			deadline INTEGER NOT NULL,
			deferred INTEGER NOT NULL DEFAULT 0,
			blocked_kind TEXT,
			approval_conversation INTEGER,
			approval_id TEXT
		);

		CREATE TABLE IF NOT EXISTS notified_keys (
			key TEXT PRIMARY KEY,
			target TEXT NOT NULL,
			notified_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS reply_cooldowns (
			target TEXT PRIMARY KEY,
			last_reply_at INTEGER NOT NULL,
			seen_at_reply INTEGER NOT NULL
		);
	`);

		// One-time legacy migration from `seen.json`, guarded by `meta` so an emptied table never re-imports stale JSON.
		if (getMeta(db, "migrated_seen_json") !== "1") {
			let parsed: unknown;
			let readable = false;
			const legacySeen = path.join(stateDir, "seen.json");
			if (existsSync(legacySeen)) {
				try {
					parsed = JSON.parse(readFileSync(legacySeen, "utf8"));
					readable = true;
				} catch {
					// Garbled legacy file: start empty.
				}
			}
			db.exec("BEGIN IMMEDIATE");
			try {
				const seenCount = (
					db.prepare("SELECT COUNT(*) AS n FROM seen_markers").get() as { n: number }
				).n;
				if (
					seenCount === 0 &&
					readable &&
					parsed &&
					typeof parsed === "object" &&
					!Array.isArray(parsed)
				) {
					const insert = db.prepare(
						"INSERT OR IGNORE INTO seen_markers (target, entry_id, updated_at) VALUES (?, ?, ?)",
					);
					const ts = now();
					for (const [target, id] of Object.entries(parsed)) {
						if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
							insert.run(target, id, ts);
						}
					}
				}
				setMeta(db, "migrated_seen_json", "1");
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// ignore
				}
				throw error;
			}
		}

		// One-time legacy migration from `pending-notify.json`, guarded by `meta` so drained rows never resurrect on restart.
		if (getMeta(db, "migrated_pending_notify_json") !== "1") {
			const pendingCount = (
				db.prepare("SELECT COUNT(*) AS n FROM pending_notifies").get() as { n: number }
			).n;
			if (pendingCount === 0) {
				const legacyPending = path.join(stateDir, "pending-notify.json");
				if (existsSync(legacyPending)) {
					let parsed: unknown;
					let readable = false;
					try {
						parsed = JSON.parse(readFileSync(legacyPending, "utf8"));
						readable = true;
					} catch {
						// Garbled legacy file: start empty.
					}
					if (readable && Array.isArray(parsed)) {
						const valid = parsed.filter(isPendingRow);
						if (valid.length > 0) replacePendingRows(db, valid);
					}
				}
			}
			setMeta(db, "migrated_pending_notify_json", "1");
		}
	} catch (error) {
		try {
			db.close();
		} catch {
			// ignore close failure while propagating init error
		}
		throw error;
	}

	let closed = false;

	return {
		path: dbPath,
		loadSeen() {
			const map = new Map<string, number>();
			if (closed) return map;
			const rows = db.prepare("SELECT target, entry_id FROM seen_markers").all() as {
				target: string;
				entry_id: number;
			}[];
			for (const row of rows) {
				if (Number.isSafeInteger(row.entry_id) && row.entry_id > 0) {
					map.set(row.target, row.entry_id);
				}
			}
			return map;
		},
		setSeen(target, entryId, ts) {
			if (closed) return;
			db.prepare(
				"INSERT INTO seen_markers (target, entry_id, updated_at) VALUES (?, ?, ?) " +
					"ON CONFLICT(target) DO UPDATE SET entry_id = excluded.entry_id, updated_at = excluded.updated_at " +
					"WHERE excluded.entry_id > seen_markers.entry_id",
			).run(target, entryId, ts);
		},
		deleteSeen(target) {
			if (closed) return;
			db.prepare("DELETE FROM seen_markers WHERE target = ?").run(target);
		},
		loadUnread() {
			const map = new Map<string, number>();
			if (closed) return map;
			const rows = db.prepare("SELECT target, entry_id FROM unread_overrides").all() as {
				target: string;
				entry_id: number;
			}[];
			for (const row of rows) {
				if (Number.isSafeInteger(row.entry_id) && row.entry_id >= 0) {
					map.set(row.target, row.entry_id);
				}
			}
			return map;
		},
		setUnread(target, entryId, ts) {
			if (closed) return;
			db.prepare(
				"INSERT OR REPLACE INTO unread_overrides (target, entry_id, marked_at) VALUES (?, ?, ?)",
			).run(target, entryId, ts);
		},
		deleteUnread(target) {
			if (closed) return;
			db.prepare("DELETE FROM unread_overrides WHERE target = ?").run(target);
		},
		loadPending() {
			if (closed) return [];
			const rows = db
				.prepare(
					"SELECT target, kind, entry_id, deadline, deferred, blocked_kind, approval_conversation, approval_id FROM pending_notifies",
				)
				.all() as {
				target: string;
				kind: string;
				entry_id: string;
				deadline: number;
				deferred: number;
				blocked_kind: string | null;
				approval_conversation: number | null;
				approval_id: string | null;
			}[];
			const out: PendingNotify[] = [];
			for (const row of rows) {
				const candidate: PendingNotify = {
					kind: row.kind as PushKind,
					target: row.target,
					entryId: row.entry_id,
					deadline: row.deadline,
					...(row.deferred === 1 ? { deferred: true as const } : {}),
					...(row.blocked_kind ? { blockedKind: row.blocked_kind as BlockedKind } : {}),
					...(row.approval_conversation !== null && row.approval_id !== null
						? { approval: { conversation: row.approval_conversation, id: row.approval_id } }
						: {}),
				};
				if (isPendingRow(candidate)) out.push(candidate);
			}
			return out;
		},
		replacePending(rows) {
			if (closed) return;
			replacePendingRows(db, rows);
		},
		hasNotified(key) {
			if (closed) return false;
			return db.prepare("SELECT 1 FROM notified_keys WHERE key = ?").get(key) !== undefined;
		},
		markNotified(key, target, ts, maxKept = 500) {
			if (closed) return;
			db.prepare(
				"INSERT OR REPLACE INTO notified_keys (key, target, notified_at) VALUES (?, ?, ?)",
			).run(key, target, ts);
			// Tie-break by rowid DESC so equal timestamps (e.g. bursts or fake clocks) always evict the oldest insert.
			db.prepare(
				"DELETE FROM notified_keys WHERE key NOT IN (SELECT key FROM notified_keys ORDER BY notified_at DESC, rowid DESC LIMIT ?)",
			).run(maxKept);
		},
		forgetTargetState(target) {
			if (closed) return;
			db.prepare("DELETE FROM notified_keys WHERE target = ?").run(target);
			db.prepare("DELETE FROM reply_cooldowns WHERE target = ?").run(target);
		},
		getReplyCooldown(target) {
			if (closed) return undefined;
			const row = db
				.prepare("SELECT last_reply_at, seen_at_reply FROM reply_cooldowns WHERE target = ?")
				.get(target) as { last_reply_at: number; seen_at_reply: number } | undefined;
			return row ? { at: row.last_reply_at, seen: row.seen_at_reply } : undefined;
		},
		setReplyCooldown(target, at, seen) {
			if (closed) return;
			db.prepare(
				"INSERT OR REPLACE INTO reply_cooldowns (target, last_reply_at, seen_at_reply) VALUES (?, ?, ?)",
			).run(target, at, seen);
		},
		close() {
			if (closed) return;
			closed = true;
			db.close();
		},
	};
}

/** Open (or create) `<stateDir>/push-outbox.sqlite` (0600, WAL, secret) for durable Web Push retries. */
export function openPushOutboxDb(stateDir: string): PushOutboxDb {
	const { db, dbPath } = openPrivateWalDb(stateDir, "push-outbox.sqlite");
	try {
		db.exec(`
		CREATE TABLE IF NOT EXISTS push_outbox (
			id TEXT PRIMARY KEY,
			dedupe_key TEXT NOT NULL,
			target TEXT NOT NULL DEFAULT '',
			endpoint TEXT NOT NULL,
			topic TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			status TEXT NOT NULL,
			attempts INTEGER NOT NULL,
			next_attempt_at INTEGER NOT NULL,
			last_error TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(dedupe_key, endpoint)
		);

		CREATE INDEX IF NOT EXISTS idx_push_outbox_pending
			ON push_outbox (status, next_attempt_at);
		CREATE INDEX IF NOT EXISTS idx_push_outbox_target
			ON push_outbox (target);
	`);
	} catch (error) {
		try {
			db.close();
		} catch {
			// ignore close failure while propagating init error
		}
		throw error;
	}

	let closed = false;

	return {
		path: dbPath,
		enqueuePush(row) {
			if (closed) return false;
			const res = db
				.prepare(
					"INSERT OR IGNORE INTO push_outbox " +
						"(id, dedupe_key, target, endpoint, topic, payload_json, status, attempts, next_attempt_at, last_error, created_at, updated_at) " +
						"VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)",
				)
				.run(
					row.id,
					row.dedupeKey,
					row.target,
					row.endpoint,
					row.topic,
					row.payloadJson,
					row.now,
					row.now,
					row.now,
				);
			return Number(res.changes) > 0;
		},
		duePushRows(ts, limit = 50) {
			if (closed) return [];
			const rows = db
				.prepare(
					"SELECT id, dedupe_key, target, endpoint, topic, payload_json, status, attempts, next_attempt_at, last_error, created_at, updated_at " +
						"FROM push_outbox WHERE status = 'pending' AND next_attempt_at <= ? " +
						"ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?",
				)
				.all(ts, limit) as RawOutboxRow[];
			return rows.map(toOutboxRow);
		},
		nextPushAttemptAt() {
			if (closed) return undefined;
			const row = db
				.prepare("SELECT MIN(next_attempt_at) AS next_at FROM push_outbox WHERE status = 'pending'")
				.get() as { next_at: number | null } | undefined;
			return typeof row?.next_at === "number" ? row.next_at : undefined;
		},
		markPushDelivered(id, ts) {
			if (closed) return;
			db.prepare(
				"UPDATE push_outbox SET status = 'delivered', last_error = NULL, updated_at = ? WHERE id = ?",
			).run(ts, id);
		},
		markPushRetry(id, attempts, nextAttemptAt, error, ts) {
			if (closed) return;
			db.prepare(
				"UPDATE push_outbox SET status = 'pending', attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
			).run(attempts, nextAttemptAt, error, ts, id);
		},
		markPushDead(id, attempts, error, ts) {
			if (closed) return;
			db.prepare(
				"UPDATE push_outbox SET status = 'dead', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?",
			).run(attempts, error, ts, id);
		},
		dropPushEndpoint(endpoint) {
			if (closed) return;
			db.prepare("DELETE FROM push_outbox WHERE endpoint = ? AND status = 'pending'").run(endpoint);
		},
		clearDeadForEndpoint(endpoint) {
			if (closed) return;
			db.prepare("DELETE FROM push_outbox WHERE endpoint = ? AND status = 'dead'").run(endpoint);
		},
		forgetTarget(target) {
			if (closed) return;
			db.prepare("DELETE FROM push_outbox WHERE target = ?").run(target);
		},
		pruneFinished(olderThanMs, ts) {
			if (closed) return 0;
			const cutoff = ts - olderThanMs;
			const res = db
				.prepare("DELETE FROM push_outbox WHERE status IN ('delivered', 'dead') AND updated_at < ?")
				.run(cutoff);
			return Number(res.changes);
		},
		outboxStats() {
			if (closed) return { pending: 0, delivered: 0, dead: 0 };
			const rows = db
				.prepare("SELECT status, COUNT(*) AS n FROM push_outbox GROUP BY status")
				.all() as { status: string; n: number }[];
			const stats: PushOutboxStats = { pending: 0, delivered: 0, dead: 0 };
			for (const row of rows) {
				if (row.status === "pending") stats.pending = row.n;
				else if (row.status === "delivered") stats.delivered = row.n;
				else if (row.status === "dead") stats.dead = row.n;
			}
			return stats;
		},
		listDeadLetters(limit = 50) {
			if (closed) return [];
			const rows = db
				.prepare(
					"SELECT id, dedupe_key, target, endpoint, topic, payload_json, status, attempts, next_attempt_at, last_error, created_at, updated_at " +
						"FROM push_outbox WHERE status = 'dead' ORDER BY updated_at DESC LIMIT ?",
				)
				.all(limit) as RawOutboxRow[];
			return rows.map(toOutboxRow);
		},
		close() {
			if (closed) return;
			closed = true;
			db.close();
		},
	};
}

type RawOutboxRow = {
	id: string;
	dedupe_key: string;
	target: string;
	endpoint: string;
	topic: string;
	payload_json: string;
	status: string;
	attempts: number;
	next_attempt_at: number;
	last_error: string | null;
	created_at: number;
	updated_at: number;
};

function toOutboxRow(row: RawOutboxRow): PushOutboxRow {
	return {
		id: row.id,
		dedupeKey: row.dedupe_key,
		target: row.target,
		endpoint: row.endpoint,
		topic: row.topic,
		payloadJson: row.payload_json,
		status: row.status as PushOutboxRow["status"],
		attempts: row.attempts,
		nextAttemptAt: row.next_attempt_at,
		...(row.last_error !== null ? { lastError: row.last_error } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function replacePendingRows(db: DatabaseSync, rows: readonly PendingNotify[]): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		db.exec("DELETE FROM pending_notifies");
		const insert = db.prepare(
			"INSERT OR REPLACE INTO pending_notifies " +
				"(key, target, kind, entry_id, deadline, deferred, blocked_kind, approval_conversation, approval_id) " +
				"VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		for (const row of rows) {
			const key = `${row.kind}:${row.target}:${row.entryId}`;
			insert.run(
				key,
				row.target,
				row.kind,
				row.entryId,
				row.deadline,
				row.deferred ? 1 : 0,
				row.blockedKind ?? null,
				row.approval?.conversation ?? null,
				row.approval?.id ?? null,
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// ignore
		}
		throw error;
	}
}
