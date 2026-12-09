// Memory and Usage sections of a bot's Settings page: full CRUD over
// GET/POST/PATCH/DELETE /api/memory* and read-only weekly usage ledger.
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	ApiError,
	api,
	type BotSpendLimitInfo,
	type MemoryInfo,
	type Note,
	UnauthorizedError,
	type UsageReport,
} from "./api.ts";
import { Card } from "./Card.tsx";
import { formatTokens } from "./format.ts";
import { dateLocale, tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { dollars, longDay, parseDollars, sourceNames, weekRange } from "./usage-words.ts";
import { type Loaded, useLoad } from "./useLoad.ts";

export { type Loaded, useLoad } from "./useLoad.ts";

export function Refresh({ state }: { state: Loaded<unknown> }) {
	return (
		<button
			type="button"
			className="ghost small"
			onClick={state.reload}
			disabled={state.loading}
			aria-label={tr("Refresh")}
		>
			<Icon name={state.loading ? "spinner" : "refresh"} size={14} />
			<span>{tr("Refresh")}</span>
		</button>
	);
}

function noteMeta(note: Note, names?: Record<string, string>): string {
	const parts: string[] = [];
	if (note.at) parts.push(new Date(note.at).toLocaleString(dateLocale()));
	if (note.by) {
		parts.push(
			note.by === "owner"
				? tr("Saved by you")
				: tr("Saved by {name}", { name: names?.[note.by] ?? note.by }),
		);
	}
	if (note.until) parts.push(tr("Until {date}", { date: note.until }));
	return parts.join(" · ");
}

function Notes(props: {
	scope: string;
	notes: Note[];
	names?: Record<string, string>;
	editing?: { scope: string; note: Note };
	editText: string;
	editUntil: string;
	editSaving: boolean;
	editError?: string;
	onStartEdit: (scope: string, note: Note) => void;
	onEditText: (value: string) => void;
	onEditUntil: (value: string) => void;
	onSaveEdit: (event: FormEvent) => void;
	onCancelEdit: () => void;
	onAskDelete: (scope: string, note: Note) => void;
}) {
	const { scope, notes, names, editing } = props;
	const editTextId = useId();
	const editUntilId = useId();
	if (notes.length === 0) return <p className="quiet">{tr("Nothing yet.")}</p>;
	return (
		<ul className="notes">
			{notes.map((note) => {
				const isEditing = editing?.scope === scope && editing.note.id === note.id;
				if (isEditing) {
					return (
						<li key={note.id} className="note-editing">
							<form className="memory-edit-form" onSubmit={props.onSaveEdit}>
								<div className="memory-field">
									<label htmlFor={editTextId}>{tr("Note")}</label>
									<textarea
										id={editTextId}
										rows={2}
										maxLength={500}
										value={props.editText}
										disabled={props.editSaving}
										onChange={(event) => props.onEditText(event.target.value)}
										required
									/>
								</div>
								<div className="memory-field">
									<label htmlFor={editUntilId}>{tr("Expires after (optional)")}</label>
									<div className="memory-date-row">
										<input
											id={editUntilId}
											type="date"
											value={props.editUntil}
											disabled={props.editSaving}
											onChange={(event) => props.onEditUntil(event.target.value)}
										/>
										{props.editUntil ? (
											<button
												type="button"
												className="ghost small"
												disabled={props.editSaving}
												onClick={() => props.onEditUntil("")}
											>
												{tr("Clear")}
											</button>
										) : null}
									</div>
								</div>
								{props.editError ? (
									<Alert message={tr("Couldn't save the note.")} details={props.editError} live />
								) : null}
								<div className="card-actions memory-actions">
									<button
										type="submit"
										className="primary small"
										disabled={props.editSaving || props.editText.trim() === ""}
									>
										{props.editSaving ? tr("Saving…") : tr("Save")}
									</button>
									<button
										type="button"
										className="ghost small"
										disabled={props.editSaving}
										onClick={props.onCancelEdit}
									>
										{tr("Cancel")}
									</button>
								</div>
							</form>
						</li>
					);
				}
				const meta = noteMeta(note, names);
				return (
					<li key={note.id} className="note-row">
						<div className="note-main">
							<span className="text">{note.text}</span>
							{meta ? <span className="meta">{meta}</span> : null}
						</div>
						<div className="note-actions">
							<button
								type="button"
								className="ghost small"
								aria-label={tr("Edit note {text}", { text: note.text })}
								onClick={() => props.onStartEdit(scope, note)}
							>
								{tr("Edit")}
							</button>
							<button
								type="button"
								className="ghost small quiet-danger"
								aria-label={tr("Delete note {text}", { text: note.text })}
								onClick={() => props.onAskDelete(scope, note)}
							>
								{tr("Delete")}
							</button>
						</div>
					</li>
				);
			})}
		</ul>
	);
}

/** What the bots remember. `names`: slug → display name, for the other bots' notes. */
export function MemorySection(props: {
	slug: string;
	botName: string;
	names?: Record<string, string>;
	onUnauthorized: () => void;
}) {
	const state = useLoad<MemoryInfo>(api.memory, props.onUnauthorized);
	const memory = state.data;
	const others = memory ? Object.keys(memory.bots).filter((slug) => slug !== props.slug) : [];

	const [addScope, setAddScope] = useState<"bot" | "shared">("bot");
	const [addText, setAddText] = useState("");
	const [addUntil, setAddUntil] = useState("");
	const [adding, setAdding] = useState(false);
	const [addError, setAddError] = useState<string | undefined>();

	const [editing, setEditing] = useState<{ scope: string; note: Note } | undefined>();
	const [editText, setEditText] = useState("");
	const [editUntil, setEditUntil] = useState("");
	const [editSaving, setEditSaving] = useState(false);
	const [editError, setEditError] = useState<string | undefined>();

	const [confirmDelete, setConfirmDelete] = useState<{ scope: string; note: Note } | undefined>();
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState<string | undefined>();

	const addTextId = useId();
	const addUntilId = useId();
	const scopeName = useId();
	const deleteTitleId = useId();
	const deleteDescId = useId();
	const cancelDeleteRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (confirmDelete && !deleting) cancelDeleteRef.current?.focus();
	}, [confirmDelete, deleting]);

	const handleAdd = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		if (adding || addText.trim() === "") return;
		setAdding(true);
		setAddError(undefined);
		try {
			const targetScope = addScope === "shared" ? "shared" : props.slug;
			const until = addUntil.trim();
			await api.createMemoryNote(targetScope, addText, until === "" ? undefined : until);
			setAddText("");
			setAddUntil("");
			state.reload();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else setAddError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setAdding(false);
		}
	};

	const startEdit = (scope: string, note: Note): void => {
		setEditing({ scope, note });
		setEditText(note.text);
		setEditUntil(note.until ?? "");
		setEditError(undefined);
	};

	const saveEdit = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		if (!editing || editSaving || editText.trim() === "") return;
		setEditSaving(true);
		setEditError(undefined);
		try {
			const hadUntil = editing.note.until ?? "";
			const nextUntil = editUntil.trim();
			const patch: { text: string; until?: string | null } = { text: editText };
			if (hadUntil !== "" && nextUntil === "") {
				patch.until = null;
			} else if (nextUntil !== hadUntil && nextUntil !== "") {
				patch.until = nextUntil;
			}
			await api.updateMemoryNote(editing.scope, editing.note.id, patch);
			setEditing(undefined);
			state.reload();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else setEditError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setEditSaving(false);
		}
	};

	const confirmRemove = async (): Promise<void> => {
		if (!confirmDelete || deleting) return;
		setDeleting(true);
		setDeleteError(undefined);
		try {
			await api.deleteMemoryNote(confirmDelete.scope, confirmDelete.note.id);
			if (editing?.scope === confirmDelete.scope && editing.note.id === confirmDelete.note.id) {
				setEditing(undefined);
			}
			setConfirmDelete(undefined);
			state.reload();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 404) {
				setConfirmDelete(undefined);
				state.reload();
			} else {
				setDeleteError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			setDeleting(false);
		}
	};

	const noteListProps = {
		names: props.names,
		editing,
		editText,
		editUntil,
		editSaving,
		editError,
		onStartEdit: startEdit,
		onEditText: setEditText,
		onEditUntil: setEditUntil,
		onSaveEdit: (event: FormEvent) => void saveEdit(event),
		onCancelEdit: () => {
			setEditing(undefined);
			setEditError(undefined);
		},
		onAskDelete: (scope: string, note: Note) => {
			setDeleteError(undefined);
			setConfirmDelete({ scope, note });
		},
	};

	return (
		<Card id="memory" title={tr("Memory")} extra={<Refresh state={state} />}>
			{state.error ? (
				<Alert message={tr("Couldn't load the notes.")} details={state.error} />
			) : null}
			{!memory && !state.error ? <div className="skeleton line" /> : null}
			{memory ? (
				<>
					<form className="memory-add-form" onSubmit={(event) => void handleAdd(event)}>
						<fieldset className="memory-scope-fieldset">
							<legend>{tr("Save note for")}</legend>
							<div className="radios">
								<label className="radio">
									<input
										type="radio"
										name={scopeName}
										checked={addScope === "bot"}
										disabled={adding}
										onChange={() => setAddScope("bot")}
									/>
									<span>{props.botName}</span>
								</label>
								<label className="radio">
									<input
										type="radio"
										name={scopeName}
										checked={addScope === "shared"}
										disabled={adding}
										onChange={() => setAddScope("shared")}
									/>
									<span>{tr("Shared by all bots")}</span>
								</label>
							</div>
						</fieldset>
						<div className="memory-field">
							<label htmlFor={addTextId}>{tr("New note")}</label>
							<textarea
								id={addTextId}
								rows={2}
								maxLength={500}
								placeholder={tr("Add something to remember…")}
								value={addText}
								disabled={adding}
								onChange={(event) => setAddText(event.target.value)}
								required
							/>
						</div>
						<div className="memory-add-bottom">
							<div className="memory-field memory-date-field">
								<label htmlFor={addUntilId}>{tr("Expires after (optional)")}</label>
								<input
									id={addUntilId}
									type="date"
									value={addUntil}
									disabled={adding}
									onChange={(event) => setAddUntil(event.target.value)}
								/>
							</div>
							<button
								type="submit"
								className="primary small"
								disabled={adding || addText.trim() === ""}
							>
								{adding ? tr("Adding…") : tr("Add note")}
							</button>
						</div>
						{addError ? (
							<Alert message={tr("Couldn't save the note.")} details={addError} live />
						) : null}
					</form>
					<h4>{tr("What {name} remembers", { name: props.botName })}</h4>
					<Notes scope={props.slug} notes={memory.bots[props.slug] ?? []} {...noteListProps} />
					<h4>{tr("Shared by all bots")}</h4>
					<Notes scope="shared" notes={memory.user} {...noteListProps} />
					{others.map((slug) => (
						<details key={slug}>
							<summary>
								{tr("What {name} remembers", { name: props.names?.[slug] ?? slug })}
							</summary>
							<Notes scope={slug} notes={memory.bots[slug] ?? []} {...noteListProps} />
						</details>
					))}
				</>
			) : null}
			{confirmDelete ? (
				<Modal
					labelledBy={deleteTitleId}
					describedBy={deleteDescId}
					onClose={() => setConfirmDelete(undefined)}
					canClose={!deleting}
				>
					<div className="modal-head">
						<h2 id={deleteTitleId}>{tr("Delete this note?")}</h2>
					</div>
					<p id={deleteDescId}>{confirmDelete.note.text}</p>
					{deleteError ? <Alert message={deleteError} live /> : null}
					<div className="modal-actions">
						<button
							type="button"
							className="ghost"
							ref={cancelDeleteRef}
							disabled={deleting}
							onClick={() => setConfirmDelete(undefined)}
						>
							{tr("Cancel")}
						</button>
						<button
							type="button"
							className="danger"
							disabled={deleting}
							onClick={() => void confirmRemove()}
						>
							{tr("Delete")}
						</button>
					</div>
				</Modal>
			) : null}
			<p className="hint">
				{tr("Bots save notes while they work, and you can add, edit, or delete them here.")}
			</p>
		</Card>
	);
}

/** Off / an amount in dollars for API-key spend limits (monthly global or weekly per bot). */
export function DollarLimitForm(props: {
	legend: string;
	radioName: string;
	currentUsd: number | null;
	onSave: (value: number | null) => Promise<unknown>;
	onSaved: () => void;
	onUnauthorized: () => void;
}) {
	const { legend, radioName, currentUsd, onSave, onSaved, onUnauthorized } = props;
	const [mode, setMode] = useState<"off" | "fixed">(currentUsd === null ? "off" : "fixed");
	const [amount, setAmount] = useState(currentUsd === null ? "" : String(currentUsd));
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const value = mode === "off" ? null : parseDollars(amount);
	const unchanged = value === currentUsd;
	const save = () => {
		if (value === undefined) return;
		setSaving(true);
		setError(undefined);
		onSave(value).then(
			() => {
				setSaving(false);
				onSaved();
			},
			(cause: unknown) => {
				setSaving(false);
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			},
		);
	};
	return (
		<form
			className="limit-form"
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<fieldset>
				<legend className="sr-only">{legend}</legend>
				<label>
					<input
						type="radio"
						name={radioName}
						checked={mode === "off"}
						onChange={() => setMode("off")}
					/>
					<span>{tr("Off")}</span>
				</label>
				<label>
					<input
						type="radio"
						name={radioName}
						checked={mode === "fixed"}
						onChange={() => setMode("fixed")}
					/>
					<span>{tr("Set a limit")}</span>
				</label>
				{mode === "fixed" ? (
					<span className="limit-amount">
						<span aria-hidden="true">$</span>
						<input
							type="text"
							inputMode="decimal"
							aria-label={tr("Limit in dollars")}
							placeholder="20"
							value={amount}
							onChange={(event) => setAmount(event.target.value)}
						/>
					</span>
				) : null}
				<button
					type="submit"
					className="primary small"
					disabled={saving || value === undefined || unchanged}
				>
					{saving ? tr("Saving…") : tr("Save")}
				</button>
			</fieldset>
			{mode === "fixed" && amount.trim() !== "" && value === undefined ? (
				<p className="hint">{tr("Type an amount in dollars, like 20 or 12.50.")}</p>
			) : null}
			{error ? <Alert message={tr("Couldn't save the limit.")} details={error} /> : null}
		</form>
	);
}

/** This bot's weekly ledger totals, source split, and optional weekly spend limit. */
export function UsageSection(props: { slug: string; botName: string; onUnauthorized: () => void }) {
	const state = useLoad<UsageReport>(() => api.usageReport(), props.onUnauthorized);
	const limit = state.data?.botLimits?.[props.slug];
	return (
		<BotUsage
			slug={props.slug}
			botName={props.botName}
			state={state}
			limit={limit}
			limitControl={
				limit ? (
					<DollarLimitForm
						key={`${limit.weeklyUsd}`}
						legend={tr("Weekly spend limit for {name}", { name: props.botName })}
						radioName={`weekly-limit-${props.slug}`}
						currentUsd={limit.weeklyUsd}
						onSave={(value) => api.setBotSpendLimit(props.slug, value)}
						onSaved={state.reload}
						onUnauthorized={props.onUnauthorized}
					/>
				) : undefined
			}
		/>
	);
}

/** A bot's loaded weekly ledger, or its loading and error state. */
export function BotUsage({
	slug,
	botName,
	state,
	limit: explicitLimit,
	limitControl,
}: {
	slug: string;
	botName?: string;
	state: Loaded<UsageReport>;
	limit?: BotSpendLimitInfo;
	limitControl?: ReactNode;
}) {
	const report = state.data;
	const row = report?.byBot.find((row) => row.slug === slug);
	const limit = explicitLimit ?? report?.botLimits?.[slug];
	const name = botName || slug;
	return (
		<Card id="usage" title={tr("Usage")} extra={<Refresh state={state} />}>
			{state.error ? (
				<Alert message={tr("Couldn't load the usage.")} details={state.error} />
			) : null}
			{!report && !state.error ? <div className="skeleton line" /> : null}
			{report ? (
				<>
					<p className="setting-value">{weekRange(report.from, report.to)}</p>
					{row ? (
						<>
							<p>
								{row.cost > 0 || row.costKnown ? `${dollars(row.cost)} · ` : ""}
								{formatTokens(row.tokens)} {tr("tokens")} ·{" "}
								{trPlural(row.calls, "{n} request", "{n} requests")}
							</p>
							<ul className="usage-bot-sources">
								{(Object.keys(sourceNames) as (keyof typeof sourceNames)[]).map((source) => {
									const part = row.bySource[source];
									return part.calls > 0 ? (
										<li key={source}>
											{tr(sourceNames[source])}:{" "}
											{part.cost > 0 || part.costKnown ? `${dollars(part.cost)} · ` : ""}
											{formatTokens(part.tokens)} {tr("tokens")} ·{" "}
											{trPlural(part.calls, "{n} request", "{n} requests")}
										</li>
									) : null;
								})}
							</ul>
							{!row.costKnown || Object.values(row.bySource).some((part) => !part.costKnown) ? (
								<p className="hint">
									{tr("Some models don't report a price: their tokens are counted, not dollars.")}
								</p>
							) : null}
						</>
					) : (
						<p className="quiet">{tr("No usage this week.")}</p>
					)}
					{limit ? (
						<div className="usage-bot-limit">
							<h4>{tr("Weekly spend limit")}</h4>
							<p className="setting-value">
								{limit.weeklyUsd === null
									? tr(
											"For API keys only. Bots on subscriptions are not limited. Spent this week: {spent}. No limit is set.",
											{ spent: dollars(limit.spent) },
										)
									: tr(
											"For API keys only. Bots on subscriptions are not limited. Spent this week: {spent} of {limit}. Starts again on {date}.",
											{
												spent: dollars(limit.spent),
												limit: dollars(limit.weeklyUsd),
												date: longDay(limit.resetsOn),
											},
										)}
							</p>
							{limit.reached ? (
								<p className="limit-reached" role="status">
									{tr(
										"Limit reached. {name} doesn't start new API key work until {date}. A running reply finishes its current step, then stops.",
										{ name, date: longDay(limit.resetsOn) },
									)}
								</p>
							) : limit.warned && limit.weeklyUsd !== null ? (
								<p className="limit-warning" role="status">
									{tr("Warning: {name} has used 80% of this week's limit ({spent} of {limit}).", {
										name,
										spent: dollars(limit.spent),
										limit: dollars(limit.weeklyUsd),
									})}
								</p>
							) : null}
							{limitControl}
						</div>
					) : null}
				</>
			) : null}
			<a className="link" href="#/settings/usage">
				{tr("See all usage")}
			</a>
		</Card>
	);
}
