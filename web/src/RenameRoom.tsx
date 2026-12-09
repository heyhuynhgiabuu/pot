// Rename a group chat (Phase A+ Slice 3): native <Modal> form opened from the sidebar menu or RoomInfoPane.
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { ROOM_NAME_MAX, type RoomInfo } from "./rooms.ts";

/** Validates a group chat title (trimmed, 1..ROOM_NAME_MAX code points); returns an i18n key or undefined. */
export function roomTitleProblem(title: string): string | undefined {
	const trimmed = title.trim();
	if (trimmed === "") return "Enter a name.";
	if (Array.from(trimmed).length > ROOM_NAME_MAX) return "Name is too long.";
	return undefined;
}

/** Modal dialog for renaming a group chat; matches RenameBotDialog focus and keyboard rules. */
export function RenameRoomDialog(props: {
	room: Pick<RoomInfo, "id" | "title">;
	onClose: () => void;
	onRenamed: (room: RoomInfo) => void;
	onUnauthorized: () => void;
}) {
	const { room, onClose, onRenamed, onUnauthorized } = props;
	const [title, setTitle] = useState(room.title);
	const [problem, setProblem] = useState<string | undefined>();
	const [general, setGeneral] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const field = useRef<HTMLInputElement>(null);

	useEffect(() => {
		field.current?.focus();
		field.current?.select();
	}, []);

	const submit = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		const wrong = roomTitleProblem(title);
		setProblem(wrong);
		if (wrong) {
			field.current?.focus();
			return;
		}
		const trimmed = title.trim();
		if (trimmed === room.title) {
			onClose();
			return;
		}
		setBusy(true);
		setGeneral(undefined);
		try {
			const { room: updated } = await api.patchRoom(room.id, { title: trimmed });
			onRenamed(updated);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setGeneral(cause instanceof Error ? cause.message : String(cause));
			setBusy(false);
		}
	};

	return (
		<Modal labelledBy="rename-room-title" onClose={onClose} canClose={!busy}>
			<div className="modal-head">
				<h2 id="rename-room-title">{tr("Rename group chat")}</h2>
				<button type="button" className="ghost icon-btn" disabled={busy} onClick={onClose}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			<form onSubmit={(event) => void submit(event)} noValidate>
				<div className="field">
					<label htmlFor="rename-room-name">{tr("Name")}</label>
					<input
						id="rename-room-name"
						name="title"
						ref={field}
						value={title}
						onChange={(event) => {
							setTitle(event.target.value);
							setProblem(undefined);
						}}
						maxLength={ROOM_NAME_MAX}
						autoComplete="off"
						required
						aria-invalid={problem ? true : undefined}
						aria-describedby={problem ? "rename-room-error" : undefined}
					/>
					{problem ? (
						<span className="field-error" id="rename-room-error" role="alert">
							{tr(problem)}
						</span>
					) : null}
				</div>
				{general ? <Alert message={tr("Couldn't rename it.")} details={general} live /> : null}
				<div className="modal-actions">
					<button type="button" className="ghost" disabled={busy} onClick={onClose}>
						{tr("Cancel")}
					</button>
					<button type="submit" className="primary" disabled={busy}>
						{tr("Save")}
					</button>
				</div>
			</form>
		</Modal>
	);
}
