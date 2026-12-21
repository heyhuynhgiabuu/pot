// Jobs S5 owner API. Resolve jobs through the URL bot's parent conversation before reading any child data.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryId } from "@earendil-works/pi-durable";
import { listBots } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { type Job, JobIndexDoc, jobTerminal, readJob } from "../core/job-store.ts";
import { JobFollowUpError } from "../core/jobs.ts";
import { isQuietAnswer } from "../core/routines.ts";
import { readRunReceipt } from "../core/run-receipt.ts";
import { stopJob } from "../core/stop-all.ts";
import { plainOneLine } from "../core/text.ts";
import { type ApiResult, pageParams, resolveBot } from "./api.ts";
import { entryDtos } from "./dto.ts";
import { HttpError } from "./http.ts";

const ctx = BACKGROUND_CONTEXT;
const RECENT = 50;

function jobDto(job: Readonly<Job>) {
	const quiet =
		job.kind === "routine" &&
		!job.source.includes(":test:") &&
		job.status === "done" &&
		isQuietAnswer(job.summary);
	return {
		id: job.id,
		title: job.title,
		status: job.status,
		createdAt: job.createdAt,
		startedAt: job.startedAt,
		endedAt: job.endedAt,
		checkIns: job.checkIns,
		cardEntry: job.cardEntry,
		hasTranscript: job.conversation !== 0,
		summary: quiet ? "" : job.summary || job.error,
		quiet,
		...(job.model ? { model: job.model } : {}),
	};
}

async function resolveJob(bot: BotHarness, slug: string, id: string) {
	const { record } = await resolveBot(bot, slug);
	const job = /^j[1-9][0-9]{0,14}$/.test(id)
		? await readJob(bot.harness, record.conversationId, id)
		: undefined;
	if (job?.bot !== record.slug) throw new HttpError(404, "No such job for this bot.");
	return { parent: record.conversationId, job, connectors: record.connectors };
}

/** One queued or running task in the sidebar's "Running now" list. */
export type RunningJobDto = {
	bot: string;
	id: string;
	title: string;
	/** `JobKind`: a task the owner asked for, a scheduled routine, or work another bot handed over. */
	kind: Job["kind"];
	status: "queued" | "running";
	/** When it started; a queued task has not started, so this is when it was created. */
	startedAt: number;
	/** The chat entry of its card, when the chat shows one (a scheduled routine's start is hidden there). */
	entry?: number;
	/** The newest check-in note, one line, cut to NOTE_MAX characters here so a long note never leaves the server. */
	note?: string;
};

const RUNNING_MAX = 20;
const TITLE_MAX = 120;
const NOTE_MAX = 120;

/**
 * `GET /api/jobs`: `active` counts every active job across the owner's bots (needs-you ones too, as before) and
 * `running` lists up to 20 of the queued and running ones, oldest start first, hidden bots included; `more` is how
 * many did not fit. A job waiting for the owner is left out: Needs you owns that count.
 */
export async function jobCountApi(bot: BotHarness): Promise<ApiResult> {
	const bots = await listBots(bot.harness);
	let active = 0;
	const rows: RunningJobDto[] = [];
	for (const { slug, conversationId } of bots) {
		const index = await bot.harness.snapshot(JobIndexDoc, conversationId, ctx);
		const ids = index?.activeIds ?? [];
		active += ids.length;
		for (const id of ids) {
			const job = await readJob(bot.harness, conversationId, id);
			if (job?.status !== "queued" && job?.status !== "running") continue;
			const latest = job.checkIns.at(-1);
			const shownInChat = job.kind !== "routine" || job.source.includes(":test:");
			rows.push({
				bot: slug,
				id: job.id,
				title: plainOneLine(job.title, TITLE_MAX),
				kind: job.kind,
				status: job.status,
				startedAt: job.startedAt || job.createdAt,
				...(shownInChat && job.cardEntry !== undefined && job.cardEntry > 0
					? { entry: job.cardEntry }
					: {}),
				...(latest && plainOneLine(latest.note, NOTE_MAX)
					? { note: plainOneLine(latest.note, NOTE_MAX) }
					: {}),
			});
		}
	}
	rows.sort(
		(a, b) => a.startedAt - b.startedAt || a.bot.localeCompare(b.bot) || a.id.localeCompare(b.id),
	);
	return {
		status: 200,
		json: {
			active,
			running: rows.slice(0, RUNNING_MAX),
			...(rows.length > RUNNING_MAX ? { more: rows.length - RUNNING_MAX } : {}),
		},
	};
}

/** Active jobs first, then the latest fifty finished jobs for this bot. */
export async function jobsApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug);
	const parent = record.conversationId;
	const index = await bot.harness.snapshot(JobIndexDoc, parent, ctx);
	const active = new Set(index?.activeIds);
	const recent = [...(index?.ids ?? [])]
		.reverse()
		.filter((id) => !active.has(id))
		.slice(0, RECENT);
	const jobs = await Promise.all(
		[...active, ...recent].map((id) => readJob(bot.harness, parent, id)),
	);
	return { status: 200, json: { jobs: jobs.flatMap((job) => (job ? [jobDto(job)] : [])) } };
}

/** Current card data even when a job has aged out of the list. */
export async function jobApi(bot: BotHarness, slug: string, id: string): Promise<ApiResult> {
	const { job } = await resolveJob(bot, slug, id);
	return { status: 200, json: { job: jobDto(job) } };
}

/** Stop one job through the same abort and settlement path as Stop everything. */
export async function stopJobApi(bot: BotHarness, slug: string, id: string): Promise<ApiResult> {
	const { parent, job } = await resolveJob(bot, slug, id);
	if (!jobTerminal(job)) {
		const result = await stopJob(bot.harness, job);
		if (result !== "stopped")
			throw new HttpError(
				result === "timed-out" ? 504 : 409,
				"Couldn't confirm that the job stopped.",
			);
	}
	return { status: 200, json: { job: jobDto((await readJob(bot.harness, parent, id)) ?? job) } };
}

/** Queue owner instructions through the same durable operation used by follow_up_job. */
export async function followUpJobApi(
	bot: BotHarness,
	slug: string,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const { parent } = await resolveJob(bot, slug, id);
	const { message, requestId } = body;
	if (typeof message !== "string" || !message.trim() || message.length > 16_000)
		throw new HttpError(400, "Write a follow-up of up to 16000 characters.");
	if (typeof requestId !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(requestId))
		throw new HttpError(400, "Invalid follow-up request ID.");
	try {
		await bot.jobs.ops.followUp(parent, id, message, `owner-follow:${requestId}`);
	} catch (error) {
		if (error instanceof JobFollowUpError) throw new HttpError(409, error.message);
		throw error;
	}
	return { status: 200, json: { ok: true } };
}

/** Resolve a job's child conversation and connector catalog for live SSE streaming (`GET .../jobs/:id/stream`). */
export async function resolveJobStream(
	bot: BotHarness,
	slug: string,
	id: string,
): Promise<{
	conversation: Conversation;
	connectors: Awaited<ReturnType<typeof resolveJob>>["connectors"];
}> {
	const { job, connectors } = await resolveJob(bot, slug, id);
	const child = job.conversation
		? await bot.harness.conversation(job.conversation as ConversationId, ctx)
		: undefined;
	if (!child) throw new HttpError(404, "This job has no transcript yet.");
	return { conversation: child, connectors };
}

/** One read-only page of the attributed child transcript, in chronological order. */
export async function jobTranscriptApi(
	bot: BotHarness,
	slug: string,
	id: string,
	url: URL,
): Promise<ApiResult> {
	const { job, connectors } = await resolveJob(bot, slug, id);
	const child = job.conversation
		? await bot.harness.conversation(job.conversation as ConversationId, ctx)
		: undefined;
	if (!child) throw new HttpError(404, "This job has no transcript yet.");
	const { before, limit } = pageParams(url);
	const { items } = await child.entries(
		{
			order: "descending",
			...(before === undefined ? {} : { maxEntryId: (before - 1) as EntryId }),
		},
		limit + 1,
		undefined,
		ctx,
	);
	const entries = items.slice(0, limit).reverse();
	return {
		status: 200,
		json: {
			entries: entryDtos(entries, undefined, undefined, connectors),
			...(items.length > limit && entries[0] ? { nextBefore: Number(entries[0].id) } : {}),
		},
	};
}

/** The receipt is loaded separately so active-job polls do not scan child history. */
export async function jobReceiptApi(bot: BotHarness, slug: string, id: string): Promise<ApiResult> {
	const { job } = await resolveJob(bot, slug, id);
	return { status: 200, json: { receipt: await readRunReceipt(bot.harness, job, bot.now()) } };
}
