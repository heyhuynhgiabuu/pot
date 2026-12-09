// Rename a bot (docs/design.md §3, the sidebar menu): a small dialog with one field. Same rules as the Name field of
// New bot (trimmed, 1–120 characters, not another bot's name). Only the name changes: the address, the colour and the
// bot's data stay. A real dialog: focus moves in and stays in, Esc closes, the opener gets the focus back.
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { NAME_MAX, NAME_TAKEN, nameProblem, nameTaken } from "./newbot.ts";

export function RenameBotDialog(props: {
	bot: BotInfo;
	/** Every bot, to refuse a name another one already has. */
	bots: readonly BotInfo[];
	onClose: () => void;
	onRenamed: (bot: BotInfo) => void;
	onUnauthorized: () => void;
}) {
	const { bot, bots, onClose, onRenamed, onUnauthorized } = props;
	const [name, setName] = useState(displayName(bot));
	const [problem, setProblem] = useState<string | undefined>();
	const [general, setGeneral] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const field = useRef<HTMLInputElement>(null);
	const others = bots.filter((other) => other.slug !== bot.slug).map(displayName);
	const shownProblem = problem ?? (nameTaken(name, others) ? NAME_TAKEN : undefined);

	// The field takes the focus (its text selected) on open; the focus goes back to the opener on close (Modal.tsx).
	useEffect(() => {
		field.current?.focus();
		field.current?.select();
	}, []);

	const submit = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		const wrong = nameProblem(name, others);
		setProblem(wrong);
		if (wrong) return;
		if (name.trim() === displayName(bot)) {
			onClose(); // nothing to change
			return;
		}
		setBusy(true);
		setGeneral(undefined);
		try {
			const { bot: renamed } = await api.patchBot(bot.slug, { name: name.trim() });
			onRenamed(renamed);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 409) setProblem(NAME_TAKEN);
			else setGeneral(cause instanceof Error ? cause.message : String(cause));
			setBusy(false);
		}
	};

	return (
		<Modal labelledBy="rename-bot-title" onClose={onClose}>
			<div className="modal-head">
				<h2 id="rename-bot-title">{tr("Rename bot")}</h2>
				<button type="button" className="ghost icon-btn" onClick={onClose}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			<form onSubmit={(event) => void submit(event)} noValidate>
				<div className="field">
					<label htmlFor="rename-bot-name">{tr("Name")}</label>
					<input
						id="rename-bot-name"
						ref={field}
						value={name}
						onChange={(event) => {
							setName(event.target.value);
							setProblem(undefined);
						}}
						maxLength={NAME_MAX}
						autoComplete="off"
						aria-invalid={shownProblem ? true : undefined}
						aria-describedby={shownProblem ? "rename-bot-error" : undefined}
					/>
					{shownProblem ? (
						<span className="field-error" id="rename-bot-error" role="alert">
							{tr(shownProblem)}
						</span>
					) : null}
				</div>
				{general ? <Alert message={tr("Couldn't rename it.")} details={general} live /> : null}
				<div className="modal-actions">
					<button type="button" className="ghost" onClick={onClose}>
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
