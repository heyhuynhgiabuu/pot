// Prompt-cache misses and their causes (scripts/cache-misses.ts, P3 cache measurement): the read-only script over a real
// faux-provider data directory attributes the request after a mid-run memory save to the memory section, and a run
// without that save does not; a hand-built transcript pins the attribution itself (a changed section, a tool added, a
// compaction, a cold start); and the script leaves everything under `<dataDir>/state` as it found it. Faux provider (its
// simulated prompt cache reports cacheRead/cacheWrite), no network, no real tokens.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { cacheMissReports, requestLines } from "../scripts/cache-misses.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = path.resolve(import.meta.dirname, "..");
/** The prefix of the temp directories the script copies a WAL database into (scripts/cache-misses.ts). */
const TEMP_PREFIX = "pibot-cache-misses-";

/** One stored request as the ledger keeps it: only the cache numbers matter here. */
type StoredCall = { cacheRead: number; cacheWrite: number };

/** Every file under `<dataDir>/state` as name, size and modification time. */
function snapshot(dataDir: string): string[] {
	const dir = path.join(dataDir, "state");
	return readdirSync(dir)
		.sort()
		.map((name) => {
			const stats = statSync(path.join(dir, name));
			return `${name} ${stats.size} ${stats.mtimeMs}`;
		});
}

/**
 * Give the database a `-wal` file holding one committed entry the main file does not have: a second process appends a
 * third assistant entry to `conversationId` in WAL mode and exits without closing, as a crash or a kill would leave it,
 * so the row lives only in the `-wal`. This is content `cacheMissReports` reads, not a bystander table, so a copy that
 * ignores the `-wal` loses a request. The caller deletes the `-shm` that process made, which is the state an unclean
 * stop leaves.
 */
function writeWal(dbPath: string, conversationId: number): void {
	const record = JSON.stringify({
		id: 9_000,
		conversationId,
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text: "from the wal" }],
				usage: { input: 3_000, output: 5, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const script = `import { DatabaseSync } from "node:sqlite";
		const db = new DatabaseSync(${JSON.stringify(dbPath)});
		db.exec("PRAGMA journal_mode = WAL");
		db.prepare("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (?, ?, ?, ?)")
			.run(9000, ${conversationId}, 9000, ${JSON.stringify(record)});
		process.exit(0);`;
	execFileSync(process.execPath, ["--input-type=module", "-e", script]);
}

/**
 * One turn of the faux bot: it reads a long file (and, when `memory`, saves a note first) in one step, then answers, so
 * there are two requests and the second one's prompt is big enough to be a cache candidate.
 */
async function oneTurn(options: {
	memory: boolean;
}): Promise<{ dataDir: string; calls: StoredCall[] }> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-cache-misses-"));
	mkdirSync(path.join(dataDir, "workspace", "pi"), { recursive: true });
	writeFileSync(
		path.join(dataDir, "workspace", "pi", "log.txt"),
		Array.from({ length: 4000 }, (_, i) => `${String(i).padStart(4, "0")} a line of the log`).join(
			"\n",
		),
	);
	const bot = await openFauxBot(dataDir);
	let calls: StoredCall[] = [];
	try {
		const steps: FauxResponseStep[] = [
			fauxAssistantMessage(
				[
					...(options.memory
						? [fauxToolCall("memory", { id: "c1", action: "add", scope: "bot", text: "likes tea" })]
						: []),
					fauxToolCall("read", { id: "c2", path: "log.txt" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		];
		bot.faux.setResponses(steps);
		const settled = await bot.root
			.submit({ type: "input", content: "look at the log", requestId: "miss-1" }, ctx)
			.then((submission) => submission.wait(ctx));
		assert.equal(settled.status, "done");
		calls = bot.usage
			.ledger()
			.records("0000-01-01", "9999-12-31")
			.map((record) => ({ cacheRead: record.cacheRead, cacheWrite: record.cacheWrite }));
	} finally {
		await bot.close();
	}
	return { dataDir, calls };
}

test("harness (faux): the memory note saved mid-run is named as the cause of the next request's miss; without the save it is not", async () => {
	const withMemory = await oneTurn({ memory: true });
	const without = await oneTurn({ memory: false });
	try {
		// The faux provider simulates a prompt cache, so the ledger has real cache numbers to attribute (not zeros).
		assert.equal(withMemory.calls.length, 2, "two requests were recorded");
		assert.equal(withMemory.calls[0]?.cacheRead, 0, "the first request read nothing");
		assert.ok((withMemory.calls[0]?.cacheWrite ?? 0) > 0, "the first request wrote the cache");
		assert.ok((withMemory.calls[1]?.cacheRead ?? 0) > 0, "the second request read the cache");

		const [report] = cacheMissReports(withMemory.dataDir, "pi");
		assert.ok(report, "the bot's chat is reported");
		assert.equal(report.slug, "pi");
		assert.equal(report.lines.length, 2, "one line per stored request");
		const [cold, after] = report.lines;
		assert.match(cold ?? "", /^req 1: 0% cached of \d+ prompt tokens, a cold start \(miss\)$/);
		assert.match(
			after ?? "",
			/^req 2: \d+% cached of \d+ prompt tokens, after \[memory\] added, \d+ tool results \(miss\)$/,
			"the saved note is named as what changed before the miss",
		);

		// Control: nothing was saved, so no line may blame the memory section. (That request can still miss: a large tool
		// result alone pushes the cached prefix under half of the prompt, and the line says so instead of naming a section.)
		const [control] = cacheMissReports(without.dataDir, "pi");
		assert.equal(control?.lines.length, 2);
		assert.doesNotMatch(control?.lines[1] ?? "", /\[memory\]/);
		assert.match(control?.lines[1] ?? "", /after 1 tool result/);
	} finally {
		rmSync(withMemory.dataDir, { recursive: true, force: true });
		rmSync(without.dataDir, { recursive: true, force: true });
	}
});

test("read-only: the script and its CLI change nothing in the data directory; a missing database and an unknown bot are refused", async () => {
	const { dataDir } = await oneTurn({ memory: true });
	try {
		const before = snapshot(dataDir);
		const [report] = cacheMissReports(dataDir);
		assert.equal(report?.lines.length, 2);
		const cli = execFileSync(process.execPath, ["scripts/cache-misses.ts", dataDir], {
			cwd: ROOT,
			encoding: "utf8",
		});
		assert.match(cli, /^pi \(conversation \d+\):\nreq 1: /);
		assert.equal(cli.split("\n").filter((line) => line.startsWith("req ")).length, 2);
		assert.deepEqual(
			snapshot(dataDir),
			before,
			"no file under state was added, changed or resized",
		);
		assert.throws(() => cacheMissReports(dataDir, "ghost"), /unknown bot "ghost"/);
		assert.throws(
			() => cacheMissReports(path.join(dataDir, "nowhere")),
			/no pi-bot database at .*pibot\.sqlite/,
		);
		// The command line refuses a missing data dir and a third argument with exit 2, writing nothing either.
		for (const args of [[], [dataDir, "pi", "extra"]]) {
			assert.throws(
				() =>
					execFileSync(process.execPath, ["scripts/cache-misses.ts", ...args], {
						cwd: ROOT,
						stdio: "pipe",
					}),
				(error: { status?: number }) => error.status === 2,
			);
		}
		assert.deepEqual(snapshot(dataDir), before, "the refused commands wrote nothing either");

		// The state an unclean shutdown leaves: a `-wal` file holding a committed entry, without its `-shm`. Two things are
		// pinned here. A plain read-only open creates `pibot.sqlite-shm` right there, so the script copies the database and
		// its `-wal` into a temp dir instead and the data directory gains no file. And that copied `-wal` is read: its entry
		// is only in the `-wal`, so a copy opened `?immutable=1`, which ignores one, reports two requests instead of three.
		const dbPath = path.join(dataDir, "state", "pibot.sqlite");
		const conversationId = report?.conversation ?? 0;
		writeWal(dbPath, conversationId);
		rmSync(`${dbPath}-shm`, { force: true }); // the writer made one; an unclean stop leaves the `-wal` without it
		const ragged = snapshot(dataDir);
		assert.ok(existsSync(`${dbPath}-wal`), "the `-wal` is there for the script to copy");
		assert.equal(existsSync(`${dbPath}-shm`), false, "no `-shm` to begin with");
		const [raggedReport] = cacheMissReports(dataDir);
		assert.equal(
			raggedReport?.lines.length,
			3,
			"the entry the writer left in the `-wal` is read: the copy sees the `-wal`, not just the database file",
		);
		assert.equal(
			raggedReport?.lines[2],
			"req 3: 0% cached of 3000 prompt tokens, after no prompt change (miss)",
			"and it is attributed and counted as the miss it is",
		);
		assert.deepEqual(
			snapshot(dataDir),
			ragged,
			"with a `-wal` present the script still creates nothing under state (no `-shm`)",
		);
		assert.equal(existsSync(`${dbPath}-shm`), false, "the data directory gained no `-shm`");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a failed copy leaves no temp directory behind", () => {
	// `pibot.sqlite` a directory and a `-wal` beside it: the `-wal` copy works, the database copy throws. The temp
	// directory made for the copy must be removed on that path too.
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-cache-misses-leak-"));
	const leftovers = () =>
		readdirSync(os.tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX)).length;
	try {
		mkdirSync(path.join(dataDir, "state", "pibot.sqlite"), { recursive: true });
		writeFileSync(path.join(dataDir, "state", "pibot.sqlite-wal"), "not a wal");
		const before = leftovers();
		assert.throws(() => cacheMissReports(dataDir));
		assert.equal(leftovers(), before, "the failed copy's temp directory is gone");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

// ── the attribution itself, on hand-built entries ──────────────────────────────────────────────────────────────────

/** A `pi.system` entry: one section patch by name (`null` removes) plus the tool change of that position. */
function systemEntry(
	id: number,
	sections: Record<string, string | null>,
	tools: { added?: string[]; removed?: string[] } = {},
): EntryRecord {
	return {
		id: id as EntryRecord["id"],
		conversationId: 1 as EntryRecord["conversationId"],
		kind: "pi.system",
		model: [
			{
				role: "system",
				content: "",
				sections,
				...(tools.added ? { toolsAdded: tools.added.map((name) => ({ name })) } : {}),
				...(tools.removed ? { toolsRemoved: tools.removed.map((name) => ({ name })) } : {}),
				timestamp: id,
			},
		],
	} as EntryRecord;
}

/** An assistant entry carrying `usage`, the numbers a provider reports. */
function assistantEntry(
	id: number,
	usage: { input: number; cacheRead: number; cacheWrite: number },
	output = 4,
): EntryRecord {
	return {
		id: id as EntryRecord["id"],
		conversationId: 1 as EntryRecord["conversationId"],
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				api: "test",
				provider: "test",
				model: "test",
				usage: {
					...usage,
					output,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: id,
			},
		],
	} as EntryRecord;
}

test("attribution (hand-built entries): a changed section is named, a removed one too, and a new tool is tools +1", () => {
	const lines = requestLines([
		systemEntry(
			1,
			{ identity: "<identity>me</identity>", memory: "<memory>old</memory>" },
			{ added: ["read"] },
		),
		assistantEntry(2, { input: 0, cacheRead: 0, cacheWrite: 7206 }),
		systemEntry(3, { memory: "<memory>new note</memory>" }),
		assistantEntry(4, { input: 0, cacheRead: 100, cacheWrite: 5000 }),
		systemEntry(5, { memory: null }, { added: ["memory"] }),
		assistantEntry(6, { input: 0, cacheRead: 4000, cacheWrite: 100 }),
		// Nothing changed in the prompt, only the conversation grew: a full read is no miss.
		assistantEntry(7, { input: 10, cacheRead: 8000, cacheWrite: 0 }),
	]);
	assert.deepEqual(lines, [
		"req 1: 0% cached of 7206 prompt tokens, a cold start (miss)",
		"req 2: 2% cached of 5100 prompt tokens, after [memory] changed (miss)",
		"req 3: 98% cached of 4100 prompt tokens, after [memory] removed, tools +1",
		"req 4: 100% cached of 8010 prompt tokens, after no prompt change",
	]);
});

test("attribution (hand-built entries): a compaction says so, and an attempt that never reached the provider is no request", () => {
	const lines = requestLines([
		systemEntry(1, { identity: "<identity>me</identity>" }),
		assistantEntry(2, { input: 0, cacheRead: 0, cacheWrite: 9000 }),
		{
			id: 3 as EntryRecord["id"],
			conversationId: 1 as EntryRecord["conversationId"],
			kind: "pi.compaction",
		},
		assistantEntry(4, { input: 0, cacheRead: 0, cacheWrite: 9000 }),
		assistantEntry(5, { input: 0, cacheRead: 0, cacheWrite: 0 }, 0),
		assistantEntry(6, { input: 0, cacheRead: 9000, cacheWrite: 10 }),
	]);
	assert.equal(lines.length, 3, "the empty attempt is no request");
	assert.match(
		lines[1] ?? "",
		/^req 2: 0% cached of 9000 prompt tokens, after the conversation was compacted \(miss\)$/,
	);
	assert.match(
		lines[2] ?? "",
		/^req 3: 100% cached of 9010 prompt tokens, after no prompt change$/,
	);
});
