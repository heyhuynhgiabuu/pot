// Server tests for ephemeral `/api/sync/stream` and `SyncHub` (Continuity Stage 2).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { createBrowser } from "../../src/core/browser.ts";
import type { BrowserEngine } from "../../src/core/browser-cdp.ts";
import { SnoozesDoc } from "../../src/core/snooze-store.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { createSyncHub, parseSyncCursor } from "../../src/web/sync-stream.ts";
import { startFakeMcpServer } from "../helpers/fake-mcp-server.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { openRoomsBot, type RoomsBot } from "../helpers/rooms-bot.ts";
import { httpRequest, openSse, type SseClient, signIn, until } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function tempDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "pibot-sync-"));
}

async function withSyncServer(
	run: (h: {
		bot: RoomsBot;
		auth: Auth;
		web: Awaited<ReturnType<typeof startWebServer>>;
		cookie: string;
		origin: string;
		request: (
			method: string,
			pathname: string,
			opts?: { body?: unknown; headers?: Record<string, string>; cookie?: boolean },
		) => Promise<{
			status: number;
			headers: http.IncomingHttpHeaders;
			json: Record<string, unknown>;
			text: string;
		}>;
		sse: (pathname: string, headers?: Record<string, string>) => Promise<SseClient>;
	}) => Promise<void>,
	opts: {
		heartbeatMs?: number;
		maxStreams?: number;
		syncDebounceMs?: number;
		connectors?: Parameters<typeof openRoomsBot>[1] extends infer O
			? O extends { connectors?: infer C }
				? C
				: never
			: never;
	} = {},
): Promise<void> {
	const dataDir = tempDir();
	const bot = await openRoomsBot(dataDir, {
		...(opts.connectors ? { connectors: opts.connectors } : {}),
	});
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		rooms: bot.rooms,
		auth,
		host: "127.0.0.1",
		port: 0,
		heartbeatMs: opts.heartbeatMs ?? 5_000,
		maxStreams: opts.maxStreams,
		syncDebounceMs: opts.syncDebounceMs ?? 15,
		log: () => {},
	});
	const cookie = await signIn(web);
	const origin = web.url;
	try {
		await run({
			bot,
			auth,
			web,
			cookie,
			origin,
			request(method, pathname, reqOpts = {}) {
				const headers: Record<string, string> = {};
				if (reqOpts.cookie !== false) headers.Cookie = cookie;
				let body: string | undefined;
				if (method !== "GET") {
					headers.Origin = origin;
					headers["Content-Type"] = "application/json";
					body = reqOpts.body === undefined ? undefined : JSON.stringify(reqOpts.body);
					if (body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(body));
				}
				Object.assign(headers, reqOpts.headers ?? {});
				return httpRequest(`${origin}${pathname}`, method, headers, body);
			},
			sse(pathname, headers = {}) {
				return openSse(`${origin}${pathname}`, { Cookie: cookie, ...headers });
			},
		});
	} finally {
		await web.close();
		await bot.close();
	}
}

test("GET /api/sync/stream: auth (401), HEAD (405), skipSessionRefresh (no Set-Cookie), maxStreams (503), clean close", async () => {
	await withSyncServer(
		async (h) => {
			assert.equal((await h.request("GET", "/api/sync/stream", { cookie: false })).status, 401);
			assert.equal((await h.request("HEAD", "/api/sync/stream")).status, 405);
			assert.deepEqual(h.web.stats(), { streams: 0, watches: 0 });

			const setCookie = await new Promise<unknown>((resolve, reject) => {
				const req = http.get(
					`${h.origin}/api/sync/stream`,
					{ headers: { Cookie: h.cookie } },
					(res) => {
						const header = res.headers["set-cookie"];
						res.destroy();
						req.destroy();
						resolve(header);
					},
				);
				req.on("error", reject);
			});
			assert.equal(setCookie, undefined);
			await until(() => h.web.stats().streams === 0, 3_000, "header check closed");

			const stream = await h.sse("/api/sync/stream");
			assert.equal(stream.status, 200);
			await stream.waitFor((events) => events.some((e) => e.event === "ready"));
			assert.equal(h.web.stats().watches, 0, "sync stream holds zero conversation watches");
			assert.equal(h.web.stats().streams, 1);

			assert.equal((await h.request("GET", "/api/sync/stream")).status, 503);

			stream.close();
			await until(() => h.web.stats().streams === 0, 3_000, "slot freed");

			const stream2 = await h.sse("/api/sync/stream");
			await stream2.waitFor((events) => events.some((e) => e.event === "ready"));
			const ready = stream2.events[0];
			assert.ok(ready);
			assert.equal(ready.id, `${ready.data.bootId}:${ready.data.seq}`);
			await h.web.close();
			await stream2.ended;
			assert.equal(stream2.events.at(-1)?.event, "end");
			assert.equal(stream2.events.at(-1)?.data.reason, "shutdown");
			assert.deepEqual(h.web.stats(), { streams: 0, watches: 0 });
		},
		{ maxStreams: 1 },
	);
});

test("GET /api/sync/stream: revoking session ends stream on heartbeat", async () => {
	await withSyncServer(
		async (h) => {
			const stream = await h.sse("/api/sync/stream");
			await stream.waitFor((events) => events.some((e) => e.event === "ready"));
			h.auth.revokeAll();
			await stream.ended;
			assert.equal(stream.events.at(-1)?.event, "end");
			assert.equal(stream.events.at(-1)?.data.reason, "signed out");
		},
		{ heartbeatMs: 40 },
	);
});

test("SyncHub: fixed trailing coalescing, streaming pi.live suppression, and replay/reset cursors", async () => {
	const dataDir = tempDir();
	const bot = await openFauxBot(dataDir);
	const hub = createSyncHub({ bot, debounceMs: 40, ringSize: 2 });
	const received: { bootId: string; seq: number; topics: string[] }[] = [];
	const sub = hub.connect({ kind: "fresh" }, (ev) => received.push(ev));
	assert.equal(sub.initial.event, "ready");
	assert.equal(sub.initial.data.seq, 0);

	try {
		// Rapid emits coalesce into one flush and a client connecting mid-debounce receives it.
		hub.emit("bots");
		await new Promise((resolve) => setTimeout(resolve, 15));
		hub.emit("rooms");
		const mid = hub.connect({ kind: "fresh" }, () => {});
		assert.equal(mid.initial.event, "ready");
		assert.equal(mid.initial.data.seq, 0, "seq increments on flush, not enqueue");
		const midEvents: { topics: string[] }[] = [];
		const midSub = hub.connect({ kind: "fresh" }, (ev) => midEvents.push(ev));

		await until(() => received.length === 1, 2_000, "first coalesced flush");
		assert.deepEqual(received[0]?.topics, ["bots", "rooms"]);
		assert.equal(received[0]?.seq, 1);
		assert.deepEqual(midEvents[0]?.topics, ["bots", "rooms"]);
		mid.unsubscribe();
		midSub.unsubscribe();

		// Continuous emits do not starve the fixed trailing flush window.
		const beforeSpam = received.length;
		const spam = setInterval(() => hub.emit("jobs"), 10);
		try {
			await until(
				() => received.length >= beforeSpam + 2,
				1_000,
				"fixed trailing window flushes continuously",
			);
		} finally {
			clearInterval(spam);
		}
		await new Promise((resolve) => setTimeout(resolve, 60));

		// Streaming pi.live updates with identical busy/runFailure emit zero "bots" frames.
		const beforeLive = received.length;
		await bot.harness.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, bot.root.id);
			(live as unknown as { run?: { taskId: number; startedAt: number; text: string } }).run = {
				taskId: 1,
				startedAt: 1,
				text: "hel",
			};
		}, ctx);
		await until(() => received.length === beforeLive + 1, 2_000, "run start emits bots");
		assert.ok(received.at(-1)?.topics.includes("bots"));

		const afterStart = received.length;
		await bot.harness.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, bot.root.id);
			(live as unknown as { run?: { taskId: number; startedAt: number; text: string } }).run = {
				taskId: 1,
				startedAt: 1,
				text: "hello world",
			};
		}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(received.length, afterStart, "streaming text deltas emit zero sync frames");

		// Transition back to idle emits "bots".
		await bot.harness.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, bot.root.id);
			delete live.run;
		}, ctx);
		await until(() => received.length === afterStart + 1, 2_000, "run end emits bots");
		assert.ok(received.at(-1)?.topics.includes("bots"));

		// Replay: caught up -> ready, within ring -> coalesced sync, overflow -> reset, bad bootId/since/malformed -> reset.
		const latest = received.at(-1)?.seq ?? 0;
		const caughtUp = hub.connect(
			{ kind: "cursor", cursor: { bootId: hub.bootId, seq: latest } },
			() => {},
		);
		assert.equal(caughtUp.initial.event, "ready");
		caughtUp.unsubscribe();

		const inRing = hub.connect(
			{ kind: "cursor", cursor: { bootId: hub.bootId, seq: latest - 1 } },
			() => {},
		);
		assert.equal(inRing.initial.event, "sync");
		inRing.unsubscribe();

		// Overflow ring (ringSize: 2)
		const overflow = hub.connect(
			{ kind: "cursor", cursor: { bootId: hub.bootId, seq: 0 } },
			() => {},
		);
		assert.equal(overflow.initial.event, "reset");
		overflow.unsubscribe();

		for (const bad of [
			{ kind: "invalid" as const },
			{ kind: "cursor" as const, cursor: { bootId: "other-boot", seq: 0 } },
			{ kind: "cursor" as const, cursor: { bootId: hub.bootId, seq: latest + 5 } },
		]) {
			const res = hub.connect(bad, () => {});
			assert.equal(res.initial.event, "reset");
			res.unsubscribe();
		}

		// parseSyncCursor precedence and strict validation.
		const req = (header?: string) =>
			({ headers: header ? { "last-event-id": header } : {} }) as http.IncomingMessage;
		assert.deepEqual(parseSyncCursor(req(), new URL("http://127.0.0.1/api/sync/stream")), {
			kind: "fresh",
		});
		assert.deepEqual(
			parseSyncCursor(
				req(`${hub.bootId}:4`),
				new URL("http://127.0.0.1/api/sync/stream?bootId=x&since=1"),
			),
			{ kind: "cursor", cursor: { bootId: hub.bootId, seq: 4 } },
		);
		assert.deepEqual(parseSyncCursor(req("bad"), new URL("http://127.0.0.1/api/sync/stream")), {
			kind: "invalid",
		});
		assert.deepEqual(
			parseSyncCursor(req(), new URL("http://127.0.0.1/api/sync/stream?bootId=only-boot")),
			{ kind: "invalid" },
		);
		assert.deepEqual(
			parseSyncCursor(req(), new URL("http://127.0.0.1/api/sync/stream?bootId=abc&since=xyz")),
			{ kind: "invalid" },
		);
		assert.deepEqual(
			parseSyncCursor(req(), new URL("http://127.0.0.1/api/sync/stream?bootId=abc&since=7")),
			{ kind: "cursor", cursor: { bootId: "abc", seq: 7 } },
		);
	} finally {
		sub.unsubscribe();
		hub.close();
		await bot.close();
	}
});

test("GET /api/sync/stream: emits topics for bot, room, unread/seen overrides, job-result -> desk, and connector status", async () => {
	await withSyncServer(async (h) => {
		const stream = await h.sse("/api/sync/stream");
		await stream.waitFor((events) => events.some((e) => e.event === "ready"));
		const topicsAfter = (startLen: number): Set<string> =>
			new Set(
				stream.events
					.slice(startLen)
					.filter((e) => e.event === "sync")
					.flatMap((e) => (e.data.topics as string[]) ?? []),
			);

		// 1. Create a bot -> invalidates bots (and other non-browser surfaces)
		let mark = stream.events.length;
		const made = await h.request("POST", "/api/bots", { body: { name: "Scout" } });
		assert.equal(made.status, 201);
		await until(() => topicsAfter(mark).has("bots"), 3_000, "bot create emits bots");

		// 2. Create a room -> invalidates rooms
		mark = stream.events.length;
		const room = await h.request("POST", "/api/rooms", {
			body: { title: "Team", members: ["pi", "scout"] },
		});
		assert.equal(room.status, 201);
		const roomId = (room.json.room as { id: string }).id;
		await until(() => topicsAfter(mark).has("rooms"), 3_000, "room create emits rooms");

		// 3. POST /api/unread on bot -> bots; on room -> rooms
		mark = stream.events.length;
		assert.equal(
			(await h.request("POST", "/api/unread", { body: { target: "pi", unread: true } })).status,
			200,
		);
		await until(() => topicsAfter(mark).has("bots"), 3_000, "bot unread emits bots");
		assert.equal(topicsAfter(mark).has("desk"), false, "unread toggle does not emit desk");

		mark = stream.events.length;
		assert.equal(
			(await h.request("POST", "/api/unread", { body: { target: `room:${roomId}`, unread: true } }))
				.status,
			200,
		);
		await until(() => topicsAfter(mark).has("rooms"), 3_000, "room unread emits rooms");

		// 4. Advance seen on pi, then mark unread at entryId <= seen_markers, then POST /api/seen -> emits bots without desk.
		const entry = await h.bot.harness.commit(
			(tx) => tx.appendEntry(h.bot.root.id, { kind: "pibot.stopped", data: { at: Date.now() } }),
			ctx,
		);
		mark = stream.events.length;
		assert.equal(
			(await h.request("POST", "/api/seen", { body: { target: "pi", entryId: Number(entry.id) } }))
				.status,
			200,
		);
		await until(
			() => topicsAfter(mark).has("bots") && topicsAfter(mark).has("desk"),
			3_000,
			"seen advance emits bots + desk",
		);

		assert.equal(
			(await h.request("POST", "/api/unread", { body: { target: "pi", unread: true } })).status,
			200,
		);
		await until(() => h.bot.notifications.seen.isMarkedUnread("pi"), 1_000);
		await new Promise((resolve) => setTimeout(resolve, 40));
		mark = stream.events.length;
		assert.equal(
			(await h.request("POST", "/api/seen", { body: { target: "pi", entryId: Number(entry.id) } }))
				.status,
			200,
		);
		await until(() => topicsAfter(mark).has("bots"), 3_000, "seen clearing override emits bots");
		assert.equal(topicsAfter(mark).has("desk"), false, "override-only clear does not emit desk");

		// 5. pibot.job-result entry emits bots + desk
		mark = stream.events.length;
		await h.bot.harness.commit(
			(tx) =>
				tx.appendEntry(h.bot.root.id, {
					kind: "pibot.job-result",
					data: { jobId: "j1", title: "Test", status: "done", summary: "ok", at: Date.now() },
				}),
			ctx,
		);
		await until(
			() => topicsAfter(mark).has("bots") && topicsAfter(mark).has("desk"),
			3_000,
			"job-result emits bots + desk",
		);

		// 6. Snooze doc emits inbox
		mark = stream.events.length;
		await h.bot.harness.commit(async (tx) => {
			const doc = await tx.doc(SnoozesDoc);
			doc.entries = [{ key: "job:pi:j1", until: Date.now() + 60_000, at: Date.now() }];
		}, ctx);
		await until(() => topicsAfter(mark).has("inbox"), 3_000, "snoozes doc emits inbox");

		// 7. Connector status change (ready via install, then delete via uninstall) emits bots
		const mcp = await startFakeMcpServer();
		const connEvents: string[] = [];
		const offConn = h.bot.connectors.subscribeStatus((slug) => connEvents.push(slug));
		try {
			assert.equal(
				(
					await h.request("POST", "/api/connectors/servers", {
						body: { name: "notes", url: mcp.url, allowPrivate: true },
					})
				).status,
				201,
			);
			mark = stream.events.length;
			assert.equal(
				(
					await h.request("PATCH", "/api/bots/pi", {
						body: { connectors: [{ server: "notes", tools: { lookup: "read" } }] },
					})
				).status,
				200,
			);
			await until(() => topicsAfter(mark).has("bots"), 3_000, "connector status ready emits bots");
			assert.ok(connEvents.includes("pi"));
			const countBeforeDelete = connEvents.length;
			await h.bot.connectors.uninstall("pi", "notes");
			assert.ok(connEvents.length > countBeforeDelete, "uninstall delete notifies status listener");
		} finally {
			offConn();
			await mcp.close();
		}

		stream.close();
	});
});

test("browser.subscribeAnyStatus: filters frameSeq noise and emits only coarse status changes", async () => {
	let url = "about:blank";
	let active = false;
	let frameSeq = 0;
	const fakeEngine: BrowserEngine = {
		async status() {
			return {
				active,
				url,
				title: "T",
				control: false,
				fillingLogin: false,
				width: 800,
				height: 600,
				frameSeq,
			};
		},
		setControl() {},
		subscribeFrames: () => () => {},
		latestFrame: () => undefined,
		async dispatchHumanInput() {
			frameSeq += 1;
		},
		async inspectPoint() {
			return null;
		},
		async navigateControl(_bot: string, _op: string, nextUrl?: string) {
			active = true;
			url = nextUrl ?? "https://example.test/";
		},
		async resizeViewport() {},
		async open() {
			active = true;
			return { url, title: "T" };
		},
		async snapshot() {
			return { url, title: "T", nodes: [] };
		},
		async screenshot() {
			return { bytes: Buffer.alloc(0), mimeType: "image/jpeg" as const };
		},
		async act() {
			return { ok: true };
		},
		async tabs() {
			return [];
		},
		async tabAction() {
			return [];
		},
		async setTab() {},
		async closeBot() {
			active = false;
			url = "about:blank";
		},
		async close() {},
	} as unknown as BrowserEngine;

	const browser = createBrowser({ dataDir: tempDir(), engine: fakeEngine });
	const hits: string[] = [];
	const unsub = browser.subscribeAnyStatus((slug) => hits.push(slug));
	try {
		await browser.navigateControl("pi", "goto", "https://example.test/");
		await until(() => hits.length === 1, 2_000, "first coarse browser change");
		// Calling setControl(false) with identical coarse state emits zero extra events.
		await browser.setControl("pi", false);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(hits.length, 1);
		// Navigating to a new URL emits again.
		await browser.navigateControl("pi", "goto", "https://example.org/");
		await until(() => hits.length === 2, 2_000, "URL change emits");
		// Closing emits again.
		await browser.closeBot("pi");
		await until(() => hits.length === 3, 2_000, "close emits");
		// Populate lastStatusKeys with active example.test before dropping the last subscriber.
		await browser.navigateControl("pi", "goto", "https://example.test/");
		await until(() => hits.length === 4, 2_000, "reopen before detach");
	} finally {
		unsub();
	}

	// Zero-listener gap: close while detached, then reopen same URL after re-subscribing -> must emit.
	await browser.closeBot("pi");
	const hits2: string[] = [];
	const unsub2 = browser.subscribeAnyStatus((slug) => hits2.push(slug));
	try {
		await browser.navigateControl("pi", "goto", "https://example.test/");
		await until(() => hits2.length === 1, 2_000, "reopen same URL after zero-listener gap emits");
	} finally {
		unsub2();
		await browser.close();
	}
});
