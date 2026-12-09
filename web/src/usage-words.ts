// Words and numbers of Settings › Usage and the spend-limit card (core usage.ts), pure: dates are `YYYY-MM-DD` days of
// the owner's time zone, so they are read as calendar days (UTC), never as the browser's local time.

import type { UsageReport } from "./api.ts";
import { dollars, formatTokens } from "./format.ts";
import { tr } from "./i18n.ts";

export { dollars } from "./format.ts";

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

/** "December 1" for `2026-12-01` (the input itself when it is not a day). */
export function longDay(day: string): string {
	const [, , m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) ?? [];
	if (m === undefined || d === undefined) return day;
	return `${MONTHS[Number(m) - 1] ?? m} ${Number(d)}`;
}

/** "Nov 16" for `2026-11-16`. */
export function shortDay(day: string): string {
	const long = longDay(day);
	const [month, date] = long.split(" ");
	return date === undefined ? long : `${(month ?? "").slice(0, 3)} ${date}`;
}

/** "Nov 16 – Nov 22": a week's range as Grok Bot writes it. */
export function weekRange(from: string, to: string): string {
	return `${shortDay(from)} – ${shortDay(to)}`;
}

/** The day `n` days after `day` (calendar arithmetic). */
export function shiftDay(day: string, n: number): string {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The sentence of the chat card when the limit stopped or refused the bot's work. */
export function limitCardText(limitUsd: number, resetsOn: string): string {
	return tr(
		"This month's API key spend reached your {limit} limit, so bots that use an API key don't start new work. It starts again on {date}, or you can raise the limit.",
		{ limit: dollars(limitUsd), date: longDay(resetsOn) },
	);
}

/** The sentence of the chat card when a bot's weekly limit stopped or refused its work. */
export function weeklyLimitCardText(botName: string, limitUsd: number, resetsOn: string): string {
	return tr(
		"This week's API key spend for {bot} reached your {limit} limit, so it won't start new API key work until {date}. You can raise the limit in {bot}'s settings.",
		{ bot: botName, limit: dollars(limitUsd), date: longDay(resetsOn) },
	);
}

/** The quiet notice in a bot's chat when API-key spend reaches 80% of the monthly spend limit. */
export function monthlyWarningNotice(limitUsd: number, spent: number, resetsOn: string): string {
	return tr(
		"You have used 80% of this month's {limit} limit ({spent} spent; starts again on {date}).",
		{ limit: dollars(limitUsd), spent: dollars(spent), date: longDay(resetsOn) },
	);
}

/** The quiet notice in a bot's chat when it reaches 80% of its weekly spend limit. */
export function weeklyWarningNotice(
	botName: string,
	limitUsd: number,
	spent: number,
	resetsOn: string,
): string {
	return tr(
		"{bot} has used 80% of this week's {limit} limit ({spent} spent; starts again on {date}).",
		{ bot: botName, limit: dollars(limitUsd), spent: dollars(spent), date: longDay(resetsOn) },
	);
}

/** What a model row's Cost cell says: dollars, "In your plan" for a subscription, "Unknown" for an unpriced model. */
export function costCell(row: {
	billing: "api" | "plan";
	cost: number;
	costKnown: boolean;
}): string {
	if (row.billing === "plan") return tr("In your plan");
	if (!row.costKnown && row.cost === 0) return tr("Unknown");
	return dollars(row.cost);
}

/** A parsed dollar amount for the limit field, or undefined when it is not one (more than 0, at most two decimals). */
export function parseDollars(text: string): number | undefined {
	const trimmed = text.trim().replace(/^\$/, "").replace(/,/g, "");
	if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	return value > 0 && value <= 1_000_000 ? value : undefined;
}

/** Source labels shared by the ledger views. */
export const sourceNames = {
	chat: "You",
	routine: "Routines",
	room: "Group chats",
	helper: "Bots asking bots",
	job: "Jobs",
} as const;
/** The week's metric, with dollars taking precedence over tokens. */
export function usageMetric(total: { cost: number }): "cost" | "tokens" {
	return total.cost > 0 ? "cost" : "tokens";
}
/** A chart value in dollars or compact tokens. */
export function metricWords(value: number, metric: "cost" | "tokens"): string {
	return metric === "cost" ? dollars(value) : tr("{count} tokens", { count: formatTokens(value) });
}
/** Cumulative area bounds, scaled together so every day's total fits the chart. */
export function stackedAreas(
	series: readonly (readonly number[])[],
	height = 100,
): { bottom: number[]; top: number[] }[] {
	const count = series[0]?.length ?? 0;
	const sums = Array.from({ length: count }, (_, i) =>
		series.reduce((sum, row) => sum + (row[i] ?? 0), 0),
	);
	const max = Math.max(0, ...sums);
	let bottom = Array<number>(count).fill(0);
	return series.map((row) => {
		const top = bottom.map((v, i) => v + (max > 0 ? ((row[i] ?? 0) / max) * height : 0));
		const area = { bottom, top };
		bottom = top;
		return area;
	});
}
/** Only elapsed calendar days are data: future days must not look like zero usage. */
export function plottedDays<T extends { day: string }>(days: readonly T[], today: string): T[] {
	return days.filter((day) => day.day <= today);
}

/** Polygon points in the daily plot, with a visible half-step band for a single day. */
export function areaPoints(area: { top: readonly number[]; bottom: readonly number[] }): string {
	const edge = (values: readonly number[]) =>
		values.length === 1
			? [`0,${130 - (values[0] ?? 0)}`, `50,${130 - (values[0] ?? 0)}`]
			: values.map((value, i) => `${20 + i * 60},${130 - value}`);
	return [...edge(area.top), ...edge(area.bottom).reverse()].join(" ");
}

/** Short tooltip labels leave room for values; other views keep the full name. */
export function tooltipName(name: string): string {
	const letters = Array.from(name);
	return letters.length > 12 ? `${letters.slice(0, 11).join("")}…` : name;
}

/** Stable series identities keep duplicate display names separate, including the folded bots. */
export function usageSeries(
	report: Pick<UsageReport, "total" | "days" | "today" | "bySource"> & {
		byBot: readonly Pick<UsageReport["byBot"][number], "slug" | "cost" | "tokens">[];
	},
	nameOf: (slug: string) => string,
	split: "source" | "bot",
) {
	const metric = usageMetric(report.total);
	const days = plottedDays(report.days, report.today);
	if (split === "source")
		return (Object.keys(sourceNames) as (keyof typeof sourceNames)[])
			.filter(
				(key) =>
					key !== "helper" || report.bySource.helper.tokens > 0 || report.bySource.helper.cost > 0,
			)
			.map((key) => ({
				id: key,
				name: sourceNames[key],
				total: report.bySource[key][metric],
				values: days.map((day) => day.bySource[key][metric]),
			}));
	const bots = [...report.byBot].sort((a, b) => b[metric] - a[metric]);
	const groups = bots
		.slice(0, 5)
		.map((row) => ({ id: `bot:${row.slug}`, name: nameOf(row.slug), slugs: [row.slug] }));
	if (bots.length > 5)
		groups.push({ id: "__other", name: "Other bots", slugs: bots.slice(5).map((row) => row.slug) });
	return groups.map((group) => ({
		id: group.id,
		name: group.name,
		total: bots
			.filter((row) => group.slugs.includes(row.slug))
			.reduce((sum, row) => sum + row[metric], 0),
		values: days.map((day) =>
			group.slugs.reduce((sum, slug) => sum + (day.byBot[slug]?.[metric] ?? 0), 0),
		),
	}));
}

/** A handled chart key selects a day or dismisses it; undefined lets Settings handle the key. */
export function chartKey(
	key: string,
	active: number | undefined,
	count: number,
): { active: number | undefined; stopPropagation: boolean } | undefined {
	if (key === "Escape")
		return active === undefined ? undefined : { active: undefined, stopPropagation: true };
	if (count === 0) return undefined;
	let next: number;
	if (key === "ArrowRight") next = Math.min(count - 1, (active ?? -1) + 1);
	else if (key === "ArrowLeft") next = Math.max(0, (active ?? count) - 1);
	else if (key === "Home") next = 0;
	else if (key === "End") next = count - 1;
	else return undefined;
	return { active: next, stopPropagation: false };
}
