// The New bot dialog (docs/design.md §12), as small as Grok Bot's: the big avatar preview, "Name your bot", the shape
// grid and the colour swatches, then Cancel and Create (disabled until there is a name). Nothing about what the bot does:
// it starts with the server's starter text and the default websites, and "What it does" is edited later, on the bot's page
// (About). The address (slug) is derived from the name and shown small, with an Edit link. A real dialog: focus moves in
// and stays in, Esc closes, the opener gets the focus back. Created through POST /api/bots { slug, name, avatar }.
//
// Under the buttons, "Create from a file…" (docs/share-plan.md D12, slice S1) picks a Pi Bot template file instead: the
// browser reads and checks it, its own details dialog shows the full instructions and every memory, and only its
// "Add bot" creates anything (POST /api/templates/import) — a bot with that role, that look, those notes and no websites.
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { AvatarPickers } from "./AvatarPick.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { defaultAvatar, displayName, type StoredAvatar } from "./avatar.ts";
import { BOT_PRESETS } from "./bot-presets.ts";
import { importResultNotice, readTemplateFile, type TemplatePreview } from "./bot-template.ts";
import { BlobPreview } from "./glyphs.tsx";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { NAME_MAX, NAME_TAKEN, nameTaken } from "./newbot.ts";
import { TemplateImport } from "./TemplateDetails.tsx";

export function NewBotDialog(props: {
	/** The bots that exist now: their names and addresses are not offered again and a duplicate name is refused. */
	bots: readonly BotInfo[];
	onClose: () => void;
	/**
	 * `warning` is the notice App shows once the bot is open. An ordinary new bot passes none (the website list is not
	 * saved here); a bot made from a FILE passes the server's own import lines (a dropped connector says why).
	 */
	onCreated: (bot: BotInfo, warning?: string) => void;
	onUnauthorized: () => void;
}) {
	const { bots, onClose, onCreated, onUnauthorized } = props;
	const [name, setName] = useState("");
	// Not derived from the name: shape 0 and a palette colour taken in turn; the preview follows the clicks.
	const [avatar, setAvatar] = useState<StoredAvatar>(() => defaultAvatar(bots.length));
	const [busy, setBusy] = useState(false);
	const [errors, setErrors] = useState<{
		name?: string;
		general?: string;
	}>({});
	const nameField = useRef<HTMLInputElement>(null);
	// What had the focus when New bot opened (the sidebar button). Captured once: the hand-over to the details dialog and
	// back mounts a new Modal while <body> has the focus, and that must not become the opener.
	const [opener] = useState<HTMLElement | undefined>(() =>
		typeof document !== "undefined" &&
		document.activeElement instanceof HTMLElement &&
		document.activeElement !== document.body
			? document.activeElement
			: undefined,
	);
	const fileInput = useRef<HTMLInputElement>(null);
	const fileButton = useRef<HTMLButtonElement>(null);
	// Logical opener ("file" or preset.id) rather than a DOM node, because NewBotDialog unmounts/remounts its <Modal>
	// across the TemplateImport hand-over.
	const templateOpener = useRef<string | null>(null);
	const presetButtons = useRef(new Map<string, HTMLButtonElement>());
	// The template a chosen file or preset held: its details dialog takes over (nothing is created until Add bot there).
	const [template, setTemplate] = useState<TemplatePreview | undefined>();
	// Whether a details dialog was open, so closing it (Cancel) gives the focus back to the button that opened it.
	const hadTemplate = useRef(false);
	// Why the chosen file is not a template, in plain words.
	const [fileError, setFileError] = useState<string | undefined>();
	const duplicateName = nameTaken(name, bots.map(displayName));
	const nameError = errors.name ?? (duplicateName ? tr(NAME_TAKEN) : undefined);

	// The name is where typing starts; the focus goes back to the opener when the dialog closes (Modal.tsx's rule: the
	// opener, or the sidebar toggle / chat heading when it is hidden).
	useEffect(() => {
		nameField.current?.focus();
	}, []);

	// Closing the details dialog without adding: the focus goes back to the button that opened it (not on mount).
	useEffect(() => {
		if (template) hadTemplate.current = true;
		else if (hadTemplate.current) {
			hadTemplate.current = false;
			const openerId = templateOpener.current;
			(openerId === "file" || openerId === null
				? fileButton.current
				: (presetButtons.current.get(openerId) ?? fileButton.current)
			)?.focus();
		}
	}, [template]);

	const submit = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		const next: typeof errors = {};
		if (name.trim() === "") next.name = tr("Give it a name.");
		else if (duplicateName) next.name = tr(NAME_TAKEN);
		setErrors(next);
		if (next.name) return;
		setBusy(true);
		try {
			const { bot } = await api.createBot(name.trim(), avatar);
			onCreated(bot);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else {
				const message = cause instanceof Error ? cause.message : String(cause);
				// The address is derived server-side now, so what is left is general refusals (leftover files, a
				// name the server refuses) — shown as they are.
				setErrors({ general: message });
			}
			setBusy(false);
		}
	};

	// A chosen file: read it here (nothing leaves the browser), then hand over to its details dialog. A file that is not
	// a template is refused in the same words the dialog would use.
	const pickFile = async (file: File): Promise<void> => {
		setFileError(undefined);
		const read = await readTemplateFile(file);
		if (read.ok) setTemplate(read.template);
		else setFileError(read.message);
	};

	// A file was chosen: its own dialog (details, name, Add bot) takes over. Nothing is created until Add bot there.
	if (template)
		return (
			<TemplateImport
				template={template}
				opener={opener}
				bots={bots}
				from={{ source: template.source === "preset" ? "preset" : "file" }}
				// The same notice a link import shows (ImportLink in App.tsx): the server's result replaces the preview's
				// estimate, through the one `warning` argument, in the same single submission that made the bot.
				onCreated={(bot) => onCreated(bot, importResultNotice(bot))}
				onUnauthorized={onUnauthorized}
				onClose={() => setTemplate(undefined)}
			/>
		);

	return (
		<Modal labelledBy="new-bot-title" onClose={onClose} opener={opener}>
			<div className="modal-head">
				<h2 id="new-bot-title">{tr("New bot")}</h2>
				<button type="button" className="ghost icon-btn" onClick={onClose}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			<form onSubmit={(event) => void submit(event)} noValidate>
				<div className="avatar-preview">
					<BlobPreview avatar={avatar} size={96} />
				</div>
				<div className="field">
					<label htmlFor="new-bot-name">{tr("Name your bot")}</label>
					<input
						id="new-bot-name"
						ref={nameField}
						value={name}
						onChange={(event) => setName(event.target.value)}
						placeholder="Scout"
						maxLength={NAME_MAX}
						autoComplete="off"
						aria-invalid={nameError ? true : undefined}
					/>
					{nameError ? <span className="field-error">{nameError}</span> : null}
				</div>
				<div className="field avatar-pick">
					<AvatarPickers group="new-bot" avatar={avatar} base={avatar} onChange={setAvatar} />
				</div>
				{errors.general ? (
					<Alert message={tr("Couldn't create it.")} details={errors.general} live />
				) : null}
				{fileError ? <Alert message={fileError} live /> : null}
				<div className="modal-actions">
					<button type="button" className="ghost" onClick={onClose}>
						{tr("Cancel")}
					</button>
					<button type="submit" className="primary" disabled={busy || name.trim() === ""}>
						{tr("Create")}
					</button>
				</div>
			</form>
			<div className="new-bot-presets">
				<h3 className="new-bot-presets-title">{tr("Start from a template")}</h3>
				<div className="new-bot-preset-list">
					{BOT_PRESETS.map((preset) => (
						<button
							key={preset.id}
							ref={(el) => {
								if (el) presetButtons.current.set(preset.id, el);
								else presetButtons.current.delete(preset.id);
							}}
							type="button"
							className="new-bot-preset"
							onClick={() => {
								templateOpener.current = preset.id;
								setTemplate(preset.preview);
							}}
						>
							<span className="new-bot-preset-name">{tr(preset.name)}</span>
							<span className="new-bot-preset-summary">{tr(preset.summary)}</span>
						</button>
					))}
				</div>
			</div>
			<div className="modal-foot">
				{/* Before the button in DOM order: it is hidden, so it is never the last thing Tab wraps to. */}
				<input
					ref={fileInput}
					type="file"
					hidden
					tabIndex={-1}
					accept=".json,application/json"
					onChange={(event) => {
						const file = event.target.files?.[0];
						// Cleared so choosing the same file again (after a refusal) still fires.
						event.target.value = "";
						if (file) void pickFile(file);
					}}
				/>
				<button
					ref={fileButton}
					type="button"
					className="link"
					onClick={() => {
						templateOpener.current = "file";
						fileInput.current?.click();
					}}
				>
					{tr("Create from a file…")}
				</button>
			</div>
		</Modal>
	);
}
