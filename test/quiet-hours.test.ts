// Quiet Hours (Phase A+ Slice 1): wall-clock window math (midnight wrap, same-day, start===end, DST),
// owner settings API validation, reply & approval deferral across Push while Needs you stays immediate,
// and restart durability over the same SQLite + stateDir.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { updateBot } from "../src/core/bots.ts";
import { createNotifyPolicy, type NotifyEvent } from "../src/core/notify-policy.ts";
import { openNotifyStore } from "../src/core/notify-store.ts";
import { setPermissions } from "../src/core/permissions-store.ts";
import {
	DEFAULT_QUIET_HOURS,
	getQuietHours,
	OwnerDoc,
	saveQuietHours,
} from "../src/core/routine-store.ts";
import { isValidClockTime, quietHoursEnd } from "../src/core/schedule.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { tempDir, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const HCM = "Asia/Ho_Chi_Minh"; // UTC+7, no DST
const NY = "America/New_York"; // EST (-5) / EDT (-4)

test("isValidClockTime accepts strict 24h HH:MM and rejects loose or out-of-range times", () => {
	for (const ok of ["00:00", "07:05", "13:59", "22:00", "23:59"]) {
		assert.equal(isValidClockTime(ok), true, ok);
	}
	for (const bad of ["7:00", "24:00", "12:60", "12:5", "-01:00", "22:00 ", "ab:cd", "", null, 12]) {
		assert.equal(isValidClockTime(bad), false, String(bad));
	}
});

test("quietHoursEnd handles disabled, start===end, same-day, midnight wrap, and DST transitions", () => {
	// Disabled or 0-minute (start === end)
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 15, 16, 0), HCM, {
			enabled: false,
			start: "22:00",
			end: "07:00",
		}),
		undefined,
	);
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 15, 16, 0), HCM, {
			enabled: true,
			start: "22:00",
			end: "22:00",
		}),
		undefined,
	);

	// Same-day window 13:00-14:00 in Asia/Ho_Chi_Minh (+07)
	const sameDay = { enabled: true, start: "13:00", end: "14:00" };
	assert.equal(quietHoursEnd(Date.UTC(2026, 10, 15, 5, 59), HCM, sameDay), undefined); // 12:59
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 15, 6, 0), HCM, sameDay), // 13:00
		Date.UTC(2026, 10, 15, 7, 0), // 14:00
	);
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 15, 6, 30), HCM, sameDay), // 13:30
		Date.UTC(2026, 10, 15, 7, 0), // 14:00
	);
	assert.equal(quietHoursEnd(Date.UTC(2026, 10, 15, 7, 0), HCM, sameDay), undefined); // 14:00 exclusive

	// Midnight wrap 22:00-07:00 in Asia/Ho_Chi_Minh (+07)
	const overnight = { enabled: true, start: "22:00", end: "07:00" };
	assert.equal(quietHoursEnd(Date.UTC(2026, 10, 15, 14, 59), HCM, overnight), undefined); // 21:59
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 15, 15, 0), HCM, overnight), // 22:00 on Nov 15
		Date.UTC(2026, 10, 16, 0, 0), // 07:00 on Nov 16
	);
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 15, 20, 0), HCM, overnight), // 03:00 on Nov 16
		Date.UTC(2026, 10, 16, 0, 0), // 07:00 on Nov 16
	);
	assert.equal(quietHoursEnd(Date.UTC(2026, 10, 16, 0, 0), HCM, overnight), undefined); // 07:00 exclusive

	// DST spring-forward in America/New_York: Sun 2026-03-08 02:00 EST -> 03:00 EDT (8h night from 22:00 to 07:00)
	// 2026-03-07 23:00 EST = 2026-03-08T04:00Z; 2026-03-08 07:00 EDT = 2026-03-08T11:00Z
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 2, 8, 4, 0), NY, overnight),
		Date.UTC(2026, 2, 8, 11, 0),
	);
	assert.equal(quietHoursEnd(Date.UTC(2026, 2, 8, 11, 0), NY, overnight), undefined);

	// DST fall-back in America/New_York: Sun 2026-11-01 02:00 EDT -> 01:00 EST (10h night from 22:00 to 07:00)
	// 2026-10-31 23:00 EDT = 2026-11-01T03:00Z; 2026-11-01 07:00 EST = 2026-11-01T12:00Z
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 1, 3, 0), NY, overnight),
		Date.UTC(2026, 10, 1, 12, 0),
	);
	// During the repeated 01:30 hour (EDT = 05:30Z, EST = 06:30Z), a 00:30-01:30 window ends on the 2nd 01:30 (06:30Z)
	const repeated = { enabled: true, start: "00:30", end: "01:30" };
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 1, 5, 15), NY, repeated), // 01:15 EDT
		Date.UTC(2026, 10, 1, 5, 30), // 01:30 EDT
	);
	assert.equal(
		quietHoursEnd(Date.UTC(2026, 10, 1, 6, 15), NY, repeated), // 01:15 EST (second occurrence)
		Date.UTC(2026, 10, 1, 6, 30), // 01:30 EST
	);
});

test("notify-policy defers both reply and approval during quiet hours, flushes on end or refresh, and skips if seen", async () => {
	const timers = new FakeTimers();
	// 2026-11-15 23:00 in Ho Chi Minh = 16:00Z; 07:00 = 2026-11-16T00:00Z
	timers.now = Date.UTC(2026, 10, 15, 16, 0);
	const events: NotifyEvent[] = [];
	const world = {
		seen: undefined as number | undefined,
		quietHours: { enabled: true, start: "22:00", end: "07:00" },
	};
	const dir = tempDir();
	try {
		const policy = createNotifyPolicy({
			delayMs: 3 * 60_000,
			notifier: { notify: (event) => events.push(event) },
			seen: () => world.seen,
			enabled: () => true,
			quietUntil: (at) => quietHoursEnd(at, HCM, world.quietHours),
			now: () => timers.now,
			setTimer: timers.setTimer,
			store: openNotifyStore(dir),
		});
		try {
			policy.schedule({ kind: "reply", target: "pi", entryId: "10" });
			policy.schedule({ kind: "approval", target: "pi", entryId: "11" });
			policy.schedule({ kind: "reply", target: "pi", entryId: "12" });

			// Initial 3-min delay passes -> deferred until 07:00 (00:00Z), nothing emitted yet.
			await timers.advance(3 * 60_000);
			assert.deepEqual(events, []);

			// Owner reads entry 10 in the app overnight -> entry 10 will not ping in the morning.
			world.seen = 10;

			// Just before 07:00 (06:59): still quiet.
			const endAt = Date.UTC(2026, 10, 16, 0, 0);
			await timers.advance(endAt - timers.now - 60_000);
			assert.deepEqual(events, []);

			// At 07:00: deferred approval (11) and reply (12) flush; seen reply (10) stays silent.
			await timers.advance(60_000);
			assert.deepEqual(events, [
				{ kind: "approval", target: "pi", entryId: "11" },
				{ kind: "reply", target: "pi", entryId: "12" },
			]);

			// Disabling quiet hours flushes an already-deferred item immediately on refresh().
			timers.now = Date.UTC(2026, 10, 16, 16, 0); // 23:00
			policy.schedule({ kind: "approval", target: "pi", entryId: "20" });
			await timers.advance(3 * 60_000);
			assert.equal(events.length, 2);
			world.quietHours = { enabled: false, start: "22:00", end: "07:00" };
			policy.refresh();
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(events[2], { kind: "approval", target: "pi", entryId: "20" });
		} finally {
			policy.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("quiet hours defaults OFF, validates HTTP GET/PATCH, keeps Needs you immediate, and persists across restart", async () => {
	const dataDir = tempDir();
	const clock = { t: Date.UTC(2026, 10, 15, 16, 0) }; // 23:00 in Asia/Ho_Chi_Minh
	try {
		await withServer(
			async (h) => {
				// 1. Default state is OFF (OwnerDoc.quietHours undefined until saved)
				assert.equal((await h.bot.harness.snapshot(OwnerDoc, ctx))?.quietHours, undefined);
				assert.deepEqual(await getQuietHours(h.bot.harness), DEFAULT_QUIET_HOURS);

				await h.bot.setOwnerTimezone(HCM);
				const initial = await h.get("/api/settings/quiet-hours");
				assert.equal(initial.status, 200);
				assert.deepEqual(initial.json, {
					enabled: false,
					start: "22:00",
					end: "07:00",
					timezone: HCM,
				});

				// 2. Auth and strict validation (401 without cookie, 400 on bad times / non-boolean)
				assert.equal(
					(await h.request("GET", "/api/settings/quiet-hours", { cookie: false })).status,
					401,
				);
				for (const bad of [
					{},
					{ enabled: "yes" },
					{ start: "7:00" },
					{ end: "24:00" },
					{ start: "12:60" },
					{ end: "not-a-time" },
				]) {
					const res = await h.request("PATCH", "/api/settings/quiet-hours", { body: bad });
					assert.equal(res.status, 400, JSON.stringify(bad));
				}

				// 3. Enable quiet hours 22:00-07:00 via PATCH
				const saved = await h.request("PATCH", "/api/settings/quiet-hours", {
					body: { enabled: true, start: "22:00", end: "07:00" },
				});
				assert.equal(saved.status, 200);
				assert.deepEqual(saved.json, {
					enabled: true,
					start: "22:00",
					end: "07:00",
					timezone: HCM,
				});

				// 4. An approval card raised during quiet hours is IMMEDIATELY visible in Needs you
				await setPermissions(h.bot.harness, { computer: "ask" });
				h.bot.faux.setResponses([
					fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("Done."),
				]);
				const sub = await h.bot.approvals.submitUserMessage(h.bot.root, {
					type: "input",
					content: "Check folder",
					requestId: "qh:needs-you",
					entry: {
						kind: USER_ENTRY_KIND,
						data: { text: "Check folder", at: clock.t, zone: HCM },
					},
				});
				await new Promise((resolve) => setTimeout(resolve, 100));
				const needsYou = await h.get("/api/needs-you");
				assert.equal(needsYou.status, 200);
				assert.equal((needsYou.json.items as unknown[]).length, 1);

				// Clean up the pending turn before closing
				const [card] = await h.bot.approvals.list(h.bot.root.id);
				if (card) {
					await h.post(`/api/bots/pi/approvals/${card.id}`, {
						conversation: Number(h.bot.root.id),
						decision: "deny",
					});
				}
				await sub.wait(ctx);
			},
			{ dataDir, now: () => clock.t },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("quiet hours deferral and settings survive harness restart and flush after quiet hours end", async () => {
	const dataDir = tempDir();
	const timers = new FakeTimers();
	timers.now = Date.UTC(2026, 10, 15, 16, 0); // 23:00 in Asia/Ho_Chi_Minh
	const events: NotifyEvent[] = [];
	try {
		const first = await openFauxBot(dataDir, {
			now: () => timers.now,
			notifyDelayMs: 60_000,
			notifySetTimer: timers.setTimer,
			notifier: { notify: (event) => events.push(event) },
		});
		try {
			await first.setOwnerTimezone(HCM);
			await saveQuietHours(first.harness, { enabled: true, start: "22:00", end: "07:00" });
			await updateBot(first.harness, "pi", { notify: true });
			first.notifications.reply("pi", 42);
			// Advance past 60s delay -> deferred until 07:00 (00:00Z), saved in notify.sqlite
			await timers.advance(60_000);
			assert.deepEqual(events, []);
		} finally {
			await first.close();
		}

		// Reopen harness over the same dataDir at 06:59 HCM -> still quiet, then advance 1m to 07:00 -> flushes!
		const timers2 = new FakeTimers();
		timers2.now = Date.UTC(2026, 10, 15, 23, 59); // 06:59 HCM
		const events2: NotifyEvent[] = [];
		const second = await openFauxBot(dataDir, {
			now: () => timers2.now,
			notifyDelayMs: 60_000,
			notifySetTimer: timers2.setTimer,
			notifier: { notify: (event) => events2.push(event) },
		});
		try {
			assert.deepEqual(await getQuietHours(second.harness), {
				enabled: true,
				start: "22:00",
				end: "07:00",
			});
			assert.deepEqual(events2, []);
			await timers2.advance(60_000); // 07:00 HCM
			assert.deepEqual(events2, [{ kind: "reply", target: "pi", entryId: "42" }]);
		} finally {
			await second.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
