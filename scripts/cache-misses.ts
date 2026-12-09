#!/usr/bin/env node
// Which requests missed the prompt cache, and what in the prompt had changed just before them (P3 cache measurement). A
// read-only dev script over one install's data directory: it opens `<dataDir>/state/pibot.sqlite` read-only, reads the
// stored entries of each bot's own conversation, and for every assistant entry that carries `usage` compares the prompt
// sections and tools replayed from the `pi.system` entries before it with those of the request before, so a cold prefix
// is told apart from one that a saved note or a new tool broke.
//
//   node scripts/cache-misses.ts <dataDir> [bot]
//
// It writes nothing at all: no harness (a `Harness.open` recovers tasks and migrates the file), no document and no entry,
// and not one file in the data directory (the read-only test pins that). Two ways in, both side-effect free:
//  - no `-wal` file beside the database (the last writer checkpointed it and closed): opened as `?immutable=1`, which
//    takes no journal and creates none;
//  - a `-wal` file is there (a writer is running, or it died before checkpointing): SQLite would create a
//    `pibot.sqlite-shm` in the data directory to read a WAL database, read-only or not, so the database and its `-wal`
//    are copied into a temp directory and read there, and that directory is removed afterwards. The copy's own `-shm`
//    is created and deleted in temp, and the `-wal` is copied before the database, so a checkpoint landing between the
//    two copies cannot pair a stale database with a newer `-wal`. A copy is a snapshot, not a live view — and this
//    script is for a quiet or post-mortem data directory: a copy taken across a live checkpoint can still tear, so on a
//    running install the output is best-effort.
// Document values are replayed from their revisions with chord's `apply`, as pi-durable's own storage does.
//
// Shapes this depends on (pi-durable 1.8.0, pi-ai 1.8.0):
//  - `pi.system` entries: positional prompt and tool changes. Their model message is a `SystemMessage`
//    (node_modules/@earendil-works/pi-durable/dist/entries.d.ts:10-11, "Positional prompt and tool change: `model` is
//    `[SystemMessage]` with empty `content`"); its `sections` replace or remove (by `null`) named sections, `toolsAdded`
//    adds complete tool definitions and `toolsRemoved` removes them (node_modules/@earendil-works/pi-ai/dist/types.d.ts:
//    373-389). `planSystemEntries` is what writes them, including the remove-all/re-add-all pair when the order would
//    change (dist/harness/prompt.d.ts:14-25, "Plan the `pi.system` entries").
//  - an assistant entry's usage: node_modules/@earendil-works/pi-ai/dist/types.d.ts:408 (`model[0].usage`, with
//    `input`, `cacheRead` and `cacheWrite` at :299-303).
//  - one stored entry: `EntryRecord` (dist/types.d.ts:446-461): `id`, `kind`, `model`, `data`, `head`, `edits`.
//  - documents: the `documents` and `document_revisions` tables, replayed like dist/storage/sqlite/storage.js
//    `materializeDocument`; the bot registry is `pibot.bots` (the index) and `pibot.bot` (a family, one per slug).
//
// The cache rules themselves are usage.ts `cacheShare`/`isCacheMiss`, the same arithmetic the Usage page reports.
//
// Known limits, on purpose: it walks each bot's OWN conversation (a group chat's copy and a fork's inherited entries
// are not followed), it replays every `pi.system` entry in file order (a `head` marker or an `edits` override on a
// baseline entry is not applied, so a section this transcript removed and re-added reads the same as one left alone),
// and it compares sections by name and value, so a change in their ORDER alone is not reported. A folded past month is
// no part of it: entries are never folded.
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { apply } from "@earendil-works/chord/delta";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { cacheShare, isCacheMiss } from "../src/core/usage.ts";

/** One bot's own conversation and one line per stored request, as the script prints them. */
export type CacheMissReport = { slug: string; conversation: number; lines: string[] };

/** A registered bot: what the registry documents say about its chat. */
type Chat = { slug: string; conversationId: number };

/** The prompt a request saw: its sections by name, in order, and its tool names. */
type Prompt = { sections: Map<string, string>; tools: Set<string> };

/** Every bot's chat in the data directory, or only `slug`'s; throws for a missing database or an unknown bot. */
export function cacheMissReports(dataDir: string, slug?: string): CacheMissReport[] {
	const dbPath = path.join(dataDir, "state", "pibot.sqlite");
	if (!existsSync(dbPath)) throw new Error(`no pi-bot database at ${dbPath}`);
	const { source, done } = snapshotSource(dbPath);
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(source, { readOnly: true });
		const reports: CacheMissReport[] = [];
		for (const chat of chats(db, slug)) {
			try {
				reports.push({
					slug: chat.slug,
					conversation: chat.conversationId,
					lines: requestLines(entries(db, chat.conversationId)),
				});
			} catch (error) {
				throw new Error(`${chat.slug}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return reports;
	} finally {
		// `done` runs even when the open itself throws: a temp copy must not outlive it.
		db?.close();
		done();
	}
}

/**
 * Where to read the database from without touching the data directory, and how to clean up after: `immutable=1` in place
 * when there is no `-wal` file, else a temp copy of the database and its `-wal`. The copy is read without `immutable`,
 * which would ignore the `-wal`; SQLite then creates its `-shm` in the temp directory, which `done` removes. A failed
 * copy removes the directory too.
 */
function snapshotSource(dbPath: string): { source: string; done: () => void } {
	if (!existsSync(`${dbPath}-wal`))
		return { source: `${pathToFileURL(dbPath).href}?immutable=1`, done: () => {} };
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cache-misses-"));
	try {
		const copy = path.join(dir, "pibot.sqlite");
		// The `-wal` first, so an intervening checkpoint cannot pair a stale database with a newer `-wal` (see the header).
		copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
		copyFileSync(dbPath, copy);
		return { source: copy, done: () => rmSync(dir, { recursive: true, force: true }) };
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

/** Which conversations to report: the registry's order, or the one `slug`. */
function chats(db: DatabaseSync, slug: string | undefined): Chat[] {
	const index = docValue(db, "pibot.bots") as { slugs?: unknown } | undefined;
	const slugs = Array.isArray(index?.slugs) ? index.slugs.filter((s) => typeof s === "string") : [];
	const found: Chat[] = [];
	for (const candidate of slugs) {
		const bot = docValue(db, "pibot.bot", candidate) as
			| { slug?: unknown; conversationId?: unknown }
			| undefined;
		if (!bot || typeof bot.slug !== "string" || typeof bot.conversationId !== "number") continue;
		if (bot.conversationId === 0) continue; // never written
		if (slug !== undefined && bot.slug !== slug) continue;
		found.push({ slug: bot.slug, conversationId: bot.conversationId });
	}
	if (slug !== undefined && found.length === 0)
		throw new Error(`unknown bot ${JSON.stringify(slug)} in this data directory`);
	return found;
}

/** One conversation's stored entries, oldest first. */
function entries(db: DatabaseSync, conversationId: number): EntryRecord[] {
	const rows = db
		.prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC")
		.all(conversationId) as { record: string }[];
	return rows.map((row) => JSON.parse(row.record) as EntryRecord);
}

/** One line per request: its cached share, then what changed in the prompt since the request before it. */
export function requestLines(records: readonly EntryRecord[]): string[] {
	const lines: string[] = [];
	const prompt: Prompt = { sections: new Map(), tools: new Set() };
	let previous: Prompt | undefined;
	let toolResults = 0;
	let requests = 0;
	// Compaction and reset messages arrive as their own entries: they rebuild the context from a summary or a handoff.
	const notes: string[] = [];
	for (const entry of records) {
		const message = entry.model?.[0];
		if (entry.kind === "pi.system" && message?.role === "system") {
			applySystem(message, prompt);
			continue;
		}
		if (entry.kind === "pi.compaction") notes.push("the conversation was compacted");
		if (entry.kind === "pi.reset") notes.push("the conversation was reset");
		if (entry.kind === "pi.tool-result") toolResults += 1;
		if (message?.role !== "assistant" || message.usage === undefined) continue;
		const promptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
		if (promptTokens === 0 && message.usage.output === 0) continue; // an attempt that never reached the provider
		requests += 1;
		const after =
			previous === undefined
				? "a cold start"
				: `after ${promptDiff(previous, prompt, toolResults, notes)}`;
		lines.push(
			`req ${requests}: ${Math.round(cacheShare(message.usage) * 100)}% cached of ${promptTokens} prompt tokens, ${after}${isCacheMiss(message.usage) ? " (miss)" : ""}`,
		);
		// The snapshot is taken at the request: only what comes after it can change the next prompt.
		previous = { sections: new Map(prompt.sections), tools: new Set(prompt.tools) };
		toolResults = 0;
		notes.length = 0;
	}
	return lines;
}

/** What changed between two prompts, as "[memory] changed", "tools +1", "3 tool results"; "no prompt change" for none. */
function promptDiff(
	before: Prompt,
	after: Prompt,
	toolResults: number,
	notes: readonly string[],
): string {
	const parts = [...notes];
	for (const [key, value] of after.sections) {
		const shown = before.sections.get(key);
		if (shown === undefined) parts.push(`[${key}] added`);
		else if (shown !== value) parts.push(`[${key}] changed`);
	}
	for (const key of before.sections.keys())
		if (!after.sections.has(key)) parts.push(`[${key}] removed`);
	const added = [...after.tools].filter((name) => !before.tools.has(name)).length;
	const removed = [...before.tools].filter((name) => !after.tools.has(name)).length;
	if (added > 0) parts.push(`tools +${added}`);
	if (removed > 0) parts.push(`tools -${removed}`);
	// Tool results lengthen the prompt without breaking its prefix, so they are worth telling apart from a prompt change.
	if (toolResults > 0)
		parts.push(`${toolResults} tool ${toolResults === 1 ? "result" : "results"}`);
	return parts.length === 0 ? "no prompt change" : parts.join(", ");
}

/** Replays one `pi.system` message into `prompt`: section patches apply in place, `null` removes, tools add and remove. */
function applySystem(
	message: {
		sections?: Record<string, string | null>;
		toolsAdded?: unknown[];
		toolsRemoved?: unknown[];
	},
	prompt: Prompt,
): void {
	for (const [key, value] of Object.entries(message.sections ?? {})) {
		if (value === null) prompt.sections.delete(key);
		else prompt.sections.set(key, value);
	}
	for (const tool of message.toolsRemoved ?? []) {
		const name = toolName(tool);
		if (name !== undefined) prompt.tools.delete(name);
	}
	for (const tool of message.toolsAdded ?? []) {
		const name = toolName(tool);
		if (name !== undefined) prompt.tools.add(name);
	}
}

/** A tool's name in a `toolsAdded` definition or a `toolsRemoved` reference, when it has one. */
function toolName(tool: unknown): string | undefined {
	const name = (tool as { name?: unknown } | undefined)?.name;
	return typeof name === "string" ? name : undefined;
}

/** One document's current value, replayed from its revisions as pi-durable's storage does; `undefined` when absent. */
function docValue(db: DatabaseSync, kind: string, key?: string): unknown {
	// pi-durable 1.8.0 stores `kind` and `key_value` as plain strings (dist/storage/sqlite/rows.js:21-24);
	// 1.7.0 JSON-encoded them, so match both for read-only reads of pre-migration databases.
	const rawKey = key ?? "";
	const row = db
		.prepare(
			`SELECT id FROM documents
			 WHERE kind IN (?, ?) AND scope_kind = 'session' AND key_value IN (?, ?) AND retired_at IS NULL
			 ORDER BY id DESC LIMIT 1`,
		)
		.get(kind, JSON.stringify(kind), rawKey, JSON.stringify(rawKey)) as { id: number } | undefined;
	if (row === undefined) return undefined;
	const revisions = db
		.prepare(
			"SELECT kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq ASC",
		)
		.all(row.id) as { kind: string; version: number; content: string }[];
	let value: unknown;
	let version: number | undefined;
	for (const revision of revisions) {
		if (revision.kind === "base") {
			value = JSON.parse(revision.content);
			version = revision.version;
			continue;
		}
		if (revision.version !== version)
			throw new Error(`document ${row.id} crosses a stored version boundary without a base`);
		value = apply(value, JSON.parse(revision.content));
	}
	return value;
}

/** The command line's arguments, or the usage message on stderr. */
function usage(): never {
	console.error("usage: node scripts/cache-misses.ts <dataDir> [bot]");
	console.error(
		"  reads <dataDir>/state/pibot.sqlite read-only and writes nothing; [bot] defaults to every bot",
	);
	process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [dataDir, slug, ...rest] = process.argv.slice(2);
	if (dataDir === undefined || dataDir.trim() === "" || rest.length > 0) usage();
	let reports: CacheMissReport[];
	try {
		reports = cacheMissReports(dataDir, slug);
	} catch (error) {
		console.error(`cache-misses: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(2);
	}
	for (const report of reports) {
		console.log(`${report.slug} (conversation ${report.conversation}):`);
		if (report.lines.length === 0) console.log("no request with usage is stored here");
		for (const line of report.lines) console.log(line);
	}
}
