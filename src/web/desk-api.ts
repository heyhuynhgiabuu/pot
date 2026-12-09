// "Done while you were away" (Desk-lite) owner API: finished background jobs and scheduled routines the owner has not
// seen yet. Result entry lookup uses `Tx.submissionByRequest` (node_modules/@earendil-works/pi-durable/dist/types.d.ts:959),
// because `Harness` extends `Session` without exposing it; `SubmissionRecord` of type `"write"` (`dist/types.d.ts:529-550`)
// is `"queued"` (no entry), `"done"` (with `entry`), or `"unanswered"`.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { listBots } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { type Job, JobIndexDoc, readJob } from "../core/job-store.ts";
import { ROUTINE_SKIP_NOTES } from "../core/jobs.ts";
import { isQuietAnswer } from "../core/routines.ts";
import { plainOneLine } from "../core/text.ts";
import type { ApiResult } from "./api.ts";
import { previewText } from "./dto.ts";

const ctx = BACKGROUND_CONTEXT;

const DESK_MAX_ITEMS = 20;
const DESK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** One finished job or scheduled routine run shown under "Done while you were away". */
export type DeskItem = {
	bot: string;
	jobId: string;
	kind: "user" | "routine";
	status: "done" | "failed";
	title: string;
	summary: string;
	endedAt: number;
	entry: number;
	fallbackEntry: number;
};

/** `GET /api/desk` response payload. */
export type DeskList = { items: DeskItem[] };

type CandidateGroup = {
	slug: string;
	parent: ConversationId;
	seen: number;
	jobs: readonly Readonly<Job>[];
};

async function collectDeskItems(bot: BotHarness): Promise<DeskItem[]> {
	const now = bot.now();
	const candidates: CandidateGroup[] = [];

	for (const record of await listBots(bot.harness)) {
		if (record.hidden) continue;
		const seen = bot.notifications.seen.get(record.slug);
		if (seen === undefined) continue;
		const index = await bot.harness.snapshot(JobIndexDoc, record.conversationId, ctx);
		const active = new Set(index?.activeIds);
		const recent = [...(index?.ids ?? [])].reverse().filter((id) => !active.has(id));
		if (recent.length === 0) continue;
		const loaded = await Promise.all(
			recent.map((id) => readJob(bot.harness, record.conversationId, id)),
		);
		const jobs = loaded.filter(
			(job): job is Readonly<Job> => job !== undefined && isDeskJob(job, now),
		);
		if (jobs.length > 0) {
			candidates.push({ slug: record.slug, parent: record.conversationId, seen, jobs });
		}
	}

	const items: DeskItem[] = [];
	if (candidates.length > 0) {
		for (const { slug, seen, job, resultEntry } of await resultEntries(bot, candidates)) {
			if (resultEntry === undefined || resultEntry <= seen) continue;
			const kind = job.kind === "routine" ? "routine" : "user";
			const status = job.status === "failed" ? "failed" : "done";
			const entry =
				kind === "routine"
					? resultEntry
					: job.cardEntry !== undefined && job.cardEntry > 0
						? job.cardEntry
						: resultEntry;
			items.push({
				bot: slug,
				jobId: job.id,
				kind,
				status,
				title: plainOneLine(job.title, 120),
				summary: status === "done" ? previewText(job.summary) : "",
				endedAt: job.endedAt,
				entry,
				fallbackEntry: resultEntry,
			});
		}
	}

	items.sort((a, b) => b.endedAt - a.endedAt || b.fallbackEntry - a.fallbackEntry);
	return items.slice(0, DESK_MAX_ITEMS);
}

/** Count unseen failed background jobs/routines currently surfaced by Desk. */
export async function deskFailedCount(bot: BotHarness): Promise<number> {
	const items = await collectDeskItems(bot);
	return items.filter((item) => item.status === "failed").length;
}

/**
 * `GET /api/desk`: finished user jobs and scheduled routines newer than each bot's seen marker, newest first.
 * Scans every retained non-active id (<=200/bot; reading all 200 took 8.2 ms cold / 1.6 ms warm in
 * test/web/desk-api.test.ts, whereas a 50-id bound missed older unseen work behind >50 newer ineligible jobs).
 */
export async function deskApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: { items: await collectDeskItems(bot) } satisfies DeskList };
}

/** Whether `job` is an eligible finished user job or scheduled routine within the 7-day Desk window. */
export function isDeskJob(job: Readonly<Job>, now: number): boolean {
	if (job.kind !== "user" && job.kind !== "routine") return false;
	if (job.status !== "done" && job.status !== "failed") return false;
	if (job.endedAt <= 0 || now - job.endedAt > DESK_WINDOW_MS) return false;
	if (job.source.includes(":test:")) return false;
	if (job.routineReview) return false;
	if (job.routineNotify === "silent") return false;
	if (job.kind === "routine" && job.status === "failed" && ROUTINE_SKIP_NOTES.includes(job.error))
		return false;
	if (job.kind === "routine" && job.status === "done" && isQuietAnswer(job.summary)) return false;
	return true;
}

async function resultEntries(
	bot: BotHarness,
	groups: readonly CandidateGroup[],
): Promise<{ slug: string; seen: number; job: Readonly<Job>; resultEntry: number | undefined }[]> {
	return bot.harness.commit(async (tx) => {
		const out: {
			slug: string;
			seen: number;
			job: Readonly<Job>;
			resultEntry: number | undefined;
		}[] = [];
		for (const group of groups) {
			for (const job of group.jobs) {
				const submission = await tx.submissionByRequest(group.parent, `job:${job.id}:result`);
				out.push({
					slug: group.slug,
					seen: group.seen,
					job,
					resultEntry:
						submission?.type === "write" && submission.status === "done"
							? Number(submission.entry)
							: undefined,
				});
			}
		}
		return out;
	}, ctx);
}
