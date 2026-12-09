// "Running now" server list: GET /api/jobs keeps `active` and adds the queued and running tasks (jobCountApi).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createBot, listBots, updateBot } from "../../src/core/bots.ts";
import type { BotHarness } from "../../src/core/harness.ts";
import { type Job, JobDoc, JobIndexDoc } from "../../src/core/job-store.ts";
import { jobCountApi, type RunningJobDto } from "../../src/web/jobs-api.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { jobFixture } from "../helpers/jobs-fixture.ts";

const ctx = BACKGROUND_CONTEXT;

/** Store one job as an active (or finished) record on `parent`, the way the job store keeps it. */
async function seed(
	bot: BotHarness,
	parent: ConversationId,
	slug: string,
	id: string,
	extra: Partial<Job>,
): Promise<void> {
	await bot.harness.commit(async (tx) => {
		const job = await tx.doc(JobDoc, parent, id, id);
		Object.assign(job, {
			id,
			bot: slug,
			title: `Task ${id}`,
			prompt: "work",
			source: `tool:${slug}:${id}`,
			status: "running",
			kind: "user",
			createdAt: 1_000,
			startedAt: 2_000,
			cardEntry: 7,
			...extra,
		});
		const index = await tx.doc(JobIndexDoc, parent);
		index.ids.push(id);
		if (["queued", "running", "needs-you"].includes(job.status)) index.activeIds.push(id);
	}, ctx);
}

async function listed(bot: BotHarness) {
	const { json } = await jobCountApi(bot);
	return json as { active: number; running: RunningJobDto[]; more?: number };
}

test("GET /api/jobs lists only queued and running tasks (hidden bots too), keeps `active`, oldest start first", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-running-"));
	const bot = await openFauxBot(dir);
	try {
		await createBot(bot.harness, { slug: "scout", name: "Scout" });
		const scout = (await listBots(bot.harness)).find((record) => record.slug === "scout");
		assert.ok(scout);
		await updateBot(bot.harness, "scout", { hidden: true });
		const pi = bot.root.id;
		await seed(bot, pi, "pi", "j1", { startedAt: 5_000, createdAt: 4_000 });
		await seed(bot, pi, "pi", "j2", { status: "queued", startedAt: 0, createdAt: 3_000 });
		await seed(bot, pi, "pi", "j3", { status: "needs-you" });
		await seed(bot, pi, "pi", "j4", { status: "done" });
		await seed(bot, pi, "pi", "j5", { status: "cancelled" });
		await seed(bot, scout.conversationId, "scout", "j1", {
			kind: "delegated",
			startedAt: 1_500,
			cardEntry: 9,
			title: "From <Pi>\nsecond line",
		});
		const answer = await listed(bot);
		assert.equal(answer.active, 4, "needs-you still counts, as before");
		assert.deepEqual(
			answer.running.map((row) => [row.bot, row.id, row.status, row.startedAt]),
			[
				["scout", "j1", "running", 1_500],
				["pi", "j2", "queued", 3_000],
				["pi", "j1", "running", 5_000],
			],
		);
		assert.equal(answer.more, undefined);
		const delegated = answer.running[0] as RunningJobDto;
		assert.equal(delegated.kind, "delegated");
		assert.equal(delegated.entry, 9);
		assert.equal(
			delegated.title,
			"From <Pi>",
			"one clean line, angle brackets kept for React text",
		);
		assert.equal(JSON.stringify(answer).includes("prompt"), false);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a scheduled routine has no chat entry to jump to; the newest check-in note is cut to 120 characters", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-running-"));
	const bot = await openFauxBot(dir);
	try {
		const pi = bot.root.id;
		await seed(bot, pi, "pi", "j1", { kind: "routine", source: "routine:r1:1" });
		await seed(bot, pi, "pi", "j2", {
			startedAt: 3_000,
			checkIns: [
				{ at: 1, note: "old note" },
				{ at: 2, note: `${"x".repeat(300)}\nsecond line` },
			],
		});
		const [routine, user] = (await listed(bot)).running as [RunningJobDto, RunningJobDto];
		assert.equal(routine.kind, "routine");
		assert.equal("entry" in routine, false);
		assert.equal("note" in routine, false);
		assert.equal(user.entry, 7);
		assert.equal(user.note, `${"x".repeat(120)}…`);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("more than 20 tasks: 20 rows, `more` says how many are left, `active` counts all", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-running-"));
	const bot = await openFauxBot(dir);
	try {
		for (let n = 1; n <= 23; n++) {
			await seed(bot, bot.root.id, "pi", `j${n}`, { startedAt: 1_000 + n });
		}
		const answer = await listed(bot);
		assert.equal(answer.active, 23);
		assert.equal(answer.running.length, 20);
		assert.equal(answer.more, 3);
		assert.equal((answer.running[0] as RunningJobDto).id, "j1");
		assert.equal((answer.running[19] as RunningJobDto).id, "j20");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restart: reopening the harness over the same SQLite file still lists the stored running job", async () => {
	await jobFixture(async (f) => {
		const id = await f.start("test:restart");
		await f.wait(async () => (await listed(f.bot())).running.some((row) => row.id === id));
		const before = await listed(f.bot());
		assert.equal(before.active, 1);
		await f.reopen();
		const after = await listed(f.bot());
		assert.equal(after.active, 1);
		assert.deepEqual(
			after.running.map((row) => [row.bot, row.id, row.title, row.kind]),
			[["pi", id, "Research", "user"]],
		);
		assert.equal(
			(after.running[0] as RunningJobDto).startedAt,
			(before.running[0] as RunningJobDto).startedAt,
		);
	});
});
