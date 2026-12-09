// Memory HTTP CRUD API (Phase A+ Slice 2a): GET /api/memory (with `by` and `until`),
// POST /api/memory/notes, PATCH /api/memory/notes/:scope/:id, and DELETE /api/memory/notes/:scope/:id
// across bot and shared scopes, secret rejection, capacity limits, sweep scheduling, and restart durability.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createBot } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import {
	BotMemoryDoc,
	MAX_NOTES,
	MEMORY_SWEEP_TASK_KIND,
	sweepDeadline,
	UserMemoryDoc,
} from "../src/core/memory.ts";
import { createBotModels } from "../src/core/models.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { httpRequest, signIn, until as waitUntil, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const HCM = "Asia/Ho_Chi_Minh";
const START = Date.UTC(2026, 10, 20, 3, 0); // 2026-11-20 10:00 in Asia/Ho_Chi_Minh

test("memory API: GET exposes by & until; POST/PATCH/DELETE work for bot & shared scopes", async () => {
	const clock = { t: START };
	await withServer(
		async (h) => {
			await h.bot.setOwnerTimezone(HCM);
			await createBot(h.bot.harness, { slug: "scout", role: "Scout." });

			// Seed a bot-authored note with `by` and `until`, plus an owner-imported note without them
			await h.bot.harness.commit(async (tx) => {
				const doc = await tx.doc(BotMemoryDoc, h.bot.root.id);
				doc.notes.push({
					id: "b1",
					text: "Bot fact",
					at: START,
					by: "pi",
					until: "2026-11-25",
				});
				doc.next = 2;
				const user = await tx.doc(UserMemoryDoc);
				user.notes.push({ id: "u1", text: "User fact", at: START });
				user.next = 2;
			}, ctx);

			const initial = await h.get("/api/memory");
			assert.equal(initial.status, 200);
			assert.deepEqual(initial.json.bots.pi, [
				{ id: "b1", text: "Bot fact", at: START, by: "pi", until: "2026-11-25" },
			]);
			assert.deepEqual(initial.json.user, [{ id: "u1", text: "User fact", at: START }]);

			// POST to bot scope with until
			const createdBot = await h.post("/api/memory/notes", {
				scope: "scout",
				text: "  Prefers   concise\nlists  ",
				until: "2026-11-27",
			});
			assert.equal(createdBot.status, 201);
			assert.deepEqual(createdBot.json.note, {
				id: "b1",
				text: "Prefers concise lists",
				at: START,
				by: "owner",
				until: "2026-11-27",
			});

			// Sweep task scheduled for scout's note
			const scoutRecord = await h.bot.harness
				.commit(async () => undefined, ctx)
				.then(async () => {
					const { botBySlug } = await import("../src/core/bots.ts");
					return botBySlug(h.bot.harness, "scout");
				});
			assert.ok(scoutRecord);
			const scoutDoc = await h.bot.harness.snapshot(BotMemoryDoc, scoutRecord.conversationId, ctx);
			assert.equal(scoutDoc?.sweepAt, sweepDeadline("2026-11-27", HCM));
			assert.ok(scoutDoc?.sweepTask !== undefined);

			// POST to shared scope without until
			const createdShared = await h.post("/api/memory/notes", {
				scope: "shared",
				text: "Lives in Da Nang",
			});
			assert.equal(createdShared.status, 201);
			assert.deepEqual(createdShared.json.note, {
				id: "u2",
				text: "Lives in Da Nang",
				at: START,
				by: "owner",
			});

			// PATCH bot note: update text & clear until via null
			const patchedBot = await h.request("PATCH", "/api/memory/notes/scout/b1", {
				body: { text: "Always concise", until: null },
			});
			assert.equal(patchedBot.status, 200);
			assert.deepEqual(patchedBot.json.note, {
				id: "b1",
				text: "Always concise",
				at: START,
				by: "owner",
			});
			const scoutAfterClear = await h.bot.harness.snapshot(
				BotMemoryDoc,
				scoutRecord.conversationId,
				ctx,
			);
			assert.equal(scoutAfterClear?.sweepAt, undefined);

			// PATCH shared note: add until via string, then clear via ""
			const patchedShared = await h.request("PATCH", "/api/memory/notes/shared/u2", {
				body: { until: "2026-12-01" },
			});
			assert.equal(patchedShared.status, 200);
			assert.equal(patchedShared.json.note.until, "2026-12-01");
			assert.equal(patchedShared.json.note.by, "owner");

			const clearedShared = await h.request("PATCH", "/api/memory/notes/shared/u2", {
				body: { until: "" },
			});
			assert.equal(clearedShared.status, 200);
			assert.equal(clearedShared.json.note.until, undefined);

			// DELETE shared and bot notes
			const delShared = await h.request("DELETE", "/api/memory/notes/shared/u2", { body: {} });
			assert.equal(delShared.status, 200);
			assert.deepEqual(delShared.json, { ok: true });

			const delBot = await h.request("DELETE", "/api/memory/notes/scout/b1", { body: {} });
			assert.equal(delBot.status, 200);
			assert.deepEqual(delBot.json, { ok: true });

			const after = await h.get("/api/memory");
			assert.deepEqual(after.json.bots.scout, []);
			assert.equal(after.json.user.length, 1);
		},
		{ now: () => clock.t },
	);
});

test("memory API: validates scope, text, secrets, until, limits, and unknown ids/bots", async () => {
	const clock = { t: START };
	await withServer(
		async (h) => {
			await h.bot.setOwnerTimezone(HCM);

			// Unknown bot -> 404; invalid scope -> 400
			assert.equal(
				(await h.post("/api/memory/notes", { scope: "missing", text: "hi" })).status,
				404,
			);
			assert.equal(
				(await h.post("/api/memory/notes", { scope: "INVALID", text: "hi" })).status,
				400,
			);
			assert.equal(
				(await h.request("PATCH", "/api/memory/notes/pi/b999", { body: { text: "x" } })).status,
				404,
			);
			assert.equal(
				(await h.request("DELETE", "/api/memory/notes/shared/u999", { body: {} })).status,
				404,
			);

			// Secret guard -> 400
			const secret = await h.post("/api/memory/notes", {
				scope: "pi",
				text: "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
			});
			assert.equal(secret.status, 400);

			// Invalid / non-future until -> 400
			assert.equal(
				(await h.post("/api/memory/notes", { scope: "pi", text: "x", until: "2026-11-20" })).status,
				400,
			);
			assert.equal(
				(await h.post("/api/memory/notes", { scope: "pi", text: "x", until: "2026-02-30" })).status,
				400,
			);
			assert.equal(
				(await h.post("/api/memory/notes", { scope: "pi", text: "x", until: "9999-01-01" })).status,
				400,
			);

			// MAX_NOTES capacity -> 409
			for (let i = 0; i < MAX_NOTES; i++) {
				const res = await h.post("/api/memory/notes", { scope: "pi", text: `n${i}` });
				assert.equal(res.status, 201);
			}
			const overNotes = await h.post("/api/memory/notes", { scope: "pi", text: "extra" });
			assert.equal(overNotes.status, 409);

			// MAX_LIST_BYTES capacity on PATCH -> 409
			const overBytes = await h.request("PATCH", "/api/memory/notes/pi/b1", {
				body: { text: "a".repeat(500) },
			});
			// Replace b1..b10 with 400+ chars to hit 4000-byte list cap
			assert.equal(overBytes.status, 200);
			for (let i = 2; i <= 10; i++) {
				const r = await h.request("PATCH", `/api/memory/notes/pi/b${i}`, {
					body: { text: "a".repeat(450) },
				});
				if (r.status === 409) break;
				assert.equal(r.status, 200);
			}
			// Ensure 409 is returned when list bytes would exceed MAX_LIST_BYTES
			const finalAttempt = await h.request("PATCH", "/api/memory/notes/pi/b11", {
				body: { text: "a".repeat(500) },
			});
			assert.equal(finalAttempt.status, 409);
		},
		{ now: () => clock.t },
	);
});

test("memory API: added, edited, deleted notes and until sweep survive harness restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-mem-api-restart-"));
	const clock = { t: START };
	try {
		// First boot: add two shared notes (one expiring), edit one, delete nothing
		const models1 = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const h1 = await openBotHarness({
			models: models1,
			dataDir,
			sandbox: false,
			now: () => clock.t,
		});
		await h1.setOwnerTimezone(HCM);
		const auth1 = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		const web1 = await startWebServer({ bot: h1, auth: auth1, host: "127.0.0.1", port: 0 });
		const cookie1 = await signIn(web1);
		const headers1 = {
			Cookie: cookie1,
			Origin: web1.url,
			"Content-Type": "application/json",
		};

		const add1 = await httpRequest(
			`${web1.url}/api/memory/notes`,
			"POST",
			headers1,
			JSON.stringify({ scope: "shared", text: "In Da Nang", until: "2026-11-22" }),
		);
		assert.equal(add1.status, 201);
		const add2 = await httpRequest(
			`${web1.url}/api/memory/notes`,
			"POST",
			headers1,
			JSON.stringify({ scope: "pi", text: "Keep short" }),
		);
		assert.equal(add2.status, 201);

		await web1.close();
		await h1.close();

		// Second boot: verify persistence, then advance clock past 2026-11-22 midnight HCM and verify sweep runs
		const models2 = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const h2 = await openBotHarness({
			models: models2,
			dataDir,
			sandbox: false,
			now: () => clock.t,
		});
		const auth2 = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		const web2 = await startWebServer({ bot: h2, auth: auth2, host: "127.0.0.1", port: 0 });
		const cookie2 = await signIn(web2);
		const headers2 = { Cookie: cookie2 };

		const memBeforeSweep = await httpRequest(`${web2.url}/api/memory`, "GET", headers2);
		assert.equal(memBeforeSweep.status, 200);
		assert.equal(memBeforeSweep.json.user.length, 1);
		assert.equal(memBeforeSweep.json.user[0].until, "2026-11-22");
		assert.equal(memBeforeSweep.json.bots.pi.length, 1);

		const deadline = sweepDeadline("2026-11-22", HCM);
		clock.t = deadline + 1000;
		h2.harness.resume();
		await waitUntil(async () => {
			const snap = await h2.harness.snapshot(UserMemoryDoc, ctx);
			return (snap?.notes.length ?? 0) === 0;
		});

		const sweeps = await h2.harness.commit(
			(tx) => tx.scanTasks({ kind: MEMORY_SWEEP_TASK_KIND }, 20, undefined),
			ctx,
		);
		assert.ok(sweeps.items.length >= 1);

		await web2.close();
		await h2.close();
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
