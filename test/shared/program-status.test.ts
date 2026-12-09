// Shared program-status domain model tests: severity ranking, blocked-kind tie-break, and attention badge math.
import assert from "node:assert/strict";
import test from "node:test";
import {
	aggregateProgramStatus,
	attentionBadgeCount,
	type ProgramStatusRecord,
} from "../../src/shared/program-status.ts";

test("aggregateProgramStatus returns idle for empty list", () => {
	assert.deepEqual(aggregateProgramStatus([]), { state: "idle" });
});

test("aggregateProgramStatus orders severity blocked > error > working > done > idle", () => {
	assert.deepEqual(aggregateProgramStatus([{ state: "idle" }, { state: "done" }]), {
		state: "done",
	});
	assert.deepEqual(aggregateProgramStatus([{ state: "done" }, { state: "working" }]), {
		state: "working",
	});
	assert.deepEqual(aggregateProgramStatus([{ state: "working" }, { state: "error" }]), {
		state: "error",
	});
	assert.deepEqual(
		aggregateProgramStatus([{ state: "error" }, { state: "blocked", kind: "question" }]),
		{ state: "blocked", kind: "question" },
	);
});

test("aggregateProgramStatus tie-breaks blocked kind auth > permission > question", () => {
	assert.deepEqual(
		aggregateProgramStatus([
			{ state: "blocked", kind: "question" },
			{ state: "blocked", kind: "permission" },
		]),
		{ state: "blocked", kind: "permission" },
	);
	assert.deepEqual(
		aggregateProgramStatus([
			{ state: "blocked", kind: "permission" },
			{ state: "blocked", kind: "auth" },
			{ state: "blocked", kind: "question" },
		]),
		{ state: "blocked", kind: "auth" },
	);
	assert.deepEqual(
		aggregateProgramStatus([{ state: "blocked" }, { state: "blocked", kind: "question" }]),
		{ state: "blocked", kind: "question" },
	);
});

test("aggregateProgramStatus strips kind whenever aggregated state is not blocked", () => {
	const polluted: ProgramStatusRecord[] = [
		{ state: "error", kind: "auth" },
		{ state: "working", kind: "permission" },
		{ state: "done", kind: "question" },
		{ state: "idle", kind: "auth" },
	];
	for (const record of polluted) {
		const agg = aggregateProgramStatus([record]);
		assert.equal(agg.state, record.state);
		assert.equal("kind" in agg, false);
		assert.equal(agg.kind, undefined);
	}
});

test("attentionBadgeCount handles valid, float, negative, NaN, and non-finite inputs", () => {
	assert.equal(attentionBadgeCount(0, 0), 0);
	assert.equal(attentionBadgeCount(2, 3), 5);
	assert.equal(attentionBadgeCount(2.9, 1.4), 3);
	assert.equal(attentionBadgeCount(-5, 3), 3);
	assert.equal(attentionBadgeCount(4, -2), 4);
	assert.equal(attentionBadgeCount(-0.5, -0.5), 0);
	assert.equal(Object.is(attentionBadgeCount(-0.5, -0.5), 0), true);
	assert.equal(attentionBadgeCount(Number.NaN, 2), 2);
	assert.equal(attentionBadgeCount(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY), 0);
});
