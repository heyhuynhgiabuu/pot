// P1-2: the weekly review's plain-text recommendation and owner chat action.
import { useEffect, useRef, useState } from "react";
import { newRequestId } from "./api.ts";
import type { EntryDto } from "./state.ts";

/** Show the recommended change with its run history and open one ordinary owner turn. */
export function RoutineSuggestionCard({
	suggestion,
	opened,
	open,
}: {
	suggestion: Extract<EntryDto, { kind: "routine-suggestion" }>;
	opened: boolean;
	open: (id: number, requestId: string) => Promise<boolean>;
}) {
	const request = useRef<{ id: string; pending: boolean } | undefined>(undefined);
	const status = useRef<HTMLSpanElement>(null);
	const restoreFocus = useRef(false);
	const [opening, setOpening] = useState(false);
	const [sent, setSent] = useState(false);
	const isOpened = opened || sent;
	useEffect(() => {
		if (!isOpened || !restoreFocus.current) return;
		restoreFocus.current = false;
		// The action is gone. Leave focus alone if the owner moved it while waiting.
		if (document.activeElement === document.body) status.current?.focus({ preventScroll: true });
	}, [isOpened]);
	const start = async (button: HTMLButtonElement) => {
		if (request.current?.pending) return;
		const attempt = { id: request.current?.id ?? newRequestId(), pending: true };
		request.current = attempt;
		restoreFocus.current = document.activeElement === button;
		setOpening(true);
		try {
			const accepted = await open(suggestion.id, attempt.id);
			if (accepted) setSent(true);
			else restoreFocus.current = false;
		} finally {
			attempt.pending = false;
			setOpening(false);
		}
	};
	return (
		<article className="job-card" aria-label="Suggested routine change">
			<header className="job-card-head">
				<h3>Suggested change for {suggestion.name}</h3>
			</header>
			<p>{suggestion.change}</p>
			<details className="work-receipt">
				<summary>Runs reviewed</summary>
				<div className="receipt-body">
					<ul>
						{suggestion.runs.map(({ at, atText, status, review }) => (
							<li key={`${at}-${status}-${review}`}>
								<time className="tnum" dateTime={new Date(at).toISOString()}>
									{atText ?? new Date(at).toISOString()}
								</time>
								{" · "}
								{review}
							</li>
						))}
					</ul>
				</div>
			</details>
			<div className="job-actions">
				{isOpened ? null : (
					<button
						type="button"
						className="ghost small"
						aria-disabled={opening}
						onClick={(event) => void start(event.currentTarget)}
					>
						{opening ? "Opening…" : "Review suggested changes"}
					</button>
				)}
				<span className="quiet" role="status" tabIndex={-1} ref={status}>
					{isOpened ? "Opened in chat" : null}
				</span>
			</div>
		</article>
	);
}
