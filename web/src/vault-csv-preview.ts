// Vault V3 preview: apply the same host/username deduplication as the server.
import { loginKeys, newLoginWebsites } from "../../src/shared/vault-login-input.ts";
import type { CsvLoginRow } from "./vault-csv.ts";

/** A preview row and the sites it can currently add, in import order. */
export type CsvPreviewRow =
	| Extract<CsvLoginRow, { kind: "skipped" }>
	| (Extract<CsvLoginRow, { kind: "login" }> & {
			websites: string[];
			selected: boolean;
			duplicate?: "existing" | "repeated";
	  });

/** With no selection provided, select each row that adds at least one new site. */
export function previewVaultCsv(
	rows: readonly CsvLoginRow[],
	existing: ReadonlySet<string>,
	selection?: ReadonlySet<number>,
): CsvPreviewRow[] {
	const seen = new Set(existing);
	return rows.map((row) => {
		if (row.kind === "skipped") return row;
		const websites = newLoginWebsites(row.login, seen);
		if (!websites.length)
			return {
				...row,
				websites,
				selected: false,
				duplicate: newLoginWebsites(row.login, existing).length ? "repeated" : "existing",
			};
		const selected = selection?.has(row.row) ?? true;
		if (selected)
			for (const key of loginKeys({ websites, username: row.login.username })) seen.add(key);
		return { ...row, websites, selected };
	});
}
