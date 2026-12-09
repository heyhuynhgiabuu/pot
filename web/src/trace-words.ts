// Plain-language formatting and state copy for Settings › Computer › Run trace (docs/tech-layer-design.md Slice 3).
import type { TraceConfig, TraceOutcome } from "./trace-api.ts";

/** Short status shown on the right side of the closed Run trace fold. */
export function traceSummaryStatus(config: TraceConfig | undefined): string {
	if (!config) return "";
	if (config.stopped) return "Stopped";
	if (config.enabled && config.active) return "Recording";
	if (config.enabled && !config.active) return "Turning on";
	if (!config.enabled && config.active) return "Turning off";
	return "Off";
}

/** Exact sentence explaining the switch and recorder state inside the opened Run trace panel. */
export function traceStatusSentence(config: TraceConfig): string {
	if (config.stopped) {
		return "Recording stopped because of a storage problem.";
	}
	if (config.enabled && config.active) {
		return "Recording. Kept for 7 days. Never includes message text, prompts or tool arguments.";
	}
	if (config.enabled && !config.active) {
		return "Turned on. Recording starts when this server is restarted.";
	}
	if (!config.enabled && config.active) {
		return "Turned off. Recording stops when this server is restarted.";
	}
	return "Off. Turn on, then restart this server, to record runs.";
}

/** Format a duration in milliseconds as plain text (`340ms`, `1.2s`, `1m 5s`). */
export function formatTraceDuration(ms: number): string {
	const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
	if (safe < 1000) return `${Math.max(1, Math.round(safe))}ms`;
	const sec = safe / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const mins = Math.floor(sec / 60);
	const rem = Math.round(sec - mins * 60);
	return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Format a token count (`7.4k`, `512`). */
export function formatTraceTokens(count: number): string {
	const safe = Number.isFinite(count) && count > 0 ? count : 0;
	return safe >= 1000
		? `${(safe / 1000).toFixed(1).replace(/\.0$/, "")}k`
		: String(Math.round(safe));
}

/** Format a dollar cost (`$0.02`), or empty string when zero. */
export function formatTraceCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "";
	return `$${cost.toFixed(2)}`;
}

/** Plain label for a run's outcome. */
export function formatTraceOutcome(outcome: TraceOutcome): string {
	if (outcome === "error") return "Failed";
	if (outcome === "unanswered") return "Stopped";
	return "Done";
}

/** Short local timestamp for a run row. */
export function formatTraceTime(startedMs: number): string {
	if (!Number.isFinite(startedMs) || startedMs <= 0) return "";
	return new Date(startedMs).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		hour12: true,
	});
}

/** SVG bar geometry (`x` and `width` in 0..100 viewBox units) for one step inside a run. */
export function stepBarGeometry(
	offsetMs: number,
	durationMs: number,
	totalMs: number,
): { x: number; width: number } {
	if (!Number.isFinite(totalMs) || totalMs <= 0) return { x: 0, width: 100 };
	const rawX = Math.max(0, Math.min(98, (Math.max(0, offsetMs) / totalMs) * 100));
	const rawW = (Math.max(0, durationMs) / totalMs) * 100;
	const width = Math.max(2, Math.min(100 - rawX, rawW));
	return { x: Number(rawX.toFixed(1)), width: Number(width.toFixed(1)) };
}
