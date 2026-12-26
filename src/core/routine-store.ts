// Routine storage (M3a): what a bot's routines look like on disk, plus the helpers bots.ts needs (it must not import
// routines.ts, which imports bots.ts).
//
//   - `pibot.routine`       conversation doc family keyed by routine id (`r1`, `r2`…), on the BOT's conversation
//   - `pibot.routine-index` conversation doc { ids, next }: the family's index (a family cannot be listed)
//   - `pibot.owner`         session doc { timezone }: the owner's chosen time zone; "" = Auto-detect (the server's zone)
//   - `pibot.routine-run`   conversation doc { submissions }: the inputs of the routine runs delivered lately (last
//                           ROUTINE_RUN_KEPT); the safety floor (routines.ts) compares them with the live run's inputs
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Cursor,
	DocumentReader,
	Harness,
	TaskId,
	Tx,
} from "@earendil-works/pi-durable";
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import {
	cleanLocationCity,
	isIsoCountryCode,
	type OwnerLocation,
	validateCity,
} from "../shared/location.ts";
import type { Preauth } from "./routine-preauth.ts";
import type { Schedule } from "./schedule.ts";
import { defaultTimeZone, isValidClockTime } from "./schedule.ts";

const ctx = BACKGROUND_CONTEXT;

export const ROUTINE_TASK_KIND = "pibot.routine-fire";
/** Entry kind of a prompt delivered by a routine (`data: { routineId, name, at, test? }`); the model sees `content`. */
export const ROUTINE_ENTRY_KIND = "pibot.routine";
/** Display-only owner choice for a run missed while the server was off or asleep. */
export const ROUTINE_MISSED_ENTRY_KIND = "pibot.routine-missed";
/**
 * Entry kind of the display-only line "Routine 'x' paused after 3 failed runs" (`data: { routineId, name, at, failures }`).
 * It has no `model` field, so it never reaches the model: `EntryRecord.model` is "absent for display or bookkeeping
 * entries" (pi-durable dist/types.d.ts:451-452), and a write of only `kind` and `data` "changes nothing the model sees"
 * (harness/types.d.ts:861-863).
 */
export const ROUTINE_PAUSED_ENTRY_KIND = "pibot.routine-paused";

/** What a routine run answers, exactly, when it has nothing new to report. */
export const QUIET_SENTINEL = "NOTHING_NEW";

export const MAX_ROUTINES = 10;
export const MAX_RUNS_KEPT = 20;
/** Consecutive failed runs after which a routine pauses itself. */
export const MAX_FAILURES = 3;
export const MAX_NAME_CHARS = 80;
export const MAX_PROMPT_CHARS = 4000;
/** Default per-routine runs-per-hour cap (prevents event/poll storms from waking the model repeatedly). */
export const DEFAULT_MAX_RUNS_PER_HOUR = 12;
/** Default event coalescing window in ms: rapid triggers within this window coalesce into one run. */
export const DEFAULT_COALESCE_MS = 5_000;

export type RunStatus = "done" | "quiet" | "skipped" | "failed" | "test";
export type RoutineNotify = "on_change" | "always" | "silent";
export type RunRecord = {
	at: number;
	status: RunStatus;
	note: string;
	/** The run's own check, separate from scheduler notes. Absent on older records. */
	review?: string;
	work?: { conversation: number; startedAt: number; endedAt: number };
};

export type Routine = {
	preauth?: Preauth[];
	missedPolicy?: "catch-up" | "skip" | "ask";
	/** When to post routine results in chat: "on_change" (default), "always", or "silent". */
	notify?: RoutineNotify;
	missed?: { at: number } | null;
	catchUpFor?: number;
	/** Owner-started missed run, tracked separately from the next scheduled fire. */
	catchUpTask?: number | null;
	id: string;
	name: string;
	prompt: string;
	/** Optional skill name referenced by this routine (resolved to the latest SKILL.md at run time). */
	skill?: string;
	/** Set when the owner asks to set up the weekly feedback template. */
	weeklyReview?: true;
	schedule: Schedule;
	enabled: boolean;
	/** Epoch ms; 0 = the member was never written (it does not exist). */
	createdAt: number;
	/** Newest last, at most MAX_RUNS_KEPT. */
	lastRuns: RunRecord[];
	consecutiveFailures: number;
	/** Why the routine is off when the app paused it (`""` = the user paused it, or it is on). */
	pausedNote: string;
	/** The sleeping task that fires next (null while paused): `task` is its id, `at` the planned time (epoch ms). */
	pending: { task: number; at: number } | null;
	/** Legacy scalar Stop marker, still honored when reading older saved fires. */
	stoppedFire?: number;
	/** Fires whose admission Stop cancelled while checking their trigger or waiting for the bot. */
	stoppedFires?: number[];
	/** Id of the `routine` tool task that created it: a rerun after a crash finds its routine instead of adding another. */
	createdBy: number;
	/** Ids of the last `routine` tool tasks that started a test run: a rerun after a crash must not start a second one. */
	testedBy: number[];
	/**
	 * A one-shot that is over: when it was due and how its one run ended (null = still pending, or not a one-shot).
	 * `enabled` is false and `pending` null with it, so nothing is scheduled again and `revive` leaves it alone.
	 * Absent on routines stored before one-shots existed.
	 */
	done?: { at: number; status: RunStatus } | null;
	/**
	 * Id of the test task that is queued or running (null = none): one test per routine at a time, whoever asked
	 * (the panel's button or the bot's tool). Cleared when the test records its run; a marker whose task is gone or
	 * ended without recording is stale and ignored (routines.ts `testing`). Absent on routines stored before it existed.
	 */
	testing?: number | null;
	/** Last seen cursor value for a `poll` trigger (`null`/`undefined` = no cursor stored yet). Absent on older docs. */
	cursor?: string | null;
	/** Epoch ms timestamps of recent runs that woke the model (last hour), for the per-routine runs-per-hour cap. */
	recentRunsAt?: number[];
};

/** Owner-configured quiet hours window (24-hour `HH:MM` in the owner's timezone). */
export type QuietHours = {
	enabled: boolean;
	start: string;
	end: string;
};

/** Default quiet hours when unset: disabled, suggested 22:00–07:00 window. */
export const DEFAULT_QUIET_HOURS: QuietHours = {
	enabled: false,
	start: "22:00",
	end: "07:00",
};

/** Global owner kill switch halting all scheduled/catch-up/poll routine runs without altering per-routine `enabled`. */
export type RoutinesPausedState = {
	at: number;
	reason?: string;
};

type IndexValue = { ids: string[]; next: number };
/** `defaultModel` (M2): the model new bots and the primary bot at start use; absent = none saved (env / first available). */
type OwnerValue = {
	timezone: string;
	location?: OwnerLocation;
	defaultModel?: { provider: string; modelId: string };
	quietHours?: QuietHours;
	routinesPaused?: RoutinesPausedState;
};
type RunValue = { submissions: number[] };

/** How many delivered routine inputs the floor remembers (more than the 10 routines a bot can have). */
export const ROUTINE_RUN_KEPT = 50;
export const MAX_TESTED_BY_KEPT = 20;

const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

export const RoutineDoc = defineDocFamily<Routine, string>({
	kind: "pibot.routine",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: (id) => ({
		id,
		preauth: [],
		missedPolicy: "catch-up",
		missed: null,
		name: "",
		prompt: "",
		schedule: { kind: "daily", time: "00:00" },
		enabled: false,
		createdAt: 0,
		lastRuns: [],
		consecutiveFailures: 0,
		pausedNote: "",
		pending: null,
		createdBy: 0,
		testedBy: [],
		testing: null,
		done: null,
		cursor: null,
		recentRunsAt: [],
	}),
	checkpointWhen,
});

export const RoutineIndexDoc = defineDoc<IndexValue>({
	kind: "pibot.routine-index",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ids: [], next: 1 }),
	checkpointWhen,
});

export const OwnerDoc = defineDoc<OwnerValue>({
	kind: "pibot.owner",
	version: 1,
	scope: "session",
	initial: () => ({ timezone: "" }),
	checkpointWhen,
});

export const RoutineRunDoc = defineDoc<RunValue>({
	kind: "pibot.routine-run",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ submissions: [] }),
	checkpointWhen,
});

/** A routine that exists (a family member that was written has a name). */
export function exists(routine: Readonly<Routine> | undefined): routine is Readonly<Routine> {
	return routine !== undefined && routine.createdAt > 0;
}

/** The owner's time zone: the stored one, else (not stored yet) the server's. */
export async function getOwnerTimezone(read: DocumentReader): Promise<string> {
	return (await read.snapshot(OwnerDoc, ctx))?.timezone || defaultTimeZone();
}

/** Global routine pause state when the owner has paused all routines, or `undefined` when active. */
export async function getRoutinesPaused(
	read: DocumentReader,
): Promise<RoutinesPausedState | undefined> {
	return (await read.snapshot(OwnerDoc, ctx))?.routinesPaused;
}

/** The owner's configured approximate location (`{ city?, country? }`), or undefined when unset. */
export async function getOwnerLocation(read: DocumentReader): Promise<OwnerLocation | undefined> {
	const saved = (await read.snapshot(OwnerDoc, ctx))?.location;
	if (!saved) return undefined;
	const city = cleanLocationCity(saved.city);
	const country =
		typeof saved.country === "string" && isIsoCountryCode(saved.country.toUpperCase())
			? saved.country.toUpperCase()
			: undefined;
	if (!city && !country) return undefined;
	return { ...(city ? { city } : {}), ...(country ? { country } : {}) };
}

/** Validate and save (or clear when both fields are empty) the owner's approximate location on `OwnerDoc`. */
export async function saveOwnerLocation(
	harness: Harness,
	next: { city?: string | null; country?: string | null },
): Promise<OwnerLocation | undefined> {
	return harness.commit(async (tx) => {
		const owner = await tx.doc(OwnerDoc);
		const current = owner.location ?? {};

		let nextCity: string | undefined = cleanLocationCity(current.city);
		if (next.city !== undefined) {
			if (next.city === null) {
				nextCity = undefined;
			} else {
				const checked = validateCity(next.city);
				if (!checked.ok) throw new Error(checked.error);
				nextCity = checked.value;
			}
		}

		let nextCountry: string | undefined =
			typeof current.country === "string" && isIsoCountryCode(current.country.toUpperCase())
				? current.country.toUpperCase()
				: undefined;
		if (next.country !== undefined) {
			if (next.country === null || next.country.trim() === "") {
				nextCountry = undefined;
			} else {
				const code = next.country.trim().toUpperCase();
				if (!isIsoCountryCode(code)) {
					throw new Error("Country must be a valid 2-letter ISO country code.");
				}
				nextCountry = code;
			}
		}

		if (!nextCity && !nextCountry) {
			delete owner.location;
			return undefined;
		}
		const stored: OwnerLocation = {
			...(nextCity ? { city: nextCity } : {}),
			...(nextCountry ? { country: nextCountry } : {}),
		};
		owner.location = stored;
		return { ...stored };
	}, ctx);
}

/** The saved default model (M2), or undefined when the owner never picked one. */
export async function getDefaultModel(
	read: DocumentReader,
): Promise<{ provider: string; modelId: string } | undefined> {
	const saved = (await read.snapshot(OwnerDoc, ctx))?.defaultModel;
	return saved ? { provider: saved.provider, modelId: saved.modelId } : undefined;
}

/** Save the default model (M2). */
export async function saveDefaultModel(
	harness: Harness,
	model: { provider: string; modelId: string },
): Promise<void> {
	await harness.commit(async (tx) => {
		const owner = await tx.doc(OwnerDoc);
		owner.defaultModel = { provider: model.provider, modelId: model.modelId };
	}, ctx);
}

/** The owner's quiet hours setting, defaulting to disabled (`22:00`–`07:00`) when never set. */
export async function getQuietHours(read: DocumentReader): Promise<QuietHours> {
	const saved = (await read.snapshot(OwnerDoc, ctx))?.quietHours;
	if (!saved) return { ...DEFAULT_QUIET_HOURS };
	return {
		enabled: saved.enabled === true,
		start: isValidClockTime(saved.start) ? saved.start : DEFAULT_QUIET_HOURS.start,
		end: isValidClockTime(saved.end) ? saved.end : DEFAULT_QUIET_HOURS.end,
	};
}

/** Validate and save the owner's quiet hours setting to `OwnerDoc`. */
export async function saveQuietHours(
	harness: Harness,
	next: Partial<QuietHours>,
): Promise<QuietHours> {
	return harness.commit(async (tx) => {
		const owner = await tx.doc(OwnerDoc);
		const current = owner.quietHours ?? DEFAULT_QUIET_HOURS;
		const enabled = next.enabled !== undefined ? next.enabled : current.enabled;
		if (typeof enabled !== "boolean") throw new Error('"enabled" must be true or false');
		const start = next.start !== undefined ? next.start : current.start;
		const end = next.end !== undefined ? next.end : current.end;
		if (!isValidClockTime(start))
			throw new Error("Quiet hours start time must be HH:MM (00:00 to 23:59).");
		if (!isValidClockTime(end))
			throw new Error("Quiet hours end time must be HH:MM (00:00 to 23:59).");
		const stored: QuietHours = { enabled, start, end };
		owner.quietHours = stored;
		return { ...stored };
	}, ctx);
}

/** One routine of a bot (by the bot's conversation), or undefined. */
export async function readRoutine(
	read: DocumentReader,
	conversationId: ConversationId,
	id: string,
): Promise<Readonly<Routine> | undefined> {
	const routine = await read.snapshot(RoutineDoc, conversationId, id, ctx);
	return exists(routine) ? routine : undefined;
}

/** All routines of a bot, oldest first. */
export async function listRoutines(
	read: DocumentReader,
	conversationId: ConversationId,
): Promise<Readonly<Routine>[]> {
	const index = await read.snapshot(RoutineIndexDoc, conversationId, ctx);
	const routines: Readonly<Routine>[] = [];
	for (const id of index?.ids ?? []) {
		const routine = await readRoutine(read, conversationId, id);
		if (routine) routines.push(routine);
	}
	return routines;
}

/** Inside `tx`: remove every routine of a bot (its docs and the index entry). Returns the pending task ids. */
export async function retireRoutines(tx: Tx, conversationId: ConversationId): Promise<number[]> {
	const index = await tx.doc(RoutineIndexDoc, conversationId);
	const pending: number[] = [];
	for (const id of index.ids) {
		const routine = await tx.doc(RoutineDoc, conversationId, id, id);
		if (routine.pending) pending.push(routine.pending.task);
		if (routine.catchUpTask) pending.push(routine.catchUpTask);
		await tx.retireDoc(RoutineDoc, conversationId, id);
	}
	index.ids.splice(0, index.ids.length);
	return pending;
}

/**
 * Abort every live routine task (sleeping or running) of a bot's conversation — scheduled ones and test runs. A task
 * that wakes anyway finds its routine gone or its `pending` pointer changed and ends by itself, so a failed abort
 * here only costs one early wake-up.
 */
export async function cancelRoutineTasks(
	harness: Harness,
	conversationId: ConversationId,
): Promise<void> {
	const live: TaskId[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await harness.commit(
			(tx) => tx.scanTasks({ conversationId, kind: ROUTINE_TASK_KIND }, 100, cursor),
			ctx,
		);
		for (const task of page.items)
			if (task.state.status !== "terminal" && task.state.status !== "completing")
				live.push(task.id);
		cursor = page.next;
	} while (cursor !== undefined);
	for (const id of live) await harness.abortTask(id, ctx).catch(() => {});
}
