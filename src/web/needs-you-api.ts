// The "Needs you" inbox (issue 29, phase 2 of the assistant-style chat; docs/design.md "Needs you inbox"): every pending
// ask of every bot in one list, oldest first — approval cards of every origin (chat, routine, job, room) plus the jobs
// paused at `needs-you` that have no card left to answer. HTTP shape only: deciding stays `decideApprovalApi`'s single
// path, and a bot or model never sees this list (it is owner-session API like every route in app.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { listBots } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { JobIndexDoc, readJob } from "../core/job-store.ts";
import { clearSnooze, readSnoozes, setSnooze } from "../core/snooze-store.ts";
import { type ApiResult, resolveBot } from "./api.ts";
import {
	type ApprovalDto,
	conversationsOf,
	pendingCardsOfAllBots,
	resolvedAtOf,
	resolvedCardsOfAllBots,
} from "./approvals-api.ts";
import { HttpError } from "./http.ts";

const ctx = BACKGROUND_CONTEXT;

/** A job paused at `needs-you` with no pending card to answer (a card always pauses its job, so this is the rare gap). */
export type NeedsYouJobDto = {
	/** The bot's slug (the jump target's bot). */
	bot: string;
	id: string;
	title: string;
	createdAt: number;
	startedAt: number;
	cardEntry?: number;
};

/** One inbox row's payload: an approval card (with `room` when it was raised in a group chat), or a needs-you job with no card. `at` = when the ask was raised (sort key). */
export type NeedsYouItem =
	| { kind: "approval"; at: number; approval: ApprovalDto; room?: boolean }
	| { kind: "job"; at: number; job: NeedsYouJobDto };

/** A pending item the owner snoozed (issue 31): hidden from the pending list until `until` (null = until unsnoozed). */
export type SnoozedNeedsYou = { item: NeedsYouItem; until: number | null };

/** A card that left the pending list: when (`at` = decision, expiry or raise) and the card itself (status, who, where). */
export type ResolvedNeedsYou = { at: number; approval: Omit<ApprovalDto, "body" | "pathPreview"> };

/** `GET /api/needs-you` payload (issue 31): what waits now, what is snoozed, and what was resolved lately. */
export type NeedsYouList = {
	items: NeedsYouItem[];
	snoozed: SnoozedNeedsYou[];
	resolved: ResolvedNeedsYou[];
};

/** The row key, exactly web/src/inbox.ts `itemKey` — the snooze store is keyed by it, so the two must never drift. */
function keyOf(item: NeedsYouItem): string {
	return item.kind === "approval"
		? `approval:${item.approval.bot}:${item.approval.conversation}:${item.approval.id}`
		: `job:${item.job.bot}:${item.job.id}`;
}

async function collectNeedsYou(
	bot: BotHarness,
): Promise<{ items: NeedsYouItem[]; snoozed: SnoozedNeedsYou[] }> {
	const now = bot.now();
	const pending = await pendingCardsOfAllBots(bot);
	const paused: NeedsYouJobDto[] = [];
	for (const record of await listBots(bot.harness)) {
		const index = await bot.harness.snapshot(JobIndexDoc, record.conversationId, ctx);
		for (const id of index?.activeIds ?? []) {
			const job = await readJob(bot.harness, record.conversationId, id);
			if (job?.status !== "needs-you") continue;
			paused.push({
				bot: record.slug,
				id: job.id,
				title: job.title,
				createdAt: job.createdAt,
				startedAt: job.startedAt,
				...(job.cardEntry !== undefined ? { cardEntry: job.cardEntry } : {}),
			});
		}
	}
	const all = mergeNeedsYou(pending, paused);
	// Snoozed rows leave the pending list (issue 31); a snooze whose time has passed is simply not applied — the row
	// is back, and the stale entry is overwritten by the next snooze or ignored.
	const byKey = new Map((await readSnoozes(bot.harness)).map((entry) => [entry.key, entry]));
	const items: NeedsYouItem[] = [];
	const snoozed: SnoozedNeedsYou[] = [];
	for (const item of all) {
		const entry = byKey.get(keyOf(item));
		// A snooze older than the item itself (the card was raised again, the job re-entered needs-you) never applies:
		// the owner snoozed a previous ask, not this one.
		if (entry !== undefined && entry.at >= item.at && (entry.until === null || entry.until > now)) {
			snoozed.push({ item, until: entry.until });
		} else {
			items.push(item);
		}
	}
	return { items, snoozed };
}

/** Count currently unsnoozed "Needs you" items across all bots. */
export async function needsYouCount(bot: BotHarness): Promise<number> {
	const { items } = await collectNeedsYou(bot);
	return items.length;
}

/**
 * `GET /api/needs-you`: `{ items: NeedsYouItem[] }`, oldest first. Approval cards are exactly the pending list of
 * `GET /api/approvals` (same expiry on read, same DTOs, job cards included); a needs-you job appears only when none of
 * the pending cards carries its id — its cards are the rows then, so one ask is never listed twice. A job whose cards
 * all expired or were answered is no longer `needs-you` (the job settles), so the gap is a race window at most.
 */
export async function needsYouApi(bot: BotHarness): Promise<ApiResult> {
	const { items, snoozed } = await collectNeedsYou(bot);
	const resolved = (await resolvedCardsOfAllBots(bot)).map((approval) => {
		// The sidebar shows one line per resolved card: the skill body and the path/arguments preview never leave the server.
		const { body: _body, pathPreview: _pathPreview, ...slim } = approval;
		return { at: resolvedAtOf(approval), approval: slim };
	});
	return { status: 200, json: { items, snoozed, resolved } satisfies NeedsYouList };
}

/** An inbox row key: `approval:<bot>:<conversation>:<id>` or `job:<bot>:<id>` (web/src/inbox.ts `itemKey`). */
function parseItemKey(
	key: string,
):
	| { kind: "approval"; bot: string; conversation: number; id: string }
	| { kind: "job"; bot: string; id: string }
	| undefined {
	if (key.length > 200) return undefined;
	const parts = key.split(":");
	if (parts[0] === "approval" && parts.length === 4) {
		const [, bot, rawConversation, id] = parts;
		if (bot === undefined || rawConversation === undefined || id === undefined) {
			throw new Error("unreachable: 4-part approval key missing segments");
		}
		const conversation = Number(rawConversation);
		if (!Number.isSafeInteger(conversation) || conversation < 0) return undefined;
		return { kind: "approval", bot, conversation, id };
	}
	if (parts[0] === "job" && parts.length === 3) {
		const [, bot, id] = parts;
		if (bot === undefined || id === undefined) {
			throw new Error("unreachable: 3-part job key missing segments");
		}
		return { kind: "job", bot, id };
	}
	return undefined;
}

/**
 * The item a snooze names must be a REAL pending ask (404 otherwise — an unknown bot, another bot's key, a decided
 * card, a settled job): snoozing hides a row, so a row that does not exist must not be snoozable (cross-bot 404).
 */
async function requirePendingItem(bot: BotHarness, key: string): Promise<void> {
	const parsed = parseItemKey(key);
	if (parsed === undefined) throw new HttpError(404, "unknown item");
	const { record } = await resolveBot(bot, parsed.bot); // 404 first
	if (parsed.kind === "approval") {
		const on = (await conversationsOf(bot, record)).find(
			(known) => Number(known) === parsed.conversation,
		);
		if (on === undefined) throw new HttpError(404, "unknown item");
		await bot.approvals.expireDue(record.slug, on);
		const approval = await bot.approvals.get(on, parsed.id);
		if (approval?.status !== "pending") throw new HttpError(404, "unknown item");
	} else {
		const job = await readJob(bot.harness, record.conversationId, parsed.id);
		if (job?.status !== "needs-you") throw new HttpError(404, "unknown item");
	}
}

function snoozeKeyOf(body: Record<string, unknown>): string {
	const key = body.key;
	// The key is REBUILT from the parsed parts, never stored as sent: "approval:bot:01:a1" and "approval:bot:1:a1"
	// are the same item, and only the canonical form (what keyOf produces) can match the pending list.
	if (typeof key !== "string") throw new HttpError(400, '"key" must be an inbox item key');
	const parsed = parseItemKey(key);
	if (parsed === undefined) throw new HttpError(400, '"key" must be an inbox item key');
	return parsed.kind === "approval"
		? `approval:${parsed.bot}:${parsed.conversation}:${parsed.id}`
		: `job:${parsed.bot}:${parsed.id}`;
}

/** `POST /api/needs-you/snooze { key, until }`: hide one pending item until `until` (epoch ms) or, when null, until unsnoozed. */
export async function snoozeNeedsYouApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const key = snoozeKeyOf(body);
	const { until } = body;
	if (until !== null && (typeof until !== "number" || !Number.isSafeInteger(until) || until <= 0))
		throw new HttpError(400, '"until" must be epoch ms or null');
	await requirePendingItem(bot, key);
	await setSnooze(bot.harness, key, until as number | null, bot.now());
	return { status: 200, json: { ok: true } };
}

/** `POST /api/needs-you/unsnooze { key }`: bring a snoozed item back now; a missing snooze is harmless. */
export async function unsnoozeNeedsYouApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const key = snoozeKeyOf(body);
	await clearSnooze(bot.harness, key);
	return { status: 200, json: { ok: true } };
}

/**
 * The inbox list from the pending cards and the jobs paused at `needs-you`, oldest first. A job appears only when none
 * of the pending cards carries its id — its cards are the rows then, so one ask is never listed twice. Job ids are per
 * bot (`j1` exists on every bot): the dedupe key carries the bot, or one bot's card would hide another bot's job.
 */
export function mergeNeedsYou(
	pending: { approval: ApprovalDto; room?: boolean }[],
	paused: NeedsYouJobDto[],
): NeedsYouItem[] {
	const items: NeedsYouItem[] = pending.map(({ approval, room }) => ({
		kind: "approval",
		at: approval.createdAt,
		approval,
		...(room ? { room: true } : {}),
	}));
	const answeredBy = new Set(
		pending.flatMap(({ approval }) =>
			approval.jobId === undefined ? [] : [`${approval.bot}:${approval.jobId}`],
		),
	);
	for (const job of paused) {
		if (answeredBy.has(`${job.bot}:${job.id}`)) continue;
		items.push({
			kind: "job",
			at: job.startedAt > 0 ? job.startedAt : job.createdAt,
			job,
		});
	}
	items.sort((a, b) => a.at - b.at);
	return items;
}
