// "What it does" and the tool list on a bot's About card (docs/design.md §12b), each a native <details> fold closed
// by default (layout slice 4); the editor opens its fold. The text shown plainly, with an Edit button (Enter or a click)
// that swaps it for a small textarea with Save and Cancel. Esc cancels, the focus goes back to Edit; Save shows the new text
// at once and sends it (PATCH /api/bots/:slug { role }); if that fails the text goes back, the editor reopens with what was
// typed and the reason sits under it. The bot follows the new text from its next message; the role is never changed
// anywhere else without the user seeing it here.
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { ROLE_MAX, roleProblem } from "./newbot.ts";

const toolsInWords: Readonly<Record<string, string>> = {
	read: "read files",
	write: "write files",
	edit: "edit files",
	bash: "run commands",
	memory: "remember notes",
	ask_bot: "ask another bot",
	search_chat: "search this chat",
	routine: "schedule routines",
	job: "run background jobs",
	propose_bot: "propose new bots",
	propose_app: "propose new apps",
	web_search: "search the web",
	web_fetch: "read web pages",
	skill: "use skills",
	generate_image: "create images",
};

/** Show/edit the bot's role and list the capabilities it has in this context. */
export function RoleRow(props: {
	bot: BotInfo;
	name: string;
	tools?: readonly string[];
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	/** Draw the editor from the start (the server render in the tests; the page never sets it). */
	defaultEditing?: boolean;
}) {
	const { bot, name, onChanged, onUnauthorized, defaultEditing } = props;
	const [editing, setEditing] = useState(defaultEditing === true);
	const [draft, setDraft] = useState(bot.role);
	const [problem, setProblem] = useState<string | undefined>();
	const [failure, setFailure] = useState<string | undefined>();
	// The text just saved, shown until the server confirms (or refuses) it.
	const [pending, setPending] = useState<string | undefined>();
	// The fold is controlled only so that the editor (opened by Edit, or reopened by a failed save) is never hidden in a closed fold.
	const [roleOpen, setRoleOpen] = useState(defaultEditing === true);
	const editButton = useRef<HTMLButtonElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const focusEdit = useRef(false); // the editor just closed by the user: the focus goes back to Edit

	useEffect(() => {
		if (editing) {
			setRoleOpen(true);
			const area = field.current;
			area?.focus();
			area?.setSelectionRange(area.value.length, area.value.length);
		} else if (focusEdit.current) {
			focusEdit.current = false;
			editButton.current?.focus();
		}
	}, [editing]);

	const open = (): void => {
		setDraft(bot.role);
		setProblem(undefined);
		setFailure(undefined);
		setEditing(true);
	};
	const close = (): void => {
		focusEdit.current = true;
		setEditing(false);
	};
	const onKeyDown = (event: KeyboardEvent): void => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		close();
	};

	const save = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		const wrong = roleProblem(draft);
		setProblem(wrong);
		if (wrong) return;
		const next = draft.trim();
		if (next === bot.role) {
			close(); // nothing to change
			return;
		}
		setFailure(undefined);
		setPending(next);
		close();
		try {
			const { bot: saved } = await api.patchBot(bot.slug, { role: next });
			onChanged(saved);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else {
				setFailure(cause instanceof Error ? cause.message : String(cause));
				setEditing(true); // reopen with the typed text (the draft is untouched)
			}
		} finally {
			setPending(undefined);
		}
	};

	const shown = pending ?? bot.role;
	const toolWords = (props.tools ?? []).map((tool) =>
		Object.hasOwn(toolsInWords, tool)
			? tr(toolsInWords[tool] as string)
			: tool.replace(/[_-]+/gu, " "),
	);
	return (
		<>
			<details
				className="notify-details"
				open={roleOpen}
				onToggle={(event) => {
					// While editing the fold stays open: a closed fold would hide Save and Cancel, and Esc on its summary closes Settings.
					if (editing && !event.currentTarget.open) event.currentTarget.open = true;
					else setRoleOpen(event.currentTarget.open);
				}}
			>
				<summary>{tr("What it does")}</summary>
				<div className="role-row notify-details-body">
					{editing ? (
						<form onSubmit={(event) => void save(event)} onKeyDown={onKeyDown} noValidate>
							<textarea
								ref={field}
								className="role-field"
								value={draft}
								onChange={(event) => {
									setDraft(event.target.value);
									setProblem(undefined);
								}}
								aria-label={tr("What it does")}
								aria-invalid={problem ? true : undefined}
								aria-describedby={problem ? "about-role-error" : undefined}
								rows={4}
								maxLength={ROLE_MAX}
							/>
							{problem ? (
								<span className="field-error" id="about-role-error" role="alert">
									{tr(problem)}
								</span>
							) : null}
							<p className="quiet">
								{tr("{name} follows the new text from its next message.", { name })}
							</p>
							{failure ? <Alert message={tr("Couldn't save it.")} details={failure} live /> : null}
							<div className="card-actions">
								<button type="submit" className="primary">
									{tr("Save")}
								</button>
								<button type="button" className="ghost" onClick={close}>
									{tr("Cancel")}
								</button>
							</div>
						</form>
					) : (
						<>
							<p className="role">{shown || tr("No description yet.")}</p>
							<button
								type="button"
								className="link"
								ref={editButton}
								aria-label={tr("Edit what {name} does", { name })}
								onClick={open}
							>
								{tr("Edit")}
							</button>
							{failure ? <Alert message={tr("Couldn't save it.")} details={failure} live /> : null}
						</>
					)}
				</div>
			</details>
			{toolWords.length > 0 ? (
				<details className="notify-details">
					<summary>{tr("Tools")}</summary>
					<div className="notify-details-body">
						<p className="quiet about-tools">{toolWords.join(", ")}</p>
					</div>
				</details>
			) : null}
		</>
	);
}
