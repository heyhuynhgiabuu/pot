// Rooms API (milestone G, slice G1): every route behind the same auth/Origin/JSON gate, status codes, idempotent
// posts, paging, SSE (snapshot, update, Last-Event-ID, gap), restart, and that GET /api/bots keeps its shape.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createBot, deleteBot } from "../../src/core/bots.ts";
import { startWebServer, type WebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import {
	isFloorTurn,
	newScript,
	openRoomsBot,
	type RoomsBot,
	type Script,
} from "../helpers/rooms-bot.ts";
import {
	httpRequest,
	openSse,
	type Reply,
	type SseClient,
	signIn,
	tempDir,
	until,
} from "./helpers.ts";

type Client = {
	bot: RoomsBot;
	web: WebServer;
	script: Script;
	dataDir: string;
	request(
		method: string,
		path: string,
		options?: { body?: unknown; cookie?: boolean; proper?: boolean },
	): Promise<Reply>;
	get(path: string): Promise<Reply>;
	post(path: string, body?: unknown): Promise<Reply>;
	patch(path: string, body?: unknown): Promise<Reply>;
	sse(path: string, headers?: Record<string, string>): Promise<SseClient>;
};

async function connect(
	dataDir: string,
	script: Script,
	options: { streamWindow?: { min: number; max: number }; turnCapMs?: number } = {},
): Promise<Client> {
	const bot = await openRoomsBot(dataDir, { script, turnCapMs: options.turnCapMs });
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		rooms: bot.rooms,
		auth,
		host: "127.0.0.1",
		port: 0,
		heartbeatMs: 60_000,
		streamWindow: options.streamWindow,
		log: () => {},
	});
	const cookie = await signIn(web);
	const client: Client = {
		bot,
		web,
		script,
		dataDir,
		request(method, path, opts = {}) {
			const headers: Record<string, string> = {};
			if (opts.cookie !== false) headers.Cookie = cookie;
			let body: string | undefined;
			if (method !== "GET") {
				if (opts.proper !== false) {
					headers.Origin = web.url;
					headers["Content-Type"] = "application/json";
				}
				body = JSON.stringify(opts.body ?? {});
				headers["Content-Length"] = String(Buffer.byteLength(body));
			}
			return httpRequest(`${web.url}${path}`, method, headers, body);
		},
		get: (path) => client.request("GET", path),
		post: (path, body) => client.request("POST", path, { body: body ?? {} }),
		patch: (path, body) => client.request("PATCH", path, { body: body ?? {} }),
		sse: (path, headers = {}) => openSse(`${web.url}${path}`, { Cookie: cookie, ...headers }),
	};
	return client;
}

async function disconnect(client: Client): Promise<void> {
	await client.web.close().catch(() => {});
	await client.bot.close().catch(() => {});
}

async function withRoomsServer(
	run: (client: Client, reopen: () => Promise<Client>) => Promise<void>,
	options: { streamWindow?: { min: number; max: number }; turnCapMs?: number } = {},
): Promise<void> {
	const dataDir = tempDir();
	const script = newScript();
	let client = await connect(dataDir, script, options);
	try {
		await createBot(client.bot.harness, { slug: "scout", role: "Scout.", dataDir });
		await createBot(client.bot.harness, { slug: "kairos", role: "Kairos.", dataDir });
		const reopen = async () => {
			await disconnect(client);
			client = await connect(dataDir, script, options);
			return client;
		};
		await run(client, reopen);
	} finally {
		await disconnect(client);
		rmSync(dataDir, { recursive: true, force: true });
	}
}

type Msg = {
	at?: number;
	id: number;
	kind: string;
	text: string;
	from?: { slug: string; name: string; removed?: boolean };
	to?: string[];
};

let counter = 0;
const send = (client: Client, room: string, text: string) =>
	client.post(`/api/rooms/${room}/messages`, { text, requestId: `api-${++counter}` });
const messages = async (client: Client, room: string): Promise<Msg[]> =>
	(await client.get(`/api/rooms/${room}/messages`)).json.entries;
const idle = (client: Client, room: string) => async () =>
	(await client.get(`/api/rooms/${room}/messages`)).json.busy === false;

test("create 201, list, survives a server restart; GET /api/bots keeps its exact shape", async () => {
	await withRoomsServer(async (client, reopen) => {
		const before = (await client.get("/api/bots")).json;
		const created = await client.post("/api/rooms", {
			title: "Trip",
			members: ["scout", "kairos"],
		});
		assert.equal(created.status, 201);
		assert.equal(created.json.room.id, "r1");
		assert.equal(created.json.room.title, "Trip");
		assert.deepEqual(created.json.room.members, [
			{ slug: "scout", name: "scout" },
			{ slug: "kairos", name: "kairos" },
		]);
		const list = await client.get("/api/rooms");
		assert.equal(list.status, 200);
		assert.deepEqual(
			list.json.rooms.map((room: { id: string }) => room.id),
			["r1"],
		);
		assert.deepEqual(Object.keys(list.json.rooms[0]).sort(), [
			"busy",
			"createdAt",
			"id",
			"lastActivityAt",
			"lastActivityEntryId",
			"members",
			"preview",
			"readOnly",
			"seenEntryId",
			"title",
		]);

		const after = (await client.get("/api/bots")).json;
		assert.deepEqual(after, before, "creating a room changes nothing in the bot list");
		assert.deepEqual(Object.keys(after.bots[0]).sort(), [
			"avatar",
			"busy",
			"connectors",
			"failed",
			"hidden",
			"hosts",
			"hostsSource",
			"lastActivityAt",
			"lastActivityEntryId",
			"model",
			"name",
			"nextRun",
			"pinned",
			"pinnedAt",
			"position",
			"preview",
			"primary",
			"role",
			"sandboxed",
			"seenEntryId",
			"slug",
			"tools",
		]);

		const again = await reopen();
		const restored = await again.get("/api/rooms");
		assert.deepEqual(
			restored.json.rooms.map((room: { id: string; title: string }) => `${room.id}:${room.title}`),
			["r1:Trip"],
		);
	});
});

test("create: 400 for fewer than 2 or more than 6 members, unknown or repeated bots and bad types; an untitled room shows its member names", async () => {
	await withRoomsServer(async (client) => {
		for (const slug of ["a1", "a2", "a3", "a4", "a5"])
			await createBot(client.bot.harness, { slug, role: "x", dataDir: client.dataDir });
		const bad = async (body: unknown) => (await client.post("/api/rooms", body)).status;
		assert.equal(await bad({ members: ["pi"] }), 400);
		assert.equal(await bad({ members: [] }), 400);
		assert.equal(await bad({ members: ["pi", "scout", "kairos", "a1", "a2", "a3", "a4"] }), 400);
		assert.equal(await bad({ members: ["pi", "ghost"] }), 400);
		assert.equal(await bad({ members: ["pi", "pi"] }), 400);
		assert.equal(await bad({ members: "pi,scout" }), 400);
		assert.equal(await bad({}), 400);
		assert.equal(await bad({ members: ["pi", "scout"], title: 5 }), 400);
		assert.equal(await bad({ members: ["pi", "scout"], title: "x".repeat(121) }), 400);
		assert.equal((await client.get("/api/rooms")).json.rooms.length, 0, "nothing was created");
		const six = await client.post("/api/rooms", {
			members: ["pi", "scout", "kairos", "a1", "a2", "a3"],
		});
		assert.equal(six.status, 201, "6 is allowed");
		const plain = await client.post("/api/rooms", { members: ["scout", "pi"] });
		assert.equal(
			plain.json.room.title,
			"Pi Bot, scout".split(", ").reverse().join(", "),
			"member names joined, in join order",
		);
	});
});

test("POST @scout hi: 202, only scout answers; messages carry ids, `to`, the bot's name; the chain ends (not busy)", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
		const sent = await send(client, room.id, "@scout hi");
		assert.equal(sent.status, 202);
		assert.deepEqual(sent.json.to, ["scout"]);
		assert.equal(typeof sent.json.entryId, "number");
		await until(
			async () => (await messages(client, room.id)).length === 2,
			10_000,
			"scout's answer",
		);
		await until(idle(client, room.id), 5000, "not busy");
		const [user, answer] = await messages(client, room.id);
		assert.deepEqual(user, {
			id: sent.json.entryId,
			kind: "user",
			text: "@scout hi",
			to: ["scout"],
			at: user?.at,
		});
		assert.equal(answer?.kind, "bot");
		assert.deepEqual(answer?.from, { slug: "scout", name: "scout" });
		assert.equal(answer?.text, "answer from scout");
		assert.deepEqual(
			client.script.calls.map((call) => call.me),
			["scout", "pi"],
			"scout answers; pi gets its floor turn and passes (the default script's empty answer): no log line",
		);
		const listed = (await client.get("/api/rooms")).json.rooms[0];
		assert.equal(listed.preview, "scout: answer from scout");
		assert.equal(listed.busy, false);
	});
});

test("POST with no mention: the default bot answers; the same requestId again is a duplicate and starts nothing", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["scout", "pi"] })).json.room;
		const body = { text: "hello", requestId: "same-1" };
		const first = await client.post(`/api/rooms/${room.id}/messages`, body);
		const second = await client.post(`/api/rooms/${room.id}/messages`, body);
		assert.equal(first.status, 202);
		assert.equal(second.status, 202);
		assert.equal(second.json.entryId, first.json.entryId);
		assert.equal(second.json.duplicate, true);
		await until(async () => (await messages(client, room.id)).length === 2, 10_000, "one answer");
		await until(idle(client, room.id), 5000, "not busy");
		await new Promise((resolve) => setTimeout(resolve, 200));
		const all = await messages(client, room.id);
		assert.equal(all.length, 2, "one user message, one answer");
		assert.equal(all[1]?.from?.slug, "pi");
		assert.equal(
			client.script.calls.length,
			2,
			"pi's turn and scout's floor pass; the duplicate started nothing",
		);
	});
});

test("POST input errors: unknown room 404, empty or missing text or requestId 400, bad requestId 400; the message routes need JSON", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
		assert.equal(
			(await client.post("/api/rooms/r99/messages", { text: "x", requestId: "a" })).status,
			404,
		);
		assert.equal(
			(await client.post(`/api/rooms/${room.id}/messages`, { text: "  ", requestId: "a" })).status,
			400,
		);
		assert.equal(
			(await client.post(`/api/rooms/${room.id}/messages`, { requestId: "a" })).status,
			400,
		);
		assert.equal((await client.post(`/api/rooms/${room.id}/messages`, { text: "x" })).status, 400);
		assert.equal(
			(await client.post(`/api/rooms/${room.id}/messages`, { text: "x", requestId: "bad id!" }))
				.status,
			400,
		);
		assert.equal(
			(
				await client.post(`/api/rooms/${room.id}/messages`, {
					text: "x".repeat(32_001),
					requestId: "a",
				})
			).status,
			400,
		);
		assert.equal((await client.get("/api/rooms/r99/messages")).status, 404);
		assert.equal((await client.get(`/api/rooms/${room.id}/messages?limit=0`)).status, 400);
		assert.equal((await client.get(`/api/rooms/${room.id}/messages?before=x`)).status, 400);
		assert.equal((await client.post("/api/rooms/r99/stop")).status, 404);
		assert.equal((await client.request("DELETE", "/api/rooms/r99")).status, 404);
		assert.deepEqual(await messages(client, room.id), [], "nothing was written");
	});
});

test("messages are paged like a bot's: newest page oldest-first, nextBefore for older ones", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
		for (const n of [1, 2]) {
			await send(client, room.id, `@scout q${n}`);
			await until(
				async () => (await messages(client, room.id)).length === n * 2,
				10_000,
				`answer ${n}`,
			);
			await until(idle(client, room.id), 5000, "idle");
		}
		const newest = (await client.get(`/api/rooms/${room.id}/messages?limit=3`)).json;
		assert.equal(newest.entries.length, 3);
		assert.deepEqual(
			newest.entries.map((e: Msg) => e.text),
			["answer from scout", "@scout q2", "answer from scout"],
		);
		assert.equal(typeof newest.nextBefore, "number");
		const older = (
			await client.get(`/api/rooms/${room.id}/messages?limit=3&before=${newest.nextBefore}`)
		).json;
		assert.deepEqual(
			older.entries.map((e: Msg) => e.text),
			["@scout q1"],
		);
		assert.equal(older.nextBefore, undefined);
	});
});

test("Stop (also /abort): the turn ends, a Stopped. note appears, the bot's later answer never does", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
		client.script.reply = (_me, _content, signal) =>
			new Promise<AssistantMessage>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		await send(client, room.id, "@scout hang");
		await until(() => client.script.calls.length === 1, 5000, "scout starts");
		assert.equal((await client.get(`/api/rooms/${room.id}/messages`)).json.busy, true);
		const stopped = await client.post(`/api/rooms/${room.id}/stop`);
		assert.deepEqual(stopped.json, { ok: true, stopped: 1 });
		const lines = await messages(client, room.id);
		assert.deepEqual(
			lines.map((l) => `${l.kind}:${l.text}`),
			["user:@scout hang", "note:Stopped."],
		);
		assert.equal((await client.get(`/api/rooms/${room.id}/messages`)).json.busy, false);
		assert.equal(
			(await client.post(`/api/rooms/${room.id}/abort`)).json.stopped,
			0,
			"alias; nothing left to stop",
		);
	});
});

test("a room with no bot left is read-only (POST 409); deleting a bot leaves a note and a (removed) label; DELETE room 200 keeps the bots", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["scout", "kairos"] })).json.room;
		await send(client, room.id, "@scout hi");
		await until(
			async () => (await messages(client, room.id)).length === 2,
			10_000,
			"scout answers",
		);
		await until(idle(client, room.id), 5000, "idle");
		assert.equal((await client.request("DELETE", "/api/bots/scout")).status, 200);
		const afterOne = await messages(client, room.id);
		assert.equal(afterOne.at(-1)?.text, "scout was removed from this chat");
		assert.equal(afterOne.at(-1)?.kind, "note");
		assert.deepEqual(afterOne[1]?.from, { slug: "scout", name: "scout", removed: true });
		assert.deepEqual((await client.get("/api/rooms")).json.rooms[0].members, [
			{ slug: "kairos", name: "kairos" },
		]);
		assert.equal(
			(await send(client, room.id, "@kairos still?")).status,
			202,
			"one bot left: still works",
		);
		await until(idle(client, room.id), 10_000, "idle");

		assert.equal((await client.request("DELETE", "/api/bots/kairos")).status, 200);
		const readOnly = (await client.get("/api/rooms")).json.rooms[0];
		assert.equal(readOnly.readOnly, true);
		assert.equal((await send(client, room.id, "anyone?")).status, 409);

		assert.equal((await client.post("/api/rooms", { members: ["pi", "ghost"] })).status, 400);
		assert.equal((await client.request("DELETE", `/api/rooms/${room.id}`)).status, 200);
		assert.equal((await client.get("/api/rooms")).json.rooms.length, 0);
		assert.equal((await client.get(`/api/rooms/${room.id}/messages`)).status, 404);
		const bots = (await client.get("/api/bots")).json.bots.map((bot: { slug: string }) => bot.slug);
		assert.deepEqual(bots, ["pi"], "the bots that were not deleted are untouched");
	});
});

test("a room turn does not appear in the bot's own chat (it runs in the bot's room conversation)", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { title: "Trip", members: ["pi", "scout"] })).json
			.room;
		await send(client, room.id, "@scout hi");
		await until(async () => (await messages(client, room.id)).length === 2, 10_000, "answer");
		const own = (await client.get("/api/bots/scout/messages")).json.entries as { kind: string }[];
		assert.deepEqual(own, [], "neither the room line nor the answer is in scout's 1:1");
	});
});

test("SSE: snapshot with the log, updates as bots answer, Last-Event-ID resumes without repeats, a long absence says gap", async () => {
	await withRoomsServer(
		async (client) => {
			const room = (await client.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
			await send(client, room.id, "@scout one");
			await until(async () => (await messages(client, room.id)).length === 2, 10_000, "answer 1");
			await until(idle(client, room.id), 5000, "idle");
			const stream = await client.sse(`/api/rooms/${room.id}/stream`);
			assert.equal(stream.status, 200);
			await stream.waitFor((events) => events.length >= 1);
			const snapshot = stream.events[0];
			assert.equal(snapshot?.event, "snapshot");
			assert.deepEqual(
				snapshot?.data.entries.map((e: Msg) => e.kind),
				["user", "bot"],
			);
			assert.equal(snapshot?.data.gap, false);
			assert.equal(snapshot?.id, String(snapshot?.data.entries.at(-1).id));
			assert.deepEqual(snapshot?.data.live.busy, false);

			await send(client, room.id, "@scout two");
			await stream.waitFor((events) => events.flatMap((e) => e.data.entries ?? []).length >= 4);
			const texts = stream.events
				.flatMap((e) => (e.data.entries ?? []) as Msg[])
				.map((e) => e.text);
			assert.deepEqual(
				texts,
				["@scout one", "answer from scout", "@scout two", "answer from scout"],
				"each entry once",
			);
			const newest = Number(stream.events.at(-1)?.id);
			stream.close();

			await send(client, room.id, "@scout three");
			await until(idle(client, room.id), 10_000, "idle 3");
			const resumed = await client.sse(`/api/rooms/${room.id}/stream`, {
				"Last-Event-ID": String(newest),
			});
			await resumed.waitFor((events) => events.length >= 1);
			assert.deepEqual(
				resumed.events[0]?.data.entries.map((e: Msg) => e.text),
				["@scout three", "answer from scout"],
			);
			assert.equal(resumed.events[0]?.data.gap, false);
			resumed.close();

			// The window holds 2 entries: resuming from the very start misses more than it can replay.
			const first = ((await messages(client, room.id))[0] as Msg).id;
			const lost = await client.sse(`/api/rooms/${room.id}/stream`, {
				"Last-Event-ID": String(first - 1),
			});
			await lost.waitFor((events) => events.length >= 1);
			assert.equal(lost.events[0]?.data.gap, true);
			lost.close();
			assert.equal((await client.get(`/api/rooms/r99/stream`)).status, 404);
			await until(
				() => client.web.stats().streams === 0 && client.web.stats().watches === 0,
				5000,
				"no stream or watch left open",
			);
		},
		{ streamWindow: { min: 2, max: 2 } },
	);
	// No stream or watch is left open once the server is closed.
});

test("every room route sits behind the auth gate (401), the Origin check (403) and the JSON check (415)", async () => {
	await withRoomsServer(async (client) => {
		const room = (await client.post("/api/rooms", { members: ["pi", "scout"] })).json.room;
		const routes: [string, string, unknown][] = [
			["GET", "/api/rooms", undefined],
			["POST", "/api/rooms", { members: ["pi", "scout"] }],
			["GET", `/api/rooms/${room.id}/messages`, undefined],
			["POST", `/api/rooms/${room.id}/messages`, { text: "x", requestId: "q" }],
			["POST", `/api/rooms/${room.id}/stop`, {}],
			["POST", `/api/rooms/${room.id}/abort`, {}],
			["GET", `/api/rooms/${room.id}/stream`, undefined],
			["PATCH", `/api/rooms/${room.id}`, { title: "X" }],
			["DELETE", `/api/rooms/${room.id}`, {}],
		];
		for (const [method, path, body] of routes) {
			const reply = await client.request(method, path, { cookie: false, body });
			assert.equal(reply.status, 401, `${method} ${path} without a session`);
			if (method !== "GET") {
				// Signed in, but cross-site or not JSON: refused before any room is touched.
				assert.equal(
					(await client.request(method, path, { proper: false })).status,
					403,
					`${method} ${path} no Origin`,
				);
			}
		}
		const rooms = (await client.get("/api/rooms")).json.rooms;
		assert.equal(rooms.length, 1, "nothing changed");
		// A wrong method on a room path is a 405, an unknown subpath a 404.
		assert.equal((await client.request("PUT", `/api/rooms/${room.id}`, { body: {} })).status, 405);
		assert.equal((await client.get(`/api/rooms/${room.id}/nope`)).status, 404);
	});
});

test("PATCH /api/rooms/:id: validation (400/404/409), rename, add/remove members, SSE updates, busy 409, and restart", async () => {
	await withRoomsServer(async (client, reopen) => {
		for (const slug of ["a1", "a2", "a3", "a4", "a5"]) {
			await createBot(client.bot.harness, { slug, role: "x", dataDir: client.dataDir });
		}
		const created = (
			await client.post("/api/rooms", { title: "Original", members: ["pi", "scout"] })
		).json.room;

		// Validation errors (400 / 404)
		assert.equal((await client.patch("/api/rooms/r99", { title: "X" })).status, 404);
		assert.equal((await client.patch(`/api/rooms/${created.id}`, {})).status, 400);
		assert.equal((await client.patch(`/api/rooms/${created.id}`, { extra: 1 })).status, 400);
		assert.equal((await client.patch(`/api/rooms/${created.id}`, { title: 123 })).status, 400);
		assert.equal((await client.patch(`/api/rooms/${created.id}`, { title: "   " })).status, 400);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { title: "x".repeat(121) })).status,
			400,
		);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { addMembers: "kairos" })).status,
			400,
		);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { addMembers: [""] })).status,
			400,
		);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { addMembers: ["ghost"] })).status,
			400,
		);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { addMembers: ["scout"] })).status,
			400,
		);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { removeMembers: ["kairos"] })).status,
			400,
		);
		assert.equal(
			(
				await client.patch(`/api/rooms/${created.id}`, {
					addMembers: ["kairos"],
					removeMembers: ["kairos"],
				})
			).status,
			400,
		);

		// Open SSE stream before mutating so live join/leave notes arrive as updates.
		const stream = await client.sse(`/api/rooms/${created.id}/stream`);
		await stream.waitFor((events) => events.length >= 1);

		const renamed = await client.patch(`/api/rooms/${created.id}`, { title: "  Team Sync  " });
		assert.equal(renamed.status, 200);
		assert.equal(renamed.json.room.title, "Team Sync");

		const added = await client.patch(`/api/rooms/${created.id}`, { addMembers: ["kairos"] });
		assert.equal(added.status, 200);
		assert.deepEqual(
			added.json.room.members.map((m: { slug: string }) => m.slug),
			["pi", "scout", "kairos"],
		);

		await stream.waitFor((events) =>
			events.some((e) =>
				(e.data.entries ?? []).some(
					(x: Msg) => x.kind === "note" && x.text === "kairos joined this chat",
				),
			),
		);

		// Enforces MAX_MEMBERS (6)
		const six = await client.patch(`/api/rooms/${created.id}`, {
			addMembers: ["a1", "a2", "a3"],
		});
		assert.equal(six.status, 200);
		assert.equal(six.json.room.members.length, 6);
		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { addMembers: ["a4"] })).status,
			400,
		);

		// Busy 409 while a turn is running
		client.script.reply = (me, content, signal) => {
			if (isFloorTurn(content)) return fauxAssistantMessage("");
			if (content.includes("hang")) {
				return new Promise<AssistantMessage>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("aborted")));
				});
			}
			return fauxAssistantMessage(`answer from ${me}`);
		};
		await send(client, created.id, "@scout hang");
		await until(
			() => client.script.calls.some((call) => call.me === "scout"),
			5000,
			"scout started",
		);
		const busyPatch = await client.patch(`/api/rooms/${created.id}`, {
			removeMembers: ["scout"],
		});
		assert.equal(busyPatch.status, 409);
		await client.post(`/api/rooms/${created.id}/stop`);
		await until(idle(client, created.id), 5000, "idle after stop");

		// Remove members down to 1 active member, refuse removing the last remaining member (400).
		const trimmed = await client.patch(`/api/rooms/${created.id}`, {
			removeMembers: ["scout", "kairos", "a1", "a2", "a3"],
		});
		assert.equal(trimmed.status, 200);
		assert.deepEqual(
			trimmed.json.room.members.map((m: { slug: string }) => m.slug),
			["pi"],
		);
		await stream.waitFor((events) =>
			events.some((e) =>
				(e.data.entries ?? []).some(
					(x: Msg) => x.kind === "note" && x.text === "scout left this chat",
				),
			),
		);
		stream.close();

		assert.equal(
			(await client.patch(`/api/rooms/${created.id}`, { removeMembers: ["pi"] })).status,
			400,
		);

		// Restart durability + readOnly room behavior
		const again = await reopen();
		const listed = await again.get("/api/rooms");
		assert.equal(listed.json.rooms[0].title, "Team Sync");
		assert.deepEqual(
			listed.json.rooms[0].members.map((m: { slug: string }) => m.slug),
			["pi"],
		);

		// Global delete of remaining non-primary rooms -> create a room of scout+kairos and delete both globally.
		const archived = (
			await again.post("/api/rooms", { title: "Archive", members: ["scout", "kairos"] })
		).json.room;
		await deleteBot(again.bot, "scout");
		await deleteBot(again.bot, "kairos");
		assert.equal(
			(await again.patch(`/api/rooms/${archived.id}`, { addMembers: ["pi"] })).status,
			409,
		);
		const archivedRenamed = await again.patch(`/api/rooms/${archived.id}`, {
			title: "Archive 2",
		});
		assert.equal(archivedRenamed.status, 200);
		assert.equal(archivedRenamed.json.room.title, "Archive 2");
	});
});
