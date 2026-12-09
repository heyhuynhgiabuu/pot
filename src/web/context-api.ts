// Web API handlers for GET /api/bots/:slug/context and POST /api/bots/:slug/compact (docs/tech-layer-design.md Slice 2).
import { readBotContext, requestManualCompact } from "../core/context-info.ts";
import type { BotHarness } from "../core/harness.ts";
import { type ApiResult, resolveBot, spendLimitRefusal, weeklyLimitRefusal } from "./api.ts";
import { HttpError } from "./http.ts";

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** Read honest context size, compaction status, and passive quota/spend state for one bot. */
export async function contextApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	const { conversation } = await resolveBot(bot, slug);
	const info = await readBotContext(bot, conversation);
	const computerStatus = bot.computerStatus(slug);
	if (!info.model) {
		return { status: 200, json: { ...info, computerStatus } };
	}
	const [{ billing, providerLabel, planLabel }, report, monthly, botWeekly] = await Promise.all([
		bot.providerBilling(info.model.provider),
		bot.usage.report().catch(() => undefined),
		bot.usage.limit().catch(() => undefined),
		bot.usage.botLimit(slug).catch(() => undefined),
	]);
	const quota = billing === "plan" ? bot.quota.snapshot(info.model.provider) : undefined;
	const planRow =
		billing === "plan"
			? report?.plans.find((row) => row.provider === info.model?.provider)
			: undefined;
	const planUsage = planRow ? { tokens: planRow.tokens, calls: planRow.calls } : undefined;
	const spend = billing === "api" && monthly && botWeekly ? { monthly, botWeekly } : undefined;
	return {
		status: 200,
		json: {
			...info,
			computerStatus,
			billing,
			...(providerLabel ? { providerLabel } : {}),
			...(planLabel ? { planLabel } : {}),
			...(quota ? { quota } : {}),
			...(planUsage ? { planUsage } : {}),
			...(spend ? { spend } : {}),
		},
	};
}

/** Trigger an idempotent manual compaction for one bot, respecting model and spend-limit gates. */
export async function compactApi(
	bot: BotHarness,
	slug: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const { conversation, record } = await resolveBot(bot, slug);
	const requestId = typeof body.requestId === "string" ? body.requestId : "";
	if (!REQUEST_ID.test(requestId)) {
		throw new HttpError(400, '"requestId" must be 1-100 characters of A-Z a-z 0-9 . _ : -');
	}
	const result = await requestManualCompact(bot, conversation, requestId);
	switch (result.kind) {
		case "no-model":
			throw new HttpError(409, "Connect an AI account in Settings › AI accounts first.");
		case "limit":
			if (result.reason === "monthly") {
				throw new HttpError(409, spendLimitRefusal((await bot.usage.limit()).resetsOn));
			}
			throw new HttpError(
				409,
				weeklyLimitRefusal(
					record.name || record.slug,
					(await bot.usage.botLimit(record.slug)).resetsOn,
				),
			);
		case "nothing-to-compact":
			return { status: 200, json: { status: "nothing-to-compact" } };
		case "started":
		case "running":
		case "done":
			return { status: 202, json: { status: result.kind, taskId: result.taskId } };
	}
}
