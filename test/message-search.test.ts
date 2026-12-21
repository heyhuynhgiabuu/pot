// Derived FTS5 message search (`src/core/message-search.ts`): Vietnamese accent & đ/Đ folding, bot + room indexing,
// ResetEntry preservation (plain and handoff resets), filtering of non-message entries/conversations, forget semantics,
// corrupt DB rebuild with stale -wal/-shm, manual DB swap watermark reset, and restart persistence.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ResetEntry } from "@earendil-works/pi-durable";
import { createBot, deleteBot, ensureRoomConversation } from "../src/core/bots.ts";
import { createMessageSearch, SEARCH_DB_FILE } from "../src/core/message-search.ts";
import { createRooms } from "../src/core/rooms.ts";
import { ROOM_MSG_KIND } from "../src/core/rooms-store.ts";
import { normalizeSearchText, tokenizeSearchQuery } from "../src/core/text-search.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

function makeTempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function checkFtsIntegrity(stateDir: string): void {
	const db = new DatabaseSync(path.join(stateDir, SEARCH_DB_FILE));
	try {
		const quick = db.prepare("PRAGMA quick_check").get() as { quick_check: string };
		assert.equal(quick.quick_check, "ok");
		db.exec("INSERT INTO search_fts(search_fts) VALUES('integrity-check')");
		const fts = db.prepare("SELECT count(*) AS n FROM search_fts").get() as { n: number };
		const docs = db.prepare("SELECT count(*) AS n FROM search_docs").get() as { n: number };
		assert.equal(fts.n, docs.n);
	} finally {
		db.close();
	}
}

test("normalizeSearchText and tokenizeSearchQuery fold Vietnamese accents and đ/Đ safely", () => {
	assert.equal(normalizeSearchText("Đi học ĐẠI HỌC — chốt giá"), "di hoc dai hoc — chot gia");
	assert.deepEqual(tokenizeSearchQuery('  "Đi học"* OR (đại-học): học!!  '), [
		"di",
		"hoc",
		"or",
		"dai",
	]);
	assert.deepEqual(tokenizeSearchQuery("!!! *** ---"), []);
});

test("indexes bot and room messages with Vietnamese folding, skips non-answers, and survives plain and handoff resets", async () => {
	const root = makeTempDir("pot-msg-search-");
	const dataDir = path.join(root, "data");
	const rooms = createRooms();
	let bot = await openFauxBot(dataDir, {
		responses: [
			fauxAssistantMessage("Mình đã ghi nhận kế hoạch đi học đại học ở Đà Nẵng."),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo tool-hidden" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					{ type: "text", text: "Đang kiểm tra dữ liệu trung gian." },
					fauxToolCall("bash", { command: "echo tool-commentary-hidden" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("NOTHING_NEW"),
			fauxAssistantMessage("Lỗi mạng", { stopReason: "error" }),
			fauxAssistantMessage("Đã dừng", { stopReason: "aborted" }),
			fauxAssistantMessage("Báo cáo hoàn chỉnh sau khi đặt lại hội thoại."),
		],
	});
	try {
		rooms.attach(bot.harness);
		const alpha = await createBot(bot.harness, {
			slug: "alpha",
			name: "Alpha Helper",
			role: "Helper",
		});
		const beta = await createBot(bot.harness, {
			slug: "beta",
			name: "Beta",
			role: "Teammate",
		});

		const s1 = await alpha.conversation.submit(
			{ type: "input", content: "Nhắc tao lịch đi học ngày mai", requestId: "s-1" },
			ctx,
		);
		await s1.wait(ctx);

		// Append plain ResetEntry and handoff ResetEntry (with model) — owner search keeps visible history across both.
		await bot.harness.commit(async (tx) => {
			await tx.appendEntry(alpha.conversation.id, { kind: ResetEntry.kind, data: {} });
			await tx.appendEntry(alpha.conversation.id, {
				kind: ResetEntry.kind,
				data: {},
				model: [{ role: "user", content: [{ type: "text", text: "handoff" }], timestamp: 100 }],
			});
		}, ctx);

		// Quiet, error, and aborted assistant messages should not appear in results.
		for (let i = 0; i < 5; i++) {
			const sub = await alpha.conversation.submit(
				{ type: "input", content: `turn ${i + 2}`, requestId: `s-${i + 2}` },
				ctx,
			);
			await sub.wait(ctx);
		}

		// Create a room and write room messages directly into its log conversation.
		const room = await rooms.create({ title: "Nhóm học", members: ["alpha", "beta"] });
		// Also write into a member's room worker conversation — it must never leak into 1:1 bot search.
		const workerConvId = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, alpha.bot.slug, room.id),
			ctx,
		);
		assert.ok(workerConvId !== undefined);
		await bot.harness.commit(async (tx) => {
			await tx.appendEntry(workerConvId, {
				kind: "pibot.user",
				data: { text: "room-worker-secret-token", at: 1_700_000_000_500 },
			});
			await tx.appendEntry(room.logConversation as unknown as ConversationId, {
				kind: ROOM_MSG_KIND,
				data: { from: "user", text: "Ai đi cà phê ở Đà Lạt?", at: 1_700_000_000_000 },
			});
			await tx.appendEntry(room.logConversation as unknown as ConversationId, {
				kind: ROOM_MSG_KIND,
				data: {
					from: "beta",
					name: "Beta",
					text: "Để tao chuẩn bị lịch trình cà phê.",
					at: 1_700_000_001_000,
				},
			});
		}, ctx);

		await bot.search.flush();

		// Room worker conversation entries never leak into search.
		assert.equal(
			(await bot.search.search({ query: "room-worker-secret-token" })).results.length,
			0,
		);

		// Vietnamese accent-folded and đ/Đ query matches pre-reset history.
		const diHoc = await bot.search.search({ query: "di hoc dai hoc" });
		assert.equal(diHoc.results.length, 1);
		assert.equal(diHoc.results[0]?.kind, "bot");
		assert.equal(diHoc.results[0]?.target, "alpha");
		assert.equal(diHoc.results[0]?.targetName, "Alpha Helper");
		assert.match(diHoc.results[0]?.snippet ?? "", /Đà Nẵng/);

		// Post-reset message is indexed too.
		const postReset = await bot.search.search({ query: "hoan chinh" });
		assert.equal(postReset.results.length, 1);

		// Excluded stopReasons and quiet sentinels never show up.
		assert.equal((await bot.search.search({ query: "NOTHING_NEW" })).results.length, 0);
		assert.equal((await bot.search.search({ query: "Loi mang" })).results.length, 0);
		assert.equal((await bot.search.search({ query: "Da dung" })).results.length, 0);
		assert.equal((await bot.search.search({ query: "tool-hidden" })).results.length, 0);
		assert.equal((await bot.search.search({ query: "tool-commentary-hidden" })).results.length, 0);
		// toolUse commentary stays unindexed until closed turns expose commentary jump anchors.
		assert.equal((await bot.search.search({ query: "du lieu trung gian" })).results.length, 0);

		// FTS5 operator punctuation is quoted as literal text and never crashes.
		const special = await bot.search.search({ query: '"da lat" (ca-phe)*:' });
		assert.equal(special.results.length, 1);
		assert.equal(
			(await bot.search.search({ query: '"da lat" OR (ca-phe)* NEAR/2' })).results.length,
			0,
		);
		assert.equal((await bot.search.search({ query: "!!!" })).results.length, 0);

		// Deleting bot clears its 1:1 docs while keeping its historical room messages.
		await deleteBot(bot, beta.bot.slug);
		bot.notifications.forget(beta.bot.slug);
		await bot.search.flush();
		const roomCaPhe = await bot.search.search({ query: "ca phe" });
		assert.equal(roomCaPhe.results.length, 2);
		assert.ok(roomCaPhe.results.every((hit) => hit.kind === "room" && hit.target === room.id));

		checkFtsIntegrity(path.join(dataDir, "state"));

		// Close and reopen over the same SQLite dir — persisted index works immediately.
		await bot.close();
		bot = await openFauxBot(dataDir);
		await bot.search.flush();
		const afterRestart = await bot.search.search({ query: "da nang" });
		assert.equal(afterRestart.results.length, 1);
		assert.equal(afterRestart.results[0]?.target, "alpha");
		checkFtsIntegrity(path.join(dataDir, "state"));
	} finally {
		await bot.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("rebuilds cleanly when search.sqlite is corrupted with stale -wal/-shm files and handles manual pibot.sqlite rollback", async () => {
	const root = makeTempDir("pot-msg-search-heal-");
	const dataDir = path.join(root, "data");
	const stateDir = path.join(dataDir, "state");

	const first = await openFauxBot(dataDir, {
		responses: [fauxAssistantMessage("Câu trả lời cần khôi phục sau khi hỏng chỉ mục")],
	});
	try {
		const alpha = await createBot(first.harness, { slug: "alpha", role: "Helper" });
		const sub = await alpha.conversation.submit(
			{ type: "input", content: "Hãy ghi chú từ khoá phục hồi", requestId: "heal-1" },
			ctx,
		);
		await sub.wait(ctx);
		await first.search.flush();
	} finally {
		await first.close();
	}

	// Corrupt DB and leave stale WAL/SHM files behind.
	writeFileSync(path.join(stateDir, SEARCH_DB_FILE), "not-a-valid-sqlite-database");
	writeFileSync(path.join(stateDir, `${SEARCH_DB_FILE}-wal`), "stale-wal-garbage");
	writeFileSync(path.join(stateDir, `${SEARCH_DB_FILE}-shm`), "stale-shm-garbage");

	const second = await openFauxBot(dataDir);
	try {
		await second.search.flush();
		const res = await second.search.search({ query: "khoi phuc" });
		assert.ok(res.results.length >= 1);
		checkFtsIntegrity(stateDir);
	} finally {
		await second.close();
	}

	// Simulate manual pibot.sqlite rollback where stored watermark > newest entry id.
	const db = new DatabaseSync(path.join(stateDir, SEARCH_DB_FILE));
	try {
		db.prepare("UPDATE search_watermarks SET last_entry_id = 999999").run();
	} finally {
		db.close();
	}

	const third = await openFauxBot(dataDir);
	try {
		await third.search.flush();
		const res = await third.search.search({ query: "khoi phuc" });
		assert.ok(res.results.length >= 1);
		checkFtsIntegrity(stateDir);
	} finally {
		await third.close();
	}

	// Standalone open/close smoke check.
	const standalone = createMessageSearch({ stateDir });
	await standalone.close();
	rmSync(root, { recursive: true, force: true });
});
