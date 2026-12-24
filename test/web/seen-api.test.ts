// M7b1: the notification switch (PATCH notify), the owner's seen marker (POST /api/seen) and the wiring from a finished
// run, a raised card and a room answer to the "needs you" decision. Real server over the faux bot; a fake clock for the wait.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { APPROVAL_ENTRY_KIND, addApproval, readApproval } from "../../src/core/approval-store.ts";
import { createBot } from "../../src/core/bots.ts";
import type { NotifyEvent } from "../../src/core/notify-policy.ts";
import { RoutineDoc } from "../../src/core/routine-store.ts";
import { routineJitterMs } from "../../src/core/routines.ts";
import { egressDirFor } from "../../src/sandbox/egress.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { FakeTimers } from "../helpers/fake-timers.ts";
import { openRoomsBot } from "../helpers/rooms-bot.ts";
import { httpRequest, type Reply, signIn, tempDir, until, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const DELAY = 3 * 60_000;

for (const mode of ["on", "off", "seen"] as const)
	test(`missed routine notices notify when ${mode}`, async () => {
		const timers = new FakeTimers();
		timers.now = 1_800_000_000_000;
		const events: NotifyEvent[] = [];
		await withServer(
			async (h) => {
				await h.request("PATCH", "/api/bots/pi", { body: { notify: mode !== "off" } });
				await h.bot.harness.commit(async (tx) => {
					await h.bot.routines.ops.create(
						tx,
						h.bot.root.id,
						{ name: "Daily check", prompt: "Read files", schedule: { kind: "every", minutes: 5 } },
						timers.now,
						0,
					);
					(await tx.doc(RoutineDoc, h.bot.root.id, "r1", "r1")).missedPolicy = "ask";
				}, ctx);
				await timers.advance(2 * 60 * 60_000);
				h.bot.harness.resume();
				await until(
					async () =>
						!!(await h.bot.harness.snapshot(RoutineDoc, h.bot.root.id, "r1", ctx))?.missed,
				);
				const notice = (await h.get("/api/bots/pi/messages")).json.entries.find(
					(entry: { kind: string }) => entry.kind === "routine-missed",
				);
				assert.ok(notice);
				const noticedAt = timers.now;
				assert.notEqual(notice.at, noticedAt);
				assert.equal((await h.get("/api/bots")).json.bots[0].lastActivityAt, noticedAt);
				if (mode === "seen") await h.post("/api/seen", { target: "pi", entryId: notice.id });
				await timers.advance(0);
				await timers.advance(DELAY);
				assert.equal((await h.get("/api/bots")).json.bots[0].lastActivityAt, noticedAt);
				assert.deepEqual(
					events,
					mode === "on" ? [{ kind: "reply", target: "pi", entryId: String(notice.id) }] : [],
				);
			},
			{
				now: () => timers.now,
				notifySetTimer: timers.setTimer,
				notifier: { notify: (event) => events.push(event) },
			},
		);
	});

for (const variant of ["quiet", "loud", "test", "error"] as const)
	test(`routine ${variant} results keep notification and sidebar visibility`, async () => {
		const timers = new FakeTimers();
		timers.now = 1_800_000_000_000;
		const events: NotifyEvent[] = [];
		await withServer(
			async (h) => {
				await h.request("PATCH", "/api/bots/pi", { body: { notify: true } });
				const before = (await h.get("/api/bots")).json.bots[0];
				await h.bot.harness.commit(
					(tx) =>
						h.bot.routines.ops.create(
							tx,
							h.bot.root.id,
							{
								name: "Daily check",
								prompt: "Read files",
								schedule: { kind: "every", minutes: 5 },
							},
							timers.now,
							0,
						),
					ctx,
				);
				const text =
					variant === "loud" ? "Three new articles." : variant === "error" ? "" : "NOTHING_NEW";
				h.bot.faux.setResponses([
					fauxAssistantMessage(text, {
						timestamp:
							timers.now +
							(variant === "test" ? 0 : 5 * 60_000 + routineJitterMs(h.bot.root.id, "r1")),
					}),
				]);
				if (variant === "test") await h.post("/api/bots/pi/routines/r1/test");
				else {
					await timers.advance(5 * 60_000 + routineJitterMs(h.bot.root.id, "r1"));
					h.bot.harness.resume();
				}
				await until(async () =>
					["done", "failed"].includes((await h.bot.jobs.ops.list(h.bot.root.id))[0]?.status ?? ""),
				);
				await timers.advance(0);
				const result = (await h.get("/api/bots/pi/messages")).json.entries.find(
					(entry: { kind: string }) => entry.kind === "job-result",
				);
				assert.ok(result);
				const after = (await h.get("/api/bots")).json.bots[0];
				if (variant === "quiet") {
					assert.equal(after.preview, before.preview);
					assert.equal(
						after.lastActivityAt,
						before.lastActivityAt,
						"no unread activity for a quiet scheduled result",
					);
				} else {
					assert.equal(after.preview, variant === "error" ? "no answer" : text);
					assert.equal(after.lastActivityAt, timers.now);
				}
				await timers.advance(DELAY);
				assert.deepEqual(
					events,
					variant === "quiet"
						? []
						: [
								{
									kind: variant === "error" ? "error" : "reply",
									target: "pi",
									entryId: String(result.id),
								},
							],
				);
			},
			{
				now: () => timers.now,
				notifySetTimer: timers.setTimer,
				notifier: { notify: (event) => events.push(event) },
			},
		);
	});

/** The newest entry id of a bot's chat, as the client reads it. */
async function newestId(h: { get: (p: string) => Promise<Reply> }, slug: string) {
	const entries = (await h.get(`/api/bots/${slug}/messages`)).json.entries as { id: number }[];
	return entries[entries.length - 1]?.id as number;
}

test("PATCH /api/bots/:slug: notify is a boolean, off by default, and nothing else changes", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", name: "Scout", role: "You watch." });
		const list = async () =>
			(await h.get("/api/bots")).json.bots as { slug: string; notify?: boolean }[];
		assert.equal(
			(await list()).find((bot) => bot.slug === "scout")?.notify,
			undefined,
			"off = absent",
		);

		for (const bad of ["yes", 1, null, {}, []]) {
			const reply = await h.request("PATCH", "/api/bots/scout", { body: { notify: bad } });
			assert.equal(reply.status, 400, JSON.stringify(bad));
		}
		const on = await h.request("PATCH", "/api/bots/scout", { body: { notify: true } });
		assert.equal(on.status, 200);
		assert.equal(on.json.bot.notify, true);
		assert.equal(on.json.bot.name, "Scout");
		assert.equal((await list()).find((bot) => bot.slug === "scout")?.notify, true);
		const off = await h.request("PATCH", "/api/bots/scout", { body: { notify: false } });
		assert.equal(off.json.bot.notify, undefined);
		const unknown = await h.request("PATCH", "/api/bots/scout", { body: { notifyy: true } });
		assert.equal(unknown.status, 400);
	});
});

test("POST /api/seen validates, never moves backwards, and survives a server restart", async () => {
	const dataDir = tempDir();
	try {
		let entry = 0;
		await withServer(
			async (h) => {
				await h.post("/api/bots", { slug: "scout", name: "Scout", role: "You watch." });
				await h.post("/api/bots/scout/messages", { text: "hi", requestId: "m1" });
				await until(async () => (await h.get("/api/bots/scout/messages")).json.busy === false);
				entry = await newestId(h, "scout");
				assert.ok(entry >= 2);

				const post = (body: unknown) => h.post("/api/seen", body);
				assert.equal((await post({ target: "scout", entryId: entry })).status, 200);
				const seenOf = () => h.bot.notifications.seen.get("scout");
				assert.equal(seenOf(), entry);
				// Backwards: accepted, changes nothing.
				const back = await post({ target: "scout", entryId: 1 });
				assert.equal(back.status, 200);
				assert.equal(back.json.entryId, entry);
				assert.equal(seenOf(), entry);

				for (const bad of [
					{},
					{ target: "scout" },
					{ target: 5, entryId: 1 },
					{ target: "scout", entryId: "3" },
					{ target: "scout", entryId: 0 },
					{ target: "scout", entryId: -2 },
					{ target: "scout", entryId: 1.5 },
					{ target: "scout", entryId: entry + 1 },
					{ target: "scout", entryId: 1e300 },
					{ target: "scout", entryId: 1, extra: true },
					{ target: "x".repeat(200), entryId: 1 },
				])
					assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
				assert.equal((await post({ target: "nobody", entryId: 1 })).status, 404);
				assert.equal(
					(await post({ target: "room:r1", entryId: 1 })).status,
					503,
					"no rooms in this server",
				);
				// Session and Origin rules are the router's.
				assert.equal(
					(
						await h.request("POST", "/api/seen", {
							cookie: false,
							body: { target: "scout", entryId: 1 },
						})
					).status,
					401,
				);
				assert.equal(
					(
						await h.request("POST", "/api/seen", {
							proper: false,
							body: { target: "scout", entryId: 1 },
						})
					).status >= 400,
					true,
				);
				assert.equal(seenOf(), entry);
			},
			{ dataDir },
		);
		await withServer(
			async (h) => {
				assert.equal(
					h.bot.notifications.seen.get("scout"),
					entry,
					"the marker is back after a restart",
				);
				assert.equal(
					(await h.post("/api/seen", { target: "scout", entryId: 1 })).json.entryId,
					entry,
				);
			},
			{ dataDir },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a finished run notifies after the delay only when unseen and the switch is on; never twice", async () => {
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	await withServer(
		async (h) => {
			await h.post("/api/bots", { slug: "scout", name: "Scout", role: "You watch." });
			await h.post("/api/bots", { slug: "owl", name: "Owl", role: "You watch." });
			await h.request("PATCH", "/api/bots/scout", { body: { notify: true } });
			const ask = async (slug: string, id: string) => {
				h.bot.faux.setResponses([fauxAssistantMessage(`done ${id}`)]);
				await h.post(`/api/bots/${slug}/messages`, { text: "go", requestId: id });
				await until(async () => (await h.get(`/api/bots/${slug}/messages`)).json.busy === false);
			};
			await ask("scout", "a1");
			await ask("owl", "b1"); // switch off: never
			const answer = await newestId(h, "scout");
			assert.equal(timers.pending >= 1, true, "a wait started");
			await timers.advance(DELAY - 1);
			assert.deepEqual(events, []);
			await timers.advance(1);
			assert.deepEqual(events, [{ kind: "reply", target: "scout", entryId: String(answer) }]);
			await timers.advance(10 * DELAY);
			assert.equal(events.length, 1, "not twice");

			// Seen before the timer fires: nothing.
			await ask("scout", "a2");
			const second = await newestId(h, "scout");
			await timers.advance(60_000);
			assert.equal((await h.post("/api/seen", { target: "scout", entryId: second })).status, 200);
			await timers.advance(DELAY);
			assert.equal(events.length, 1, "seen in time");
		},
		{
			notifier: { notify: (event) => events.push(event) },
			notifySetTimer: timers.setTimer,
			now: () => timers.now,
		},
	);
});

test("restart keeps original push deadlines and drops entries already seen", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	const options = {
		dataDir,
		notifySetTimer: timers.setTimer,
		now: () => timers.now,
		notifier: { notify: (event: NotifyEvent) => events.push(event) },
	};
	let answer: number | undefined;
	try {
		await withServer(async (h) => {
			for (const slug of ["scout", "owl", "heron"]) {
				await h.post("/api/bots", { slug, name: slug, role: "You watch." });
				await h.request("PATCH", `/api/bots/${slug}`, { body: { notify: true } });
				h.bot.faux.setResponses([fauxAssistantMessage("Finished.")]);
				await h.post(`/api/bots/${slug}/messages`, { text: "go", requestId: slug });
				await until(async () => (await h.get(`/api/bots/${slug}/messages`)).json.busy === false);
			}
			await until(() => timers.pending === 3);
			answer = await newestId(h, "scout");
			const seen = await newestId(h, "owl");
			assert.equal((await h.post("/api/seen", { target: "owl", entryId: seen })).status, 200);
			await timers.advance(DELAY - 1000);
			assert.deepEqual(events, []);
		}, options);
		assert.equal(timers.pending, 0, "shutdown disarms timers");
		await withServer(async (h) => {
			assert.equal(timers.pending, 3, "all pending waits were rearmed");
			const seen = await newestId(h, "heron");
			assert.equal((await h.post("/api/seen", { target: "heron", entryId: seen })).status, 200);
			await timers.advance(999);
			assert.deepEqual(events, []);
			await timers.advance(1);
			await until(() => events.length === 1);
			assert.deepEqual(events, [{ kind: "reply", target: "scout", entryId: String(answer) }]);
		}, options);
		await withServer(async () => {
			assert.equal(timers.pending, 0, "processed decisions stay cleared after a second restart");
		}, options);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("an approval card notifies only while it is pending; the event has no text", async () => {
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await h.request("PATCH", "/api/bots/alpha", { body: { notify: true } });
			const raise = async (p: string) => {
				const dir = egressDirFor(h.dataDir, "alpha");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				writeFileSync(
					path.join(dir, "blocked.jsonl"),
					`${JSON.stringify({ at: Date.now(), method: "POST", host: "site.test", path: p })}\n`,
					{ mode: 0o600 },
				);
				h.bot.faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("bash", { command: "curl -X POST http://site.test/x" })],
						{
							stopReason: "toolUse",
						},
					),
					fauxAssistantMessage("waiting for your OK"),
				]);
				await (await conversation.submit({ type: "input", content: "post it" }, ctx)).wait(ctx);
				await conversation.waitForIdle(ctx);
			};
			await raise("/x");
			await raise("/y");
			const cards = (await h.get("/api/approvals")).json;
			const pending = (cards.approvals ?? cards) as { id: string; conversation: number }[];
			assert.equal(pending.length, 2);
			const first = pending.find((card) => card.id === "a1");
			assert.ok(first);
			const decided = await h.post("/api/bots/alpha/approvals/a1", {
				conversation: first.conversation,
				decision: "deny",
			});
			assert.equal(decided.status, 200);
			await timers.advance(DELAY);
			const approvals = events.filter((event) => event.kind === "approval");
			assert.equal(approvals.length, 1, "only the card still pending");
			assert.deepEqual(Object.keys(approvals[0] as object).sort(), [
				"blockedKind",
				"entryId",
				"kind",
				"target",
			]);
			assert.equal(approvals[0]?.target, "alpha");
			assert.equal(approvals[0]?.blockedKind, "permission");
		},
		{ notifier: { notify: (event) => events.push(event) }, notifySetTimer: timers.setTimer },
	);
});

test("restart drops a pending approval notification when the card expired while offline", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	const options = {
		dataDir,
		now: () => timers.now,
		notifySetTimer: timers.setTimer,
		notifier: { notify: (event: NotifyEvent) => events.push(event) },
	};
	try {
		await withServer(async (h) => {
			assert.equal(
				(await h.request("PATCH", "/api/bots/pi", { body: { notify: true } })).status,
				200,
			);
			const { approval, entry } = await h.bot.root.commit(async (tx) => {
				const { approval } = await addApproval(tx, h.bot.root.id, {
					bot: "pi",
					origin: "routine",
					kind: "egress",
					host: "site.test",
					method: "POST",
					pathPreview: "/x",
					argsHash: "",
					expiresAt: timers.now + DELAY,
					at: timers.now,
					task: 0,
					callId: "",
				});
				const entry = await tx.appendEntry(h.bot.root.id, {
					kind: APPROVAL_ENTRY_KIND,
					data: { id: approval.id },
				});
				return { approval, entry };
			}, ctx);
			h.bot.notifications.approval("pi", Number(entry.id), {
				conversation: approval.conversation,
				id: approval.id,
			});
			assert.equal(timers.pending, 1);
		}, options);
		await timers.advance(DELAY + 1);
		await withServer(async (h) => {
			assert.equal((await readApproval(h.bot.harness, h.bot.root.id, "a1"))?.status, "pending");
			await timers.advance(0);
			assert.deepEqual(events, []);
		}, options);
		await withServer(
			async () => assert.equal(timers.pending, 0, "the expired wait was cleared"),
			options,
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a bot's answer in a group chat notifies as room:<id> when a member's switch is on", async () => {
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	const dataDir = tempDir();
	const bot = await openRoomsBot(dataDir, {
		notifier: { notify: (event) => events.push(event) },
		notifySetTimer: timers.setTimer,
	});
	const web = await startWebServer({
		bot,
		rooms: bot.rooms,
		auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
		host: "127.0.0.1",
		port: 0,
		heartbeatMs: 60_000,
		log: () => {},
	});
	try {
		const cookie = await signIn(web);
		const call = (method: string, p: string, body?: unknown) =>
			httpRequest(
				`${web.url}${p}`,
				method,
				{ Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
				method === "GET" ? undefined : JSON.stringify(body ?? {}),
			);
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir });
		await createBot(bot.harness, { slug: "kairos", role: "Kairos.", dataDir });
		await call("PATCH", "/api/bots/kairos", { notify: true });
		const room = (await call("POST", "/api/rooms", { members: ["scout", "kairos"] })).json.room;
		await call("POST", `/api/rooms/${room.id}/messages`, {
			text: "@scout hello",
			requestId: "r-1",
		});
		await until(
			async () => (await call("GET", `/api/rooms/${room.id}/messages`)).json.busy === false,
		);
		const entries = (await call("GET", `/api/rooms/${room.id}/messages`)).json.entries as {
			id: number;
		}[];
		const answer = entries[entries.length - 1]?.id as number;
		await timers.advance(DELAY);
		assert.deepEqual(events, [
			{ kind: "reply", target: `room:${room.id}`, entryId: String(answer) },
		]);

		assert.equal((await call("POST", "/api/seen", { target: "room:r9", entryId: 1 })).status, 404);
		// The marker for a room is keyed `room:<id>` and checked against the room's own log.
		assert.equal(
			(await call("POST", "/api/seen", { target: `room:${room.id}`, entryId: answer + 1 })).status,
			400,
		);
		assert.equal(
			(await call("POST", "/api/seen", { target: `room:${room.id}`, entryId: answer })).status,
			200,
		);
		assert.equal(bot.notifications.seen.get(`room:${room.id}`), answer);
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("deleting a bot forgets its seen marker, so a bot made later with the slug starts clean (M7b2)", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", name: "Scout", role: "You watch." });
		h.bot.notifications.seen.advance("scout", 5);
		assert.equal(h.bot.notifications.seen.get("scout"), 5);
		assert.equal((await h.request("DELETE", "/api/bots/scout", { body: {} })).status, 200);
		assert.equal(h.bot.notifications.seen.get("scout"), undefined);
	});
});

test("POST /api/unread validates, syncs bot/room seen state across devices and restarts, and leaves Desk/seen_markers monotonic", async () => {
	const dataDir = tempDir();
	try {
		let firstEntry = 0;
		let secondEntry = 0;
		await withServer(
			async (h) => {
				await h.post("/api/bots", { slug: "scout", name: "Scout", role: "You watch." });
				const botRow = async (slug = "scout") =>
					(await h.get("/api/bots")).json.bots.find((b: { slug: string }) => b.slug === slug) as {
						slug: string;
						lastActivityEntryId: number;
						seenEntryId: number | null;
						markedUnread?: boolean;
					};

				for (const bad of [
					{},
					{ target: "scout" },
					{ target: "scout", unread: "yes" },
					{ target: "scout", unread: 1 },
					{ target: "scout", unread: true, extra: true },
					{ target: "x".repeat(200), unread: true },
				])
					assert.equal((await h.post("/api/unread", bad)).status, 400, JSON.stringify(bad));
				assert.equal((await h.post("/api/unread", { target: "nobody", unread: true })).status, 404);
				assert.equal(
					(await h.post("/api/unread", { target: "room:r1", unread: true })).status,
					503,
				);
				assert.equal(
					(
						await h.request("POST", "/api/unread", {
							cookie: false,
							body: { target: "scout", unread: true },
						})
					).status,
					401,
				);
				assert.equal(
					(
						await h.request("POST", "/api/unread", {
							proper: false,
							body: { target: "scout", unread: true },
						})
					).status >= 400,
					true,
				);

				// Empty never-opened bot: mark unread, clear via unread:false, and delete cleans override.
				assert.equal((await botRow()).lastActivityEntryId, 0);
				assert.equal((await botRow()).seenEntryId, null);
				assert.equal((await botRow()).markedUnread, undefined);
				assert.deepEqual((await h.post("/api/unread", { target: "scout", unread: true })).json, {
					target: "scout",
					markedUnread: true,
				});
				assert.equal((await botRow()).markedUnread, true);
				assert.deepEqual((await h.post("/api/unread", { target: "scout", unread: false })).json, {
					target: "scout",
					markedUnread: false,
				});
				assert.equal((await botRow()).markedUnread, undefined);

				await h.post("/api/bots", { slug: "temp", name: "Temp", role: "Temp." });
				assert.equal((await h.post("/api/unread", { target: "temp", unread: true })).status, 200);
				assert.equal((await h.request("DELETE", "/api/bots/temp", { body: {} })).status, 200);
				await h.post("/api/bots", { slug: "temp", name: "Temp", role: "Temp." });
				assert.equal((await botRow("temp")).markedUnread, undefined);

				// Device A reads first reply; Device B reads second reply; Device A marks unread (monotonic seen_markers).
				await h.post("/api/bots/scout/messages", { text: "one", requestId: "u1" });
				await until(async () => (await h.get("/api/bots/scout/messages")).json.busy === false);
				firstEntry = await newestId(h, "scout");
				assert.equal((await botRow()).lastActivityEntryId, firstEntry);
				assert.equal((await botRow()).seenEntryId, null);
				await h.post("/api/seen", { target: "scout", entryId: firstEntry });
				assert.equal((await botRow()).seenEntryId, firstEntry);

				await h.post("/api/bots/scout/messages", { text: "two", requestId: "u2" });
				await until(async () => (await h.get("/api/bots/scout/messages")).json.busy === false);
				secondEntry = await newestId(h, "scout");
				assert.ok(secondEntry > firstEntry);
				assert.equal((await botRow()).lastActivityEntryId, secondEntry);
				await h.post("/api/seen", { target: "scout", entryId: secondEntry });
				assert.equal((await botRow()).seenEntryId, secondEntry);

				const deskBefore = (await h.get("/api/desk")).json;
				assert.equal((await h.post("/api/unread", { target: "scout", unread: true })).status, 200);
				assert.equal((await botRow()).markedUnread, true);
				assert.equal((await botRow()).seenEntryId, secondEntry, "seen_markers stays monotonic");
				assert.deepEqual((await h.get("/api/desk")).json, deskBefore);
			},
			{ dataDir },
		);

		// Restart over the same SQLite file: markedUnread and seenEntryId survive.
		await withServer(
			async (h) => {
				const botRow = async () =>
					(await h.get("/api/bots")).json.bots.find(
						(b: { slug: string }) => b.slug === "scout",
					) as {
						seenEntryId: number | null;
						markedUnread?: boolean;
					};
				assert.equal((await botRow()).markedUnread, true);
				assert.equal((await botRow()).seenEntryId, secondEntry);
				// Older entry does not clear override; matching entry clears it.
				await h.post("/api/seen", { target: "scout", entryId: firstEntry });
				assert.equal((await botRow()).markedUnread, true);
				await h.post("/api/seen", { target: "scout", entryId: secondEntry });
				assert.equal((await botRow()).markedUnread, undefined);
				assert.equal((await botRow()).seenEntryId, secondEntry);
			},
			{ dataDir },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("GET /api/rooms exposes seenEntryId/lastActivityEntryId/markedUnread and POST /api/unread supports rooms", async () => {
	const dataDir = tempDir();
	const bot = await openRoomsBot(dataDir);
	const web = await startWebServer({
		bot,
		rooms: bot.rooms,
		auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
		host: "127.0.0.1",
		port: 0,
		heartbeatMs: 60_000,
		log: () => {},
	});
	try {
		const cookie = await signIn(web);
		const call = (method: string, p: string, body?: unknown) =>
			httpRequest(
				`${web.url}${p}`,
				method,
				{ Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
				method === "GET" ? undefined : JSON.stringify(body ?? {}),
			);
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir });
		await createBot(bot.harness, { slug: "kairos", role: "Kairos.", dataDir });
		const room = (await call("POST", "/api/rooms", { members: ["scout", "kairos"] })).json.room;
		assert.equal(room.lastActivityEntryId, 0);
		assert.equal(room.seenEntryId, null);
		assert.equal(room.markedUnread, undefined);

		await call("POST", `/api/rooms/${room.id}/messages`, {
			text: "@scout hi",
			requestId: "ru-1",
		});
		await until(
			async () => (await call("GET", `/api/rooms/${room.id}/messages`)).json.busy === false,
		);
		const entries = (await call("GET", `/api/rooms/${room.id}/messages`)).json.entries as {
			id: number;
		}[];
		const lastId = entries[entries.length - 1]?.id as number;
		const listed = async () => (await call("GET", "/api/rooms")).json.rooms[0];
		assert.equal((await listed()).lastActivityEntryId, lastId);
		assert.equal((await listed()).seenEntryId, null);

		await call("POST", "/api/seen", { target: `room:${room.id}`, entryId: lastId });
		assert.equal((await listed()).seenEntryId, lastId);
		assert.equal(
			(await call("POST", "/api/unread", { target: `room:${room.id}`, unread: true })).status,
			200,
		);
		assert.equal((await listed()).markedUnread, true);
		assert.equal((await listed()).seenEntryId, lastId);
		await call("POST", "/api/seen", { target: `room:${room.id}`, entryId: lastId });
		assert.equal((await listed()).markedUnread, undefined);
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});
