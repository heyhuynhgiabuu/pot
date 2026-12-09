// Vault V3: parse supported password CSV exports on the owner's device.
import {
	cleanLogin,
	type LoginDraft,
	MAX_IMPORT_LOGINS,
	VaultInputError,
} from "../../src/shared/vault-login-input.ts";

/** Bound the work and lifetime of the raw CSV in the browser. */
export const MAX_VAULT_CSV_BYTES = 4 * 1024 * 1024;

/** A CSV data record, identified without displaying rejected content. */
export type CsvLoginRow = { row: number } & (
	| { kind: "login"; login: LoginDraft }
	| { kind: "skipped"; reason: string }
);

/** Read the first 2,000 nonblank data records and report any remaining CSV content. */
export function parseVaultCsv(text: string): { rows: CsvLoginRow[]; truncated: boolean } {
	const records = csvRecords(text);
	const header = records.next().value?.fields.map((field) => field.trim().toLowerCase()) ?? [];
	const bitwarden = header.includes("login_uri");
	const lastPass = header.includes("grouping") && header.includes("extra");
	const url = bitwarden ? header.indexOf("login_uri") : column(header, ["url", "website"]);
	const username = header.indexOf(bitwarden ? "login_username" : "username");
	const password = header.indexOf(bitwarden ? "login_password" : "password");
	const type = header.indexOf("type");
	if (url < 0 || username < 0 || password < 0)
		throw new VaultInputError("This file needs website, username and password columns.");

	const rows: CsvLoginRow[] = [];
	let row = 1;
	let end = 0;
	while (rows.length < MAX_IMPORT_LOGINS) {
		const next = records.next();
		if (next.done) return { rows, truncated: false };
		const { fields: record, end: recordEnd } = next.value;
		end = recordEnd;
		row++;
		if (record.length === 1 && (record[0] ?? "").trim() === "") continue;
		if (record.length !== header.length) {
			rows.push({ row, kind: "skipped", reason: "Columns do not match the header" });
			continue;
		}
		const site = (record[url] ?? "").trim();
		if (
			(bitwarden && type >= 0 && (record[type] ?? "").trim().toLowerCase() !== "login") ||
			(lastPass && /^http:\/\/sn\/?$/i.test(site))
		) {
			rows.push({ row, kind: "skipped", reason: "Not a login" });
			continue;
		}
		try {
			const login = cleanLogin({
				// Bitwarden URI lists use commas or line breaks inside one CSV cell.
				websites: bitwarden ? site.split(/[\r\n,]+/) : [site],
				username: record[username],
				password: record[password],
			});
			rows.push({ row, kind: "login", login });
		} catch (error) {
			if (!(error instanceof VaultInputError)) throw error;
			rows.push({ row, kind: "skipped", reason: error.message });
		}
	}
	// The rest of the file can contain malformed rows. Only validate the records offered for import.
	return { rows, truncated: text.slice(end).trim() !== "" };
}

function column(header: string[], names: readonly string[]): number {
	return header.findIndex((field) => names.includes(field));
}

/** CSV records with BOM, CRLF, doubled quotes and line breaks inside quoted cells. */
function* csvRecords(text: string): Generator<{ fields: string[]; end: number }, void> {
	let record: string[] = [];
	let field = "";
	let state: "plain" | "quoted" | "closed" = "plain";
	const first = text.startsWith("\uFEFF") ? 1 : 0;
	for (let at = first; at < text.length; at++) {
		const char = text[at];
		if (state === "quoted") {
			if (char === '"' && text[at + 1] === '"') {
				field += '"';
				at++;
			} else if (char === '"') {
				state = "closed";
			} else {
				field += char;
			}
		} else if (char === "," || char === "\n" || char === "\r") {
			record.push(field);
			field = "";
			state = "plain";
			if (char !== ",") {
				if (char === "\r" && text[at + 1] === "\n") at++;
				yield { fields: record, end: at + 1 };
				record = [];
			}
		} else if (char === '"' && state === "plain" && field === "") {
			state = "quoted";
		} else if (char === '"' || state === "closed") {
			throw new VaultInputError("This CSV has a misplaced quote.");
		} else {
			field += char;
		}
	}
	if (state === "quoted") throw new VaultInputError("This CSV has an unclosed quote.");
	if (record.length || field !== "" || state === "closed")
		yield { fields: [...record, field], end: text.length };
}
