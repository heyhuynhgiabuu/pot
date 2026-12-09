// Slice 3 Web Trace API tests (docs/tech-layer-design.md Slice 3):
// Layer-2 redaction break test, corrupt SQLite/JSON handling, pagination & filters,
// strict 400/401/404 validation, state/ untouched (live WAL and stopped), ask_bot handoffs,
// and switch + restart + stopped state.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createSqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createBot } from "../src/core/bots.ts";
import { setTraceEnabled, TRACE_FILE } from "../src/core/run-trace.ts";
import { CORRUPT_TRACE_MESSAGE, readTraceDetail, readTracePage } from "../src/core/trace-read.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { tempDir, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function dirSnapshot(dir: string): Record<string, number> {
	const out: Record<string, number> = {};
	for (const name of readdirSync(dir).sort()) {
		out[name] = statSync(path.join(dir, name)).size;
	}
	return out;
}

/** Seed a trace.sqlite file with arbitrary raw span rows (for Layer-2 redaction & pagination tests). */
async function seedTraceDb(
	stateDir: string,
	rows: {
		id: string;
		traceId: string;
		parentId?: string | null;
		name: string;
		startedUs: number;
		endedUs: number;
		attributes: Record<string, unknown>;
		events?: unknown[];
		links?: unknown[];
		status?: Record<string, unknown>;
	}[],
): Promise<void> {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const file = path.join(stateDir, TRACE_FILE);
	// Initialize schema via chord's createSqliteTelemetry, then insert raw rows directly.
	const chordDb = await openNodeSqliteDatabase(file);
	const store = await createSqliteTelemetry(chordDb);
	await store.close();
	await chordDb.close();

	const db = new DatabaseSync(file);
	try {
		const stmt = db.prepare(
			`INSERT INTO telemetry_spans
			 (id, trace_id, parent_id, name, started_us, ended_us, attributes, events, links, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const row of rows) {
			stmt.run(
				row.id,
				row.traceId,
				row.parentId ?? null,
				row.name,
				row.startedUs,
				row.endedUs,
				JSON.stringify(row.attributes),
				JSON.stringify(row.events ?? []),
				JSON.stringify(row.links ?? []),
				JSON.stringify(row.status ?? { status: "ok" }),
			);
		}
	} finally {
		db.close();
	}
}

test("Layer-2 redaction: hand-inserted secrets, unlisted attrs, connector tools and raw ids never leak", async () => {
	const dataDir = tempDir();
	const stateDir = path.join(dataDir, "state");
	const SECRET = "SUPER-SECRET-TOKEN-998877";
	const traceId = "11111111-1111-4111-8111-111111111111:1";
	const nowUs = Date.now() * 1000;

	await seedTraceDb(stateDir, [
		{
			id: "11111111-1111-4111-8111-111111111111:1",
			traceId,
			name: "pi.durable.submit",
			startedUs: nowUs,
			endedUs: nowUs + 2_000_000,
			attributes: {
				"conversation.id": 42,
				"submission.id": 999,
				"pibot.bot": `INVALID BOT NAME ${SECRET}`,
				"unlisted.secret": SECRET,
			},
			events: [
				{
					name: "pi.durable.entry",
					time_ms: Date.now(),
					attributes: { "entry.kind": `custom.${SECRET}` },
				},
			],
		},
		{
			id: "11111111-1111-4111-8111-111111111111:2",
			traceId,
			parentId: "11111111-1111-4111-8111-111111111111:1",
			name: "pi.durable.phase",
			startedUs: nowUs + 100_000,
			endedUs: nowUs + 800_000,
			attributes: {
				"task.name": "pi.tool",
				"tool.name": `mcp_connector_${SECRET}`,
				"tool.call_id": `call_${SECRET}`,
			},
			status: {
				status: "error",
				error: { name: `CustomError_${SECRET}`, message: `Boom: ${SECRET}` },
			},
		},
		{
			id: "11111111-1111-4111-8111-111111111111:3",
			traceId,
			parentId: "11111111-1111-4111-8111-111111111111:1",
			name: "pi.ai.request",
			startedUs: nowUs + 900_000,
			endedUs: nowUs + 1_500_000,
			attributes: {
				provider: "openai",
				model: "gpt-4.1",
				"response.id": `resp_${SECRET}`,
				"usage.input": 100,
				"usage.output": 50,
			},
			status: {
				status: "error",
				error: { name: "provider_error", message: `Bearer ${SECRET}` },
			},
		},
	]);

	await withServer(
		async (h) => {
			const list = await h.get("/api/traces");
			assert.equal(list.status, 200);
			const listText = JSON.stringify(list.json);
			assert.ok(!listText.includes(SECRET), "secret must not appear in GET /api/traces");
			assert.ok(!listText.includes("conversation 42"), "raw conversation id must not appear");
			assert.equal(list.json.runs.length, 1);
			assert.equal(list.json.runs[0].bot, "unknown");
			assert.equal(list.json.runs[0].woke, "a run");
			assert.equal(list.json.runs[0].outcome, "error");

			const detail = await h.get(`/api/traces/${encodeURIComponent(traceId)}`);
			assert.equal(detail.status, 200);
			const detailText = JSON.stringify(detail.json);
			assert.ok(!detailText.includes(SECRET), "secret must not appear in GET /api/traces/:id");
			assert.ok(!detailText.includes("response.id"), "response.id must be dropped");
			assert.ok(!detailText.includes("tool.call_id"), "tool.call_id must be dropped");
			const steps = detail.json.run.steps as {
				kind: string;
				label: string;
				status: string;
				errorName?: string;
			}[];
			const toolStep = steps.find((s) => s.kind === "tool");
			assert.ok(toolStep);
			assert.equal(toolStep.label, "a tool", "non-registry tool becomes 'a tool'");
			assert.equal(toolStep.errorName, undefined, "unlisted error name is dropped");
			const modelStep = steps.find((s) => s.kind === "model");
			assert.ok(modelStep);
			assert.equal(modelStep.errorName, "provider_error", "allowlisted error name is kept");
		},
		{ dataDir },
	);
});

test("Layer-2 regressions: tampered trace_id never leaks via cursor, and __proto__/toString entry.kind maps to 'a run'", async () => {
	const dataDir = tempDir();
	const stateDir = path.join(dataDir, "state");
	const SECRET = "CURSOR-SECRET-LEAK-777";
	const nowUs = Date.now() * 1000;
	const validId = "55555555-5555-4555-8555-555555555555:1";
	const validId2 = "55555555-5555-4555-8555-555555555555:2";

	await seedTraceDb(stateDir, [
		{
			id: validId2,
			traceId: validId2,
			name: "pi.durable.submit",
			startedUs: nowUs + 2_000_000,
			endedUs: nowUs + 2_500_000,
			attributes: { "pibot.bot": "pi" },
			events: [
				{
					name: "pi.durable.entry",
					time_ms: Date.now(),
					attributes: { "entry.kind": "__proto__" },
				},
			],
		},
		{
			id: `tampered:${SECRET}`,
			traceId: `tampered:${SECRET}`,
			name: "pi.durable.submit",
			startedUs: nowUs + 1_000_000,
			endedUs: nowUs + 1_500_000,
			attributes: { "pibot.bot": "pi" },
		},
		{
			id: validId,
			traceId: validId,
			name: "pi.durable.submit",
			startedUs: nowUs,
			endedUs: nowUs + 500_000,
			attributes: { "pibot.bot": "pi" },
			events: [
				{ name: "pi.durable.entry", time_ms: Date.now(), attributes: { "entry.kind": "toString" } },
			],
		},
	]);

	// Limit 2 lands on the tampered trace_id with more === true; cursor must be dropped, never echoing SECRET.
	const page = await readTracePage(dataDir, { limit: 2 });
	assert.equal(page.cursor, undefined, "tampered trace_id cursor must be omitted");
	assert.ok(!JSON.stringify(page).includes(SECRET), "secret must not leak in page or cursor");
	assert.equal(page.runs.length, 1);
	assert.equal(page.runs[0]?.woke, "a run", "__proto__ entry.kind must fall back to 'a run'");

	const all = await readTracePage(dataDir, { limit: 10 });
	assert.equal(all.runs.length, 2);
	assert.equal(all.runs[1]?.woke, "a run", "toString entry.kind must fall back to 'a run'");
});

test("corrupt trace.sqlite or corrupt JSON returns plain corrupt message with no SQL text", async () => {
	const dataDir = tempDir();
	const stateDir = path.join(dataDir, "state");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	writeFileSync(path.join(stateDir, TRACE_FILE), "not a sqlite database at all", { mode: 0o600 });

	await withServer(
		async (h) => {
			const list = await h.get("/api/traces");
			assert.equal(list.status, 200);
			assert.deepEqual(list.json, { runs: [], corrupt: CORRUPT_TRACE_MESSAGE });

			const detail = await h.get("/api/traces/11111111-1111-4111-8111-111111111111%3A1");
			assert.equal(detail.status, 200);
			assert.deepEqual(detail.json, { corrupt: CORRUPT_TRACE_MESSAGE });
		},
		{ dataDir },
	);

	// Also test corrupt JSON inside an otherwise valid SQLite span row.
	const dataDir2 = tempDir();
	const stateDir2 = path.join(dataDir2, "state");
	const traceId = "22222222-2222-4222-8222-222222222222:1";
	await seedTraceDb(stateDir2, [
		{
			id: traceId,
			traceId,
			name: "pi.durable.submit",
			startedUs: Date.now() * 1000,
			endedUs: Date.now() * 1000 + 1000,
			attributes: { "pibot.bot": "pi" },
		},
	]);
	const db = new DatabaseSync(path.join(stateDir2, TRACE_FILE));
	db.prepare("UPDATE telemetry_spans SET attributes = '{bad-json' WHERE trace_id = ?").run(traceId);
	db.close();

	const page = await readTracePage(dataDir2);
	assert.deepEqual(page, { runs: [], corrupt: CORRUPT_TRACE_MESSAGE });
	const detail = await readTraceDetail(dataDir2, traceId, { knownTools: new Set(["read"]) });
	assert.deepEqual(detail, { corrupt: CORRUPT_TRACE_MESSAGE });
});

test("pagination (25 -> 20 + 5) and filters (bot, errors) work via GET /api/traces", async () => {
	const dataDir = tempDir();
	const stateDir = path.join(dataDir, "state");
	const baseUs = Date.now() * 1000 - 60_000_000;
	const rows = [];
	for (let i = 1; i <= 25; i++) {
		const traceId = `33333333-3333-4333-8333-333333333333:${i}`;
		const bot = i % 3 === 0 ? "scout" : "pi";
		const failed = i % 5 === 0;
		rows.push({
			id: traceId,
			traceId,
			name: "pi.durable.submit",
			startedUs: baseUs + i * 1_000_000,
			endedUs: baseUs + i * 1_000_000 + 500_000,
			attributes: { "pibot.bot": bot },
			status: failed
				? { status: "error", error: { name: "task_failed", message: "" } }
				: { status: "ok" },
		});
	}
	await seedTraceDb(stateDir, rows);

	await withServer(
		async (h) => {
			const page1 = await h.get("/api/traces?limit=20");
			assert.equal(page1.status, 200);
			assert.equal(page1.json.runs.length, 20);
			assert.equal(typeof page1.json.cursor, "string");

			const page2 = await h.get(
				`/api/traces?limit=20&cursor=${encodeURIComponent(page1.json.cursor)}`,
			);
			assert.equal(page2.status, 200);
			assert.equal(page2.json.runs.length, 5);
			assert.equal(page2.json.cursor, undefined);

			const scoutOnly = await h.get("/api/traces?limit=50&bot=scout");
			assert.equal(scoutOnly.status, 200);
			assert.equal(scoutOnly.json.runs.length, 8);
			assert.ok(scoutOnly.json.runs.every((r: { bot: string }) => r.bot === "scout"));

			const errorsOnly = await h.get("/api/traces?limit=50&errors=1");
			assert.equal(errorsOnly.status, 200);
			assert.equal(errorsOnly.json.runs.length, 5);
			assert.ok(errorsOnly.json.runs.every((r: { outcome: string }) => r.outcome === "error"));
		},
		{ dataDir },
	);
});

test("strict query validation (400), missing trace (404), and auth gate (401)", async () => {
	await withServer(async (h) => {
		// Unauthenticated request -> 401
		const noAuth = await h.request("GET", "/api/traces", { cookie: false });
		assert.equal(noAuth.status, 401);

		// Absent trace.sqlite -> 200 { runs: [] }
		const empty = await h.get("/api/traces");
		assert.equal(empty.status, 200);
		assert.deepEqual(empty.json, { runs: [] });

		const badQueries = [
			"/api/traces?limit=0",
			"/api/traces?limit=51",
			"/api/traces?limit=abc",
			"/api/traces?bot=BAD_SLUG",
			"/api/traces?bot=",
			"/api/traces?errors=maybe",
			"/api/traces?cursor=not-json",
			"/api/traces?cursor=%5B-1%2C%2211111111-1111-4111-8111-111111111111%3A1%22%5D",
			"/api/traces?cursor=%5B100%2C%22not-a-chord-id%22%5D",
			"/api/traces/not-a-chord-id",
		];
		for (const q of badQueries) {
			const res = await h.get(q);
			assert.equal(res.status, 400, `expected 400 for ${q}, got ${res.status}`);
		}

		const missing = await h.get("/api/traces/44444444-4444-4444-8444-444444444444%3A99");
		assert.equal(missing.status, 404);
	});
});

test("ask_bot handoffs (linkedFrom / linkedTo) and state/ untouched both live and stopped", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-handoff-"));
	try {
		const stateDir = path.join(dir, "state");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		setTraceEnabled(stateDir, true);
		const bot = await openFauxBot(dir, {
			responses: [
				(context) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult") {
						return fauxAssistantMessage("Got it from scout.");
					}
					const text =
						typeof last?.content === "string"
							? last.content
							: Array.isArray(last?.content)
								? last.content.map((b) => (b.type === "text" ? b.text : "")).join("")
								: "";
					if (text.includes("Check status")) {
						return fauxAssistantMessage("Scout says all green.");
					}
					return fauxAssistantMessage(
						[fauxToolCall("ask_bot", { bot: "scout", question: "Check status" })],
						{ stopReason: "toolUse" },
					);
				},
				fauxAssistantMessage("Scout says all green."),
				fauxAssistantMessage("Got it from scout."),
				fauxAssistantMessage("Done."),
				fauxAssistantMessage("Done 2."),
			],
		});
		try {
			await createBot(bot.harness, { slug: "scout", name: "Scout", role: "Helper" });
			await bot.root.submit({ type: "input", content: [{ type: "text", text: "Ask scout" }] }, ctx);
			await bot.root.waitForIdle(ctx);
			await new Promise((r) => setTimeout(r, 250));
			await bot.root.waitForIdle(ctx);

			// Live WAL read must leave state/ untouched.
			const liveBefore = dirSnapshot(stateDir);
			await readTracePage(dir);
			const liveAfter = dirSnapshot(stateDir);
			assert.deepEqual(liveAfter, liveBefore, "live readTracePage must not touch state/");
		} finally {
			await bot.close();
		}

		// Stopped (no -wal) read must also leave state/ untouched and resolve handoffs.
		const stoppedBefore = dirSnapshot(stateDir);
		const page = await readTracePage(dir, { limit: 50 });
		assert.ok(page.runs.length >= 2, `expected >= 2 runs, got ${page.runs.length}`);

		// Bot filter must match every row labeled "scout" under All bots (including conversation-fallback traces).
		const allScoutCount = page.runs.filter((r) => r.bot === "scout").length;
		const scoutFiltered = await readTracePage(dir, { limit: 50, bot: "scout" });
		assert.equal(
			scoutFiltered.runs.length,
			allScoutCount,
			`bot=scout filter (${scoutFiltered.runs.length}) must match All bots Scout count (${allScoutCount})`,
		);

		let foundLinkedTo = false;
		let foundLinkedFrom = false;
		for (const run of page.runs) {
			const detail = await readTraceDetail(dir, run.traceId, {
				knownTools: new Set(["ask_bot", "read", "write", "edit", "bash"]),
			});
			assert.ok(detail.run);
			for (const item of [...detail.run.linkedFrom, ...detail.run.linkedTo]) {
				assert.notEqual(
					item.bot,
					detail.run.bot,
					`same-bot trace link must not appear as a handoff chip (${detail.run.bot})`,
				);
			}
			if (detail.run.linkedTo.length > 0) {
				foundLinkedTo = true;
				const scoutLinks = detail.run.linkedTo.filter((x) => x.bot === "scout");
				assert.equal(
					scoutLinks.length,
					1,
					`expected 1 scout handoff chip (provisional duplicate dropped), got ${scoutLinks.length}`,
				);
				const firstScout = scoutLinks[0];
				assert.ok(firstScout);
				const target = await readTraceDetail(dir, firstScout.traceId, {
					knownTools: new Set(["ask_bot", "read", "write", "edit", "bash"]),
				});
				assert.ok(
					(target.run?.steps.length ?? 0) > 0,
					"handoff chip must point to Scout's executed trace with steps",
				);
			}
			if (detail.run.linkedFrom.length > 0) foundLinkedFrom = true;
		}
		const stoppedAfter = dirSnapshot(stateDir);
		assert.deepEqual(stoppedAfter, stoppedBefore, "stopped read must not touch state/");
		assert.ok(foundLinkedTo, "expected at least one trace with linkedTo handoff");
		assert.ok(foundLinkedFrom, "expected at least one trace with linkedFrom handoff");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("switch persists across restart and reports stopped: true when trace fails to open", async () => {
	const dataDir = tempDir();
	// 1. Start off, toggle on -> { enabled: true, active: false, stopped: false }
	await withServer(
		async (h) => {
			const on = await h.request("PUT", "/api/settings/trace", { body: { enabled: true } });
			assert.equal(on.status, 200);
			assert.deepEqual(on.json, { enabled: true, active: false, stopped: false });
		},
		{ dataDir },
	);

	// 2. Restart over same dataDir -> { enabled: true, active: true, stopped: false }, then toggle off -> { enabled: false, active: true, stopped: false }
	await withServer(
		async (h) => {
			const active = await h.get("/api/settings/trace");
			assert.equal(active.status, 200);
			assert.deepEqual(active.json, { enabled: true, active: true, stopped: false });

			const off = await h.request("PUT", "/api/settings/trace", { body: { enabled: false } });
			assert.equal(off.status, 200);
			assert.deepEqual(off.json, { enabled: false, active: true, stopped: false });
		},
		{ dataDir },
	);

	// 3. Corrupt trace.sqlite directory collision so openRunTrace fails at startup -> stopped: true
	const brokenDir = tempDir();
	const brokenState = path.join(brokenDir, "state");
	mkdirSync(path.join(brokenState, TRACE_FILE), { recursive: true });
	setTraceEnabled(brokenState, true);
	await withServer(
		async (h) => {
			const res = await h.get("/api/settings/trace");
			assert.equal(res.status, 200);
			assert.deepEqual(res.json, { enabled: true, active: false, stopped: true });
		},
		{ dataDir: brokenDir },
	);
});
