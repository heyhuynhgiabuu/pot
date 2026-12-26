// Integration & SQLite restart tests for OwnerDoc.routinesPaused global kill switch (PR 2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createBot } from "../src/core/bots.ts";
import {
	getRoutinesPaused,
	listRoutines,
	RoutineDoc,
	readRoutine,
} from "../src/core/routine-store.ts";
import { ALL_ROUTINES_PAUSED } from "../src/core/routines.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function tempDir(prefix: string) {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("OwnerDoc.routinesPaused pauses all bots cleanly, survives SQLite restart, blocks timezone/create/resume/test/missed-run, and restores only enabled routines", async () => {
	const dir = tempDir("routine-kill-switch-");
	let now = Date.UTC(2026, 11, 26, 8, 0, 0);
	let bot = await openFauxBot(dir, { now: () => now });
	try {
		const { bot: beta } = await createBot(bot.harness, { name: "Beta", role: "Helper" });

		// Create 2 routines on pi (one enabled, one individually paused) and 1 on beta.
		await bot.harness.commit(async (tx) => {
			await bot.routines.ops.create(
				tx,
				bot.root.id,
				{ name: "Morning", prompt: "say hi", schedule: { kind: "daily", time: "09:00" } },
				now,
				0,
			);
			await bot.routines.ops.create(
				tx,
				bot.root.id,
				{ name: "Paused one", prompt: "stay off", schedule: { kind: "daily", time: "10:00" } },
				now,
				0,
			);
			await bot.routines.ops.pause(tx, bot.root.id, "r2");
			await bot.routines.ops.create(
				tx,
				beta.conversationId,
				{ name: "Beta daily", prompt: "ping", schedule: { kind: "daily", time: "11:00" } },
				now,
				0,
			);
		}, ctx);

		assert.ok((await readRoutine(bot.harness, bot.root.id, "r1"))?.pending !== null);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r2"))?.enabled, false);
		assert.ok((await readRoutine(bot.harness, beta.conversationId, "r1"))?.pending !== null);

		// 1. Pause all routines globally: pending cleared, individual `enabled` preserved.
		const paused = await bot.pauseAllRoutines("travel");
		assert.equal(paused.at, now);
		assert.equal(paused.reason, "travel");
		assert.deepEqual(await getRoutinesPaused(bot.harness), paused);

		// Idempotent second call returns existing state.
		now += 5_000;
		assert.deepEqual(await bot.pauseAllRoutines("ignored"), paused);

		const r1After = await readRoutine(bot.harness, bot.root.id, "r1");
		const r2After = await readRoutine(bot.harness, bot.root.id, "r2");
		const betaR1After = await readRoutine(bot.harness, beta.conversationId, "r1");
		assert.equal(r1After?.enabled, true);
		assert.equal(r1After?.pending, null);
		assert.equal(r2After?.enabled, false);
		assert.equal(betaR1After?.enabled, true);
		assert.equal(betaR1After?.pending, null);

		// 2. Restart over the same SQLite file: revive() creates 0 tasks and records 0 skipped runs.
		await bot.close();
		now += 60_000;
		bot = await openFauxBot(dir, { now: () => now });
		assert.deepEqual(await getRoutinesPaused(bot.harness), paused);
		assert.equal(await bot.routines.revive(), 0);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r1"))?.pending, null);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r1"))?.lastRuns.length, 0);

		// 3. setOwnerTimezone while paused updates timezone without scheduling any tasks.
		const savedZone = await bot.setOwnerTimezone("Asia/Ho_Chi_Minh");
		assert.equal(savedZone, "Asia/Ho_Chi_Minh");
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r1"))?.pending, null);
		assert.equal((await readRoutine(bot.harness, beta.conversationId, "r1"))?.pending, null);

		// 4. ops.create, ops.update, ops.resume stay dormant (`pending === null`), ops.test refuses.
		const createRes = await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{
						name: "Created while paused",
						prompt: "later",
						schedule: { kind: "daily", time: "12:00" },
					},
					now,
					0,
				),
			ctx,
		);
		assert.match(createRes.text, /paused/i);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r3"))?.enabled, true);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r3"))?.pending, null);

		await bot.harness.commit(
			(tx) =>
				bot.routines.ops.update(
					tx,
					bot.root.id,
					"r3",
					{ schedule: { kind: "daily", time: "13:00" } },
					now,
				),
			ctx,
		);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r3"))?.pending, null);

		const resumeDormant = await bot.harness.commit(
			(tx) => bot.routines.ops.resume(tx, bot.root.id, "r3", now),
			ctx,
		);
		assert.match(resumeDormant.text, /paused/i);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r3"))?.pending, null);

		const testRes = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", now),
			ctx,
		);
		assert.equal(testRes.error, true);
		assert.equal(testRes.globallyPaused, true);
		assert.equal(testRes.text, ALL_ROUTINES_PAUSED);

		// 5. Resume all: revives enabled routines (`r1`, `r3`, `beta r1`), keeps `r2` individually paused.
		const revived = await bot.resumeAllRoutines();
		assert.equal(revived, 3);
		assert.equal(await getRoutinesPaused(bot.harness), undefined);
		assert.ok((await readRoutine(bot.harness, bot.root.id, "r1"))?.pending !== null);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r2"))?.enabled, false);
		assert.equal((await readRoutine(bot.harness, bot.root.id, "r2"))?.pending, null);
		assert.ok((await readRoutine(bot.harness, bot.root.id, "r3"))?.pending !== null);
		assert.ok((await readRoutine(bot.harness, beta.conversationId, "r1"))?.pending !== null);
		assert.equal((await listRoutines(bot.harness, bot.root.id)).length, 3);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("HTTP API GET/PUT /api/settings/routines, GET /api/bots/:slug/routines allPaused, and 409 on test/missed-run while paused", async () => {
	await withServer(async (h) => {
		const now = h.bot.now();
		await h.bot.harness.commit(async (tx) => {
			await h.bot.routines.ops.create(
				tx,
				h.bot.root.id,
				{ name: "Daily check", prompt: "check", schedule: { kind: "daily", time: "09:00" } },
				now,
				0,
			);
			const doc = await tx.doc(RoutineDoc, h.bot.root.id, "r1", "r1");
			doc.missed = { at: now - 60_000 };
		}, ctx);

		// Initial state: active.
		const get1 = await h.get("/api/settings/routines");
		assert.equal(get1.status, 200);
		assert.deepEqual(get1.json, { paused: false, pausedAt: null });

		// Validation rejects non-boolean `paused`.
		const bad = await h.request("PUT", "/api/settings/routines", { body: { paused: "yes" } });
		assert.equal(bad.status, 400);

		// Pause globally via HTTP.
		const putPause = await h.request("PUT", "/api/settings/routines", {
			body: { paused: true, reason: "maintenance" },
		});
		assert.equal(putPause.status, 200);
		assert.equal(putPause.json.paused, true);
		assert.equal(typeof putPause.json.pausedAt, "number");
		assert.equal(putPause.json.reason, "maintenance");

		// Per-bot routines endpoint surfaces allPaused.
		const list = await h.get("/api/bots/pi/routines");
		assert.equal(list.status, 200);
		assert.equal(list.json.allPaused, true);
		assert.equal(list.json.allPausedAt, putPause.json.pausedAt);

		// Test endpoint and missed run=true return 409 while globally paused; missed run=false (Skip) succeeds.
		const testResp = await h.post("/api/bots/pi/routines/r1/test");
		assert.equal(testResp.status, 409);
		const missedRunResp = await h.post("/api/bots/pi/routines/r1/missed", { run: true });
		assert.equal(missedRunResp.status, 409);
		const missedSkipResp = await h.post("/api/bots/pi/routines/r1/missed", { run: false });
		assert.equal(missedSkipResp.status, 202);

		// Resume via HTTP restores active state.
		const putResume = await h.request("PUT", "/api/settings/routines", { body: { paused: false } });
		assert.equal(putResume.status, 200);
		assert.deepEqual(putResume.json, { paused: false, pausedAt: null });

		const listAfter = await h.get("/api/bots/pi/routines");
		assert.equal(listAfter.status, 200);
		assert.equal(listAfter.json.allPaused, false);
		assert.equal(listAfter.json.allPausedAt, null);
	});
});

test("pauseAllRoutines restores doc.missed and clears doc.catchUpFor when cancelling a pre-job catchUpTask", async () => {
	const dir = tempDir("routine-kill-switch-catchup-");
	const now = Date.UTC(2026, 11, 26, 8, 0, 0);
	const missedAt = now - 3_600_000;
	const bot = await openFauxBot(dir, { now: () => now });
	try {
		await bot.harness.commit(async (tx) => {
			await bot.routines.ops.create(
				tx,
				bot.root.id,
				{ name: "Daily brief", prompt: "brief", schedule: { kind: "daily", time: "09:00" } },
				now,
				0,
			);
			const doc = await tx.doc(RoutineDoc, bot.root.id, "r1", "r1");
			// Point catchUpTask at a sleeping pre-job task (checkpoint.phase !== "job") with catchUpFor set and missed cleared,
			// matching the state immediately after ops.missed(..., true) before job admission.
			assert.ok(doc.pending !== null);
			doc.catchUpTask = doc.pending.task;
			doc.catchUpFor = missedAt;
			doc.missed = null;
			doc.pending = null;
		}, ctx);

		await bot.pauseAllRoutines("pause before catchup admission");

		const pausedDoc = await readRoutine(bot.harness, bot.root.id, "r1");
		assert.equal(pausedDoc?.catchUpTask, null);
		assert.equal(pausedDoc?.catchUpFor, undefined);
		assert.deepEqual(pausedDoc?.missed, { at: missedAt });

		// After resuming, ops.missed(..., true) is no longer blocked by stale catchUpFor and succeeds.
		await bot.resumeAllRoutines();
		const rerunOk = await bot.harness.commit(
			(tx) => bot.routines.ops.missed(tx, bot.root.id, "r1", true),
			ctx,
		);
		assert.equal(rerunOk, true);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
