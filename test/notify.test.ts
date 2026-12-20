// Notifications integration (M7b1 + Phase A+ Slice 1): silent routine suppression in routineEntryArrived,
// non-silent routine delivery, and quiet-hours deferral through the attached BotHarness.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { botBySlug, updateBot } from "../src/core/bots.ts";
import type { NotifyEvent } from "../src/core/notify-policy.ts";
import { QUIET_SENTINEL, saveQuietHours } from "../src/core/routine-store.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { tempDir } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

test("createNotifications skips silent and quiet routine results while pinging normal routine results", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 15, 10, 0); // 17:00 HCM
	const events: NotifyEvent[] = [];
	try {
		const bot = await openFauxBot(dataDir, {
			now: () => timers.now,
			notifyDelayMs: 60_000,
			notifySetTimer: timers.setTimer,
			notifier: { notify: (event) => events.push(event) },
		});
		try {
			await updateBot(bot.harness, "pi", { notify: true });

			// 1. Silent routine result -> never schedules a notification
			await bot.harness.commit(
				(tx) =>
					tx.appendEntry(bot.root.id, {
						kind: "pibot.job-result",
						data: {
							jobId: "j1",
							title: "Routine: Silent monitor",
							status: "done",
							summary: "Found 3 updates.",
							hideIfQuiet: true,
							routine: true,
							routineNotify: "silent",
							silent: true,
							at: timers.now,
						},
					}),
				ctx,
			);
			await timers.advance(120_000);
			assert.deepEqual(events, []);

			// 2. Quiet on_change NOTHING_NEW result -> never schedules a notification
			await bot.harness.commit(
				(tx) =>
					tx.appendEntry(bot.root.id, {
						kind: "pibot.job-result",
						data: {
							jobId: "j2",
							title: "Routine: Quiet check",
							status: "done",
							summary: QUIET_SENTINEL,
							hideIfQuiet: true,
							routine: true,
							routineNotify: "on_change",
							at: timers.now,
						},
					}),
				ctx,
			);
			await timers.advance(120_000);
			assert.deepEqual(events, []);

			// 3. Normal non-quiet routine result -> schedules and fires once after delayMs
			const loud = await bot.harness.commit(
				(tx) =>
					tx.appendEntry(bot.root.id, {
						kind: "pibot.job-result",
						data: {
							jobId: "j3",
							title: "Routine: Morning news",
							status: "done",
							summary: "3 new articles.",
							hideIfQuiet: true,
							routine: true,
							routineNotify: "on_change",
							at: timers.now,
						},
					}),
				ctx,
			);
			await timers.advance(60_000);
			assert.deepEqual(events, [{ kind: "reply", target: "pi", entryId: String(loud.id) }]);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("createNotifications defers routine result pings when quiet hours are active", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 15, 16, 0); // 23:00 Asia/Ho_Chi_Minh
	const events: NotifyEvent[] = [];
	try {
		const bot = await openFauxBot(dataDir, {
			now: () => timers.now,
			notifyDelayMs: 60_000,
			notifySetTimer: timers.setTimer,
			notifier: { notify: (event) => events.push(event) },
		});
		try {
			await bot.setOwnerTimezone("Asia/Ho_Chi_Minh");
			await saveQuietHours(bot.harness, { enabled: true, start: "22:00", end: "07:00" });
			await updateBot(bot.harness, "pi", { notify: true });

			const entry = await bot.harness.commit(
				(tx) =>
					tx.appendEntry(bot.root.id, {
						kind: "pibot.job-result",
						data: {
							jobId: "j1",
							title: "Routine: Night watch",
							status: "done",
							summary: "Alert!",
							hideIfQuiet: true,
							routine: true,
							routineNotify: "always",
							at: timers.now,
						},
					}),
				ctx,
			);
			await timers.advance(60_000);
			assert.deepEqual(events, [], "deferred during quiet hours");

			// Advance to 07:00 HCM (2026-11-16T00:00Z)
			const wakeAt = Date.UTC(2026, 10, 16, 0, 0);
			await timers.advance(wakeAt - timers.now);
			assert.deepEqual(events, [{ kind: "reply", target: "pi", entryId: String(entry.id) }]);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("createNotifications emits kind=error for failed routine jobs and errored turns, and blockedKind for approvals", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 15, 10, 0);
	const events: NotifyEvent[] = [];
	const emitted = (): NotifyEvent[] => events.splice(0, events.length);
	try {
		const bot = await openFauxBot(dataDir, {
			now: () => timers.now,
			notifyDelayMs: 60_000,
			notifySetTimer: timers.setTimer,
			notifier: { notify: (event) => events.push(event) },
			setTimer: (fn) => {
				const timer = setTimeout(fn, 1);
				return () => clearTimeout(timer);
			},
			responses: [
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "400 invalid_request_error SECRET_UPSTREAM_DETAIL",
				}),
				fauxAssistantMessage("", { stopReason: "aborted" }),
			],
		});
		try {
			await updateBot(bot.harness, "pi", { notify: true });
			const record = await botBySlug(bot.harness, "pi");
			assert.ok(record);

			// 1. Failed non-silent routine result -> kind: "error"
			const failedJob = await bot.harness.commit(
				(tx) =>
					tx.appendEntry(bot.root.id, {
						kind: "pibot.job-result",
						data: {
							jobId: "j-fail",
							title: "Routine: Check inbox",
							status: "failed",
							summary: "Timed out",
							hideIfQuiet: true,
							routine: true,
							routineNotify: "always",
							at: timers.now,
						},
					}),
				ctx,
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			await timers.advance(60_000);
			assert.deepEqual(emitted(), [{ kind: "error", target: "pi", entryId: String(failedJob.id) }]);

			// 2. Assistant turn ending with stopReason: "error" -> kind: "error"
			const errRun = await bot.root.submit(
				{ type: "input", content: "fail please", requestId: "err-1" },
				ctx,
			);
			await errRun.wait(ctx);
			await new Promise((resolve) => setTimeout(resolve, 10));
			await timers.advance(60_000);
			const errEvents = emitted();
			assert.equal(errEvents.length, 1);
			assert.equal(errEvents[0]?.kind, "error");
			assert.equal(errEvents[0]?.target, "pi");

			// 3. Assistant turn ending with stopReason: "aborted" -> ignored
			const abortRun = await bot.root.submit(
				{ type: "input", content: "abort please", requestId: "abort-1" },
				ctx,
			);
			await abortRun.wait(ctx);
			await new Promise((resolve) => setTimeout(resolve, 10));
			await timers.advance(60_000);
			assert.deepEqual(emitted(), []);

			// 4. Approval cards forward blockedKind ("auth" for login, "permission" for web/other)
			const login = await bot.approvals.raiseLogin({
				bot: record,
				conversationId: record.conversationId,
				task: 1,
				callId: "l1",
				host: "example.com",
				item: "v1",
				label: "example.com",
			});
			assert.equal(login.kind, "raised");
			const web = await bot.approvals.raiseWeb({
				bot: record,
				conversationId: record.conversationId,
				task: 2,
				callId: "w1",
				host: "other.example",
				url: "https://other.example/x",
			});
			assert.equal(web.kind, "raised");
			await timers.advance(60_000);
			assert.deepEqual(
				emitted().map((e) => ({ kind: e.kind, target: e.target, blockedKind: e.blockedKind })),
				[
					{ kind: "approval", target: "pi", blockedKind: "auth" },
					{ kind: "approval", target: "pi", blockedKind: "permission" },
				],
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("createNotifications defaults approval delay to min(delayMs, 15s)", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 15, 10, 0);
	const events: NotifyEvent[] = [];
	const emitted = (): NotifyEvent[] => events.splice(0, events.length);
	try {
		const bot = await openFauxBot(dataDir, {
			now: () => timers.now,
			notifyDelayMs: 60_000,
			notifySetTimer: timers.setTimer,
			notifier: { notify: (event) => events.push(event) },
		});
		try {
			await updateBot(bot.harness, "pi", { notify: true });
			const record = await botBySlug(bot.harness, "pi");
			assert.ok(record);
			const raised = await bot.approvals.raiseWeb({
				bot: record,
				conversationId: record.conversationId,
				task: 9,
				callId: "w-fast",
				host: "example.com",
				url: "https://example.com/submit",
			});
			assert.equal(raised.kind, "raised");
			await timers.advance(14_999);
			assert.deepEqual(emitted(), []);
			await timers.advance(1);
			const fired = emitted();
			assert.equal(fired.length, 1);
			assert.equal(fired[0]?.kind, "approval");
			assert.equal(fired[0]?.target, "pi");
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
