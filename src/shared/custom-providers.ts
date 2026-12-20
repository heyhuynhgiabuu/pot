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

/** Default context window applied when a custom model omits one. */
export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 128_000;

/** Default maximum output tokens applied when a custom model omits one. */
export const DEFAULT_CUSTOM_MAX_TOKENS = 8_192;

/** Maximum allowed context window or output token limit on custom models. */
export const CUSTOM_TOKEN_LIMIT_MAX = 10_000_000;

/** Result of parsing an optional user-entered token limit string. */
export type TokenLimitParseResult = { ok: true; value: number | undefined } | { ok: false };

const PLAIN_INT_RE = /^\d+$/;
const COMMA_INT_RE = /^\d{1,3}(?:,\d{3})+$/;
const UNDERSCORE_INT_RE = /^\d{1,3}(?:_\d{3})+$/;
const SHORTHAND_TOKEN_RE = /^(\d+(?:\.\d+)?)\s*([kKmM])$/;

/** Parse an optional token limit string (plain int, thousands commas/underscores, or decimal k/m shorthand). */
export function parseTokenLimitInput(raw: string): TokenLimitParseResult {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: true, value: undefined };
	let parsed: number;
	if (PLAIN_INT_RE.test(trimmed)) {
		parsed = Number(trimmed);
	} else if (COMMA_INT_RE.test(trimmed)) {
		parsed = Number(trimmed.replaceAll(",", ""));
	} else if (UNDERSCORE_INT_RE.test(trimmed)) {
		parsed = Number(trimmed.replaceAll("_", ""));
	} else {
		const short = SHORTHAND_TOKEN_RE.exec(trimmed);
		if (!short) return { ok: false };
		const amount = Number(short[1]);
		const unit = short[2]?.toLowerCase();
		const multiplier = unit === "m" ? 1_000_000 : 1_000;
		const product = amount * multiplier;
		if (!Number.isFinite(product) || product > CUSTOM_TOKEN_LIMIT_MAX) return { ok: false };
		parsed = Math.round(product);
	}
	if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > CUSTOM_TOKEN_LIMIT_MAX) {
		return { ok: false };
	}
	return { ok: true, value: parsed };
}

/** Format an optional token limit as a lossless integer string for editing inputs. */
export function formatTokenLimitInput(value: number | undefined): string {
	return value === undefined ? "" : String(value);
}

/** Format a token count into a compact label (e.g. 200K, 16K, 1.5M) for summary rows. */
export function formatCompactTokenCount(value: number): string {
	if (value >= 999_500) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	if (value >= 10_000) return `${Math.round(value / 1_000)}K`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
	return String(Math.round(value));
}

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
