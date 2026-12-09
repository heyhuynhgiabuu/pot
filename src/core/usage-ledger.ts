// The usage ledger (Settings › Usage, Grok Bot "Usage & Billing" parity): what every model call used, kept apart from
// the harness. One append-only JSON line per call in `<dir>/<YYYY-MM>.jsonl` (the month of the owner's time zone at
// the call). When a month is over its file is folded once into one line per day, bot, model, source and billing (`n`
// calls), so a year is twelve small files. A torn last line (a crash in the middle of a write) is skipped on read.
//
// Why not the harness's `pi.usage` doc: it holds per-conversation totals with no day, source or bot slug, and a
// deleted bot's conversation takes its totals along. The ledger is history; `pi.usage` stays the per-chat total.
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

/** What started the run: the owner's message, a routine, a group chat, another bot's question, or a background job. */
export type UsageSource = "chat" | "routine" | "room" | "helper" | "job";
/** How a call is paid: `api` = an API key (counts toward the monthly spend limit), `plan` = a subscription sign-in. */
export type Billing = "api" | "plan";

/** One model call, or in a folded month the sum of `calls` calls with the same day, bot, model, source and billing. */
export type UsageRecord = {
	/** `YYYY-MM-DD` in the owner's time zone when the call ended. */
	day: string;
	bot: string;
	provider: string;
	model: string;
	source: UsageSource;
	billing: Billing;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** US dollars as pi-ai reports them (`usage.cost.total`); 0 when the model has no price (unknown, or free). */
	cost: number;
	calls: number;
};

type Line = {
	d: string;
	b: string;
	p: string;
	m: string;
	s: UsageSource;
	k: Billing;
	i: number;
	o: number;
	r: number;
	w: number;
	c: number;
	n: number;
};

const MONTH_FILE = /^(\d{4}-\d{2})\.jsonl$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The append-only usage files of one install. Single writer (the pi-bot process); every method is synchronous. */
export class UsageLedger {
	readonly #dir: string;
	/** API-key dollars per month, filled from the file on first use and kept current by `append`. */
	readonly #apiSpend = new Map<string, number>();
	/** API-key dollars per bot for a `[from, to]` week range, filled on first use and kept current by `append`. */
	readonly #botWeekSpend = new Map<
		string,
		{ from: string; to: string; byBot: Map<string, number> }
	>();

	/** Opens (creates) `dir` and folds every month before `currentMonth` that is not folded yet. */
	constructor(dir: string, currentMonth: string) {
		this.#dir = dir;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const month of this.months()) if (month < currentMonth) this.fold(month);
	}

	/** Every month that has a file, oldest first. */
	months(): string[] {
		return readdirSync(this.#dir)
			.map((name) => MONTH_FILE.exec(name)?.[1])
			.filter((month): month is string => month !== undefined)
			.sort();
	}

	/** Adds one call (one line) to the file of its day's month. */
	append(record: UsageRecord): void {
		const month = record.day.slice(0, 7);
		const file = this.#file(month);
		const fresh = !existsSync(file);
		// A crash in the middle of a write left a torn last line: start on a new line, so only the torn one is lost.
		const lead = fresh || endsWithNewline(file) ? "" : "\n";
		appendFileSync(file, `${lead}${JSON.stringify(toLine(record))}\n`, { mode: 0o600 });
		if (fresh) chmodSync(file, 0o600);
		if (record.billing === "api" && this.#apiSpend.has(month))
			this.#apiSpend.set(month, (this.#apiSpend.get(month) ?? 0) + record.cost);
		if (record.billing === "api") {
			for (const entry of this.#botWeekSpend.values()) {
				if (record.day >= entry.from && record.day <= entry.to)
					entry.byBot.set(record.bot, (entry.byBot.get(record.bot) ?? 0) + record.cost);
			}
		}
	}

	/** Every record of the days `from`..`to` (inclusive, `YYYY-MM-DD`). */
	records(from: string, to: string): UsageRecord[] {
		const out: UsageRecord[] = [];
		for (const month of this.months()) {
			if (month < from.slice(0, 7) || month > to.slice(0, 7)) continue;
			for (const record of this.#read(month))
				if (record.day >= from && record.day <= to) out.push(record);
		}
		return out;
	}

	/** Dollars spent through API keys in `month` (`YYYY-MM`): what the monthly spend limit counts. */
	apiSpend(month: string): number {
		let spent = this.#apiSpend.get(month);
		if (spent === undefined) {
			spent = 0;
			for (const record of this.#read(month)) if (record.billing === "api") spent += record.cost;
			this.#apiSpend.set(month, spent);
		}
		return spent;
	}

	/** Dollars spent by `bot` through API keys in `from`..`to` (inclusive, `YYYY-MM-DD`): what the per-bot weekly limit counts. */
	botApiSpend(bot: string, from: string, to: string): number {
		const key = `${from}:${to}`;
		let entry = this.#botWeekSpend.get(key);
		if (!entry) {
			const byBot = new Map<string, number>();
			for (const record of this.records(from, to)) {
				if (record.billing === "api")
					byBot.set(record.bot, (byBot.get(record.bot) ?? 0) + record.cost);
			}
			entry = { from, to, byBot };
			this.#botWeekSpend.set(key, entry);
		}
		return entry.byBot.get(bot) ?? 0;
	}

	/**
	 * Rewrites a finished month as one line per day, bot, model, source and billing. Atomic (a temp file renamed over
	 * the old one); a month that is already folded is left as it is.
	 */
	fold(month: string): void {
		this.#botWeekSpend.clear();
		this.#apiSpend.delete(month);
		const records = this.#read(month);
		const groups = new Map<string, UsageRecord>();
		for (const record of records) {
			const key = JSON.stringify([
				record.day,
				record.bot,
				record.provider,
				record.model,
				record.source,
				record.billing,
			]);
			const sum = groups.get(key);
			if (sum) addInto(sum, record);
			else groups.set(key, { ...record });
		}
		const file = this.#file(month);
		if (groups.size === records.length && lineCount(file) === records.length) return;
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, [...groups.values()].map((r) => `${JSON.stringify(toLine(r))}\n`).join(""), {
			mode: 0o600,
		});
		renameSync(tmp, file);
	}

	#file(month: string): string {
		return path.join(this.#dir, `${month}.jsonl`);
	}

	#read(month: string): UsageRecord[] {
		const file = this.#file(month);
		if (!existsSync(file)) return [];
		const out: UsageRecord[] = [];
		for (const text of readFileSync(file, "utf8").split("\n")) {
			if (text === "") continue;
			const record = fromLine(text);
			if (record) out.push(record);
		}
		return out;
	}
}

/** `a` += `b` (tokens, cost and calls). */
export function addInto(a: UsageRecord, b: UsageRecord): void {
	a.input += b.input;
	a.output += b.output;
	a.cacheRead += b.cacheRead;
	a.cacheWrite += b.cacheWrite;
	a.cost += b.cost;
	a.calls += b.calls;
}

/** The day `n` days after `day` (`YYYY-MM-DD`, calendar arithmetic, no time zone). */
export function addDays(day: string, n: number): string {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The Monday of the week `day` is in (weeks run Monday to Sunday). */
export function weekStart(day: string): string {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
	return addDays(day, -((weekday + 6) % 7));
}

/** The Monday of the week after `weekMonday` (`YYYY-MM-DD`): when a per-bot weekly spend limit starts again. */
export function nextWeekStart(weekMonday: string): string {
	return addDays(weekMonday, 7);
}

/** The first day of the month after `month` (`YYYY-MM` → `YYYY-MM-01`): when the monthly spend limit starts again. */
export function nextMonthStart(month: string): string {
	const [y, m] = month.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/** Whether `text` is a real calendar day `YYYY-MM-DD`. */
export function isDay(text: string): boolean {
	return DAY.test(text) && addDays(text, 0) === text;
}

/** Whether `file` is empty or its last byte is a newline. */
function endsWithNewline(file: string): boolean {
	const size = statSync(file).size;
	if (size === 0) return true;
	const fd = openSync(file, "r");
	try {
		const last = Buffer.alloc(1);
		readSync(fd, last, 0, 1, size - 1);
		return last[0] === 0x0a;
	} finally {
		closeSync(fd);
	}
}

function lineCount(file: string): number {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((text) => text !== "").length;
}

function toLine(r: UsageRecord): Line {
	return {
		d: r.day,
		b: r.bot,
		p: r.provider,
		m: r.model,
		s: r.source,
		k: r.billing,
		i: r.input,
		o: r.output,
		r: r.cacheRead,
		w: r.cacheWrite,
		c: r.cost,
		n: r.calls,
	};
}

const finite = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/** One line back into a record; undefined for a torn or foreign line. */
function fromLine(text: string): UsageRecord | undefined {
	let raw: Partial<Line>;
	try {
		raw = JSON.parse(text) as Partial<Line>;
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || typeof raw.d !== "string" || !DAY.test(raw.d))
		return undefined;
	const source: UsageSource =
		raw.s === "routine" || raw.s === "room" || raw.s === "helper" || raw.s === "job"
			? raw.s
			: "chat";
	return {
		day: raw.d,
		bot: typeof raw.b === "string" ? raw.b : "",
		provider: typeof raw.p === "string" ? raw.p : "",
		model: typeof raw.m === "string" ? raw.m : "",
		source,
		billing: raw.k === "plan" ? "plan" : "api",
		input: finite(raw.i),
		output: finite(raw.o),
		cacheRead: finite(raw.r),
		cacheWrite: finite(raw.w),
		cost: finite(raw.c),
		calls: finite(raw.n) || 1,
	};
}
