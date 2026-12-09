// The shell's one notice (App.tsx `Notice`) dismisses itself after 4.5 s — unless it is a template import's result,
// which stays until dismissed (PR #117 follow-up: the server's lines are the only record of what a template did and
// did not get). The timer is the injected `setTimer` (notify-policy's shape), driven by the fake clock.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { NOTICE_MS, noticeDismissal } from "../../web/src/notice.ts";
import { FakeTimers } from "../helpers/fake-timers.ts";

const root = path.resolve(import.meta.dirname, "../..");

test("a transient notice dismisses itself at 4.5 s (not before); a cancelled one never does", async () => {
	const timers = new FakeTimers();
	let dismissed = 0;
	const cancel = noticeDismissal(false, () => dismissed++, timers.setTimer);
	assert.equal(typeof cancel, "function", "a timer is pending, with its cancel function");
	assert.equal(timers.pending, 1);
	assert.equal(NOTICE_MS, 4500);
	await timers.advance(NOTICE_MS - 1);
	assert.equal(dismissed, 0, "still shown just before 4.5 s");
	await timers.advance(1);
	assert.equal(dismissed, 1);
	assert.equal(timers.pending, 0);
	// The effect's cleanup ran first (Dismiss pressed, or the notice unmounted): nothing fires later.
	noticeDismissal(false, () => dismissed++, timers.setTimer)?.();
	assert.equal(timers.pending, 0);
	await timers.advance(NOTICE_MS * 2);
	assert.equal(dismissed, 1);
});

test("an import result's notice stays: no timer is pending, so it is still shown long after 4.5 s", async () => {
	const timers = new FakeTimers();
	let dismissed = 0;
	assert.equal(
		noticeDismissal(true, () => dismissed++, timers.setTimer),
		undefined,
		"nothing to cancel",
	);
	assert.equal(timers.pending, 0);
	await timers.advance(NOTICE_MS * 10);
	assert.equal(dismissed, 0, "only its Dismiss button (the Notice's existing action) removes it");
});

test("wiring (source): the one Notice schedules its self-dismissal through noticeDismissal with `stays`, and only a file or link import's result sets it", () => {
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.match(
		app,
		/useEffect\(\(\) => noticeDismissal\(stays \?\? false, \(\) => latestDismiss\.current\(\)\), \[stays\]\)/,
	);
	// The caller's `onDismiss` is an inline arrow and the shell re-renders on every poll: the callback is read through a
	// ref and is never a dependency, or the timer restarts on each render and the notice never leaves (PR #119's browser
	// QA found both Desk notices, and the existing ones, staying until Dismiss).
	assert.match(
		app,
		/const latestDismiss = useRef\(onDismiss\);\s*latestDismiss\.current = onDismiss;/,
	);
	assert.doesNotMatch(app, /noticeDismissal\([^\n]*\[onDismiss/);
	assert.doesNotMatch(app, /setTimeout/, "no second timer beside the seam");
	// A notice shown again is a new notice: the `key` remounts it, so its own 4.5 s start each time it appears.
	assert.match(
		app,
		/<Notice\s+key=\{notice\.id\}\s+message=\{notice\.message\}\s+tone=\{notice\.tone\}\s+onDismiss=\{\(\) => setNotice\(undefined\)\}\s+live=\{false\}\s+stays=\{notice\.stays\}\s*\/>/,
	);
	assert.equal(
		app.match(/id: \+\+nextNoticeId\.current/g)?.length,
		3,
		"every setter gives the notice a new id",
	);
	// Exactly one place makes a notice stay: the import result. Every other notice (onProblem, cancelled decisions,
	// inbox words) goes through `setNotice`, which never does.
	assert.match(
		app,
		/setNoticeState\(\s*message === undefined \? undefined : \{ id: \+\+nextNoticeId\.current, message, stays: true \},?\s*\)/,
	);
	assert.match(
		app,
		/setNoticeState\(\s*message === undefined \? undefined : \{ id: \+\+nextNoticeId\.current, message, stays: false \},?\s*\)/,
	);
	assert.equal(app.match(/stays: true/g)?.length, 1);
	assert.equal(
		app.match(/showImportNotice\(/g)?.length,
		2,
		"only ImportLink's onCreated (a link import) and NewBotDialog's onCreated (a file import) call it",
	);
	assert.match(app, /showImportNotice\(importResultNotice\(bot\)\);/);
	assert.match(app, /onCreated=\{\(bot, warning\) => \{[\s\S]*?showImportNotice\(warning\);/);
	assert.match(app, /onProblem=\{setNotice\}/);
});
