// The pages of Settings that are not a bot's own (docs/settings-design.md): General (labelled groups of rows:
// Appearance, Bots, On your phone, About, Account) and Usage (Grok Bot "Usage & Billing": this week by day, bot and
// model, subscriptions, the monthly spend limit); Permissions is Permissions.tsx. The shell, the nav and each page's h1
// are Settings.tsx; a bot's page is BotPage.tsx.
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import appPackage from "../../package.json" with { type: "json" };
import { AccountGroup } from "./AccountGroup.tsx";
import { Alert } from "./Alert.tsx";
import { AppearanceRows } from "./AppearanceRows.tsx";
import {
	api,
	type BotInfo,
	type ModelGroup,
	type ProviderRow,
	type QuietHoursInfo,
	type RoutinesPauseInfo,
	type SpendLimitInfo,
	type TimezoneInfo,
	UnauthorizedError,
	type UsageReport,
} from "./api.ts";
import { displayName } from "./avatar.ts";
import { Card } from "./Card.tsx";
import { formatTokens } from "./format.ts";
import { ImportMemoryRows } from "./ImportMemory.tsx";
import { tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { LocationRow } from "./LocationRow.tsx";
import { NotificationsRow } from "./NotifyDevice.tsx";
import { DollarLimitForm, Refresh, useLoad } from "./Panels.tsx";
import type { PushStatus } from "./push.ts";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";
import { loadSendKey, macBrowser, saveSendKey, sendKeyLabel } from "./send-key.ts";
import { formatPlace, navBots } from "./settings.ts";
import { TimeZonePicker } from "./TimeZonePicker.tsx";
import { UsageCharts } from "./UsageCharts.tsx";
import {
	costCell,
	dollars,
	longDay,
	metricWords,
	shiftDay,
	usageMetric,
	weekRange,
} from "./usage-words.ts";
import { VoiceSettingsRows } from "./VoiceSettings.tsx";

declare const __PI_BOT_COMMIT__: string | undefined;
const buildCommit = typeof __PI_BOT_COMMIT__ === "string" ? __PI_BOT_COMMIT__ : "";
const buildVersion = buildCommit ? `${appPackage.version} (${buildCommit})` : appPackage.version;

/** What the Send with ⌘↵ row says under itself: the same sentence Grok Bot uses (S12), with this platform's chord. */
function sendKeyHint(label: string): string {
	return tr("Press {label} to send your message. Enter starts a new line.", { label });
}

/**
 * The Send with ⌘↵ row (slice K): a per-browser switch. The composer reads the choice on every key press (send-key.ts),
 * so turning it on here applies at once: nothing travels to the server and nothing needs a reload.
 */
function SendKeyRow() {
	const label = sendKeyLabel(macBrowser());
	const [pref, setPref] = useState(loadSendKey);
	const on = pref === "mod-enter";
	const rowLabel = tr("Send with {label}", { label });
	return (
		<>
			<SettingRow label={rowLabel}>
				<button
					type="button"
					role="switch"
					className={on ? "switch on bare" : "switch bare"}
					aria-checked={on}
					aria-label={rowLabel}
					onClick={() => {
						const next = on ? "enter" : "mod-enter";
						saveSendKey(next);
						setPref(next);
					}}
				>
					<span className="switch-track" aria-hidden="true">
						<span className="switch-knob" />
					</span>
				</button>
			</SettingRow>
			<p className="hint">{sendKeyHint(label)}</p>
		</>
	);
}

const CLOCK_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Global kill switch for every bot's scheduled routines in Settings › General › Bots. */
export function PauseAllRoutinesRow({ onUnauthorized }: { onUnauthorized: () => void }) {
	const state = useLoad<RoutinesPauseInfo>(api.routinesPause, onUnauthorized);
	const [override, setOverride] = useState<RoutinesPauseInfo>();
	const current = override ?? state.data;
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");

	const toggle = async () => {
		if (saving || !current) return;
		const nextPaused = !current.paused;
		setSaving(true);
		setError("");
		setNotice("");
		try {
			const saved = await api.setRoutinesPause(nextPaused);
			setOverride(saved);
			setNotice(saved.paused ? tr("All routines paused.") : tr("All routines resumed."));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const paused = current?.paused === true;
	return (
		<>
			<SettingRow label={tr("Pause all routines")}>
				{state.error ? <Alert message={state.error} live /> : null}
				{!current && !state.error ? <div className="skeleton line" /> : null}
				{current ? (
					<button
						type="button"
						role="switch"
						className={paused ? "switch on bare" : "switch bare"}
						aria-checked={paused}
						aria-label={tr("Pause all routines")}
						aria-busy={saving}
						onClick={() => void toggle()}
					>
						<span className="switch-track" aria-hidden="true">
							<span className="switch-knob" />
						</span>
					</button>
				) : null}
			</SettingRow>
			<p className="hint">
				{tr(
					"Stops every bot's scheduled routines without changing their individual switches. Resume anytime.",
				)}
			</p>
			{error ? <Alert message={error} live /> : null}
			{notice ? (
				<p className="quiet" role="status">
					{notice}
				</p>
			) : null}
		</>
	);
}

/** Quiet hours toggle and start/end window in Settings › General › On your phone. */
export function QuietHoursRow({
	timezone,
	onUnauthorized,
}: {
	timezone?: string;
	onUnauthorized: () => void;
}) {
	const state = useLoad<QuietHoursInfo>(api.quietHours, onUnauthorized);
	const [override, setOverride] = useState<QuietHoursInfo>();
	const current = override ?? state.data;
	const [start, setStart] = useState("22:00");
	const [end, setEnd] = useState("07:00");
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const startId = useId();
	const endId = useId();
	const startRef = useRef<HTMLInputElement>(null);
	const endRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!current) return;
		setStart(current.start);
		setEnd(current.end);
	}, [current?.start, current?.end, current]);

	const save = async (patch: { enabled?: boolean; start?: string; end?: string }) => {
		if (saving) return;
		setSaving(true);
		setError("");
		setNotice("");
		try {
			const next = await api.setQuietHours(patch);
			setOverride(next);
			setNotice(tr("Saved."));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const effectiveZone = timezone || current?.timezone || "";
	const enabled = current?.enabled === true;
	const dirty = current !== undefined && (start !== current.start || end !== current.end);

	return (
		<div className="quiet-hours">
			<SettingRow label={tr("Quiet hours")}>
				{state.error ? (
					<Alert message={tr("Couldn't load quiet hours.")} details={state.error} />
				) : null}
				{!current && !state.error ? <div className="skeleton line" /> : null}
				{current ? (
					<button
						type="button"
						role="switch"
						className={enabled ? "switch on bare" : "switch bare"}
						aria-checked={enabled}
						aria-label={tr("Quiet hours")}
						aria-busy={saving}
						onClick={() => {
							void save({
								enabled: !enabled,
								start: current.start || "22:00",
								end: current.end || "07:00",
							});
						}}
					>
						<span className="switch-track" aria-hidden="true">
							<span className="switch-knob" />
						</span>
					</button>
				) : null}
			</SettingRow>
			{current && enabled ? (
				<form
					className="quiet-hours-form"
					onSubmit={(event) => {
						event.preventDefault();
						if (!CLOCK_RE.test(start)) {
							setError(tr("Enter a start time from 00:00 to 23:59."));
							startRef.current?.focus();
							return;
						}
						if (!CLOCK_RE.test(end)) {
							setError(tr("Enter an end time from 00:00 to 23:59."));
							endRef.current?.focus();
							return;
						}
						void save({ enabled: true, start, end });
					}}
				>
					<div className="quiet-hours-fields">
						<div className="quiet-hours-field">
							<label htmlFor={startId}>{tr("Start")}</label>
							<input
								ref={startRef}
								id={startId}
								name="quietHoursStart"
								type="time"
								required
								disabled={saving}
								value={start}
								onChange={(event) => {
									setStart(event.currentTarget.value);
									setError("");
									setNotice("");
								}}
							/>
						</div>
						<div className="quiet-hours-field">
							<label htmlFor={endId}>{tr("End")}</label>
							<input
								ref={endRef}
								id={endId}
								name="quietHoursEnd"
								type="time"
								required
								disabled={saving}
								value={end}
								onChange={(event) => {
									setEnd(event.currentTarget.value);
									setError("");
									setNotice("");
								}}
							/>
						</div>
						<button type="submit" className="ghost small" disabled={saving || !dirty}>
							{tr("Save")}
						</button>
					</div>
				</form>
			) : null}
			<p className="hint">
				{effectiveZone
					? tr(
							"During quiet hours ({timezone}), phone alerts, including approval requests, wait until quiet hours end. Items still appear in Needs you right away.",
							{ timezone: effectiveZone },
						)
					: tr(
							"During quiet hours, phone alerts, including approval requests, wait until quiet hours end. Items still appear in Needs you right away.",
						)}
			</p>
			{notice ? (
				<p className="quiet" role="status">
					{notice}
				</p>
			) : null}
			{error ? <Alert message={error} live /> : null}
		</div>
	);
}

/** Show the General "Connect an AI account" banner only once available models loaded without error and none exist. */
export function showConnectAiAccountBanner(
	groups: readonly ModelGroup[] | undefined,
	error: string | undefined,
): boolean {
	return !error && groups !== undefined && groups.length === 0;
}

/** General: labelled groups of rows (Grok Bot S12–S13, revised 2026-12-02) — Appearance, Bots, On your phone, About, Account. */
export function GeneralPage({
	onUnauthorized,
	onTimezoneSaved,
	pushStatus,
	onPushStatus,
	pushState,
	initialModelGroups,
	initialModelsError,
	onSignOutEverywhere,
}: {
	onUnauthorized: () => void;
	/** Ends every session of the owner (this browser and all others) and shows the signed-out screen. */
	onSignOutEverywhere: () => Promise<string | undefined>;
	onTimezoneSaved?: (timezone: string) => void;
	/** This device's push status (App.tsx reads it once); undefined while unknown. */
	pushStatus?: PushStatus;
	onPushStatus?: (next: PushStatus) => void;
	/** Drawn instead of the browser's own reading (the server render in the tests; the page never sets it). */
	pushState?: { iosInstall: boolean; secure: boolean };
	/** Drawn instead of loading available models (for server renders in tests). */
	initialModelGroups?: ModelGroup[];
	/** Drawn instead of a models load error (for server renders in tests). */
	initialModelsError?: string;
}) {
	const zone = useLoad<TimezoneInfo>(api.timezone, onUnauthorized);
	const server = useLoad(api.server, onUnauthorized);
	const available = useLoad(async () => (await api.availableModels()).groups, onUnauthorized);
	const data = zone.data;
	const noAiAccount = showConnectAiAccountBanner(
		available.data ?? initialModelGroups,
		available.error ?? initialModelsError,
	);
	return (
		<>
			{noAiAccount ? (
				<div className="alert warn-tone" role="status">
					<span className="alert-icon" aria-hidden="true">
						<Icon name="alert" />
					</span>
					<div className="alert-body">
						<p>{tr("No AI account is connected yet.")}</p>
						<div className="alert-actions">
							<a href={formatPlace({ page: "models" })}>{tr("Connect an AI account")}</a>
						</div>
					</div>
				</div>
			) : null}
			<SettingGroup id="appearance" title={tr("Appearance")}>
				<AppearanceRows />
				<SendKeyRow />
				<VoiceSettingsRows onUnauthorized={onUnauthorized} />
			</SettingGroup>
			<SettingGroup id="bots" title={tr("Bots")}>
				<SettingRow label={tr("Timezone")}>
					{zone.error ? (
						<Alert message={tr("Couldn't load the time zone.")} details={zone.error} />
					) : null}
					{!data && !zone.error ? <div className="skeleton line" /> : null}
					{data ? (
						<TimeZonePicker
							zone={data.timezone}
							autoDetected={data.autoDetected}
							detected={data.detected}
							onSaved={(saved) => {
								onTimezoneSaved?.(saved.timezone);
								zone.reload();
							}}
							onUnauthorized={onUnauthorized}
						/>
					) : null}
				</SettingRow>
				<LocationRow onUnauthorized={onUnauthorized} />
				<PauseAllRoutinesRow onUnauthorized={onUnauthorized} />
				<ImportMemoryRows onUnauthorized={onUnauthorized} />
			</SettingGroup>
			<SettingGroup id="phone" title={tr("On your phone")}>
				<NotificationsRow status={pushStatus} onChange={onPushStatus} forceState={pushState} />
				<QuietHoursRow timezone={data?.timezone} onUnauthorized={onUnauthorized} />
			</SettingGroup>
			<SettingGroup id="about" title={tr("About")}>
				<SettingRow label={tr("Your data stays on this computer.")} />
				<SettingRow label={tr("Version")}>
					<span className="setting-value">{server.data?.version ?? buildVersion}</span>
				</SettingRow>
			</SettingGroup>
			<AccountGroup
				onSignOutEverywhere={onSignOutEverywhere}
				onUnauthorized={onUnauthorized}
				externalUrl={server.data?.externalUrl}
			/>
		</>
	);
}

/** A table of usage rows: name, tokens, calls and what it cost. */
function UsageTable(props: {
	caption: string;
	nameHeader: string;
	rows: {
		key: string;
		name: string;
		paidWith?: string;
		tokens: number;
		calls: number;
		cost: string;
	}[];
}) {
	const withPaid = props.rows.some((row) => row.paidWith !== undefined);
	return (
		<div className="table-wrap">
			<table>
				<caption>{props.caption}</caption>
				<thead>
					<tr>
						<th>{props.nameHeader}</th>
						{withPaid ? <th>{tr("Paid with")}</th> : null}
						<th>{tr("Tokens")}</th>
						<th>{tr("Calls")}</th>
						<th>{tr("Cost")}</th>
					</tr>
				</thead>
				<tbody>
					{props.rows.map((row) => (
						<tr key={row.key}>
							<td>{row.name}</td>
							{withPaid ? <td>{row.paidWith}</td> : null}
							<td>{formatTokens(row.tokens)}</td>
							<td>{row.calls}</td>
							<td>{row.cost}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/**
 * The Usage page for a loaded week (Grok Bot S24–S25 "Usage & Billing"): this week's spend with its date range and a bar
 * per day, by bot, by provider and model, the subscriptions (their plan sets their limits), then the monthly spend limit.
 */
export function UsageView(props: {
	report: UsageReport;
	bots: BotInfo[];
	/** Connected providers (GET /api/settings/subscriptions); the subscription ones get a line each. */
	providers?: ProviderRow[];
	refresh?: ReactNode;
	onWeek?: (from: string) => void;
	/** The limit form (drawn below the limit's words; absent in a server render). */
	limitControl?: ReactNode;
}) {
	const { report, bots, refresh, onWeek } = props;
	const [split, setSplit] = useState<"source" | "bot">("source");
	const names: Record<string, string> = Object.create(null);
	for (const bot of bots) names[bot.slug] = displayName(bot);
	const nameOf = (slug: string) =>
		names[slug] ??
		report.names[slug] ??
		(slug === "" ? tr("Not a bot") : tr("{name} (deleted)", { name: slug }));
	const used = new Map(report.byBot.map((row) => [row.slug, row]));
	const botRows = [
		...navBots(bots).map((bot) => bot.slug),
		...report.byBot.map((row) => row.slug).filter((slug) => !(slug in names)),
	].map((slug) => {
		const row = used.get(slug);
		return {
			key: slug,
			name: nameOf(slug),
			tokens: row?.tokens ?? 0,
			calls: row?.calls ?? 0,
			cost: row ? dollars(row.cost) : dollars(0),
		};
	});
	const modelRows = report.byModel.map((row) => ({
		key: `${row.provider}/${row.model}/${row.billing}`,
		name: `${row.provider}/${row.model}`,
		paidWith: row.billing === "plan" ? tr("Subscription") : tr("API key"),
		tokens: row.tokens,
		calls: row.calls,
		cost: costCell(row),
	}));
	const subscriptions = (props.providers ?? []).filter(
		(row) => row.kind === "subscription" && row.connected,
	);
	const planIds = new Set([
		...subscriptions.map((row) => row.id),
		...report.plans.map((row) => row.provider),
	]);
	const { limit } = report;
	// No calls: the chart would be an empty 250px block, so one quiet line stands in until there is data.
	const empty = report.total.calls === 0;
	const thisWeek = report.from <= report.today && report.today <= report.to;
	return (
		<>
			<Card id="usage-plans" title={tr("Subscriptions")}>
				{planIds.size === 0 ? (
					<p className="quiet">
						{tr(
							"No subscription is connected. Calls through an API key are counted in dollars below.",
						)}
					</p>
				) : (
					<ul className="usage-plans">
						{[...planIds].map((id) => {
							const label = subscriptions.find((row) => row.id === id)?.label ?? id;
							const plan = report.plans.find((row) => row.provider === id);
							const period =
								report.from <= report.today && report.today <= report.to
									? tr("This week")
									: weekRange(report.from, report.to);
							const calls = plan?.calls ?? 0;
							return (
								<li key={id}>
									<span className="setting-label">{label}</span>
									<span className="setting-value">
										{`${period}: ${tr("{count} tokens", { count: formatTokens(plan?.tokens ?? 0) })} · ${trPlural(calls, "{n} request", "{n} requests")}`}
									</span>
									<span className="setting-value">
										{tr(
											"Included in your plan, which sets its own limits. The monthly spend limit doesn't stop it.",
										)}
									</span>
								</li>
							);
						})}
					</ul>
				)}
			</Card>
			<Card id="usage-limit" title={tr("Monthly spend limit")}>
				<p className="setting-value">
					{limit.monthlyUsd === null
						? tr("For API keys only. Spent this month: {spent}. No limit is set.", {
								spent: dollars(limit.spent),
							})
						: tr(
								"For API keys only. Spent this month: {spent} of {limit}. Starts again on {date}.",
								{
									spent: dollars(limit.spent),
									limit: dollars(limit.monthlyUsd),
									date: longDay(limit.resetsOn),
								},
							)}
				</p>
				{limit.reached ? (
					<p className="limit-reached" role="status">
						{tr(
							"Limit reached. Bots that use an API key don't start new work until {date}. A running reply finishes its current step, then stops.",
							{ date: longDay(limit.resetsOn) },
						)}
					</p>
				) : limit.warned && limit.monthlyUsd !== null ? (
					<p className="limit-warning" role="status">
						{tr("Warning: You have used 80% of this month's limit ({spent} of {limit}).", {
							spent: dollars(limit.spent),
							limit: dollars(limit.monthlyUsd),
						})}
					</p>
				) : null}
				{props.limitControl}
			</Card>
			<Card id="usage-week" title={tr("This week")} extra={refresh}>
				<div className="usage-head">
					<p className="usage-total">
						<span className="usage-amount">
							{metricWords(report.total[usageMetric(report.total)], usageMetric(report.total))}
						</span>
						<span className="setting-value">{weekRange(report.from, report.to)}</span>
					</p>
					{onWeek ? (
						<div className="usage-weeks">
							<button
								type="button"
								className="ghost small"
								onClick={() => onWeek(shiftDay(report.from, -7))}
							>
								{tr("Previous week")}
							</button>
							<button
								type="button"
								className="ghost small"
								disabled={thisWeek || report.from > report.today}
								onClick={() => onWeek(shiftDay(report.from, 7))}
							>
								{tr("Next week")}
							</button>
						</div>
					) : null}
				</div>
				{empty ? null : (
					<>
						<div className="usage-toggle">
							{(["source", "bot"] as const).map((value) => (
								<button
									type="button"
									key={value}
									aria-pressed={split === value}
									onClick={() => setSplit(value)}
								>
									{value === "source" ? tr("By source") : tr("By bot")}
								</button>
							))}
						</div>
						<UsageCharts report={report} nameOf={nameOf} split={split} />
					</>
				)}
				<p className="hint">
					{tr("Reported API key spend: {cost}.", { cost: dollars(report.apiCost) })}
				</p>
				{report.total.costKnown ? null : (
					<p className="hint">
						{tr("Some models don't report a price: their tokens are counted, not dollars.")}
					</p>
				)}
				{empty ? <p className="quiet">{tr("No usage this week.")}</p> : null}
			</Card>
			<details id="usage-details" className="notify-details usage-details">
				<summary>{tr("Details by bot and model")}</summary>
				<div className="usage-details-body">
					<Card id="usage-by-bot" title={tr("By bot")}>
						{botRows.length === 0 ? (
							<p className="quiet">{tr("No bots yet.")}</p>
						) : (
							<UsageTable caption={tr("Used by each bot")} nameHeader={tr("Bot")} rows={botRows} />
						)}
						<p className="hint">
							{tr("Each bot counts what it used, in its own chat, its routines and group chats.")}
						</p>
					</Card>
					<Card id="usage-by-model" title={tr("By provider and model")}>
						{modelRows.length === 0 ? (
							<p className="quiet">{tr("No model was used this week.")}</p>
						) : (
							<UsageTable
								caption={tr("Used by each model")}
								nameHeader={tr("Model")}
								rows={modelRows}
							/>
						)}
					</Card>
				</div>
			</details>
		</>
	);
}

/** Off / an amount in dollars (Grok Bot "On-demand monthly limit"; pi-bot's choice D3: reaching it stops new work). */
export function SpendLimitForm(props: {
	limit: SpendLimitInfo;
	onSaved: () => void;
	onUnauthorized: () => void;
}) {
	return (
		<DollarLimitForm
			legend={tr("Monthly spend limit")}
			radioName="spend-limit"
			currentUsd={props.limit.monthlyUsd}
			onSave={(value) => api.setSpendLimit(value)}
			onSaved={props.onSaved}
			onUnauthorized={props.onUnauthorized}
		/>
	);
}

/** Settings › Usage: the week's report (GET /api/usage/report), the subscriptions, the limit form. */
export function UsagePage(props: { bots: BotInfo[] | undefined; onUnauthorized: () => void }) {
	const { bots, onUnauthorized } = props;
	const [from, setFrom] = useState<string | undefined>();
	const state = useLoad<UsageReport>(() => api.usageReport(from), onUnauthorized);
	const providers = useLoad(api.subscriptions, onUnauthorized);
	const report = state.data;
	return (
		<>
			{state.error ? (
				<Alert message={tr("Couldn't load the usage.")} details={state.error} />
			) : null}
			{(!report || !bots) && !state.error ? <div className="skeleton line" /> : null}
			{report && bots ? (
				<UsageView
					report={report}
					bots={bots}
					providers={providers.data?.providers}
					refresh={<Refresh state={state} />}
					onWeek={(next) => {
						setFrom(next);
						state.reload();
					}}
					limitControl={
						<SpendLimitForm
							key={`${report.limit.monthlyUsd}`}
							limit={report.limit}
							onSaved={state.reload}
							onUnauthorized={onUnauthorized}
						/>
					}
				/>
			) : null}
		</>
	);
}
