// Pure wording and SVG bar geometry for the Context Compaction panel (docs/tech-layer-design.md Slice 2).
import type { BotContextInfo } from "./api.ts";
import { dateLocale, tr } from "./i18n.ts";

/** Plain right-side status for the closed "Chat length" fold (never contains technical jargon). */
export function closedContextStatus(info: BotContextInfo | undefined): string {
	if (!info) return "";
	if (info.compacting) return tr("Summarizing…");
	if (info.state !== "measured" || info.tokens === undefined || info.contextWindow === undefined) {
		return info.messages === 0 ? tr("Fresh chat") : tr("Plenty of room");
	}
	const autoThreshold = info.autoAt ?? info.contextWindow;
	if (autoThreshold > 0 && info.tokens >= autoThreshold * 0.9) return tr("Summarizing soon");
	if (autoThreshold > 0 && info.tokens >= autoThreshold * 0.6) return tr("Getting long");
	return tr("Plenty of room");
}

/** Format a token count in compact human form ("112K", "1.4K", "850"). */
export function formatTokenCount(count: number): string {
	if (count >= 10_000) return `${Math.round(count / 1000)}K`;
	if (count >= 1_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}K`;
	return String(Math.round(count));
}

/** Honest headline shown inside the opened Context Compaction panel. */
export function contextHeadline(info: BotContextInfo): string {
	if (info.state === "measured" && info.tokens !== undefined && info.contextWindow !== undefined) {
		const used = formatTokenCount(info.tokens);
		const total = formatTokenCount(info.contextWindow);
		const base = tr("About {used} of {total}", { used, total });
		return info.autoAt !== undefined && info.autoAt > 0
			? `${base} · ${tr("auto-summarizes near {at}", { at: formatTokenCount(info.autoAt) })}`
			: base;
	}
	if (info.state === "unknown-window" && info.tokens !== undefined) {
		return tr("About {used} used", { used: formatTokenCount(info.tokens) });
	}
	return tr("Measured after the next reply");
}

/** Last-summarized line inside the opened panel. */
export function lastSummarizedText(at: number | undefined): string {
	if (!at) return tr("Last summarized: never");
	const formatted = new Date(at).toLocaleString(dateLocale(), {
		dateStyle: "medium",
		timeStyle: "short",
	});
	return tr("Last summarized: {time}", { time: formatted });
}

/** Pure coordinates for the inline `<svg viewBox="0 0 200 8">` context bar; undefined unless `measured`. */
export function contextBarGeometry(
	info: BotContextInfo,
): { pct: number; fillWidth: number; autoX?: number } | undefined {
	if (
		info.state !== "measured" ||
		info.tokens === undefined ||
		info.contextWindow === undefined ||
		info.contextWindow <= 0
	) {
		return undefined;
	}
	const ratio = Math.min(1, Math.max(0, info.tokens / info.contextWindow));
	const pct = Math.round(ratio * 100);
	const fillWidth = Math.round(ratio * 200);
	const autoX =
		info.autoAt !== undefined && info.autoAt > 0
			? Math.min(198, Math.max(2, Math.round((info.autoAt / info.contextWindow) * 200)))
			: undefined;
	return { pct, fillWidth, ...(autoX !== undefined ? { autoX } : {}) };
}
