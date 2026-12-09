// Per-run observability, slice S1 (P2): the owner's own record of what each bot run did, in `<dataDir>/state/trace.sqlite`
// (0600), behind a setting that is OFF by default. chord's SQLite recorder writes it (`createSqliteTelemetry`,
// node_modules/@earendil-works/chord/dist/telemetry-sqlite/index.d.ts) and `Harness.open` gets it as
// `HarnessOptions.telemetry` ("Host-owned adapter for content-free admission/phase telemetry",
// node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts:722-723).
//
// Why a redacting wrapper: pi-durable and pi-ai record content-free spans by design, but the boundary cannot trust the
// design — a span's error status carries the task's or the provider's error MESSAGE (pi-durable
// dist/harness/scheduler.js:2219-2225, pi-ai dist/telemetry.js:174-176), chord's recorder copies a thrown error's message
// into the status of a span whose callback throws (dist/telemetry-ingest/recorder.js:193-201), tool names in a model's
// answer are model bytes (`pi.ai.block`'s `tool`, a tool phase's `tool.name`), response and tool-call ids are provider
// bytes, an entry kind is whatever a writer commits, and any extension may add attributes of its own. The rule the
// wrapper enforces: only pi-bot's own vocabulary persists. Anything whose bytes arrive from the model, the provider or
// the network either matches a closed local allowlist or is dropped — never pattern-matched (a regex passes paths,
// URLs and encoded text, so there is none). Concretely: schema-declared enums match exactly; entry kinds, error names
// and tool/extension/task names match closed sets (the names come from the harness's own registry); `response.id` and
// `tool.call_id` are dropped outright (correlation is not worth the leak surface); every error status keeps only a
// closed-set name with `message: ""`; and a callback throw first marks the span with an explicit redacted error status,
// so the recorder never copies the message. Message text, prompt text, tool arguments and results, bash commands, file
// paths, URLs, chat ids, vault item ids, OAuth codes and sign-in links have no path into the file.
//
// Why every call is guarded: pi-durable does NOT fully isolate a host telemetry adapter. Publication events, report
// counters and metric recording are contained (dist/session/session.js:1094-1099, dist/harness/harness.js:319-356,
// "Dropped: see above"), but `Submissions.#traced` (dist/harness/submissions.js:53-72) awaits the adapter's `startSpan`
// directly, so an adapter that throws there fails `submit()` and any commit that starts a span. The wrapper therefore
// never lets a recorder error out: the first one stops recording for good, is logged once, and the bot carries on.
import {
	chmodSync,
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createSqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";
import { AI_TELEMETRY_SCHEMA } from "@earendil-works/pi-ai/models";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import {
	DURABLE_TELEMETRY_SCHEMA,
	defineExtension,
	GenerationTask,
	hook,
} from "@earendil-works/pi-durable";
import { botForConversation } from "./bots.ts";

/** The trace's file, beside the other state: its own file, never mounted into a bot's VM and read by no tool. */
export const TRACE_FILE = "trace.sqlite";
/** The owner's switch, `{ enabled }`, 0600: absent, unreadable or malformed means off. */
export const TRACE_SETTINGS_FILE = "trace.json";
/** How long a span stays in the file (chord deletes older rows in every flush transaction). */
export const TRACE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** The trace attribute that names the bot a run belongs to (`pibot.*` is pi-bot's own; no pi schema declares one). */
export const BOT_ATTRIBUTE = "pibot.bot";

// The telemetry types, read off the two contracts pi-bot already depends on, so nothing imports pi-telemetry directly
// (it reaches pi-bot only through chord, pi-durable and pi-ai).
type Telemetry = NonNullable<HarnessOptions["telemetry"]>;
type TelemetrySpan = Context["telemetry"];
type SpanOptions = Parameters<TelemetrySpan["startSpan"]>[0];
type SpanAttributes = Parameters<TelemetrySpan["setAttributes"]>[0];
type SpanStatus = Parameters<TelemetrySpan["setStatus"]>[0];
type SpanLinks = NonNullable<SpanOptions["links"]>;
type Propagation = NonNullable<Telemetry["propagation"]>;
type Metrics = NonNullable<Telemetry["metrics"]>;
type AttributeValue = NonNullable<SpanAttributes[string]>;

/** The shape a stored attribute may have: the schema's own type, or a bot slug. */
type AttributeKind = "string" | "number" | "boolean" | "slug";
/** What one attribute key may hold: its shape, and the closed set of schema-declared values when it declares them. */
type AttributeRule = { kind: AttributeKind; values?: Set<string> };
/** One schema's span, event, metric and attribute vocabulary. */
type Vocabulary = {
	spans: Set<string>;
	events: Set<string>;
	metrics: Set<string>;
	attributes: Map<string, AttributeRule>;
};

/** A bot's slug as bots.ts makes it: pi-bot assigns it locally, and no free text can pass for one. */
export const SLUG = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A chord id: `<scope>:<n>`, scope a `crypto.randomUUID()` of the process's recorder
 * (node_modules/@earendil-works/chord/dist/telemetry-ingest/recorder.js:15-16,40-41). Propagation carriers name spans
 * and traces only in this shape — anything else in a stored carrier is dropped, never linked.
 */
export const CHORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d+$/;
/** The carrier keys, chord's own (recorder.js:9-10); pi-durable stores the carrier with the submission record. */
const SPAN_KEY = "pi-sqlite-span";
const TRACE_KEY = "pi-sqlite-trace";

/**
 * The entry kinds a transcript may carry: pi-durable's own (`pi.user` is what its input admission writes,
 * `pi.assistant` the answer, `pi.system` a prompt change, `pi.tool-result` a call's result, `pi.compaction` and
 * `pi.reset` the transcript maintenance kinds) and pi-bot's `*_ENTRY_KIND` constants plus the `pibot.job-wake` literal
 * (jobs.ts), the room constants and the two unprefixed `job-started`/`job-checkin` literals (an old naming accident;
 * renaming them would orphan existing transcripts, so the set takes them as they are). Kinds are compile-time
 * constants everywhere they are written, so the set is closed and complete; `test/run-trace.test.ts` scans the
 * sources and pins that nothing was forgotten. Anything outside it — a custom kind a writer commits, the one place
 * free bytes could name themselves — is dropped, attribute and all.
 */
const ENTRY_KINDS: ReadonlySet<string> = new Set([
	"pi.user",
	"pi.assistant",
	"pi.system",
	"pi.tool-result",
	"pi.compaction",
	"pi.reset",
	"pibot.user",
	"pibot.room",
	"pibot.routine",
	"pibot.routine-missed",
	"pibot.routine-paused",
	"pibot.routine-suggestion",
	"pibot.ask",
	"pibot.ask-reply",
	"pibot.ask-note",
	"pibot.ask-cancelled",
	"pibot.approval",
	"pibot.approval-ref",
	"pibot.approval-retry",
	"pibot.approval-decision",
	"pibot.onboarding",
	"pibot.stopped",
	"pibot.spend-limit",
	"pibot.spend-limit-warning",
	"pibot.weekly-limit",
	"pibot.weekly-limit-warning",
	"pibot.job-wake",
	"pibot.job-result",
	"pibot.room-msg",
	"pibot.room-note",
	"job-started",
	"job-checkin",
]);

/**
 * The error names a status may carry: pi-durable's scheduler writes `task_${status}` for faulted, failed and orphaned
 * phases (scheduler.js:2219-2223) and pi-ai writes `provider_error` for a failed request (telemetry.js:174-177). Any
 * other name — a thrown error's own `name`, which is runtime bytes — drops the name and keeps only the error marker.
 */
export const ERROR_NAMES: ReadonlySet<string> = new Set([
	"provider_error",
	"task_faulted",
	"task_failed",
	"task_orphaned",
]);

/**
 * Provider-issued ids, dropped outright: they are the provider's bytes end to end, correlation across requests is not
 * worth a leak surface, and nothing in pi-bot reads them back (the reviewer asked; the answer was drop).
 */
const DROP_KEYS: ReadonlySet<string> = new Set(["response.id", "tool.call_id"]);

/** The longest a local-vocabulary string may be; longer is dropped, never truncated (a cut half-token still reads). */
const TEXT_MAX = 120;

/**
 * pi-bot's own attributes, besides the schemas': the bot's slug. A trace outlives a deleted bot, and a conversation id
 * alone would not say which bot it was once the binding is gone.
 */
const PIBOT_ATTRIBUTES: ReadonlyMap<string, AttributeKind> = new Map([[BOT_ATTRIBUTE, "slug"]]);

/** The span, event, metric and attribute vocabulary of pi-durable's and pi-ai's schemas, plus `pibot.*`. */
const VOCABULARY: Vocabulary = (() => {
	const spans = new Set<string>();
	const events = new Set<string>();
	const metrics = new Set<string>();
	const attributes = new Map<string, AttributeRule>();
	const add = (
		definitions: Record<string, { type: string; values?: string[] } | undefined> | undefined,
	): void => {
		for (const [key, definition] of Object.entries(definitions ?? {})) {
			if (definition === undefined) continue;
			const rule = attributes.get(key) ?? {
				kind: definition.type as AttributeKind,
				values: new Set<string>(),
			};
			rule.kind = rule.kind ?? (definition.type as AttributeKind);
			// A key declared in several places with several enum lists (`type` is a report kind in one event and a block
			// kind in another) accepts their union: every member is a compile-time constant of the schemas either way.
			for (const value of definition.values ?? []) rule.values?.add(value);
			if (!attributes.has(key)) attributes.set(key, rule);
		}
	};
	for (const schema of [DURABLE_TELEMETRY_SCHEMA, AI_TELEMETRY_SCHEMA]) {
		for (const [name, span] of Object.entries(schema.spans as Record<string, SchemaSpan>)) {
			spans.add(name);
			add(span.startAttributes);
			add(span.endAttributes);
			// `pi.durable.entry`, `pi.durable.report` and `pi.ai.block` declare attributes; pi.durable's
			// `pi.durable.checkpoint` and `pi.durable.replay` have none of their own (the span's keys cover them).
			for (const [eventName, event] of Object.entries(span.events ?? {})) {
				events.add(eventName);
				add(event.attributes);
			}
		}
		for (const [name, metric] of Object.entries(schema.metrics ?? {})) {
			metrics.add(name);
			add((metric as { attributes?: Record<string, { type: string }> }).attributes);
		}
	}
	for (const [key, kind] of PIBOT_ATTRIBUTES)
		attributes.set(key, { kind, values: new Set<string>() });
	return { spans, events, metrics, attributes };
})();

/** The parts of a schema span this file reads (the rest is documentation). */
type SchemaSpan = {
	startAttributes: Record<string, { type: string }>;
	endAttributes: Record<string, { type: string }>;
	events?: Record<string, { attributes: Record<string, { type: string }> }>;
};

/**
 * The registered local names, from the harness's own registry at open time: its tools, its extensions, its tasks. A
 * tool name in a span or an event is checked against them because the bytes of one arrive in the model's answer; an
 * extension or a task name can only ever be one of them, so the check costs nothing and the set is closed. Names of
 * connectors installed after the open are not in it — their tools are an MCP server's bytes, and the boundary drops them.
 */
export type TraceNames = {
	tools: ReadonlySet<string>;
	extensions: ReadonlySet<string>;
	tasks: ReadonlySet<string>;
};

/** `value` when `key` may hold it under the boundary, else undefined — the attribute is dropped, never truncated. */
function allowedValue(
	key: string,
	value: AttributeValue | undefined,
	names: TraceNames,
): AttributeValue | undefined {
	if (value === undefined || DROP_KEYS.has(key)) return undefined;
	const rule = VOCABULARY.attributes.get(key);
	if (rule === undefined) return undefined;
	if (typeof value === "string") {
		// Closed local allowlists first: a miss drops the attribute, and there is no pattern-matched fallback.
		if (key === "tool.name" || key === "tool") return names.tools.has(value) ? value : undefined;
		if (key === "entry.kind") return ENTRY_KINDS.has(value) ? value : undefined;
		if (key === "extension") return names.extensions.has(value) ? value : undefined;
		if (key === "task.name" || key === "task") return names.tasks.has(value) ? value : undefined;
	}
	switch (rule.kind) {
		case "number":
			return typeof value === "number" && Number.isFinite(value) ? value : undefined;
		case "boolean":
			return typeof value === "boolean" ? value : undefined;
		case "slug":
			return typeof value === "string" && SLUG.test(value) ? value : undefined;
		default:
			if (typeof value !== "string") return undefined;
			// A schema-declared enum matches exactly; a value outside the declared constants is dropped.
			if (rule.values !== undefined && rule.values.size > 0) {
				return rule.values.has(value) ? value : undefined;
			}
			// What is left is pi-bot's own runtime vocabulary — provider, api and model ids of the local configuration,
			// checkpoint phase names and outcomes built from them: compile-time or config constants, never content.
			return value.length <= TEXT_MAX ? value : undefined;
	}
}

/** Only declared keys, each with an allowed value; every other key and value is dropped. */
function redactAttributes(
	attributes: SpanAttributes | undefined,
	names: TraceNames,
): SpanAttributes {
	const kept: SpanAttributes = {};
	for (const [key, value] of Object.entries(attributes ?? {})) {
		const allowed = allowedValue(key, value, names);
		if (allowed !== undefined) kept[key] = allowed;
	}
	return kept;
}

/**
 * An error status without its message: pi.durable records the task's error text and pi-ai the provider's, so the
 * message NEVER survives — only a closed-set name does (`provider_error`, `task_faulted`, `task_failed`,
 * `task_orphaned`), and any other name drops too, keeping the bare error marker.
 */
function redactStatus(status: SpanStatus): SpanStatus {
	if (status.status !== "error") return { status: "ok" };
	const name = status.error?.name;
	return typeof name === "string" && ERROR_NAMES.has(name)
		? { status: "error", error: { name, message: "" } }
		: { status: "error" };
}

/** The owner's switch. Absent, unreadable or malformed means off: the trace is never on by accident. */
export function traceEnabled(stateDir: string): boolean {
	try {
		const stored: unknown = JSON.parse(
			readFileSync(path.join(stateDir, TRACE_SETTINGS_FILE), "utf8"),
		);
		return (stored as { enabled?: unknown } | null)?.enabled === true;
	} catch {
		return false;
	}
}

/** Store the owner's switch (0600, atomic temp+rename); returns what was stored. */
export function setTraceEnabled(stateDir: string, enabled: boolean): boolean {
	const file = path.join(stateDir, TRACE_SETTINGS_FILE);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ enabled })}\n`, { mode: 0o600 });
	renameSync(temp, file);
	chmodSync(file, 0o600);
	return enabled;
}

/**
 * Aging for the time the switch spends off: chord's recorder deletes rows older than the retention only inside its own
 * flush transactions, so a trace that is never opened would keep old rows forever. One best-effort pass at startup,
 * switch or no switch — silent when another process holds the file (its own flushes then do the aging), when there is
 * no file, and when the file holds no store yet.
 */
export function pruneTrace(stateDir: string, now: () => number = Date.now): void {
	const file = path.join(stateDir, TRACE_FILE);
	if (!existsSync(file)) return;
	try {
		const db = new DatabaseSync(file, { timeout: 200 });
		try {
			const cutoff = now() - TRACE_RETENTION_MS;
			db.prepare("DELETE FROM telemetry_spans WHERE ended_us < ?").run(cutoff * 1000);
			db.prepare("DELETE FROM telemetry_metrics WHERE interval_ms < ?").run(cutoff);
		} finally {
			db.close();
		}
	} catch {
		// Best-effort by design: a missing table, a busy file or a readonly directory must never stop the bots.
	}
}

/** One open trace: the adapter `Harness.open` gets, the extension that names the bot on each run, and the close. */
export type RunTrace = {
	telemetry: Telemetry;
	/** pi-bot's own hook: tags each run's span with the bot's slug (`pibot.bot`). */
	extension: ReturnType<typeof defineExtension>;
	/** Whether the recorder still records: false once a write failure stopped it for good (one logged line, run unaffected). */
	active(): boolean;
	/** Store what waits, then close the recorder and its file; never throws (harness close must not fail for it). */
	close(): Promise<void>;
};

/**
 * Open `<stateDir>/trace.sqlite` for this process: chord's recorder with seven-day retention, wrapped in the redaction
 * wrapper, plus the hook that names the run's bot. `names` is the harness registry's own tools, extensions and tasks —
 * the closed local sets the boundary checks names against. `log` gets one stderr line when the trace stops recording.
 */
export async function openRunTrace(options: {
	stateDir: string;
	names: TraceNames;
	log?: (line: string) => void;
}): Promise<RunTrace> {
	const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const file = path.join(options.stateDir, TRACE_FILE);
	// SQLite creates its file 0644; it is made 0600 first, so the mode holds from the first page (its -wal and -shm
	// inherit it: they carry span text too).
	closeSync(openSync(file, "a", 0o600));
	chmodSync(file, 0o600);
	const db = await openNodeSqliteDatabase(file);
	let store: Awaited<ReturnType<typeof createSqliteTelemetry>>;
	try {
		store = await createSqliteTelemetry(db, { retentionMs: TRACE_RETENTION_MS });
	} catch (error) {
		await db.close().catch(() => {});
		throw error;
	}
	let reported = false;
	const onFailure = (error: unknown): void => {
		// One line, ever: a full or read-only disk would otherwise repeat it on every span.
		if (reported) return;
		reported = true;
		log(
			`pi-bot trace: recording stopped (${error instanceof Error ? error.message : String(error)})`,
		);
	};
	const redacted = redactingTelemetry(store, { onFailure, names: options.names });
	return {
		telemetry: redacted.telemetry,
		active: () => !redacted.stopped(),
		extension: defineExtension({
			name: "run-trace",
			// One attribute on the span that already exists: no tool, no prompt section, so the pinned selection and the
			// prompt cache are untouched (`test/extension-pin.test.ts`).
			hooks: [
				hook(GenerationTask, {
					beforeRequest: async (_request, api, context) => {
						const bot = await botForConversation(api, api.conversationId);
						if (bot) context.telemetry.setAttributes({ [BOT_ATTRIBUTE]: bot.slug });
						return undefined;
					},
				}),
			],
		}),
		async close() {
			try {
				await store.close();
			} catch (error) {
				onFailure(error);
			}
			await db.close().catch(onFailure);
		},
	};
}

/**
 * The security core: a `TelemetryContext` that records nothing pi-bot's own schemas do not describe, and never a message.
 * `metrics` and `propagation` pass through (propagation is what keeps one run on one trace across a restart: pi-durable
 * stores the carrier with the submit record, dist/types.d.ts:487, and with a task's creation, dist/types.d.ts:680).
 */
export function redactingTelemetry(
	inner: Telemetry,
	options: { onFailure?: (error: unknown) => void; names?: TraceNames } = {},
): { telemetry: Telemetry; stopped: () => boolean } {
	const names: TraceNames = options.names ?? {
		tools: new Set<string>(),
		extensions: new Set<string>(),
		tasks: new Set<string>(),
	};
	let stopped = false;
	/** Our span object → the recorder's span it stands for, so links and carriers resolve to recorded spans. */
	const recorded = new WeakMap<object, Telemetry>();
	const fail = (error: unknown): void => {
		if (stopped) return;
		stopped = true;
		options.onFailure?.(error);
	};
	/** One recorder call; a throw stops recording for good and is never passed on. */
	const guarded = <T>(run: () => T, fallback: T): T => {
		if (stopped) return fallback;
		try {
			return run();
		} catch (error) {
			fail(error);
			return fallback;
		}
	};

	const metrics = redactingMetrics(inner.metrics, guarded, names);
	const propagation: Propagation = {
		inject: (context) => {
			if (stopped) return undefined;
			const target = recorded.get(context);
			return target === undefined
				? undefined
				: guarded(() => inner.propagation?.inject(target), undefined);
		},
		extract: (carrier) => {
			// A carrier pi-durable stored with a submission or a task names a span only in chord's own id shape; anything
			// else — corruption, a hand-written record — is nobody's parent, and the run starts a fresh trace instead.
			const spanId = carrier?.[SPAN_KEY];
			const traceId = carrier?.[TRACE_KEY];
			if (
				typeof spanId !== "string" ||
				typeof traceId !== "string" ||
				!CHORD_ID.test(spanId) ||
				!CHORD_ID.test(traceId)
			) {
				return node(inner);
			}
			const extracted = guarded(() => inner.propagation?.extract(carrier), undefined);
			return node(extracted ?? inner);
		},
	};

	/**
	 * A parent context: what `startSpan` binds to (pi-durable's `createTypedSpanStarter` only calls `startSpan` on it). The
	 * recorder's root and its extracted parents have this shape, so children record under the recorded parent.
	 */
	function node(context: Telemetry): Telemetry {
		const parent: Telemetry = {
			metrics,
			propagation,
			startSpan: (spanOptions, callback) => start(context, spanOptions, callback),
		};
		recorded.set(parent, context);
		return parent;
	}

	/** The wrapper for one started span: the same context, plus the redacted way to change it. */
	function wrap(context: TelemetrySpan, onExplicitStatus?: () => void): TelemetrySpan {
		const span: TelemetrySpan = {
			...node(context),
			addLink: (link) => {
				const target = recorded.get(link.context);
				if (target === undefined) return;
				guarded(
					() =>
						context.addLink({
							...link,
							context: target,
							attributes: redactAttributes(link.attributes, names),
						}),
					undefined,
				);
			},
			addEvent: (name, attributes) => {
				if (!VOCABULARY.events.has(name)) return;
				guarded(() => context.addEvent(name, redactAttributes(attributes, names)), undefined);
			},
			setAttributes: (attributes) => {
				const kept = redactAttributes(attributes, names);
				if (Object.keys(kept).length === 0) return;
				guarded(() => context.setAttributes(kept), undefined);
			},
			setStatus: (status) => {
				onExplicitStatus?.();
				guarded(() => context.setStatus(redactStatus(status)), undefined);
			},
		};
		recorded.set(span, context);
		return span;
	}

	/**
	 * A span pi-bot's vocabulary does not name records nothing, and its children attach to the nearest recorded parent
	 * (a link or a carrier from it still resolves, so the run keeps one trace).
	 */
	function skip(context: Telemetry): TelemetrySpan {
		const span: TelemetrySpan = {
			...node(context),
			addLink: () => {},
			addEvent: () => {},
			setAttributes: () => {},
			setStatus: () => {},
		};
		recorded.set(span, context);
		return span;
	}

	async function start<T>(
		parent: Telemetry,
		spanOptions: SpanOptions,
		callback: (span: TelemetrySpan) => T | Promise<T>,
	): Promise<T> {
		if (stopped || !VOCABULARY.spans.has(spanOptions.name)) return callback(skip(parent));
		const attributes = redactAttributes(spanOptions.attributes, names);
		const links = (spanOptions.links ?? []).flatMap((link) => {
			const target = recorded.get(link.context);
			if (target === undefined) return [];
			return [{ context: target, attributes: redactAttributes(link.attributes, names) }];
		});
		let started: TelemetrySpan | undefined;
		try {
			// The receiver, not the recorder's root: `parent` is the inner context this span hangs under (a started span,
			// or the parent a carrier extracted), and only its own `startSpan` keeps the child in its trace.
			return await parent.startSpan(
				{ name: spanOptions.name, attributes, links },
				async (innerSpan) => {
					// chord's recorder copies a thrown error's message into a span whose callback throws without an explicit
					// status (recorder.js:193-201) — and that message is exactly what must never be stored. So a throw here
					// first gives the inner span an explicit, already redacted error status; the recorder then keeps it and
					// the message never reaches the file. Every nesting level does this for its own span, so propagation
					// up the tree cannot leak it either.
					let explicitStatus = false;
					started = wrap(innerSpan, () => {
						explicitStatus = true;
					});
					try {
						return await callback(started);
					} catch (error) {
						if (!explicitStatus) {
							guarded(() => innerSpan.setStatus({ status: "error" }), undefined);
						}
						throw error;
					}
				},
			);
		} catch (error) {
			// The recorder refused the span itself: nothing was opened, so the work runs untraced and the bot carries on.
			if (started !== undefined) throw error; // the callback's own error: pi-durable handles it as any span's
			fail(error);
			return callback(skip(parent));
		}
	}

	return { telemetry: node(inner), stopped: () => stopped };
}

/** Instruments of the same names and shapes, their attributes redacted like a span's; none for a name we do not know. */
function redactingMetrics(
	inner: Metrics | undefined,
	guarded: <T>(run: () => T, fallback: T) => T,
	names: TraceNames,
): Metrics {
	const silent = { add: () => {}, record: () => {} };
	const known = (name: string): boolean => inner !== undefined && VOCABULARY.metrics.has(name);
	return {
		counter: (name, options) => {
			if (!known(name)) return silent;
			const counter = guarded(() => inner?.counter(name, options), undefined);
			if (counter === undefined) return silent;
			return {
				add: (value, attributes) =>
					guarded(() => counter.add(value, redactAttributes(attributes, names)), undefined),
			};
		},
		upDownCounter: (name, options) => {
			if (!known(name)) return silent;
			const counter = guarded(() => inner?.upDownCounter(name, options), undefined);
			if (counter === undefined) return silent;
			return {
				add: (value, attributes) =>
					guarded(() => counter.add(value, redactAttributes(attributes, names)), undefined),
			};
		},
		histogram: (name, options) => {
			if (!known(name)) return silent;
			const histogram = guarded(() => inner?.histogram(name, options), undefined);
			if (histogram === undefined) return silent;
			return {
				record: (value, attributes, context) =>
					guarded(
						() => histogram.record(value, redactAttributes(attributes, names), context),
						undefined,
					),
			};
		},
	};
}

/** The link type a span accepts (kept for callers that build one), and the span options a test may need. */
export type { SpanLinks, SpanOptions };
