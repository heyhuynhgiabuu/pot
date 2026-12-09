// Server stderr log for pi-durable reports (P7): the upgrade and definition failures a harness reports through
// `HarnessOptions.onReport` (node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts:776), which otherwise
// vanish because they fail no user turn. Only what a `Report` itself carries is logged: `ReportInfo` — the `kind`,
// `task` (`id`, `kind`, `conversationId`), optional `extension` and `reason` (dist/types.d.ts:138) — and its `error`
// (dist/types.d.ts:177), reduced to one clipped, redacted line by failure-log.ts `sanitizeErrorDetail`. No stored
// document, entry or prompt text is read to fill a line in.
import type { Report } from "@earendil-works/pi-durable";
import { sanitizeErrorDetail } from "./failure-log.ts";

/** Writes one line to the server's stderr: the default sink, as failure-log.ts has. */
export function writeStderrLine(line: string): void {
	process.stderr.write(`${line}\n`);
}

/**
 * One stderr line for a report worth logging, or `undefined` for a kind this log does not cover. The two upgrade
 * failures are the ones a running install meets without any user action: a task whose stored state cannot be
 * migrated (it stays blocked until the code changes) and a task that keeps running under a definition a newer
 * version no longer registers.
 */
export function formatHarnessReport(report: Report): string | undefined {
	switch (report.kind) {
		case "migration_failed": {
			const subject = `pi-bot: ${report.task.kind} task ${report.task.id} (conversation ${report.task.conversationId})`;
			const extension = report.extension ? `, extension ${report.extension}` : "";
			return withDetail(
				`${subject}: its stored state could not be migrated, so it is blocked until the code changes${extension}`,
				report.error,
			);
		}
		case "task_outdated": {
			const subject = `pi-bot: ${report.task.kind} task ${report.task.id} (conversation ${report.task.conversationId})`;
			const extension = report.extension ? `, extension ${report.extension}` : "";
			return withDetail(
				`${subject}: still running under an older definition (${report.reason})${extension}`,
				report.error,
			);
		}
		default:
			return undefined;
	}
}

/** `line`, plus the report's own error as one clipped, redacted detail (never a second line, never a raw object). */
function withDetail(line: string, error: unknown): string {
	const detail = sanitizeErrorDetail(errorText(error));
	return detail ? `${line}: ${detail}` : line;
}

function errorText(error: unknown): string | undefined {
	if (error === undefined) return undefined;
	return error instanceof Error ? error.message : String(error);
}

/** The `HarnessOptions.onReport` callback: logs the kinds `formatHarnessReport` covers, drops the rest. Never throws
 * (the harness drops a throwing `onReport`, which would hide the very failure being reported). */
export function logHarnessReports(
	log: (line: string) => void = writeStderrLine,
): (report: Report) => void {
	return (report) => {
		try {
			const line = formatHarnessReport(report);
			if (line) log(line);
		} catch {
			// A broken log sink must not become a second failure.
		}
	};
}
