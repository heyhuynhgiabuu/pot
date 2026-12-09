// M0.5 sandbox crash-resume (port of spikes/s1-gondolin/crash-resume.mjs as a test): SIGKILL
// the bot while bash sleeps in the VM, verify this test's launcher and its krun runner leave
// no orphans, reopen, and the original submission reaches done without resubmitting or
// rerunning bash. Skipped unless PI_BOT_VM_TESTS=1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { childPidsSync, pgrepPidsSync, pidAliveSync } from "./pgrep.ts";

const VM_TESTS = process.env.PI_BOT_VM_TESTS === "1";
const SKIP = VM_TESTS ? false : "set PI_BOT_VM_TESTS=1";

const CHILD = new URL("./vm-child.ts", import.meta.url).pathname;

function spawnChild(mode: string, env: Record<string, string>, detached = false) {
	return spawn(process.execPath, [CHILD, mode], {
		detached,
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

/** Poll until `check()` holds; fails with `describe()` on timeout. */
async function waitUntil(check: () => boolean, timeoutMs: number, describe: () => string) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout: ${describe()}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

test("SIGKILL during bash in the VM: no orphan launcher/krun, resume finishes without rerunning bash", {
	timeout: 300_000,
	skip: SKIP,
}, async (t) => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-crash-"));
	// This test's launcher argv carries this unique disk path, so pgrep -f sees exactly its launcher.
	const diskPath = path.join(dataDir, "state", "vm", "pi.raw");
	const markerPath = path.join(dataDir, "workspace", "pi", "marker");
	try {
		// 1. First process: submit; wait for the durable running-tool commit (TOOL_RUNNING) and
		//    for bash to actually start in the guest (it writes the marker before sleeping).
		//    Both are committed-state evidence, so no fixed sleep is needed before the kill.
		const first = spawnChild("open", { PI_BOT_DATA: dataDir });
		const firstOut = startReader(first.stdout);
		await waitUntil(
			() => firstOut.text().includes("TOOL_RUNNING"),
			120_000,
			() => `the tool never started; got: ${JSON.stringify(firstOut.text())}`,
		);
		await waitUntil(
			() => existsSync(markerPath),
			120_000,
			() => `bash never ran in the VM; got: ${JSON.stringify(firstOut.text())}`,
		);
		const submissionId = /SUBMISSION (\d+)/.exec(firstOut.text())?.[1];
		assert.ok(submissionId, `no submission id in: ${JSON.stringify(firstOut.text())}`);
		t.diagnostic(`first child reached bash in the VM:\n${firstOut.text().trim()}`);

		// The orphan check is scoped to this test's processes: the launcher wrapper and the VM
		// owner it spawned (both argvs carry the unique disk path) plus their children — the
		// krun runner among them.
		const launcherPids = pgrepPidsSync(diskPath);
		assert.ok(
			launcherPids && launcherPids.length >= 2,
			"launcher + VM owner not found while the VM is up",
		);
		const vmPids = launcherPids.flatMap((pid) => childPidsSync(pid) ?? []);
		assert.ok(vmPids.length >= 1, "no guest runner child while the VM is up");
		t.diagnostic(`launcher pids ${launcherPids.join(", ")}, their children: ${vmPids.join(", ")}`);

		// 2. SIGKILL mid-tool-call. The launcher sees stdin EOF and closes the VM by itself.
		first.kill("SIGKILL");
		const [, signal] = await new Promise<[number | null, string | null]>((resolve) => {
			first.once("exit", (c, s) => resolve([c, s]));
		});
		assert.equal(signal, "SIGKILL");
		await firstOut.done;
		assert.equal(
			firstOut.text().includes("ANSWERED"),
			false,
			"the first process must not answer before the kill",
		);
		await waitUntil(
			() => [...launcherPids, ...vmPids].every((pid) => !pidAliveSync(pid)),
			30_000,
			() => `launcher/krun survived the SIGKILL (${[...launcherPids, ...vmPids].join(", ")})`,
		);
		t.diagnostic("no launcher/krun process left after the SIGKILL");

		// 3. Second process reopens the same SQLite file and the same VM disk; the run finishes
		//    without resubmitting and without rerunning the interrupted bash call. The resume
		//    child closes its sandbox before exiting, so nothing may survive it.
		const second = spawnChild("resume", {
			PI_BOT_DATA: dataDir,
			PI_BOT_SUBMISSION_ID: submissionId,
		});
		const secondOut = startReader(second.stdout);
		const [exitCode] = await new Promise<[number | null]>((resolve) => {
			second.once("exit", (c) => resolve([c]));
		});
		await secondOut.done;
		assert.equal(exitCode, 0, `resume child failed: ${JSON.stringify(secondOut.text())}`);
		t.diagnostic(`resume child output:\n${secondOut.text().trim()}`);
		assert.match(secondOut.text(), /^SETTLED done$/m, "the resumed run must settle done");
		assert.match(
			secondOut.text(),
			/^USER_INPUTS 1$/m,
			"exactly one user input: the run resumed, nothing was resubmitted",
		);
		assert.match(secondOut.text(), /^MARKER_LINES 1$/m, "bash must not be rerun after the restart");
		assert.match(
			secondOut.text(),
			/interrupted/i,
			"the tool results must carry the interruption diagnostic",
		);
		await waitUntil(
			() => {
				const pids = pgrepPidsSync(diskPath);
				return pids !== null && pids.length === 0;
			},
			30_000,
			() => "a launcher process survived the resume child's clean close",
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("terminal Ctrl-C (SIGINT to the whole process group) leaves the VM up until the harness aborts the tool and closes", {
	timeout: 300_000,
	skip: SKIP,
}, async (t) => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-sigint-"));
	const diskPath = path.join(dataDir, "state", "vm", "pi.raw");
	try {
		// The child leads its own process group (like a foreground job); the launcher wrapper is
		// in that group, the VM owner and the krun runner are not (detached session).
		const child = spawnChild("sigint", { PI_BOT_DATA: dataDir, PI_BOT_CHILD_SLEEP: "30" }, true);
		const out = startReader(child.stdout);
		await waitUntil(
			() =>
				out.text().includes("TOOL_RUNNING") &&
				existsSync(path.join(dataDir, "workspace", "pi", "marker")),
			120_000,
			() => `bash never ran in the VM; got: ${JSON.stringify(out.text())}`,
		);
		const launcherPids = pgrepPidsSync(diskPath) ?? [];
		const vmPids = launcherPids.flatMap((pid) => childPidsSync(pid) ?? []);
		assert.ok(launcherPids.length >= 2 && vmPids.length >= 1, "launcher/VM owner/runner not up");

		process.kill(-(child.pid as number), "SIGINT"); // what a terminal Ctrl-C does
		const exitCode = await new Promise<number | null>((resolve) => {
			child.once("exit", (c) => resolve(c));
		});
		await out.done;
		t.diagnostic(`child output:\n${out.text().trim()}`);
		assert.equal(exitCode, 130, "the child's SIGINT handler ran to completion");
		assert.match(out.text(), /^SIGINT_VM_ALIVE true$/m, "the VM must survive the group SIGINT");
		assert.match(out.text(), /^SETTLED unanswered$/m, "the aborted run settles unanswered");
		assert.match(out.text(), /"reason":"aborted"/, "with reason aborted");
		assert.match(out.text(), /Tool bash was aborted/, "the in-flight tool ends as aborted");
		assert.match(out.text(), /^AFTER_ABORT_VM_ALIVE true$/m, "the VM stays up until close");
		assert.match(out.text(), /^CLOSED$/m);
		await waitUntil(
			() => [...launcherPids, ...vmPids].every((pid) => !pidAliveSync(pid)),
			30_000,
			() => `launcher/krun survived the close (${[...launcherPids, ...vmPids].join(", ")})`,
		);
		assert.equal(existsSync(`${diskPath}.lock`), false, "the disk lock is released");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
