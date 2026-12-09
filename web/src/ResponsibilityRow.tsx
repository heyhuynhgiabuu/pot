// Jobs Slice 1: owner-edited standing goal and boundaries in bot settings (docs/design.md).
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";

const fields = [
	["goal", "Goal"],
	["successCheck", "How to check it is done"],
	["mayDo", "Allowed on its own"],
	["mustAsk", "Always ask first"],
] as const;

/** Edit and explicitly save a bot's responsibility without changing app approval rules. */
export function ResponsibilityRow(props: {
	bot: BotInfo;
	busy: boolean;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	/** Show the editor in server-rendered tests; settings opens it through Edit. */
	defaultEditing?: boolean;
}) {
	const [editing, setEditing] = useState(props.defaultEditing === true);
	const [draft, setDraft] = useState(props.bot.responsibility ?? { goal: "" });
	const [saving, setSaving] = useState(false);
	const [failure, setFailure] = useState<string>();
	const [saved, setSaved] = useState<string>();
	const editButton = useRef<HTMLButtonElement>(null);
	const goalField = useRef<HTMLTextAreaElement>(null);
	const focusEdit = useRef(false);
	useEffect(() => {
		if (editing) goalField.current?.focus();
		else if (focusEdit.current) {
			focusEdit.current = false;
			editButton.current?.focus();
		}
	}, [editing]);
	const close = (): void => {
		focusEdit.current = true;
		setEditing(false);
	};
	const onKeyDown = (event: KeyboardEvent): void => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		if (saving) return;
		close();
	};
	const save = async (event: FormEvent | undefined, clear = false): Promise<void> => {
		event?.preventDefault();
		setFailure(undefined);
		setSaved(undefined);
		if (!clear && !draft.goal.trim()) {
			setFailure(tr("Add a goal, or use Clear to remove the responsibility."));
			return;
		}
		setSaving(true);
		try {
			const { bot } = await api.patchBot(props.bot.slug, { responsibility: clear ? null : draft });
			props.onChanged(bot);
			setDraft(bot.responsibility ?? { goal: "" });
			setSaved(clear ? tr("Responsibility cleared.") : tr("Responsibility saved."));
			close();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else setFailure(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};
	if (!editing)
		return (
			<div className="role-row">
				<h4>{tr("Responsibility")}</h4>
				{props.bot.responsibility ? (
					fields.map(([field, label]) =>
						props.bot.responsibility?.[field] ? (
							<p className="role" key={field}>
								<strong>{tr(label)}: </strong>
								{props.bot.responsibility[field]}
							</p>
						) : null,
					)
				) : (
					<p className="quiet">
						{tr("No responsibility set. Add an ongoing goal and say when this bot should ask you.")}
					</p>
				)}
				<button
					type="button"
					className="link"
					ref={editButton}
					onClick={() => {
						setDraft(props.bot.responsibility ?? { goal: "" });
						setFailure(undefined);
						setSaved(undefined);
						setEditing(true);
					}}
				>
					{tr("Edit responsibility")}
				</button>
				{saved ? (
					<p role="status" className="quiet">
						{saved}
					</p>
				) : null}
			</div>
		);
	return (
		<div className="role-row">
			<h4>{tr("Responsibility")}</h4>
			<p className="quiet" id="responsibility-help">
				{tr(
					"Give this bot an ongoing goal and say when it should ask you. Changes apply after you save. The app will still ask for approval when needed.",
				)}
			</p>
			<form
				onSubmit={(event) => void save(event)}
				onKeyDown={onKeyDown}
				noValidate
				aria-describedby="responsibility-help"
			>
				{fields.map(([field, label]) => (
					<label key={field} className="role-row">
						{tr(label)}
						{field === "goal" ? tr(" (required)") : tr(" (optional)")}
						<textarea
							ref={field === "goal" ? goalField : undefined}
							className="role-field"
							rows={2}
							maxLength={1000}
							required={field === "goal"}
							value={draft[field] ?? ""}
							onChange={(event) => {
								setDraft({ ...draft, [field]: event.target.value });
								setSaved(undefined);
							}}
						/>
					</label>
				))}
				<p className="quiet">
					{tr("Up to 1,000 characters per field. Save when the bot has finished working.")}
				</p>
				{failure ? (
					<Alert message={tr("Couldn't save responsibility.")} details={failure} live />
				) : null}
				<div className="card-actions">
					<button type="submit" className="primary" disabled={saving || props.busy}>
						{tr("Save responsibility")}
					</button>
					<button
						type="button"
						className="ghost"
						disabled={saving || props.busy}
						onClick={() => void save(undefined, true)}
					>
						{tr("Clear")}
					</button>
					<button type="button" className="ghost" disabled={saving} onClick={close}>
						{tr("Cancel")}
					</button>
				</div>
			</form>
		</div>
	);
}
