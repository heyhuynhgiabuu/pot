// Pure provider view model for Settings › Models: clean display names, connected/popular/more grouping, and alias search.
import type { ModelGroup, ProviderRow } from "./api.ts";
import { tr, trPlural } from "./i18n.ts";

/** Ordered list of the six featured providers in "Add an account". */
export const POPULAR_PROVIDER_IDS = [
	"anthropic",
	"openai",
	"openai-codex",
	"google",
	"openrouter",
	"xai",
] as const;

export type PopularProviderId = (typeof POPULAR_PROVIDER_IDS)[number];

export type ProviderMethodType = "Subscription" | "API key" | "Sign-in";

export type ModelProvider = {
	id: string;
	displayName: string;
	providerName: string;
	label: string;
	labels: string[];
	connected: boolean;
	saved: boolean;
	models: number;
	subscription: boolean;
	apiKey: boolean;
	usesSubscription: boolean;
	activeMethod?: ProviderMethodType;
	supportsBoth: boolean;
	subtitle: string;
};

export type GroupedProviders = {
	connected: ModelProvider[];
	popular: ModelProvider[];
	more: ModelProvider[];
};

const POPULAR_DISPLAY_NAMES: Record<PopularProviderId, string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	"openai-codex": "ChatGPT (Codex)",
	google: "Google Gemini",
	openrouter: "OpenRouter",
	xai: "xAI (Grok)",
};

const PROVIDER_ALIASES: Record<string, readonly string[]> = {
	anthropic: ["claude", "sonnet", "opus", "haiku"],
	openai: ["gpt", "chatgpt", "o1", "o3", "o4"],
	"openai-codex": ["chatgpt", "codex", "gpt", "plus", "pro"],
	google: ["gemini", "bard"],
	"google-vertex": ["vertex", "gemini", "gcp", "google cloud"],
	openrouter: ["router"],
	xai: ["grok"],
	"github-copilot": ["copilot", "github"],
	"amazon-bedrock": ["bedrock", "aws", "amazon"],
	azure: ["microsoft", "azure openai"],
	"kimi-coding": ["kimi", "moonshot"],
	moonshotai: ["kimi", "moonshot"],
	"moonshotai-cn": ["kimi", "moonshot"],
	zai: ["glm", "zhipu"],
	"zai-coding-cn": ["glm", "zhipu"],
	huggingface: ["hf", "hugging face"],
	mistral: ["mixtral", "codestral"],
	deepseek: ["r1", "v3"],
};

const POPULAR_INDEX = new Map<string, number>(POPULAR_PROVIDER_IDS.map((id, index) => [id, index]));

function isPopularId(id: string): id is PopularProviderId {
	return POPULAR_INDEX.has(id);
}

/** Derive a clean brand name for any provider, stripping noisy key suffixes when falling back to labels. */
export function cleanProviderName(
	row: Pick<ProviderRow, "id" | "label"> & { providerName?: string },
): string {
	const base = (row.providerName ?? "").trim() || row.label.trim() || row.id;
	const cleaned = base.replace(/\s+API\s+key$/i, "").trim();
	return cleaned || row.label.trim() || row.id;
}

/** Merge subscription and api_key rows per provider id and compute display metadata and chat model counts. */
export function mergeModelProviders(
	rows: readonly ProviderRow[],
	groups?: readonly ModelGroup[],
): ModelProvider[] {
	const modelCounts = new Map<string, number>();
	if (groups) {
		for (const group of groups) modelCounts.set(group.provider, group.models.length);
	}
	type Draft = {
		id: string;
		providerName: string;
		labels: string[];
		connected: boolean;
		saved: boolean;
		models: number;
		subscription: boolean;
		apiKey: boolean;
		usesSubscription: boolean;
		activeMethod?: ProviderMethodType;
	};
	const byId = new Map<string, Draft>();
	for (const row of rows) {
		const existing = byId.get(row.id) ?? {
			id: row.id,
			providerName: cleanProviderName(row),
			labels: [],
			connected: false,
			saved: false,
			models: 0,
			subscription: false,
			apiKey: false,
			usesSubscription: false,
			activeMethod: undefined,
		};
		if (row.providerName?.trim()) existing.providerName = cleanProviderName(row);
		if (row.label && !existing.labels.includes(row.label)) existing.labels.push(row.label);
		if (row.kind === "subscription") {
			existing.subscription = true;
			if (row.usesSubscription !== false) existing.usesSubscription = true;
		} else {
			existing.apiKey = true;
		}
		if (row.connected) {
			existing.connected = true;
			if (row.saved) existing.saved = true;
			if (row.kind === "subscription") {
				existing.activeMethod = row.usesSubscription === false ? "Sign-in" : "Subscription";
			} else if (!existing.activeMethod) {
				existing.activeMethod = "API key";
			}
		}
		existing.models = Math.max(existing.models, row.models);
		byId.set(row.id, existing);
	}
	return [...byId.values()].map((entry) => {
		const displayName = isPopularId(entry.id)
			? POPULAR_DISPLAY_NAMES[entry.id]
			: entry.providerName;
		const supportsBoth = entry.subscription && entry.apiKey;
		const groupCount = modelCounts.get(entry.id);
		const models = entry.connected && groupCount !== undefined ? groupCount : entry.models;
		return {
			id: entry.id,
			displayName,
			providerName: entry.providerName,
			label: displayName,
			labels: entry.labels,
			connected: entry.connected,
			saved: entry.saved,
			models,
			subscription: entry.subscription,
			apiKey: entry.apiKey,
			usesSubscription: entry.usesSubscription,
			...(entry.activeMethod ? { activeMethod: entry.activeMethod } : {}),
			supportsBoth,
			subtitle: deriveSubtitle(entry.id, entry.subscription, entry.apiKey, entry.usesSubscription),
		};
	});
}

/** Separate providers into sorted connected accounts, fixed-order popular options, and remaining sorted providers. */
export function groupModelProviders(
	rows: readonly ProviderRow[],
	groups?: readonly ModelGroup[],
): GroupedProviders {
	const merged = mergeModelProviders(rows, groups);
	const connected: ModelProvider[] = [];
	const popular: ModelProvider[] = [];
	const more: ModelProvider[] = [];
	for (const provider of merged) {
		if (provider.connected) connected.push(provider);
		else if (isPopularId(provider.id)) popular.push(provider);
		else more.push(provider);
	}
	const byName = (a: ModelProvider, b: ModelProvider) =>
		a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
	connected.sort(byName);
	popular.sort((a, b) => (POPULAR_INDEX.get(a.id) ?? 99) - (POPULAR_INDEX.get(b.id) ?? 99));
	more.sort(byName);
	return { connected, popular, more };
}

/** Status text shown on a connected account row or unconnected provider. */
export function providerStatusText(
	provider: Pick<ModelProvider, "connected" | "saved" | "models">,
): string {
	if (!provider.connected) return tr("Not connected");
	const count = trPlural(provider.models, "{n} model", "{n} models");
	return provider.saved
		? `${tr("Connected")} · ${count}`
		: `${tr("Set up on this server")} · ${count}`;
}

/** Plain helper copy shown inside the focused Connect modal. */
export function providerHelperCopy(provider: Pick<ModelProvider, "id" | "displayName">): string {
	if (provider.id === "openai-codex") return "Connect your ChatGPT account to use Codex models.";
	return `Choose how to connect to ${provider.displayName} models.`;
}

/** Choice label for the subscription / OAuth sign-in button in the Connect modal. */
export function subscriptionChoiceLabel(
	provider: Pick<ModelProvider, "id" | "displayName" | "usesSubscription">,
): string {
	if (provider.id === "openai" || provider.id === "openai-codex") return "Sign in with ChatGPT";
	if (provider.id === "anthropic") return "Sign in with Claude";
	if (provider.id === "xai") return "Sign in with Grok";
	if (provider.id === "github-copilot") return "Sign in with GitHub";
	return provider.usesSubscription
		? "Sign in with subscription"
		: `Sign in with ${provider.displayName}`;
}

/** Case-insensitive substring filter over display name, registry name, id, labels, and common aliases. */
export function filterProviders(
	providers: readonly ModelProvider[],
	query: string,
): ModelProvider[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [...providers];
	return providers.filter((provider) => {
		const aliases = PROVIDER_ALIASES[provider.id] ?? [];
		const haystack = [
			provider.displayName,
			provider.providerName,
			provider.id,
			...provider.labels,
			...aliases,
		];
		return haystack.some((term) => term.toLowerCase().includes(needle));
	});
}

function deriveSubtitle(
	id: string,
	subscription: boolean,
	apiKey: boolean,
	usesSubscription: boolean,
): string {
	if (id === "anthropic") {
		if (subscription && apiKey) return "Claude subscription or API key";
		return subscription ? "Claude subscription" : "API key";
	}
	if (id === "openai") {
		if (subscription && apiKey) return "API key or ChatGPT sign-in";
		return subscription ? "ChatGPT sign-in" : "API key";
	}
	if (id === "openai-codex") {
		if (subscription && apiKey) return "Sign in with ChatGPT or API key";
		return subscription ? "Sign in with ChatGPT" : "API key";
	}
	if (id === "xai") {
		if (subscription && apiKey) return "Grok subscription or API key";
		return subscription ? "Grok subscription" : "API key";
	}
	if (subscription && apiKey)
		return usesSubscription ? "Subscription or API key" : "Sign-in or API key";
	if (subscription) return usesSubscription ? "Subscription" : "Sign-in";
	return "API key";
}
