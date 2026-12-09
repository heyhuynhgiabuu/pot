// HTTP side of P0-6 web search provider configuration: `GET|PUT|DELETE /api/settings/web-search`.
// Secrets (Brave / Tavily API keys) are stored in pi-bot's vault (`vault.json`) and never returned in any response.

import { ConnectorSecretError } from "../core/connector-vault.ts";
import type { BotHarness } from "../core/harness.ts";
import { WebConfigError, type WebSearchProvider } from "../core/web.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

const ALLOWED_FIELDS: readonly string[] = ["provider", "searxngUrl", "apiKey"];

export async function webSearchConfigApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: await bot.web.getConfig() };
}

export async function setWebSearchConfigApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	for (const field of Object.keys(body)) {
		if (!ALLOWED_FIELDS.includes(field)) {
			throw new HttpError(
				400,
				`unknown field ${JSON.stringify(field)}: web-search takes ${ALLOWED_FIELDS.join(", ")}`,
			);
		}
	}
	const provider = body.provider;
	if (
		provider !== null &&
		provider !== "searxng" &&
		provider !== "brave" &&
		provider !== "tavily"
	) {
		throw new HttpError(400, 'provider must be "searxng", "brave", "tavily", or null');
	}
	if (body.searxngUrl !== undefined && typeof body.searxngUrl !== "string") {
		throw new HttpError(400, "searxngUrl must be a string");
	}
	if (body.apiKey !== undefined && typeof body.apiKey !== "string") {
		throw new HttpError(400, "apiKey must be a string");
	}
	try {
		const view = await bot.web.setConfig({
			provider: provider as WebSearchProvider | null,
			searxngUrl: body.searxngUrl,
			apiKey: body.apiKey,
		});
		return { status: 200, json: view };
	} catch (error) {
		if (error instanceof WebConfigError || error instanceof ConnectorSecretError) {
			throw new HttpError(400, error.message);
		}
		throw error;
	}
}

export async function clearWebSearchConfigApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: await bot.web.clearConfig() };
}
