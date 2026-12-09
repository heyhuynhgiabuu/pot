// Reading the run trace back, slice S2: `pi-bot trace` prints what the bots did, in plain words, from
// `<dataDir>/state/trace.sqlite` — never through a harness (one would recover tasks and migrate files). The store is
// opened read-only with chord's `openTelemetryStore`; a live install's `-wal` is first copied aside, exactly as
// scripts/cache-misses.ts does for pibot.sqlite, so not one byte of the data directory is written. The bot registry
// (which conversation belongs to which bot) is replayed from pibot.sqlite's document revisions the same way.
//
// What a trace is: one run of one bot — everything after one submission until its answer or its failure. The root span
// is `pi.durable.submit`; its `pi.durable.entry` event says what woke the bot (a message, a routine, a teammate's
// answer). Child phases (`pi.durable.phase`) are the run's steps, `pi.ai.request` spans the model calls inside them.
// A background job's own run is a trace of its own, linked back to the run that started it.

import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { apply } from "@earendil-works/chord/delta";
import { openTelemetryStore } from "@earendil-works/chord/telemetry-sqlite/node";
import { BOT_ATTRIBUTE, CHORD_ID, ERROR_NAMES, SLUG } from "./run-trace.ts";

// Derived from chord's telemetry store return type so nothing imports pi-telemetry directly (matches run-trace.ts).
type TelemetryStore = Awaited<ReturnType<typeof openTelemetryStore>>;
type StoredTrace = NonNullable<Awaited<ReturnType<TelemetryStore["getTrace"]>>>;
type StoredSpan = StoredTrace["spans"][number];

/** Plain error returned to the UI when state/trace.sqlite is damaged or unreadable (no raw SQL text). */
export const CORRUPT_TRACE_MESSAGE =
	"The trace file can't be read. Delete state/trace.sqlite to start fresh.";

/** Closed set of run outcomes exposed by the trace web API. */
export type TraceOutcome = "done" | "unanswered" | "error";

/** One run summary projected under Layer-2 validation for GET /api/traces. */
export type TraceRunSummary = {
	traceId: string;
	shortId: string;
	bot: string;
	startedMs: number;
	durationMs: number;
	outcome: TraceOutcome;
	woke: string;
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
};

/** Closed set of step kinds exposed by GET /api/traces/:id. */
export type TraceStepKind = "thinking" | "model" | "tool" | "compaction" | "task" | "other";

/** One validated step inside a run detail. */
export type TraceStepDto = {
	depth: number;
	kind: TraceStepKind;
	label: string;
	offsetMs: number;
	durationMs: number;
	status: "ok" | "error";
	errorName?: string;
	model?: string;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
};

/** One validated handoff reference between traces (`telemetry_spans.links`). */
export type TraceHandoffDto = {
	traceId: string;
	shortId: string;
	bot: string;
};

/** One run with its validated step tree and cross-bot handoff links. */
export type TraceRunDetail = TraceRunSummary & {
	steps: TraceStepDto[];
	linkedFrom: TraceHandoffDto[];
	linkedTo: TraceHandoffDto[];
};

/** One page of runs from `readTracePage`; `corrupt` is set when the SQLite file cannot be parsed. */
export type TracePageResult = {
	runs: TraceRunSummary[];
	cursor?: string;
	corrupt?: string;
};

/** One run, digested for printing: its header facts and its steps in tree order. */
export type TraceDigest = {
	traceId: string;
	/** Short prefix for the eye (`a1b2:1` style is long; the first 8 of the uuid are plenty). */
	shortId: string;
	bot: string;
	startedMs: number;
	durationMs: number;
	/** `done`, `unanswered`, `error` — the run's own end, from the deepest submission event or the worst status. */
	outcome: string;
	/** What woke the bot, in plain words. */
	woke: string;
	/** Model usage summed over the run's requests. */
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** The run's steps, already indented for printing. */
	lines: string[];
};

/** What an entry kind means as the reason a bot woke. The kinds are pi-bot's own entry kinds (user-input.ts &c). */
const WOKE: Readonly<Record<string, string>> = {
	"pi.user": "a message from the user",
	"pibot.user": "a message from the user",
	"pibot.room": "a room message",
	"pibot.routine": "a routine",
	"pibot.routine-missed": "a routine catching up",
	"pibot.ask": "a question from another bot",
	"pibot.ask-reply": "an answer from another bot",
	"pibot.job-wake": "a finished job",
	"pi.system": "a prompt change",
};

/** `7d6e:1` of `7d6e1a89-…:1` — the scope's head and the counter: two traces of one page never share it. */
function shortId(traceId: string): string {
	const counter = traceId.includes(":") ? traceId.slice(traceId.lastIndexOf(":") + 1) : "";
	return counter === "" ? traceId.slice(0, 8) : `${traceId.slice(0, 4)}:${counter}`;
}

/** `1.2s`, `340ms` — one decimal, never the raw microseconds the store keeps. */
function durationText(ms: number): string {
	return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(1, Math.round(ms))}ms`;
}

/** `7.4k` for 7391, `512` for 512: token counts in the shape people scan them. */
function countText(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(Math.round(n));
}

/** `$0.02`, or nothing for zero: a cost of zero is the norm in tests and with subscriptions. */
function costText(cost: number): string {
	return cost > 0 ? `$${cost.toFixed(2)}` : "";
}

/** The span tree of one trace as indented plain lines, oldest root first. */
function treeLines(trace: StoredTrace): string[] {
	const children = new Map<string | undefined, StoredSpan[]>();
	for (const span of trace.spans) {
		const key = span.parentId;
		const list = children.get(key) ?? [];
		list.push(span);
		children.set(key, list);
	}
	const lines: string[] = [];
	const walk = (span: StoredSpan, depth: number): void => {
		const line = spanLine(span);
		if (line !== undefined) lines.push(`${"  ".repeat(depth)}${line}`);
		for (const child of children.get(span.id) ?? [])
			walk(child, depth + (line === undefined ? 0 : 1));
	};
	// Roots: spans without a parent inside the trace (the submit; an extracted parent is never stored in the same trace).
	for (const root of children.get(undefined) ?? []) walk(root, 0);
	return lines;
}

/** One span as one plain line, or `undefined` for a span that only structures the tree (kept flat, depth unchanged). */
function spanLine(span: StoredSpan): string | undefined {
	const ms = durationText(span.endedMs - span.startedMs);
	const failed = span.status.status === "error" ? " — failed" : "";
	if (span.name === "pi.durable.submit") {
		return `submission ${String(span.attributes["submission.id"] ?? "")} (${String(span.attributes["submission.type"] ?? "run")})`;
	}
	if (span.name === "pi.ai.request") {
		const parts = [
			`${String(span.attributes.provider ?? "?")}/${String(span.attributes.model ?? "?")}`,
			span.attributes.stop !== undefined ? `stop=${String(span.attributes.stop)}` : "",
			`in ${countText(Number(span.attributes["usage.input"] ?? 0) + Number(span.attributes["usage.cache_read"] ?? 0) + Number(span.attributes["usage.cache_write"] ?? 0))}`,
			`out ${countText(Number(span.attributes["usage.output"] ?? 0))}`,
			costText(Number(span.attributes["cost.total"] ?? 0)),
			ms,
		].filter((part) => part !== "");
		return `model request: ${parts.join(", ")}${failed}`;
	}
	if (span.name === "pi.durable.phase") {
		const task = String(span.attributes["task.name"] ?? "");
		const phase = String(span.attributes.phase ?? "");
		if (task === "pi.tool") {
			return `tool ${String(span.attributes["tool.name"] ?? "?")} — ${String(span.attributes.outcome ?? "?")}, ${ms}${failed}`;
		}
		if (task === "pi.generation") {
			if (phase === "prepare") return undefined; // scaffold: the request inside it is what matters
			const attempt = Number(span.attributes.attempt ?? 1);
			const retried = attempt > 1 ? ` (attempt ${attempt})` : "";
			if (phase === "request")
				return `thinking${retried} — ${String(span.attributes.outcome ?? "?")}, ${ms}${failed}`;
			if (phase === "tools") return undefined;
			return `${task} ${phase} — ${String(span.attributes.outcome ?? "?")}, ${ms}${failed}`;
		}
		if (task === "pi.compaction") return `compacting the past — ${ms}${failed}`;
		// A pi-bot task (pibot.job-run, pibot.ask-reply-deliver, …): the name without the prefix reads plainly.
		return `${task.replace(/^pibot\./, "")} ${phase} — ${String(span.attributes.outcome ?? "?")}, ${ms}${failed}`;
	}
	return `${span.name} — ${ms}${failed}`;
}

/** The run's end: the last `pi.durable.submission` event's status wins; else the worst span status. */
function outcomeOf(trace: StoredTrace): string {
	let outcome = "";
	for (const span of trace.spans) {
		for (const event of span.events) {
			if (event.name === "pi.durable.submission" && typeof event.attributes.status === "string") {
				outcome = event.attributes.status;
			}
		}
	}
	if (outcome !== "") return outcome;
	return trace.spans.some((span) => span.status.status === "error") ? "error" : "done";
}

/** What woke the bot: the submit span's entry kind, in plain words. */
function wokeOf(trace: StoredTrace): string {
	const submit = trace.spans.find((span) => span.name === "pi.durable.submit");
	const event = submit?.events.find((entry) => entry.name === "pi.durable.entry");
	const kind =
		typeof event?.attributes["entry.kind"] === "string" ? event.attributes["entry.kind"] : "";
	if (kind === "") return "a submission";
	return WOKE[kind] ?? kind.replace(/^pi(?:bot)?\./, "").replaceAll("-", " ");
}

/** Whose run this is: the `pibot.bot` attribute the trace hook stamps on a generation's request phase. */
function botOf(trace: StoredTrace, byConversation: Map<number, string>): string {
	for (const span of trace.spans) {
		const slug = span.attributes["pibot.bot"];
		if (typeof slug === "string" && slug !== "") return slug;
	}
	// A run that never reached the model (a tool-only turn is not a thing, but a failed prepare is): fall back to the
	// submit span's conversation, mapped through the registry.
	const submit = trace.spans.find((span) => span.name === "pi.durable.submit");
	const conversation = Number(submit?.attributes["conversation.id"] ?? 0);
	return (
		byConversation.get(conversation) ??
		(conversation > 0 ? `conversation ${conversation}` : "unknown")
	);
}

/** One stored trace digested for printing. */
export function digest(trace: StoredTrace, byConversation: Map<number, string>): TraceDigest {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let requests = 0;
	for (const span of trace.spans) {
		if (span.name !== "pi.ai.request") continue;
		requests++;
		input += Number(span.attributes["usage.input"] ?? 0);
		output += Number(span.attributes["usage.output"] ?? 0);
		cacheRead += Number(span.attributes["usage.cache_read"] ?? 0);
		cacheWrite += Number(span.attributes["usage.cache_write"] ?? 0);
		cost += Number(span.attributes["cost.total"] ?? 0);
	}
	const startedMs = Math.min(...trace.spans.map((span) => span.startedMs));
	const endedMs = Math.max(...trace.spans.map((span) => span.endedMs));
	return {
		traceId: trace.traceId,
		shortId: shortId(trace.traceId),
		bot: botOf(trace, byConversation),
		startedMs,
		durationMs: Math.max(0, endedMs - startedMs),
		outcome: outcomeOf(trace),
		woke: wokeOf(trace),
		requests,
		input,
		output,
		cacheRead,
		cacheWrite,
		cost,
		lines: treeLines(trace),
	};
}

/** The digests rendered as the `pi-bot trace` output: one header, then per trace a summary line and its tree. */
export function render(digests: TraceDigest[], dataDir: string): string {
	const out: string[] = [];
	if (digests.length === 0) {
		out.push(`pi-bot trace — nothing recorded in ${dataDir}`);
		out.push(
			'the trace is off unless you turn it on: write {"enabled":true} to state/trace.json (or PUT /api/settings/trace) and restart; only runs after that are here',
		);
		return out.join("\n");
	}
	out.push(
		`pi-bot trace — ${digests.length} ${digests.length === 1 ? "run" : "runs"}, newest first`,
	);
	for (const digest of digests) {
		const when = new Date(digest.startedMs).toLocaleString("en-US", {
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
			hour12: true,
		});
		const usage =
			digest.requests > 0
				? ` · ${digest.requests} model ${digest.requests === 1 ? "request" : "requests"}, ` +
					`out ${countText(digest.output)}, cache ${countText(digest.cacheRead)} read` +
					(costText(digest.cost) ? `, ${costText(digest.cost)}` : "")
				: "";
		out.push("");
		out.push(
			`${digest.shortId} · bot ${digest.bot} · ${when} · ${digest.outcome} in ${durationText(digest.durationMs)}${usage}`,
		);
		out.push(`  woke by ${digest.woke}`);
		for (const line of digest.lines) out.push(`  ${line}`);
	}
	return out.join("\n");
}

/** conversation id → bot slug, replayed from pibot.sqlite's registry documents; empty when unreadable. */
function botConversations(dataDir: string): Map<number, string> {
	const dbPath = path.join(dataDir, "state", "pibot.sqlite");
	const map = new Map<number, string>();
	if (!existsSync(dbPath)) return map;
	const { source, done } = snapshotSource(dbPath);
	try {
		const db = new DatabaseSync(source, { readOnly: true });
		try {
			const index = docValue(db, "pibot.bots") as { slugs?: unknown } | undefined;
			const slugs = Array.isArray(index?.slugs)
				? index.slugs.filter((s) => typeof s === "string")
				: [];
			for (const slug of slugs) {
				const bot = docValue(db, "pibot.bot", slug) as { conversationId?: unknown } | undefined;
				if (typeof bot?.conversationId === "number" && bot.conversationId > 0) {
					map.set(bot.conversationId, slug as string);
				}
			}
		} finally {
			db.close();
		}
	} catch {
		// The registry is a fallback for runs without the bot attribute; its absence never breaks the reading.
	} finally {
		done();
	}
	return map;
}

/** One document's value, replayed from its revisions like pi-durable's storage does (scripts/cache-misses.ts). */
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
		if (revision.version !== version) return value;
		value = apply(value, JSON.parse(revision.content));
	}
	return value;
}

/**
 * A path SQLite may read without touching the data directory. No `-wal` beside the database (the writer closed or
 * checkpointed): `?immutable=1`, which takes no journal and creates neither `-shm` nor `-wal` — a plain read-only open
 * of a WAL database creates both in a writable directory, data directory or not. A `-wal` is there: database and
 * journal are copied into temp (`-wal` first, so a checkpoint in between cannot pair a stale database with a newer
 * journal), and the copy's own journal files live and die in temp. `done` removes the copy.
 */
function snapshotCopy(dbPath: string): { source: string; done: () => void } {
	if (!existsSync(`${dbPath}-wal`))
		return { source: `${pathToFileURL(dbPath).href}?immutable=1`, done: () => {} };
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-read-"));
	try {
		const copy = path.join(dir, path.basename(dbPath));
		copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
		copyFileSync(dbPath, copy);
		return { source: copy, done: () => rmSync(dir, { recursive: true, force: true }) };
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

/** cache-misses.ts's name for the same thing, kept for the registry read. */
const snapshotSource = snapshotCopy;

/**
 * The newest `limit` runs of `<dataDir>`, digested for printing. Reads only: the store is opened read-only over a copy
 * of the journal when the bot is running, and the registry read never migrates pibot.sqlite. Throws only when there is
 * no trace file at all; a missing registry or an empty store are fine answers.
 */
export async function readTraces(dataDir: string, limit = 20): Promise<TraceDigest[]> {
	const file = path.join(dataDir, "state", "trace.sqlite");
	if (!existsSync(file)) return [];
	const { source, done } = snapshotCopy(file);
	try {
		const store = await openTelemetryStore(source);
		try {
			const byConversation = botConversations(dataDir);
			const { traces } = await store.findTraces({ limit });
			return traces.map((trace) => digest(trace, byConversation));
		} finally {
			await store.close().catch(() => {});
		}
	} finally {
		done();
	}
}

/**
 * The whole `pi-bot trace` output for a data directory. chord serializes span attributes, events, links and status as
 * JSON text in SQLite columns, so a damaged or hand-edited file fails the parse mid-read with no way to skip the row
 * from outside. The honest failure, by design: say so in plain words and print nothing rather than a wrong trace.
 */
export async function traceReport(dataDir: string, limit = 20): Promise<string> {
	try {
		return render(await readTraces(dataDir, limit), dataDir);
	} catch (error) {
		const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
		return `pi-bot trace\n\n  the trace file cannot be read as a trace (damaged or hand-edited): ${message}\n  nothing is printed rather than a wrong trace; deleting state/trace.sqlite starts fresh.\n`;
	}
}

/** Plain labels for pi-bot's built-in tools; any other registry tool keeps its closed-set name, unknown becomes "a tool". */
const TOOL_LABELS: Readonly<Record<string, string>> = {
	read: "read a file",
	write: "write a file",
	edit: "edit a file",
	bash: "run a command",
	memory: "memory",
	ask_bot: "ask another bot",
	search_chat: "search chat",
	routine: "routine",
	stage_template: "stage template",
	propose_bot: "propose a bot",
	propose_app: "propose an app",
	start_job: "start a background job",
	follow_up_job: "follow up on a job",
	read_job: "check a background job",
	skill: "skill",
	web_search: "search the web",
	web_fetch: "read a web page",
	vault_login: "sign in with Vault",
};

const SAFE_TASK = /^pibot\.[a-z0-9-]{1,40}$/;
const SAFE_PHASE = /^[a-z0-9_-]{1,32}$/;
const MODEL_MAX = 120;
const MAX_HANDOFFS = 20;

function nonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function safeBot(trace: StoredTrace, byConversation: Map<number, string>): string {
	for (const span of trace.spans) {
		const slug = span.attributes[BOT_ATTRIBUTE];
		if (typeof slug === "string" && SLUG.test(slug)) return slug;
	}
	const submit = trace.spans.find((span) => span.name === "pi.durable.submit");
	const conversation = Number(submit?.attributes["conversation.id"] ?? 0);
	const mapped = byConversation.get(conversation);
	return mapped !== undefined && SLUG.test(mapped) ? mapped : "unknown";
}

function safeOutcome(trace: StoredTrace): TraceOutcome {
	let raw = "";
	for (const span of trace.spans) {
		for (const event of span.events) {
			if (event.name === "pi.durable.submission" && typeof event.attributes.status === "string") {
				raw = event.attributes.status;
			}
		}
	}
	if (raw === "done" || raw === "unanswered" || raw === "error") return raw;
	return trace.spans.some((span) => span.status?.status === "error") ? "error" : "done";
}

function safeWoke(trace: StoredTrace): string {
	const submit = trace.spans.find((span) => span.name === "pi.durable.submit");
	const event = submit?.events.find((entry) => entry.name === "pi.durable.entry");
	const kind =
		typeof event?.attributes["entry.kind"] === "string" ? event.attributes["entry.kind"] : "";
	return Object.hasOwn(WOKE, kind) ? (WOKE[kind] ?? "a run") : "a run";
}

function safeCursor(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "number" &&
			Number.isInteger(parsed[0]) &&
			parsed[0] > 0 &&
			typeof parsed[1] === "string" &&
			CHORD_ID.test(parsed[1])
		) {
			return raw;
		}
	} catch {
		// Drop malformed cursor from a tampered trace_id.
	}
	return undefined;
}

function safeModel(provider: unknown, model: unknown): string | undefined {
	if (typeof provider !== "string" || typeof model !== "string") return undefined;
	if (!provider || !model) return undefined;
	const combined = `${provider}/${model}`;
	if (combined.length > MODEL_MAX || /[\p{Cc}\p{Cf}]/u.test(combined)) return undefined;
	return combined;
}

function safeErrorName(span: StoredSpan): string | undefined {
	if (span.status?.status !== "error") return undefined;
	const name = span.status.error?.name;
	return typeof name === "string" && ERROR_NAMES.has(name) ? name : undefined;
}

function projectSummary(
	trace: StoredTrace,
	byConversation: Map<number, string>,
): TraceRunSummary | undefined {
	if (!CHORD_ID.test(trace.traceId) || trace.spans.length === 0) return undefined;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let requests = 0;
	let startedMs = Number.POSITIVE_INFINITY;
	let endedMs = 0;
	for (const span of trace.spans) {
		const s = nonNegative(span.startedMs);
		const e = nonNegative(span.endedMs);
		if (s < startedMs) startedMs = s;
		if (e > endedMs) endedMs = e;
		if (span.name !== "pi.ai.request") continue;
		requests++;
		input += nonNegative(span.attributes["usage.input"]);
		output += nonNegative(span.attributes["usage.output"]);
		cacheRead += nonNegative(span.attributes["usage.cache_read"]);
		cacheWrite += nonNegative(span.attributes["usage.cache_write"]);
		cost += nonNegative(span.attributes["cost.total"]);
	}
	if (!Number.isFinite(startedMs)) startedMs = 0;
	return {
		traceId: trace.traceId,
		shortId: shortId(trace.traceId),
		bot: safeBot(trace, byConversation),
		startedMs,
		durationMs: Math.max(0, endedMs - startedMs),
		outcome: safeOutcome(trace),
		woke: safeWoke(trace),
		requests,
		input,
		output,
		cacheRead,
		cacheWrite,
		cost,
	};
}

function projectStep(
	span: StoredSpan,
	depth: number,
	runStartedMs: number,
	knownTools: ReadonlySet<string>,
): TraceStepDto | undefined {
	const startedMs = nonNegative(span.startedMs);
	const endedMs = nonNegative(span.endedMs);
	const offsetMs = Math.max(0, startedMs - runStartedMs);
	const durationMs = Math.max(0, endedMs - startedMs);
	const status: "ok" | "error" = span.status?.status === "error" ? "error" : "ok";
	const errorName = safeErrorName(span);
	const base = {
		depth: Math.min(3, Math.max(0, depth)),
		offsetMs,
		durationMs,
		status,
		...(errorName !== undefined ? { errorName } : {}),
	};

	if (span.name === "pi.durable.submit") return undefined;

	if (span.name === "pi.ai.request") {
		const model = safeModel(span.attributes.provider, span.attributes.model);
		const input =
			nonNegative(span.attributes["usage.input"]) +
			nonNegative(span.attributes["usage.cache_read"]) +
			nonNegative(span.attributes["usage.cache_write"]);
		const output = nonNegative(span.attributes["usage.output"]);
		const cacheRead = nonNegative(span.attributes["usage.cache_read"]);
		const cacheWrite = nonNegative(span.attributes["usage.cache_write"]);
		const cost = nonNegative(span.attributes["cost.total"]);
		return {
			...base,
			kind: "model",
			label: "model request",
			...(model !== undefined ? { model } : {}),
			input,
			output,
			cacheRead,
			cacheWrite,
			cost,
		};
	}

	if (span.name === "pi.durable.phase") {
		const task =
			typeof span.attributes["task.name"] === "string" ? span.attributes["task.name"] : "";
		const phase = typeof span.attributes.phase === "string" ? span.attributes.phase : "";
		if (task === "pi.tool") {
			const rawTool =
				typeof span.attributes["tool.name"] === "string" ? span.attributes["tool.name"] : "";
			const label = knownTools.has(rawTool)
				? Object.hasOwn(TOOL_LABELS, rawTool)
					? (TOOL_LABELS[rawTool] ?? rawTool)
					: rawTool
				: "a tool";
			return { ...base, kind: "tool", label };
		}
		if (task === "pi.generation") {
			if (phase === "prepare" || phase === "tools") return undefined;
			if (phase === "request") {
				const attempt = nonNegative(span.attributes.attempt);
				const label = attempt > 1 ? `thinking (attempt ${Math.round(attempt)})` : "thinking";
				return { ...base, kind: "thinking", label };
			}
			return { ...base, kind: "task", label: "generation step" };
		}
		if (task === "pi.compaction") {
			return { ...base, kind: "compaction", label: "summarizing earlier chat" };
		}
		if (SAFE_TASK.test(task)) {
			const taskLabel = task.replace(/^pibot\./, "").replaceAll("-", " ");
			const phaseSuffix = SAFE_PHASE.test(phase) ? ` ${phase.replaceAll("-", " ")}` : "";
			return { ...base, kind: "task", label: `${taskLabel}${phaseSuffix}` };
		}
		return { ...base, kind: "task", label: "background step" };
	}

	return { ...base, kind: "other", label: "step" };
}

function projectSteps(
	trace: StoredTrace,
	runStartedMs: number,
	knownTools: ReadonlySet<string>,
): TraceStepDto[] {
	const children = new Map<string | undefined, StoredSpan[]>();
	for (const span of trace.spans) {
		const list = children.get(span.parentId) ?? [];
		list.push(span);
		children.set(span.parentId, list);
	}
	const steps: TraceStepDto[] = [];
	const walk = (span: StoredSpan, depth: number): void => {
		const step = projectStep(span, depth, runStartedMs, knownTools);
		if (step !== undefined) steps.push(step);
		for (const child of children.get(span.id) ?? []) {
			walk(child, depth + (step === undefined ? 0 : 1));
		}
	};
	for (const root of children.get(undefined) ?? []) walk(root, 0);
	return steps;
}

/** Resolve a trace id's bot slug and whether it executed steps beyond a bare submit span, or undefined if absent. */
function resolveTraceMeta(
	db: DatabaseSync,
	traceId: string,
	byConversation: Map<number, string>,
): { bot: string; hasWork: boolean } | undefined {
	const rows = db
		.prepare("SELECT name, attributes FROM telemetry_spans WHERE trace_id = ?")
		.all(traceId) as { name: string; attributes: string }[];
	if (rows.length === 0) return undefined;
	const hasWork = rows.some((row) => row.name !== "pi.durable.submit");
	let fallbackConversation = 0;
	for (const row of rows) {
		try {
			const attrs = JSON.parse(row.attributes) as Record<string, unknown>;
			const slug = attrs[BOT_ATTRIBUTE];
			if (typeof slug === "string" && SLUG.test(slug)) return { bot: slug, hasWork };
			if (row.name === "pi.durable.submit" && typeof attrs["conversation.id"] === "number") {
				fallbackConversation = attrs["conversation.id"];
			}
		} catch {
			// Skip malformed attribute JSON on a linked trace; never fail the parent detail.
		}
	}
	const mapped = byConversation.get(fallbackConversation);
	return { bot: mapped !== undefined && SLUG.test(mapped) ? mapped : "unknown", hasWork };
}

function readHandoffs(
	source: string,
	trace: StoredTrace,
	traceBot: string,
	byConversation: Map<number, string>,
): { linkedFrom: TraceHandoffDto[]; linkedTo: TraceHandoffDto[] } {
	const linkedFrom: TraceHandoffDto[] = [];
	const linkedTo: TraceHandoffDto[] = [];
	const db = new DatabaseSync(source, { readOnly: true });
	try {
		const fromIds = new Set<string>();
		for (const span of trace.spans) {
			for (const link of span.links ?? []) {
				if (
					typeof link.traceId === "string" &&
					link.traceId !== trace.traceId &&
					CHORD_ID.test(link.traceId)
				) {
					fromIds.add(link.traceId);
					if (fromIds.size >= MAX_HANDOFFS) break;
				}
			}
			if (fromIds.size >= MAX_HANDOFFS) break;
		}
		for (const id of fromIds) {
			const meta = resolveTraceMeta(db, id, byConversation);
			if (meta !== undefined && meta.bot !== traceBot) {
				linkedFrom.push({ traceId: id, shortId: shortId(id), bot: meta.bot });
			}
		}

		// trace.traceId is validated against CHORD_ID ([0-9a-f-:]), so it contains no LIKE wildcards.
		const candidates = db
			.prepare(
				"SELECT DISTINCT trace_id, links FROM telemetry_spans WHERE trace_id != ? AND links LIKE ? LIMIT 100",
			)
			.all(trace.traceId, `%${trace.traceId}%`) as { trace_id: string; links: string }[];
		const toIds = new Set<string>();
		for (const row of candidates) {
			if (!CHORD_ID.test(row.trace_id) || toIds.has(row.trace_id)) continue;
			try {
				const parsed: unknown = JSON.parse(row.links);
				if (
					Array.isArray(parsed) &&
					parsed.some(
						(entry) =>
							entry !== null &&
							typeof entry === "object" &&
							(entry as { trace_id?: unknown }).trace_id === trace.traceId,
					)
				) {
					toIds.add(row.trace_id);
					if (toIds.size >= MAX_HANDOFFS) break;
				}
			} catch {
				// Ignore malformed links JSON on another span.
			}
		}
		const resolvedTo: { traceId: string; shortId: string; bot: string; hasWork: boolean }[] = [];
		for (const id of toIds) {
			const meta = resolveTraceMeta(db, id, byConversation);
			if (meta !== undefined && meta.bot !== traceBot) {
				resolvedTo.push({
					traceId: id,
					shortId: shortId(id),
					bot: meta.bot,
					hasWork: meta.hasWork,
				});
			}
		}
		// Drop empty 1-span provisional submit traces when an executed trace for the same target bot exists.
		const botsWithWork = new Set(resolvedTo.filter((item) => item.hasWork).map((item) => item.bot));
		for (const item of resolvedTo) {
			if (item.hasWork || !botsWithWork.has(item.bot)) {
				linkedTo.push({ traceId: item.traceId, shortId: item.shortId, bot: item.bot });
			}
		}
	} finally {
		db.close();
	}
	return { linkedFrom, linkedTo };
}

/** Query trace heads for a specific bot, matching either `pibot.bot` or its conversation fallback. */
function findBotTraceHeads(
	source: string,
	bot: string,
	botConvIds: readonly number[],
	options: { limit: number; cursor?: string; errors?: boolean },
): { heads: { trace_id: string; started_us: number }[]; more: boolean } {
	const db = new DatabaseSync(source, { readOnly: true });
	try {
		const conditions: string[] = [];
		const params: (string | number)[] = [];
		const convPlaceholders = botConvIds.map(() => "?").join(", ");
		conditions.push(
			`(EXISTS (SELECT 1 FROM telemetry_spans c WHERE c.trace_id = heads.trace_id AND json_extract(c.attributes, '$."pibot.bot"') = ?) OR (NOT EXISTS (SELECT 1 FROM telemetry_spans c WHERE c.trace_id = heads.trace_id AND json_type(c.attributes, '$."pibot.bot"') = 'text' AND json_extract(c.attributes, '$."pibot.bot"') != '') AND EXISTS (SELECT 1 FROM telemetry_spans c WHERE c.trace_id = heads.trace_id AND c.name = 'pi.durable.submit' AND json_extract(c.attributes, '$."conversation.id"') IN (${convPlaceholders}))))`,
		);
		params.push(bot, ...botConvIds);
		if (options.errors) {
			conditions.push(
				"EXISTS (SELECT 1 FROM telemetry_spans e WHERE e.trace_id = heads.trace_id AND json_extract(e.status, '$.status') = 'error')",
			);
		}
		if (options.cursor !== undefined) {
			const parsed = JSON.parse(options.cursor) as [number, string];
			conditions.push("(started_us < ? OR (started_us = ? AND trace_id > ?))");
			params.push(parsed[0], parsed[0], parsed[1]);
		}
		params.push(options.limit + 1);
		const rows = db
			.prepare(
				`WITH heads AS (SELECT trace_id, min(started_us) AS started_us FROM telemetry_spans GROUP BY trace_id)
				 SELECT trace_id, started_us FROM heads WHERE ${conditions.join(" AND ")}
				 ORDER BY started_us DESC, trace_id LIMIT ?`,
			)
			.all(...params) as { trace_id: string; started_us: number }[];
		const more = rows.length > options.limit;
		if (more) rows.pop();
		return { heads: rows, more };
	} finally {
		db.close();
	}
}

/**
 * Read one page of runs from `<dataDir>/state/trace.sqlite` under Layer-2 closed projection.
 * Always reads via `snapshotCopy` so `state/` is never modified; returns `corrupt` on damaged SQLite/JSON.
 */
export async function readTracePage(
	dataDir: string,
	options: {
		limit?: number;
		cursor?: string;
		bot?: string;
		errors?: boolean;
	} = {},
): Promise<TracePageResult> {
	const file = path.join(dataDir, "state", "trace.sqlite");
	if (!existsSync(file)) return { runs: [] };
	const { source, done } = snapshotCopy(file);
	try {
		const store = await openTelemetryStore(source);
		try {
			const limit = options.limit ?? 20;
			const byConversation = botConversations(dataDir);
			const botConvIds =
				options.bot !== undefined
					? [...byConversation.entries()]
							.filter(([, slug]) => slug === options.bot)
							.map(([id]) => id)
					: [];

			if (options.bot !== undefined && botConvIds.length > 0) {
				const { heads, more } = findBotTraceHeads(source, options.bot, botConvIds, {
					limit,
					...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
					...(options.errors ? { errors: true } : {}),
				});
				const runs: TraceRunSummary[] = [];
				for (const head of heads) {
					const trace = await store.getTrace(head.trace_id);
					if (trace === undefined) continue;
					const summary = projectSummary(trace, byConversation);
					if (summary !== undefined && summary.bot === options.bot) runs.push(summary);
				}
				const last = heads.at(-1);
				const cursor =
					more && last !== undefined
						? safeCursor(JSON.stringify([last.started_us, last.trace_id]))
						: undefined;
				return {
					runs,
					...(cursor !== undefined ? { cursor } : {}),
				};
			}

			const result = await store.findTraces({
				limit,
				...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
				...(options.errors ? { errors: true } : {}),
				...(options.bot !== undefined ? { attributes: { [BOT_ATTRIBUTE]: options.bot } } : {}),
			});
			const runs: TraceRunSummary[] = [];
			for (const trace of result.traces) {
				const summary = projectSummary(trace, byConversation);
				if (summary !== undefined) runs.push(summary);
			}
			const cursor = safeCursor(result.cursor);
			return {
				runs,
				...(cursor !== undefined ? { cursor } : {}),
			};
		} finally {
			await store.close().catch(() => {});
		}
	} catch {
		return { runs: [], corrupt: CORRUPT_TRACE_MESSAGE };
	} finally {
		done();
	}
}

/**
 * Read one run's steps and handoff links from `<dataDir>/state/trace.sqlite` under Layer-2 closed projection.
 * Returns `{}` when absent, `{ run }` when found, or `{ corrupt }` when the file cannot be read.
 */
export async function readTraceDetail(
	dataDir: string,
	traceId: string,
	options: { knownTools: ReadonlySet<string> },
): Promise<{ run?: TraceRunDetail; corrupt?: string }> {
	if (!CHORD_ID.test(traceId)) return {};
	const file = path.join(dataDir, "state", "trace.sqlite");
	if (!existsSync(file)) return {};
	const { source, done } = snapshotCopy(file);
	try {
		const store = await openTelemetryStore(source);
		try {
			const trace = await store.getTrace(traceId);
			if (trace === undefined) return {};
			const byConversation = botConversations(dataDir);
			const summary = projectSummary(trace, byConversation);
			if (summary === undefined) return {};
			const steps = projectSteps(trace, summary.startedMs, options.knownTools);
			const { linkedFrom, linkedTo } = readHandoffs(source, trace, summary.bot, byConversation);
			return { run: { ...summary, steps, linkedFrom, linkedTo } };
		} finally {
			await store.close().catch(() => {});
		}
	} catch {
		return { corrupt: CORRUPT_TRACE_MESSAGE };
	} finally {
		done();
	}
}
