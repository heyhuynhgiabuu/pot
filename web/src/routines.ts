// The Routines section's words (pure, no React, no DOM): how a routine's state, one past run and the reason it paused
// itself read to someone who is not technical. The server sends the schedule and the next run already in plain words
// (it knows the owner's time zone); everything here is a sentence on top of that. (`startTest` is the one piece that
// calls the API: it only reads the error class.)
import { ApiError, type RoutineInfo, type RoutineRun } from "./api.ts";

/**
 * The state line under the schedule: "Next run tomorrow at 7:00", "Off", "On", or, for a one-shot that is over,
 * "Done" / "Skipped" / "Didn't work".
 */
export function routineState(routine: RoutineInfo): string {
	if (routine.done) {
		if (routine.done.status === "skipped") return "Skipped";
		if (routine.done.status === "failed") return "Didn't work";
		return "Done";
	}
	if (!routine.enabled) return routine.pausedNote ? "Paused" : "Off";
	return routine.nextRun ? `Next run ${routine.nextRun}` : "On";
}

/** One past run in plain words; the note is the run's own short text (the answer's first line, or why it did not run). */
export function runLine(run: RoutineRun): string {
	const note = run.note.trim();
	switch (run.status) {
		case "quiet":
			return "Nothing new";
		case "done":
			return note ? `Reported: ${note}` : "Reported something";
		case "skipped":
			return note ? `Skipped: ${note}` : "Skipped";
		case "failed":
			return note ? `Didn't work: ${note}` : "Didn't work";
		case "test":
			return note ? `Test: ${note}` : "Test run";
	}
}

/**
 * Why the app paused a routine, as a sentence. The core writes the note as
 * `paused itself after 3 failed runs in a row; last problem: …` (routines.ts `record`).
 */
export function pausedSentence(note: string): string {
	const text = note
		.trim()
		.replace(/;\s*last problem:\s*/u, ". Last problem: ")
		.replace(/\.+$/u, "");
	if (!text) return "";
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** The switch's own words: "On", "Off", or "Paused" when the app stopped it (the reason is the line below). */
export function switchText(routine: RoutineInfo): string {
	if (routine.enabled) return "On";
	return routine.pausedNote ? "Paused" : "Off";
}

/** The switch's accessible name: the state is `aria-checked`, so the name only says which routine it is. */
export function switchLabel(routine: RoutineInfo): string {
	return `Run "${routine.name}" on its schedule`;
}

/** What the section says on the switch's own line for a screen reader when a change is in flight. */
export const SWITCH_SAVING = "Saving…";

/**
 * Starts a routine's test and asks the section to look again. A 409 means a test of it is already running (started in
 * another tab or by the bot's own tool): not a failure, the row only has to reload so it shows "Testing…" and the section
 * polls until it is over. Any other error is thrown.
 */
export async function startTest(
	start: () => Promise<unknown>,
	reload: () => void,
): Promise<"started" | "already-running"> {
	try {
		await start();
	} catch (cause) {
		if (!(cause instanceof ApiError && cause.status === 409)) throw cause;
		reload();
		return "already-running";
	}
	reload();
	return "started";
}
