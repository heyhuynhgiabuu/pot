// Model pickers (M2/M3): what the connected subscriptions allow, the saved default model, a bot's own model.
// Session, Origin and JSON rules are the router's; no response carries a credential.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BotBusyError, configureUnsetModels, setBotJobModel, setBotModel } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { getDefaultModel, OwnerDoc, saveDefaultModel } from "../core/routine-store.ts";
import type { SubscriptionModels, Subscriptions } from "../core/subscriptions.ts";
import { type ApiResult, botDto, resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";

function need(subs: Subscriptions | undefined): Subscriptions {
	if (!subs) throw new HttpError(503, "subscriptions are not available");
	return subs;
}

/** `{provider, modelId}` from a body, checked against the available models (400 otherwise). */
async function chosen(
	subs: Subscriptions | undefined,
	body: Record<string, unknown>,
): Promise<{ provider: string; modelId: string }> {
	const { provider, modelId } = body;
	if (typeof provider !== "string" || typeof modelId !== "string" || !provider || !modelId)
		throw new HttpError(400, '"provider" and "modelId" must be non-empty strings');
	const groups = await need(subs).availableModels();
	const ok = groups.some((g) => g.provider === provider && g.models.some((m) => m.id === modelId));
	if (!ok) throw new HttpError(400, "that model is not available: connect its provider first");
	return { provider, modelId };
}

/** `GET /api/settings/models/available` → `{ groups: [{ provider, providerLabel, models }] }`. */
export async function availableModelsApi(subs: Subscriptions | undefined): Promise<ApiResult> {
	return { status: 200, json: { groups: await need(subs).availableModels() } };
}

/** `GET /api/settings/default-model` → `{ model: {provider, modelId} | null }`. */
export async function defaultModelApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: { model: (await getDefaultModel(bot.harness)) ?? null } };
}

/** `PUT /api/settings/default-model {provider, modelId}`: 400 unless the model is available. */
export async function setDefaultModelApi(
	bot: BotHarness,
	subs: Subscriptions | undefined,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const model = await chosen(subs, body);
	await saveDefaultModel(bot.harness, model);
	return { status: 200, json: { model } };
}

/** `PUT /api/bots/:slug/model {provider, modelId}`: 404 unknown bot, 400 unavailable model, 409 while busy. */
export async function setBotModelApi(
	bot: BotHarness,
	subs: Subscriptions | undefined,
	slug: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const model = await chosen(subs, body);
	try {
		await setBotModel(bot.harness, slug, model, { refuseWhenBusy: true });
	} catch (error) {
		if (error instanceof BotBusyError) throw new HttpError(409, error.message);
		throw error;
	}
	const { record } = await resolveBot(bot, slug);
	return { status: 200, json: { bot: await botDto(bot, record) } };
}

/** `PUT /api/bots/:slug/job-model {provider, modelId} | {model: null}`: set or clear the bot's background job model. */
export async function setBotJobModelApi(
	bot: BotHarness,
	subs: Subscriptions | undefined,
	slug: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	if (body.model === null) {
		if (body.provider !== undefined || body.modelId !== undefined) {
			throw new HttpError(400, "send either { provider, modelId } or { model: null }");
		}
		await setBotJobModel(bot.harness, slug, null);
	} else if (body.model !== undefined) {
		throw new HttpError(400, "send either { provider, modelId } or { model: null }");
	} else {
		const model = await chosen(subs, body);
		await setBotJobModel(bot.harness, slug, model);
	}
	const { record } = await resolveBot(bot, slug);
	return { status: 200, json: { bot: await botDto(bot, record) } };
}

/** On first provider sign-in, save its first chat model as default and assign it to idle bots without a model. */
export async function assignDefaultModelOnConnect(
	bot: BotHarness,
	models: Pick<SubscriptionModels, "getAvailable">,
	providerId: string,
): Promise<void> {
	if (await getDefaultModel(bot.harness)) return;
	const available = await models.getAvailable(providerId).catch(() => []);
	const firstChat = available.find((model) => model.type === undefined || model.type === "chat");
	if (!firstChat) return;
	const chosen = { provider: providerId, modelId: firstChat.id };
	let saved = false;
	await bot.harness.commit(async (tx) => {
		const owner = await tx.doc(OwnerDoc);
		if (owner.defaultModel) return;
		owner.defaultModel = chosen;
		saved = true;
	}, BACKGROUND_CONTEXT);
	if (!saved) return;
	await configureUnsetModels(bot.harness, bot.root, chosen);
}
