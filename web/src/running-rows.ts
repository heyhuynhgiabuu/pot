// Pure words and snapshot rules for the rows of the "Running now" list (docs/design.md "Running now"; lazy chunk with RunningList.tsx).
import type { JobInfo, RunningTask } from "./api.ts";
import { tr } from "./i18n.ts";
import { relativeTime } from "./sidebar.ts";

/** What a row says it is doing: the newest check-in note, else how long it has worked, else that it waits for a slot. */
export function runningLine(task: RunningTask, now: number): string {
	if (task.note) return task.note;
	if (task.status === "queued") return tr("Waiting to start");
	const since = relativeTime(task.startedAt, now);
	return since === tr("now") ? tr("Working · just started") : tr("Working · {since}", { since });
}

/** Stable row key: job ids are per bot. */
export function runningKey(task: RunningTask): string {
	return `${task.bot}:${task.id}`;
}

/** The list as drawn: frozen while the pointer or the focus is inside it. */
export type RunningSnapshot = { tasks: readonly RunningTask[]; now: number };

/** The next drawn list: unchanged while `held`, otherwise the incoming one. */
export function nextRunningSnapshot(
	current: RunningSnapshot,
	incoming: RunningSnapshot,
	held: boolean,
): RunningSnapshot {
	return held ? current : incoming;
}

/** The live region's words after a Stop: what the server says happened, never a start or a finish. */
export function stoppedWords(title: string, status: JobInfo["status"]): string {
	return status === "cancelled"
		? tr("Stopped: {title}", { title })
		: tr("{title} had already finished", { title });
}
