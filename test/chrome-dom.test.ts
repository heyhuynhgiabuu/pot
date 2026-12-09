// The Chrome dump-dom runner's stall/retry contract (test/helpers/chrome-dom.ts) with an injected fake exec: one retry
// with a fresh profile on a stall (exec error, empty dump, or a dump missing the completion marker), no retry ever when
// the marker is present even if the page reported an ERROR, a thrown error after two stalls, and removeTempDir's
// bounded cleanup. No real browser runs here.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { type ChromeExec, dumpDom, removeTempDir } from "./helpers/chrome-dom.ts";

const ready = /data-report="[^"]*"/;
const good = '<html><body data-report="native=false | ok"></body></html>';

/** A scripted Chrome: each entry is either an Error to throw or the stdout to resolve with. */
function fakeExec(script: (Error | string)[]): { exec: ChromeExec; calls: { args: string[] }[] } {
	const calls: { args: string[] }[] = [];
	const exec: ChromeExec = async (_chrome, args) => {
		calls.push({ args });
		const step = script[calls.length - 1];
		assert.notEqual(step, undefined, `unexpected Chrome invocation ${calls.length}`);
		if (step instanceof Error) throw step;
		return { stdout: step, stderr: "" };
	};
	return { exec, calls };
}

function workDir(t: TestContext): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-chrome-dom-test-"));
	t.after(() => removeTempDir(dir));
	return dir;
}

function profileOf(args: string[]): string {
	const flag = args.find((arg) => arg.startsWith("--user-data-dir="));
	assert.ok(flag, "every attempt passes a profile dir");
	return flag.slice("--user-data-dir=".length);
}

test("a non-zero exit stalls attempt 1 and the retry succeeds with a fresh profile", async (t) => {
	const exitError = Object.assign(new Error("Command failed"), { code: 1, stderr: "boom" });
	const { exec, calls } = fakeExec([exitError, good]);
	const diagnostics: string[] = [];
	const stdout = await dumpDom({
		chrome: "/bin/fake-chrome",
		url: "file:///fixture/index.html",
		workDir: workDir(t),
		readyPattern: ready,
		exec,
		diagnostic: (message) => diagnostics.push(message),
	});
	assert.equal(stdout, good);
	assert.equal(calls.length, 2, "exactly one retry");
	assert.notEqual(
		profileOf(calls[0].args),
		profileOf(calls[1].args),
		"the retry runs with a fresh profile dir",
	);
	assert.equal(diagnostics.length, 1, "the retry is diagnosed");
	assert.match(diagnostics[0], /exited with code 1/);
});

test("an empty dump stalls attempt 1 and the retry succeeds", async (t) => {
	const { exec, calls } = fakeExec(["", good]);
	const stdout = await dumpDom({
		chrome: "/bin/fake-chrome",
		url: "file:///fixture/index.html",
		workDir: workDir(t),
		readyPattern: ready,
		exec,
	});
	assert.equal(stdout, good);
	assert.equal(calls.length, 2);
});

test("a dump missing the completion marker stalls attempt 1 and the retry succeeds", async (t) => {
	const skeleton = '<html><head></head><body><div id="root"></div></body></html>';
	const diagnostics: string[] = [];
	const { exec, calls } = fakeExec([skeleton, good]);
	const stdout = await dumpDom({
		chrome: "/bin/fake-chrome",
		url: "file:///fixture/index.html",
		workDir: workDir(t),
		readyPattern: ready,
		exec,
		diagnostic: (message) => diagnostics.push(message),
	});
	assert.equal(stdout, good);
	assert.equal(calls.length, 2, "the incomplete skeleton is retried once");
	assert.match(diagnostics[0], /without the completion marker/);
});

test("two consecutive stalls throw and never reach a third attempt", async (t) => {
	const { exec, calls } = fakeExec(["", "<html><body>incomplete</body></html>"]);
	await assert.rejects(
		dumpDom({
			chrome: "/bin/fake-chrome",
			url: "file:///fixture/index.html",
			workDir: workDir(t),
			readyPattern: ready,
			exec,
		}),
		/stalled twice/,
	);
	assert.equal(calls.length, 2, "at most two attempts");
});

test("a dump carrying the marker is never retried, even when the page reported an ERROR", async (t) => {
	const failure = '<html><body data-report="ERROR TypeError: boom at fixture.js:1"></body></html>';
	const diagnostics: string[] = [];
	const { exec, calls } = fakeExec([failure]);
	const stdout = await dumpDom({
		chrome: "/bin/fake-chrome",
		url: "file:///fixture/index.html",
		workDir: workDir(t),
		readyPattern: ready,
		exec,
		diagnostic: (message) => diagnostics.push(message),
	});
	assert.equal(stdout, failure, "the real failure reaches the assertions unchanged");
	assert.equal(calls.length, 1, "no retry: the page's own report is never a stall");
	assert.equal(diagnostics.length, 0);
});

test("a marker dump with wrong values is not retried either", async (t) => {
	const wrong = '<html><body data-report="native=true"></body></html>';
	const { exec, calls } = fakeExec([wrong]);
	const stdout = await dumpDom({
		chrome: "/bin/fake-chrome",
		url: "file:///fixture/index.html",
		workDir: workDir(t),
		readyPattern: ready,
		exec,
	});
	assert.equal(stdout, wrong);
	assert.equal(calls.length, 1);
});

test("removeTempDir removes an existing directory and tolerates a missing one", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-chrome-rm-"));
	mkdirSync(path.join(dir, "profile-1"));
	writeFileSync(path.join(dir, "profile-1", "lock"), "x");
	assert.equal(await removeTempDir(dir), undefined, "no warning for a removable dir");
	assert.equal(existsSync(dir), false, "the dir is gone");
	assert.equal(await removeTempDir(dir), undefined, "a missing dir is not an error");
});
