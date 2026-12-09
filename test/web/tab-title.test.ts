// Unit tests for tab-title priority formatting (EN/VI) and App Badging wrapper error safety.
import assert from "node:assert/strict";
import test from "node:test";
import { syncAppBadge } from "../../web/src/app-badge.ts";
import { setLocaleForTest } from "../../web/src/i18n.ts";
import { VI_MESSAGES } from "../../web/src/i18n-vi.ts";
import { formatTabTitle } from "../../web/src/tab-title.ts";

test("formatTabTitle follows priority order in English and Vietnamese", () => {
	try {
		setLocaleForTest("en");
		assert.equal(
			formatTabTitle({
				signedOut: true,
				needsYouCount: 3,
				handoff: true,
				deskFailedCount: 2,
				hiddenError: true,
				working: true,
				hiddenDone: true,
			}),
			"Pot",
		);
		assert.equal(
			formatTabTitle({
				needsYouCount: 2,
				handoff: true,
				deskFailedCount: 1,
				hiddenError: true,
				working: true,
				hiddenDone: true,
			}),
			"(2) Needs you — Pot",
		);
		assert.equal(
			formatTabTitle({
				handoff: true,
				deskFailedCount: 1,
				hiddenError: true,
				working: true,
				hiddenDone: true,
			}),
			"Needs you — Pot",
		);
		assert.equal(
			formatTabTitle({ deskFailedCount: 3, hiddenError: true, working: true, hiddenDone: true }),
			"(3) Didn't finish — Pot",
		);
		assert.equal(
			formatTabTitle({ hiddenError: true, working: true, hiddenDone: true }),
			"Didn't finish — Pot",
		);
		assert.equal(formatTabTitle({ working: true, hiddenDone: true }), "Working… — Pot");
		assert.equal(formatTabTitle({ hiddenDone: true }), "New reply — Pot");
		assert.equal(formatTabTitle({}), "Pot");

		setLocaleForTest("vi", VI_MESSAGES);
		assert.equal(formatTabTitle({ needsYouCount: 2 }), "(2) Cần bạn duyệt — Pot");
		assert.equal(formatTabTitle({ handoff: true }), "Cần bạn duyệt — Pot");
		assert.equal(formatTabTitle({ deskFailedCount: 1 }), "(1) Chưa hoàn thành — Pot");
		assert.equal(formatTabTitle({ hiddenError: true }), "Chưa hoàn thành — Pot");
		assert.equal(formatTabTitle({ working: true }), "Đang xử lý… — Pot");
		assert.equal(formatTabTitle({ hiddenDone: true }), "Có câu trả lời mới — Pot");
		assert.equal(formatTabTitle({ signedOut: true, needsYouCount: 1 }), "Pot");
	} finally {
		setLocaleForTest("en");
	}
});

test("syncAppBadge sets/clears badge when supported and swallows errors", async () => {
	const calls: string[] = [];
	syncAppBadge(3, {
		setAppBadge: async (n) => {
			calls.push(`set:${n}`);
		},
		clearAppBadge: async () => {
			calls.push("clear");
		},
	});
	syncAppBadge(0, {
		setAppBadge: async (n) => {
			calls.push(`set:${n}`);
		},
		clearAppBadge: async () => {
			calls.push("clear");
		},
	});
	syncAppBadge(-2, {
		clearAppBadge: async () => {
			calls.push("clear-neg");
		},
	});
	assert.deepEqual(calls, ["set:3", "clear", "clear-neg"]);

	// Missing APIs never throw.
	syncAppBadge(2, undefined);
	syncAppBadge(0, {});

	// Rejected promises and synchronous throws are swallowed cleanly.
	syncAppBadge(4, {
		setAppBadge: () => Promise.reject(new Error("rejected set")),
	});
	syncAppBadge(0, {
		clearAppBadge: () => Promise.reject(new Error("rejected clear")),
	});
	syncAppBadge(1, {
		setAppBadge: () => {
			throw new Error("sync boom");
		},
	});
	await Promise.resolve();
});
