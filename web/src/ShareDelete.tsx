// Turning off a template's public link (docs/share-plan.md D4, D8, slice S6): the header Share menu's Delete template
// opens this confirm dialog — the plan's own words, Cancel first so a stray Enter deletes nothing, Esc cancels, the focus
// stays inside (the native modal's own containment), and the opener gets the focus back (dialog.ts's rules, as
// DeleteBot/DeleteRoom do). Nothing is deleted before Delete template is pressed.
import { useEffect, useRef } from "react";
import { Alert } from "./Alert.tsx";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { DELETE_CONFIRM, DELETE_TEXT, DELETE_TITLE } from "./share-menu.ts";

/** The dialog on its own (the share menu's flow opens it; tests render it directly). */
export function ShareDeleteDialog(props: {
	busy: boolean;
	/** Why the request failed, in plain words; `details` is the server's own sentence. */
	error?: { message: string; details?: string };
	opener?: HTMLElement;
	onDelete: () => void;
	onCancel: () => void;
}) {
	const { busy, error, opener, onDelete, onCancel } = props;
	const cancel = useRef<HTMLButtonElement>(null);

	// Focus on Cancel when it opens, and again when it works again after a failure (a disabled button drops the focus).
	useEffect(() => {
		if (!busy) cancel.current?.focus();
	}, [busy]);

	return (
		<Modal
			labelledBy="share-delete-title"
			describedBy="share-delete-text"
			onClose={onCancel}
			canClose={!busy}
			opener={opener}
		>
			<div className="modal-head">
				<h2 id="share-delete-title">{tr(DELETE_TITLE)}</h2>
			</div>
			<p id="share-delete-text">{tr(DELETE_TEXT)}</p>
			{error ? <Alert message={error.message} details={error.details} live /> : null}
			<div className="modal-actions">
				<button type="button" className="ghost" ref={cancel} disabled={busy} onClick={onCancel}>
					{tr("Cancel")}
				</button>
				<button type="button" className="danger" disabled={busy} onClick={onDelete}>
					{tr(DELETE_CONFIRM)}
				</button>
			</div>
		</Modal>
	);
}
