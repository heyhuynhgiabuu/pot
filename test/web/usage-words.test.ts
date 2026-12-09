// Settings › Usage words and the spend-limit card in the chat (web/src/usage-words.ts, web/src/turns.ts): calendar days
// read as days, bars scaled, dollars parsed; the card sits after the turn the limit stopped, never inside it.
import assert from "node:assert/strict";
import test from "node:test";
import type { EntryDto } from "../../web/src/state.ts";
import { buildTimeline } from "../../web/src/turns.ts";
import {
	areaPoints,
	chartKey,
	costCell,
	dollars,
	limitCardText,
	longDay,
	metricWords,
	monthlyWarningNotice,
	parseDollars,
	plottedDays,
	shiftDay,
	stackedAreas,
	tooltipName,
	usageMetric,
	weeklyLimitCardText,
	weeklyWarningNotice,
	weekRange,
} from "../../web/src/usage-words.ts";

test("chart keys dismiss an active day before Settings, otherwise let Escape through", () => {
	assert.deepEqual(chartKey("Escape", 0, 6), { active: undefined, stopPropagation: true });
	assert.equal(chartKey("Escape", undefined, 6), undefined);
	assert.equal(chartKey("Escape", undefined, 0), undefined);
	for (const [key, active, expected] of [
		["ArrowRight", undefined, 0],
		["ArrowLeft", undefined, 5],
		["End", 0, 5],
		["Home", 5, 0],
		["ArrowRight", 5, 5],
		["ArrowLeft", 0, 0],
	] as const)
		assert.deepEqual(chartKey(key, active, 6), { active: expected, stopPropagation: false });
	assert.equal(chartKey("End", undefined, 0), undefined);
	assert.equal(chartKey("Enter", 0, 6), undefined);
});

test("tooltip names fit beside values without shortening normal or empty names", () => {
	assert.equal(tooltipName("Group chats"), "Group chats");
	assert.equal(tooltipName("A very long bot display name"), "A very long…");
	assert.equal(tooltipName("W".repeat(16)), `${"W".repeat(11)}…`);
	assert.equal(tooltipName("界".repeat(16)), `${"界".repeat(11)}…`);
	assert.equal(tooltipName(""), "");
	assert.equal(Array.from(tooltipName("🤖".repeat(17))).length, 12);
});

test("single-day areas have a non-zero width clamped to the plot; empty areas stay empty", () => {
	assert.equal(areaPoints({ top: [120], bottom: [0] }), "0,10 50,10 50,130 0,130");
	assert.equal(areaPoints({ top: [], bottom: [] }), "");
	assert.equal(areaPoints({ top: [120, 60], bottom: [0, 0] }), "20,10 80,70 80,130 20,130");
});

test("days are calendar days: December 1, Nov 16 – Nov 22, shifting across a year", () => {
	assert.equal(longDay("2026-12-01"), "December 1");
	assert.equal(weekRange("2026-11-16", "2026-11-22"), "Nov 16 – Nov 22");
	assert.equal(shiftDay("2026-12-28", 7), "2027-01-04");
	assert.equal(longDay("soon"), "soon");
});

test("cost cells and the limit field: plan, unknown price, dollars; amounts parsed or refused", () => {
	assert.equal(costCell({ billing: "plan", cost: 3, costKnown: true }), "In your plan");
	assert.equal(costCell({ billing: "api", cost: 0, costKnown: false }), "Unknown");
	assert.equal(costCell({ billing: "api", cost: 2.5, costKnown: true }), "$2.50");
	assert.equal(dollars(1250), "$1,250");
	assert.equal(parseDollars("$12.50"), 12.5);
	assert.equal(parseDollars("1,000"), 1000);
	for (const bad of ["", "0", "-3", "1.234", "ten", "2000000"])
		assert.equal(parseDollars(bad), undefined, bad);
	assert.match(limitCardText(10, "2026-12-01"), /\$10\.00 limit.*December 1/);
});

test("timeline: the spend-limit card comes after the turn it stopped, as its own item", () => {
	const entries: EntryDto[] = [
		{ id: 1, kind: "user", text: "big job" },
		{ id: 2, kind: "assistant", text: "", toolCalls: [{ callId: "c1", name: "bash", args: "{}" }] },
		{ id: 3, kind: "spend-limit", limitUsd: 5, spent: 5.2, resetsOn: "2026-12-01", at: 10 },
		{ id: 4, kind: "tool", callId: "c1", name: "bash", ok: true, text: "done" },
	];
	const timeline = buildTimeline(entries);
	assert.deepEqual(
		timeline.map((item) => item.type),
		["turn", "spend-limit"],
	);
	assert.deepEqual(timeline[1], {
		type: "spend-limit",
		key: "s3",
		limitUsd: 5,
		resetsOn: "2026-12-01",
	});
});
test("stacked areas share a scale and stack cumulative tops; empty and zero weeks stay flat", () => {
	assert.deepEqual(
		stackedAreas(
			[
				[1, 2],
				[3, 2],
			],
			100,
		),
		[
			{ bottom: [0, 0], top: [25, 50] },
			{ bottom: [25, 50], top: [100, 100] },
		],
	);
	assert.deepEqual(
		stackedAreas([
			[0, 0],
			[0, 0],
		]),
		[
			{ bottom: [0, 0], top: [0, 0] },
			{ bottom: [0, 0], top: [0, 0] },
		],
	);
	assert.deepEqual(stackedAreas([]), []);
	assert.equal(usageMetric({ cost: 0 }), "tokens");
	assert.equal(usageMetric({ cost: 0.01 }), "cost");
	assert.equal(metricWords(1200, "tokens"), "1200 tokens");
	assert.equal(metricWords(1_200_000, "tokens"), "1.20M tokens");
	assert.equal(metricWords(12_000, "tokens"), "12.0k tokens");
	assert.equal(metricWords(0, "tokens"), "0 tokens");
	assert.equal(metricWords(2, "cost"), "$2.00");
});
test("plotted days end at today, never add a future zero; past weeks stay complete", () => {
	const days = Array.from({ length: 7 }, (_, i) => ({
		day: shiftDay("2026-11-16", i),
		value: i + 1,
	}));
	const current = plottedDays(days, "2026-11-21");
	assert.equal(current.length, 6);
	assert.equal(current.at(-1)?.day, "2026-11-21");
	assert.deepEqual(
		stackedAreas([current.map((day) => day.value)], 120)[0]?.top,
		[20, 40, 60, 80, 100, 120],
	);
	assert.deepEqual(plottedDays(days, "2026-11-30"), days);
	assert.deepEqual(plottedDays(days, "2026-11-15"), []);
	assert.deepEqual(plottedDays([], "2026-11-21"), []);
	assert.equal(plottedDays(days, "2026-11-16").length, 1);
});

test("weekly limit card and 80% notice: plain words and timeline placement after the turn", () => {
	assert.match(weeklyLimitCardText("Scout", 5, "2026-11-23"), /Scout.*\$5\.00 limit.*November 23/);
	assert.match(
		weeklyWarningNotice("Scout", 5, 4.1, "2026-11-23"),
		/Scout has used 80%.*\$5\.00 limit \(\$4\.10 spent; starts again on November 23\)/,
	);
	const entries: EntryDto[] = [
		{ id: 1, kind: "user", text: "big job" },
		{ id: 2, kind: "assistant", text: "working", toolCalls: [] },
		{
			id: 3,
			kind: "weekly-limit-warning",
			bot: "scout",
			botName: "Scout",
			limitUsd: 5,
			spent: 4.1,
			resetsOn: "2026-11-23",
			at: 10,
		},
		{
			id: 4,
			kind: "weekly-limit",
			bot: "scout",
			botName: "Scout",
			limitUsd: 5,
			spent: 5.2,
			resetsOn: "2026-11-23",
			at: 20,
		},
	];
	const timeline = buildTimeline(entries, undefined, new Map([["scout", "Scout Nova"]]));
	assert.deepEqual(
		timeline.map((item) => item.type),
		["turn", "notice", "weekly-limit"],
	);
	assert.deepEqual(timeline[1], {
		type: "notice",
		key: "ww3",
		text: "Scout Nova has used 80% of this week's $5.00 limit ($4.10 spent; starts again on November 23).",
	});
	assert.deepEqual(timeline[2], {
		type: "weekly-limit",
		key: "wl4",
		bot: "scout",
		botName: "Scout Nova",
		limitUsd: 5,
		resetsOn: "2026-11-23",
	});
});

test("monthly 80% notice: plain words and timeline placement after the turn", () => {
	assert.match(
		monthlyWarningNotice(10, 8.2, "2026-12-01"),
		/80% of this month's \$10\.00 limit \(\$8\.20 spent; starts again on December 1\)/,
	);
	const entries: EntryDto[] = [
		{ id: 1, kind: "user", text: "big job" },
		{ id: 2, kind: "assistant", text: "working", toolCalls: [] },
		{
			id: 3,
			kind: "spend-limit-warning",
			limitUsd: 10,
			spent: 8.2,
			resetsOn: "2026-12-01",
			at: 10,
		},
	];
	const timeline = buildTimeline(entries);
	assert.deepEqual(
		timeline.map((item) => item.type),
		["turn", "notice"],
	);
	assert.deepEqual(timeline[1], {
		type: "notice",
		key: "mw3",
		text: "You have used 80% of this month's $10.00 limit ($8.20 spent; starts again on December 1).",
	});
});
