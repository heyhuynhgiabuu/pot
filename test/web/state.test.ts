// M2b client state module (web/src/state.ts): pure reducers over snapshot/update events and `/messages` pages, plus a
// run against the real server's wire format.
import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { formatCost, formatTokens } from "../../web/src/format.ts";
import type { ChatState, EntryDto, LiveDto } from "../../web/src/state.ts";
import {
	applyNewestPage,
	applyOlderPage,
	applySnapshot,
	applyUpdate,
	emptyChat,
	mergeEntries,
	oneLine,
	transcript,
} from "../../web/src/state.ts";
import { until, withServer } from "./helpers.ts";

const user = (id: number, text = `u${id}`): EntryDto => ({ id, kind: "user", text });
const answer = (id: number, text = `a${id}`): EntryDto => ({
	id,
	kind: "assistant",
	text,
	toolCalls: [],
});
const ids = (state: ChatState) => state.entries.map((e) => e.id);
const IDLE: LiveDto = { busy: false, tools: [] };
const BUSY: LiveDto = { busy: true, tools: [], partial: "hel" };

test("mergeEntries: union by id, sorted, the incoming copy wins, inputs untouched", () => {
	const a = [user(3), user(1)];
	const b = [user(2), user(3, "newer")];
	const merged = mergeEntries(a, b);
	assert.deepEqual(
		merged.map((e) => e.id),
		[1, 2, 3],
	);
	assert.equal((merged[2] as { text: string }).text, "newer");
	assert.deepEqual(
		a.map((e) => e.id),
		[3, 1],
	);
	assert.deepEqual(mergeEntries([], []), []);
	assert.deepEqual(mergeEntries(a, []).length, 2);
});

test("snapshot, then updates: entries deduped and ordered, live replaced, cursor follows the newest id", () => {
	let state = emptyChat();
	assert.equal(state.loaded, false);
	state = applySnapshot(
		state,
		{ entries: [user(5), answer(6)], live: IDLE, gap: false, nextBefore: 5 },
		"6",
	);
	assert.deepEqual(ids(state), [5, 6]);
	assert.equal(state.nextBefore, 5);
	assert.equal(state.cursor, 6);
	assert.equal(state.loaded, true);

	state = applyUpdate(state, { entries: [user(7)], live: BUSY }, "7");
	assert.deepEqual(ids(state), [5, 6, 7]);
	assert.equal(state.live.partial, "hel");
	// partial is the FULL text so far: the newer value replaces, it is not appended
	state = applyUpdate(state, { entries: [], live: { busy: true, tools: [], partial: "hello" } });
	assert.equal(state.live.partial, "hello");
	// a repeated entry (reconnect overlap) changes nothing
	state = applyUpdate(state, { entries: [user(7), answer(8)], live: IDLE }, "8");
	assert.deepEqual(ids(state), [5, 6, 7, 8]);
	assert.equal(state.cursor, 8);
	// an event id beyond the visible entries (hidden kinds) still moves the cursor
	state = applyUpdate(state, { entries: [], live: IDLE }, "11");
	assert.equal(state.cursor, 11);
	assert.equal(state.nextBefore, 5);
});

test("a resume snapshot keeps what the client has (and its nextBefore); a fresh one defines nextBefore", () => {
	let state = applySnapshot(emptyChat(), {
		entries: [user(10), user(11)],
		live: IDLE,
		gap: false,
		nextBefore: 10,
	});
	state = applyOlderPage(state, 10, { entries: [user(8), user(9)], busy: false, nextBefore: 8 });
	assert.equal(state.nextBefore, 8);
	const resumed = applySnapshot(state, { entries: [user(12)], live: IDLE, gap: false }, "12");
	assert.deepEqual(ids(resumed), [8, 9, 10, 11, 12]);
	assert.equal(resumed.nextBefore, 8, "older history boundary survives a reconnect");
	assert.equal(resumed.cursor, 12);
});

test("gap: old entries are dropped, a refetch is requested, the newest page defines the boundary", () => {
	let state = applySnapshot(emptyChat(), { entries: [user(1), user(2)], live: IDLE, gap: false });
	state = applySnapshot(state, { entries: [user(900), user(901)], live: BUSY, gap: true }, "901");
	assert.deepEqual(ids(state), [900, 901], "no hole between old and new entries");
	assert.equal(state.needsRefetch, true);
	assert.equal(state.nextBefore, undefined);
	assert.equal(state.cursor, 901, "cursor is not held back by the dropped entries");
	state = applyNewestPage(state, {
		entries: [user(850), user(900), user(901)],
		busy: true,
		nextBefore: 850,
	});
	assert.deepEqual(ids(state), [850, 900, 901]);
	assert.equal(state.needsRefetch, false);
	assert.equal(state.nextBefore, 850);
});

test("older pages: merged; a short or empty page with nextBefore still set is not the end; a stale answer is ignored", () => {
	let state = applySnapshot(emptyChat(), {
		entries: [user(100)],
		live: IDLE,
		gap: false,
		nextBefore: 100,
	});
	// the server skipped hidden entries: an empty page, but more history is behind `nextBefore`
	state = applyOlderPage(state, 100, { entries: [], busy: false, nextBefore: 60 });
	assert.deepEqual(ids(state), [100]);
	assert.equal(state.nextBefore, 60, "keep paging");
	const stale = applyOlderPage(state, 100, { entries: [user(1)], busy: false });
	assert.equal(stale, state, "an answer for an old boundary changes nothing");
	state = applyOlderPage(state, 60, { entries: [user(55), user(58)], busy: false, nextBefore: 55 });
	assert.deepEqual(ids(state), [55, 58, 100]);
	state = applyOlderPage(state, 55, { entries: [user(40)], busy: false });
	assert.equal(state.nextBefore, undefined, "no nextBefore = the start of the history");
	assert.deepEqual(ids(state), [40, 55, 58, 100]);
});

test("transcript: ask provenance, tool lines get their call arguments, tool-only turns hide, errors show", () => {
	const items = transcript([
		user(1, "hi\n  there"),
		{ id: 2, kind: "ask", from: "researcher", text: "what is 2+2?" },
		{
			id: 3,
			kind: "assistant",
			text: "",
			toolCalls: [{ callId: "c1", name: "bash", args: '{"cmd":"ls"}' }],
		},
		{ id: 4, kind: "tool", callId: "c1", name: "bash", ok: true, text: "a\nb" },
		{ id: 5, kind: "tool", callId: "zz", name: "read", ok: false, text: "boom" },
		{ id: 6, kind: "assistant", text: "<b>done</b>", toolCalls: [] },
		{ id: 7, kind: "assistant", text: "", toolCalls: [], error: "rate limited" },
		{ id: 8, kind: "reset" },
	]);
	assert.deepEqual(
		items.map((i) => i.type),
		["user", "ask", "tool", "tool", "assistant", "assistant", "reset"],
	);
	assert.equal((items[0] as { text: string }).text, "hi\n  there", "whitespace preserved");
	assert.equal((items[1] as { from: string }).from, "researcher");
	assert.equal((items[2] as { args?: string }).args, '{"cmd":"ls"}');
	assert.equal((items[3] as { args?: string }).args, undefined);
	assert.equal((items[4] as { text: string }).text, "<b>done</b>", "markup stays text");
	assert.equal((items[5] as { error?: string }).error, "rate limited");
	assert.equal(oneLine("\n  first line\nsecond"), "first line");
	assert.equal(oneLine("x".repeat(200), 10), `${"x".repeat(10)}…`);
});

test("formatters", () => {
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(12_345), "12.3k");
	assert.equal(formatTokens(2_500_000), "2.50M");
	assert.equal(formatTokens(undefined), "0");
	assert.equal(formatCost(0), "$0.00");
	assert.equal(formatCost(1.234), "$1.23");
	assert.equal(formatCost(0.0005), "$0.0005");
});

test("the reducers reproduce the server's own pages: stream snapshot + updates = /messages", async () => {
	await withServer(
		async (h) => {
			const stream = await h.sse("/api/bots/pi/stream");
			await stream.waitFor((events) => events.length >= 1);
			let state = emptyChat();
			let applied = 0;
			const feed = () => {
				for (const ev of stream.events.slice(applied)) {
					state =
						ev.event === "snapshot"
							? applySnapshot(state, ev.data, ev.id)
							: applyUpdate(state, ev.data, ev.id);
				}
				applied = stream.events.length;
			};
			await h.post("/api/bots/pi/messages", { text: "first", requestId: "s-1" });
			await until(
				async () => {
					const page = (await h.get("/api/bots/pi/messages")).json;
					return !page.busy && page.entries.some((e: EntryDto) => e.kind === "assistant");
				},
				5000,
				"first run done",
			);
			await h.post("/api/bots/pi/messages", { text: "second", requestId: "s-2" });
			await stream.waitFor((events) =>
				events.some((e) =>
					e.data?.entries?.some((x: EntryDto) => x.kind === "assistant" && x.text === "SECOND"),
				),
			);
			await stream.waitFor((events) => events.at(-1)?.data.live.busy === false);
			feed();
			const page = (await h.get("/api/bots/pi/messages")).json;
			assert.deepEqual(state.entries, page.entries);
			assert.equal(state.live.busy, false);
			assert.equal(state.cursor, state.entries.at(-1)?.id);
			assert.deepEqual(
				transcript(state.entries)
					.filter((i) => i.type === "user" || i.type === "assistant")
					.map((i) => (i as { text: string }).text),
				["first", "FIRST", "second", "SECOND"],
			);
			stream.close();

			// A reconnect with `?lastEventId=<cursor>` (what the browser does) resends nothing already held.
			const resumed = await h.sse(`/api/bots/pi/stream?lastEventId=${state.cursor}`);
			await resumed.waitFor((events) => events.length >= 1);
			const before = state.entries;
			state = applySnapshot(state, resumed.events[0]?.data, resumed.events[0]?.id);
			assert.deepEqual(state.entries, before);
			assert.equal(resumed.events[0]?.data.gap, false);
			resumed.close();
		},
		{ responses: [fauxAssistantMessage("FIRST"), fauxAssistantMessage("SECOND")] },
	);
});
