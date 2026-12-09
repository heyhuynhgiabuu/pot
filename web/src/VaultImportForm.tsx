// Vault V3: preview a local CSV and save only its selected login fields.
import { useEffect, useRef, useState } from "react";
import {
	loginKeys,
	MAX_IMPORT_LOGINS,
	VAULT_IMPORT_BODY_LIMIT,
	VaultInputError,
} from "../../src/shared/vault-login-input.ts";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError, type VaultImportResult, type VaultItem } from "./api.ts";
import { Icon } from "./icons.tsx";
import { type CsvLoginRow, MAX_VAULT_CSV_BYTES, parseVaultCsv } from "./vault-csv.ts";
import { previewVaultCsv } from "./vault-csv-preview.ts";

/** The local CSV file picker and per-row import preview. */
export function VaultImportForm(props: {
	items: readonly VaultItem[];
	onSaved: (result: VaultImportResult) => void;
	onCancel: () => void;
	onUnauthorized: () => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	const picker = useRef<HTMLButtonElement>(null);
	const [rows, setRows] = useState<CsvLoginRow[]>([]);
	const [truncated, setTruncated] = useState(false);
	const [selection, setSelection] = useState<Set<number>>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => picker.current?.focus(), []);

	const existing = new Set(
		props.items.flatMap((item) => (item.kind === "login" ? loginKeys(item) : [])),
	);
	const previewRows = previewVaultCsv(rows, existing, selection);
	const selected = previewRows.filter((row) => row.kind === "login").filter((row) => row.selected);

	const preview = async (file: File) => {
		setError("");
		setRows([]);
		setTruncated(false);
		setSelection(undefined);
		if (file.size > MAX_VAULT_CSV_BYTES) {
			setError("Choose a CSV file of 4 MB or less.");
			return;
		}
		setBusy(true);
		try {
			const csv = parseVaultCsv(await file.text());
			setRows(csv.rows);
			setTruncated(csv.truncated);
			if (csv.rows.length === 0) setError("This CSV has no login rows.");
		} catch (cause) {
			setError(cause instanceof VaultInputError ? cause.message : "The CSV could not be read.");
		} finally {
			setBusy(false);
		}
	};
	const save = async () => {
		const logins = selected.map(({ websites, login: { username, password } }) => ({
			websites,
			username,
			password,
		}));
		if (!logins.length) return;
		setError("");
		if (new TextEncoder().encode(JSON.stringify({ logins })).byteLength > VAULT_IMPORT_BODY_LIMIT) {
			setError("This selection is too large. Select fewer rows and try again.");
			return;
		}
		setBusy(true);
		try {
			props.onSaved(await api.importVaultLogins(logins));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else setError(cause instanceof Error ? cause.message : "Try again.");
		} finally {
			setBusy(false);
		}
	};

	return (
		<form
			className="vault-form"
			aria-label="Import from CSV"
			onSubmit={(event) => {
				event.preventDefault();
				if (!busy) void save();
			}}
		>
			<h3>Import from CSV</h3>
			<p className="vault-note">
				Import logins exported by 1Password, Chrome, Edge, Safari, Apple Passwords, Firefox,
				Bitwarden, or LastPass.
			</p>
			<p className="vault-note">
				<Icon name="info" size={14} /> The CSV is read on this device. Only logins you choose are
				sent to the Vault when you import.
			</p>
			<div>
				<input
					ref={input}
					type="file"
					accept=".csv,text/csv"
					hidden
					onChange={(event) => {
						const file = event.currentTarget.files?.[0];
						event.currentTarget.value = "";
						if (file) void preview(file);
					}}
				/>
				<button ref={picker} type="button" disabled={busy} onClick={() => input.current?.click()}>
					{rows.length ? "Choose another CSV file" : "Choose CSV file"}
				</button>
			</div>
			{rows.length ? (
				<>
					<p className="vault-note" role="status">
						{selected.length} of {rows.length} selected
						{truncated &&
							`. Only the first ${MAX_IMPORT_LOGINS.toLocaleString("en-US")} records are available to import. Additional records were skipped.`}
					</p>
					<ul className="vault-import-list" aria-label="CSV preview">
						{previewRows.map((row) => (
							<li key={row.row}>
								<label className="vault-import-row">
									<input
										type="checkbox"
										aria-label={`Include row ${row.row}`}
										checked={row.kind === "login" && row.selected}
										disabled={busy || row.kind === "skipped" || !!row.duplicate}
										onChange={(event) => {
											const next = new Set(selection ?? selected.map((row) => row.row));
											if (event.target.checked) next.add(row.row);
											else next.delete(row.row);
											setSelection(next);
										}}
									/>
									<span className="vault-item-text">
										<span className="vault-item-name">
											{row.kind === "login"
												? (row.websites.length ? row.websites : row.login.websites).join(", ")
												: `Row ${row.row}`}
										</span>
										<span className="vault-item-detail">
											{row.kind === "login"
												? [
														row.login.username || "No username",
														row.duplicate === "existing"
															? "Already in Vault"
															: row.duplicate === "repeated"
																? "Repeated in file"
																: row.websites.length < row.login.websites.length
																	? "Duplicate sites skipped"
																	: "",
													]
														.filter(Boolean)
														.join(" · ")
												: row.reason}
										</span>
									</span>
									{row.kind === "login" ? (
										<span className="vault-item-detail" aria-hidden="true">
											••••••
										</span>
									) : null}
								</label>
							</li>
						))}
					</ul>
				</>
			) : null}
			{error ? <Alert message={error} live /> : null}
			<div className="vault-actions">
				<button type="button" disabled={busy} onClick={props.onCancel}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={busy || !selected.length}>
					{selected.length === 1 ? "Import 1 login" : `Import ${selected.length} logins`}
				</button>
			</div>
		</form>
	);
}
