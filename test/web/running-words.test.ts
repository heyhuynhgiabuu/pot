// "Running now" pure words and the inbox-watch value (docs/design.md "Running now").
import assert from "node:assert/strict";
import test from "node:test";
import type { RunningNow } from "../../web/src/api.ts";
import { activeCount, runningButtonText, runningTotal } from "../../web/src/running.ts";
import { stoppedWords } from "../../web/src/running-rows.ts";

const task = (note?: string): RunningNow["running"][number] => ({
	bot: "pi",
	id: "j1",
	title: "Tidy notes",
	kind: "user",
	status: "running",
	startedAt: 1,
	...(note === undefined ? {} : { note }),
});

test("the value the inbox watches is the count only: a new check-in note leaves it unchanged", () => {
	const before: RunningNow = { active: 1, running: [task("reading")] };
	const after: RunningNow = { active: 1, running: [task("writing")] };
	assert.notEqual(before, after);
	assert.equal(activeCount(before), activeCount(after));
	assert.equal(activeCount(undefined), undefined);
});

test("the count line counts listed plus overflow tasks, and the words agree for 1 and many", () => {
	assert.equal(runningTotal({ active: 4, running: [task(), task()], more: 3 }), 5);
	assert.equal(runningButtonText(1), "1 task running");
	assert.equal(runningButtonText(3), "3 tasks running");
	assert.equal(stoppedWords("Tidy notes", "cancelled"), "Stopped: Tidy notes");
	assert.equal(stoppedWords("Tidy notes", "done"), "Tidy notes had already finished");
});
