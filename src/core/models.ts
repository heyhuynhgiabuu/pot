// pi-ai model access: builtin providers over a credential store, plus model selection.
import type { CredentialStore, Models, MutableModels } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

export type ModelChoice = { provider: string; modelId: string };

/** `Models` with every builtin provider installed over `credentials`. */
export function createBotModels(credentials: CredentialStore): MutableModels {
	const models = createModels({ credentials });
	for (const provider of builtinProviders()) models.setProvider(provider);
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
