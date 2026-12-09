// Zero-dep RFC-4180 CSV/TSV parser, filter, and numeric-aware sorter for LibraryDocModal (Phase A+ Slice 4).

export type DelimitedDelimiter = "," | "\t";
export type TableSort = { col: number; dir: "asc" | "desc" };
export type TableRow = { index: number; cells: string[] };
export type ParsedTable = { headers: string[]; rows: TableRow[] };

const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const NUMERIC_CELL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+|\d{1,3}(?:,\d{3})+(?:\.\d*)?)$/;

/** Parse an RFC-4180 CSV or TSV string into normalized headers and indexed rows. */
export function parseDelimitedTable(
	text: string,
	delimiter: DelimitedDelimiter = ",",
): ParsedTable {
	const rawRecords: string[][] = [];
	let record: string[] = [];
	let field = "";
	let state: "plain" | "quoted" | "closed" = "plain";
	let fieldQuoted = false;
	const start = text.startsWith("\uFEFF") ? 1 : 0;

	const pushRecord = (): void => {
		record.push(field);
		if (!(record.length === 1 && record[0] === "" && !fieldQuoted)) {
			rawRecords.push(record);
		}
		record = [];
		field = "";
		state = "plain";
		fieldQuoted = false;
	};

	for (let i = start; i < text.length; i++) {
		const ch = text[i] as string;
		if (state === "quoted") {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i++;
				} else {
					state = "closed";
				}
			} else {
				field += ch;
			}
			continue;
		}
		if (ch === delimiter) {
			record.push(field);
			field = "";
			state = "plain";
			fieldQuoted = false;
		} else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") i++;
			pushRecord();
		} else if (ch === '"' && state === "plain" && field === "") {
			state = "quoted";
			fieldQuoted = true;
		} else {
			// Tolerate stray quotes/characters in untrusted bot files instead of throwing.
			state = "plain";
			field += ch;
		}
	}

	if (record.length > 0 || field !== "" || fieldQuoted) {
		pushRecord();
	}

	const first = rawRecords[0];
	if (!first) return { headers: [], rows: [] };

	let width = first.length;
	for (let i = 1; i < rawRecords.length; i++) {
		const len = rawRecords[i]?.length ?? 0;
		if (len > width) width = len;
	}

	const headers = padCells(first, width);
	const rows: TableRow[] = [];
	for (let i = 1; i < rawRecords.length; i++) {
		rows.push({
			index: i - 1,
			cells: padCells(rawRecords[i] ?? [], width),
		});
	}
	return { headers, rows };
}

function padCells(cells: readonly string[], width: number): string[] {
	if (cells.length >= width) return [...cells];
	const out = [...cells];
	while (out.length < width) out.push("");
	return out;
}

/** Parse a formatted or plain finite number cell, returning undefined for non-numeric text. */
export function parseNumericCell(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (trimmed === "" || !NUMERIC_CELL_RE.test(trimmed)) return undefined;
	const num = Number(trimmed.replaceAll(",", ""));
	return Number.isFinite(num) ? num : undefined;
}

/** True when `colIndex` has at least one non-empty value and every non-empty value is numeric. */
export function isNumericColumn(rows: readonly TableRow[], colIndex: number): boolean {
	let seenValue = false;
	for (const row of rows) {
		const raw = (row.cells[colIndex] ?? "").trim();
		if (raw === "") continue;
		seenValue = true;
		if (parseNumericCell(raw) === undefined) return false;
	}
	return seenValue;
}

/** Filter table rows by a case-insensitive substring across any cell. */
export function filterTableRows(rows: readonly TableRow[], query: string): TableRow[] {
	const needle = query.trim().toLocaleLowerCase();
	if (needle === "") return [...rows];
	return rows.filter((row) => row.cells.some((cell) => cell.toLocaleLowerCase().includes(needle)));
}

/** Sort table rows by `colIndex` (`asc` or `desc`), using numeric comparison for numeric columns and locale collator otherwise. */
export function sortTableRows(
	rows: readonly TableRow[],
	colIndex: number,
	dir: "asc" | "desc",
): TableRow[] {
	const numeric = isNumericColumn(rows, colIndex);
	const factor = dir === "asc" ? 1 : -1;
	return [...rows].sort((a, b) => {
		const rawA = (a.cells[colIndex] ?? "").trim();
		const rawB = (b.cells[colIndex] ?? "").trim();
		const emptyA = rawA === "";
		const emptyB = rawB === "";
		if (emptyA && emptyB) return a.index - b.index;
		if (emptyA) return 1;
		if (emptyB) return -1;
		if (numeric) {
			const numA = parseNumericCell(rawA) as number;
			const numB = parseNumericCell(rawB) as number;
			const diff = (numA - numB) * factor;
			return diff !== 0 ? diff : a.index - b.index;
		}
		const cmp = TEXT_COLLATOR.compare(rawA, rawB) * factor;
		return cmp !== 0 ? cmp : a.index - b.index;
	});
}
