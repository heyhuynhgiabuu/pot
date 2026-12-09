// Settings › Skills (Phase A+ Slice 2b): browse, view, create, edit, delete, and duplicate bundled skills.
// Preserves bot > shared > bundled precedence with no enable/disable toggle.
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	ApiError,
	api,
	type BotInfo,
	type SkillDetailInfo,
	type SkillSummaryInfo,
	type SkillsLibraryInfo,
	UnauthorizedError,
} from "./api.ts";
import { displayName } from "./avatar.ts";
import { Card } from "./Card.tsx";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { Refresh, useLoad } from "./Panels.tsx";
import { navBots } from "./settings.ts";

type Tab = "shared" | "bot" | "bundled";

type PanelMode =
	| { kind: "list" }
	| { kind: "view"; scopeKey: string; name: string }
	| {
			kind: "form";
			mode: "create" | "edit";
			scopeKey: string;
			name: string;
			description: string;
			body: string;
			fromBundled?: string;
	  };

const SKILL_NAME_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";

function nextCustomSkillName(baseName: string, library: SkillsLibraryInfo | undefined): string {
	const used = new Set<string>();
	for (const s of library?.bundled ?? []) used.add(s.name);
	for (const s of library?.shared ?? []) used.add(s.name);
	for (const list of Object.values(library?.bots ?? {})) {
		for (const s of list) used.add(s.name);
	}
	const root = `${baseName}-custom`.slice(0, 58);
	if (!used.has(root)) return root;
	for (let i = 2; i < 100; i++) {
		const candidate = `${root}-${i}`;
		if (!used.has(candidate)) return candidate;
	}
	return `${root}-copy`;
}

function scopeDisplayName(scopeKey: string, bots: readonly BotInfo[] | undefined): string {
	if (scopeKey === "bundled") return tr("Bundled (read-only)");
	if (scopeKey === "shared") return tr("Shared by all bots");
	const found = bots?.find((b) => b.slug === scopeKey);
	return found ? displayName(found) : scopeKey;
}

/** Dedicated Settings › Skills page (loaded inside the lazy Settings dialog chunk). */
export function SkillsPage(props: {
	bots: BotInfo[] | undefined;
	focusBot?: string;
	focusSkill?: string;
	onUnauthorized: () => void;
}) {
	const { bots, focusBot, focusSkill, onUnauthorized } = props;
	const orderedBots = navBots(bots ?? []);
	const state = useLoad<SkillsLibraryInfo>(api.skillsLibrary, onUnauthorized);
	const library = state.data;

	const [tab, setTab] = useState<Tab>("shared");
	const [selectedBot, setSelectedBot] = useState<string>(() =>
		focusBot && orderedBots.some((b) => b.slug === focusBot)
			? focusBot
			: (orderedBots[0]?.slug ?? ""),
	);
	const [panel, setPanel] = useState<PanelMode>({ kind: "list" });
	const [detail, setDetail] = useState<SkillDetailInfo | undefined>();
	const [detailLoading, setDetailLoading] = useState(false);
	const [detailError, setDetailError] = useState<string | undefined>();
	const [focusMissing, setFocusMissing] = useState<string | undefined>();

	const [saving, setSaving] = useState(false);
	const [formError, setFormError] = useState<string | undefined>();

	const [confirmDelete, setConfirmDelete] = useState<
		{ scopeKey: string; name: string } | undefined
	>();
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState<string | undefined>();

	const appliedFocusRef = useRef<string | undefined>(undefined);
	const cancelDeleteRef = useRef<HTMLButtonElement>(null);

	const scopeFieldId = useId();
	const nameFieldId = useId();
	const nameHintId = useId();
	const descFieldId = useId();
	const bodyFieldId = useId();
	const botSelectId = useId();
	const deleteTitleId = useId();
	const deleteDescId = useId();

	useEffect(() => {
		if (!orderedBots.some((b) => b.slug === selectedBot) && orderedBots[0]) {
			setSelectedBot(orderedBots[0].slug);
		}
	}, [selectedBot, orderedBots]);

	useEffect(() => {
		if (confirmDelete && !deleting) cancelDeleteRef.current?.focus();
	}, [confirmDelete, deleting]);

	const openView = useCallback(
		async (scopeKey: string, name: string): Promise<void> => {
			setPanel({ kind: "view", scopeKey, name });
			setDetail(undefined);
			setDetailError(undefined);
			setDetailLoading(true);
			try {
				const loaded = await api.skillDetail(scopeKey, name);
				setDetail(loaded);
			} catch (cause) {
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setDetailError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setDetailLoading(false);
			}
		},
		[onUnauthorized],
	);

	const openEdit = async (scopeKey: string, name: string): Promise<void> => {
		setFormError(undefined);
		setDetailLoading(true);
		setDetailError(undefined);
		try {
			const loaded =
				detail && detail.scope === scopeKey && detail.name === name
					? detail
					: await api.skillDetail(scopeKey, name);
			setPanel({
				kind: "form",
				mode: "edit",
				scopeKey,
				name: loaded.name,
				description: loaded.description,
				body: loaded.body,
			});
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setDetailError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setDetailLoading(false);
		}
	};

	const openDuplicateFromBundled = async (name: string): Promise<void> => {
		setFormError(undefined);
		setDetailLoading(true);
		setDetailError(undefined);
		try {
			const loaded =
				detail && detail.scope === "bundled" && detail.name === name
					? detail
					: await api.skillDetail("bundled", name);
			const freshName = nextCustomSkillName(loaded.name, library);
			setPanel({
				kind: "form",
				mode: "create",
				scopeKey: tab === "bot" && selectedBot ? selectedBot : "shared",
				name: freshName,
				description: loaded.description,
				body: loaded.body,
				fromBundled: loaded.name,
			});
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setDetailError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setDetailLoading(false);
		}
	};

	// Resolve deep link from RoutineRow (`#/settings/skills/<bot>/<skill>`) by precedence: bot > shared > bundled.
	useEffect(() => {
		if (!library || !focusSkill) return;
		const focusKey = `${focusBot ?? ""}/${focusSkill}`;
		if (appliedFocusRef.current === focusKey) return;
		appliedFocusRef.current = focusKey;
		setFocusMissing(undefined);

		const botSkills = focusBot ? (library.bots?.[focusBot] ?? []) : [];
		if (focusBot && botSkills.some((s) => s.name === focusSkill)) {
			setTab("bot");
			setSelectedBot(focusBot);
			void openView(focusBot, focusSkill);
			return;
		}
		if ((library.shared ?? []).some((s) => s.name === focusSkill)) {
			setTab("shared");
			void openView("shared", focusSkill);
			return;
		}
		if ((library.bundled ?? []).some((s) => s.name === focusSkill)) {
			setTab("bundled");
			void openView("bundled", focusSkill);
			return;
		}
		setFocusMissing(focusSkill);
	}, [library, focusBot, focusSkill, openView]);

	const openCreate = (): void => {
		setFormError(undefined);
		setDetailError(undefined);
		setPanel({
			kind: "form",
			mode: "create",
			scopeKey: tab === "bot" && selectedBot ? selectedBot : "shared",
			name: "",
			description: "",
			body: "",
		});
	};

	const submitForm = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		if (panel.kind !== "form" || saving) return;
		setSaving(true);
		setFormError(undefined);
		try {
			const cleanName = panel.name.trim();
			const saved = await api.saveSkill(panel.scopeKey, cleanName, {
				description: panel.description,
				body: panel.body,
			});
			setTab(panel.scopeKey === "shared" ? "shared" : "bot");
			if (panel.scopeKey !== "shared") setSelectedBot(panel.scopeKey);
			setDetail(saved);
			setPanel({ kind: "view", scopeKey: panel.scopeKey, name: saved.name });
			state.reload();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setFormError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const confirmRemove = async (): Promise<void> => {
		if (!confirmDelete || deleting) return;
		setDeleting(true);
		setDeleteError(undefined);
		try {
			await api.deleteSkill(confirmDelete.scopeKey, confirmDelete.name);
			if (
				panel.kind === "view" &&
				panel.scopeKey === confirmDelete.scopeKey &&
				panel.name === confirmDelete.name
			) {
				setPanel({ kind: "list" });
				setDetail(undefined);
			}
			setConfirmDelete(undefined);
			state.reload();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 404) {
				setConfirmDelete(undefined);
				setPanel({ kind: "list" });
				state.reload();
			} else {
				setDeleteError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			setDeleting(false);
		}
	};

	const totalBotSkills = Object.values(library?.bots ?? {}).reduce(
		(sum, list) => sum + list.length,
		0,
	);
	const currentBotSkills: SkillSummaryInfo[] = selectedBot
		? (library?.bots?.[selectedBot] ?? [])
		: [];
	const shownSkills: SkillSummaryInfo[] =
		tab === "shared"
			? (library?.shared ?? [])
			: tab === "bundled"
				? (library?.bundled ?? [])
				: currentBotSkills;
	const activeScopeKey = tab === "shared" ? "shared" : tab === "bundled" ? "bundled" : selectedBot;

	return (
		<Card
			id="skills"
			title={tr("Skills")}
			extra={
				<div className="skills-header-actions">
					<button type="button" className="primary small" onClick={openCreate}>
						<Icon name="plus" size={14} />
						<span>{tr("New skill")}</span>
					</button>
					<Refresh state={state} />
				</div>
			}
		>
			<p className="hint">
				{tr(
					"Reusable workflow guides that bots can load on demand. Bot-specific skills override shared skills of the same name.",
				)}
			</p>
			{focusMissing ? (
				<Alert message={tr('Skill "{name}" was not found.', { name: focusMissing })} live />
			) : null}
			{state.error ? (
				<Alert message={tr("Couldn't load the skills.")} details={state.error} />
			) : null}
			{detailError ? (
				<Alert message={tr("Couldn't open the skill.")} details={detailError} live />
			) : null}

			{panel.kind === "form" ? (
				<form className="skill-form" onSubmit={(event) => void submitForm(event)}>
					<div className="skill-panel-head">
						<h3>
							{panel.mode === "create"
								? panel.fromBundled
									? tr('Duplicate "{name}"', { name: panel.fromBundled })
									: tr("New skill")
								: tr('Edit "{name}"', { name: panel.name })}
						</h3>
						<button
							type="button"
							className="ghost small"
							disabled={saving}
							onClick={() => {
								setFormError(undefined);
								setPanel({ kind: "list" });
							}}
						>
							{tr("Cancel")}
						</button>
					</div>

					{panel.mode === "create" ? (
						<>
							<div className="skill-field">
								<label htmlFor={scopeFieldId}>{tr("Save in")}</label>
								<select
									id={scopeFieldId}
									value={panel.scopeKey}
									disabled={saving}
									onChange={(event) => setPanel({ ...panel, scopeKey: event.currentTarget.value })}
								>
									<option value="shared">{tr("Shared by all bots")}</option>
									{orderedBots.map((bot) => (
										<option key={bot.slug} value={bot.slug}>
											{displayName(bot)}
										</option>
									))}
								</select>
							</div>
							<div className="skill-field">
								<label htmlFor={nameFieldId}>{tr("Skill name")}</label>
								<input
									id={nameFieldId}
									type="text"
									value={panel.name}
									pattern={SKILL_NAME_PATTERN}
									maxLength={64}
									placeholder="weekly-summary"
									aria-describedby={nameHintId}
									disabled={saving}
									autoCapitalize="none"
									autoCorrect="off"
									spellCheck={false}
									onChange={(event) => setPanel({ ...panel, name: event.currentTarget.value })}
									required
								/>
								<span id={nameHintId} className="hint">
									{tr("Use lowercase letters, digits, hyphens, or underscores.")}
								</span>
							</div>
						</>
					) : (
						<p className="quiet">
							{tr("Location: {scope}", { scope: scopeDisplayName(panel.scopeKey, bots) })}
						</p>
					)}

					<div className="skill-field">
						<label htmlFor={descFieldId}>{tr("Description")}</label>
						<input
							id={descFieldId}
							type="text"
							value={panel.description}
							maxLength={300}
							placeholder={tr("One-line summary of when and how to use this skill")}
							disabled={saving}
							onChange={(event) => setPanel({ ...panel, description: event.currentTarget.value })}
							required
						/>
					</div>

					<div className="skill-field">
						<label htmlFor={bodyFieldId}>{tr("Instructions")}</label>
						<textarea
							id={bodyFieldId}
							rows={10}
							value={panel.body}
							placeholder={tr("Write the step-by-step instructions in Markdown…")}
							disabled={saving}
							onChange={(event) => setPanel({ ...panel, body: event.currentTarget.value })}
							required
						/>
					</div>

					{formError ? (
						<Alert message={tr("Couldn't save the skill.")} details={formError} live />
					) : null}
					<div className="card-actions skill-form-actions">
						<button type="submit" className="primary small" disabled={saving}>
							{saving ? tr("Saving…") : tr("Save skill")}
						</button>
						<button
							type="button"
							className="ghost small"
							disabled={saving}
							onClick={() => {
								setFormError(undefined);
								setPanel({ kind: "list" });
							}}
						>
							{tr("Cancel")}
						</button>
					</div>
				</form>
			) : null}

			{panel.kind === "view" ? (
				<div className="skill-detail">
					<div className="skill-panel-head">
						<button
							type="button"
							className="ghost small"
							onClick={() => {
								setDetailError(undefined);
								setPanel({ kind: "list" });
							}}
						>
							<Icon name="arrow-left" size={14} />
							<span>{tr("All skills")}</span>
						</button>
						<div className="skill-row-actions">
							{panel.scopeKey === "bundled" ? (
								<button
									type="button"
									className="primary small"
									disabled={detailLoading}
									onClick={() => void openDuplicateFromBundled(panel.name)}
								>
									{tr("Duplicate to customize")}
								</button>
							) : (
								<>
									<button
										type="button"
										className="ghost small"
										disabled={detailLoading}
										onClick={() => void openEdit(panel.scopeKey, panel.name)}
									>
										{tr("Edit")}
									</button>
									<button
										type="button"
										className="ghost small quiet-danger"
										disabled={detailLoading}
										onClick={() => {
											setDeleteError(undefined);
											setConfirmDelete({ scopeKey: panel.scopeKey, name: panel.name });
										}}
									>
										{tr("Delete")}
									</button>
								</>
							)}
						</div>
					</div>
					<div className="skill-detail-meta">
						<h3>{panel.name}</h3>
						<span className="skill-scope-badge">{scopeDisplayName(panel.scopeKey, bots)}</span>
					</div>
					{detailLoading ? <div className="skeleton line" /> : null}
					{detail ? (
						<>
							<p className="skill-detail-desc">{detail.description}</p>
							<pre className="skill-preview">{detail.content}</pre>
						</>
					) : null}
				</div>
			) : null}

			{panel.kind === "list" ? (
				<>
					<fieldset className="vault-chips skills-tabs" aria-label={tr("Skill scope")}>
						<button
							type="button"
							className="vault-chip"
							aria-pressed={tab === "shared"}
							onClick={() => setTab("shared")}
						>
							{tr("Shared")} <span className="vault-count">{library?.shared?.length ?? 0}</span>
						</button>
						<button
							type="button"
							className="vault-chip"
							aria-pressed={tab === "bot"}
							onClick={() => setTab("bot")}
						>
							{tr("Per bot")} <span className="vault-count">{totalBotSkills}</span>
						</button>
						<button
							type="button"
							className="vault-chip"
							aria-pressed={tab === "bundled"}
							onClick={() => setTab("bundled")}
						>
							{tr("Bundled (read-only)")}{" "}
							<span className="vault-count">{library?.bundled?.length ?? 0}</span>
						</button>
					</fieldset>

					{tab === "bot" && orderedBots.length > 0 ? (
						<div className="skill-bot-picker">
							<label htmlFor={botSelectId}>{tr("Bot")}</label>
							<select
								id={botSelectId}
								value={selectedBot}
								onChange={(event) => setSelectedBot(event.currentTarget.value)}
							>
								{orderedBots.map((bot) => (
									<option key={bot.slug} value={bot.slug}>
										{displayName(bot)} ({library?.bots?.[bot.slug]?.length ?? 0})
									</option>
								))}
							</select>
						</div>
					) : null}

					{!library && !state.error ? <div className="skeleton line" /> : null}
					{library && shownSkills.length === 0 ? (
						<p className="quiet">
							{tab === "bundled"
								? tr("No bundled skills found.")
								: tab === "shared"
									? tr("No shared skills yet.")
									: tr("No custom skills for this bot yet.")}
						</p>
					) : null}
					{shownSkills.length > 0 ? (
						<ul className="skills-list">
							{shownSkills.map((skill) => (
								<li key={skill.name} className="skill-row">
									<div className="skill-row-main">
										<div className="skill-row-title">
											<strong>{skill.name}</strong>
											{skill.scope === "bundled" ? (
												<span className="skill-scope-badge">{tr("Read-only")}</span>
											) : null}
										</div>
										<span className="skill-row-desc">{skill.description}</span>
									</div>
									<div className="skill-row-actions">
										<button
											type="button"
											className="ghost small"
											aria-label={tr("View {name}", { name: skill.name })}
											onClick={() => void openView(activeScopeKey, skill.name)}
										>
											{tr("View")}
										</button>
										{skill.scope === "bundled" ? (
											<button
												type="button"
												className="ghost small"
												aria-label={tr("Duplicate {name}", { name: skill.name })}
												onClick={() => void openDuplicateFromBundled(skill.name)}
											>
												{tr("Duplicate")}
											</button>
										) : (
											<>
												<button
													type="button"
													className="ghost small"
													aria-label={tr("Edit {name}", { name: skill.name })}
													onClick={() => void openEdit(activeScopeKey, skill.name)}
												>
													{tr("Edit")}
												</button>
												<button
													type="button"
													className="ghost small quiet-danger"
													aria-label={tr("Delete {name}", { name: skill.name })}
													onClick={() => {
														setDeleteError(undefined);
														setConfirmDelete({ scopeKey: activeScopeKey, name: skill.name });
													}}
												>
													{tr("Delete")}
												</button>
											</>
										)}
									</div>
								</li>
							))}
						</ul>
					) : null}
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
						<h2 id={deleteTitleId}>{tr('Delete "{name}"?', { name: confirmDelete.name })}</h2>
					</div>
					<p id={deleteDescId}>
						{tr("This skill will be removed from {scope}.", {
							scope: scopeDisplayName(confirmDelete.scopeKey, bots),
						})}
					</p>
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
		</Card>
	);
}
