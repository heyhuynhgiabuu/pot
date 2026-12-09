// Routine schedules (M3a): a small structured schedule (never cron text), the next time it fires, and a plain-words
// description. Pure functions on epoch milliseconds and an IANA time zone; time zones come from `Intl` only (no
// dependency).
//
// Wall-clock rules in a zone with daylight saving (checked against America/New_York in test/schedule.test.ts):
//  - a time that does not exist (the clock jumps forward over it) fires one gap-length later (the clock
//    skips an hour, so 02:30 on a spring-forward day fires at 03:30; the "compatible" rule of the Temporal proposal);
//  - a time that exists twice (the clock goes back) fires at its FIRST occurrence, once, never twice;
//  - `monthly` on day 29–31 fires on the LAST day of a shorter month (31st → 30 Apr, 28/29 Feb) instead of skipping
//    the month: "on the 31st" most likely means "at the end of the month", and a silently skipped month looks broken.
// The same rules hold for a one-shot (`once`): its wall-clock time is turned into an instant by the same helper, so a
// time in a gap fires one gap-length later and a repeated time fires at its first occurrence.

import type { JsonObject } from "@earendil-works/pi-durable";

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export type PollSchedule = {
	kind: "poll";
	server: string;
	tool: string;
	args?: JsonObject;
	cursorPath: string;
	everyMinutes: number;
};

export type Schedule =
	| { kind: "daily"; time: string }
	| { kind: "weekdays"; time: string }
	| { kind: "weekly"; days: Weekday[]; time: string }
	| { kind: "monthly"; dayOfMonth: number; time: string }
	| { kind: "every"; minutes: number }
	/** One run, at a local wall-clock time in the owner's zone (`"YYYY-MM-DDTHH:MM"`); then the routine is done. */
	| { kind: "once"; at: string }
	| PollSchedule;

export type Trigger = Schedule;

export const SCHEDULE_KINDS = [
	"daily",
	"weekdays",
	"weekly",
	"monthly",
	"every",
	"once",
	"poll",
] as const;

/** A routine may not run more often than this. */
export const MIN_EVERY_MINUTES = 5;
/** An `every` interval is at most a week (anything longer is a daily/weekly/monthly schedule). */
export const MAX_EVERY_MINUTES = 7 * 24 * 60;
/** A one-shot may be at most this far ahead (a year and a day: "about a year", leap years included). */
export const MAX_ONCE_AHEAD_DAYS = 366;
/** The longest a firing may be late and still run (`lateWindow`). */
export const LATE_CAP_MS = 60 * 60_000;

/** A schedule the user (or the model on their behalf) gave that cannot be used; the message is plain words. */
export class ScheduleError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScheduleError";
	}
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CLOCK_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** True when `value` is a strict 24-hour `HH:MM` clock string (`00:00`..`23:59`). */
export function isValidClockTime(value: unknown): value is string {
	return typeof value === "string" && CLOCK_RE.test(value);
}

/** Loose input as the tool receives it. */
export type ScheduleInput = {
	kind?: string;
	time?: string;
	days?: readonly string[];
	dayOfMonth?: number;
	minutes?: number;
	at?: string;
	server?: string;
	app?: string;
	tool?: string;
	args?: JsonObject;
	argsJson?: string;
	cursorPath?: string;
	everyMinutes?: number;
};

/** `"7:05"`, `"07:05"` → `"07:05"` (24-hour clock); anything else is a `ScheduleError`. */
export function normalizeTime(time: string | undefined): string {
	const match = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(time ?? "");
	const hour = match ? Number(match[1]) : Number.NaN;
	const minute = match ? Number(match[2]) : Number.NaN;
	if (!match || hour > 23 || minute > 59)
		throw new ScheduleError(
			`"${time ?? ""}" is not a time of day: write it on the 24-hour clock as HH:MM, e.g. 07:00 or 18:30`,
		);
	return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * Validate loose input into a `Schedule` (times normalized, days sorted and unique). A `once` also needs `context` (the
 * current time and the owner's zone): its time must be in the future and at most a year ahead.
 */
export function parseSchedule(
	input: ScheduleInput,
	context?: { now: number; zone: string },
): Schedule {
	switch (input.kind) {
		case "daily":
			return { kind: "daily", time: normalizeTime(input.time) };
		case "weekdays":
			return { kind: "weekdays", time: normalizeTime(input.time) };
		case "weekly": {
			const given = (input.days ?? []).map((day) => day.trim().toLowerCase().slice(0, 3));
			const bad = given.find((day) => !(WEEKDAYS as readonly string[]).includes(day));
			if (given.length === 0 || bad !== undefined)
				throw new ScheduleError(
					"a weekly schedule needs days: one or more of mon, tue, wed, thu, fri, sat, sun",
				);
			const days = WEEKDAYS.filter((day) => given.includes(day));
			return { kind: "weekly", days, time: normalizeTime(input.time) };
		}
		case "monthly": {
			const day = input.dayOfMonth;
			if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 31)
				throw new ScheduleError("a monthly schedule needs dayOfMonth, a whole number from 1 to 31");
			return { kind: "monthly", dayOfMonth: day, time: normalizeTime(input.time) };
		}
		case "once": {
			const at = normalizeOnceAt(input.at);
			if (!context)
				throw new ScheduleError(
					"a one-time schedule needs the current time and the user's time zone",
				);
			const ms = onceAt({ kind: "once", at }, context.zone);
			if (ms <= context.now)
				throw new ScheduleError(
					`"${at}" is in the past (it is ${describeMoment(context.now, context.zone)} now): give a time in the future`,
				);
			if (ms > context.now + MAX_ONCE_AHEAD_DAYS * DAY)
				throw new ScheduleError(
					`"${at}" is more than a year away: a one-time routine can be at most a year ahead`,
				);
			return { kind: "once", at };
		}
		case "interval":
		case "every": {
			const minutes = input.everyMinutes ?? input.minutes;
			if (typeof minutes !== "number" || !Number.isInteger(minutes))
				throw new ScheduleError("an interval trigger needs everyMinutes, a whole number");
			if (minutes < MIN_EVERY_MINUTES)
				throw new ScheduleError(
					`a routine cannot run more often than every ${MIN_EVERY_MINUTES} minutes`,
				);
			if (minutes > MAX_EVERY_MINUTES)
				throw new ScheduleError(
					"for gaps longer than a week use a daily, weekly or monthly schedule",
				);
			return { kind: "every", minutes };
		}
		case "poll": {
			const rawServer = input.app ?? input.server;
			const server = typeof rawServer === "string" ? rawServer.trim() : "";
			const tool = typeof input.tool === "string" ? input.tool.trim() : "";
			const cursorPath = typeof input.cursorPath === "string" ? input.cursorPath.trim() : "";
			const everyMinutes = input.everyMinutes;
			if (!server)
				throw new ScheduleError("a poll trigger needs app (the connected app or server name)");
			if (!tool)
				throw new ScheduleError("a poll trigger needs tool (the connector read tool name)");
			if (!cursorPath)
				throw new ScheduleError(
					"a poll trigger needs cursorPath (the JSON path used to detect new items)",
				);
			if (typeof everyMinutes !== "number" || !Number.isInteger(everyMinutes))
				throw new ScheduleError("a poll trigger needs everyMinutes, a whole number");
			if (everyMinutes < MIN_EVERY_MINUTES)
				throw new ScheduleError(
					`a routine cannot poll more often than every ${MIN_EVERY_MINUTES} minutes`,
				);
			if (everyMinutes > MAX_EVERY_MINUTES)
				throw new ScheduleError(
					"for poll gaps longer than a week use a daily, weekly or monthly schedule",
				);
			let args: JsonObject | undefined;
			if (input.argsJson !== undefined && input.argsJson.trim() !== "") {
				let parsed: unknown;
				try {
					parsed = JSON.parse(input.argsJson);
				} catch {
					throw new ScheduleError("poll argsJson must be a JSON object");
				}
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
					throw new ScheduleError("poll argsJson must be a JSON object");
				args = parsed as JsonObject;
			} else if (input.args !== undefined) {
				if (typeof input.args !== "object" || input.args === null || Array.isArray(input.args))
					throw new ScheduleError("poll args must be a JSON object");
				args = input.args;
			}
			return {
				kind: "poll",
				server,
				tool,
				...(args ? { args } : {}),
				cursorPath,
				everyMinutes,
			};
		}
		default:
			throw new ScheduleError(
				`unknown trigger kind ${JSON.stringify(input.kind ?? "")}: use once, interval, daily, weekdays, weekly, monthly, poll`,
			);
	}
}

// ── Time zones (Intl only) ───────────────────────────────────────────────────────────────────────────────────

/** The server's own zone, the default owner time zone. */
export function defaultTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function isValidTimeZone(zone: string): boolean {
	if (!zone || zone !== zone.trim()) return false;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

/** Lower-case → spelling, from the platform's own list of zones (plus UTC). */
let spellings: Map<string, string> | undefined;

/**
 * The owner-facing spelling of a time zone typed by a person, or undefined when we do not accept it. Accepted: an
 * IANA place name (`Asia/Ho_Chi_Minh`, `Etc/GMT+5`) in any letter case, and `UTC`. Rejected even though `Intl` knows
 * them: abbreviations (`EST`, `GMT`) and offsets (`+05:00`), which are not places (no daylight saving rules, and
 * `Intl` would silently turn `EST` into America/Panama). The spelling is NOT `Intl`'s own canonical name
 * (`resolvedOptions().timeZone` turns Asia/Ho_Chi_Minh into Asia/Saigon): only the letter case is fixed, from the
 * platform's list when the zone is on it, else by capitalising each word (best effort; `Intl` ignores case anyway).
 */
export function canonicalTimeZone(input: string): string | undefined {
	if (!isValidTimeZone(input)) return undefined;
	if (input.toLowerCase() === "utc") return "UTC";
	if (!input.includes("/")) return undefined;
	spellings ??= new Map(
		Intl.supportedValuesOf("timeZone").map((zone) => [zone.toLowerCase(), zone]),
	);
	const known = spellings.get(input.toLowerCase());
	if (known) return known;
	const etc = /^etc\/(gmt|utc)([+-]\d{1,2})?$/iu.exec(input);
	if (etc) return `Etc/${(etc[1] as string).toUpperCase()}${etc[2] ?? ""}`;
	// Not on the list (a link such as Asia/Ho_Chi_Minh): keep the words, capitalise each one.
	const capitalised = input.replace(
		/(^|[/_])([a-z])/gu,
		(_all, edge: string, letter: string) => `${edge}${letter.toUpperCase()}`,
	);
	return input === input.toLowerCase() ? capitalised : input;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

type Wall = {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
};

/** The wall-clock reading of instant `ms` in `zone`. */
function wallAt(ms: number, zone: string): Wall {
	let format = formatters.get(zone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		});
		formatters.set(zone, format);
	}
	let year: number | undefined;
	let month: number | undefined;
	let day: number | undefined;
	let hour: number | undefined;
	let minute: number | undefined;
	let second: number | undefined;
	for (const part of format.formatToParts(new Date(ms))) {
		switch (part.type) {
			case "year":
				year = Number(part.value);
				break;
			case "month":
				month = Number(part.value);
				break;
			case "day":
				day = Number(part.value);
				break;
			case "hour":
				hour = Number(part.value);
				break;
			case "minute":
				minute = Number(part.value);
				break;
			case "second":
				second = Number(part.value);
				break;
		}
	}
	if (
		year === undefined ||
		month === undefined ||
		day === undefined ||
		hour === undefined ||
		minute === undefined ||
		second === undefined
	) {
		throw new Error(`Intl.DateTimeFormat omitted wall-clock parts for ${ms} in ${zone}`);
	}
	return { year, month, day, hour: hour % 24, minute, second };
}

/** The calendar day of instant `ms` in `zone`, as `YYYY-MM-DD` (the usage ledger's day and month keys). */
export function localDay(ms: number, zone: string): string {
	const wall = wallAt(ms, zone);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${wall.year}-${two(wall.month)}-${two(wall.day)}`;
}

/** Offset of `zone` from UTC at instant `ms`, in milliseconds (east positive). */
function offsetAt(ms: number, zone: string): number {
	const wall = wallAt(ms, zone);
	const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
	return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant at which `zone` shows this wall-clock time, with the gap/overlap rules in the file header. */
function wallToEpoch(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	zone: string,
): number {
	const guess = Date.UTC(year, month - 1, day, hour, minute);
	const before = offsetAt(guess - DAY, zone);
	const after = offsetAt(guess + DAY, zone);
	const valid = [...new Set([guess - before, guess - after])].filter((candidate) => {
		const wall = wallAt(candidate, zone);
		return (
			wall.year === year &&
			wall.month === month &&
			wall.day === day &&
			wall.hour === hour &&
			wall.minute === minute
		);
	});
	if (valid.length > 0) return Math.min(...valid); // twice (clock goes back): the first one
	return guess - before; // never (clock jumps forward): one gap-length later
}

function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * The wall-clock parts of a one-shot, `"YYYY-MM-DDTHH:MM"` (a space instead of the `T` and a one-digit hour are
 * accepted; the result is normalized). Anything else, or a date that does not exist (30 February), is a `ScheduleError`.
 */
function parseOnceAt(at: string | undefined): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
} {
	const invalid = () =>
		new ScheduleError(
			`"${at ?? ""}" is not a date and time: write it as YYYY-MM-DDTHH:MM in the user's time zone, e.g. 2026-11-18T15:00`,
		);
	const match = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})\s*$/u.exec(at ?? "");
	if (!match) throw invalid();
	const [, rawYear, rawMonth, rawDay, rawHour, rawMinute] = match;
	if (
		rawYear === undefined ||
		rawMonth === undefined ||
		rawDay === undefined ||
		rawHour === undefined ||
		rawMinute === undefined
	) {
		throw new Error("unreachable: once-at regex has 5 mandatory capture groups");
	}
	const year = Number(rawYear);
	const month = Number(rawMonth);
	const day = Number(rawDay);
	const hour = Number(rawHour);
	const minute = Number(rawMinute);
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > daysInMonth(year, month) ||
		hour > 23 ||
		minute > 59
	)
		throw invalid();
	return { year, month, day, hour, minute };
}

/** A one-shot's `at` in its one stored spelling, `"YYYY-MM-DDTHH:MM"`; a date that does not exist is refused. */
function normalizeOnceAt(at: string | undefined): string {
	const { year, month, day, hour, minute } = parseOnceAt(at);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${year}-${two(month)}-${two(day)}T${two(hour)}:${two(minute)}`;
}

/** The instant a one-shot's local date and time means in `zone` (gap and overlap rules as in the file header). */
export function onceAt(schedule: { kind: "once"; at: string }, zone: string): number {
	const { year, month, day, hour, minute } = parseOnceAt(schedule.at);
	return wallToEpoch(year, month, day, hour, minute, zone);
}

function weekdayOf(year: number, month: number, day: number): Weekday {
	const index = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7; // 0 = Monday
	const weekday = WEEKDAYS[index];
	if (!weekday) throw new Error(`unreachable: weekday index ${index} out of range`);
	return weekday;
}

function matchesDay(schedule: Schedule, year: number, month: number, day: number): boolean {
	const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0 = Sunday
	switch (schedule.kind) {
		case "daily":
			return true;
		case "weekdays":
			return weekday >= 1 && weekday <= 5;
		case "weekly":
			return schedule.days.includes(weekdayOf(year, month, day));
		case "monthly":
			return day === Math.min(schedule.dayOfMonth, daysInMonth(year, month));
		case "every":
			return false;
		case "once":
			return false;
		case "poll":
			return false;
	}
}

/**
 * The first moment strictly after `after` at which `schedule` fires, in `zone`. `every` is `after + minutes`; `poll` is
 * `after + everyMinutes`; `once` is its own moment (and a `ScheduleError` once that has passed: a one-shot never fires
 * twice). Every other kind fires at most once per calendar day.
 */
export function nextFire(schedule: Schedule, zone: string, after: number): number {
	if (schedule.kind === "every") return after + schedule.minutes * MINUTE;
	if (schedule.kind === "poll") return after + schedule.everyMinutes * MINUTE;
	if (schedule.kind === "once") {
		const at = onceAt(schedule, zone);
		if (at > after) return at;
		throw new ScheduleError("this schedule never fires");
	}
	const [hour, minute] = schedule.time.split(":").map(Number);
	if (hour === undefined || minute === undefined) {
		throw new Error(`invalid schedule time: ${JSON.stringify(schedule.time)}`);
	}
	const start = wallAt(after, zone);
	let day = Date.UTC(start.year, start.month - 1, start.day); // midnight UTC of the local date: only used as a calendar
	for (let i = 0; i < 400; i++, day += DAY) {
		const date = new Date(day);
		const year = date.getUTCFullYear();
		const month = date.getUTCMonth() + 1;
		const dayOfMonth = date.getUTCDate();
		if (!matchesDay(schedule, year, month, dayOfMonth)) continue;
		const at = wallToEpoch(year, month, dayOfMonth, hour, minute, zone);
		if (at > after) return at;
	}
	throw new ScheduleError("this schedule never fires");
}

/**
 * The gap between a firing at `at` and the next one: the basis of the "late by more than half" rule. A one-shot has no
 * next firing, so its gap is infinite (its late window is the full cap).
 */
export function intervalAfter(schedule: Schedule, zone: string, at: number): number {
	if (schedule.kind === "once") return Number.POSITIVE_INFINITY;
	return nextFire(schedule, zone, at) - at;
}

/**
 * How late a firing at `at` may be and still run: one hour, or half the gap to the next firing when that is shorter.
 * A one-shot gets the whole hour (hermes-agent.md §2.4: a reminder that arrives three hours late is usually wrong).
 */
export function lateWindow(schedule: Schedule, zone: string, at: number): number {
	return Math.min(LATE_CAP_MS, intervalAfter(schedule, zone, at) / 2);
}

/**
 * Epoch ms when active quiet hours end for `nowMs` in `zone`, or `undefined` when outside quiet hours or disabled.
 * Handles midnight wrap (`start > end`), same-day windows (`start < end`), `start === end` (disabled), and DST.
 */
export function quietHoursEnd(
	nowMs: number,
	zone: string,
	quietHours: { enabled: boolean; start: string; end: string },
): number | undefined {
	if (!quietHours.enabled) return undefined;
	if (!isValidClockTime(quietHours.start) || !isValidClockTime(quietHours.end)) return undefined;
	const [sH, sM] = quietHours.start.split(":").map(Number);
	const [eH, eM] = quietHours.end.split(":").map(Number);
	if (sH === undefined || sM === undefined || eH === undefined || eM === undefined)
		return undefined;
	const startMin = sH * 60 + sM;
	const endMin = eH * 60 + eM;
	if (startMin === endMin) return undefined;

	const wall = wallAt(nowMs, zone);
	const nowMin = wall.hour * 60 + wall.minute;
	let targetYear = wall.year;
	let targetMonth = wall.month;
	let targetDay = wall.day;

	if (startMin < endMin) {
		if (nowMin < startMin || nowMin >= endMin) return undefined;
	} else {
		if (nowMin < startMin && nowMin >= endMin) return undefined;
		if (nowMin >= startMin) {
			const next = new Date(Date.UTC(wall.year, wall.month - 1, wall.day) + DAY);
			targetYear = next.getUTCFullYear();
			targetMonth = next.getUTCMonth() + 1;
			targetDay = next.getUTCDate();
		}
	}

	const endEpoch = wallToEpoch(targetYear, targetMonth, targetDay, eH, eM, zone);
	if (endEpoch > nowMs) return endEpoch;

	// During a DST fall-back repeated hour, wallToEpoch returns the first occurrence; check the second one.
	const guess = Date.UTC(targetYear, targetMonth - 1, targetDay, eH, eM);
	const second = guess - offsetAt(guess + DAY, zone);
	if (second > nowMs) {
		const secondWall = wallAt(second, zone);
		if (
			secondWall.year === targetYear &&
			secondWall.month === targetMonth &&
			secondWall.day === targetDay &&
			secondWall.hour === eH &&
			secondWall.minute === eM
		) {
			return second;
		}
	}
	return undefined;
}

// ── Plain words ──────────────────────────────────────────────────────────────────────────────────────────────

const DAY_NAMES: Record<Weekday, string> = {
	mon: "Monday",
	tue: "Tuesday",
	wed: "Wednesday",
	thu: "Thursday",
	fri: "Friday",
	sat: "Saturday",
	sun: "Sunday",
};
const MONTH_NAMES = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/** `"07:00"` → `"7:00"`. */
function shownTime(time: string): string {
	const [hour, minute] = time.split(":");
	return `${Number(hour)}:${minute}`;
}

function ordinal(n: number): string {
	const rest = n % 100;
	if (rest >= 11 && rest <= 13) return `${n}th`;
	const suffix = ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
	return `${n}${suffix}`;
}

function joinWords(words: string[]): string {
	if (words.length <= 1) return words.join("");
	return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** "Every weekday at 7:00", "Every Monday and Thursday at 9:30", "Every 30 minutes", "Once, Tue 18 Nov at 15:00". */
export function describeSchedule(schedule: Schedule): string {
	switch (schedule.kind) {
		case "once": {
			const { year, month, day, hour, minute } = parseOnceAt(schedule.at);
			const name = DAY_NAMES[weekdayOf(year, month, day)].slice(0, 3);
			return `Once, ${name} ${day} ${MONTH_NAMES[month - 1]} at ${hour}:${String(minute).padStart(2, "0")}`;
		}
		case "daily":
			return `Every day at ${shownTime(schedule.time)}`;
		case "weekdays":
			return `Every weekday at ${shownTime(schedule.time)}`;
		case "weekly": {
			if (schedule.days.length === 7) return `Every day at ${shownTime(schedule.time)}`;
			const names = schedule.days.map((day) => DAY_NAMES[day]);
			return `Every ${joinWords(names)} at ${shownTime(schedule.time)}`;
		}
		case "monthly": {
			const tail = schedule.dayOfMonth >= 29 ? " (the last day of shorter months)" : "";
			return `On the ${ordinal(schedule.dayOfMonth)} of every month at ${shownTime(schedule.time)}${tail}`;
		}
		case "every": {
			const { minutes } = schedule;
			if (minutes === 60) return "Every hour";
			if (minutes % 60 === 0) return `Every ${minutes / 60} hours`;
			return `Every ${minutes} minutes`;
		}
		case "poll": {
			const { server, tool, everyMinutes } = schedule;
			if (everyMinutes === 60) return `Poll ${server}.${tool} every hour`;
			if (everyMinutes % 60 === 0) return `Poll ${server}.${tool} every ${everyMinutes / 60} hours`;
			return `Poll ${server}.${tool} every ${everyMinutes} minutes`;
		}
	}
}

/** A moment in the owner's zone, e.g. `"Tue 17 Nov, 7:00"` (always with the weekday and date: a routine can be days away). */
export function describeMoment(ms: number, zone: string): string {
	const wall = wallAt(ms, zone);
	const name = DAY_NAMES[weekdayOf(wall.year, wall.month, wall.day)].slice(0, 3);
	return `${name} ${wall.day} ${MONTH_NAMES[wall.month - 1]}, ${wall.hour}:${String(wall.minute).padStart(2, "0")}`;
}

/** Just the clock time of a moment in the zone, `"7:00"` (the routine provenance line). */
export function describeClock(ms: number, zone: string): string {
	const wall = wallAt(ms, zone);
	return `${wall.hour}:${String(wall.minute).padStart(2, "0")}`;
}

/**
 * A moment in plain words relative to `now`, in the owner's zone: `"today at 7:00"`, `"tomorrow at 7:00"`,
 * `"Thursday at 7:00"` (within the next six days), else `"Tue 17 Nov at 7:00"`.
 */
export function describeNext(ms: number, zone: string, now: number): string {
	const wall = wallAt(ms, zone);
	const today = wallAt(now, zone);
	const days = Math.round(
		(Date.UTC(wall.year, wall.month - 1, wall.day) -
			Date.UTC(today.year, today.month - 1, today.day)) /
			DAY,
	);
	const clock = `${wall.hour}:${String(wall.minute).padStart(2, "0")}`;
	const name = DAY_NAMES[weekdayOf(wall.year, wall.month, wall.day)];
	if (days === 0) return `today at ${clock}`;
	if (days === 1) return `tomorrow at ${clock}`;
	if (days > 1 && days < 7) return `${name} at ${clock}`;
	return `${name.slice(0, 3)} ${wall.day} ${MONTH_NAMES[wall.month - 1]} at ${clock}`;
}
