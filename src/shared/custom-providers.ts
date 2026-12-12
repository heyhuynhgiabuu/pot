// Shared contracts and helpers for custom AI providers (OpenAI-compatible and Anthropic-compatible endpoints).
// Pure module: imports nothing outside src/shared/ and zero node:* modules.

/** Supported wire protocols for user-configured custom providers. */
export type CustomProviderApi = "openai-completions" | "anthropic-messages";

/** One model entry configured under a custom provider. */
export type CustomProviderModel = {
	id: string;
	name?: string;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
};

/** Non-secret persisted configuration for one custom provider (keys stay in model-auth.json). */
export type CustomProviderConfig = {
	id: string;
	name: string;
	api: CustomProviderApi;
	baseUrl: string;
	models: CustomProviderModel[];
};

/** Browser-safe view of a custom provider returned by HTTP APIs (never carries secret values). */
export type CustomProviderView = CustomProviderConfig & {
	hasKey: boolean;
};

/** Maximum number of configured custom providers. */
export const CUSTOM_PROVIDER_MAX = 20;

/** Maximum number of models allowed per custom provider. */
export const CUSTOM_PROVIDER_MAX_MODELS = 100;

/** Strict identifier pattern (single path segment, lowercase ASCII + digits + hyphens, no slash). */
export const CUSTOM_PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** IDs reserved across custom provider routes and pi-ai special providers. */
export const RESERVED_CUSTOM_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"discover",
	"google-ai-ultra",
]);

/** Derive a lowercase custom provider ID from an arbitrary display name. */
export function slugifyProviderName(name: string): string {
	const cleaned = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32)
		.replace(/-+$/g, "");
	if (!cleaned) return "";
	return /^[a-z]/.test(cleaned) ? cleaned : `p-${cleaned}`.slice(0, 32).replace(/-+$/g, "");
}
