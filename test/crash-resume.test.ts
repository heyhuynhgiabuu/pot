// M0 acceptance: SIGKILL the bot mid-tool-call, reopen, and the original submission
// reaches done without resubmitting. Faux responses are scripted deterministically
// (see scriptedFauxResponses), so both processes behave identically.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FAUX_ANSWER } from "./helpers/faux-bot.ts";

const CHILD = new URL("./helpers/bot-child.ts", import.meta.url).pathname;

function spawnChild(mode: string, env: Record<string, string>) {
	return spawn(process.execPath, [CHILD, mode], {
		env: { ...process.env, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/** Single reader over one child's stdout; `text()` is everything received so far. */
function startReader(stream: AsyncIterable<Buffer>) {
	let text = "";
	const done = (async () => {
		for await (const chunk of stream) text += chunk.toString();
	})();
	return { text: () => text, done };
}

/** Poll until `check()` holds; fails with the output collected so far on timeout. */
async function waitUntil(check: () => boolean, timeoutMs: number, describe: () => string) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout: ${describe()}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

test("kill -9 mid-tool-call, restart finishes the run without resubmitting", {
	timeout: 60_000,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-crash-"));
	const toolMarker = path.join(dataDir, "tool-runs.log");
	const first = spawnChild("open", { PI_BOT_DATA: dataDir, PI_BOT_TOOL_MARKER: toolMarker });
	try {
		// 1. First process: submit and wait until the slow tool is running.
		const firstOut = startReader(first.stdout);
		await waitUntil(
			() => firstOut.text().includes("SUBMISSION ") && firstOut.text().includes("TOOL_RUNNING"),
			30_000,
			() => `child did not reach the tool call; got: ${JSON.stringify(firstOut.text())}`,
		);
		const submissionId = /SUBMISSION (\d+)/.exec(firstOut.text())?.[1];
		assert.ok(submissionId, `no submission id in: ${JSON.stringify(firstOut.text())}`);
		// Let the durable state (running tool task, waiting generation) commit before the kill.
		await new Promise((resolve) => setTimeout(resolve, 500));

		// 2. SIGKILL mid-tool-call.
		first.kill("SIGKILL");
		const [, signal] = await new Promise<[number | null, string | null]>((resolve) => {
			first.once("exit", (c, s) => resolve([c, s]));
		});
		assert.equal(signal, "SIGKILL");
		await firstOut.done;
		// The kill landed while the tool was running: the first process never answered, and the
		// tool's marker file shows exactly one execution so far.
		assert.equal(
			firstOut.text().includes("ANSWERED"),
			false,
			"first process answered before the kill",
		);
		assert.equal(firstOut.text().includes(FAUX_ANSWER), false, "answered before the kill");
		assert.equal(readFileSync(toolMarker, "utf8").split("\n").filter(Boolean).length, 1);
		assert.ok(!firstOut.text().includes("SETTLED"));

		// 3. Second process reopens the same SQLite file; the run must finish without resubmitting.
		const second = spawnChild("resume", {
			PI_BOT_DATA: dataDir,
			PI_BOT_SUBMISSION_ID: submissionId,
			PI_BOT_TOOL_MARKER: toolMarker,
		});
		const secondOut = startReader(second.stdout);
		const [exitCode] = await new Promise<[number | null]>((resolve) => {
			second.once("exit", (c) => resolve([c]));
		});
		await secondOut.done;
		assert.equal(exitCode, 0, `resume child failed: ${JSON.stringify(secondOut.text())}`);
		assert.match(secondOut.text(), /^SETTLED done /m);
		assert.match(secondOut.text(), new RegExp(FAUX_ANSWER));
		// The tool ran again after the restart (marker line 2), and the transcript holds exactly one
		// user input: the original submission was resumed, never resubmitted.
		const runs = readFileSync(toolMarker, "utf8").split("\n").filter(Boolean);
		assert.ok(runs.length >= 2, `tool did not run again after restart (${runs.length} runs)`);
		assert.match(secondOut.text(), /^USER_INPUTS 1$/m);
	} finally {
		// Never leave the first child running, whatever happened above.
		if (first.exitCode === null && first.signalCode === null) {
			first.kill("SIGKILL");
			await new Promise<void>((resolve) => first.once("exit", () => resolve()));
		}
		rmSync(dataDir, { recursive: true, force: true });
	}
});
