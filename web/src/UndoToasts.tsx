// The Needs you undo toast (issue 29): one persistent status region per waiting decision, owned by App so Undo stays
// reachable after leaving the inbox. App renders it AFTER the shell that carries inert={settingsOpen} — inside that
// shell Settings would hide it — and the narrow-screen CSS docks it under the top edge so it never covers the composer.
import type { BotInfo } from "./api.ts";
import { approvalTitle } from "./approvals.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { decisionWords, type PendingDecision, undoLeft } from "./inbox.ts";

/** The waiting decisions as toasts; renders nothing when no undo window is open. */
/** The undo toasts (issue 29): one persistent `role="status"` region per decision inside its 5 s window — rendered by App outside the inert shell. */
export function UndoToasts(props: {
	windows: readonly PendingDecision[];
	bots: readonly BotInfo[] | undefined;
	now: number;
	onUndo: (key: string) => void;
}) {
	if (props.windows.length === 0) return null;
	return (
		<div className="undo-toasts" role="status">
			{props.windows.map((waiting) => {
				const bot = props.bots?.find((b) => b.slug === waiting.approval.bot);
				const who = bot === undefined ? waiting.approval.bot : displayName(bot);
				const words = `${decisionWords(waiting.decision, waiting.approval, waiting.scope)} — ${approvalTitle(who, waiting.approval)}`;
				const seconds = Math.max(1, Math.ceil(undoLeft(waiting, props.now) / 1000));
				return (
					<div className="undo-toast" key={waiting.key}>
						<span className="undo-toast-what">{words}</span>
						<span className="undo-toast-left" aria-hidden="true">
							{seconds}s
						</span>
						<button
							type="button"
							aria-label={`${tr("Undo")} — ${words}`}
							onClick={() => props.onUndo(waiting.key)}
						>
							{tr("Undo")}
						</button>
					</div>
				);
			})}
		</div>
	);
}
