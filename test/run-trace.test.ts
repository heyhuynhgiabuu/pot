// Per-run trace, slice S1 (src/core/run-trace.ts): the canary that must never reach the file — in a message, in a
// provider error, in a model-chosen tool name, in provider ids, in a custom entry kind, in a callback's throw — the restart
// that keeps one trace, and the prompt payload that must not change. Real faux-provider runs over a temp data
// directory; the trace is turned on the way the owner turns it on (`state/trace.json`), so the gate is under test too.
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createSqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";
import type { Models } from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { redactingTelemetry, TRACE_FILE, traceEnabled } from "../src/core/run-trace.ts";
import { traceReport } from "../src/core/trace-read.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
/** A string that must never be stored: unique, so a hit in any column is proof of a leak. */
const CANARY = "CANARY-0f4c1e7a-nothing-of-this-may-be-stored";
/** A temp data dir with the trace switched on, as Settings would write it. */
function tracedDir(prefix: string): string {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
	mkdirSync(path.join(dataDir, "state"), { recursive: true, mode: 0o700 });
	writeFileSync(path.join(dataDir, "state", "trace.json"), '{"enabled":true}\n', { mode: 0o600 });
	return dataDir;
}

/** Every stored span row of `<dataDir>/state/trace.sqlite`, or [] when no span was written. */
function spans(dataDir: string): Record<string, string>[] {
	const file = path.join(dataDir, "state", TRACE_FILE);
	try {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return db.prepare("SELECT * FROM telemetry_spans").all() as Record<string, string>[];
		} finally {
			db.close();
		}
	} catch (error) {
		// No file at all is a valid answer for a run that recorded nothing.
		if ((error as { code?: string }).code === "ERR_SQLITE_ERROR") return [];
		throw error;
	}
}

/** Every stored metric row of the file, or [] when none was written — the boundary covers metrics too. */
function metrics(dataDir: string): Record<string, string>[] {
	const file = path.join(dataDir, "state", TRACE_FILE);
	try {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return db.prepare("SELECT * FROM telemetry_metrics").all() as Record<string, string>[];
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}

/** Everything the file holds, spans and metrics together: a canary in any column of either table is a leak. */
function wholeTraceText(dataDir: string): string {
	return JSON.stringify([spans(dataDir), metrics(dataDir)]);
}

test("the trace stays off until the owner turns it on: no file, no spans, no extension", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-off-"));
	try {
		assert.equal(traceEnabled(path.join(dataDir, "state")), false);
		const bot = await openFauxBot(dataDir);
		try {
			await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
		} finally {
			await bot.close();
		}
		assert.equal(
			readdirSync(path.join(dataDir, "state")).includes(TRACE_FILE),
			false,
			"a trace file is created only when the setting is on",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("canary: a message and a provider error carrying a unique string leave no trace of it anywhere in the file", async () => {
	const dataDir = tracedDir("pibot-trace-canary-");
	try {
		const bot = await openFauxBot(dataDir);
		try {
			// Both carriers of the canary at once: the user's own words (prompt text) and the provider's error message.
			bot.faux.setResponses([
				() => {
					throw new Error(`provider refused: ${CANARY}`);
				},
			]);
			const settled = await bot.root
				.submit({ type: "input", content: `please keep this: ${CANARY}` }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "unanswered", "the run fails, so an error status is recorded");
		} finally {
			await bot.close();
		}
		const rows = spans(dataDir);
		// The premise: the file really holds this run's error spans, so "no canary" is not "nothing was written".
		assert.ok(rows.length > 0, "the run was traced");
		assert.ok(
			rows.some(
				(row) =>
					row.name === "pi.ai.request" &&
					row.status === '{"status":"error","error":{"name":"provider_error","message":""}}',
			),
			`an error status without its message is stored: ${JSON.stringify(rows.map((row) => [row.name, row.status]))}`,
		);
		assert.equal(
			wholeTraceText(dataDir).includes(CANARY),
			false,
			"the canary appears in no span and no metric",
		);
		assert.equal(
			JSON.stringify(rows).includes("provider refused"),
			false,
			"not one word of the error message survived",
		);
		assert.equal(
			JSON.stringify(rows).includes("please keep this"),
			false,
			"not one word of the user's message survived",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("the trace file is 0600 and holds only pi-bot's own span vocabulary", async () => {
	const dataDir = tracedDir("pibot-trace-mode-");
	try {
		const bot = await openFauxBot(dataDir);
		try {
			await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
		} finally {
			await bot.close();
		}
		const file = path.join(dataDir, "state", TRACE_FILE);
		assert.equal(statSync(file).mode & 0o777, 0o600, "the file is private");
		const rows = spans(dataDir);
		const names = new Set(rows.map((row) => row.name));
		for (const name of names) {
			assert.ok(
				["pi.durable.submit", "pi.durable.phase", "pi.ai.request", "pi.ai.poll"].includes(name),
				`only the schemas' spans are stored: ${name}`,
			);
		}
		const attributes = rows.flatMap((row) => Object.keys(JSON.parse(row.attributes ?? "{}")));
		for (const key of attributes) {
			assert.ok(
				/^(pibot\.bot|pi\..*|provider|api|model|reasoning|stop|usage\..*|cost\.total|response\.id|submission\..*|conversation\.id|entry\..*|result|task\..*|phase|kind|attempt|resumed|outcome|tool\..*|reason|extension|type|index|chars)$/.test(
					key,
				),
				`only declared attributes are stored: ${key}`,
			);
		}
		assert.ok(
			rows.some((row) => JSON.parse(row.attributes ?? "{}")["pibot.bot"] === "pi"),
			"the run names its bot in plain words, not a conversation id alone",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("restart mid-run: the spans after the resume join the trace the first process started", async () => {
	const dataDir = tracedDir("pibot-trace-restart-");
	try {
		// The slow tool keeps the first process in flight; closing it is a clean stop, as a restart is.
		const first = await openFauxBot(dataDir, { slowToolMs: 2000 });
		const submission = await first.root.submit(
			{ type: "input", content: "run the slow tool", requestId: "trace-restart:1" },
			ctx,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		await first.close();

		const second = await openFauxBot(dataDir);
		try {
			const handle = await second.harness.submission(submission.id, ctx);
			assert.ok(handle, "the submission survived the restart");
			const settled = await handle.wait(ctx);
			assert.equal(settled.status, "done", "the run finished after the resume");
		} finally {
			await second.close();
		}

		const rows = spans(dataDir);
		const traces = new Set(rows.map((row) => row.trace_id));
		assert.equal(rows.length > 0, true, "the run was traced");
		assert.equal(
			traces.size,
			1,
			`one run is one trace across the restart: ${JSON.stringify(rows.map((row) => [row.name, row.trace_id.slice(-6)]))}`,
		);
		// The resume really happened inside that trace: a phase the second process ran says it was resumed.
		assert.ok(
			rows.some((row) => (row.attributes ?? "").includes('"resumed":true')),
			`a resumed phase is stored: ${JSON.stringify(rows.map((row) => row.attributes).slice(0, 8))}`,
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

/**
 * What the provider receives, as one comparable string: the message transcript and every request option except the
 * adapter objects themselves (a span in one run and a no-op in the other are the same request to a provider).
 */
function captureProvider(dir: string, seen: string[]): Models {
	const faux = fauxProvider({
		provider: FAUX_PROVIDER,
		models: [{ id: FAUX_MODEL_ID }],
	});
	faux.setResponses([
		fauxAssistantMessage("a first answer"),
		fauxAssistantMessage("a second answer"),
	]);
	const models = createBotModels(fileCredentialStore(`${dir}/nonexistent-auth.json`));
	const capture = (model: unknown, context: { messages?: unknown }, options: unknown): void => {
		seen.push(
			JSON.stringify({
				model: (model as { id: string }).id,
				messages: context.messages,
				options: Object.keys((options ?? {}) as object)
					.filter((key) => key !== "telemetry" && key !== "signal")
					.sort()
					.map((key) => [
						key,
						// The session id is a uuidv7 of the real clock, new in every process whether the trace is on or
						// off; it names the incarnation, it is not part of the prompt. It is normalized to compare the rest.
						key === "sessionId" ? "<session>" : (options as Record<string, unknown>)[key],
					]),
			}),
		);
	};
	models.setProvider({
		...faux.provider,
		// pi-durable streams with `streamSimple`; both are captured, so a change of caller cannot hide a difference.
		stream: (model, context, options) => {
			capture(model, context, options);
			return faux.provider.stream(model, context, options);
		},
		streamSimple: (model, context, options) => {
			capture(model, context, options);
			return faux.provider.streamSimple(model, context, options);
		},
	});
	return models;
}

test("the prompt a provider receives is byte-identical whether the trace is on or off", async () => {
	const written: string[][] = [];
	for (const enabled of [false, true]) {
		const dataDir = enabled
			? tracedDir("pibot-trace-payload-")
			: mkdtempSync(path.join(os.tmpdir(), "pibot-trace-payload-"));
		mkdirSync(path.join(dataDir, "state"), { recursive: true, mode: 0o700 });
		const seen: string[] = [];
		// One fixed clock for both runs: the user message carries the time, which is the only other thing that differs.
		const bot = await openBotHarness({
			models: captureProvider(dataDir, seen),
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
			now: () => 1_700_000_000_000,
		});
		try {
			const settled = await bot.root
				.submit({ type: "input", content: "say hello" }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "done");
		} finally {
			await bot.close();
		}
		assert.ok(seen.length > 0, `the provider was called with the trace ${enabled ? "on" : "off"}`);
		written.push(seen);
		rmSync(dataDir, { recursive: true, force: true });
	}
	assert.equal(written[1]?.length, written[0]?.length, "the same number of requests");
	assert.deepEqual(written[1]?.[0], written[0]?.[0], "the first request is byte-identical");
});

test("a recorder that throws on every call never breaks the run it was meant to watch", async () => {
	// pi-durable does not isolate a throwing adapter, so the redacting wrapper must (run-trace.ts): every recorder
	// call here throws, and the work inside the spans must still complete — the failure stops recording, once.
	const throwing = new Proxy(
		{},
		{
			get: (_target, property) => {
				if (property === "metrics" || property === "propagation") return undefined;
				return () => {
					throw new Error("recorder exploded");
				};
			},
		},
	);
	let failures = 0;
	const { telemetry, stopped } = redactingTelemetry(throwing as never, {
		onFailure: () => failures++,
	});
	let depth = 0;
	await telemetry.startSpan({ name: "pi.durable.submit" }, async (span) => {
		depth++;
		span.setAttributes({ "submission.type": "input" });
		span.addEvent("pi.durable.entry", { "entry.kind": "pi.user" });
		span.setStatus({ status: "error", error: { name: "x", message: "y" } });
		await span.startSpan({ name: "pi.durable.phase" }, async (child) => {
			depth++;
			child.setAttributes({ phase: "request" });
		});
	});
	assert.equal(depth, 2, "both callbacks ran to their end");
	// A declared counter reached through the wrapper (pi.durable.reports is the schema's): the throwing recorder
	// must not escape through the metrics path either.
	telemetry.metrics?.counter("pi.durable.reports")?.add(1, { type: "host_error" });
	assert.equal(failures <= 1, true, `the failure is reported once, not per call (${failures})`);
	assert.equal(stopped(), true, "the first recorder failure stopped recording for good");
});

test("canary: a tool name the model invented, and the provider's own ids, never reach either table", async () => {
	// The model's answer is hostile bytes: a tool_call whose name is a path and a URL, a call id and a response id of
	// the same making. pi-durable records the block and the failed call; the boundary must drop every one of them.
	const NAME = "x-/Users/alice/private-https://example.com/token-CANARY-aa";
	const CALL = "call-/tmp/secret-CANARY-bb";
	const RESPONSE = "resp-https://example.com/leak-CANARY-cc";
	const dataDir = tracedDir("pibot-trace-hostile-");
	try {
		const bot = await openFauxBot(dataDir);
		try {
			bot.faux.setResponses([
				fauxAssistantMessage([fauxToolCall(NAME, {}, { id: CALL })], { responseId: RESPONSE }),
				fauxAssistantMessage("done", { responseId: RESPONSE }),
			]);
			await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
		} finally {
			await bot.close();
		}
		const rows = spans(dataDir);
		assert.ok(rows.length > 0, "the run was traced");
		for (const canary of [
			"CANARY-aa",
			"CANARY-bb",
			"CANARY-cc",
			"/Users/alice",
			"https://example.com",
		]) {
			assert.equal(wholeTraceText(dataDir).includes(canary), false, `${canary} is nowhere`);
		}
		// Positive controls of the same run: the block event is still recorded with its declared attributes, the
		// invented tool name is not on it, and provider ids never land however shaped.
		const blocks = rows.flatMap((row) =>
			(
				JSON.parse(row.events ?? "[]") as { name: string; attributes: Record<string, unknown> }[]
			).filter((event) => event.name === "pi.ai.block" && event.attributes?.type === "tool_call"),
		);
		assert.ok(blocks.length > 0, "the tool_call block event is recorded");
		assert.equal(
			blocks.every((event) => event.attributes.tool === undefined),
			true,
			`the invented name is dropped, the block kept: ${JSON.stringify(blocks)}`,
		);
		const keys = rows.flatMap((row) => Object.keys(JSON.parse(row.attributes ?? "{}")));
		assert.equal(
			keys.includes("response.id"),
			false,
			"response.id is never stored, however shaped",
		);
		assert.equal(
			keys.includes("tool.call_id"),
			false,
			"tool.call_id is never stored, however shaped",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a registered tool's own name is stored, and a slow tool call proves the registry path", async () => {
	const dataDir = tracedDir("pibot-trace-tools-");
	try {
		const bot = await openFauxBot(dataDir, { slowToolMs: 50 });
		try {
			const settled = await bot.root
				.submit({ type: "input", content: "run the slow tool" }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "done");
		} finally {
			await bot.close();
		}
		const rows = spans(dataDir);
		assert.ok(
			rows.some((row) => (row.attributes ?? "").includes('"tool.name":"slow"')),
			`the registered tool's name is stored: ${JSON.stringify(rows.map((row) => row.attributes))}`,
		);
		const blocks = rows.flatMap((row) =>
			(
				JSON.parse(row.events ?? "[]") as { name: string; attributes: Record<string, unknown> }[]
			).filter((event) => event.name === "pi.ai.block" && event.attributes?.type === "tool_call"),
		);
		assert.ok(
			blocks.some((event) => event.attributes.tool === "slow"),
			`the block names the registered tool: ${JSON.stringify(blocks)}`,
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("canary: a callback throw over a real store leaves a bare error status, never the thrown message", async () => {
	// The exact recorder path of the reviewer's probe: chord copies a thrown error's message into a span whose callback
	// throws without an explicit status (recorder.js:193-201), so the redacting wrapper pre-marks one (run-trace.ts).
	// Real SQLite, real recorder, a throw inside the wrapped callback — pi-durable isolates its own hooks and faults,
	// so this is the only deterministic way onto the path.
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-cbthrow-"));
	const file = path.join(dir, "trace.sqlite");
	try {
		const db = await openNodeSqliteDatabase(file);
		const store = await createSqliteTelemetry(db, {});
		const { telemetry } = redactingTelemetry(store, {
			names: { tools: new Set(), extensions: new Set(), tasks: new Set(["pi.generation"]) },
		});
		let propagated: unknown;
		await telemetry
			.startSpan({ name: "pi.durable.submit" }, async (span) => {
				await span.startSpan({ name: "pi.durable.phase" }, async () => {
					throw new Error(`phase exploded: ${CANARY}`);
				});
			})
			.then(
				() => {},
				(error) => {
					propagated = error;
				},
			);
		assert.ok(propagated instanceof Error, "the throw still reaches its caller");
		await store.close();
		await db.close();

		const read = new DatabaseSync(file, { readOnly: true });
		const rows = read.prepare("SELECT * FROM telemetry_spans").all() as Record<string, string>[];
		read.close();
		assert.ok(rows.length > 0, "the spans were recorded");
		const text = JSON.stringify(rows);
		assert.equal(text.includes(CANARY), false, "the thrown message is nowhere");
		assert.equal(text.includes("phase exploded"), false, "not one word of it survived");
		// Both levels carry a bare error status: the one the throw happened in, and every parent it propagated through.
		const bare = rows.filter((row) => row.status === '{"status":"error"}');
		assert.ok(
			bare.length >= 1,
			`explicit redacted statuses pre-empted the auto-capture: ${JSON.stringify(rows.map((row) => [row.name, row.status]))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the boundary, key by key: closed sets enforced, hostile values dropped, declared values kept", async () => {
	// The deterministic probe of the whole matrix over a real SQLite store: every hostile key the reviewer used,
	// exactly what persists, exactly what is dropped. The names sets stand in for the harness registry's.
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-matrix-"));
	const file = path.join(dir, "trace.sqlite");
	try {
		const db = await openNodeSqliteDatabase(file);
		const store = await createSqliteTelemetry(db, {});
		const names = {
			tools: new Set(["read", "slow"]),
			extensions: new Set(["run-trace"]),
			tasks: new Set(["pi.generation", "pi.tool", "pibot.job-run"]),
		};
		const { telemetry } = redactingTelemetry(store, { names });
		let nestedThrew = false;
		await telemetry.startSpan({ name: "pi.durable.phase" }, async (span) => {
			span.setAttributes({
				"task.name": "pi.generation", // registered task: kept
				phase: "request", // local vocabulary: kept
				"tool.name": "slow", // registered tool: kept
				extension: "run-trace", // registered extension: kept
			});
			span.setAttributes({
				"tool.name": "x-/Users/alice/private", // invented tool: dropped
				"response.id": "resp-https://evil.example", // provider bytes: always dropped
				"tool.call_id": "call-/tmp/secret", // provider bytes: always dropped
				extension: "x-evil-extension", // unknown extension: dropped
				"task.name": "x-invented-task", // unknown task: dropped
			});
			span.addEvent("pi.durable.entry", { "entry.kind": "pi.user", "entry.id": 1 }); // kept whole
			span.addEvent("pi.durable.entry", { "entry.kind": "x-custom-CANARY", "entry.id": 2 }); // kind dropped, id kept
			span.addEvent("pi.ai.block", { type: "tool_call", index: 0, chars: 5, tool: "slow" }); // kept whole
			span.addEvent("pi.ai.block", { type: "tool_call", index: 1, chars: 5, tool: "x-evil" }); // tool dropped
			span.addEvent("pi.ai.block", { type: "x-not-a-block-type", index: 2, chars: 5 }); // enum violation dropped
			span.setAttributes({ stop: "stop" }); // enum member: kept
			span.setAttributes({ stop: "x-not-a-stop-reason" }); // enum violation: dropped
			// A throw inside a nested callback: the recorder's auto-capture must find an explicit redacted status.
			await span
				.startSpan({ name: "pi.durable.phase" }, async () => {
					throw new Error(`nested throw: ${CANARY}`);
				})
				.then(
					() => {},
					() => {
						nestedThrew = true;
					},
				);
			// Links carry attributes too; the same boundary applies to them.
			span.addLink({
				context: span,
				attributes: { "tool.name": "x-evil-link-tool", "entry.kind": "pi.user" },
			});
		});
		// Carriers come back out of records other processes wrote: anything not in chord's own id shape — corruption, a
		// hand-written record — must be nobody's parent, or a hostile trace_id would graft this run onto another trace.
		const hostileCarrier = {
			"pi-sqlite-span": "../../etc/passwd-CANARY",
			"pi-sqlite-trace": "https://evil.example/trace-CANARY",
		};
		const extracted = telemetry.propagation?.extract(hostileCarrier);
		assert.ok(extracted !== undefined, "extract never throws on hostile bytes");
		await extracted?.startSpan({ name: "pi.durable.phase" }, async (child) => {
			child.setAttributes({ "task.name": "pi.generation" });
		});
		const malformed = telemetry.propagation?.extract({
			// Non-strings on purpose, cast through the type: corruption is not typed.
			"pi-sqlite-span": 42 as unknown as string,
			"pi-sqlite-trace": null as unknown as string,
		});
		await malformed?.startSpan({ name: "pi.durable.phase" }, async () => {});
		assert.equal(nestedThrew, true, "the nested throw propagated to its caller");
		await store.close();
		await db.close();

		const read = new DatabaseSync(file, { readOnly: true });
		const rows = read.prepare("SELECT * FROM telemetry_spans").all() as Record<string, string>[];
		read.close();
		assert.ok(rows.length >= 2, `spans were recorded: ${rows.length}`);
		const text = JSON.stringify(rows);
		for (const hostile of [
			"x-/Users/alice/private",
			"resp-https://evil.example",
			"call-/tmp/secret",
			"x-evil-extension",
			"x-invented-task",
			"x-custom-CANARY",
			"x-evil-link-tool",
			"x-not-a-stop-reason",
			"x-not-a-block-type",
			"nested throw",
			CANARY,
		]) {
			assert.equal(text.includes(hostile), false, `${hostile} dropped`);
		}
		// Declared values survive: the boundary drops, it does not sterilize.
		const roots = rows.filter((row) => row.parent_id === null);
		const parent = roots.find((row) => row.name === "pi.durable.phase");
		assert.ok(parent, "the parent phase is stored");
		const attrs = JSON.parse(parent?.attributes ?? "{}") as Record<string, unknown>;
		assert.equal(attrs["task.name"], "pi.generation");
		assert.equal(attrs.phase, "request");
		assert.equal(attrs["tool.name"], "slow");
		assert.equal(attrs.extension, "run-trace");
		assert.equal(attrs.stop, "stop");
		const events = JSON.parse(parent?.events ?? "[]") as {
			name: string;
			attributes: Record<string, unknown>;
		}[];
		const first = events.find((event) => event.attributes?.["entry.id"] === 1);
		const second = events.find((event) => event.attributes?.["entry.id"] === 2);
		assert.equal(first?.attributes["entry.kind"], "pi.user", "a declared entry kind is kept");
		assert.equal(
			second?.attributes["entry.kind"],
			undefined,
			"a custom kind is dropped, the id kept",
		);
		const goodBlock = events.find((event) => event.attributes?.index === 0);
		const evilBlock = events.find((event) => event.attributes?.index === 1);
		assert.equal(goodBlock?.attributes.tool, "slow");
		assert.equal(evilBlock?.attributes.tool, undefined);
		// The hostile carrier: its bytes are nowhere, and the spans extracted from it are roots — grafted onto nothing.
		assert.equal(text.includes("passwd-CANARY"), false, "the hostile span id is nowhere");
		assert.equal(text.includes("evil.example"), false, "the hostile trace id is nowhere");
		assert.ok(
			rows.every((row) => /^[0-9a-f-]+:\d+$/.test(row.trace_id)),
			`every trace id is chord's own shape, never the carrier's bytes: ${JSON.stringify(rows.map((row) => row.trace_id))}`,
		);
		// The nested throw: a bare redacted error status, and the message nowhere (already asserted above).
		assert.ok(
			rows.some((row) => row.status === '{"status":"error"}'),
			`the throw left a bare redacted error status: ${JSON.stringify(rows.map((row) => row.status))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the entry-kind closed set covers every kind the sources write, and nothing else shaped like one", () => {
	// run-trace.ts hardcodes ENTRY_KINDS; this scans the source tree for every `*KIND = "…"` definition (whatever its
	// suffix) and every `kind:` literal shaped like an entry kind — `pi.`/`pibot.` dotted or the unprefixed `job-*`
	// accident family — so a new kind fails here until the set is updated: the closed set can never silently go stale.
	const core = path.join(import.meta.dirname, "..", "src", "core");
	const written = new Set<string>();
	const scan = (dir: string): void => {
		for (const file of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, file.name);
			if (file.isDirectory()) {
				scan(full);
				continue;
			}
			if (!file.name.endsWith(".ts")) continue;
			const source = readFileSync(full, "utf8");
			for (const match of source.matchAll(
				/\b[A-Z][A-Z0-9_]*KIND = "((?:pi(?:bot)?\.|job-)[a-z0-9.-]+)"/g,
			))
				written.add(match[1] as string);
			for (const match of source.matchAll(/kind: "((?:pi(?:bot)?\.|job-)[a-z0-9.-]+)",/g))
				written.add(match[1] as string);
		}
	};
	scan(core);
	const traceSource = readFileSync(path.join(core, "run-trace.ts"), "utf8");
	const missing = [...written].filter((kind) => !traceSource.includes(`"${kind}"`));
	// Entry kinds and document kinds share the literal shape; documents never reach a transcript, so a doc kind in the
	// set harms nothing — but every kind a writer commits MUST be in it. The doc kinds below are filtered by hand:
	// check what a new one is before adding it here).
	const notEntryKinds = new Set([
		// Task definition kinds (defineTask), never transcript entries.
		"pibot.job-run",
		"pibot.room-run",
		// Document kinds (defineDoc/defineDocFamily), never transcript entries.
		"pibot.denial-breaker",
		"pibot.memory-taint",
		"pibot.memory-quarantine",
		"pibot.memory-quarantine-index",
		"pibot.app-proposal",
		"pibot.approval-index",
		"pibot.ask-queue",
		"pibot.ask-pending-cancels",
		"pibot.ask-wait",
		"pibot.binding",
		"pibot.bot",
		"pibot.bots",
		"pibot.bot-proposal",
		"pibot.bot-weekly-limit",
		"pibot.browser-handoff",
		"pibot.compact-req",
		"pibot.job",
		"pibot.job-index",
		"pibot.job-meta",
		"pibot.memory",
		"pibot.order",
		"pibot.owner",
		"pibot.permissions",
		"pibot.primary",
		"pibot.reaction",
		"pibot.reaction-index",
		"pibot.rooms",
		"pibot.routine-index",
		"pibot.routine-run",
		"pibot.run-activity",
		"pibot.share",
		"pibot.share-links",
		"pibot.skill-proposal",
		"pibot.snoozes",
		"pibot.voice-settings",
		"pibot.web-blocked",
		"pibot.web-chat-hosts",
		"pibot.web-provenance",
		"pibot.web-sources",
		// Task kinds written through task constants, never transcript entries.
		"pibot.ask-reply-deliver",
		"pibot.memory-sweep",
		"pibot.room-chain",
		"pibot.routine-fire",
	]);
	// A stale exclusion is as dangerous as a missing kind: it silently hides a real entry kind from the scan (it did,
	// for pibot.job-result). Every exclusion must actually appear in the scanned sources.
	const stale = [...notEntryKinds].filter((kind) => !written.has(kind));
	assert.deepEqual(
		stale,
		[],
		`exclusion list entries no longer written anywhere — re-check what they are: ${stale.join(", ")}`,
	);
	const uncovered = missing.filter((kind) => !notEntryKinds.has(kind));
	assert.deepEqual(
		uncovered,
		[],
		`entry kinds written in src/core but missing from the trace closed set: ${uncovered.join(", ")}`,
	);
});

test("rows older than the retention age out at startup even while the switch stays off", async () => {
	// chord's recorder cleans only in its own flushes, so the harness prunes once at open (run-trace.ts pruneTrace):
	// old rows go, young rows stay, and the switch never had to be on.
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-prune-"));
	try {
		mkdirSync(path.join(dataDir, "state"), { recursive: true, mode: 0o700 });
		// A trace a week-and-a-bit old, written by a real recorder of a run long past.
		const file = path.join(dataDir, "state", TRACE_FILE);
		const db = await openNodeSqliteDatabase(file);
		const store = await createSqliteTelemetry(db, {});
		await store.startSpan({ name: "pi.durable.submit" }, async () => {});
		await store.close();
		// chord's sql.js only exports its in-memory database when the database closes, so the aging update must come
		// after that close or the export would overwrite it.
		await db.close();
		const direct = new DatabaseSync(file);
		const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) * 1000;
		direct.prepare("UPDATE telemetry_spans SET started_us = ?, ended_us = ?").run(old, old);
		// One young row besides the aged ones: without it a prune that deletes EVERYTHING would pass too.
		direct
			.prepare(
				"INSERT INTO telemetry_spans (id, trace_id, parent_id, name, started_us, ended_us, attributes, events, links, status) VALUES ('young:1', 'young:1', NULL, 'pi.durable.submit', ?, ?, '{}', '[]', '[]', '{}')",
			)
			.run(Date.now() * 1000, Date.now() * 1000);
		direct.close();
		const rowsBefore = spans(dataDir).length;
		assert.ok(rowsBefore > 1, "the file has aged rows and the young control");

		const bot = await openFauxBot(dataDir); // the switch is off: nothing writes, but the prune still runs
		await bot.close();
		const after = spans(dataDir);
		assert.equal(after.length, 1, "the aged rows are gone although nothing recorded this run");
		assert.equal(after[0]?.trace_id, "young:1", "the young row survives the prune");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a damaged trace file gets an honest answer in plain words, never a crash or a wrong trace", async () => {
	// chord keeps span attributes, events, links and status as JSON text in SQLite columns: hand-edit one into garbage
	// and the parse fails mid-read. The CLI says so instead of crashing or printing a half-true tree (trace-read.ts).
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-broken-"));
	try {
		mkdirSync(path.join(dataDir, "state"), { recursive: true, mode: 0o700 });
		writeFileSync(path.join(dataDir, "state", "trace.json"), '{"enabled":true}\n', { mode: 0o600 });
		const bot = await openFauxBot(dataDir);
		try {
			const settled = await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "done");
		} finally {
			await bot.close();
		}
		const file = path.join(dataDir, "state", TRACE_FILE);
		const direct = new DatabaseSync(file);
		direct.prepare("UPDATE telemetry_spans SET attributes = 'not-json'").run();
		direct.close();
		const report = await traceReport(dataDir);
		assert.match(report, /cannot be read as a trace/);
		assert.match(report, /nothing is printed rather than a wrong trace/);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
