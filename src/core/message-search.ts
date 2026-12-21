// Derived FTS5 cross-bot and group-chat message search index (`<stateDir>/search.sqlite`, 0600, excluded from backup).
// Live updates subscribe via `Harness.observeCommits` (`@earendil-works/pi-durable/dist/types.d.ts:1124-1135`):
// `advance` stays synchronous, never calls Session APIs, and never throws (a throw permanently detaches the observer).
import { rmSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	CommitObservation,
	Cursor,
	EntryId,
	EntryRecord,
	Harness,
} from "@earendil-works/pi-durable";
import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import type { SearchMessageHit, SearchMessagesResponse, SearchScope } from "../shared/search.ts";
import { botBySlug, botForConversation, listBots } from "./bots.ts";
import { openPrivateWalDb } from "./notify-db.ts";
import { listRooms, ROOM_MSG_KIND, readRoom, roomTitle } from "./rooms-store.ts";
import { isQuietAnswer } from "./routines.ts";
import { messageText } from "./text.ts";
import { buildSearchSnippet, normalizeSearchText, tokenizeSearchQuery } from "./text-search.ts";
import { userEntryText } from "./user-input.ts";

const ctx = BACKGROUND_CONTEXT;

/** Derived index file inside `<dataDir>/state/` (rebuilt automatically when missing or corrupt). */
export const SEARCH_DB_FILE = "search.sqlite";
const SCHEMA_VERSION = "1";
const BACKFILL_PAGE = 200;
const MAX_QUERY_CHARS = 200;
const MAX_QUERY_TERMS = 16;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

export type { SearchMessageHit, SearchMessagesResponse, SearchScope };

/** Options for `createMessageSearch`. */
export type MessageSearchOptions = {
	stateDir: string;
};

/** Cross-bot and group-chat derived full-text message search index. */
export type MessageSearch = {
	/** Attach to the opened harness, start non-blocking backfill, and observe new commits. */
	attach(harness: Harness): void;
	/** Search indexed bot and room messages with Vietnamese accent and `đ`/`Đ` folding. */
	search(options: {
		query: string;
		scope?: SearchScope;
		limit?: number;
	}): Promise<SearchMessagesResponse>;
	/** Remove indexed rows for a deleted bot slug (1:1 only; room logs stay) or `room:<id>`. */
	forget(target: string): void;
	/** Wait for currently queued backfill and live-index tasks to settle. */
	flush(): Promise<void>;
	/** Detach observer, stop pending writes, and close `search.sqlite`. */
	close(): Promise<void>;
};

type DocRow = {
	conversation_id: number;
	entry_id: number;
	target_kind: "bot" | "room";
	target_id: string;
	author_kind: "user" | "bot";
	author_slug: string;
	author_name: string;
	text: string;
	at: number | null;
};

type IndexableDoc = {
	conversationId: number;
	entryId: number;
	targetKind: "bot" | "room";
	targetId: string;
	authorKind: "user" | "bot";
	authorSlug: string;
	authorName: string;
	text: string;
	folded: string;
	at: number | null;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS search_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS search_docs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	conversation_id INTEGER NOT NULL,
	entry_id INTEGER NOT NULL,
	target_kind TEXT NOT NULL,
	target_id TEXT NOT NULL,
	author_kind TEXT NOT NULL,
	author_slug TEXT NOT NULL DEFAULT '',
	author_name TEXT NOT NULL,
	text TEXT NOT NULL,
	folded TEXT NOT NULL,
	at INTEGER,
	UNIQUE(conversation_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_search_docs_target ON search_docs(target_kind, target_id);
CREATE INDEX IF NOT EXISTS idx_search_docs_conv ON search_docs(conversation_id);
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
	folded,
	content='search_docs',
	content_rowid='id',
	tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
	INSERT INTO search_fts(rowid, folded) VALUES (new.id, new.folded);
END;
CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
	INSERT INTO search_fts(search_fts, rowid, folded) VALUES ('delete', old.id, old.folded);
END;
CREATE TABLE IF NOT EXISTS search_watermarks (
	conversation_id INTEGER PRIMARY KEY,
	last_entry_id INTEGER NOT NULL
);
`;

function botDisplayName(bot: { name: string; slug: string }): string {
	return bot.name.trim() || bot.slug.charAt(0).toUpperCase() + bot.slug.slice(1);
}

function removeDbFiles(stateDir: string): void {
	const dbPath = path.join(stateDir, SEARCH_DB_FILE);
	rmSync(dbPath, { force: true });
	rmSync(`${dbPath}-wal`, { force: true });
	rmSync(`${dbPath}-shm`, { force: true });
}

function verifySchemaAndHealth(db: DatabaseSync): boolean {
	try {
		const metaTable = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'search_meta'")
			.get() as { name: string } | undefined;
		if (metaTable) {
			const row = db.prepare("SELECT value FROM search_meta WHERE key = 'schema_version'").get() as
				| { value: string }
				| undefined;
			if (row && row.value !== SCHEMA_VERSION) return false;
		}
		const check = db.prepare("PRAGMA quick_check(1)").get() as { quick_check?: string } | undefined;
		if (check?.quick_check !== "ok") return false;
		const ftsTable = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'search_fts'")
			.get() as { name: string } | undefined;
		if (ftsTable) {
			db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ? LIMIT 1").all('"probe"');
		}
		return true;
	} catch {
		return false;
	}
}

function openSearchDb(stateDir: string): DatabaseSync {
	for (let attempt = 0; attempt < 2; attempt++) {
		let db: DatabaseSync | undefined;
		try {
			db = openPrivateWalDb(stateDir, SEARCH_DB_FILE).db;
			if (!verifySchemaAndHealth(db)) {
				db.close();
				db = undefined;
				if (attempt === 0) {
					removeDbFiles(stateDir);
					continue;
				}
				throw new Error("search index health check failed after rebuild");
			}
			db.exec(SCHEMA_SQL);
			db.prepare(
				"INSERT INTO search_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			).run(SCHEMA_VERSION);
			return db;
		} catch (error) {
			try {
				db?.close();
			} catch {
				// Ignore close failure while recovering or rethrowing.
			}
			if (attempt === 0) {
				removeDbFiles(stateDir);
				continue;
			}
			throw error;
		}
	}
	throw new Error("failed to open search index");
}

function finiteAtOf(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null;
}

function entryDataAt(entry: EntryRecord): number | null {
	if (entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) {
		return finiteAtOf((entry.data as Record<string, unknown>).at);
	}
	return null;
}

function toBotDoc(
	slug: string,
	conversationId: number,
	entry: EntryRecord,
): IndexableDoc | undefined {
	const entryId = Number(entry.id);
	if (!Number.isSafeInteger(entryId) || entryId <= 0) return undefined;

	const typed = userEntryText(entry);
	if (typed !== undefined) {
		if (typed.trim() === "") return undefined;
		const at = entryDataAt(entry) ?? finiteAtOf(entry.model?.[0]?.timestamp);
		return {
			conversationId,
			entryId,
			targetKind: "bot",
			targetId: slug,
			authorKind: "user",
			authorSlug: "",
			authorName: "",
			text: typed,
			folded: normalizeSearchText(typed),
			at,
		};
	}

	if (UserEntry.is(entry)) {
		const message = entry.model?.[0];
		if (message?.role !== "user") return undefined;
		const text = messageText(message);
		if (text.trim() === "") return undefined;
		return {
			conversationId,
			entryId,
			targetKind: "bot",
			targetId: slug,
			authorKind: "user",
			authorSlug: "",
			authorName: "",
			text,
			folded: normalizeSearchText(text),
			at: finiteAtOf(message.timestamp),
		};
	}

	if (AssistantEntry.is(entry)) {
		const message = entry.model?.[0];
		if (message?.role !== "assistant") return undefined;
		if (
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			message.stopReason === "toolUse"
		) {
			return undefined;
		}
		const text = messageText(message);
		if (text.trim() === "" || isQuietAnswer(text)) return undefined;
		return {
			conversationId,
			entryId,
			targetKind: "bot",
			targetId: slug,
			authorKind: "bot",
			authorSlug: slug,
			authorName: "",
			text,
			folded: normalizeSearchText(text),
			at: finiteAtOf(message.timestamp),
		};
	}

	return undefined;
}

function toRoomDoc(
	roomId: string,
	conversationId: number,
	entry: EntryRecord,
): IndexableDoc | undefined {
	if (entry.kind !== ROOM_MSG_KIND) return undefined;
	const entryId = Number(entry.id);
	if (!Number.isSafeInteger(entryId) || entryId <= 0) return undefined;
	const data =
		entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
			? (entry.data as Record<string, unknown>)
			: undefined;
	if (!data || typeof data.text !== "string" || data.text.trim() === "") return undefined;
	const from = typeof data.from === "string" ? data.from : "";
	if (from === "") return undefined;
	const isUser = from === "user";
	const authorName = isUser ? "" : typeof data.name === "string" ? data.name : from;
	return {
		conversationId,
		entryId,
		targetKind: "room",
		targetId: roomId,
		authorKind: isUser ? "user" : "bot",
		authorSlug: isUser ? "" : from,
		authorName,
		text: data.text,
		folded: normalizeSearchText(data.text),
		at: finiteAtOf(data.at),
	};
}

function buildFtsQuery(terms: readonly string[]): string {
	return terms.map((term) => `"${term.replaceAll('"', "")}"*`).join(" ");
}

/** Create a derived `<stateDir>/search.sqlite` FTS5 index that stays excluded from backups and rebuilds safely. */
export function createMessageSearch(options: MessageSearchOptions): MessageSearch {
	const db = openSearchDb(options.stateDir);
	let harness: Harness | undefined;
	let observation: CommitObservation | undefined;
	let closing = false;
	let closed = false;
	let indexing = false;
	let backfillPromise: Promise<void> | undefined;
	let queue: Promise<void> = Promise.resolve();
	// Tracks forgotten targets so a backfill/live job queued before forget() never resurrects deleted rows.
	const targetVersions = new Map<string, number>();

	const targetKey = (kind: "bot" | "room", id: string): string => `${kind}:${id}`;
	const versionOf = (kind: "bot" | "room", id: string): number =>
		targetVersions.get(targetKey(kind, id)) ?? 0;

	const enqueue = (work: () => Promise<void> | void): Promise<void> => {
		const next = queue.then(async () => {
			if (closing || closed) return;
			await work();
		});
		queue = next.catch(() => {});
		return next;
	};

	const insertStmt = db.prepare(`
		INSERT INTO search_docs (
			conversation_id, entry_id, target_kind, target_id,
			author_kind, author_slug, author_name, text, folded, at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(conversation_id, entry_id) DO NOTHING
	`);
	const getWatermarkStmt = db.prepare(
		"SELECT last_entry_id FROM search_watermarks WHERE conversation_id = ?",
	);
	const setWatermarkStmt = db.prepare(`
		INSERT INTO search_watermarks (conversation_id, last_entry_id) VALUES (?, ?)
		ON CONFLICT(conversation_id) DO UPDATE SET last_entry_id = excluded.last_entry_id
	`);
	const deleteConvDocsStmt = db.prepare("DELETE FROM search_docs WHERE conversation_id = ?");
	const deleteConvWatermarkStmt = db.prepare(
		"DELETE FROM search_watermarks WHERE conversation_id = ?",
	);

	const runInTx = (fn: () => void): void => {
		db.exec("BEGIN IMMEDIATE");
		try {
			fn();
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failure while propagating the original error.
			}
			throw error;
		}
	};

	const insertDoc = (doc: IndexableDoc): void => {
		insertStmt.run(
			doc.conversationId,
			doc.entryId,
			doc.targetKind,
			doc.targetId,
			doc.authorKind,
			doc.authorSlug,
			doc.authorName,
			doc.text,
			doc.folded,
			doc.at,
		);
	};

	const deleteTarget = (kind: "bot" | "room", id: string): void => {
		runInTx(() => {
			const convRows = db
				.prepare(
					"SELECT DISTINCT conversation_id FROM search_docs WHERE target_kind = ? AND target_id = ?",
				)
				.all(kind, id) as { conversation_id: number }[];
			db.prepare("DELETE FROM search_docs WHERE target_kind = ? AND target_id = ?").run(kind, id);
			for (const row of convRows) {
				deleteConvWatermarkStmt.run(row.conversation_id);
			}
		});
	};

	const backfillConversation = async (target: {
		kind: "bot" | "room";
		id: string;
		conversationId: number;
		startVersion: number;
	}): Promise<void> => {
		if (!harness || closing || closed) return;
		const conv = await harness.conversation(
			target.conversationId as unknown as Parameters<Harness["conversation"]>[0],
			ctx,
		);
		if (!conv) return;

		const newest = (await conv.entries({ order: "descending" }, 1, undefined, ctx)).items[0];
		const newestId = newest ? Number(newest.id) : 0;

		let watermark = 0;
		await enqueue(() => {
			if (versionOf(target.kind, target.id) !== target.startVersion) return;
			const row = getWatermarkStmt.get(target.conversationId) as
				| { last_entry_id: number }
				| undefined;
			watermark = row?.last_entry_id ?? 0;
			// Handle manual pibot.sqlite swaps/truncations where the newest entry fell behind the stored watermark.
			if (watermark > 0 && newestId < watermark) {
				runInTx(() => {
					deleteConvDocsStmt.run(target.conversationId);
					deleteConvWatermarkStmt.run(target.conversationId);
				});
				watermark = 0;
			}
		});

		if (newestId === 0 || newestId <= watermark) return;

		let cursor: Cursor | undefined;
		const minEntryId = watermark > 0 ? ((watermark + 1) as EntryId) : undefined;
		while (!closing && !closed && harness) {
			if (versionOf(target.kind, target.id) !== target.startVersion) return;
			const page = await conv.entries(
				{ order: "ascending", ...(minEntryId !== undefined ? { minEntryId } : {}) },
				BACKFILL_PAGE,
				cursor,
				ctx,
			);
			if (page.items.length === 0) break;

			const docs: IndexableDoc[] = [];
			let lastId = watermark;
			for (const entry of page.items) {
				const entryId = Number(entry.id);
				if (entryId > lastId) lastId = entryId;
				const doc =
					target.kind === "bot"
						? toBotDoc(target.id, target.conversationId, entry)
						: toRoomDoc(target.id, target.conversationId, entry);
				if (doc) docs.push(doc);
			}

			await enqueue(async () => {
				if (closing || closed || !harness) return;
				if (versionOf(target.kind, target.id) !== target.startVersion) return;
				// Re-check target existence right before committing so deletes during backfill never resurrect rows.
				if (target.kind === "bot") {
					const bot = await botBySlug(harness, target.id);
					if (!bot || Number(bot.conversationId) !== target.conversationId) return;
				} else {
					const room = await readRoom(harness, target.id);
					if (!room || room.logConversation !== target.conversationId) return;
				}
				runInTx(() => {
					for (const doc of docs) insertDoc(doc);
					// Only sequential ascending backfill advances `search_watermarks`, never live commits.
					setWatermarkStmt.run(target.conversationId, lastId);
				});
			});

			watermark = lastId;
			if (!page.next) break;
			cursor = page.next;
		}
	};

	const runBackfill = async (): Promise<void> => {
		if (!harness || closing || closed) return;
		indexing = true;
		try {
			const [bots, rooms] = await Promise.all([listBots(harness), listRooms(harness)]);
			for (const bot of bots) {
				if (closing || closed) return;
				await backfillConversation({
					kind: "bot",
					id: bot.slug,
					conversationId: Number(bot.conversationId),
					startVersion: versionOf("bot", bot.slug),
				});
			}
			for (const room of rooms) {
				if (closing || closed) return;
				await backfillConversation({
					kind: "room",
					id: room.id,
					conversationId: room.logConversation,
					startVersion: versionOf("room", room.id),
				});
			}
		} catch {
			// Backfill failure must never crash startup; live commits and next restart keep indexing.
		} finally {
			indexing = false;
		}
	};

	const indexLiveEntry = async (entry: EntryRecord): Promise<void> => {
		if (!harness || closing || closed) return;
		const convId = Number(entry.conversationId);
		const bot = await botForConversation(harness, entry.conversationId);
		if (closing || closed) return;
		if (bot && Number(bot.conversationId) === convId) {
			const doc = toBotDoc(bot.slug, convId, entry);
			if (!doc) return;
			// Do not advance `search_watermarks` here so concurrent backfill cannot skip earlier entries.
			insertDoc(doc);
			return;
		}
		if (entry.kind !== ROOM_MSG_KIND) return;
		const rooms = await listRooms(harness);
		if (closing || closed) return;
		const room = rooms.find((candidate) => candidate.logConversation === convId);
		if (!room) return;
		const doc = toRoomDoc(room.id, convId, entry);
		if (!doc) return;
		insertDoc(doc);
	};

	return {
		attach: (opened) => {
			harness = opened;
			observation?.detach();
			observation = opened.observeCommits({
				advance: (publication) => {
					try {
						if (closing || closed) return;
						for (const change of publication.changes) {
							if (change.type !== "entry") continue;
							const entry = change.value;
							void enqueue(() => indexLiveEntry(entry)).catch(() => {});
						}
					} catch {
						// Never throw out of advance: pi-durable permanently detaches throwing observers.
					}
				},
				end: () => {},
			});
			backfillPromise = runBackfill();
		},

		search: async ({ query, scope = { kind: "all" }, limit = DEFAULT_LIMIT }) => {
			const trimmed = query.slice(0, MAX_QUERY_CHARS).trim();
			if (!harness || closing || closed || trimmed.length < 2) {
				return { query: trimmed, results: [], ...(indexing ? { indexing: true } : {}) };
			}
			const terms = tokenizeSearchQuery(trimmed, MAX_QUERY_TERMS);
			if (terms.length === 0) {
				return { query: trimmed, results: [], ...(indexing ? { indexing: true } : {}) };
			}
			const clampedLimit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
			const candidateLimit = Math.min(clampedLimit * 3, 150);
			const ftsQuery = buildFtsQuery(terms);
			const params: (string | number)[] = [ftsQuery];
			let scopeClause = "";
			if (scope.kind === "bot") {
				scopeClause = " AND d.target_kind = 'bot' AND d.target_id = ?";
				params.push(scope.slug);
			} else if (scope.kind === "room") {
				scopeClause = " AND d.target_kind = 'room' AND d.target_id = ?";
				params.push(scope.id);
			}
			params.push(candidateLimit);
			const rows = db
				.prepare(`
					SELECT d.conversation_id, d.entry_id, d.target_kind, d.target_id,
					       d.author_kind, d.author_slug, d.author_name, d.text, d.at
					FROM search_fts
					JOIN search_docs d ON d.id = search_fts.rowid
					WHERE search_fts MATCH ?${scopeClause}
					ORDER BY bm25(search_fts), COALESCE(d.at, 0) DESC, d.entry_id DESC
					LIMIT ?
				`)
				.all(...params) as DocRow[];

			const [bots, rooms] = await Promise.all([listBots(harness), listRooms(harness)]);
			const botNames = new Map(bots.map((bot) => [bot.slug, botDisplayName(bot)]));
			const roomNames = new Map(
				rooms.map((room) => [
					room.id,
					roomTitle(
						room,
						room.members.map((slug) => botNames.get(slug) ?? slug),
					),
				]),
			);

			const results: SearchMessageHit[] = [];
			for (const row of rows) {
				if (results.length >= clampedLimit) break;
				if (row.target_kind === "bot") {
					const targetName = botNames.get(row.target_id);
					if (targetName === undefined) continue;
					results.push({
						kind: "bot",
						target: row.target_id,
						targetName,
						entryId: row.entry_id,
						authorKind: row.author_kind,
						...(row.author_kind === "bot" ? { authorName: targetName } : {}),
						snippet: buildSearchSnippet(row.text, terms),
						...(row.at !== null ? { at: row.at } : {}),
					});
				} else {
					const targetName = roomNames.get(row.target_id);
					if (targetName === undefined) continue;
					const resolvedAuthor =
						row.author_kind === "bot"
							? (botNames.get(row.author_slug) ?? (row.author_name || row.author_slug))
							: undefined;
					results.push({
						kind: "room",
						target: row.target_id,
						targetName,
						entryId: row.entry_id,
						authorKind: row.author_kind,
						...(resolvedAuthor ? { authorName: resolvedAuthor } : {}),
						snippet: buildSearchSnippet(row.text, terms),
						...(row.at !== null ? { at: row.at } : {}),
					});
				}
			}
			return { query: trimmed, results, ...(indexing ? { indexing: true } : {}) };
		},

		forget: (target) => {
			if (closing || closed) return;
			const kind: "bot" | "room" = target.startsWith("room:") ? "room" : "bot";
			const id = kind === "room" ? target.slice("room:".length) : target;
			const key = targetKey(kind, id);
			targetVersions.set(key, (targetVersions.get(key) ?? 0) + 1);
			void enqueue(() => deleteTarget(kind, id)).catch(() => {});
		},

		flush: async () => {
			await backfillPromise;
			await queue;
		},

		close: async () => {
			if (closed) return;
			closing = true;
			observation?.detach();
			await backfillPromise?.catch(() => {});
			await queue.catch(() => {});
			if (!closed) {
				closed = true;
				try {
					db.close();
				} catch {
					// Ignore close errors during shutdown.
				}
			}
		},
	};
}
