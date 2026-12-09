// The template details dialog (docs/share-plan.md D5, D12, slices S1 and S3; the shape of Grok's "View Details"): the
// bot's look and name, the byline ("By … · Last updated …"), the description and one "Context" section holding the FULL
// instructions and every memory. This is the moment a person consents to a file from elsewhere, so nothing is abbreviated:
// the role is the exact text the model will follow, scrollable and read-only, and every memory is a line. Reusable: New bot
// opens it for an import file, a published link's page (slice S5) and View Details (slice S3) show the same component.
//
// The `share` view (S3) is the same dialog for a draft the bot staged: each memory row can be removed (struck through and
// counted), the lint notes sit on the row or field they are about, an optional author can be typed, and the footer
// Publish (or, once live, Copy link) instead of Add bot. Nothing in it comes from the model's text.
//
// Everything from the file reaches the DOM as React text (never as markup). Cancel takes the focus first, Esc cancels, Tab
// stays inside; the primary action is the only thing that creates anything.
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import {
	type ImportDefaults,
	importPayload,
	importServerNames,
	importWarning,
	permissionNotes,
	type TemplatePreview,
	templateByline,
} from "./bot-template.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { NAME_MAX, NAME_TAKEN, nameTaken, slugFromName } from "./newbot.ts";
import type { ShareStatus } from "./share-state.ts";

/**
 * The interactive layer View Details adds to the read-only dialog (docs/share-plan.md D7, D10, D14; slice S3): which
 * memories are left out, the author the person may type, and what the footer does. Every sentence shown comes from the
 * server's share state (the notes and counts) or from the person's own typing; none of it is model text.
 */
export type ShareView = {
	/** The bot's status badge for this draft (the dialog's footer follows it). */
	status: ShareStatus;
	/** The bot's address, for the avatar's look (the dialog draws the bot's own avatar). */
	slug: string;
	/** The bot's name, for the avatar's initial when it has no stored look. */
	botName: string;
	/** One row per draft memory, with the server's lint note about it ("Looks like an email address"). */
	memories: readonly { id: string; text: string; note?: string }[];
	/** The memory ids left out; [] when the person removed nothing. */
	removed: ReadonlySet<string>;
	/** Absent once published: the link's content is not edited from here (that is Update, slice S6). */
	onToggle?: (memoryId: string) => void;
	/** The lint notes about the draft's own fields. */
	nameNote?: string;
	descriptionNote?: string;
	instructionsNote?: string;
	/** "3 of 10 memories will be shared". */
	countLine: string;
	/** What the person typed in the author field ("" by default, never prefilled). */
	author: string;
	/** Absent = there is no author field (a published copy shown from the header has nothing to edit). */
	onAuthor?: (author: string) => void;
	/** Why Publish is unavailable (no `PI_BOT_PUBLIC_URL`); present = the button is disabled with this under it. */
	publishHint?: string;
	busy?: boolean;
	/** Staged: publish this draft. */
	onPublish?: () => void;
	/**
	 * The footer's primary button says this ("Update link", slice S6): the draft is newer than the live link, so the same
	 * press replaces the snapshot under the same id instead of making a new one.
	 */
	publishLabel?: string;
	/** Published: copy the link. */
	onCopy?: () => void;
	/** Optional file download href when staged (D1 fallback when no PI_BOT_PUBLIC_URL). */
	downloadHref?: string;
	/** The link, once copied (the small inline state when the app has no toast). */
	copied?: boolean;
};

/**
 * The details dialog on its own (tests render it directly). With `onNameChange` the name is an editable field (the import
 * flow, with `nameProblem` under it); without `onAdd` it is the read-only "View Details" view with a single Close button.
 */
export function TemplateDialog(props: {
	template: TemplatePreview;
	/** The name the bot will get (the file's, or what the person typed). */
	name: string;
	onNameChange?: (name: string) => void;
	/** What is wrong with the name, in plain words (another bot already uses it). */
	nameProblem?: string;
	/** The import is in flight: the buttons wait. */
	busy?: boolean;
	/** Why the import failed, in plain words; `details` is the server's own sentence. */
	error?: { message: string; details?: string };
	/** Add bot (absent for a read-only view). */
	onAdd?: () => void;
	/**
	 * The lines the import tightened ("permissionNotes", computed from the owner's live settings), listed under
	 * "Unverified template" — shown only in the import flow.
	 */
	importNotes?: readonly string[];
	/** View Details (slice S3): the read-only view with removable memories, lint notes and a Publish/Copy link footer. */
	share?: ShareView;
	/**
	 * The published copy's details from the chat header's Share menu (docs/share-plan.md slice S6, a read-only view): the
	 * server's own count of the live snapshot, and — when the share state carries no full snapshot, so the dialog has no
	 * instructions or memories to show — the sentence that says so instead of drawing an empty Context.
	 */
	live?: { countLine: string; missingContext?: string };
	/** The Copy link action of a read-only view's footer (the header's "View template details", slice S6). */
	copy?: { onClick: () => void; copied?: boolean };
	onCancel: () => void;
	/** What gets the focus back on close (a hand-over from New bot). */
	opener?: HTMLElement;
}) {
	const {
		template,
		name,
		onNameChange,
		nameProblem,
		busy,
		error,
		onAdd,
		importNotes,
		share,
		live,
		copy,
		onCancel,
		opener,
	} = props;
	const dialog = useRef<HTMLDialogElement | null>(null);
	const cancel = useRef<HTMLButtonElement>(null);
	// The address the new bot would get: only used to derive the placeholder look, never shown as an "address".
	const slug = share?.slug ?? (slugFromName(name) || "bot");
	const byline = templateByline(template);
	const isPreset = template.source === "preset";

	// Cancel takes the focus when the dialog opens, and again when it works again after a failure (a disabled button
	// drops the focus, and Tab must stay inside).
	useEffect(() => {
		if (!busy) cancel.current?.focus();
	}, [busy]);

	// A draft with many memories makes the dialog taller than a short window, and focusing Cancel at the bottom scrolls it
	// there: opening View Details must still show the name, the byline and the instructions from the top. On mount only,
	// so a failure later in the flow does not move what the person is reading (`dialog` never changes).
	useEffect(() => {
		dialog.current?.scrollTo({ top: 0 });
	}, []);

	return (
		<Modal
			className="modal template-dialog"
			labelledBy="template-title"
			onClose={onCancel}
			canClose={!busy}
			dialogRef={dialog}
			opener={opener}
		>
			<div className="modal-head">
				<h2 id="template-title">{isPreset ? tr(template.name) : template.name}</h2>
				<button type="button" className="ghost icon-btn" onClick={onCancel}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			{share?.nameNote ? <p className="share-note">{share.nameNote}</p> : null}
			<div className="template-head">
				<Avatar
					slug={slug}
					name={share ? share.botName : name}
					size={64}
					avatar={template.avatar}
				/>
				<div className="template-heading">
					{onNameChange ? (
						<div className="field">
							<label htmlFor="template-name">{tr("Name your bot")}</label>
							<input
								id="template-name"
								value={name}
								onChange={(event) => onNameChange(event.target.value)}
								maxLength={NAME_MAX}
								autoComplete="off"
								aria-invalid={nameProblem ? true : undefined}
							/>
							{nameProblem ? <span className="field-error">{nameProblem}</span> : null}
						</div>
					) : null}
					{byline ? <p className="meta">{byline}</p> : null}
				</div>
			</div>
			{template.description ? (
				<p className="template-description">
					{isPreset ? tr(template.description) : template.description}
				</p>
			) : null}
			{share?.descriptionNote ? <p className="share-note">{share.descriptionNote}</p> : null}
			<h3 className="template-section-title">{tr("Context")}</h3>
			<div className="template-section">
				{live?.missingContext ? (
					// The published snapshot's text is not in the app's share state (slice S6): say what is missing instead of
					// drawing an empty role and an empty memory list.
					<>
						<p className="share-count">{live.countLine}</p>
						<p className="share-hint">{live.missingContext}</p>
					</>
				) : (
					<>
						<h4>{tr("Instructions")}</h4>
						{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by the keyboard, so its text can be scrolled without a mouse */}
						<pre className="template-text" tabIndex={0}>
							{template.instructions}
						</pre>
						{share?.instructionsNote ? (
							<p className="share-note">{share.instructionsNote}</p>
						) : null}
						<h4>{tr("Memories")}</h4>
						{share ? (
							<p className="share-count">{share.countLine}</p>
						) : live ? (
							<p className="share-count">{live.countLine}</p>
						) : null}
						{template.memories.length > 0 ? (
							<ul className="template-memories">
								{share
									? share.memories.map((memory) => {
											const removed = share.removed.has(memory.id);
											return (
												<li
													key={memory.id}
													className={removed ? "memory-row removed" : "memory-row"}
												>
													<span className="memory-text">{memory.text}</span>
													{memory.note ? <span className="share-note">{memory.note}</span> : null}
													{share.onToggle ? (
														<button
															type="button"
															className="ghost small memory-toggle"
															aria-pressed={removed}
															onClick={() => share.onToggle?.(memory.id)}
														>
															{removed ? tr("Restore") : tr("Remove")}
															<span className="sr-only">{` ${memory.text}`}</span>
														</button>
													) : null}
												</li>
											);
										})
									: template.memories.map((memory, index) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: a file may repeat a line; nothing here reorders
											<li key={index}>{memory.text}</li>
										))}
							</ul>
						) : (
							<p className="quiet">{tr("None.")}</p>
						)}
						{/* A file may carry standing instructions (`permissions.responsibility`): they are prompt text the
							bot follows, so the reader sees them here — never hidden. */}
						{template.permissions?.responsibility ? (
							<>
								<h4>{tr("Responsibilities")}</h4>
								<ul className="template-memories">
									<li>{tr("Goal: {text}", { text: template.permissions.responsibility.goal })}</li>
									{template.permissions.responsibility.successCheck ? (
										<li>
											{tr("Done when: {text}", {
												text: template.permissions.responsibility.successCheck,
											})}
										</li>
									) : null}
									{template.permissions.responsibility.mayDo ? (
										<li>
											{tr("May do: {text}", { text: template.permissions.responsibility.mayDo })}
										</li>
									) : null}
									{template.permissions.responsibility.mustAsk ? (
										<li>
											{tr("Must ask first: {text}", {
												text: template.permissions.responsibility.mustAsk,
											})}
										</li>
									) : null}
								</ul>
							</>
						) : null}
					</>
				)}
			</div>
			{share?.onAuthor ? (
				<div className="field share-author">
					<label htmlFor="share-author">{tr("Author (shown on the link)")}</label>
					<input
						id="share-author"
						value={share.author}
						onChange={(event) => share.onAuthor?.(event.target.value)}
						placeholder={tr("Your name (optional)")}
						autoComplete="off"
					/>
				</div>
			) : null}
			{onAdd ? (
				<p className="template-warning">
					{isPreset
						? tr(
								"{name} will follow these instructions. It starts with no chats and no files, and, like every bot, it knows what you've told all your bots about yourself.",
								{ name },
							)
						: importWarning(name)}
				</p>
			) : null}
			{onAdd ? (
				<div className="template-provenance">
					{/* External imports are unverified; built-in presets show "Built-in template" instead. */}
					<p className="template-unverified">
						{isPreset ? tr("Built-in template") : tr("Unverified template")}
					</p>
					{importNotes?.map((note) => (
						<p key={note}>{note}</p>
					))}
				</div>
			) : null}
			{error ? <Alert message={error.message} details={error.details} live /> : null}
			{share?.publishHint ? <p className="share-hint">{share.publishHint}</p> : null}
			{share?.copied ? (
				<p className="share-copied" role="status">
					{tr("Copied")}
				</p>
			) : null}
			<div className="modal-actions">
				<button type="button" className="ghost" ref={cancel} disabled={busy} onClick={onCancel}>
					{onAdd ? tr("Cancel") : tr("Close")}
				</button>
				{share?.status === "staged" && share.downloadHref ? (
					<a className="link share-download" href={share.downloadHref} download="">
						{tr("Download file")}
					</a>
				) : null}
				{share?.status === "staged" ? (
					<button
						type="button"
						className="primary"
						disabled={busy || share.publishHint !== undefined}
						onClick={share.onPublish}
					>
						{share.busy
							? share.publishLabel === undefined
								? tr("Publishing…")
								: tr("Updating…")
							: (share.publishLabel ?? tr("Publish"))}
					</button>
				) : share?.status === "published" ? (
					<button type="button" className="primary" disabled={busy} onClick={share.onCopy}>
						{tr("Copy link")}
					</button>
				) : copy ? (
					// A read-only view of a published copy (the header's View template details, slice S6): its one action is Copy link.
					<button type="button" className="primary" disabled={busy} onClick={copy.onClick}>
						{copy.copied ? tr("Copied") : tr("Copy link")}
					</button>
				) : null}
				{onAdd ? (
					<button type="button" className="primary" disabled={busy} onClick={onAdd}>
						{tr("Add bot")}
					</button>
				) : null}
			</div>
		</Modal>
	);
}

/**
 * The import flow: the details dialog with an editable name (the same "another bot already uses this name" rule as New
 * bot, the server's 409 as a backstop) and ONE request when Add bot is pressed. Nothing exists until then.
 */
export function TemplateImport(props: {
	template: TemplatePreview;
	bots: readonly BotInfo[];
	onCreated: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	onClose: () => void;
	/** How the template reached this computer ("link", "file", or built-in "preset"). */
	from?: { source: "link" | "file" | "preset"; origin?: string };
	/** What gets the focus back when this closes (a hand-over from New bot); default: what had it on mount. */
	opener?: HTMLElement;
}) {
	const { template, bots, onCreated, onUnauthorized, onClose, from, opener } = props;
	const dialogTemplate: TemplatePreview =
		from?.source === "preset" && template.source !== "preset"
			? { ...template, source: "preset" }
			: template;
	const apiFrom: { source: "link" | "file"; origin?: string } | undefined =
		from === undefined
			? undefined
			: from.source === "preset"
				? { source: "file" }
				: { source: from.source, ...(from.origin !== undefined ? { origin: from.origin } : {}) };
	const [name, setName] = useState(template.name);
	const [busy, setBusy] = useState(false);
	const [errors, setErrors] = useState<{
		name?: string;
		general?: { message: string; details?: string };
	}>({});
	const [notes, setNotes] = useState<readonly string[]>([]);
	const duplicate = nameTaken(name, bots.map(displayName));
	const nameProblem = errors.name ?? (duplicate ? tr(NAME_TAKEN) : undefined);

	// What the file asks for that will not apply, computed against the owner's LIVE settings — the same lines the
	// server produces at import. A failed fetch shows only "Unverified template", never a blocked dialog.
	useEffect(() => {
		let gone = false;
		Promise.all([api.permissions(), api.connectorServers()])
			.then(([permissions, connectors]) => {
				const defaults: ImportDefaults = {
					mode: permissions.mode,
					computer: permissions.computer,
					servers: importServerNames(connectors),
				};
				if (!gone) setNotes(permissionNotes(template, defaults));
			})
			.catch(() => undefined);
		return () => {
			gone = true;
		};
	}, [template]);

	const add = async (): Promise<void> => {
		const next: typeof errors = {};
		if (name.trim() === "") next.name = tr("Give it a name.");
		else if (duplicate) next.name = tr(NAME_TAKEN);
		setErrors(next);
		if (next.name) return;
		setBusy(true);
		try {
			const payload = importPayload(template, name);
			const { bot } = await api.importTemplate(payload.template, payload.name, apiFrom);
			onCreated(bot);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 409)
				setErrors({ name: cause.message }); // another bot took the name meanwhile
			else
				setErrors({
					general: {
						message: tr("Couldn't add it."),
						details: cause instanceof Error ? cause.message : String(cause),
					},
				});
			setBusy(false);
		}
	};

	return (
		<TemplateDialog
			template={dialogTemplate}
			name={name}
			onNameChange={setName}
			nameProblem={nameProblem}
			busy={busy}
			error={errors.general}
			onAdd={() => void add()}
			importNotes={notes}
			onCancel={onClose}
			opener={opener}
		/>
	);
}
