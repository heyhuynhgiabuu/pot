// The "needs you" decision (M7b1): fake clock, no server. Plus the seen store's forward-only marker and its file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	createNotifyPolicy,
	DEFAULT_APPROVAL_NOTIFY_DELAY_MS,
	DEFAULT_NOTIFY_DELAY_MS,
	DEFAULT_REPLY_COOLDOWN_MS,
	type NotifyEvent,
	parseApprovalNotifyDelayMs,
	parseNotifyDelayMs,
} from "../src/core/notify-policy.ts";
import { openNotifyStore } from "../src/core/notify-store.ts";
import { openSeenStore } from "../src/core/seen-store.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";

const DELAY = 3 * 60_000;

function setup(state: { seen?: number; enabled?: boolean } = {}) {
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	const world = { seen: state.seen, enabled: state.enabled ?? true };
	const policy = createNotifyPolicy({
		delayMs: DELAY,
		notifier: { notify: (event) => events.push(event) },
		seen: () => world.seen,
		enabled: () => world.enabled,
		now: () => timers.now,
		setTimer: timers.setTimer,
	});
	return { timers, events, world, policy };
}

test("notifies after the delay when the entry is unseen, with no message text", async () => {
	const { timers, events, policy } = setup();
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
	await timers.advance(DELAY - 1);
	assert.deepEqual(events, [], "not before the delay");
	await timers.advance(1);
	assert.deepEqual(events, [{ kind: "reply", target: "scout", entryId: "7" }]);
});

test("a timer that fires while arming finds the wait and sends once", async () => {
	const events: NotifyEvent[] = [];
	const policy = createNotifyPolicy({
		delayMs: 0,
		notifier: { notify: (event) => events.push(event) },
		seen: () => undefined,
		enabled: () => true,
		setTimer: (fire) => {
			fire();
			return () => {};
		},
	});
	const event = { kind: "reply", target: "scout", entryId: "7" } as const;
	policy.schedule(event);
	policy.schedule(event);
	await Promise.resolve();
	assert.deepEqual(events, [event]);
});

test("not when the owner saw it before the timer fired (also exactly up to it)", async () => {
	for (const seen of [7, 9]) {
		const { timers, events, world, policy } = setup();
		policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
		await timers.advance(60_000);
		world.seen = seen;
		await timers.advance(DELAY);
		assert.deepEqual(events, [], `seen ${seen}`);
	}
});

test("not when the bot's switch is off, also when it is turned off while waiting", async () => {
	const off = setup({ enabled: false });
	off.policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
	await off.timers.advance(DELAY);
	assert.deepEqual(off.events, []);

	const later = setup();
	later.policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
	later.world.enabled = false;
	await later.timers.advance(DELAY);
	assert.deepEqual(later.events, []);
});

test("not twice for the same entry; a newer entry notifies on its own", async () => {
	const { timers, events, policy } = setup();
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" }); // a replayed hook while waiting
	assert.equal(timers.pending, 1);
	await timers.advance(DELAY);
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" }); // a replay after it fired
	await timers.advance(DELAY);
	assert.equal(events.length, 1);
	policy.schedule({ kind: "reply", target: "scout", entryId: "8" });
	await timers.advance(DELAY);
	assert.deepEqual(
		events.map((event) => event.entryId),
		["7", "8"],
	);
});

test("an approval card resolved before the timer: no notification; still pending: one", async () => {
	const { timers, events, policy } = setup();
	let pending = true;
	policy.schedule({ kind: "approval", target: "scout", entryId: "5", stillPending: () => pending });
	policy.schedule({
		kind: "approval",
		target: "scout",
		entryId: "6",
		stillPending: async () => true,
	});
	pending = false;
	await timers.advance(DELAY);
	assert.deepEqual(events, [{ kind: "approval", target: "scout", entryId: "6" }]);
});

test("a failing check never escapes the timer", async () => {
	const { timers, events, policy } = setup();
	policy.schedule({
		kind: "approval",
		target: "scout",
		entryId: "5",
		stillPending: () => {
			throw new Error("boom");
		},
	});
	await timers.advance(DELAY);
	assert.deepEqual(events, []);
});

test("close cancels the waits", async () => {
	const { timers, events, policy } = setup();
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
	policy.close();
	await timers.advance(DELAY);
	assert.deepEqual(events, []);
});

test("PI_BOT_NOTIFY_DELAY_MS: default 3 minutes, whole milliseconds up to a day, else an error", () => {
	assert.equal(parseNotifyDelayMs(undefined), DEFAULT_NOTIFY_DELAY_MS);
	assert.equal(parseNotifyDelayMs("  "), DEFAULT_NOTIFY_DELAY_MS);
	assert.equal(parseNotifyDelayMs("0"), 0);
	assert.equal(parseNotifyDelayMs("5000"), 5000);
	for (const bad of ["-1", "1.5", "abc", "86400001"]) assert.throws(() => parseNotifyDelayMs(bad));
});

test("the seen marker never moves backwards, and survives a reopen as a 0600 file", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-seen-"));
	const legacyDir = mkdtempSync(path.join(os.tmpdir(), "pibot-seen-legacy-"));
	try {
		const store = openSeenStore(dir);
		assert.equal(store.get("scout"), undefined);
		assert.equal(store.advance("scout", 10), true);
		assert.equal(store.advance("scout", 4), false);
		assert.equal(store.advance("scout", 10), false);
		assert.equal(store.get("scout"), 10);
		assert.equal(store.advance("room:r1", 3), true);
		store.close?.();
		const file = path.join(dir, "notify.sqlite");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		const again = openSeenStore(dir);
		assert.equal(again.get("scout"), 10);
		assert.equal(again.get("room:r1"), 3);
		again.drop("room:r1");
		again.close?.();
		const afterDrop = openSeenStore(dir);
		assert.equal(afterDrop.get("room:r1"), undefined);
		afterDrop.close?.();

		// Unread overrides persist independently of seen_markers, stay silent to subscribe(), and drop unconditionally.
		const overrideStore = openSeenStore(dir);
		const events: Array<{ target: string; entryId: number | undefined }> = [];
		const off = overrideStore.subscribe((target, entryId) => events.push({ target, entryId }));
		assert.equal(overrideStore.isMarkedUnread("scout"), false);
		assert.equal(overrideStore.markUnread("scout", 10), true);
		assert.equal(overrideStore.markUnread("scout", 10), false);
		assert.equal(overrideStore.isMarkedUnread("scout"), true);
		assert.equal(overrideStore.get("scout"), 10, "seen_markers stays untouched");
		assert.deepEqual(events, [], "markUnread must never notify subscribe listeners");
		assert.equal(overrideStore.advance("scout", 9), false, "older seen keeps override");
		assert.equal(overrideStore.isMarkedUnread("scout"), true);
		assert.equal(overrideStore.markUnread("ghost", 0), true, "never-opened empty chat");
		assert.equal(overrideStore.isMarkedUnread("ghost"), true);
		assert.deepEqual(events, []);
		overrideStore.close?.();

		const reopened = openSeenStore(dir);
		assert.equal(reopened.isMarkedUnread("scout"), true);
		assert.equal(reopened.isMarkedUnread("ghost"), true);
		assert.equal(reopened.advance("scout", 10), false, "same entryId does not move seen_markers");
		assert.equal(reopened.isMarkedUnread("scout"), false, "but clears override <= entryId");
		assert.equal(reopened.clearUnread("scout"), false);
		assert.equal(reopened.clearUnread("ghost"), true);
		assert.equal(reopened.isMarkedUnread("ghost"), false);
		assert.equal(reopened.markUnread("never-seen", 0), true);
		reopened.drop("never-seen");
		assert.equal(reopened.isMarkedUnread("never-seen"), false);
		reopened.close?.();

		const afterRestartDrop = openSeenStore(dir);
		assert.equal(afterRestartDrop.isMarkedUnread("never-seen"), false);
		assert.equal(afterRestartDrop.isMarkedUnread("scout"), false);
		assert.equal(afterRestartDrop.isMarkedUnread("ghost"), false);
		off();
		afterRestartDrop.close?.();

		// A garbled legacy seen.json in a fresh dir opens as an empty store and is left alone.
		const legacyFile = path.join(legacyDir, "seen.json");
		writeFileSync(legacyFile, "{ not json");
		const legacyStore = openSeenStore(legacyDir);
		assert.equal(legacyStore.get("scout"), undefined, "a garbled file is an empty store");
		legacyStore.close?.();
		assert.match(
			readFileSync(legacyFile, "utf8"),
			/not json/,
			"and is left alone until the next write",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(legacyDir, { recursive: true, force: true });
	}
});

test("legacy seen.json and pending-notify.json migrate once into notify.sqlite and never resurrect after drain", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-notify-migrate-"));
	try {
		writeFileSync(path.join(dir, "seen.json"), JSON.stringify({ scout: 42, "room:r1": 7 }));
		writeFileSync(
			path.join(dir, "pending-notify.json"),
			JSON.stringify([
				{ kind: "reply", target: "scout", entryId: "99", deadline: 100_000 },
				{ kind: "reply", target: "scout", entryId: "99", deadline: 123_456 },
				{ kind: "error", target: "pi", entryId: "100", deadline: 200_000 },
			]),
		);
		const seen1 = openSeenStore(dir);
		assert.equal(seen1.get("scout"), 42);
		assert.equal(seen1.get("room:r1"), 7);
		seen1.drop("scout");
		seen1.close?.();

		const store1 = openNotifyStore(dir);
		assert.deepEqual(store1.load(), [
			{ kind: "reply", target: "scout", entryId: "99", deadline: 123_456 },
			{ kind: "error", target: "pi", entryId: "100", deadline: 200_000 },
		]);
		store1.save([]);
		store1.close?.();

		const seen2 = openSeenStore(dir);
		assert.equal(
			seen2.get("scout"),
			undefined,
			"dropped seen marker must not re-import legacy seen.json",
		);
		assert.equal(seen2.get("room:r1"), 7);
		seen2.close?.();

		const store2 = openNotifyStore(dir);
		assert.deepEqual(store2.load(), [], "drained pending_notifies must not re-import legacy JSON");
		store2.close?.();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("forget (a deleted bot) cancels its waits; an entry scheduled again after it notifies afresh", async () => {
	const { timers, events, policy } = setup();
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
	policy.schedule({ kind: "reply", target: "other", entryId: "3" });
	policy.forget("scout");
	await timers.advance(DELAY);
	assert.deepEqual(events, [{ kind: "reply", target: "other", entryId: "3" }]);
	policy.schedule({ kind: "reply", target: "scout", entryId: "7" }); // a new bot with the same slug
	await timers.advance(DELAY);
	assert.equal(events.length, 2);
});

test("a decision in flight when the target is forgotten, or the policy closed, does not notify", async () => {
	for (const how of ["forget", "close"] as const) {
		const timers = new FakeTimers();
		const events: NotifyEvent[] = [];
		let release: (value: boolean) => void = () => {};
		const policy = createNotifyPolicy({
			delayMs: DELAY,
			notifier: { notify: (event) => events.push(event) },
			seen: () => undefined,
			enabled: () => new Promise<boolean>((resolve) => (release = resolve)),
			setTimer: timers.setTimer,
		});
		policy.schedule({ kind: "reply", target: "scout", entryId: "7" });
		await timers.advance(DELAY); // the decision is now awaiting `enabled`
		if (how === "forget") policy.forget("scout");
		else policy.close();
		release(true);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(events, [], how);
		policy.schedule({ kind: "reply", target: "scout", entryId: "8" });
		if (how === "close") {
			await timers.advance(DELAY);
			assert.deepEqual(events, [], "nothing schedules after close");
		}
	}
});

test("error events and blockedKind persist in notify-store and forward on restore", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-notify-store-"));
	try {
		const timers1 = new FakeTimers();
		const store1 = openNotifyStore(dir);
		const policy1 = createNotifyPolicy({
			delayMs: DELAY,
			notifier: { notify: () => {} },
			seen: () => undefined,
			enabled: () => true,
			approvalPending: async () => true,
			store: store1,
			now: () => timers1.now,
			setTimer: timers1.setTimer,
		});
		policy1.schedule({ kind: "error", target: "scout", entryId: "9" });
		policy1.schedule({
			kind: "approval",
			target: "pi",
			entryId: "10",
			approval: { conversation: 1, id: "a1" },
			blockedKind: "auth",
		});
		policy1.close();

		// Inject a corrupted row (bad blockedKind) directly in SQLite to verify validation on load.
		const { DatabaseSync } = await import("node:sqlite");
		const rawDb = new DatabaseSync(path.join(dir, "notify.sqlite"));
		rawDb
			.prepare(
				"INSERT INTO pending_notifies (key, target, kind, entry_id, deadline, deferred, blocked_kind, approval_conversation, approval_id) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)",
			)
			.run("approval:pi:11", "pi", "approval", "11", timers1.now + DELAY, "bogus", 1, "a2");
		rawDb.close();

		const timers2 = new FakeTimers();
		timers2.now = timers1.now;
		const events: NotifyEvent[] = [];
		const policy2 = createNotifyPolicy({
			delayMs: DELAY,
			notifier: { notify: (event) => events.push(event) },
			seen: () => undefined,
			enabled: () => true,
			approvalPending: async () => true,
			store: openNotifyStore(dir),
			now: () => timers2.now,
			setTimer: timers2.setTimer,
		});
		try {
			policy2.restore();
			await timers2.advance(DELAY);
			assert.deepEqual(events, [
				{ kind: "error", target: "scout", entryId: "9" },
				{ kind: "approval", target: "pi", entryId: "10", blockedKind: "auth" },
			]);
		} finally {
			policy2.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("quiet-hours wakeup coalesces multiple deferred replies per target to the newest entry without touching approvals or errors", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-notify-coalesce-"));
	try {
		const timers = new FakeTimers();
		timers.now = 1_000_000;
		const wakeAt = timers.now + 60 * 60_000;
		const events: NotifyEvent[] = [];
		const policy = createNotifyPolicy({
			delayMs: DELAY,
			notifier: { notify: (event) => events.push(event) },
			seen: () => undefined,
			enabled: () => true,
			approvalPending: async () => true,
			quietUntil: (at) => (at < wakeAt ? wakeAt : undefined),
			store: openNotifyStore(dir),
			now: () => timers.now,
			setTimer: timers.setTimer,
		});

		// Schedule 3 overnight replies for scout, 1 for other, plus 1 approval and 1 error for scout.
		policy.schedule({ kind: "reply", target: "scout", entryId: "10" });
		policy.schedule({ kind: "reply", target: "scout", entryId: "11" });
		policy.schedule({ kind: "reply", target: "scout", entryId: "12" });
		policy.schedule({ kind: "reply", target: "other", entryId: "5" });
		policy.schedule({
			kind: "approval",
			target: "scout",
			entryId: "13",
			approval: { conversation: 1, id: "a1" },
		});
		policy.schedule({ kind: "error", target: "scout", entryId: "14" });

		// Advance past initial delay into quiet hours: all defer, zero emitted.
		await timers.advance(DELAY);
		assert.equal(events.length, 0);

		// Simulate restart while deferred: store should persist only coalesced reply + other + approval + error.
		policy.close();
		const policy2 = createNotifyPolicy({
			delayMs: DELAY,
			notifier: { notify: (event) => events.push(event) },
			seen: () => undefined,
			enabled: () => true,
			approvalPending: async () => true,
			quietUntil: (at) => (at < wakeAt ? wakeAt : undefined),
			store: openNotifyStore(dir),
			now: () => timers.now,
			setTimer: timers.setTimer,
		});
		try {
			policy2.restore();

			// Advance to quiet-hours end: scout gets ONE reply (newest #12), plus approval #13 & error #14; other gets #5.
			await timers.advance(wakeAt - timers.now);
			assert.deepEqual(events, [
				{ kind: "reply", target: "scout", entryId: "12" },
				{ kind: "reply", target: "other", entryId: "5" },
				{ kind: "error", target: "scout", entryId: "14" },
				{ kind: "approval", target: "scout", entryId: "13" },
			]);
		} finally {
			policy2.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("replyCooldownMs suppresses repeat replies while seen is unchanged, resumes on seen advance or cooldown expiry, and never blocks approvals or errors", async () => {
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	const world = { seen: 0 };
	const policy = createNotifyPolicy({
		delayMs: DELAY,
		replyCooldownMs: DEFAULT_REPLY_COOLDOWN_MS,
		notifier: { notify: (event) => events.push(event) },
		seen: () => world.seen,
		enabled: () => true,
		approvalPending: async () => true,
		now: () => timers.now,
		setTimer: timers.setTimer,
	});

	// 1. First reply emits normally.
	policy.schedule({ kind: "reply", target: "scout", entryId: "10" });
	await timers.advance(DELAY);
	assert.deepEqual(events, [{ kind: "reply", target: "scout", entryId: "10" }]);

	// 2. Second reply 3m later while seen has NOT moved -> suppressed by 15m cooldown.
	policy.schedule({ kind: "reply", target: "scout", entryId: "11" });
	await timers.advance(DELAY);
	assert.equal(events.length, 1, "repeat reply suppressed during cooldown");

	// 3. Approval and error during the reply cooldown MUST still emit!
	policy.schedule({
		kind: "approval",
		target: "scout",
		entryId: "12",
		approval: { conversation: 1, id: "a1" },
	});
	policy.schedule({ kind: "error", target: "scout", entryId: "13" });
	await timers.advance(DELAY);
	assert.deepEqual(
		events.map((e) => `${e.kind}:${e.entryId}`),
		["reply:10", "error:13", "approval:12"],
	);

	// 4. Owner views chat (seen advances past 0) -> next reply emits immediately after delay!
	world.seen = 13;
	policy.schedule({ kind: "reply", target: "scout", entryId: "14" });
	await timers.advance(DELAY);
	assert.equal(events.at(-1)?.entryId, "14");

	// 5. After full cooldown elapses without seen advancing -> next reply emits again.
	await timers.advance(DEFAULT_REPLY_COOLDOWN_MS);
	policy.schedule({ kind: "reply", target: "scout", entryId: "15" });
	await timers.advance(DELAY);
	assert.equal(events.at(-1)?.entryId, "15");

	// 6. forget(target) clears cooldown so a recreated bot notifies immediately.
	policy.forget("scout");
	policy.schedule({ kind: "reply", target: "scout", entryId: "16" });
	await timers.advance(DELAY);
	assert.equal(events.at(-1)?.entryId, "16");
	policy.close();
});

test("PI_BOT_APPROVAL_NOTIFY_DELAY_MS: default 15s, whole milliseconds up to a day, else an error", () => {
	assert.equal(parseApprovalNotifyDelayMs(undefined), DEFAULT_APPROVAL_NOTIFY_DELAY_MS);
	assert.equal(parseApprovalNotifyDelayMs("  "), DEFAULT_APPROVAL_NOTIFY_DELAY_MS);
	assert.equal(parseApprovalNotifyDelayMs("0"), 0);
	assert.equal(parseApprovalNotifyDelayMs("5000"), 5000);
	for (const bad of ["-1", "1.5", "abc", "86400001"]) {
		assert.throws(() => parseApprovalNotifyDelayMs(bad));
	}
});

test("approvalDelayMs fires approvals sooner than replies and still suppresses seen/resolved cards", async () => {
	const timers = new FakeTimers();
	const events: NotifyEvent[] = [];
	const world = { seen: 0, pending: true };
	const policy = createNotifyPolicy({
		delayMs: DELAY,
		approvalDelayMs: 15_000,
		notifier: { notify: (event) => events.push(event) },
		seen: () => world.seen,
		enabled: () => true,
		now: () => timers.now,
		setTimer: timers.setTimer,
	});
	policy.schedule({ kind: "reply", target: "scout", entryId: "1" });
	policy.schedule({
		kind: "approval",
		target: "scout",
		entryId: "2",
		stillPending: () => world.pending,
	});
	policy.schedule({ kind: "approval", target: "scout", entryId: "3", stillPending: () => false });
	await timers.advance(14_999);
	assert.deepEqual(events, [], "nothing before approvalDelayMs");
	await timers.advance(1);
	assert.deepEqual(events, [{ kind: "approval", target: "scout", entryId: "2" }]);
	await timers.advance(DELAY - 15_000 - 1);
	assert.equal(events.length, 1, "reply waits for full delayMs");
	await timers.advance(1);
	assert.deepEqual(events, [
		{ kind: "approval", target: "scout", entryId: "2" },
		{ kind: "reply", target: "scout", entryId: "1" },
	]);
	policy.close();
});
