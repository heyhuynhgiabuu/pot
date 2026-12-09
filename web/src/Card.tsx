// A section card of a Settings page (docs/settings-design.md): raised, radius 12, a 15/600 heading (an h2 under the
// page's h1), optional action on the right.
import type { ReactNode } from "react";

export function Card(props: {
	id: string;
	title: string;
	/** Quiet control on the right of the heading (e.g. Refresh). */
	extra?: ReactNode;
	danger?: boolean;
	children: ReactNode;
}) {
	return (
		<section
			className={props.danger ? "card danger" : "card"}
			id={props.id}
			aria-labelledby={`${props.id}-title`}
		>
			<div className="card-head">
				<h2 id={`${props.id}-title`}>{props.title}</h2>
				{props.extra}
			</div>
			{props.children}
		</section>
	);
}
