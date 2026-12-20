// M7b1 client: the browser reports a chat as seen only while one is open AND the page is visible (the pure part).
import assert from "node:assert/strict";
import test from "node:test";
import {
	roomSeenTarget,
	type SeenReport,
	type SeenState,
	seenToReport,
	settleSeenReport,
} from "../../web/src/seen-report.ts";

const base: SeenState = { target: "scout", newest: 12, visible: true, focused: true, reported: 0 };

test("reports the newest entry of the open chat while the page is visible and focused", () => {
	assert.equal(seenToReport(base), 12);
});

test("nothing while the page is hidden, unfocused, or when no chat is open", () => {
	assert.equal(seenToReport({ ...base, visible: false }), undefined);
	assert.equal(seenToReport({ ...base, focused: false }), undefined);
	assert.equal(seenToReport({ ...base, visible: true, focused: false }), undefined);
	assert.equal(seenToReport({ ...base, target: undefined }), undefined);
});

test("nothing before the chat has loaded, and nothing twice for the same entry", () => {
	assert.equal(seenToReport({ ...base, newest: 0 }), undefined);
	assert.equal(seenToReport({ ...base, reported: 12 }), undefined);
	assert.equal(seenToReport({ ...base, reported: 9 }), 12, "a newer entry is reported");
	assert.equal(seenToReport({ ...base, reported: 20 }), undefined, "never backwards");
});

test("a group chat is keyed room:<id>, which no bot address can be", () => {
	assert.equal(roomSeenTarget("r1"), "room:r1");
});

test("settleSeenReport: successful report fires acknowledgement once; failed matching report rolls back; stale failure changes nothing", () => {
	const current: SeenReport = { target: "scout", id: 12 };

	// Successful report: fires acknowledgement once and keeps reported state.
	let acks = 0;
	const onOk = settleSeenReport(current, { target: "scout", id: 12 }, true);
	if (onOk.acknowledge) acks++;
	assert.equal(acks, 1);
	assert.deepEqual(onOk.reported, { target: "scout", id: 12 });

	// Failed report matching current target and id: rolls back id by 1 and does not acknowledge.
	const onFail = settleSeenReport(current, { target: "scout", id: 12 }, false);
	assert.equal(onFail.acknowledge, false);
	assert.deepEqual(onFail.reported, { target: "scout", id: 11 });

	// Failed report for a target that has since changed: changes nothing and does not acknowledge.
	const onWrongTarget = settleSeenReport(
		{ target: "pi", id: 5 },
		{ target: "scout", id: 12 },
		false,
	);
	assert.equal(onWrongTarget.acknowledge, false);
	assert.deepEqual(onWrongTarget.reported, { target: "pi", id: 5 });

	// Failed report for an id that has since been replaced by a newer report: changes nothing and does not acknowledge.
	const onStaleId = settleSeenReport(
		{ target: "scout", id: 15 },
		{ target: "scout", id: 12 },
		false,
	);
	assert.equal(onStaleId.acknowledge, false);
	assert.deepEqual(onStaleId.reported, { target: "scout", id: 15 });
});
