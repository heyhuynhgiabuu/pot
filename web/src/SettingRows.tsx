// The rows of Settings › General (docs/settings-design.md, Grok Bot S12–S13): a labelled group — a small heading over one
// raised card — and rows inside it, the label on the left and the control on the right.
import type { ReactNode } from "react";

/** A group of rows under its small heading ("Bot", "Appearance", "Your data"). */
export function SettingGroup(props: { id: string; title: string; children: ReactNode }) {
	return (
		<section className="setting-group" aria-labelledby={`${props.id}-title`}>
			<h2 id={`${props.id}-title`}>{props.title}</h2>
			<div className="setting-card">{props.children}</div>
		</section>
	);
}

/** One row: what it is on the left, the control (or the value as text) on the right. */
export function SettingRow(props: { label: string; children?: ReactNode }) {
	return (
		<div className="setting-row">
			<span className="setting-label">{props.label}</span>
			{props.children === undefined ? null : (
				<div className="setting-control">{props.children}</div>
			)}
		</div>
	);
}
