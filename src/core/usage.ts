// Usage & Billing (Settings › Usage; Grok Bot "Usage & Billing" parity, owner decision D3 = hard stop): every model
// call's usage goes into the usage ledger (usage-ledger.ts), and API-key spend is held to a monthly limit.
//
// Recording: an `afterResponse` hook on the generation task (pi-durable dist/harness/types.d.ts:1025, "every terminal
// provider message") reads `message.usage` (pi-ai dist/types.d.ts:295: tokens, `cost.total`) and stores the day (owner's
// time zone), bot slug, provider, model, source and billing. The source is the kind of the run's first entry
// (`LiveDoc.run.first`): a routine input is `routine`, a group chat turn is `room`, another bot's question is `helper`, else `chat`.
// Explicit attribution takes precedence, then child job-meta (`job`), then the run's first entry.
// Spend-limit cards from job children go to their parent chat.
// Billing comes from the provider's credential (`Models.checkAuth`, pi-ai dist/models.d.ts:170): an OAuth sign-in is a
// subscription (`plan`), anything else an API key (`api`). A failed or aborted attempt is recorded too: it was billed.
// A crash between a response and its hook loses that one line.
// Compaction calls have no `afterResponse` hook, so `attach()` observes stored commits via `Session.observeCommits`
// (pi-durable dist/types.d.ts:1124-1135) for `UsageDoc` (`pi.usage`, dist/harness/usage.js:3-11, `checkpointWhen: () => true`)
// deltas committed alongside `CompactionTask` (`pi.compaction`, dist/harness/compaction.js:143-161) without an
// `AssistantEntry` (generation always writes `AssistantEntry` in the same commit, dist/harness/generation.js:1073-1076).
//
// Hard stop: once this month's API-key spend reaches the limit (`SpendLimitDoc`, a session doc; `null` = off),
//  - a chat message is refused before it is submitted (submitApi) and a routine fire records `skipped` (routines.ts);
//  - every other run (another bot's question, a group chat turn, a run that was already going) is stopped by the
//    `beforeRequest` floor: before the next model request it aborts the run, as Stop does. So a running turn finishes
//    the step it is in (the answer being streamed and that answer's tool calls) and then stops. A hook that throws is
//    "reported and skipped" (pi-durable README "Your code fails only its own unit"), so the floor aborts instead.
//  - the chat gets one `SPEND_LIMIT_ENTRY_KIND` card (display-only entry, no `model`) with a link to Settings › Usage.
// Calls billed by a subscription never count and are never stopped: the plan has its own limits.
// The month is the owner's (`getOwnerTimezone`): the limit starts again at 00:00 on the 1st there.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import type {
	CommitObservation,
	CommitPublication,
	ConversationId,
	Cursor,
	Extension,
	Harness,
	HookApi,
	TaskId,
	UsageState,
} from "@earendil-works/pi-durable";
import {
	AgentDoc,
	AssistantEntry,
	CompactionTask,
	defineDoc,
	defineExtension,
	GenerationTask,
	hook,
	LiveDoc,
	UsageDoc,
} from "@earendil-works/pi-durable";
import {
	type BotRecord,
	botBySlug,
	botForConversation,
	listBots,
	UnknownBotError,
} from "./bots.ts";
import { JobMetaDoc } from "./job-store.ts";
import { ROOM_ENTRY_KIND } from "./rooms-store.ts";
import { getOwnerTimezone, ROUTINE_ENTRY_KIND } from "./routine-store.ts";
import { recordRunAuxiliaryCost } from "./run-receipt.ts";
import { localDay } from "./schedule.ts";
import { ASK_ENTRY_KIND } from "./team.ts";
import {
	addDays,
	type Billing,
	nextMonthStart,
	nextWeekStart,
	type UsageLedger,
	type UsageRecord,
	type UsageSource,
	weekStart,
} from "./usage-ledger.ts";

const ctx = BACKGROUND_CONTEXT;

/** The card in a bot's chat when the monthly spend limit stopped or refused its work. */
export const SPEND_LIMIT_ENTRY_KIND = "pibot.spend-limit";
/** The quiet notice in a bot's chat when API-key spend reaches 80% of the monthly spend limit. */
export const MONTHLY_WARNING_ENTRY_KIND = "pibot.spend-limit-warning";
/** The card in a bot's chat when that bot's weekly spend limit stopped or refused its work. */
export const WEEKLY_LIMIT_ENTRY_KIND = "pibot.weekly-limit";
/** The quiet notice in a bot's chat when that bot reaches 80% of its weekly spend limit. */
export const WEEKLY_WARNING_ENTRY_KIND = "pibot.weekly-limit-warning";
/** The note of a routine run the monthly limit skipped or stopped. */
export const SPEND_LIMIT_NOTE = "monthly spend limit reached";
/** The note of a routine run the bot's weekly limit skipped or stopped. */
export const WEEKLY_LIMIT_NOTE = "weekly spend limit reached";
/** Fraction of the monthly limit at which a one-per-month warning notice is shown. */
export const MONTHLY_WARNING_RATIO = 0.8;
/** Fraction of a bot's weekly limit at which a one-per-week warning notice is shown. */
export const WEEKLY_WARNING_RATIO = 0.8;
/** The highest limit accepted, in US dollars. */
export const MAX_SPEND_LIMIT_USD = 1_000_000;
/**
 * The smallest prompt, in tokens, that counts as a cache miss when most of it was not read from the cache: a heuristic
 * approximation, not a provider rule. Anthropic and OpenAI cache a prompt from about 1024 tokens; 2048 is where the
 * arithmetic starts to matter (below it, the reading and writing of a prefix costs as much as it saves), so a cold small
 * prompt is not counted as a miss.
 */
export const CACHE_MISS_MIN_PROMPT_TOKENS = 2048;
/** How long the floor waits for its abort to reach the request it is holding back. */
const ABORT_WAIT_MS = 2_000;

/** The monthly spend limit for API keys in US dollars; `null` = Off (no limit). */
export const SpendLimitDoc = defineDoc<{ monthlyUsd: number | null; warnedMonth?: string }>({
	kind: "pibot.spend-limit",
	version: 1,
	scope: "session",
	initial: () => ({ monthlyUsd: null }),
	checkpointWhen: (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
		info.deltasSinceBase >= 16,
});

/** Per-bot weekly spend limit for API keys in US dollars; `null` = Off. Stored on the bot's main conversation. */
export const BotWeeklyLimitDoc = defineDoc<{
	weeklyUsd: number | null;
	warnedWeek?: string;
	notedKey?: string;
}>({
	kind: "pibot.bot-weekly-limit",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ weeklyUsd: null }),
	checkpointWhen: (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
		info.deltasSinceBase >= 16,
});

/** The limit as the UI and the gates see it now. */
export type LimitState = {
	monthlyUsd: number | null;
	/** API-key dollars spent this month (owner's time zone). */
	spent: number;
	/** `YYYY-MM`. */
	month: string;
	/** `YYYY-MM-DD`: the 1st of next month, when spending starts from zero again. */
	resetsOn: string;
	/** True when `monthlyUsd !== null` and `spent >= 80%` of `monthlyUsd`. */
	warned: boolean;
	reached: boolean;
};

/** One bot's weekly API-key spend limit as the UI and gates see it now. */
export type BotLimitState = {
	weeklyUsd: number | null;
	/** API-key dollars spent by this bot this week (Monday–Sunday, owner's time zone). */
	spent: number;
	/** `YYYY-MM-DD`: the Monday this week started on. */
	week: string;
	/** `YYYY-MM-DD`: next Monday, when weekly spending starts from zero again. */
	resetsOn: string;
	/** True when `weeklyUsd !== null` and `spent >= 80%` of `weeklyUsd`. */
	warned: boolean;
	/** True when `weeklyUsd !== null` and `spent >= weeklyUsd`. */
	reached: boolean;
};

/** Tokens and dollars of one group of calls. `costKnown` is false when some calls had tokens but no price. */
export type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tokens: number;
	cost: number;
	calls: number;
	costKnown: boolean;
	/**
	 * Ledger records that got no cache benefit: a prompt of at least `CACHE_MISS_MIN_PROMPT_TOKENS` with less than half
	 * of it read from the cache (`isCacheMiss`). The miss count is "no cache benefit", not "the provider's cache broke":
	 * a provider that never reports `cacheRead` (groq, mistral, xai and others without prompt caching) reports every
	 * large call here, which is true and worth seeing, so such calls are not excluded. One per ledger record, except
	 * that a folded past month's group counts once, since folding keeps the group's sum and not each call's numbers.
	 */
	cacheMisses: number;
	/** This group's `cacheShare`; derived from its tokens, so it does not add up across groups. */
	cacheShare: number;
};

/** One week of usage (Monday to Sunday, owner's time zone), as `GET /api/usage/report` answers it. */
export type UsageReport = {
	timezone: string;
	from: string;
	to: string;
	today: string;
	total: UsageTotals;
	/** API-key dollars only (what the limit counts). */
	apiCost: number;
	days: {
		day: string;
		cost: number;
		tokens: number;
		bySource: Record<UsageSource, { cost: number; tokens: number }>;
		byBot: Record<string, { cost: number; tokens: number }>;
	}[];
	byBot: ({ slug: string; bySource: Record<UsageSource, UsageTotals> } & UsageTotals)[];
	byModel: ({ provider: string; model: string; billing: Billing } & UsageTotals)[];
	bySource: Record<UsageSource, UsageTotals>;
	/** Providers whose calls were billed by a subscription this week. */
	plans: ({ provider: string } & UsageTotals)[];
	limit: LimitState;
	/** This week's per-bot spend limits, keyed by bot slug. */
	botLimits?: Record<string, BotLimitState>;
};

/** Attribution for a model call from a running task or an explicitly named background source. */
export type UsageContext = Pick<HookApi, "snapshot" | "snapshotAsOf" | "conversationId"> &
	({ source: UsageSource } | Pick<HookApi, "entry">);

export type Usage = {
	/** Record an auxiliary model response with the calling conversation's attribution. */
	record(message: AssistantMessage, api: UsageContext): Promise<void>;
	/** Record an image generation call even when a direct provider omits token or cost totals. */
	recordImage(input: {
		conversationId: ConversationId;
		provider: string;
		model: string;
		input?: number;
		output?: number;
		cost?: number;
		api?: UsageContext;
	}): Promise<void>;
	/** The recorder and the floor (installed in the baseline: every bot has them). */
	extension: Extension;
	/** Opens the ledger for the open harness (folds finished months) and attaches the compaction observer; before `resume()`. */
	attach(harness: Harness): Promise<void>;
	/** Wait for any queued background compaction usage writes to finish. */
	idle(): Promise<void>;
	/** Detach the compaction commit observer and drain queued usage writes before closing the harness. */
	close(): Promise<void>;
	/** The limit and this month's API-key spend. */
	limit(): Promise<LimitState>;
	/** Set (dollars) or turn off (`null`) the limit; validated here (the API's 400 message). */
	setLimit(monthlyUsd: number | null): Promise<LimitState>;
	/** One bot's weekly limit and this week's API-key spend. */
	botLimit(slug: string): Promise<BotLimitState>;
	/** Set (dollars) or turn off (`null`) one bot's weekly limit; validated like `setLimit`. */
	setBotLimit(slug: string, weeklyUsd: number | null): Promise<BotLimitState>;
	/** Which spend limit blocks `conversationId`, if any (`"monthly"` wins when both trip). */
	blockReason(conversationId: ConversationId): Promise<"monthly" | "weekly" | undefined>;
	/** Which spend limit blocks `provider` on `conversationId`, if any (`"monthly"` wins when both trip). */
	blockReasonForProvider(
		provider: string | undefined,
		conversationId?: ConversationId,
	): Promise<"monthly" | "weekly" | undefined>;
	/** The routine/job skip note for `conversationId`, if blocked (`"monthly"` wins when both trip). */
	blockNote(conversationId: ConversationId): Promise<string | undefined>;
	/** The routine/job skip note for `provider` on `conversationId`, if blocked (`"monthly"` wins when both trip). */
	blockNoteForProvider(
		provider: string | undefined,
		conversationId?: ConversationId,
	): Promise<string | undefined>;
	/** Whether new work of `conversationId` must not start: the limit is reached and its model is billed by API key. */
	blocks(conversationId: ConversationId): Promise<boolean>;
	/** Whether a provider's next call is blocked by the monthly or (when `conversationId` is given) per-bot weekly limit. */
	blocksProvider(provider: string, conversationId?: ConversationId): Promise<boolean>;
	/** Put the limit card in the chat of `conversationId` (once per conversation, period and limit amount while the process runs). */
	noteLimit(conversationId: ConversationId, providerOverride?: string): Promise<void>;
	/** The week that starts on the Monday of `from` (default: this week). */
	report(from?: string): Promise<UsageReport>;
	/** The ledger itself (tests). */
	ledger(): UsageLedger;
};

/** Thrown by `setLimit` for an amount it does not accept. */
export class SpendLimitError extends Error {}

/** Usage recording and the spend limit of one harness; `openLedger(month)` opens the ledger once the harness is open. */
export function createUsage(options: {
	models: Models;
	openLedger: (currentMonth: string) => UsageLedger;
	now?: () => number;
}): Usage {
	const now = options.now ?? Date.now;
	let harness: Harness | undefined;
	let ledger: UsageLedger | undefined;
	let lastMonth = "";
	const noted = new Set<string>();
	const stopping = new Set<string>();
	type UsageCounters = {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
	};
	const ZERO_COUNTERS: UsageCounters = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};
	const seenModels = new Map<number, Record<string, UsageCounters>>();
	let observation: CommitObservation | undefined;
	let closed = false;
	let hydrated = false;
	let buffered: CommitPublication[] = [];
	let pending: Promise<void> = Promise.resolve();

	const countersOf = (raw: unknown): UsageCounters => {
		const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
		const costObj =
			obj?.cost && typeof obj.cost === "object" ? (obj.cost as Record<string, unknown>) : undefined;
		return {
			input: finite(obj?.input),
			output: finite(obj?.output),
			cacheRead: finite(obj?.cacheRead),
			cacheWrite: finite(obj?.cacheWrite),
			cost: finite(costObj?.total),
		};
	};

	const copyModels = (
		models: Readonly<Record<string, unknown>> | undefined,
	): Record<string, UsageCounters> => {
		const out: Record<string, UsageCounters> = Object.create(null);
		if (!models) return out;
		for (const [key, value] of Object.entries(models)) {
			out[key] = countersOf(value);
		}
		return out;
	};

	const opened = (): { harness: Harness; ledger: UsageLedger } => {
		if (!harness || !ledger) throw new Error("usage is not attached to a harness");
		return { harness, ledger };
	};

	const idle = async (): Promise<void> => {
		await pending;
	};

	const billingOf = async (provider: string): Promise<Billing> => {
		const check = await options.models.checkAuth(provider).catch(() => undefined);
		return check?.type === "oauth" ? "plan" : "api";
	};

	const monthNow = async (): Promise<{ zone: string; day: string }> => {
		const zone = await getOwnerTimezone(opened().harness);
		return { zone, day: localDay(now(), zone) };
	};

	const limit = async (): Promise<LimitState> => {
		await pending;
		const { harness: h, ledger: l } = opened();
		const monthlyUsd = (await h.snapshot(SpendLimitDoc, ctx))?.monthlyUsd ?? null;
		const month = (await monthNow()).day.slice(0, 7);
		const spent = l.apiSpend(month);
		return {
			monthlyUsd,
			spent,
			month,
			resetsOn: nextMonthStart(month),
			// Cents, not float sums: ten $0.10 calls are $1.00 (0.9999999999999999 in binary) and reach a $1 limit.
			warned: monthlyUsd !== null && spent >= monthlyUsd * MONTHLY_WARNING_RATIO - 1e-9,
			reached: monthlyUsd !== null && spent >= monthlyUsd - 1e-9,
		};
	};

	const botLimitFor = async (
		bot: Pick<BotRecord, "slug" | "conversationId">,
	): Promise<BotLimitState> => {
		await pending;
		const { harness: h, ledger: l } = opened();
		const weeklyUsd =
			(await h.snapshot(BotWeeklyLimitDoc, bot.conversationId, ctx))?.weeklyUsd ?? null;
		const week = weekStart((await monthNow()).day);
		const spent = l.botApiSpend(bot.slug, week, addDays(week, 6));
		return {
			weeklyUsd,
			spent,
			week,
			resetsOn: nextWeekStart(week),
			warned: weeklyUsd !== null && spent >= weeklyUsd * WEEKLY_WARNING_RATIO - 1e-9,
			reached: weeklyUsd !== null && spent >= weeklyUsd - 1e-9,
		};
	};

	const botLimit = async (slug: string): Promise<BotLimitState> => {
		const bot = await botBySlug(opened().harness, slug);
		if (!bot) throw new UnknownBotError(slug);
		return botLimitFor(bot);
	};

	const providerOf = async (conversationId: ConversationId): Promise<string | undefined> =>
		(await opened().harness.snapshot(AgentDoc, conversationId, ctx))?.model?.provider;

	const blockReasonForProvider = async (
		provider: string | undefined,
		conversationId?: ConversationId,
	): Promise<"monthly" | "weekly" | undefined> => {
		if (provider !== undefined && (await billingOf(provider)) !== "api") return undefined;
		if ((await limit()).reached) return "monthly";
		if (conversationId === undefined) return undefined;
		const bot = await botForConversation(opened().harness, conversationId);
		if (bot && (await botLimitFor(bot)).reached) return "weekly";
		return undefined;
	};

	const blockReason = async (
		conversationId: ConversationId,
	): Promise<"monthly" | "weekly" | undefined> =>
		blockReasonForProvider(await providerOf(conversationId), conversationId);

	const reasonToNote = (reason: "monthly" | "weekly" | undefined): string | undefined => {
		if (reason === "monthly") return SPEND_LIMIT_NOTE;
		if (reason === "weekly") return WEEKLY_LIMIT_NOTE;
		return undefined;
	};

	const blockNoteForProvider = async (
		provider: string | undefined,
		conversationId?: ConversationId,
	): Promise<string | undefined> =>
		reasonToNote(await blockReasonForProvider(provider, conversationId));

	const blockNote = async (conversationId: ConversationId): Promise<string | undefined> =>
		reasonToNote(await blockReason(conversationId));

	const blocks = async (conversationId: ConversationId): Promise<boolean> =>
		(await blockReason(conversationId)) !== undefined;

	const noteLimit = async (
		conversationId: ConversationId,
		providerOverride?: string,
	): Promise<void> => {
		const { harness: h } = opened();
		const originalConversationId = conversationId;
		const meta = await h.snapshot(JobMetaDoc, conversationId, ctx);
		if (meta?.jobId) conversationId = meta.parentConversation as ConversationId;
		const reason =
			providerOverride !== undefined
				? await blockReasonForProvider(providerOverride, conversationId)
				: await blockReason(originalConversationId);
		if (reason === "weekly") {
			const bot = await botForConversation(h, conversationId);
			if (!bot) return;
			const target = bot.conversationId;
			const state = await botLimitFor(bot);
			const key = `weekly:${target}:${state.week}:${state.weeklyUsd}`;
			if (noted.has(key)) return;
			noted.add(key);
			const durableKey = `${state.week}:${state.weeklyUsd}`;
			await h.commit(async (tx) => {
				const doc = await tx.doc(BotWeeklyLimitDoc, target);
				if (doc.notedKey === durableKey) return;
				doc.notedKey = durableKey;
				await tx.appendEntry(target, {
					kind: WEEKLY_LIMIT_ENTRY_KIND,
					data: {
						at: now(),
						bot: bot.slug,
						botName: bot.name || bot.slug,
						limitUsd: state.weeklyUsd ?? 0,
						spent: state.spent,
						resetsOn: state.resetsOn,
					},
				});
			}, ctx);
			return;
		}
		if (reason !== "monthly") return;
		const state = await limit();
		const key = `${conversationId}:${state.month}:${state.monthlyUsd}`;
		if (noted.has(key)) return;
		noted.add(key);
		await h.commit(async (tx) => {
			await tx.appendEntry(conversationId, {
				kind: SPEND_LIMIT_ENTRY_KIND,
				data: {
					at: now(),
					limitUsd: state.monthlyUsd ?? 0,
					spent: state.spent,
					resetsOn: state.resetsOn,
				},
			});
		}, ctx);
	};

	const sourceForConversation = async (
		h: Harness,
		conversationId: ConversationId,
		bot: BotRecord | undefined,
	): Promise<UsageSource> => {
		if ((await h.snapshot(JobMetaDoc, conversationId, ctx))?.jobId) return "job";
		const live = await h.snapshot(LiveDoc, conversationId, ctx);
		const first = live?.run?.first;
		if (first !== undefined) {
			const entry = await h.commit((tx) => tx.entry(first), ctx);
			if (entry?.kind === ROUTINE_ENTRY_KIND) return "routine";
			if (entry?.kind === ROOM_ENTRY_KIND) return "room";
			if (entry?.kind === ASK_ENTRY_KIND) return "helper";
		}
		if (
			bot?.roomConversations &&
			Object.values(bot.roomConversations).some((id) => Number(id) === Number(conversationId))
		)
			return "room";
		return "chat";
	};

	const appendUsageRecord = async (input: {
		conversationId: ConversationId;
		provider: string;
		model: string;
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		auxiliary: boolean;
		allowZeroTotals?: boolean;
		api?: UsageContext;
	}): Promise<void> => {
		const { harness: h, ledger: l } = opened();
		const tokens = input.input + input.output + input.cacheRead + input.cacheWrite;
		if (!input.allowZeroTotals && tokens === 0 && input.cost === 0) return; // nothing was used (an attempt that never reached the provider)
		const bot = await botForConversation(input.api ?? h, input.conversationId);
		const [source, billing, { day }] = await Promise.all([
			input.api ? sourceOf(input.api) : sourceForConversation(h, input.conversationId, bot),
			billingOf(input.provider),
			monthNow(),
		]);
		const month = day.slice(0, 7);
		if (lastMonth !== "" && month > lastMonth)
			for (const old of l.months()) if (old < month) l.fold(old);
		lastMonth = month;
		l.append({
			day,
			bot: bot?.slug ?? "",
			provider: input.provider,
			model: input.model,
			source,
			billing,
			input: input.input,
			output: input.output,
			cacheRead: input.cacheRead,
			cacheWrite: input.cacheWrite,
			cost: input.cost,
			calls: 1,
		});
		if (input.auxiliary) await recordRunAuxiliaryCost(h, input.conversationId, input.cost);
		if (billing === "api") {
			const monthlyDoc = await h.snapshot(SpendLimitDoc, ctx);
			if (monthlyDoc && monthlyDoc.monthlyUsd !== null && monthlyDoc.warnedMonth !== month) {
				const monthSpent = l.apiSpend(month);
				if (
					monthSpent >= monthlyDoc.monthlyUsd * MONTHLY_WARNING_RATIO - 1e-9 &&
					monthSpent < monthlyDoc.monthlyUsd - 1e-9
				) {
					const resetsOn = nextMonthStart(month);
					const target = bot?.conversationId ?? input.conversationId;
					await h.commit(async (tx) => {
						const liveDoc = await tx.doc(SpendLimitDoc);
						if (liveDoc.monthlyUsd === null || liveDoc.warnedMonth === month) return;
						const liveSpent = l.apiSpend(month);
						if (
							liveSpent < liveDoc.monthlyUsd * MONTHLY_WARNING_RATIO - 1e-9 ||
							liveSpent >= liveDoc.monthlyUsd - 1e-9
						)
							return;
						liveDoc.warnedMonth = month;
						await tx.appendEntry(target, {
							kind: MONTHLY_WARNING_ENTRY_KIND,
							data: {
								at: now(),
								limitUsd: liveDoc.monthlyUsd,
								spent: liveSpent,
								resetsOn,
							},
						});
					}, ctx);
				}
			}
		}
		if (billing === "api" && bot) {
			const week = weekStart(day);
			const doc = await h.snapshot(BotWeeklyLimitDoc, bot.conversationId, ctx);
			if (doc && doc.weeklyUsd !== null && doc.warnedWeek !== week) {
				const spent = l.botApiSpend(bot.slug, week, addDays(week, 6));
				if (spent >= doc.weeklyUsd * WEEKLY_WARNING_RATIO - 1e-9 && spent < doc.weeklyUsd - 1e-9) {
					const resetsOn = nextWeekStart(week);
					await h.commit(async (tx) => {
						const liveDoc = await tx.doc(BotWeeklyLimitDoc, bot.conversationId);
						if (liveDoc.weeklyUsd === null || liveDoc.warnedWeek === week) return;
						const liveSpent = l.botApiSpend(bot.slug, week, addDays(week, 6));
						if (
							liveSpent < liveDoc.weeklyUsd * WEEKLY_WARNING_RATIO - 1e-9 ||
							liveSpent >= liveDoc.weeklyUsd - 1e-9
						)
							return;
						liveDoc.warnedWeek = week;
						await tx.appendEntry(bot.conversationId, {
							kind: WEEKLY_WARNING_ENTRY_KIND,
							data: {
								at: now(),
								bot: bot.slug,
								botName: bot.name || bot.slug,
								limitUsd: liveDoc.weeklyUsd,
								spent: liveSpent,
								resetsOn,
							},
						});
					}, ctx);
				}
			}
		}
	};

	const record = async (
		message: AssistantMessage,
		api: UsageContext,
		auxiliary = false,
	): Promise<void> => {
		const usage = message.usage;
		await appendUsageRecord({
			conversationId: api.conversationId,
			provider: message.provider,
			model: message.model,
			input: finite(usage?.input),
			output: finite(usage?.output),
			cacheRead: finite(usage?.cacheRead),
			cacheWrite: finite(usage?.cacheWrite),
			cost: finite(usage?.cost?.total),
			auxiliary,
			api,
		});
	};

	const recordImage = async (input: {
		conversationId: ConversationId;
		provider: string;
		model: string;
		input?: number;
		output?: number;
		cost?: number;
		api?: UsageContext;
	}): Promise<void> => {
		await appendUsageRecord({
			conversationId: input.conversationId,
			provider: input.provider,
			model: input.model,
			input: finite(input.input),
			output: finite(input.output),
			cacheRead: 0,
			cacheWrite: 0,
			cost: finite(input.cost),
			auxiliary: true,
			allowZeroTotals: true,
			api: input.api,
		});
	};

	const handlePublication = (pub: CommitPublication): void => {
		const compactionConvs = new Set<number>();
		const assistantConvs = new Set<number>();
		for (const change of pub.changes) {
			if (change.type === "task" && change.value.kind === CompactionTask.definition.name) {
				compactionConvs.add(Number(change.value.conversationId));
			} else if (change.type === "entry" && change.value.kind === AssistantEntry.kind) {
				assistantConvs.add(Number(change.value.conversationId));
			}
		}
		for (const change of pub.changes) {
			if (
				change.type !== "document" ||
				change.record.kind !== UsageDoc.definition.kind ||
				change.conversationId === undefined
			)
				continue;
			const convId = Number(change.conversationId);
			if (change.kind === "retire") {
				seenModels.delete(convId);
				continue;
			}
			if (change.kind !== "change") continue;
			const nextModels = (change.value as unknown as UsageState)?.models;
			if (!nextModels || typeof nextModels !== "object") continue;
			const prevModels = seenModels.get(convId);
			const merged: Record<string, UsageCounters> = Object.create(null);
			if (prevModels) {
				for (const [key, counters] of Object.entries(prevModels)) {
					merged[key] = { ...counters };
				}
			}
			const isCompactionCommit = compactionConvs.has(convId) && !assistantConvs.has(convId);
			const conversationId = change.conversationId;
			for (const [key, raw] of Object.entries(nextModels)) {
				const cur = countersOf(raw);
				const prev = prevModels?.[key] ?? ZERO_COUNTERS;
				const delta: UsageCounters = {
					input: Math.max(0, cur.input - prev.input),
					output: Math.max(0, cur.output - prev.output),
					cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead),
					cacheWrite: Math.max(0, cur.cacheWrite - prev.cacheWrite),
					cost: Math.max(0, cur.cost - prev.cost),
				};
				// Counters in `pi.usage` are monotonically non-decreasing; taking max keeps pre-seed replays idempotent.
				merged[key] = {
					input: Math.max(prev.input, cur.input),
					output: Math.max(prev.output, cur.output),
					cacheRead: Math.max(prev.cacheRead, cur.cacheRead),
					cacheWrite: Math.max(prev.cacheWrite, cur.cacheWrite),
					cost: Math.max(prev.cost, cur.cost),
				};
				if (
					isCompactionCommit &&
					(delta.input > 0 ||
						delta.output > 0 ||
						delta.cacheRead > 0 ||
						delta.cacheWrite > 0 ||
						delta.cost > 0)
				) {
					// Model IDs may themselves contain `/` (e.g. `openrouter/anthropic/claude-sonnet-4`).
					const slash = key.indexOf("/");
					const provider = slash > 0 ? key.slice(0, slash) : "";
					const model = slash > 0 ? key.slice(slash + 1) : key;
					pending = pending
						.then(async () => {
							if (closed) return;
							await appendUsageRecord({
								conversationId,
								provider,
								model,
								input: delta.input,
								output: delta.output,
								cacheRead: delta.cacheRead,
								cacheWrite: delta.cacheWrite,
								cost: delta.cost,
								auxiliary: true,
							});
						})
						.catch(() => {});
				}
			}
			seenModels.set(convId, merged);
		}
	};

	/** The floor: abort the run before its next model request when the limit holds it back (see the header). */
	const floor = async (api: HookApi, context: Context): Promise<void> => {
		if (!(await blocks(api.conversationId))) return;
		const { harness: h } = opened();
		const live = await h.snapshot(LiveDoc, api.conversationId, ctx);
		const runTask = (live?.run?.taskId ?? api.taskId) as TaskId;
		const key = String(runTask);
		if (!stopping.has(key)) {
			stopping.add(key);
			const effectiveProvider = await providerOf(api.conversationId);
			// Not awaited: the abort settles this very task, which is waiting in this hook.
			void h
				.abortTask(runTask, ctx)
				.catch(() => {})
				.finally(() => stopping.delete(key));
			void noteLimit(api.conversationId, effectiveProvider).catch(() => {});
		}
		await abortedOrLater(context.abortSignal, ABORT_WAIT_MS);
	};

	const extension = defineExtension({
		name: "pibot-usage",
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message, api) => record(message, api),
				beforeRequest: async (_request, api, context) => {
					await floor(api, context);
					return undefined;
				},
			}),
		],
	});

	return {
		record: (message, api) => record(message, api, true),
		recordImage,
		extension,
		async attach(open) {
			harness = open;
			closed = false;
			hydrated = false;
			buffered = [];
			seenModels.clear();
			const zone = await getOwnerTimezone(open);
			lastMonth = localDay(now(), zone).slice(0, 7);
			ledger = options.openLedger(lastMonth);
			observation?.detach();
			observation = open.observeCommits({
				advance: (pub) => {
					if (closed) return;
					if (!hydrated) {
						buffered.push(pub);
						return;
					}
					handlePublication(pub);
				},
				end: () => {},
			});
			await open.commit(async (tx) => {
				let cursor: Cursor | undefined;
				do {
					const page = await tx.scanConversations({}, 100, cursor);
					for (const conv of page.items) {
						const doc = await tx.doc(UsageDoc, conv.id);
						if (Object.keys(doc.models).length > 0) {
							seenModels.set(Number(conv.id), copyModels(doc.models));
						}
					}
					cursor = page.next;
				} while (cursor !== undefined);
			}, ctx);
			hydrated = true;
			const toReplay = buffered;
			buffered = [];
			for (const pub of toReplay) handlePublication(pub);
		},
		idle,
		async close() {
			observation?.detach();
			observation = undefined;
			buffered = [];
			await pending;
			closed = true;
		},
		limit,
		async setLimit(monthlyUsd) {
			// Rounded to cents first, so an amount that rounds to $0.00 (e.g. 0.001) is refused, not stored as a zero limit.
			const value = monthlyUsd === null ? null : Math.round(monthlyUsd * 100) / 100;
			if (
				value !== null &&
				!(Number.isFinite(value) && value >= 0.01 && value <= MAX_SPEND_LIMIT_USD)
			)
				throw new SpendLimitError(
					`the limit must be at least $0.01 and at most $${MAX_SPEND_LIMIT_USD.toLocaleString("en-US")}`,
				);
			await opened().harness.commit(async (tx) => {
				(await tx.doc(SpendLimitDoc)).monthlyUsd = value;
			}, ctx);
			return limit();
		},
		botLimit,
		async setBotLimit(slug, weeklyUsd) {
			const value = weeklyUsd === null ? null : Math.round(weeklyUsd * 100) / 100;
			if (
				value !== null &&
				!(Number.isFinite(value) && value >= 0.01 && value <= MAX_SPEND_LIMIT_USD)
			)
				throw new SpendLimitError(
					`the limit must be at least $0.01 and at most $${MAX_SPEND_LIMIT_USD.toLocaleString("en-US")}`,
				);
			const bot = await botBySlug(opened().harness, slug);
			if (!bot) throw new UnknownBotError(slug);
			await opened().harness.commit(async (tx) => {
				(await tx.doc(BotWeeklyLimitDoc, bot.conversationId)).weeklyUsd = value;
			}, ctx);
			return botLimitFor(bot);
		},
		blockReason,
		blockReasonForProvider,
		blockNote,
		blockNoteForProvider,
		blocks,
		async blocksProvider(provider, conversationId) {
			if ((await billingOf(provider)) !== "api") return false;
			if ((await limit()).reached) return true;
			if (conversationId === undefined) return false;
			const bot = await botForConversation(opened().harness, conversationId);
			return bot ? (await botLimitFor(bot)).reached : false;
		},
		noteLimit,
		async report(from) {
			await pending;
			const { harness: h, ledger: l } = opened();
			const { zone, day: today } = await monthNow();
			const start = weekStart(from ?? today);
			const end = addDays(start, 6);
			const botLimits: Record<string, BotLimitState> = {};
			for (const bot of await listBots(h)) botLimits[bot.slug] = await botLimitFor(bot);
			return {
				...buildReport(l.records(start, end), {
					timezone: zone,
					from: start,
					to: end,
					today,
					limit: await limit(),
				}),
				botLimits,
			};
		},
		ledger: () => opened().ledger,
	};
}

/** What started the run the hook's call belongs to (see the header). */
async function sourceOf(api: UsageContext): Promise<UsageSource> {
	if ("source" in api) return api.source;
	if ((await api.snapshot(JobMetaDoc, api.conversationId, ctx))?.jobId) return "job";
	const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
	const first = live?.run?.first;
	if (first === undefined) return "chat";
	const entry = await api.entry(first, ctx);
	if (entry?.kind === ROUTINE_ENTRY_KIND) return "routine";
	if (entry?.kind === ROOM_ENTRY_KIND) return "room";
	if (entry?.kind === ASK_ENTRY_KIND) return "helper";
	return "chat";
}

/** Resolves when `signal` aborts, or after `ms`. */
function abortedOrLater(signal: AbortSignal | undefined, ms: number): Promise<void> {
	return new Promise((resolve) => {
		if (!signal || signal.aborted) return resolve();
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

const finite = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** The prompt tokens of a call or a group: everything the provider had to look at. */
function promptTokens(totals: Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite">): number {
	return totals.input + totals.cacheRead + totals.cacheWrite;
}

/**
 * Share of the prompt that came from the provider's cache (`cacheRead`), 0 for a group of calls with no prompt. The
 * numbers are already in the ledger, so this is arithmetic over them: 100 input + 900 cacheRead = 0.9.
 */
export function cacheShare(
	totals: Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite">,
): number {
	const prompt = promptTokens(totals);
	return prompt === 0 ? 0 : totals.cacheRead / prompt;
}

/**
 * Whether a call got no cache benefit: its prompt is big enough for caching to pay (`CACHE_MISS_MIN_PROMPT_TOKENS`) and
 * less than half of it was read from the cache. A provider without prompt caching reports `cacheRead` 0, so every large
 * call of it counts: zero benefit is the truth being measured, not a bug. A folded past month's group answers for its
 * whole group (see `cacheMisses`).
 */
export function isCacheMiss(
	totals: Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite">,
): boolean {
	const prompt = promptTokens(totals);
	return prompt >= CACHE_MISS_MIN_PROMPT_TOKENS && totals.cacheRead * 2 < prompt;
}

function emptyTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		tokens: 0,
		cost: 0,
		calls: 0,
		costKnown: true,
		cacheMisses: 0,
		cacheShare: 0,
	};
}

/** Fills in the one field that is derived from the others, once the group is complete. */
function finishTotals(totals: UsageTotals): void {
	totals.cacheShare = cacheShare(totals);
}

function addTotals(totals: UsageTotals, record: UsageRecord): void {
	const tokens = record.input + record.output + record.cacheRead + record.cacheWrite;
	totals.input += record.input;
	totals.output += record.output;
	totals.cacheRead += record.cacheRead;
	totals.cacheWrite += record.cacheWrite;
	totals.tokens += tokens;
	totals.cost += record.cost;
	totals.calls += record.calls;
	if (isCacheMiss(record)) totals.cacheMisses += 1;
	// A model without a price reports $0 for real tokens: the dollars of this group are then not the whole story.
	if (record.cost === 0 && tokens > 0) totals.costKnown = false;
}

/** The week's records grouped for the Usage page (pure). */
export function buildReport(
	records: readonly UsageRecord[],
	frame: { timezone: string; from: string; to: string; today: string; limit: LimitState },
): UsageReport {
	const total = emptyTotals();
	let apiCost = 0;
	const days = Array.from({ length: 7 }, (_, i) => ({
		day: addDays(frame.from, i),
		bySource: {
			chat: { cost: 0, tokens: 0 },
			routine: { cost: 0, tokens: 0 },
			room: { cost: 0, tokens: 0 },
			helper: { cost: 0, tokens: 0 },
			job: { cost: 0, tokens: 0 },
		},
		byBot: Object.create(null) as Record<string, { cost: number; tokens: number }>,
		cost: 0,
		tokens: 0,
	}));
	const bots = new Map<
		string,
		{ slug: string; bySource: Record<UsageSource, UsageTotals> } & UsageTotals
	>();
	const models = new Map<
		string,
		{ provider: string; model: string; billing: Billing } & UsageTotals
	>();
	const plans = new Map<string, { provider: string } & UsageTotals>();
	const bySource: Record<UsageSource, UsageTotals> = {
		chat: emptyTotals(),
		room: emptyTotals(),
		routine: emptyTotals(),
		helper: emptyTotals(),
		job: emptyTotals(),
	};
	for (const record of records) {
		addTotals(total, record);
		addTotals(bySource[record.source], record);
		if (record.billing === "api") apiCost += record.cost;
		const day = days.find((d) => d.day === record.day);
		if (day) {
			const tokens = record.input + record.output + record.cacheRead + record.cacheWrite;
			const source = day.bySource[record.source];
			source.cost += record.cost;
			source.tokens += tokens;
			const bot = day.byBot[record.bot] ?? { cost: 0, tokens: 0 };
			day.byBot[record.bot] = bot;
			bot.cost += record.cost;
			bot.tokens += tokens;
			day.cost += record.cost;
			day.tokens += record.input + record.output + record.cacheRead + record.cacheWrite;
		}
		const bot = bots.get(record.bot) ?? {
			slug: record.bot,
			bySource: {
				chat: emptyTotals(),
				routine: emptyTotals(),
				room: emptyTotals(),
				helper: emptyTotals(),
				job: emptyTotals(),
			},
			...emptyTotals(),
		};
		addTotals(bot, record);
		addTotals(bot.bySource[record.source], record);
		bots.set(record.bot, bot);
		const key = `${record.provider}\u0000${record.model}\u0000${record.billing}`;
		const model = models.get(key) ?? {
			provider: record.provider,
			model: record.model,
			billing: record.billing,
			...emptyTotals(),
		};
		addTotals(model, record);
		models.set(key, model);
		if (record.billing === "plan") {
			const plan = plans.get(record.provider) ?? { provider: record.provider, ...emptyTotals() };
			addTotals(plan, record);
			plans.set(record.provider, plan);
		}
	}
	const byCost = <T extends UsageTotals>(a: T, b: T) => b.cost - a.cost || b.tokens - a.tokens;
	// A group's share is its own tokens' ratio, so it is filled in once every record is in (never summed across groups).
	for (const group of [
		total,
		...Object.values(bySource),
		...bots.values(),
		...models.values(),
		...plans.values(),
	])
		finishTotals(group);
	for (const bot of bots.values())
		for (const source of Object.values(bot.bySource)) finishTotals(source);
	return {
		timezone: frame.timezone,
		from: frame.from,
		to: frame.to,
		today: frame.today,
		total,
		apiCost,
		days,
		byBot: [...bots.values()].sort(byCost),
		byModel: [...models.values()].sort(byCost),
		bySource,
		plans: [...plans.values()].sort(byCost),
		limit: frame.limit,
	};
}
