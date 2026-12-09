// "Done while you were away" (Desk-lite) server API tests and read/latency measurements.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, EntryDraft, Harness } from "@earendil-works/pi-durable";
import { createBot, updateBot } from "../../src/core/bots.ts";
import type { BotHarness } from "../../src/core/harness.ts";
import { type Job, JobDoc, JobIndexDoc } from "../../src/core/job-store.ts";
import { ROUTINE_SKIP_NOTES } from "../../src/core/jobs.ts";
import { QUIET_SENTINEL } from "../../src/core/routine-store.ts";
import { SPEND_LIMIT_NOTE } from "../../src/core/usage.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { type DeskItem, deskApi, isDeskJob } from "../../src/web/desk-api.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, signIn, tempDir, until, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const DAY_MS = 24 * 60 * 60 * 1000;

class Clock {
	t = Date.UTC(2026, 10, 24, 12, 0);
	now = () => this.t;
}

async function seedEntry(
	bot: BotHarness,
	conversationId: ConversationId,
	text: string,
	at: number,
) {
	const conv = await bot.harness.conversation(conversationId, ctx);
	assert.ok(conv);
	return bot.harness.commit(
		(tx) =>
			tx.appendEntry(conversationId, {
				kind: "pibot.seed",
				data: { text, at },
			}),
		ctx,
	);
}

async function seedCompletedJob(
	bot: BotHarness,
	parent: ConversationId,
	options: {
		id: string;
		botSlug: string;
		kind: Job["kind"];
		status: Job["status"];
		title: string;
		summary?: string;
		error?: string;
		source?: string;
		routineReview?: boolean;
		routineNotify?: Job["routineNotify"];
		createdAt: number;
		endedAt: number;
		cardEntry?: number;
		resultStatus?: "done" | "queued";
	},
): Promise<{ resultEntry?: number }> {
	const conv = await bot.harness.conversation(parent, ctx);
	assert.ok(conv);
	let resultEntry: number | undefined;
	await bot.harness.commit(async (tx) => {
		const job = await tx.doc(JobDoc, parent, options.id, options.id);
		Object.assign(job, {
			id: options.id,
			bot: options.botSlug,
			kind: options.kind,
			title: options.title,
			prompt: "work",
			source: options.source ?? (options.kind === "routine" ? "routine:r1:1" : "tool:1"),
			status: options.status,
			createdAt: options.createdAt,
			startedAt: options.createdAt,
			endedAt: options.endedAt,
			summary: options.summary ?? "",
			error: options.error ?? "",
			...(options.routineReview ? { routineReview: true } : {}),
			...(options.routineNotify === undefined ? {} : { routineNotify: options.routineNotify }),
			...(options.cardEntry !== undefined ? { cardEntry: options.cardEntry } : {}),
		});
		const index = await tx.doc(JobIndexDoc, parent);
		if (!index.ids.includes(options.id)) index.ids.push(options.id);
		if (options.resultStatus === "queued") {
			await tx.createSubmission({
				type: "write",
				status: "queued",
				conversationId: parent,
				requestId: `job:${options.id}:result`,
			});
		} else {
			const entry = await tx.appendEntry(parent, {
				kind: "pibot.job-result",
				data: {
					jobId: options.id,
					title: options.title,
					status: options.status,
					summary: options.summary ?? "",
					at: options.endedAt,
				},
				model: [{ role: "user", content: options.summary ?? "", timestamp: options.endedAt }],
			} satisfies EntryDraft);
			await tx.createSubmission({
				type: "write",
				status: "done",
				conversationId: parent,
				requestId: `job:${options.id}:result`,
				entry: entry.id,
			});
			resultEntry = Number(entry.id);
		}
	}, ctx);
	return { resultEntry };
}

test("GET /api/desk enforces owner session, Host allowlist, and GET/HEAD only", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			assert.equal((await h.request("GET", "/api/desk", { cookie: false })).status, 401);
			assert.equal(
				(await h.request("GET", "/api/desk", { headers: { Host: "evil.example" } })).status,
				403,
			);
			assert.equal((await h.post("/api/desk", {})).status, 405);
			const head = await h.request("HEAD", "/api/desk");
			assert.equal(head.status, 200);
			const ok = await h.get("/api/desk");
			assert.equal(ok.status, 200);
			assert.equal(ok.text, '{"items":[]}');

			// Two consecutive polls with no change (even as the server clock advances) are byte-identical.
			clock.t += 30_000;
			const second = await h.get("/api/desk");
			assert.equal(second.status, 200);
			assert.equal(second.text, '{"items":[]}');
			assert.equal(second.text, ok.text);
		},
		{ now: clock.now },
	);
});

test("GET /api/desk returns byte-identical responses across unchanged polls when items are present", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const marker = await seedEntry(h.bot, h.bot.root.id, "seen", clock.now() - 10_000);
			h.bot.notifications.seen.advance("pi", Number(marker.id));
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j1",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Check suppliers",
				summary: "Found 3.",
				createdAt: clock.now() - 5_000,
				endedAt: clock.now() - 1_000,
			});
			const first = await h.get("/api/desk");
			assert.equal(first.status, 200);
			assert.deepEqual(
				(first.json.items as DeskItem[]).map((item) => item.jobId),
				["j1"],
			);
			clock.t += 30_000;
			const second = await h.get("/api/desk");
			assert.equal(second.status, 200);
			assert.deepEqual(
				(second.json.items as DeskItem[]).map((item) => item.jobId),
				["j1"],
			);
			assert.equal(second.text, first.text);
		},
		{ now: clock.now },
	);
});

test("isDeskJob enforces kind, status, 7-day window, and exclusion rules", () => {
	const now = Date.UTC(2026, 10, 24, 12, 0);
	const base: Job = {
		id: "j1",
		bot: "pi",
		conversation: 2,
		task: 1,
		kind: "user",
		title: "Task",
		prompt: "work",
		source: "tool:1",
		status: "done",
		createdAt: now - 10_000,
		startedAt: now - 9_000,
		endedAt: now - 1_000,
		deadlineMs: 60_000,
		checkIns: [],
		summary: "Done.",
		evidence: [],
		error: "",
		quiet: false,
		step: 0,
		followUps: [],
	};
	assert.equal(isDeskJob(base, now), true);
	assert.equal(isDeskJob({ ...base, kind: "delegated" }, now), false);
	assert.equal(isDeskJob({ ...base, endedAt: 0 }, now), false);
	assert.equal(isDeskJob({ ...base, endedAt: now - 7 * DAY_MS }, now), true);
	assert.equal(isDeskJob({ ...base, endedAt: now - 7 * DAY_MS - 1 }, now), false);
	assert.equal(
		isDeskJob({ ...base, kind: "routine", status: "failed", error: "timed out" }, now),
		true,
	);
	assert.equal(
		isDeskJob({ ...base, kind: "routine", status: "done", routineNotify: "silent" }, now),
		false,
	);
	assert.equal(
		isDeskJob(
			{ ...base, kind: "routine", status: "failed", error: "timed out", routineNotify: "silent" },
			now,
		),
		false,
	);
});

test("GET /api/desk lists finished user and routine jobs of multiple bots newest first with cleaned text and proper anchors", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: scout } = await createBot(h.bot.harness, {
				slug: "scout",
				name: "Scout",
			});

			// Seed initial seen markers on both bots before the new jobs finish.
			const piMarker = await seedEntry(h.bot, h.bot.root.id, "seen pi", clock.now() - 10_000);
			const scoutMarker = await seedEntry(h.bot, scout.id, "seen scout", clock.now() - 10_000);
			h.bot.notifications.seen.advance("pi", Number(piMarker.id));
			h.bot.notifications.seen.advance("scout", Number(scoutMarker.id));

			// Run a real user job on `pi` and a real scheduled routine job on `scout`.
			clock.t += 1_000;
			h.bot.faux.setResponses([
				fauxAssistantMessage("**Found 3 suppliers** with lower rates & `<special>`."),
				fauxAssistantMessage("Reported."),
			]);
			const piJobId = await h.bot.harness.commit(
				(tx) =>
					h.bot.jobs.ops.start(
						tx,
						h.bot.root.id,
						{
							title: `Check <20> suppliers\nsecond line`,
							prompt: "Check suppliers",
						},
						"user-req-1",
					),
				ctx,
			);
			await until(
				async () => (await h.bot.jobs.ops.read(h.bot.root.id, piJobId))?.status === "done",
			);
			await until(
				async () =>
					(
						await h.bot.harness.commit(
							(tx) => tx.submissionByRequest(h.bot.root.id, `job:${piJobId}:result`),
							ctx,
						)
					)?.status === "done",
			);

			clock.t += 5_000;
			h.bot.faux.setResponses([fauxAssistantMessage("Morning digest: 2 new items.")]);
			const scoutJobId = await h.bot.harness.commit(
				(tx) =>
					h.bot.jobs.ops.start(
						tx,
						scout.id,
						{
							title: "Morning digest",
							prompt: "Run morning digest",
							kind: "routine",
							routineId: "r1",
						},
						"routine:r1:100",
					),
				ctx,
			);
			await until(async () => (await h.bot.jobs.ops.read(scout.id, scoutJobId))?.status === "done");
			const scoutResultSub = await h.bot.harness.commit(
				(tx) => tx.submissionByRequest(scout.id, `job:${scoutJobId}:result`),
				ctx,
			);
			const piResultSub = await h.bot.harness.commit(
				(tx) => tx.submissionByRequest(h.bot.root.id, `job:${piJobId}:result`),
				ctx,
			);
			const piJob = await h.bot.jobs.ops.read(h.bot.root.id, piJobId);
			const scoutJob = await h.bot.jobs.ops.read(scout.id, scoutJobId);
			assert.ok(piJob && scoutJob);
			assert.equal(piResultSub?.type, "write");
			assert.equal(piResultSub?.status, "done");
			assert.equal(scoutResultSub?.type, "write");
			assert.equal(scoutResultSub?.status, "done");

			// Also seed a user job WITHOUT cardEntry on pi (older than the two above) to verify fallback anchor.
			const noCard = await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j99",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "No card entry job",
				summary: "Plain summary",
				createdAt: clock.now() - 8_000,
				endedAt: clock.now() - 8_000,
			});

			const res = await h.get("/api/desk");
			assert.equal(res.status, 200);
			const items = res.json.items as DeskItem[];
			assert.equal(items.length, 3);
			assert.deepEqual(
				items.map((item) => `${item.bot}:${item.jobId}`),
				[`scout:${scoutJobId}`, `pi:${piJobId}`, "pi:j99"],
				"newest first by endedAt",
			);

			// Scheduled routine anchor = result entry
			assert.deepEqual(items[0], {
				bot: "scout",
				jobId: scoutJobId,
				kind: "routine",
				status: "done",
				title: "Morning digest",
				summary: "Morning digest: 2 new items.",
				endedAt: scoutJob.endedAt,
				entry: Number(scoutResultSub.entry),
				fallbackEntry: Number(scoutResultSub.entry),
			});

			// User job anchor = cardEntry, fallbackEntry = result entry, literal angle brackets preserved
			assert.deepEqual(items[1], {
				bot: "pi",
				jobId: piJobId,
				kind: "user",
				status: "done",
				title: "Check <20> suppliers",
				summary: "Found 3 suppliers with lower rates & <special>.",
				endedAt: piJob.endedAt,
				entry: piJob.cardEntry,
				fallbackEntry: Number(piResultSub.entry),
			});

			// User job without cardEntry falls back to result entry
			assert.equal(items[2]?.entry, noCard.resultEntry);
			assert.equal(items[2]?.fallbackEntry, noCard.resultEntry);
		},
		{ now: clock.now },
	);
});

test("GET /api/desk lists failed jobs with empty summary and no error text, and lists restart-recovery failures", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	try {
		await withServer(
			async (h) => {
				const marker = await seedEntry(h.bot, h.bot.root.id, "seen", clock.now() - 10_000);
				h.bot.notifications.seen.advance("pi", Number(marker.id));

				// Explicit failed job with non-empty job.error and non-empty job.summary
				await seedCompletedJob(h.bot, h.bot.root.id, {
					id: "j1",
					botSlug: "pi",
					kind: "user",
					status: "failed",
					title: "Broken task",
					summary: "partial work that should not leak",
					error: "secret internal stack trace",
					createdAt: clock.now() - 3_000,
					endedAt: clock.now() - 2_000,
				});

				// Failed scheduled routine (non-skip error)
				const failedRoutine = await seedCompletedJob(h.bot, h.bot.root.id, {
					id: "j3",
					botSlug: "pi",
					kind: "routine",
					status: "failed",
					title: "Morning check",
					error: "timed out",
					createdAt: clock.now() - 1_800,
					endedAt: clock.now() - 1_200,
					cardEntry: 1,
				});
				assert.ok(failedRoutine.resultEntry !== undefined);

				// Orphaned active job that will be failed by restart recovery on reopen
				await h.bot.harness.commit(async (tx) => {
					Object.assign(await tx.doc(JobDoc, h.bot.root.id, "j2", "j2"), {
						id: "j2",
						bot: "pi",
						kind: "user",
						title: "Interrupted by crash",
						task: 999_999,
						status: "running",
						createdAt: clock.now() - 1_500,
						startedAt: clock.now() - 1_500,
					});
					const index = await tx.doc(JobIndexDoc, h.bot.root.id);
					index.ids.push("j2");
					index.activeIds.push("j2");
				}, ctx);
			},
			{ dataDir, now: clock.now },
		);

		// Reopen: openBotHarness runs jobs.revive() during startup, failing j2 with result submission.
		clock.t += 1_000;
		await withServer(
			async (h) => {
				const res = await h.get("/api/desk");
				assert.equal(res.status, 200);
				const items = res.json.items as Record<string, unknown>[];
				assert.equal(items.length, 3);
				assert.equal(items[0]?.jobId, "j2");
				assert.equal(items[0]?.status, "failed");
				assert.equal(items[0]?.summary, "");
				assert.equal("error" in (items[0] ?? {}), false);

				assert.equal(items[1]?.jobId, "j3");
				assert.equal(items[1]?.kind, "routine");
				assert.equal(items[1]?.status, "failed");
				assert.equal(items[1]?.summary, "");
				assert.equal(items[1]?.entry, items[1]?.fallbackEntry);
				assert.equal("error" in (items[1] ?? {}), false);

				assert.equal(items[2]?.jobId, "j1");
				assert.equal(items[2]?.status, "failed");
				assert.equal(items[2]?.summary, "");
				assert.equal("error" in (items[2] ?? {}), false);
				assert.doesNotMatch(res.text, /secret internal stack trace/);
				assert.doesNotMatch(res.text, /stopped unexpectedly/);
				assert.doesNotMatch(res.text, /timed out/);
			},
			{ dataDir, now: clock.now },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("GET /api/desk excludes cancelled, test runs, weekly reviews, routine skips, quiet runs, >7d old, hidden bots, and seen/unseen-marker bots", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: hiddenBot } = await createBot(h.bot.harness, {
				slug: "ghost",
				name: "Ghost",
			});
			await updateBot(h.bot.harness, "ghost", { hidden: true });
			const { conversation: unmarkedBot } = await createBot(h.bot.harness, {
				slug: "unmarked",
				name: "Unmarked",
			});

			const now = clock.now();

			// Seen markers on pi and ghost (not on unmarked)
			const piSeenEntry = await seedEntry(h.bot, h.bot.root.id, "seen", now - 20_000);
			h.bot.notifications.seen.advance("pi", Number(piSeenEntry.id));
			const ghostSeen = await seedEntry(h.bot, hiddenBot.id, "seen", now - 20_000);
			h.bot.notifications.seen.advance("ghost", Number(ghostSeen.id));

			// 1. Cancelled job (real stop)
			h.bot.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("slow", { ms: "500" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("late"),
			]);
			const cancelledId = await h.bot.harness.commit(
				(tx) =>
					h.bot.jobs.ops.start(
						tx,
						h.bot.root.id,
						{ title: "To cancel", prompt: "wait" },
						"cancel-req",
					),
				ctx,
			);
			await until(
				async () => (await h.bot.jobs.ops.read(h.bot.root.id, cancelledId))?.status === "running",
			);
			await h.post(`/api/bots/pi/jobs/${cancelledId}/stop`);

			// 2. Manual test run (:test:)
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j50",
				botSlug: "pi",
				kind: "routine",
				status: "done",
				title: "Test run",
				summary: "Test output",
				source: "routine:r1:test:1",
				createdAt: now - 5_000,
				endedAt: now - 5_000,
			});

			// 3. Weekly review (routineReview: true)
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j51",
				botSlug: "pi",
				kind: "routine",
				status: "done",
				title: "Weekly review",
				summary: "Routine review finished.",
				routineReview: true,
				createdAt: now - 5_000,
				endedAt: now - 5_000,
			});

			// 4. Routine skips ("bot busy too long" and SPEND_LIMIT_NOTE)
			for (const [idx, note] of ROUTINE_SKIP_NOTES.entries()) {
				await seedCompletedJob(h.bot, h.bot.root.id, {
					id: `j5${2 + idx}`,
					botSlug: "pi",
					kind: "routine",
					status: "failed",
					title: `Skipped ${idx}`,
					error: note,
					createdAt: now - 5_000,
					endedAt: now - 5_000,
				});
			}
			assert.ok(ROUTINE_SKIP_NOTES.includes(SPEND_LIMIT_NOTE));

			// 5. Scheduled run with NOTHING_NEW
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j54",
				botSlug: "pi",
				kind: "routine",
				status: "done",
				title: "Quiet check",
				summary: QUIET_SENTINEL,
				createdAt: now - 5_000,
				endedAt: now - 5_000,
			});

			// 6. Older than 7 days
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j55",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Too old",
				summary: "Old summary",
				createdAt: now - 8 * DAY_MS,
				endedAt: now - (7 * DAY_MS + 1),
			});

			// 7. Hidden bot job
			await seedCompletedJob(h.bot, hiddenBot.id, {
				id: "j1",
				botSlug: "ghost",
				kind: "user",
				status: "done",
				title: "Hidden bot work",
				summary: "Should be hidden",
				createdAt: now - 1_000,
				endedAt: now - 1_000,
			});

			// 8. Unmarked bot job (no seen marker)
			await seedCompletedJob(h.bot, unmarkedBot.id, {
				id: "j1",
				botSlug: "unmarked",
				kind: "user",
				status: "done",
				title: "Never viewed bot",
				summary: "No seen marker yet",
				createdAt: now - 1_000,
				endedAt: now - 1_000,
			});

			// 9. Jobs whose result entry is NOT newer than pi's seen marker (strictly older and equal)
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j56a",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Older than seen",
				summary: "Seen earlier",
				createdAt: now - 3_000,
				endedAt: now - 3_000,
			});
			const alreadySeen = await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j56",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Already read",
				summary: "Seen it",
				createdAt: now - 2_000,
				endedAt: now - 2_000,
			});
			assert.ok(alreadySeen.resultEntry !== undefined);
			h.bot.notifications.seen.advance("pi", alreadySeen.resultEntry);

			// Nothing above should be listed!
			const emptyRes = await h.get("/api/desk");
			assert.equal(emptyRes.status, 200);
			assert.deepEqual(emptyRes.json.items, []);

			// 10. Now add one eligible unseen job within 7 days (just under the boundary)
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j57",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Eligible job",
				summary: "Visible result",
				createdAt: now - 10 * DAY_MS, // created > 7d ago, finished within 7d
				endedAt: now - (7 * DAY_MS - 1_000),
			});
			const oneRes = await h.get("/api/desk");
			assert.equal(oneRes.status, 200);
			assert.deepEqual(
				(oneRes.json.items as DeskItem[]).map((i) => i.jobId),
				["j57"],
			);
		},
		{ now: clock.now, slowToolMs: 50 },
	);
});

test("GET /api/desk omits a job while its result submission is queued and lists it once done", async () => {
	const clock = new Clock();
	let releaseParent!: () => void;
	const parentGate = new Promise<void>((resolve) => {
		releaseParent = resolve;
	});
	const parentWaitStep: FauxResponseStep = async () => {
		await parentGate;
		return fauxAssistantMessage("Parent turn done.");
	};

	await withServer(
		async (h) => {
			const marker = await seedEntry(h.bot, h.bot.root.id, "seen", clock.now() - 10_000);
			h.bot.notifications.seen.advance("pi", Number(marker.id));

			// Hold the parent conversation busy so any passive write submission queues in InboxDoc.
			h.bot.faux.setResponses([parentWaitStep]);
			const parentTurn = await h.bot.root.submit(
				{ type: "input", content: "Hold parent busy", requestId: "busy-parent" },
				ctx,
			);
			await until(
				async () =>
					(
						await h.bot.harness.commit(
							(tx) => tx.submissionByRequest(h.bot.root.id, "busy-parent"),
							ctx,
						)
					)?.status === "placed",
			);

			// Admit a job result while parent is busy -> submission is `queued`.
			await h.bot.harness.commit(async (tx) => {
				const job = await tx.doc(JobDoc, h.bot.root.id, "j1", "j1");
				Object.assign(job, {
					id: "j1",
					bot: "pi",
					kind: "user",
					title: "Queued result job",
					prompt: "work",
					source: "tool:1",
					status: "done",
					createdAt: clock.now() - 1_000,
					startedAt: clock.now() - 1_000,
					endedAt: clock.now(),
					summary: "Finished while parent busy",
					error: "",
				});
				(await tx.doc(JobIndexDoc, h.bot.root.id)).ids.push("j1");
				await h.bot.root.admit(tx, {
					type: "write",
					requestId: "job:j1:result",
					entry: {
						kind: "pibot.job-result",
						data: {
							jobId: "j1",
							title: "Queued result job",
							status: "done",
							summary: "Finished while parent busy",
						},
						model: [
							{ role: "user", content: "Finished while parent busy", timestamp: clock.now() },
						],
					},
				});
			}, ctx);

			const queuedSub = await h.bot.harness.commit(
				(tx) => tx.submissionByRequest(h.bot.root.id, "job:j1:result"),
				ctx,
			);
			assert.equal(queuedSub?.status, "queued");
			assert.deepEqual((await h.get("/api/desk")).json.items, []);

			// Release parent -> queued write places and becomes `done`.
			releaseParent();
			await parentTurn.wait(ctx);
			await h.bot.root.waitForIdle(ctx);

			const doneSub = await h.bot.harness.commit(
				(tx) => tx.submissionByRequest(h.bot.root.id, "job:j1:result"),
				ctx,
			);
			assert.equal(doneSub?.status, "done");

			const res = await h.get("/api/desk");
			assert.equal(res.status, 200);
			assert.deepEqual(
				(res.json.items as DeskItem[]).map((i) => i.jobId),
				["j1"],
			);
		},
		{ now: clock.now },
	);
});

test("GET /api/desk scans all retained non-active ids and applies the 20-item cap after filtering", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const now = clock.now();
			const marker = await seedEntry(h.bot, h.bot.root.id, "seen", now - 100_000);
			h.bot.notifications.seen.advance("pi", Number(marker.id));

			// Create 52 non-active jobs: j1..j52. j1 and j2 sit beyond the newest 50 non-active ids.
			for (let i = 1; i <= 52; i++) {
				// Make j3..j27 (25 jobs) eligible and j28..j52 (25 jobs) ineligible (cancelled),
				// so there are 25 eligible jobs -> cap of 20 keeps j27..j8!
				const isCancelled = i >= 28;
				await seedCompletedJob(h.bot, h.bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: "user",
					status: isCancelled ? "cancelled" : "done",
					title: `Job ${i}`,
					summary: `Summary ${i}`,
					createdAt: now - (60 - i) * 1_000,
					endedAt: now - (60 - i) * 1_000,
				});
			}

			// Also add an active job `j53` in activeIds.
			await h.bot.harness.commit(async (tx) => {
				const job = await tx.doc(JobDoc, h.bot.root.id, "j53", "j53");
				Object.assign(job, {
					id: "j53",
					bot: "pi",
					kind: "user",
					status: "running",
					title: "Still running",
					createdAt: now,
					startedAt: now,
				});
				const index = await tx.doc(JobIndexDoc, h.bot.root.id);
				index.ids.push("j53");
				index.activeIds.push("j53");
			}, ctx);

			const res = await h.get("/api/desk");
			assert.equal(res.status, 200);
			const items = res.json.items as DeskItem[];
			assert.equal(items.length, 20);
			assert.deepEqual(
				items.map((item) => item.jobId),
				Array.from({ length: 20 }, (_, idx) => `j${27 - idx}`),
			);

			// Add 50 more ineligible jobs after j53, plus one older eligible unseen job `j0` at the front of ids:
			// scanning all retained ids still finds `j0` behind >50 newer ineligible jobs.
			await h.bot.harness.commit(async (tx) => {
				const index = await tx.doc(JobIndexDoc, h.bot.root.id);
				index.ids.unshift("j0");
			}, ctx);
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j0",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Old unseen job",
				summary: "Found past 50",
				createdAt: now - 120_000,
				endedAt: now,
			});
			for (let i = 54; i <= 103; i++) {
				await seedCompletedJob(h.bot, h.bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: "user",
					status: "cancelled",
					title: `Cancelled ${i}`,
					createdAt: now,
					endedAt: now,
				});
			}
			const complete = await h.get("/api/desk");
			assert.equal(complete.status, 200);
			const completeIds = (complete.json.items as DeskItem[]).map((item) => item.jobId);
			assert.equal(completeIds.length, 20);
			assert.equal(completeIds[0], "j0", "j0 behind >50 newer cancelled jobs is still returned");
		},
		{ now: clock.now },
	);
});

type ReadCounts = {
	registry: number;
	index: number;
	jobs: number;
	submissions: number;
};

function wrapBotReads(bot: BotHarness): {
	wrappedBot: BotHarness;
	counts: ReadCounts;
	reset: () => void;
} {
	const counts: ReadCounts = { registry: 0, index: 0, jobs: 0, submissions: 0 };
	const harnessProxy = new Proxy(bot.harness, {
		get(target, prop) {
			if (prop === "snapshot") {
				return async (
					token: { definition?: { kind?: string } },
					...args: unknown[]
				): Promise<unknown> => {
					const kind = token.definition?.kind;
					if (kind === "pibot.bots" || kind === "pibot.bot") counts.registry++;
					else if (kind === "pibot.job-index") counts.index++;
					else if (kind === "pibot.job") counts.jobs++;
					return (target.snapshot as (...a: unknown[]) => Promise<unknown>)(token, ...args);
				};
			}
			if (prop === "commit") {
				return async (
					change: (tx: unknown) => Promise<unknown>,
					...args: unknown[]
				): Promise<unknown> => {
					return (target.commit as (...a: unknown[]) => Promise<unknown>)(
						(tx: object) => {
							const txProxy = new Proxy(tx, {
								get(txTarget, txProp) {
									if (txProp === "submissionByRequest") {
										return async (...sArgs: unknown[]): Promise<unknown> => {
											counts.submissions++;
											return (
												txTarget as { submissionByRequest: (...a: unknown[]) => Promise<unknown> }
											).submissionByRequest(...sArgs);
										};
									}
									const value = Reflect.get(txTarget, txProp, txTarget);
									return typeof value === "function" ? value.bind(txTarget) : value;
								},
							});
							return change(txProxy);
						},
						...args,
					);
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Harness;

	const wrappedBot: BotHarness = { ...bot, harness: harnessProxy };
	return {
		wrappedBot,
		counts,
		reset: () => {
			counts.registry = 0;
			counts.index = 0;
			counts.jobs = 0;
			counts.submissions = 0;
		},
	};
}

async function measureFixture(
	name: string,
	nowMs: number,
	setup: (bot: BotHarness) => Promise<void>,
): Promise<{
	fixture: string;
	items: DeskItem[];
	reads: ReadCounts;
	coldMs: number;
	warmMs: number;
	httpColdMs: number;
	httpWarmMs: number;
}> {
	const dataDir = tempDir();
	try {
		const initial = await openFauxBot(dataDir, { now: () => nowMs });
		try {
			await setup(initial);
		} finally {
			await initial.close();
		}

		// Measure live GET /api/desk (cold = fresh openFauxBot, warm = second request)
		let httpColdMs = 0;
		let httpWarmMs = 0;
		let httpCounts: ReadCounts = { registry: 0, index: 0, jobs: 0, submissions: 0 };
		let httpItems: DeskItem[] = [];
		{
			const bot = await openFauxBot(dataDir, { now: () => nowMs });
			const { wrappedBot, counts, reset } = wrapBotReads(bot);
			const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
			const web = await startWebServer({
				bot: wrappedBot,
				auth,
				host: "127.0.0.1",
				port: 0,
				log: () => {},
			});
			try {
				const cookie = await signIn(web);
				const headers = { Host: new URL(web.url).host, Cookie: cookie };
				reset();
				const t0 = performance.now();
				const coldReply = await httpRequest(`${web.url}/api/desk`, "GET", headers);
				httpColdMs = performance.now() - t0;
				assert.equal(coldReply.status, 200);
				httpItems = coldReply.json.items as DeskItem[];
				httpCounts = { ...counts };

				reset();
				const t1 = performance.now();
				const warmReply = await httpRequest(`${web.url}/api/desk`, "GET", headers);
				httpWarmMs = performance.now() - t1;
				assert.equal(warmReply.status, 200);
			} finally {
				await web.close();
				await bot.close();
			}
		}

		// Measure handler directly (cold = fresh openFauxBot, warm = second call)
		const bot = await openFauxBot(dataDir, { now: () => nowMs });
		try {
			const { wrappedBot, counts, reset } = wrapBotReads(bot);
			reset();
			const t0 = performance.now();
			const cold = await deskApi(wrappedBot);
			const coldMs = performance.now() - t0;
			const coldCounts = { ...counts };
			assert.deepEqual(coldCounts, httpCounts);
			assert.equal((cold.json as { items: unknown[] }).items.length, httpItems.length);

			reset();
			const t1 = performance.now();
			await deskApi(wrappedBot);
			const warmMs = performance.now() - t1;

			return {
				fixture: name,
				items: httpItems,
				reads: coldCounts,
				coldMs,
				warmMs,
				httpColdMs,
				httpWarmMs,
			};
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

test("measurement: Desk completeness, logical reads, and cold/warm latency across four fixtures", async (t) => {
	const clock = new Clock();
	const now = clock.now();

	const rows = [
		await measureFixture("1. empty index", now, async (bot) => {
			const marker = await seedEntry(bot, bot.root.id, "seen", now - 10_000);
			bot.notifications.seen.advance("pi", Number(marker.id));
		}),
		await measureFixture("2. full index (200 eligible)", now, async (bot) => {
			const marker = await seedEntry(bot, bot.root.id, "seen", now - 100_000);
			bot.notifications.seen.advance("pi", Number(marker.id));
			for (let i = 1; i <= 200; i++) {
				await seedCompletedJob(bot, bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: i % 2 === 0 ? "routine" : "user",
					status: "done",
					title: `Job ${i}`,
					summary: `Summary for job ${i}`,
					createdAt: now - (300 - i) * 1_000,
					endedAt: now - (300 - i) * 1_000,
				});
			}
		}),
		await measureFixture("3. >50 newer ineligible/seen before good", now, async (bot) => {
			// Put j1 first in JobIndexDoc.ids, then 30 already-seen jobs (j2..j31) and 30 ineligible jobs (j32..j61).
			// j1 finishes LAST so its result entry is newer than the seen marker set after j31.
			await bot.harness.commit(async (tx) => {
				const index = await tx.doc(JobIndexDoc, bot.root.id);
				index.ids.push("j1");
			}, ctx);
			let lastSeenEntry = 0;
			for (let i = 2; i <= 31; i++) {
				const seeded = await seedCompletedJob(bot, bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: "user",
					status: "done",
					title: `Seen job ${i}`,
					summary: `Already seen ${i}`,
					createdAt: now - (80 - i) * 1_000,
					endedAt: now - (80 - i) * 1_000,
				});
				lastSeenEntry = seeded.resultEntry ?? lastSeenEntry;
			}
			bot.notifications.seen.advance("pi", lastSeenEntry);
			for (let i = 32; i <= 46; i++) {
				await seedCompletedJob(bot, bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: "routine",
					status: "done",
					title: `Quiet ${i}`,
					summary: QUIET_SENTINEL,
					createdAt: now - (80 - i) * 1_000,
					endedAt: now - (80 - i) * 1_000,
				});
			}
			for (let i = 47; i <= 61; i++) {
				await seedCompletedJob(bot, bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: "user",
					status: "cancelled",
					title: `Cancelled ${i}`,
					createdAt: now - (80 - i) * 1_000,
					endedAt: now - (80 - i) * 1_000,
				});
			}
			await seedCompletedJob(bot, bot.root.id, {
				id: "j1",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Good old-id unseen job",
				summary: "Found it",
				createdAt: now - 90_000,
				endedAt: now - 1_000,
			});
		}),
		await measureFixture("4. created >7d ago, finished recently", now, async (bot) => {
			const marker = await seedEntry(bot, bot.root.id, "seen", now - 20_000);
			bot.notifications.seen.advance("pi", Number(marker.id));
			await seedCompletedJob(bot, bot.root.id, {
				id: "j1",
				botSlug: "pi",
				kind: "user",
				status: "done",
				title: "Long-running job",
				summary: "Finally finished today",
				createdAt: now - 10 * DAY_MS,
				endedAt: now - 1_000,
			});
			for (let i = 2; i <= 25; i++) {
				await seedCompletedJob(bot, bot.root.id, {
					id: `j${i}`,
					botSlug: "pi",
					kind: "user",
					status: "done",
					title: `Old job ${i}`,
					summary: `Old ${i}`,
					createdAt: now - 9 * DAY_MS + i * 1_000,
					endedAt: now - 8 * DAY_MS + i * 1_000,
				});
			}
		}),
	];

	const lines = [
		"Fixture                                  | Items | Reg | Idx | Jobs | Subs | Cold ms | Warm ms | HTTP Cold | HTTP Warm",
		"-----------------------------------------+-------+-----+-----+------+------+---------+---------+-----------+----------",
		...rows.map((r) =>
			[
				r.fixture.padEnd(40),
				String(r.items.length).padStart(5),
				String(r.reads.registry).padStart(3),
				String(r.reads.index).padStart(3),
				String(r.reads.jobs).padStart(4),
				String(r.reads.submissions).padStart(4),
				r.coldMs.toFixed(2).padStart(7),
				r.warmMs.toFixed(2).padStart(7),
				r.httpColdMs.toFixed(2).padStart(9),
				r.httpWarmMs.toFixed(2).padStart(9),
			].join(" | "),
		),
	];
	// The spec reporter prints every t.diagnostic to stdout, so the table only appears with PI_BOT_DESK_TIMING=1.
	if (process.env.PI_BOT_DESK_TIMING === "1") t.diagnostic(`\n${lines.join("\n")}\n`);
	assert.equal(rows[0]?.items.length, 0);
	assert.equal(rows[1]?.items.length, 20);
	assert.deepEqual(
		rows[2]?.items.map((item) => item.jobId),
		["j1"],
		"fixture 3 returns its one good result behind >50 newer ineligible/seen jobs",
	);
	assert.deepEqual(
		rows[3]?.items.map((item) => item.jobId),
		["j1"],
	);
});

test("GET /api/desk excludes silent routine jobs (done and failed)", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const now = clock.now();
			const marker = await seedEntry(h.bot, h.bot.root.id, "seen", now - 20_000);
			h.bot.notifications.seen.advance("pi", Number(marker.id));

			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j-silent-done",
				botSlug: "pi",
				kind: "routine",
				status: "done",
				title: "Silent monitor",
				summary: "Found 5 logs.",
				routineNotify: "silent",
				createdAt: now - 5_000,
				endedAt: now - 4_000,
			});
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j-silent-fail",
				botSlug: "pi",
				kind: "routine",
				status: "failed",
				title: "Silent failing monitor",
				error: "timed out",
				routineNotify: "silent",
				createdAt: now - 3_000,
				endedAt: now - 2_000,
			});
			await seedCompletedJob(h.bot, h.bot.root.id, {
				id: "j-loud",
				botSlug: "pi",
				kind: "routine",
				status: "done",
				title: "Morning digest",
				summary: "Ready.",
				routineNotify: "always",
				createdAt: now - 1_500,
				endedAt: now - 1_000,
			});

			const res = await h.get("/api/desk");
			assert.equal(res.status, 200);
			assert.deepEqual(
				(res.json.items as DeskItem[]).map((item) => item.jobId),
				["j-loud"],
			);
		},
		{ now: clock.now },
	);
});
