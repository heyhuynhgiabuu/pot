// Delete a group chat (docs/design.md §3, the sidebar row menu): a confirm dialog in plain words that says the bots stay —
// "Scout stays on your team and keeps its own chat". Same rules as the delete-bot dialog: focus starts on Cancel, Esc cancels,
// Tab stays inside, the opener gets the focus back. The server stops what is running first and never answers 409.
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { deleteRoomText, type RoomInfo } from "./rooms.ts";

/** The confirm dialog on its own (the flow below opens it; tests render it directly). */
export function DeleteRoomDialog(props: {
	room: Pick<RoomInfo, "title" | "members">;
	busy: boolean;
	error?: { message: string; details?: string };
	onDelete: () => void;
	onCancel: () => void;
}) {
	const { room, busy, error, onDelete, onCancel } = props;
	const cancel = useRef<HTMLButtonElement>(null);

	// Focus on Cancel when it opens, and again when it works again after a failure (disabled buttons drop the focus). The
	// opener gets the focus back when the dialog closes, with Modal.tsx's fallbacks.
	useEffect(() => {
		if (!busy) cancel.current?.focus();
	}, [busy]);

	return (
		<Modal
			labelledBy="delete-room-title"
			describedBy="delete-room-text"
			onClose={onCancel}
			canClose={!busy}
		>
			<div className="modal-head">
				<h2 id="delete-room-title">{tr("Delete {name}?", { name: room.title })}</h2>
			</div>
			<p id="delete-room-text">{deleteRoomText(room.members.map((member) => member.name))}</p>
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

/** The dialog and the request behind it: Delete confirms; a group chat that is already gone ends the same way. */
export function DeleteRoomFlow(props: {
	room: RoomInfo;
	onDeleted: (id: string) => void;
	onUnauthorized: () => void;
	onClose: () => void;
}) {
	const { room, onDeleted, onUnauthorized, onClose } = props;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ message: string; details?: string } | undefined>();
	const run = async (): Promise<void> => {
		setBusy(true);
		setError(undefined);
		try {
			await api.deleteRoom(room.id);
			onDeleted(room.id);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 404)
				onDeleted(room.id); // deleted elsewhere: same end state
			else
				setError({
					message: tr("Couldn't delete {name}.", { name: room.title }),
					details: cause instanceof Error ? cause.message : String(cause),
				});
			setBusy(false);
		}
	};
	return (
		<DeleteRoomDialog
			room={room}
			busy={busy}
			error={error}
			onDelete={() => void run()}
			onCancel={onClose}
		/>
	);
}
