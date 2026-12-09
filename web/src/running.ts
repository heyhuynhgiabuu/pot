// Pure words for the sidebar's "Running now" button (the first load keeps only these; the rows' words are running-rows.ts) (docs/design.md "Running now"; no React, no DOM).
import type { RunningNow } from "./api.ts";
import { trPlural } from "./i18n.ts";

/** The number the Needs you inbox watches: only the count, so a new check-in note never reloads the inbox. */
export function activeCount(data: RunningNow | undefined): number | undefined {
	return data?.active;
}

/** How many tasks the line counts: those listed plus those that did not fit (a task waiting for the owner is Needs you's). */
export function runningTotal(data: RunningNow): number {
	return data.running.length + (data.more ?? 0);
}

/** The button's words: "1 task running", "3 tasks running". */
export function runningButtonText(count: number): string {
	return trPlural(count, "{n} task running", "{n} tasks running");
}
