// Context size measurement and idempotent manual compaction (docs/tech-layer-design.md Slice 2).
// Mirrors pi-durable's `selectCut` and `estimateContext` (`node_modules/@earendil-works/pi-durable/dist/harness/compaction.js:229-305`)
// using public `@earendil-works/pi-ai` estimators (`dist/utils/estimate.d.ts:12,15`) and `DEFAULT_COMPACTION_POLICY` (`dist/index.d.ts:5`).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import type {
	CompactionPolicy,
	CompactionSettings,
	ContextView,
	Conversation,
	ModelRef,
	TaskId,
} from "@earendil-works/pi-durable";
import {
	CompactionEntry,
	DEFAULT_COMPACTION_POLICY,
	defineDoc,
	LiveDoc,
} from "@earendil-works/pi-durable";
import type { BotHarness } from "./harness.ts";

const ctx = BACKGROUND_CONTEXT;

/** Plain error sentence shown when a compaction fails; raw error details stay in server logs. */
export const COMPACTION_ERROR_TEXT = "Couldn't summarize right now. Try again in a moment.";

/**
 * Default compaction override for Pot bots (`HarnessSettings.compaction`, `pi-durable/dist/harness/types.d.ts:648-650`).
 * Keeps `reserveTokens` at 32,768 (26,214 summary+thinking token cap vs pi-durable's 13,107 default) so long-lived
 * always-on bots avoid compaction death spirals, while preserving `keepRecentTokens` (20,000) and `backgroundTokens`.
 */
export const DEFAULT_BOT_COMPACTION: CompactionSettings = {
	reserveTokens: 32_768,
};

/** Conversation document recording the latest manual compaction request for idempotent replay. */
export const CompactRequestDoc = defineDoc<{
	requestId?: string;
	taskId?: string;
	at?: number;
}>({
	kind: "pibot.compact-req",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** Honest context measurement and compaction status for one bot's main conversation. */
export type BotContextInfo = {
	state: "measured" | "not-measured" | "unknown-window";
	tokens?: number;
	contextWindow?: number;
	autoAt?: number;
	blockingAt?: number;
	messages: number;
	canCompact: boolean;
	compacting: boolean;
	lastCompactedAt?: number;
	compactionError?: string;
	model?: { provider: string; modelId: string };
};

/** Domain result of a manual compaction request; mapped to HTTP status codes in `src/web/context-api.ts`. */
export type ManualCompactResult =
	| { kind: "started"; taskId: string }
	| { kind: "running"; taskId: string }
	| { kind: "done"; taskId: string }
	| { kind: "nothing-to-compact" }
	| { kind: "no-model" }
	| { kind: "limit"; reason: "monthly" | "weekly" };

const locks = new Map<string, Promise<unknown>>();

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = locks.get(key) ?? Promise.resolve();
	const run = prev.catch(() => undefined).then(fn);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	locks.set(key, tail);
	void tail.finally(() => {
		if (locks.get(key) === tail) locks.delete(key);
	});
	return run;
}

/** Resolve effective compaction policy: `DEFAULT_COMPACTION_POLICY` + `DEFAULT_BOT_COMPACTION` overlaid by conversation and model overrides. */
export function resolveCompactionPolicy(
	model: ModelRef | undefined,
	override: CompactionSettings | undefined,
): CompactionPolicy {
	const modelKey = model ? `${model.provider}/${model.modelId}` : undefined;
	const perModel = modelKey ? override?.modelOverrides?.[modelKey] : undefined;
	const defaultReserve =
		DEFAULT_BOT_COMPACTION.reserveTokens ?? DEFAULT_COMPACTION_POLICY.reserveTokens;
	return {
		enabled:
			override?.enabled === false
				? false
				: (perModel?.enabled ?? override?.enabled ?? DEFAULT_COMPACTION_POLICY.enabled),
		reserveTokens: perModel?.reserveTokens ?? override?.reserveTokens ?? defaultReserve,
		keepRecentTokens:
			perModel?.keepRecentTokens ??
			override?.keepRecentTokens ??
			DEFAULT_COMPACTION_POLICY.keepRecentTokens,
		backgroundTokens:
			perModel?.backgroundTokens ??
			override?.backgroundTokens ??
			DEFAULT_COMPACTION_POLICY.backgroundTokens,
	};
}

/** Mirror of pi-durable's `selectCut` (`compaction.js:229-253`): index of first kept entry, or undefined if nothing to compact. */
export function selectCut(view: ContextView, keepRecentTokens: number): number | undefined {
	const { contributions } = view;
	const start = view.head === undefined ? 0 : 1;
	const candidates: number[] = [];
	for (let index = start; index < contributions.length; index++) {
		if (isCandidate(contributions, index)) candidates.push(index);
	}
	let kept = 0;
	let cut: number | undefined;
	for (let index = contributions.length - 1; index >= start; index--) {
		for (const message of contributions[index] ?? []) kept += estimateMessageTokens(message);
		if (kept < keepRecentTokens) continue;
		cut = candidates.find((candidate) => candidate >= index) ?? candidates.at(-1);
		break;
	}
	if (cut === undefined) return undefined;
	for (let index = start; index < cut; index++) {
		if ((contributions[index]?.length ?? 0) > 0) return cut;
	}
	return undefined;
}

function isCandidate(contributions: readonly (readonly Message[])[], index: number): boolean {
	const first = contributions[index]?.[0];
	if (first?.role === "assistant") return true;
	if (first?.role !== "user") return false;
	let calls = new Set<string>();
	for (let before = index - 1; before >= 0; before--) {
		const assistant = contributions[before]?.findLast((message) => message.role === "assistant");
		if (assistant === undefined || assistant.role !== "assistant") continue;
		calls = new Set(
			assistant.content.flatMap((content) => (content.type === "toolCall" ? [content.id] : [])),
		);
		break;
	}
	if (calls.size === 0) return true;
	for (let after = index; after < contributions.length; after++) {
		for (const [position, message] of (contributions[after] ?? []).entries()) {
			if (message.role === "assistant" && (after > index || position > 0)) return true;
			if (message.role === "toolResult" && calls.has(message.toolCallId)) return false;
		}
	}
	return true;
}

/**
 * Mirror of pi-durable's `estimateContext` (`compaction.js:290-305`), distinguishing whether a real assistant usage
 * exists after the head marker (`measured`) so callers never present an under-counted estimate as a percentage.
 */
export function measureContext(view: ContextView): { measured: boolean; tokens: number } {
	let measured: Message | undefined;
	const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
	for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
		const entry = view.entries[index];
		if (!entry || entry.id <= after) continue;
		measured = view.contributions[index]?.findLast(
			(message) => message.role === "assistant" && calculateContextTokens(message.usage) > 0,
		);
	}
	const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
	let tokens =
		measured !== undefined && measured.role === "assistant"
			? calculateContextTokens(measured.usage)
			: 0;
	for (const message of view.messages.slice(from)) tokens += estimateMessageTokens(message);
	return { measured: measured !== undefined, tokens };
}

/** Read honest context size, thresholds, and compaction state for a bot's conversation. */
export async function readBotContext(
	bot: BotHarness,
	conversation: Conversation,
): Promise<BotContextInfo> {
	const [agent, view, live] = await Promise.all([
		conversation.agent(ctx),
		conversation.context(ctx),
		bot.harness.snapshot(LiveDoc, conversation.id, ctx),
	]);
	const model = agent.model;
	const policy = resolveCompactionPolicy(model, agent.compaction);
	const limits = model ? bot.modelInfo(model) : undefined;
	const contextWindow = limits?.contextWindow;
	const { measured, tokens } = measureContext(view);
	const canCompact = selectCut(view, policy.keepRecentTokens) !== undefined;
	const compacting = (live?.compactions?.length ?? 0) > 0;
	const compactionError = live?.compactionFailure ? COMPACTION_ERROR_TEXT : undefined;
	const headMsg = view.head && CompactionEntry.is(view.head) ? view.head.model?.[0] : undefined;
	const lastCompactedAt =
		typeof headMsg?.timestamp === "number" && headMsg.timestamp > 0 ? headMsg.timestamp : undefined;

	const blockingAt =
		contextWindow !== undefined ? Math.max(0, contextWindow - policy.reserveTokens) : undefined;
	const autoAt =
		blockingAt !== undefined ? Math.max(0, blockingAt - policy.backgroundTokens) : undefined;

	const state: BotContextInfo["state"] = !measured
		? "not-measured"
		: contextWindow !== undefined
			? "measured"
			: "unknown-window";

	return {
		state,
		...(measured ? { tokens } : {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(autoAt !== undefined ? { autoAt } : {}),
		...(blockingAt !== undefined ? { blockingAt } : {}),
		messages: view.messages.length,
		canCompact,
		compacting,
		...(lastCompactedAt !== undefined ? { lastCompactedAt } : {}),
		...(compactionError ? { compactionError } : {}),
		...(model ? { model: { provider: model.provider, modelId: model.modelId } } : {}),
	};
}

/** Start or join a durable manual compaction for `conversation`, deduplicated by lock, live state, and `requestId`. */
export async function requestManualCompact(
	bot: BotHarness,
	conversation: Conversation,
	requestId: string,
): Promise<ManualCompactResult> {
	const lockKey = `${bot.stateDir}:${String(conversation.id)}`;
	return withLock(lockKey, async () => {
		// 1. Replay of the same requestId returns that task's state without starting a second task.
		const saved = await bot.harness.snapshot(CompactRequestDoc, conversation.id, ctx);
		if (saved?.requestId === requestId && saved.taskId) {
			const task = await bot.harness.getTask(Number(saved.taskId) as TaskId, ctx);
			const running = task !== undefined && task.state.status !== "terminal";
			return { kind: running ? "running" : "done", taskId: saved.taskId };
		}

		// 2. If a compaction is already running on this conversation, join it.
		const live = await bot.harness.snapshot(LiveDoc, conversation.id, ctx);
		const existing = live?.compactions?.[0];
		if (existing) {
			return { kind: "running", taskId: String(existing.taskId) };
		}

		// 3. Require a configured model and respect monthly/weekly spend limits.
		const agent = await conversation.agent(ctx);
		if (!agent.model) return { kind: "no-model" };

		const limitReason = await bot.usage.blockReason(conversation.id);
		if (limitReason !== undefined) {
			return { kind: "limit", reason: limitReason };
		}

		// 4. Mirror `selectCut` so empty compactions return cleanly without spawning a task.
		const policy = resolveCompactionPolicy(agent.model, agent.compaction);
		const view = await conversation.context(ctx);
		if (selectCut(view, policy.keepRecentTokens) === undefined) {
			return { kind: "nothing-to-compact" };
		}

		// 5. Start the durable compaction task, then record the requestId -> taskId mapping.
		const taskId = String(await conversation.compact(undefined, ctx));
		await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(CompactRequestDoc, conversation.id);
			doc.requestId = requestId;
			doc.taskId = taskId;
			doc.at = bot.now();
		}, ctx);
		return { kind: "started", taskId };
	});
}
