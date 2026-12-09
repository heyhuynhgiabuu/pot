// The trace reader, slice S2 (src/core/trace-read.ts, wired as `pi-bot trace` in src/cli.ts): real faux-bot runs with
// the trace on, read back from the file — the summary names the bot, what woke it, the outcome, the model usage, and
// the tree of steps; reading never writes the data directory; an install without the switch prints how to turn it on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readTraces, traceReport } from "../src/core/trace-read.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

/** A temp data dir with the trace on, as Settings writes it. */
function tracedDir(): string {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-read-"));
	mkdirSync(path.join(dataDir, "state"), { recursive: true, mode: 0o700 });
	writeFileSync(path.join(dataDir, "state", "trace.json"), '{"enabled":true}\n', { mode: 0o600 });
	return dataDir;
}

test("the printed summary names the bot, what woke it, the outcome, the usage and the steps", async () => {
	const dataDir = tracedDir();
	try {
		const bot = await openFauxBot(dataDir);
		try {
			const settled = await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "done");
		} finally {
			await bot.close();
		}

		const report = await traceReport(dataDir);
		assert.match(report, /^pi-bot trace — 1 run, newest first/m);
		assert.match(report, /bot pi ·/, "the run names its bot");
		assert.match(report, /woke by a message from the user/, "what woke it, in plain words");
		assert.match(report, /· done in \d+(\.\d+)?m?s ·/, "its outcome and how long it took");
		assert.match(report, /2 model requests/, "the request count (answer, then the slow-tool turn)");
		assert.match(report, /cache [\d.]+k? read/, "the cache reads are summed");
		assert.match(report, /submission \d+ \(input\)/, "the root step");
		assert.match(
			report,
			/model request: test-faux\/test-faux-1, stop=toolUse/,
			"the model calls, named",
		);
		assert.match(report, /tool slow — done/, "the tool step, named");
		// The steps nest under the submission, in order.
		const submission = report.indexOf("submission");
		const first = report.indexOf("stop=toolUse");
		const tool = report.indexOf("tool slow");
		const second = report.indexOf("stop=stop");
		assert.ok(submission < first && first < tool && tool < second, "steps in the run's order");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a run the provider failed reads as unanswered with its failed step, never with the error's words", async () => {
	const dataDir = tracedDir();
	try {
		const bot = await openFauxBot(dataDir);
		try {
			bot.faux.setResponses([
				() => {
					throw new Error("provider exploded with SECRET-WORDS");
				},
			]);
			const settled = await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
			assert.equal(settled.status, "unanswered");
		} finally {
			await bot.close();
		}
		const report = await traceReport(dataDir);
		assert.match(report, /· unanswered in /);
		assert.match(report, /— failed/);
		assert.equal(
			report.includes("SECRET-WORDS"),
			false,
			"the provider's error text is never printed",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("reading writes nothing: the data directory keeps exactly its files, and no -shm or copy appears", async () => {
	const dataDir = tracedDir();
	try {
		const bot = await openFauxBot(dataDir);
		try {
			await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
		} finally {
			await bot.close();
		}
		const before = readdirSync(path.join(dataDir, "state")).sort();
		await traceReport(dataDir);
		assert.deepEqual(
			readdirSync(path.join(dataDir, "state")).sort(),
			before,
			"not one file more or less",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("an install with the trace off, or without one, prints how to turn it on instead of failing", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-trace-empty-"));
	try {
		mkdirSync(path.join(dataDir, "state"), { recursive: true });
		const report = await traceReport(dataDir);
		assert.match(report, /nothing recorded/);
		assert.match(report, /off unless you turn it on/);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("reading while the bot runs: the live install's journal is copied aside, and the answer is still whole", async () => {
	const dataDir = tracedDir();
	try {
		const bot = await openFauxBot(dataDir);
		try {
			await bot.root
				.submit({ type: "input", content: "hello" }, ctx)
				.then((submission) => submission.wait(ctx));
			// The harness is open, its `-wal` live: the writer's own journal files are there, and the read must add none.
			// (A live bot writes files of its own — pending-notify.json et al — so only the trace file's own family is
			// compared: a reader-created journal or copy would land there.)
			// The recorder flushes its spans once a second, so a live read can be a breath behind — poll for the flush.
			const traceFiles = () =>
				readdirSync(path.join(dataDir, "state"))
					.filter((file) => file.startsWith("trace.sqlite"))
					.sort();
			const before = traceFiles();
			let digests: Awaited<ReturnType<typeof readTraces>> = [];
			const deadline = Date.now() + 5000;
			while (digests.length === 0 && Date.now() < deadline) {
				digests = await readTraces(dataDir);
				if (digests.length === 0) await new Promise((resolve) => setTimeout(resolve, 200));
			}
			assert.equal(digests.length >= 1, true, "the run so far is readable");
			assert.equal(digests[0]?.bot, "pi");
			assert.deepEqual(
				traceFiles(),
				before,
				"the reader adds not one file to the trace's own family",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
