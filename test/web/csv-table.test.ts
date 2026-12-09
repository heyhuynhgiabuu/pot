// Unit tests for pure RFC-4180 CSV/TSV parser, sorter, filter, and doc extension helper (Phase A+ Slice 4).
import assert from "node:assert/strict";
import test from "node:test";
import {
	filterTableRows,
	isNumericColumn,
	parseDelimitedTable,
	sortTableRows,
} from "../../web/src/csv-table.ts";
import { LIBRARY_DOC_MAX_BYTES, libraryDocKind } from "../../web/src/library.ts";

test("libraryDocKind: identifies .md/.markdown/.csv/.tsv case-insensitively and ignores others", () => {
	assert.equal(libraryDocKind("notes.md"), "markdown");
	assert.equal(libraryDocKind("docs/README.MD"), "markdown");
	assert.equal(libraryDocKind("guide.Markdown"), "markdown");
	assert.equal(libraryDocKind("sales.csv"), "csv");
	assert.equal(libraryDocKind("exports/DATA.CSV"), "csv");
	assert.equal(libraryDocKind("metrics.tsv"), "tsv");
	assert.equal(libraryDocKind("REPORT.TSV"), "tsv");
	assert.equal(libraryDocKind("page.html"), undefined);
	assert.equal(libraryDocKind("logo.svg"), undefined);
	assert.equal(libraryDocKind("notes.txt"), undefined);
	assert.equal(libraryDocKind(".md"), undefined);
	assert.equal(LIBRARY_DOC_MAX_BYTES, 512 * 1024);
});

test("parseDelimitedTable (CSV): handles BOM, CRLF/LF, quoted commas, escaped quotes, embedded newlines, and uneven rows", () => {
	const raw =
		'\uFEFFName,Notes,Amount\r\n"Smith, Jane","He said ""hello""\r\non two lines",120\r\nBob,Plain,25\n"Solo"\n';
	const parsed = parseDelimitedTable(raw, ",");
	assert.deepEqual(parsed.headers, ["Name", "Notes", "Amount"]);
	assert.equal(parsed.rows.length, 3);
	assert.deepEqual(parsed.rows[0], {
		index: 0,
		cells: ["Smith, Jane", 'He said "hello"\r\non two lines', "120"],
	});
	assert.deepEqual(parsed.rows[1], {
		index: 1,
		cells: ["Bob", "Plain", "25"],
	});
	assert.deepEqual(parsed.rows[2], {
		index: 2,
		cells: ["Solo", "", ""],
	});
});

test("parseDelimitedTable (TSV): splits on tabs, preserves quoted tabs, and tolerates malformed quotes without throwing", () => {
	const raw = 'Col A\tCol B\nalpha\t"one\ttwo"\ngamma\tdelta\textra\n';
	const parsed = parseDelimitedTable(raw, "\t");
	assert.deepEqual(parsed.headers, ["Col A", "Col B", ""]);
	assert.deepEqual(parsed.rows, [
		{ index: 0, cells: ["alpha", "one\ttwo", ""] },
		{ index: 1, cells: ["gamma", "delta", "extra"] },
	]);
	assert.deepEqual(parseDelimitedTable("", ","), { headers: [], rows: [] });
	const unclosed = parseDelimitedTable('a,b\n"unclosed,cell', ",");
	assert.equal(unclosed.rows.length, 1);
});

test("sortTableRows: numeric columns sort numerically (with empty cells last); text columns use locale collator", () => {
	const parsed = parseDelimitedTable(
		"Item,Qty,Price\nItem 10,2,10.5\nItem 2,10,1,200\nItem 1,,\n",
		",",
	);
	assert.equal(isNumericColumn(parsed.rows, 0), false);
	assert.equal(isNumericColumn(parsed.rows, 1), true);

	const byQtyAsc = sortTableRows(parsed.rows, 1, "asc");
	assert.deepEqual(
		byQtyAsc.map((r) => r.cells[0]),
		["Item 10", "Item 2", "Item 1"],
		"numeric asc with empty cell last",
	);
	const byQtyDesc = sortTableRows(parsed.rows, 1, "desc");
	assert.deepEqual(
		byQtyDesc.map((r) => r.cells[0]),
		["Item 2", "Item 10", "Item 1"],
		"numeric desc with empty cell still last",
	);

	const byItemAsc = sortTableRows(parsed.rows, 0, "asc");
	assert.deepEqual(
		byItemAsc.map((r) => r.cells[0]),
		["Item 1", "Item 2", "Item 10"],
	);
	const byItemDesc = sortTableRows(parsed.rows, 0, "desc");
	assert.deepEqual(
		byItemDesc.map((r) => r.cells[0]),
		["Item 10", "Item 2", "Item 1"],
	);
});

test("sortTableRows: handles formatted numbers with thousands commas and negative values", () => {
	const parsed = parseDelimitedTable('City,Delta\nA,"1,200"\nB,-5.5\nC,90\n', ",");
	assert.equal(isNumericColumn(parsed.rows, 1), true);
	assert.deepEqual(
		sortTableRows(parsed.rows, 1, "asc").map((r) => r.cells[0]),
		["B", "C", "A"],
	);
	assert.deepEqual(
		sortTableRows(parsed.rows, 1, "desc").map((r) => r.cells[0]),
		["A", "C", "B"],
	);
});

test("filterTableRows: matches substring case-insensitively across any column", () => {
	const parsed = parseDelimitedTable(
		"Name,Role,City\nAlice,Engineer,Hanoi\nBob,Designer,Tokyo\n",
		",",
	);
	assert.equal(filterTableRows(parsed.rows, "").length, 2);
	assert.equal(filterTableRows(parsed.rows, "   ").length, 2);
	assert.deepEqual(
		filterTableRows(parsed.rows, "hanoi").map((r) => r.cells[0]),
		["Alice"],
	);
	assert.deepEqual(
		filterTableRows(parsed.rows, "DESIGN").map((r) => r.cells[0]),
		["Bob"],
	);
	assert.equal(filterTableRows(parsed.rows, "missing").length, 0);
});
