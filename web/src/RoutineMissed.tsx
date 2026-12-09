// Jobs S4: a passive missed-run notice with the owner's one-time Run now / Skip choice.
import { useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError } from "./api.ts";

/** Show missed-run history in chat; only the currently unanswered notice offers a choice. */
export function RoutineMissed({
	slug,
	notice,
	onUnauthorized,
}: {
	slug: string;
	notice: { routineId: string; name: string; at: number; timezone?: string; pending: boolean };
	onUnauthorized: () => void;
}) {
	const [handled, setHandled] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const resolve = async (run: boolean) => {
		setSaving(true);
		setError("");
		try {
			await api.resolveMissedRoutine(slug, notice.routineId, run);
			setHandled(true);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else
				setError(cause instanceof Error ? cause.message : "Couldn't save your choice. Try again.");
		} finally {
			setSaving(false);
		}
	};
	return (
		<article className="routine-missed" aria-label="Missed routine run">
			<p>
				<strong>{notice.name}</strong> missed a run at{" "}
				{new Date(notice.at).toLocaleString(undefined, { timeZone: notice.timezone })}.
			</p>
			{notice.pending && !handled ? (
				<div className="routine-missed-actions">
					<button
						type="button"
						className="ghost small"
						disabled={saving}
						onClick={() => void resolve(true)}
					>
						Run now
					</button>
					<button
						type="button"
						className="ghost small"
						disabled={saving}
						onClick={() => void resolve(false)}
					>
						Skip
					</button>
				</div>
			) : (
				<p className="quiet">Handled</p>
			)}
			{error ? <Alert message={error} live /> : null}
		</article>
	);
}
