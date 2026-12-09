// Harness reports on stderr (src/core/report-log.ts, wired at src/core/harness.ts `HarnessOptions.onReport`):
// a task whose stored state cannot be migrated, and one that keeps running under an older definition, are logged;
// other report kinds are not. Only what pi-durable's `Report` carries appears in the line.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Report } from "@earendil-works/pi-durable";
import { defineExtension, defineTask } from "@earendil-works/pi-durable";
import { formatHarnessReport, logHarnessReports } from "../src/core/report-log.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const REPORT_TASK_KIND = "test.report-target";
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-report-log-"));

/** An extension holding one task of `version`, whose state a different version cannot read. */
function reportTask(version: number, migrate?: () => never) {
	return defineTask<{ note: string }, { phase: "run" }, null>({
		name: REPORT_TASK_KIND,
		version,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (_task, runtime, context) => {
				await runtime.commit(
					() => ({ status: "sleeping", until: 0, checkpoint: { phase: "run" } }),
					context,
				);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
		...(migrate
			? {
					migrate: () => {
						throw migrate();
					},
				}
			: {}),
	});
}

/** The extension a bot opens with: `task` installed under its own report-target name. */
function reportTaskExtension(task: ReturnType<typeof reportTask>) {
	return defineExtension({ name: "test-report-target", tasks: [task] });
}

test("formatHarnessReport: migration_failed and task_outdated become one redacted line, other kinds are dropped", () => {
	const task = { id: 7, kind: "pibot.routine-fire", conversationId: 3 } as const;

	const migration = formatHarnessReport({
		kind: "migration_failed",
		task,
		extension: "routines",
		error: new Error("stored state is version 1,\n this definition has no migrate"),
	} as Report);
	assert.equal(
		migration,
		"pi-bot: pibot.routine-fire task 7 (conversation 3): its stored state could not be migrated, " +
			"so it is blocked until the code changes, extension routines: " +
			"stored state is version 1, this definition has no migrate",
	);

	const outdated = formatHarnessReport({
		kind: "task_outdated",
		task,
		extension: "team",
		reason: "missing_task",
		error: new Error("Task 7 keeps running under its old pibot.ask-reply-deliver definition"),
	} as Report);
	assert.match(
		outdated ?? "",
		/^pi-bot: pibot\.routine-fire task 7 \(conversation 3\): still running under an older definition \(missing_task\), extension team: Task 7 keeps running/,
	);

	// A report with no error still logs, without a trailing colon.
	assert.equal(
		formatHarnessReport({ kind: "task_outdated", task, reason: "task_too_old" } as Report),
		"pi-bot: pibot.routine-fire task 7 (conversation 3): still running under an older definition (task_too_old)",
	);

	// Kinds this log does not cover, and secret material, are handled as failure-log.ts handles turn failures.
	assert.equal(
		formatHarnessReport({ kind: "listener_error", error: new Error("boom") } as Report),
		undefined,
	);
	const secret = formatHarnessReport({
		kind: "migration_failed",
		task,
		error: new Error("401 Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz1234"),
	} as Report);
	assert.doesNotMatch(secret ?? "", /sk-proj-abcdefghijklmnopqrstuvwxyz1234/);
});

test("logHarnessReports: writes covered kinds through the sink and never throws on a broken one", () => {
	const lines: string[] = [];
	logHarnessReports((line) => lines.push(line))({
		kind: "task_outdated",
		task: { id: 1, kind: "k", conversationId: 2 },
		reason: "missing_task",
	} as Report);
	assert.deepEqual(lines, [
		"pi-bot: k task 1 (conversation 2): still running under an older definition (missing_task)",
	]);

	const throwing = logHarnessReports(() => {
		throw new Error("stderr is gone");
	});
	throwing({ kind: "migration_failed", task: { id: 1, kind: "k", conversationId: 2 } } as Report);
});

test("openBotHarness: a task whose stored state cannot be migrated is reported on the harness's log", {
	timeout: 60_000,
}, async () => {
	const dir = tempDir();
	const lines: string[] = [];
	// Version 2 with a `migrate` that throws: pi-durable reports `migration_failed` and blocks the task.
	const v1 = reportTask(1);
	const v2 = reportTask(2, () => {
		throw new Error("v1 state cannot become v2 state");
	});
	// The conversation id is the root's, and it survives the reopen: the report names it after the restart.
	let rootId = 0;
	let second: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	try {
		const first = await openFauxBot(dir, { extensions: [reportTaskExtension(v1)] });
		rootId = first.root.id;
		const id = await first.root.commit(
			(tx) =>
				tx.createTask(
					v1,
					{ note: "kept" },
					{
						ownership: { kind: "conversation" },
						conversationId: first.root.id,
					},
				),
			BACKGROUND_CONTEXT,
		);
		assert.ok(id, "a task of the reported kind exists");
		await first.close();

		second = await openFauxBot(dir, {
			extensions: [reportTaskExtension(v2)],
			log: (line) => lines.push(line),
		});
		// The report goes through the scheduler's own line; give it a moment to land.
		const deadline = Date.now() + 10_000;
		while (lines.length === 0 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(lines.length, 1, `one report line, got: ${JSON.stringify(lines)}`);
		assert.match(
			lines[0] as string,
			new RegExp(
				`^pi-bot: ${REPORT_TASK_KIND} task ${id} \\(conversation ${rootId}\\): its stored state could not be migrated, so it is blocked until the code changes`,
			),
		);
		assert.match(lines[0] as string, /v1 state cannot become v2 state/);
		assert.doesNotMatch(lines[0] as string, /kept/, "the task's own stored data is never logged");
	} finally {
		await second?.close().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});
