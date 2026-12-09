// Small pure formatters (Usage section, empty chat).

export type UsageBucket = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: { total?: number };
};

export function formatTokens(n: number | undefined): string {
	const value = typeof n === "number" && Number.isFinite(n) ? n : 0;
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
	return String(Math.round(value));
}

export function formatCost(n: number | undefined): string {
	const value = typeof n === "number" && Number.isFinite(n) ? n : 0;
	return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

/** "$10.00", or "$1,250" for a large limit. */
export function dollars(value: number): string {
	return value >= 1000
		? `$${Math.round(value).toLocaleString("en-US")}`
		: `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

/** First sentence of a role, for the empty chat's one plain line (≤ `max` characters). */
export function firstSentence(text: string, max = 140): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const match = /^.*?[.!?](?=\s|$)/.exec(flat);
	const sentence = match ? match[0] : flat;
	return sentence.length > max ? `${sentence.slice(0, max).trimEnd()}…` : sentence;
}
