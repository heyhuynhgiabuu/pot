// Settings Usage charts: shared series, SVG areas and an accessible daily table (Usage & Billing).
import { useId, useState } from "react";
import type { UsageReport } from "./api.ts";
import {
	areaPoints,
	chartKey,
	metricWords,
	plottedDays,
	shortDay,
	stackedAreas,
	tooltipName,
	usageMetric,
	usageSeries,
} from "./usage-words.ts";

/** The selected week's stacked summary and daily chart, in dollars or tokens. */
export function UsageCharts({
	report,
	nameOf,
	split,
}: {
	report: UsageReport;
	nameOf: (slug: string) => string;
	split: "source" | "bot";
}) {
	const [active, setActive] = useState<number | undefined>();
	const tooltipClip = useId();
	const metric = usageMetric(report.total);
	const days = plottedDays(report.days, report.today);
	const series = usageSeries(report, nameOf, split);
	const areas = stackedAreas(
		series.map((row) => row.values),
		120,
	);
	const total = report.total[metric];
	let offset = 0;
	const x = (i: number) => 20 + i * 60;
	const day = active === undefined ? undefined : days[active];
	const tipX =
		active === undefined
			? 0
			: Math.max(4, Math.min(211, active >= 3 ? x(active) - 195 : x(active) + 8));
	return (
		<>
			<svg
				className="usage-stack"
				viewBox="0 0 100 8"
				preserveAspectRatio="none"
				aria-hidden="true"
			>
				<rect className="usage-empty" width="100" height="8" />
				{series.map((row, i) => {
					const width = total > 0 ? (row.total / total) * 100 : 0;
					const left = offset;
					offset += width;
					return <rect key={row.id} className={`usage-s${i}`} x={left} width={width} height="8" />;
				})}
			</svg>
			<ul className="usage-legend">
				{series.map((row, i) => (
					<li key={row.id}>
						<span className={`usage-swatch usage-s${i}`} aria-hidden="true" />
						<span>{row.name}</span>
						<span>{metricWords(row.total, metric)}</span>
						<span>{total > 0 ? Math.round((row.total / total) * 100) : 0}%</span>
					</li>
				))}
			</ul>
			{/* biome-ignore lint/a11y/useSemanticElements: keyboard chart group, not a form. */}
			<div
				className="usage-chart-wrap"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: arrow keys select a day.
				tabIndex={0}
				role="group"
				aria-label="Daily usage, use the arrow keys to read each day"
				onBlur={() => setActive(undefined)}
				onKeyDown={(event) => {
					const next = chartKey(event.key, active, days.length);
					if (!next) return;
					event.preventDefault();
					if (next.stopPropagation) event.stopPropagation();
					setActive(next.active);
				}}
			>
				<span className="sr-only" aria-live="polite">
					{day && active !== undefined
						? [
								shortDay(day.day),
								...series.map(
									(row) => `${row.name}: ${metricWords(row.values[active] ?? 0, metric)}`,
								),
								`Total: ${metricWords(day[metric], metric)}`,
							].join(". ")
						: ""}
				</span>
				<svg
					className="usage-chart"
					viewBox="0 0 400 170"
					aria-hidden="true"
					onMouseLeave={() => setActive(undefined)}
				>
					{areas.map((area, i) => (
						<polygon key={series[i]?.id} className={`usage-s${i}`} points={areaPoints(area)} />
					))}
					{report.days.map((d, i) => (
						<g key={d.day}>
							<text
								className={d.day === report.today ? "usage-day today" : "usage-day"}
								x={x(i)}
								y={150}
								textAnchor="middle"
							>
								{shortDay(d.day)}
							</text>
							{d.day <= report.today ? (
								/* biome-ignore lint/a11y/noStaticElementInteractions: wrapper and table provide keyboard access. */
								<rect
									className="usage-hit"
									x={Math.max(0, x(i) - 30)}
									y={0}
									width={Math.min(400, x(i) + 30) - Math.max(0, x(i) - 30)}
									height={138}
									onMouseEnter={() => setActive(i)}
									onClick={() => setActive(i)}
									onMouseMove={() => setActive(i)}
									onMouseLeave={() => setActive(undefined)}
								/>
							) : null}
						</g>
					))}
					{day && active !== undefined ? (
						<g className="usage-tooltip">
							<line className="usage-guide" x1={x(active)} x2={x(active)} y1={10} y2={132} />
							<rect x={tipX} y={12} width={185} height={28 + series.length * 13 + 16} rx={4} />
							<clipPath id={tooltipClip}>
								<rect x={tipX} y={12} width={185} height={28 + series.length * 13 + 16} />
							</clipPath>
							<clipPath id={`${tooltipClip}-names`}>
								<rect x={tipX + 8} y={12} width={95} height={28 + series.length * 13 + 16} />
							</clipPath>
							<g clipPath={`url(#${tooltipClip})`}>
								<text x={tipX + 8} y={27}>
									{shortDay(day.day)}
								</text>
								{series.map((row, i) => (
									<g key={row.id}>
										<text x={tipX + 8} y={43 + i * 13} clipPath={`url(#${tooltipClip}-names)`}>
											{tooltipName(row.name)}
										</text>
										<text x={tipX + 177} y={43 + i * 13} textAnchor="end">
											{metricWords(row.values[active] ?? 0, metric)}
										</text>
									</g>
								))}
								<text x={tipX + 8} y={43 + series.length * 13}>
									Total
								</text>
								<text x={tipX + 177} y={43 + series.length * 13} textAnchor="end">
									{metricWords(day[metric], metric)}
								</text>
							</g>
						</g>
					) : null}
				</svg>
			</div>
			<table className="sr-only">
				<caption>Daily usage by {split}</caption>
				<thead>
					<tr>
						<th>Day</th>
						{series.map((row) => (
							<th key={row.id}>{row.name}</th>
						))}
						<th>Total</th>
					</tr>
				</thead>
				<tbody>
					{days.map((d, i) => (
						<tr key={d.day}>
							<th>{shortDay(d.day)}</th>
							{series.map((row) => (
								<td key={row.id}>{metricWords(row.values[i] ?? 0, metric)}</td>
							))}
							<td>{metricWords(d[metric], metric)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</>
	);
}
