// M2a SSE stream: live entries + state, Last-Event-ID resume, heartbeat, watch cleanup on disconnect, shutdown.
import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { SseEvent } from "./helpers.ts";
import { until, withServer } from "./helpers.ts";

const entriesOf = (events: SseEvent[]) => events.flatMap((e) => e.data?.entries ?? []);

test("stream: user entry, tool round, assistant answer and busy → idle arrive live", async () => {
	await withServer(
		async (h) => {
			const stream = await h.sse("/api/bots/pi/stream");
			assert.equal(stream.status, 200);
			await stream.waitFor((events) => events.length >= 1);
			const [snapshot] = stream.events;
			assert.equal(snapshot?.event, "snapshot");
			assert.deepEqual(snapshot?.data.entries, []);
			assert.equal(snapshot?.data.live.busy, false);
			assert.equal(snapshot?.data.gap, false);
			assert.equal(snapshot?.id, undefined, "an empty transcript has no id yet");

			await h.post("/api/bots/pi/messages", { text: "stream me", requestId: "st-1" });
			await stream.waitFor((events) =>
				entriesOf(events).some((e) => e.kind === "assistant" && e.text === "STREAMED ANSWER"),
			);
			await stream.waitFor(
				(events) => events.at(-1)?.data.live.busy === false && entriesOf(events).length >= 4,
			);

			const entries = entriesOf(stream.events);
			assert.deepEqual(
				entries.map((e) => e.kind),
				["user", "assistant", "tool", "assistant"],
			);
			assert.equal(entries[0].text, "stream me");
			assert.equal(entries[2].text, "slept");
			// Entries are never repeated and ids ascend.
			const ids = entries.map((e) => e.id);
			assert.deepEqual(
				ids,
				[...new Set(ids)].sort((a, b) => a - b),
			);
			// busy went true, then false; while a tool ran the live state showed it.
			const lives = stream.events.map((e) => e.data.live);
			const busyAt = lives.findIndex((l) => l.busy);
			assert.ok(busyAt >= 0, "saw busy");
			assert.ok(
				lives.slice(busyAt).some((l) => !l.busy),
				"saw idle after busy",
			);
			const running = lives.find(
				(l) => l.tools.length > 0 && l.tools.some((t: { status: string }) => t.status !== "done"),
			);
			assert.ok(running, "saw a running tool");
			assert.equal(running.tools[0].name, "slow");
			// SSE `id:` carries the newest entry id.
			assert.equal(stream.events.at(-1)?.id, String(ids.at(-1)));
			stream.close();
		},
		{
			slowToolMs: 300,
			responses: [
				fauxAssistantMessage(
					[{ type: "toolCall", id: "c1", name: "slow", arguments: { ms: "300" } }],
					{
						stopReason: "toolUse",
					},
				),
				fauxAssistantMessage("STREAMED ANSWER"),
			],
		},
	);
});

test("stream: a fresh connection gets recent history; Last-Event-ID resumes with only newer entries", async () => {
	await withServer(
		async (h) => {
			await h.post("/api/bots/pi/messages", { text: "first question", requestId: "r-1" });
			await until(
				async () =>
					(await h.get("/api/bots/pi/messages")).json.entries.some(
						(e: { kind: string }) => e.kind === "assistant",
					),
				5000,
				"first answer",
			);

			const fresh = await h.sse("/api/bots/pi/stream");
			await fresh.waitFor((events) => events.length >= 1);
			const history = fresh.events[0]?.data.entries as { id: number; kind: string }[];
			assert.deepEqual(
				history.map((e) => e.kind),
				["user", "assistant"],
			);
			const lastId = fresh.events[0]?.id as string;
			assert.equal(lastId, String(history.at(-1)?.id));
			fresh.close();
			await until(() => h.web.stats().streams === 0, 3000, "stream closed");

			// Reconnect with the header: nothing old is resent.
			const resumed = await h.sse("/api/bots/pi/stream", { "Last-Event-ID": lastId });
			await resumed.waitFor((events) => events.length >= 1);
			assert.deepEqual(resumed.events[0]?.data.entries, []);
			assert.equal(resumed.events[0]?.data.gap, false);
			assert.equal(resumed.events[0]?.id, lastId, "the cursor is echoed");

			await h.post("/api/bots/pi/messages", { text: "second question", requestId: "r-2" });
			await resumed.waitFor((events) => entriesOf(events).some((e) => e.kind === "assistant"));
			const got = entriesOf(resumed.events);
			assert.deepEqual(
				got.map((e) => e.kind),
				["user", "assistant"],
			);
			assert.deepEqual(
				got.map((e) => e.text),
				["second question", "SECOND"],
			);
			assert.ok(
				got.every((e) => e.id > Number(lastId)),
				"no entry at or below Last-Event-ID",
			);
			resumed.close();

			// Missed while away: the resumed snapshot carries exactly the missed entries.
			const missed = await h.sse("/api/bots/pi/stream", { "Last-Event-ID": lastId });
			await missed.waitFor((events) => events.length >= 1);
			assert.deepEqual(
				entriesOf(missed.events).map((e) => e.text),
				["second question", "SECOND"],
			);
			missed.close();

			// The query form (EventSource cannot set headers by hand) and a junk id (treated as no id).
			const viaQuery = await h.sse(`/api/bots/pi/stream?lastEventId=${got.at(-1)?.id}`);
			await viaQuery.waitFor((events) => events.length >= 1);
			assert.deepEqual(viaQuery.events[0]?.data.entries, []);
			viaQuery.close();
			const junk = await h.sse("/api/bots/pi/stream", { "Last-Event-ID": "not-a-number" });
			await junk.waitFor((events) => events.length >= 1);
			assert.equal(entriesOf(junk.events).length, 4, "junk id = fresh connection");
			junk.close();
		},
		{ responses: [fauxAssistantMessage("FIRST"), fauxAssistantMessage("SECOND")] },
	);
});

test("stream: more missed entries than the window holds are flagged (gap: true)", async () => {
	await withServer(
		async (h) => {
			for (const n of [1, 2, 3]) {
				await h.post("/api/bots/pi/messages", { text: `q${n}`, requestId: `g-${n}` });
				await until(
					async () => {
						const page = (await h.get("/api/bots/pi/messages")).json;
						return (
							!page.busy &&
							page.entries.filter((e: { kind: string }) => e.kind === "assistant").length === n
						);
					},
					5000,
					`answer ${n}`,
				);
			}
			const firstId = (await h.get("/api/bots/pi/messages")).json.entries[0].id as number;
			// Window of 2 entries; 6 entries exist after the cursor: the stream cannot replay them all.
			const stream = await h.sse("/api/bots/pi/stream", { "Last-Event-ID": String(firstId - 1) });
			await stream.waitFor((events) => events.length >= 1);
			assert.equal(stream.events[0]?.data.gap, true);
			assert.ok(entriesOf(stream.events).length <= 2);
			stream.close();
			// Resuming right behind the newest entry has no gap.
			const all = (await h.get("/api/bots/pi/messages")).json.entries as { id: number }[];
			const caught = await h.sse("/api/bots/pi/stream", {
				"Last-Event-ID": String(all.at(-1)?.id),
			});
			await caught.waitFor((events) => events.length >= 1);
			assert.equal(caught.events[0]?.data.gap, false);
			caught.close();
			// A fresh connection says where older history starts, for GET …/messages?before=.
			const fresh = await h.sse("/api/bots/pi/stream");
			await fresh.waitFor((events) => events.length >= 1);
			assert.equal(entriesOf(fresh.events).length, 2);
			assert.equal(fresh.events[0]?.data.nextBefore, entriesOf(fresh.events)[0].id);
			fresh.close();
		},
		{
			streamWindow: { min: 2, max: 2 },
			responses: [
				fauxAssistantMessage("A1"),
				fauxAssistantMessage("A2"),
				fauxAssistantMessage("A3"),
			],
		},
	);
});

test("stream: heartbeat comments keep the connection alive", async () => {
	await withServer(
		async (h) => {
			const stream = await h.sse("/api/bots/pi/stream");
			await until(
				() => stream.comments.filter((c) => c === ": hb").length >= 2,
				3000,
				"two heartbeats",
			);
			stream.close();
		},
		{ heartbeatMs: 40 },
	);
});

test("stream: a disconnecting client stops its watch (no leak)", async () => {
	await withServer(async (h) => {
		assert.deepEqual(h.web.stats(), { streams: 0, watches: 0 });
		const streams = await Promise.all([1, 2, 3].map(() => h.sse("/api/bots/pi/stream")));
		for (const stream of streams) await stream.waitFor((events) => events.length >= 1);
		assert.deepEqual(h.web.stats(), { streams: 3, watches: 3 });
		streams[0]?.close();
		await until(() => h.web.stats().watches === 2, 3000, "one watch stopped");
		for (const stream of streams.slice(1)) stream.close();
		await until(
			() => h.web.stats().streams === 0 && h.web.stats().watches === 0,
			3000,
			"all watches stopped",
		);

		// Many connect/disconnect cycles, some leaving before the first event: still nothing left open.
		for (let i = 0; i < 10; i++) {
			const stream = await h.sse("/api/bots/pi/stream");
			if (i % 2 === 0) await stream.waitFor((events) => events.length >= 1);
			stream.close();
		}
		await until(
			() => h.web.stats().streams === 0 && h.web.stats().watches === 0,
			3000,
			"no leaked watches",
		);
		// And the server still serves.
		assert.equal((await h.get("/api/bots")).status, 200);
	});
});

test("stream: the stream cap answers 503 and frees a slot when a client leaves", async () => {
	await withServer(
		async (h) => {
			const a = await h.sse("/api/bots/pi/stream");
			const b = await h.sse("/api/bots/pi/stream");
			for (const stream of [a, b]) await stream.waitFor((events) => events.length >= 1);
			const full = await h.request("GET", "/api/bots/pi/stream");
			assert.equal(full.status, 503);
			a.close();
			await until(() => h.web.stats().streams === 1, 3000, "slot freed");
			const again = await h.sse("/api/bots/pi/stream");
			assert.equal(again.status, 200);
			again.close();
			b.close();
		},
		{ maxStreams: 2 },
	);
	await withServer(async (h) => {
		assert.equal((await h.request("GET", "/api/bots/ghost/stream")).status, 404);
		assert.equal(h.web.stats().streams, 0);
	});
});

test("shutdown: close() ends streams with an end event, stops their watches and the listener", async () => {
	await withServer(async (h) => {
		const stream = await h.sse("/api/bots/pi/stream");
		await stream.waitFor((events) => events.length >= 1);
		assert.equal(h.web.stats().watches, 1);
		await h.web.close();
		await stream.ended;
		assert.equal(stream.events.at(-1)?.event, "end");
		assert.equal(stream.events.at(-1)?.data.reason, "shutdown");
		assert.deepEqual(h.web.stats(), { streams: 0, watches: 0 });
		await assert.rejects(h.get("/api/bots"), /ECONNREFUSED/);
		await h.web.close(); // idempotent
	});
});

test("stream: a resume id past the newest entry is clamped and reported as a gap (later entries still arrive)", async () => {
	await withServer(
		async (h) => {
			const stream = await h.sse("/api/bots/pi/stream", { "Last-Event-ID": "999999999" });
			await stream.waitFor((events) => events.length >= 1);
			assert.equal(stream.events[0]?.data.gap, true);
			assert.deepEqual(stream.events[0]?.data.entries, []);
			await h.post("/api/bots/pi/messages", { text: "after a bogus id", requestId: "r-bogus" });
			await stream.waitFor((events) => entriesOf(events).some((e) => e.kind === "assistant"));
			assert.deepEqual(
				entriesOf(stream.events).map((e) => e.text),
				["after a bogus id", "LATER"],
			);
			stream.close();
		},
		{ responses: [fauxAssistantMessage("LATER")] },
	);
});

test("stream: HEAD does not open a stream (405); a malformed path is a 400, not a 500", async () => {
	await withServer(async (h) => {
		const head = await h.request("HEAD", "/api/bots/pi/stream");
		assert.equal(head.status, 405);
		assert.deepEqual(h.web.stats(), { streams: 0, watches: 0 });
		assert.equal((await h.request("GET", "//")).status, 400);
		assert.equal((await h.request("GET", "//evil.example/api/bots")).status, 400);
	});
});

test("stream: httpRequest rejects immediately on 200 text/event-stream without leaking a stream", async () => {
	await withServer(async (h) => {
		await assert.rejects(h.get("/api/bots/pi/stream"), /open text\/event-stream/);
		await until(
			() => h.web.stats().streams === 0 && h.web.stats().watches === 0,
			3000,
			"rejected stream closed",
		);
	});
});
