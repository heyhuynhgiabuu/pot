// Vault CSV preview: default and manual selection must match server deduplication order.
import assert from "node:assert/strict";
import test from "node:test";
import { loginKeys } from "../../src/shared/vault-login-input.ts";
import type { CsvLoginRow } from "../../web/src/vault-csv.ts";
import { previewVaultCsv } from "../../web/src/vault-csv-preview.ts";

test("CSV preview recalculates eligible sites as the owner changes the selection", () => {
	const existingHost = "old.example.test";
	const hostA = "one.example.test";
	const hostB = "two.example.test";
	const username = "Sample user";
	const rows: CsvLoginRow[] = [[hostA], [existingHost, hostA, hostB], [hostB], [existingHost]].map(
		(websites, index) => ({
			kind: "login",
			row: index + 2,
			login: { websites, username, password: String(index), hints: "" },
		}),
	);
	const existing = new Set(loginKeys({ websites: [existingHost], username }));
	const preview = (selection?: ReadonlySet<number>) =>
		previewVaultCsv(rows, existing, selection)
			.filter((row) => row.kind === "login")
			.map(({ websites, selected, duplicate }) => [websites, selected, duplicate]);
	assert.deepEqual(preview(), [
		[[hostA], true, undefined],
		[[hostB], true, undefined],
		[[], false, "repeated"],
		[[], false, "existing"],
	]);
	assert.deepEqual(preview(new Set([3])), [
		[[hostA], false, undefined],
		[[hostA, hostB], true, undefined],
		[[], false, "repeated"],
		[[], false, "existing"],
	]);
	assert.deepEqual(preview(new Set([2, 4])), [
		[[hostA], true, undefined],
		[[hostB], false, undefined],
		[[hostB], true, undefined],
		[[], false, "existing"],
	]);
});
