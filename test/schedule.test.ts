// M3a routine schedules: validation, plain-words descriptions and the next-fire math (America/New_York for daylight
// saving gap and overlap, Asia/Ho_Chi_Minh for a zone without it, UTC for the plain cases).
import assert from "node:assert/strict";
import test from "node:test";
import type { Schedule } from "../src/core/schedule.ts";
import {
	canonicalTimeZone,
	describeClock,
	describeMoment,
	describeNext,
	describeSchedule,
	intervalAfter,
	isValidTimeZone,
	lateWindow,
	nextFire,
	onceAt,
	parseSchedule,
	ScheduleError,
} from "../src/core/schedule.ts";

const NY = "America/New_York";
const HCM = "Asia/Ho_Chi_Minh";
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

test("parseSchedule normalizes good input and refuses bad input in plain words", () => {
	assert.deepEqual(parseSchedule({ kind: "daily", time: "7:05" }), {
		kind: "daily",
		time: "07:05",
	});
	assert.deepEqual(parseSchedule({ kind: "weekdays", time: "18:30" }), {
		kind: "weekdays",
		time: "18:30",
	});
	assert.deepEqual(
		parseSchedule({ kind: "weekly", days: ["Thu", "monday", "mon"], time: "9:00" }),
		{
			kind: "weekly",
			days: ["mon", "thu"],
			time: "09:00",
		},
	);
	assert.deepEqual(parseSchedule({ kind: "monthly", dayOfMonth: 31, time: "08:00" }), {
		kind: "monthly",
		dayOfMonth: 31,
		time: "08:00",
	});
	assert.deepEqual(parseSchedule({ kind: "every", minutes: 5 }), { kind: "every", minutes: 5 });
	for (const bad of [
		{ kind: "daily" },
		{ kind: "daily", time: "24:00" },
		{ kind: "daily", time: "7am" },
		{ kind: "weekly", time: "07:00" },
		{ kind: "weekly", days: ["funday"], time: "07:00" },
		{ kind: "monthly", dayOfMonth: 0, time: "07:00" },
		{ kind: "monthly", dayOfMonth: 32, time: "07:00" },
		{ kind: "monthly", dayOfMonth: 1.5, time: "07:00" },
		{ kind: "every", minutes: 4 },
		{ kind: "every" },
		{ kind: "every", minutes: 60 * 24 * 8 },
		{ kind: "cron", time: "* * * * *" },
		{},
	]) {
		assert.throws(() => parseSchedule(bad), ScheduleError, JSON.stringify(bad));
	}
});

test("describeSchedule reads schedules back in plain words", () => {
	assert.equal(describeSchedule({ kind: "weekdays", time: "07:00" }), "Every weekday at 7:00");
	assert.equal(describeSchedule({ kind: "daily", time: "17:30" }), "Every day at 17:30");
	assert.equal(describeSchedule({ kind: "every", minutes: 30 }), "Every 30 minutes");
	assert.equal(describeSchedule({ kind: "every", minutes: 60 }), "Every hour");
	assert.equal(describeSchedule({ kind: "every", minutes: 120 }), "Every 2 hours");
	assert.equal(
		describeSchedule({ kind: "weekly", days: ["mon", "thu"], time: "09:30" }),
		"Every Monday and Thursday at 9:30",
	);
	assert.equal(
		describeSchedule({ kind: "weekly", days: ["mon", "wed", "fri"], time: "09:00" }),
		"Every Monday, Wednesday and Friday at 9:00",
	);
	assert.equal(
		describeSchedule({ kind: "monthly", dayOfMonth: 1, time: "08:00" }),
		"On the 1st of every month at 8:00",
	);
	assert.equal(
		describeSchedule({ kind: "monthly", dayOfMonth: 22, time: "08:00" }),
		"On the 22nd of every month at 8:00",
	);
	assert.equal(
		describeSchedule({ kind: "monthly", dayOfMonth: 13, time: "08:00" }),
		"On the 13th of every month at 8:00",
	);
	assert.equal(
		describeSchedule({ kind: "monthly", dayOfMonth: 31, time: "08:00" }),
		"On the 31st of every month at 8:00 (the last day of shorter months)",
	);
	// A one-shot keeps its wall clock and takes the weekday from the date (Tue 17 Nov 2026 is a real Tuesday).
	assert.equal(
		describeSchedule({ kind: "once", at: "2026-11-17T15:00" }),
		"Once, Tue 17 Nov at 15:00",
	);
	assert.equal(
		describeSchedule({ kind: "once", at: "2026-11-18T09:05" }),
		"Once, Wed 18 Nov at 9:05",
	);
});

test("time zones: validation and moments shown in the owner's zone", () => {
	assert.ok(isValidTimeZone(NY) && isValidTimeZone(HCM) && isValidTimeZone("UTC"));
	assert.ok(!isValidTimeZone("Mars/Olympus") && !isValidTimeZone("") && !isValidTimeZone(" UTC"));
	assert.equal(describeMoment(utc(2026, 11, 16, 0, 0), HCM), "Mon 16 Nov, 7:00");
	assert.equal(describeClock(utc(2026, 11, 16, 0, 5), HCM), "7:05");
});

test("canonicalTimeZone: place names in the right letter case; abbreviations, offsets and junk are refused", () => {
	assert.equal(canonicalTimeZone("asia/ho_chi_minh"), HCM, "a link name keeps its words");
	assert.equal(canonicalTimeZone(HCM), HCM);
	assert.equal(
		canonicalTimeZone("america/new_york"),
		NY,
		"a name on the platform's list takes its spelling",
	);
	assert.equal(canonicalTimeZone("AMERICA/NEW_YORK"), NY);
	assert.equal(canonicalTimeZone("utc"), "UTC");
	assert.equal(canonicalTimeZone("etc/gmt+5"), "Etc/GMT+5");
	for (const bad of ["EST", "GMT", "+05:00", "-08:00", "Mars/Olympus", " UTC", "", "Asia"])
		assert.equal(canonicalTimeZone(bad), undefined, bad);
});

test("daily and weekdays in a zone without daylight saving (Asia/Ho_Chi_Minh, +07)", () => {
	const daily = { kind: "daily", time: "07:00" } as const;
	// Fri 13 Nov 2026 06:59 local → today 07:00; at 07:00 exactly → tomorrow (strictly after).
	assert.equal(iso(nextFire(daily, HCM, utc(2026, 11, 12, 23, 59))), "2026-11-13T00:00");
	assert.equal(iso(nextFire(daily, HCM, utc(2026, 11, 13, 0, 0))), "2026-11-14T00:00");
	const weekdays = { kind: "weekdays", time: "07:00" } as const;
	// Friday 07:00 local has passed → Monday 16 Nov 07:00 local (00:00Z).
	assert.equal(iso(nextFire(weekdays, HCM, utc(2026, 11, 13, 0, 0))), "2026-11-16T00:00");
	// Saturday and Sunday are skipped from any point of the weekend.
	assert.equal(iso(nextFire(weekdays, HCM, utc(2026, 11, 14, 12, 0))), "2026-11-16T00:00");
	assert.equal(iso(nextFire(weekdays, HCM, utc(2026, 11, 15, 12, 0))), "2026-11-16T00:00");
	assert.equal(iso(nextFire(weekdays, HCM, utc(2026, 11, 16, 0, 0))), "2026-11-17T00:00");
});

test("the local date decides, not the UTC date (a late-evening instant in Ho Chi Minh is already tomorrow)", () => {
	const daily = { kind: "daily", time: "07:00" } as const;
	// 2026-11-13 20:00Z = 2026-11-14 03:00 local → the next 07:00 local is 14 Nov (00:00Z), not 15 Nov.
	assert.equal(iso(nextFire(daily, HCM, utc(2026, 11, 13, 20, 0))), "2026-11-14T00:00");
});

test("weekly: the listed days only, in order", () => {
	const schedule: Schedule = { kind: "weekly", days: ["mon", "thu"], time: "09:30" };
	// Mon 16 Nov 2026, 09:30 UTC has just passed → Thu 19 Nov, then Mon 23 Nov.
	const first = nextFire(schedule, "UTC", utc(2026, 11, 16, 9, 30));
	assert.equal(iso(first), "2026-11-19T09:30");
	assert.equal(iso(nextFire(schedule, "UTC", first)), "2026-11-23T09:30");
});

test("every N minutes is a plain offset, and its interval is N minutes", () => {
	const every = { kind: "every", minutes: 30 } as const;
	assert.equal(nextFire(every, NY, 1_000_000), 1_000_000 + 30 * 60_000);
	assert.equal(intervalAfter(every, NY, 5), 30 * 60_000);
	assert.equal(
		intervalAfter({ kind: "daily", time: "07:00" }, HCM, utc(2026, 11, 13, 0, 0)),
		24 * 3_600_000,
	);
});

test("daylight saving gap: 02:30 on the spring-forward day fires at 03:30 (one gap-length later), once", () => {
	const daily = { kind: "daily", time: "02:30" } as const;
	// New York 2026-03-08: 02:00 EST jumps to 03:00 EDT (07:00Z). 02:30 does not exist.
	const gap = nextFire(daily, NY, utc(2026, 3, 7, 8, 0)); // after 03:00 EST Mar 7
	assert.equal(iso(gap), "2026-03-08T07:30"); // = 03:30 EDT
	assert.equal(describeClock(gap, NY), "3:30");
	// The next day is back to 02:30 local (EDT = 06:30Z); the day before was 02:30 EST (07:30Z).
	assert.equal(iso(nextFire(daily, NY, gap)), "2026-03-09T06:30");
	assert.equal(iso(nextFire(daily, NY, utc(2026, 3, 6, 8, 0))), "2026-03-07T07:30");
	// A time just after the gap is unaffected.
	assert.equal(
		iso(nextFire({ kind: "daily", time: "03:30" }, NY, utc(2026, 3, 7, 12, 0))),
		"2026-03-08T07:30",
	);
});

test("daylight saving overlap: 01:30 on the fall-back day fires at its first occurrence, and not twice", () => {
	const daily = { kind: "daily", time: "01:30" } as const;
	// New York 2026-11-01: 02:00 EDT falls back to 01:00 EST (06:00Z); 01:30 happens at 05:30Z (EDT) and 06:30Z (EST).
	const first = nextFire(daily, NY, utc(2026, 11, 1, 4, 0));
	assert.equal(iso(first), "2026-11-01T05:30");
	// From the first occurrence — or from inside the repeated hour — the next firing is the NEXT day (06:30Z = 01:30 EST).
	assert.equal(iso(nextFire(daily, NY, first)), "2026-11-02T06:30");
	assert.equal(iso(nextFire(daily, NY, utc(2026, 11, 1, 6, 10))), "2026-11-02T06:30");
	// An every-N routine does not care about wall clocks at all.
	assert.equal(nextFire({ kind: "every", minutes: 60 }, NY, first), first + 3_600_000);
});

test("weekdays across the daylight-saving change keep the local 07:00", () => {
	const weekdays = { kind: "weekdays", time: "07:00" } as const;
	// Fri 6 Mar 2026 07:00 EST = 12:00Z; Mon 9 Mar 07:00 EDT = 11:00Z.
	assert.equal(iso(nextFire(weekdays, NY, utc(2026, 3, 6, 12, 0))), "2026-03-09T11:00");
});

test("monthly on the 31st: shorter months fire on their last day (never skipped)", () => {
	const monthly = { kind: "monthly", dayOfMonth: 31, time: "08:00" } as const;
	let at = utc(2026, 1, 1, 0, 0);
	const fired: string[] = [];
	for (let i = 0; i < 6; i++) {
		at = nextFire(monthly, "UTC", at);
		fired.push(iso(at).slice(0, 10));
	}
	assert.deepEqual(fired, [
		"2026-01-31",
		"2026-02-28",
		"2026-03-31",
		"2026-04-30",
		"2026-05-31",
		"2026-06-30",
	]);
	// A leap year's February has a 29th.
	assert.equal(iso(nextFire(monthly, "UTC", utc(2028, 2, 1, 0, 0))).slice(0, 10), "2028-02-29");
	// The 30th: February clamps too; the 15th never does.
	assert.equal(
		iso(
			nextFire({ kind: "monthly", dayOfMonth: 30, time: "08:00" }, "UTC", utc(2026, 2, 1, 0, 0)),
		).slice(0, 10),
		"2026-02-28",
	);
	assert.equal(
		iso(
			nextFire({ kind: "monthly", dayOfMonth: 15, time: "08:00" }, "UTC", utc(2026, 2, 16, 0, 0)),
		).slice(0, 10),
		"2026-03-15",
	);
});

test("monthly across a year end and in a daylight-saving zone", () => {
	const monthly = { kind: "monthly", dayOfMonth: 1, time: "06:00" } as const;
	assert.equal(iso(nextFire(monthly, "UTC", utc(2026, 12, 1, 6, 0))), "2027-01-01T06:00");
	// 1 Nov 06:00 New York is EST after the fall-back: 11:00Z; 1 Oct was EDT: 10:00Z.
	assert.equal(iso(nextFire(monthly, NY, utc(2026, 10, 1, 10, 0))), "2026-11-01T11:00");
});

test("once: at is a local date and time in the owner's zone; past, far-future and impossible times are refused in plain words", () => {
	// Sun 15 Nov 2026, 19:00 in Ho Chi Minh.
	const context = { now: utc(2026, 11, 15, 12, 0), zone: HCM };
	assert.deepEqual(parseSchedule({ kind: "once", at: "2026-11-16T15:00" }, context), {
		kind: "once",
		at: "2026-11-16T15:00",
	});
	// A space instead of the T and a one-digit hour are accepted; the stored spelling is fixed.
	assert.deepEqual(parseSchedule({ kind: "once", at: "2026-11-16 9:05" }, context), {
		kind: "once",
		at: "2026-11-16T09:05",
	});
	// The same wall clock in another zone is another moment: 15:00 is still ahead in New York (20:00Z).
	assert.deepEqual(
		parseSchedule({ kind: "once", at: "2026-11-16T15:00" }, { ...context, zone: NY }),
		{ kind: "once", at: "2026-11-16T15:00" },
	);
	for (const bad of [
		undefined,
		"",
		"tomorrow at 3",
		"2026-11-16",
		"2026-11-16T15",
		"2026-13-01T09:00",
		"2026-02-30T09:00",
		"2026-11-16T24:00",
		"2026-11-16T09:60",
	])
		assert.throws(
			() => parseSchedule({ kind: "once", at: bad }, context),
			/is not a date and time: write it as YYYY-MM-DDTHH:MM/,
			String(bad),
		);
	// In the past: refused, and the message says what time it is now.
	assert.throws(
		() => parseSchedule({ kind: "once", at: "2026-11-15T15:00" }, context),
		/"2026-11-15T15:00" is in the past \(it is Sun 15 Nov, 19:00 now\): give a time in the future/,
	);
	// More than about a year ahead: refused (366 days is the limit).
	assert.deepEqual(parseSchedule({ kind: "once", at: "2027-11-16T15:00" }, context), {
		kind: "once",
		at: "2027-11-16T15:00",
	});
	assert.throws(
		() => parseSchedule({ kind: "once", at: "2027-11-17T15:00" }, context),
		/"2027-11-17T15:00" is more than a year away: a one-time routine can be at most a year ahead/,
	);
	// Without the current time and the owner's zone a one-shot cannot be checked, so it is refused rather than guessed.
	assert.throws(
		() => parseSchedule({ kind: "once", at: "2026-11-16T15:00" }),
		/needs the current time and the user's time zone/,
	);
});

test("once: the same daylight-saving rules as the other kinds (a gap → one gap-length later, an overlap → the first time)", () => {
	// New York 2026-03-08: 02:00 EST jumps to 03:00 EDT, so 02:30 does not exist and fires at 03:30 EDT (07:30Z).
	assert.equal(iso(onceAt({ kind: "once", at: "2026-03-08T02:30" }, NY)), "2026-03-08T07:30");
	// New York 2026-11-01: 01:30 happens twice; the first one (EDT, 05:30Z) is the moment.
	assert.equal(iso(onceAt({ kind: "once", at: "2026-11-01T01:30" }, NY)), "2026-11-01T05:30");
	// A zone without daylight saving: 15:00 in Ho Chi Minh is 08:00Z.
	assert.equal(iso(onceAt({ kind: "once", at: "2026-11-16T15:00" }, HCM)), "2026-11-16T08:00");
	// It fires once: its own moment while it is ahead, then there is no next firing at all.
	const once = { kind: "once", at: "2026-11-16T15:00" } as const;
	const at = onceAt(once, HCM);
	assert.equal(nextFire(once, HCM, at - 1), at);
	assert.throws(() => nextFire(once, HCM, at), ScheduleError);
	assert.equal(intervalAfter(once, HCM, at), Number.POSITIVE_INFINITY);
	assert.equal(lateWindow(once, HCM, at), 3_600_000, "a one-shot gets the whole hour");
	// The other kinds keep min(1 h, half the gap to the next firing).
	assert.equal(lateWindow({ kind: "every", minutes: 30 }, HCM, at), 15 * 60_000);
	assert.equal(lateWindow({ kind: "daily", time: "07:00" }, HCM, at), 3_600_000);
});

test("describeNext: today, tomorrow, a weekday within the week, else the date — in the owner's zone", () => {
	// Sun 15 Nov 2026, 19:00 in Ho Chi Minh (12:00Z).
	const now = utc(2026, 11, 15, 12, 0);
	assert.equal(describeNext(utc(2026, 11, 15, 13, 0), HCM, now), "today at 20:00");
	assert.equal(describeNext(utc(2026, 11, 16, 0, 0), HCM, now), "tomorrow at 7:00");
	// Within the next six days: the weekday name.
	assert.equal(describeNext(utc(2026, 11, 19, 0, 0), HCM, now), "Thursday at 7:00");
	assert.equal(describeNext(utc(2026, 11, 21, 0, 0), HCM, now), "Saturday at 7:00");
	// A week or more away: the date, so "Sunday" is never ambiguous.
	assert.equal(describeNext(utc(2026, 11, 22, 0, 0), HCM, now), "Sun 22 Nov at 7:00");
	assert.equal(describeNext(utc(2026, 11, 23, 0, 0), HCM, now), "Mon 23 Nov at 7:00");
	// The zone decides the day: 23:30Z on Sunday is already Monday morning in Ho Chi Minh.
	assert.equal(
		describeNext(utc(2026, 11, 16, 1, 0), HCM, utc(2026, 11, 15, 23, 30)),
		"today at 8:00",
	);
});
