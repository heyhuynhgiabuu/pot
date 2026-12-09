// The chat card "Monthly spend limit reached" (core usage.ts, decision D3 hard stop): the limit stopped or refused this
// bot's work. One plain sentence and a button to Settings › Usage, where the limit is raised or turned off.
import { useId } from "react";
import { tr } from "./i18n.ts";
import { formatPlace } from "./settings.ts";
import { limitCardText, weeklyLimitCardText } from "./usage-words.ts";

export function SpendLimitCard(props: { limitUsd: number; resetsOn: string }) {
	const id = useId();
	return (
		<div className="approval">
			<section className="approval-card spend-limit-card" aria-labelledby={`${id}-t`}>
				<p className="approval-title" id={`${id}-t`}>
					{tr("Monthly spend limit reached")}
				</p>
				<p className="spend-limit-text">{limitCardText(props.limitUsd, props.resetsOn)}</p>
				<div className="approval-actions">
					<button
						type="button"
						className="primary small"
						onClick={() => {
							window.location.hash = formatPlace({ page: "usage" });
						}}
					>
						{tr("Open Usage settings")}
					</button>
				</div>
			</section>
		</div>
	);
}

export function WeeklyLimitCard(props: {
	bot: string;
	botName: string;
	limitUsd: number;
	resetsOn: string;
}) {
	const id = useId();
	return (
		<div className="approval">
			<section className="approval-card spend-limit-card" aria-labelledby={`${id}-t`}>
				<p className="approval-title" id={`${id}-t`}>
					{tr("Weekly limit reached for {name}", { name: props.botName })}
				</p>
				<p className="spend-limit-text">
					{weeklyLimitCardText(props.botName, props.limitUsd, props.resetsOn)}
				</p>
				<div className="approval-actions">
					<button
						type="button"
						className="primary small"
						onClick={() => {
							window.location.hash = formatPlace({ page: "bot", slug: props.bot });
						}}
					>
						{tr("Open Usage settings")}
					</button>
				</div>
			</section>
		</div>
	);
}
