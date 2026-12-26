// The Routines section of a bot's Settings page (M3a-2, moved by M2.7): what runs on a schedule, when it runs next, a
// switch to pause or resume it, a Test button and its last runs. Routines are created and changed by talking to the
// bot; owner-only missed-run choices and safe preauthorizations live here. The owner's time zone lives in Settings › General
// (TimeZonePicker.tsx); the section says which zone its times are in and links there.
import { useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	ApiError,
	api,
	type RoutineInfo,
	type RoutinePreauth,
	type RoutinesInfo,
	UnauthorizedError,
} from "./api.ts";
import { Card } from "./Card.tsx";
import { dateLocale, tr } from "./i18n.ts";
import { RunReceiptDetails } from "./Jobs.tsx";
import { Modal } from "./Modal.tsx";
import { Refresh, useLoad } from "./Panels.tsx";
import {
	pausedSentence,
	routineState,
	runLine,
	SWITCH_SAVING,
	startTest,
	switchLabel,
	switchText,
} from "./routines.ts";
import { formatPlace } from "./settings.ts";

/** How often the section looks again while a test runs. */
const TEST_POLL_MS = 3000;

/** One schedule with owner-only permissions and missed-run choices. */
export function RoutineRow(props: {
	timezone?: string;
	slug: string;
	routine: RoutineInfo;
	allPaused?: boolean;
	onChanged: () => void;
	onUnauthorized: () => void;
}) {
	const { slug, routine, onChanged, onUnauthorized, timezone, allPaused } = props;
	const [saving, setSaving] = useState(false);
	const [testing, setTesting] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleteError, setDeleteError] = useState<string | undefined>();
	const [note, setNote] = useState<string | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [grantKind, setGrantKind] = useState<"computer" | "web-get">("computer");
	const [grantValue, setGrantValue] = useState("");
	const deleteTitleId = useId();
	const deleteDescId = useId();
	const cancelDeleteRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (confirmDelete && !saving) cancelDeleteRef.current?.focus();
	}, [confirmDelete, saving]);
	const grants = [
		...new Map((routine.preauth ?? []).map((grant) => [JSON.stringify(grant), grant])).values(),
	];
	const saveSetting = (work: () => Promise<unknown>): void => {
		if (saving) return;
		setSaving(true);
		void attempt(async () => {
			await work();
			onChanged();
		}).finally(() => setSaving(false));
	};

	const attempt = async (work: () => Promise<void>): Promise<void> => {
		setError(undefined);
		try {
			await work();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		}
	};

	const toggle = (): void => {
		if (saving) return; // busy, not disabled: the switch keeps focus, a second click waits for the first
		setSaving(true);
		setNote(undefined);
		void attempt(async () => {
			await api.setRoutineEnabled(slug, routine.id, !routine.enabled);
			onChanged();
		}).finally(() => setSaving(false));
	};

	// Busy from the click until the test is over: the server says so (`routine.testing`, one test at a time), and the
	// section refreshes while it is true.
	const testBusy = testing || routine.testing;
	const test = (): void => {
		if (saving || testBusy) return;
		setTesting(true);
		setNote(undefined);
		void attempt(async () => {
			// A 409 (a test is already running, started elsewhere) is not an error: the row only has to look again,
			// so it shows "Testing…" and the section polls until the test is over.
			const result = await startTest(() => api.testRoutine(slug, routine.id), onChanged);
			if (result === "started")
				setNote(tr("Test started. Its answer appears in the chat when it's done."));
		}).finally(() => setTesting(false));
	};

	const remove = async (): Promise<void> => {
		if (saving) return;
		setSaving(true);
		setDeleteError(undefined);
		try {
			await api.deleteRoutine(slug, routine.id);
			setConfirmDelete(false);
			onChanged();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else if (cause instanceof ApiError && cause.status === 404) {
				setConfirmDelete(false);
				onChanged();
			} else {
				setDeleteError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			setSaving(false);
		}
	};

	const notifyLabel =
		routine.notify === "silent"
			? tr("Silent")
			: routine.notify === "always"
				? tr("Always")
				: tr("Quiet");
	const runs = [...routine.lastRuns].reverse();
	return (
		<li className="routine">
			<div className="routine-head">
				<h4>{routine.name}</h4>
				{/* A finished one-shot has nothing to turn on or off (the server refuses it): only its state shows. */}
				{routine.done || routine.canEnable === false ? null : (
					<button
						type="button"
						role="switch"
						className={routine.enabled ? "switch on" : "switch"}
						aria-checked={routine.enabled}
						aria-label={switchLabel(routine)}
						aria-busy={saving}
						onClick={toggle}
					>
						<span className="switch-track" aria-hidden="true">
							<span className="switch-knob" />
						</span>
						<span className="switch-text">{saving ? SWITCH_SAVING : switchText(routine)}</span>
					</button>
				)}
			</div>
			<p className="routine-when">{routine.schedule}</p>
			<div className="routine-badges">
				<span className="routine-badge" data-notify={routine.notify ?? "on_change"}>
					{notifyLabel}
				</span>
				{routine.skill ? (
					<a
						className="routine-badge routine-skill-badge routine-skill-link"
						href={formatPlace({ page: "skills", bot: slug, skill: routine.skill })}
					>
						{tr("Skill: {name}", { name: routine.skill })}
					</a>
				) : null}
			</div>
			<p className="quiet">{routineState(routine)}</p>
			{routine.pausedNote ? <p className="quiet">{pausedSentence(routine.pausedNote)}</p> : null}
			<div className="card-actions">
				<button
					type="button"
					className="ghost small"
					disabled={Boolean(allPaused)}
					aria-busy={saving || testBusy}
					onClick={test}
				>
					{testBusy ? tr("Testing…") : tr("Test")}
				</button>
				<button
					type="button"
					className="ghost small quiet-danger"
					disabled={saving}
					onClick={() => {
						setDeleteError(undefined);
						setConfirmDelete(true);
					}}
				>
					{tr("Delete")}
				</button>
			</div>
			{confirmDelete ? (
				<Modal
					labelledBy={deleteTitleId}
					describedBy={deleteDescId}
					onClose={() => setConfirmDelete(false)}
					canClose={!saving}
				>
					<div className="modal-head">
						<h2 id={deleteTitleId}>{tr('Delete "{name}"?', { name: routine.name })}</h2>
					</div>
					<p id={deleteDescId}>{tr("This routine and its schedule will be removed.")}</p>
					{deleteError ? <Alert message={deleteError} live /> : null}
					<div className="modal-actions">
						<button
							type="button"
							className="ghost"
							ref={cancelDeleteRef}
							disabled={saving}
							onClick={() => setConfirmDelete(false)}
						>
							{tr("Cancel")}
						</button>
						<button
							type="button"
							className="danger"
							disabled={saving}
							onClick={() => void remove()}
						>
							{tr("Delete")}
						</button>
					</div>
				</Modal>
			) : null}
			{routine.prompt ? (
				<details className="routine-instructions">
					<summary>{tr("Instructions")}</summary>
					<p className="routine-prompt">{routine.prompt}</p>
				</details>
			) : null}
			{note ? (
				<p className="quiet" role="status">
					{note}
				</p>
			) : null}
			{routine.missed ? (
				<section className="routine-missed" aria-label={tr("Missed run")}>
					<p>
						{tr("Missed run at")}{" "}
						<time dateTime={new Date(routine.missed.at).toISOString()}>
							{new Date(routine.missed.at).toLocaleString(dateLocale(), { timeZone: timezone })}
						</time>
					</p>
					<div className="card-actions">
						<button
							type="button"
							className="primary small"
							disabled={saving || Boolean(allPaused)}
							onClick={() => saveSetting(() => api.resolveMissedRoutine(slug, routine.id, true))}
						>
							{tr("Run now")}
						</button>
						<button
							type="button"
							className="ghost small"
							disabled={saving}
							onClick={() => saveSetting(() => api.resolveMissedRoutine(slug, routine.id, false))}
						>
							{tr("Skip")}
						</button>
					</div>
				</section>
			) : null}
			<details className="routine-settings" open>
				<summary>{tr("Routine settings")}</summary>
				<label>
					{tr("When a run is missed")}
					<select
						value={routine.missedPolicy ?? "catch-up"}
						disabled={saving}
						onChange={(event) => {
							const value = event.currentTarget.value;
							if (value === "catch-up" || value === "skip" || value === "ask")
								saveSetting(() =>
									api.setRoutineSettings(slug, routine.id, { missedPolicy: value }),
								);
						}}
					>
						<option value="catch-up">{tr("Catch up once")}</option>
						<option value="skip">{tr("Skip")}</option>
						<option value="ask">{tr("Ask me")}</option>
					</select>
				</label>
				<h5>{tr("Allowed without asking")}</h5>
				{grants.length ? (
					<ul className="routine-grants">
						{grants.map((grant, index) => {
							const value = grant.kind === "computer" ? grant.command : grant.host;
							return (
								<li key={`${grant.kind}-${value}`}>
									<span>
										<code>{value}</code>
										<span className="quiet">
											{grant.kind === "computer"
												? tr("Read-only command")
												: tr("Website for reading")}
										</span>
									</span>
									<button
										type="button"
										className="ghost small"
										disabled={saving}
										aria-label={tr("Remove permission {value}", { value })}
										onClick={() =>
											saveSetting(() =>
												api.setRoutineSettings(slug, routine.id, {
													preauth: grants.filter((_, i) => i !== index),
												}),
											)
										}
									>
										{tr("Remove")}
									</button>
								</li>
							);
						})}
					</ul>
				) : (
					<p className="quiet">{tr("Nothing allowed in advance.")}</p>
				)}
				<form
					className="routine-grant-form"
					onSubmit={(event) => {
						event.preventDefault();
						const grant: RoutinePreauth =
							grantKind === "computer"
								? { kind: "computer", command: grantValue.trim() }
								: { kind: "web-get", host: grantValue.trim() };
						saveSetting(async () => {
							await api.setRoutineSettings(slug, routine.id, { preauth: [...grants, grant] });
							setGrantValue("");
						});
					}}
				>
					<label>
						{tr("Allow in advance")}
						<select
							disabled={saving}
							value={grantKind}
							onChange={(event) =>
								setGrantKind(event.currentTarget.value === "web-get" ? "web-get" : "computer")
							}
						>
							<option value="computer">{tr("Read-only command")}</option>
							<option value="web-get">{tr("Website for reading")}</option>
						</select>
					</label>
					<label>
						{grantKind === "computer" ? tr("Exact command") : tr("Website hostname")}
						<input
							value={grantValue}
							onChange={(event) => setGrantValue(event.currentTarget.value)}
							placeholder={grantKind === "computer" ? "git status --short" : "example.com"}
							maxLength={grantKind === "computer" ? 200 : 253}
							required
							disabled={saving}
						/>
					</label>
					<button
						type="submit"
						className="ghost small"
						disabled={saving || !grantValue.trim() || grants.length >= 10}
					>
						{tr("Add")}
					</button>
				</form>
				<p className="hint">
					{tr(
						"Computer permission covers only the exact command, with no wildcards or extra arguments. Sending to websites, first use of saved logins, saving skills and connected-app Ask actions always ask.",
					)}
				</p>
			</details>
			{error ? <Alert message={error} live /> : null}
			{runs.length === 0 ? (
				<p className="quiet">{tr("It hasn't run yet.")}</p>
			) : (
				<details className="runs">
					<summary>{tr("Last runs")}</summary>
					<ul>
						{runs.map((run) => (
							<li key={`${run.at}-${run.status}`}>
								<span className="meta">{run.atText}</span>
								<span>{runLine(run)}</span>
								{run.review ? (
									<p className="quiet">
										<strong>{tr("Self-check")}</strong> · {run.review}
									</p>
								) : null}
								{run.receipt ? <RunReceiptDetails receipt={run.receipt} /> : null}
							</li>
						))}
					</ul>
				</details>
			)}
		</li>
	);
}

/** Section of a bot's page: its routines, and which time zone their times are in. */
export function RoutinesSection(props: {
	slug: string;
	botName: string;
	onUnauthorized: () => void;
}) {
	const { slug, botName, onUnauthorized } = props;
	const state = useLoad<RoutinesInfo>(() => api.routines(slug), onUnauthorized);
	const data = state.data;
	const [resumingAll, setResumingAll] = useState(false);
	const [resumeError, setResumeError] = useState<string>();
	const testingNow = data?.routines.some((routine) => routine.testing) === true;
	const reload = state.reload;
	const resumeAll = async (): Promise<void> => {
		if (resumingAll) return;
		setResumingAll(true);
		setResumeError(undefined);
		try {
			await api.setRoutinesPause(false);
			reload();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setResumeError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setResumingAll(false);
		}
	};
	// While a test is queued or running, look again every few seconds so the button frees itself.
	useEffect(() => {
		if (!testingNow) return;
		const timer = setInterval(reload, TEST_POLL_MS);
		return () => clearInterval(timer);
	}, [testingNow, reload]);
	return (
		<Card id="routines" title={tr("Routines")} extra={<Refresh state={state} />}>
			{state.error ? (
				<Alert message={tr("Couldn't load the routines.")} details={state.error} />
			) : null}
			{!data && !state.error ? <div className="skeleton line" /> : null}
			{data ? (
				<>
					{data.allPaused ? (
						<div className="routine-missed" role="status">
							<p>{tr("All routines are paused.")}</p>
							{resumeError ? <Alert message={resumeError} live /> : null}
							<div className="card-actions">
								<button
									type="button"
									className="primary small"
									disabled={resumingAll}
									onClick={() => void resumeAll()}
								>
									{resumingAll ? tr("Resuming…") : tr("Resume all")}
								</button>
							</div>
						</div>
					) : null}
					{data.routines.length === 0 ? (
						<p className="quiet">
							{tr(
								'No routines yet. Ask {name} to set one up, for example: "Every weekday at 7, bring me the news."',
								{ name: botName },
							)}
						</p>
					) : (
						<ul className="routines">
							{data.routines.map((routine) => (
								<RoutineRow
									key={routine.id}
									slug={slug}
									routine={routine}
									timezone={data.timezone}
									allPaused={data.allPaused}
									onChanged={state.reload}
									onUnauthorized={onUnauthorized}
								/>
							))}
						</ul>
					)}
					<p className="hint">
						{tr("Times are in {timezone} time. ", { timezone: data.timezone })}
						<a href={formatPlace({ page: "general" })}>{tr("Change time zone")}</a>
					</p>
					<p className="hint">
						{tr(
							"Routines are set up by talking to {name}. They only run while this server is on.",
							{
								name: botName,
							},
						)}
					</p>
				</>
			) : null}
		</Card>
	);
}
