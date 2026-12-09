// An inline error in the flow (docs/design.md §8): alert icon, one plain sentence, a "Details" disclosure for the
// technical reason, and at most one action. Everything is a React text child (escaped).
import { useState } from "react";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";

export function Alert(props: {
	message: string;
	/** The technical reason; only in the DOM once "Details" is opened. */
	details?: string;
	action?: { label: string; onClick: () => void };
	/** Announce it (an error that appears after an action of the user). */
	live?: boolean;
	/** "bad" (default) is the red error look; "note" is the quiet informational toast; "warn" is a warning notice. */
	tone?: "bad" | "note" | "warn";
}) {
	const { message, details, action, live, tone = "bad" } = props;
	const [shown, setShown] = useState(false);
	return (
		<div
			className={
				tone === "note" ? "alert note-tone" : tone === "warn" ? "alert warn-tone" : "alert"
			}
			role={live ? "alert" : tone === "warn" ? "status" : undefined}
		>
			<span className="alert-icon">
				<Icon name={tone === "note" ? "check" : "alert"} />
			</span>
			<div className="alert-body">
				<p>{message}</p>
				{action || details ? (
					<div className="alert-actions">
						{action ? (
							<button type="button" className="ghost small" onClick={action.onClick}>
								{action.label}
							</button>
						) : null}
						{details ? (
							<button
								type="button"
								className="link"
								aria-expanded={shown}
								onClick={() => setShown(!shown)}
							>
								{tr("Details")}
							</button>
						) : null}
					</div>
				) : null}
				{shown && details ? <pre className="alert-detail">{details}</pre> : null}
			</div>
		</div>
	);
}
