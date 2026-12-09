// The one short line after Stop: what else was stopped besides the turn, and what could not be (P0-7).
import { tr } from "./i18n.ts";

export type StopSummary = { stopped: string[]; notStopped: string[] };

/** "Stopped: reply from Researcher, routine Morning mail. Could not stop: …"; undefined when there is nothing to say. */
export function stopLine(summary: Partial<StopSummary> | undefined): string | undefined {
	const stopped = Array.isArray(summary?.stopped) ? summary.stopped : [];
	const notStopped = Array.isArray(summary?.notStopped) ? summary.notStopped : [];
	const parts: string[] = [];
	if (stopped.length > 0) parts.push(tr("Stopped: {items}.", { items: stopped.join(", ") }));
	if (notStopped.length > 0)
		parts.push(tr("Could not stop: {items}.", { items: notStopped.join(", ") }));
	return parts.length > 0 ? parts.join(" ") : undefined;
}
