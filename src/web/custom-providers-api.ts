// Custom AI providers HTTP API (list, create, update, remove, and model discovery): delegates validation and
// SSRF/DNS-pinning guards to `core/custom-providers.ts` and clears stale bot/default model refs on delete/removal.
import type { CredentialStore, MutableModels } from "@earendil-works/pi-ai";
import { BotBusyError, clearDeletedProviderModels } from "../core/bots.ts";
import {
	buildCustomProvider,
	CustomProviderError,
	type CustomProviderStore,
	discoverCustomProviderModels,
	validateCustomProviderBaseUrl,
	validateCustomProviderId,
	validateCustomProviderInput,
} from "../core/custom-providers.ts";
import type { BotHarness } from "../core/harness.ts";
import type { CustomProviderView } from "../shared/custom-providers.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";
import { assignDefaultModelOnConnect } from "./models-api.ts";

/** Runtime dependencies required for custom provider endpoints (`undefined` -> 503). */
export type CustomProvidersDeps = {
	store: CustomProviderStore;
	models: MutableModels;
	credentials: CredentialStore;
};

function needDeps(deps: CustomProvidersDeps | undefined): CustomProvidersDeps {
	if (!deps) throw new HttpError(503, "custom providers are not available");
	return deps;
}

function mapError(error: unknown): never {
	if (error instanceof HttpError) throw error;
	if (error instanceof CustomProviderError) throw new HttpError(error.status, error.message);
	if (error instanceof BotBusyError) throw new HttpError(409, error.message);
	throw error;
}

async function savedKeyIds(credentials: CredentialStore): Promise<Set<string>> {
	const entries = await Promise.resolve()
		.then(() => credentials.list())
		.catch(() => []);
	return new Set(entries.map((entry) => entry.providerId));
}

function toView(
	config: ReturnType<CustomProviderStore["list"]>[number],
	hasKey: boolean,
): CustomProviderView {
	return { ...config, hasKey };
}

/** `GET /api/settings/models/custom` -> `{ providers: CustomProviderView[] }` (no secrets). */
export async function listCustomProvidersApi(
	deps: CustomProvidersDeps | undefined,
): Promise<ApiResult> {
	const { store, credentials } = needDeps(deps);
	const keyIds = await savedKeyIds(credentials);
	const providers = store.list().map((config) => toView(config, keyIds.has(config.id)));
	return { status: 200, json: { providers } };
}

/** `POST /api/settings/models/custom/discover` -> `{ models: CustomProviderModel[] }`. */
export async function discoverCustomProviderModelsApi(
	deps: CustomProvidersDeps | undefined,
	body: Record<string, unknown>,
	options?: { discover?: typeof discoverCustomProviderModels },
): Promise<ApiResult> {
	const { store, credentials } = needDeps(deps);
	let apiKey =
		typeof body.apiKey === "string" && body.apiKey.trim() !== "" ? body.apiKey.trim() : undefined;
	if (!apiKey && typeof body.providerId === "string" && body.providerId.trim() !== "") {
		const id = body.providerId.trim().toLowerCase();
		const existing = store.get(id);
		if (existing) {
			try {
				const normalizedTarget = validateCustomProviderBaseUrl(body.baseUrl);
				if (new URL(normalizedTarget).origin === new URL(existing.baseUrl).origin) {
					const stored = await credentials.read(id).catch(() => undefined);
					if (stored?.type === "api_key" && stored.key) apiKey = stored.key;
				}
			} catch {
				// Invalid baseUrl will be caught with 400 inside discoverCustomProviderModels.
			}
		}
	}
	try {
		const discover = options?.discover ?? discoverCustomProviderModels;
		const models = await discover({ api: body.api, baseUrl: body.baseUrl, apiKey });
		return { status: 200, json: { models } };
	} catch (error) {
		mapError(error);
	}
}

/** `POST /api/settings/models/custom` -> `201 { provider }`. */
export async function createCustomProviderApi(
	bot: BotHarness,
	deps: CustomProvidersDeps | undefined,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const { store, models, credentials } = needDeps(deps);
	try {
		const { config, apiKey } = validateCustomProviderInput(body);
		if (store.get(config.id)) {
			throw new HttpError(409, `custom provider "${config.id}" already exists`);
		}
		await store.upsert(config);
		if (apiKey !== undefined) {
			await credentials.modify(config.id, async () => ({ type: "api_key", key: apiKey }));
		}
		models.setProvider(buildCustomProvider(config, credentials));
		await assignDefaultModelOnConnect(bot, models, config.id);
		return { status: 201, json: { provider: toView(config, apiKey !== undefined) } };
	} catch (error) {
		mapError(error);
	}
}

/** `PUT /api/settings/models/custom/:id` -> `200 { provider }`. */
export async function updateCustomProviderApi(
	bot: BotHarness,
	deps: CustomProvidersDeps | undefined,
	rawId: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const { store, models, credentials } = needDeps(deps);
	try {
		const id = validateCustomProviderId(rawId);
		const existing = store.get(id);
		if (!existing) throw new HttpError(404, `unknown custom provider "${id}"`);

		const { config, apiKey, clearKey } = validateCustomProviderInput(body, {
			fixedId: id,
		});
		const nextModelIds = new Set(config.models.map((item) => item.id));
		const removedAny = existing.models.some((item) => !nextModelIds.has(item.id));
		if (removedAny) {
			await clearDeletedProviderModels(bot.harness, bot.root, id, nextModelIds);
		}
		if (clearKey) {
			await credentials.delete(id);
		} else if (apiKey !== undefined) {
			await credentials.modify(id, async () => ({ type: "api_key", key: apiKey }));
		}
		await store.upsert(config);
		models.setProvider(buildCustomProvider(config, credentials));
		const keyIds = await savedKeyIds(credentials);
		return { status: 200, json: { provider: toView(config, keyIds.has(id)) } };
	} catch (error) {
		mapError(error);
	}
}

/** `DELETE /api/settings/models/custom/:id` -> `200 { ok: true }` (refuses 409 if an affected bot is busy). */
export async function deleteCustomProviderApi(
	bot: BotHarness,
	deps: CustomProvidersDeps | undefined,
	rawId: string,
): Promise<ApiResult> {
	const { store, models, credentials } = needDeps(deps);
	try {
		const id = validateCustomProviderId(rawId);
		const existing = store.get(id);
		if (!existing) throw new HttpError(404, `unknown custom provider "${id}"`);
		await clearDeletedProviderModels(bot.harness, bot.root, id);
		await store.remove(id);
		models.deleteProvider(id);
		await credentials.delete(id);
		return { status: 200, json: { ok: true } };
	} catch (error) {
		mapError(error);
	}
}
