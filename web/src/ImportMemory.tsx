// Settings Wave 1: owner-reviewed memory import in two steps (Grok Bot S13).
import { useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError } from "./api.ts";
import { tr, trPlural } from "./i18n.ts";
import { copyText } from "./MessageMenu.tsx";
import { Modal } from "./Modal.tsx";
import { SettingRow } from "./SettingRows.tsx";

const prompt =
	"List the lasting facts and preferences you know about me that I could share with a new AI assistant. Give me only a plain-text list, one short note per line (500 characters or fewer). Use only facts I told you or confirmed. Omit one-off requests, passwords, keys, tokens and other secrets.";

/** Open the import dialog from Settings General › Bots and announce the result there. */
export function ImportMemoryRows({ onUnauthorized }: { onUnauthorized: () => void }) {
	const button = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const [added, setAdded] = useState<number>();
	return (
		<>
			<SettingRow label={tr("Import Memory")}>
				<button
					type="button"
					className="ghost small"
					ref={button}
					onClick={() => {
						setAdded(undefined);
						setOpen(true);
					}}
				>
					{tr("Start Import")}
				</button>
			</SettingRow>
			<p className="hint">
				{tr("Transfer your preferences and context from another AI assistant.")}
			</p>
			{added !== undefined ? (
				<p className="hint" role="status">
					{added === 0
						? tr("These notes are already in Memory.")
						: trPlural(added, "Added {n} note to Memory.", "Added {n} notes to Memory.")}
				</p>
			) : null}
			{open ? (
				<ImportDialog
					opener={button.current}
					onClose={() => setOpen(false)}
					onUnauthorized={onUnauthorized}
					onAdded={(n) => {
						setAdded(n);
						setOpen(false);
					}}
				/>
			) : null}
		</>
	);
}

function ImportDialog({
	opener,
	onClose,
	onUnauthorized,
	onAdded,
}: {
	opener: HTMLElement | null;
	onClose: () => void;
	onUnauthorized: () => void;
	onAdded: (n: number) => void;
}) {
	const [answer, setAnswer] = useState("");
	const [copied, setCopied] = useState<boolean>();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	async function add() {
		setBusy(true);
		setError(undefined);
		try {
			onAdded((await api.importMemory(answer)).added);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : tr("Couldn't add to Memory."));
		} finally {
			setBusy(false);
		}
	}
	return (
		<Modal
			className="modal memory-import"
			labelledBy="memory-import-title"
			opener={opener ?? undefined}
			canClose={!busy}
			onClose={onClose}
		>
			<h2 id="memory-import-title">{tr("Import Memory")}</h2>
			<form
				className="settings-wave-form"
				onSubmit={(event) => {
					event.preventDefault();
					void add();
				}}
			>
				<h3>{tr("1. Copy this prompt")}</h3>
				<p>{tr("Paste it into the AI assistant you used before.")}</p>
				<textarea aria-label={tr("Prompt to copy")} value={prompt} readOnly rows={4} />
				<div className="card-actions">
					<button
						type="button"
						className="ghost"
						onClick={() => void copyText(prompt).then(setCopied)}
					>
						{tr("Copy prompt")}
					</button>
				</div>
				{copied !== undefined ? (
					<p role="status">
						{copied ? tr("Copied.") : tr("Select the prompt and copy it manually.")}
					</p>
				) : null}
				<label htmlFor="memory-import-answer">{tr("2. Paste the answer")}</label>
				<p id="memory-import-hint">
					{tr(
						"Review the answer first. Remove anything you don't want all your bots to remember. Don't include passwords or keys.",
					)}
				</p>
				<textarea
					id="memory-import-answer"
					aria-describedby="memory-import-hint"
					value={answer}
					rows={5}
					maxLength={32000}
					disabled={busy}
					onChange={(event) => setAnswer(event.target.value)}
					required
				/>
				{error ? <Alert message={error} live /> : null}
				<div className="modal-actions">
					<button type="button" className="ghost" disabled={busy} onClick={onClose}>
						{tr("Cancel")}
					</button>
					<button type="submit" className="primary" disabled={busy || !answer.trim()}>
						{busy ? tr("Adding…") : tr("Add to Memory")}
					</button>
				</div>
			</form>
		</Modal>
	);
}
