// Delete a bot (docs/settings-design.md, Danger zone of a bot's page): a quiet link opens a confirm dialog. The dialog is plain
// words, focus starts on Cancel, Esc cancels, Tab stays inside, the opener gets the focus back. Not offered for the
// primary bot; the server refuses it anyway (403).
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";

/** The confirm dialog on its own (the bot's page opens it; tests render it directly). */
export function DeleteBotDialog(props: {
	name: string;
	busy: boolean;
	/** What to tell the user; `details` (technical) sit behind a Details link. */
	error?: { message: string; details?: string };
	onDelete: () => void;
	onCancel: () => void;
}) {
	const { name, busy, error, onDelete, onCancel } = props;
	const cancel = useRef<HTMLButtonElement>(null);

	// Focus on Cancel when it opens, and again when it works again after a failure (disabled buttons drop the focus, and
	// the native modal keeps Tab inside whatever has it). The opener gets the focus back when the dialog closes
	// (Modal.tsx's rule).
	useEffect(() => {
		if (!busy) cancel.current?.focus();
	}, [busy]);

	return (
		<Modal
			labelledBy="delete-bot-title"
			describedBy="delete-bot-text"
			onClose={onCancel}
			canClose={!busy}
		>
			<div className="modal-head">
				<h2 id="delete-bot-title">{tr("Delete {name}?", { name })}</h2>
			</div>
			<p id="delete-bot-text">
				{tr(
					"It will disappear from Pot with its notes and files. Its files are kept in the trash folder on this computer.",
				)}
			</p>
			{error ? <Alert message={error.message} details={error.details} live /> : null}
			<div className="modal-actions">
				<button type="button" className="ghost" ref={cancel} disabled={busy} onClick={onCancel}>
					{tr("Cancel")}
				</button>
				<button type="button" className="danger" disabled={busy} onClick={onDelete}>
					{tr("Delete")}
				</button>
			</div>
		</Modal>
	);
}

/** The dialog and the request behind it: Delete confirms, a refusal is shown inside it. Opened by the bot's Danger zone and by the sidebar menu. */
export function DeleteBotFlow(props: {
	slug: string;
	name: string;
	onDeleted: (slug: string) => void;
	onUnauthorized: () => void;
	onClose: () => void;
}) {
	const { slug, name, onDeleted, onUnauthorized, onClose } = props;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ message: string; details?: string } | undefined>();
	const run = async (): Promise<void> => {
		setBusy(true);
		setError(undefined);
		try {
			await api.deleteBot(slug);
			onDeleted(slug);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 404)
				onDeleted(slug); // already gone (deleted elsewhere): same end state
			else if (
				cause instanceof ApiError &&
				(cause.status === 409 ||
					cause.status === 403 ||
					(cause.status === 500 && /was removed/.test(cause.message)))
			)
				setError({ message: cause.message }); // the server's words: "Scout is working. Stop it first, …"
			else
				setError({
					message: tr("Couldn't delete {name}.", { name }),
					details: cause instanceof Error ? cause.message : String(cause),
				});
			setBusy(false);
		}
	};
	return (
		<DeleteBotDialog
			name={name}
			busy={busy}
			error={error}
			onDelete={() => void run()}
			onCancel={onClose}
		/>
	);
}

/** The "Delete bot" link and its dialog. `working`: the bot has a run now (the server would answer 409). */
export function DeleteBot(props: {
	slug: string;
	name: string;
	working: boolean;
	onDeleted: (slug: string) => void;
	onUnauthorized: () => void;
}) {
	const { slug, name, working, onDeleted, onUnauthorized } = props;
	const [confirming, setConfirming] = useState(false);
	return (
		<div className="delete-bot">
			<button
				type="button"
				className="link quiet-danger"
				disabled={working}
				onClick={() => setConfirming(true)}
			>
				{tr("Delete bot")}
			</button>
			{working ? <span className="quiet">{tr("Stop {name} first.", { name })}</span> : null}
			{confirming ? (
				<DeleteBotFlow
					slug={slug}
					name={name}
					onDeleted={onDeleted}
					onUnauthorized={onUnauthorized}
					onClose={() => setConfirming(false)}
				/>
			) : null}
		</div>
	);
}
