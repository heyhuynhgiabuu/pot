// pi-ai model access: builtin providers + saved custom providers over a credential store, plus model selection.
import type { AuthContext, CredentialStore, Models, MutableModels } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { CustomProviderConfig } from "../shared/custom-providers.ts";
import { buildCustomProvider } from "./custom-providers.ts";

export type ModelChoice = { provider: string; modelId: string };

/** `Models` with every builtin provider plus optional custom providers installed over `credentials`. */
export function createBotModels(
	credentials: CredentialStore,
	options?: { customProviders?: readonly CustomProviderConfig[]; authContext?: AuthContext },
): MutableModels {
	const models = createModels({
		credentials,
		...(options?.authContext ? { authContext: options.authContext } : {}),
	});
	for (const provider of builtinProviders()) models.setProvider(provider);
	for (const custom of options?.customProviders ?? []) {
		models.setProvider(buildCustomProvider(custom, credentials));
	}
	return models;
}

/**
 * Which model to use: `PI_PROVIDER` + `PI_MODEL` when both are set, otherwise
 * the first available model (the first provider with complete credentials).
 */
export async function pickModel(models: Models): Promise<ModelChoice | undefined> {
	const provider = process.env.PI_PROVIDER;
	const modelId = process.env.PI_MODEL;
	if (provider && modelId) return { provider, modelId };
	try {
		const [first] = await models.getAvailable();
		return first ? { provider: first.provider, modelId: first.id } : undefined;
	} catch (error) {
		console.error("pi-bot: model lookup failed:", error instanceof Error ? error.message : error);
		return undefined;
	}
}
