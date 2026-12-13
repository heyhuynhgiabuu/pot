// Settings › Permissions (docs/settings-design.md, M3b): Waiting now, Approvals mode menu, the Computer rule, Always ask / Allow without asking rules,
// App permissions link, collapsible How it works, and a folded decision log.
import { useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { AutonomyDial } from "./AutonomyDial.tsx";
import {
	type ApprovalInfo,
	type ApprovalMode,
	api,
	type BotInfo,
	type PermissionsInfo,
	UnauthorizedError,
} from "./api.ts";
import { canAllowHostInChat, cardKey } from "./approvals.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { OptionMenu } from "./OptionMenu.tsx";
import { useLoad } from "./Panels.tsx";
import { PermissionControl } from "./PermissionControl.tsx";
import { PermissionRules } from "./PermissionRules.tsx";
import {
	ALLOW_ALL_RULES_NOTICE,
	APPROVAL_CHOICES,
	APPROVAL_DESCRIPTIONS,
	COMPUTER_INTERPLAY,
	cardTime,
	fullDate,
	historyStatusWords,
	NO_REQUESTS,
	PERMISSION_RULES,
	requestLine,
	statusWords,
	whenWords,
} from "./permission-words.ts";
import { SettingGroup } from "./SettingRows.tsx";
import { formatPlace, navBots } from "./settings.ts";

/** When a card happened: relative words, the full date in the tooltip and the machine-readable one in `datetime`. */
function When({ card }: { card: ApprovalInfo }) {
	const at = cardTime(card);
	return (
		<time className="perm-when" dateTime={new Date(at).toISOString()} title={fullDate(at)}>
			{whenWords(at, Date.now())}
		</time>
	);
}

/** The cards waiting, each with Allow once / Deny; an answered card shows the status the server returned. */
function Waiting(props: {
	names: Record<string, string>;
	onUnauthorized: () => void;
	onDecided: () => void;
	version: number;
}) {
	const { names, onUnauthorized, onDecided, version } = props;
	const state = useLoad<ApprovalInfo[]>(api.pendingApprovals, onUnauthorized);
	const { reload } = state;
	const first = useRef(true);
	// `version` says an answer was given (here or in a chat): read the waiting list again, so a card answered elsewhere
	// does not keep its buttons on this page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the trigger
	useEffect(() => {
		if (first.current) first.current = false;
		else reload();
	}, [version]);
	// Approval ids are unique per conversation, not globally, so every key here is `conversation:id` (the pending list
	// spans conversations; `a1` names a different card in each).
	const key = (card: ApprovalInfo): string => `${card.conversation}:${card.id}`;
	const [answered, setAnswered] = useState<Record<string, ApprovalInfo>>({});
	const [failed, setFailed] = useState<Record<string, string>>({});
	const inFlight = useRef(new Set<string>());
	const [, setBusyTick] = useState(0);

	const decide = async (
		card: ApprovalInfo,
		decision: "allow" | "deny",
		scope?: "once" | "chat",
	): Promise<void> => {
		const id = key(card);
		if (inFlight.current.has(id)) return;
		inFlight.current.add(id);
		setBusyTick((n) => n + 1);
		try {
			const result = await api.decideApproval(
				card.bot,
				card.conversation,
				card.id,
				decision,
				scope,
			);
			setAnswered((prev) => ({ ...prev, [id]: result }));
			setFailed(({ [id]: _gone, ...rest }) => rest);
			onDecided();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else
				setFailed((prev) => ({
					...prev,
					[id]: cause instanceof Error ? cause.message : String(cause),
				}));
		} finally {
			inFlight.current.delete(id);
			setBusyTick((n) => n + 1);
		}
	};

	// No card while loading or empty: an empty "Waiting now" would push the real settings down for nothing.
	if (!state.error && !(state.data && state.data.length > 0)) return null;
	return (
		<SettingGroup id="perm-waiting" title={tr("Waiting now")}>
			{state.error ? (
				<Alert message={state.error} action={{ label: tr("Retry"), onClick: state.reload }} />
			) : null}
			{state.data && state.data.length > 0 ? (
				<ul className="perm-list">
					{state.data.map((listed) => {
						const id = key(listed);
						const card = answered[id] ?? listed;
						const busy = inFlight.current.has(id);
						const problem = failed[id];
						return (
							<li key={id} className="perm-row">
								<div className="perm-main">
									<span className="perm-bot">{names[card.bot] ?? card.bot}</span>
									<code className="perm-request">{requestLine(card)}</code>
									{card.rule ? (
										<p className="hint">
											{card.rule.kind === "matched"
												? tr('Matches your rule: "{text}"', { text: card.rule.text })
												: tr("Couldn't check your rules, so this asks first.")}
										</p>
									) : null}
								</div>
								{card.status === "pending" ? (
									<div className="perm-actions">
										<button
											type="button"
											className="primary small"
											disabled={busy}
											onClick={() => void decide(card, "allow")}
										>
											{tr("Allow once")}
										</button>
										{canAllowHostInChat(card) ? (
											<button
												type="button"
												className="ghost small"
												disabled={busy}
												onClick={() => void decide(card, "allow", "chat")}
											>
												{tr("Allow {host} in this chat", { host: card.host })}
											</button>
										) : null}
										<button
											type="button"
											className="ghost small"
											disabled={busy}
											onClick={() => void decide(card, "deny")}
										>
											{tr("Deny")}
										</button>
									</div>
								) : (
									<span className={`perm-status ${card.status}`} role="status">
										{statusWords(card.status)}
									</span>
								)}
								{problem ? (
									<div className="perm-problem">
										<Alert message={problem} live />
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}
		</SettingGroup>
	);
}

/** Number of decision-log entries shown per page inside Settings › Permissions › History. */
export const HISTORY_PAGE_SIZE = 10;

/** One bot's decision log, newest first, client-paginated. Keyed by the bot, so a new pick starts a new load. */
function Log(props: { slug: string; name: string; version: number; onUnauthorized: () => void }) {
	const { slug, name, version, onUnauthorized } = props;
	const state = useLoad<ApprovalInfo[]>(() => api.approvalLog(slug), onUnauthorized);
	const { reload } = state;
	const first = useRef(true);
	const listRef = useRef<HTMLUListElement>(null);
	const [page, setPage] = useState(1);
	const [pageTurn, setPageTurn] = useState(0);
	const [expandedKey, setExpandedKey] = useState<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `version` only says "an answer was given: read the log again"
	useEffect(() => {
		if (first.current) first.current = false;
		else reload();
	}, [version]);
	const items = state.data ?? [];
	const totalPages = Math.max(1, Math.ceil(items.length / HISTORY_PAGE_SIZE));
	useEffect(() => {
		if (page > totalPages) setPage(totalPages);
	}, [page, totalPages]);
	useEffect(() => {
		if (pageTurn === 0) return;
		listRef.current?.focus({ preventScroll: true });
		listRef.current?.scrollIntoView({ block: "nearest" });
	}, [pageTurn]);
	if (state.error)
		return <Alert message={state.error} action={{ label: tr("Retry"), onClick: reload }} />;
	if (!state.data) return <div className="skeleton line perm-skeleton" />;
	if (state.data.length === 0) return <p className="quiet">{tr(NO_REQUESTS)}</p>;
	const safePage = Math.min(page, totalPages);
	const start = (safePage - 1) * HISTORY_PAGE_SIZE;
	const pageItems = state.data.slice(start, start + HISTORY_PAGE_SIZE);
	const goToPage = (nextPage: number): void => {
		setPage(nextPage);
		setExpandedKey(null);
		setPageTurn((n) => n + 1);
	};
	return (
		<>
			<ul
				ref={listRef}
				tabIndex={-1}
				className="perm-list"
				aria-label={tr("Requests from {name}, newest first", { name })}
			>
				{pageItems.map((card) => {
					const rowKey = cardKey(card);
					const expanded = expandedKey === rowKey;
					return (
						<li key={cardKey(card)} className="perm-row">
							<div className="perm-main">
								<span className="perm-bot">{name}</span>
								<button
									type="button"
									className="perm-request-toggle"
									aria-expanded={expanded}
									onClick={() => setExpandedKey(expanded ? null : rowKey)}
								>
									<code className={expanded ? "perm-request expanded" : "perm-request clamped"}>
										{requestLine(card)}
									</code>
								</button>
							</div>
							<span className={`perm-status ${card.status}`}>{historyStatusWords(card)}</span>
							<When card={card} />
						</li>
					);
				})}
			</ul>
			{totalPages > 1 ? (
				<nav className="perm-pager" aria-label={tr("History pages")}>
					<button
						type="button"
						className="perm-btn perm-page-btn"
						disabled={safePage <= 1}
						onClick={() => goToPage(safePage - 1)}
					>
						{tr("Previous page")}
					</button>
					<span className="perm-page-status" aria-live="polite">
						{tr("Page {page} of {total}", { page: safePage, total: totalPages })}
					</span>
					<button
						type="button"
						className="perm-btn perm-page-btn"
						disabled={safePage >= totalPages}
						onClick={() => goToPage(safePage + 1)}
					>
						{tr("Next page")}
					</button>
				</nav>
			) : null}
		</>
	);
}

/**
 * Permissions. The history is one bot at a time, picked in a menu button (the main bot first, as in the nav): the log
 * route is per bot, and one list of every bot would need a request per bot and a merge of up to 200 cards each.
 */
export function PermissionsPage(props: {
	bots: BotInfo[] | undefined;
	onUnauthorized: () => void;
	onConnectApps?: () => void;
	initialPermissions?: PermissionsInfo;
	defaultModeMenuOpen?: boolean;
	defaultHistoryOpen?: boolean;
}) {
	const { bots, onUnauthorized } = props;
	const modeHintId = useId();
	const botLabelId = useId();
	const permState = useLoad(api.permissions, onUnauthorized);
	const [savedMode, setSavedMode] = useState<PermissionsInfo>();
	const [modeSaving, setModeSaving] = useState(false);
	const [modeError, setModeError] = useState<string>();
	const modeLocked = useRef(false);
	const permValue = savedMode ?? permState.data ?? props.initialPermissions;

	const saveMode = async (mode: ApprovalMode): Promise<void> => {
		if (modeLocked.current || mode === permValue?.mode) return;
		modeLocked.current = true;
		setModeSaving(true);
		setModeError(undefined);
		try {
			setSavedMode(await api.setPermissions({ mode }));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setModeError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			modeLocked.current = false;
			setModeSaving(false);
		}
	};

	const [picked, setPicked] = useState<string | undefined>();
	const [historyOpen, setHistoryOpen] = useState(Boolean(props.defaultHistoryOpen));
	const [ruleOpen, setRuleOpen] = useState(true);
	const [version, setVersion] = useState(0);
	// The dial saved: the menus under More options read their own copy, so they start again from the saved values.
	const [dialSaves, setDialSaves] = useState(0);
	const ordered = bots ? navBots(bots) : [];
	const names = Object.fromEntries((bots ?? []).map((bot) => [bot.slug, displayName(bot)]));
	const slug = ordered.find((bot) => bot.slug === picked)?.slug ?? ordered[0]?.slug;
	const link = slug ? formatPlace({ page: "bot", slug }) : undefined;
	return (
		<>
			<Waiting
				names={names}
				onUnauthorized={onUnauthorized}
				onDecided={() => setVersion((n) => n + 1)}
				version={version}
			/>
			<AutonomyDial
				permissions={permValue}
				bots={bots}
				onUnauthorized={onUnauthorized}
				onSaved={(saved) => {
					setSavedMode(saved);
					setDialSaves((n) => n + 1);
				}}
			/>
			<details id="perm-more" className="perm-how perm-more">
				<summary>{tr("More options")}</summary>
				<div key={dialSaves} className="perm-more-body">
					<section className="setting-group" aria-labelledby="perm-approvals-title">
						<div className="setting-card">
							<div className="setting-row perm-card-row">
								<div className="bot-connector-info perm-card-copy">
									<h2 id="perm-approvals-title" className="perm-card-title">
										{tr("Approvals")}
									</h2>
									<p className="hint" id={modeHintId}>
										{tr(
											"Your bots check each action against your rules and ask when one needs your OK",
										)}
									</p>
								</div>
								<div className="setting-control">
									<OptionMenu
										label={tr("Approvals mode")}
										labelledBy="perm-approvals-title"
										describedBy={modeHintId}
										options={APPROVAL_CHOICES.map((c) => ({ ...c, label: tr(c.label) }))}
										value={permValue?.mode}
										disabled={!permValue || modeSaving}
										busy={modeSaving}
										defaultOpen={props.defaultModeMenuOpen}
										onSelect={(next) => void saveMode(next)}
									/>
								</div>
							</div>
							{permState.error ? (
								<Alert
									message={permState.error}
									action={{ label: tr("Retry"), onClick: permState.reload }}
								/>
							) : null}
							{modeError ? <Alert message={modeError} live /> : null}
						</div>
						{permValue ? (
							<p className="hint perm-mode-hint">{tr(APPROVAL_DESCRIPTIONS[permValue.mode])}</p>
						) : null}
					</section>
					{permValue?.mode === "allow-all" ? (
						<Alert tone="warn" message={tr(ALLOW_ALL_RULES_NOTICE)} />
					) : null}
					<SettingGroup id="perm-computer" title={tr("Commands and files")}>
						<PermissionControl
							field="computer"
							label={tr("Run commands and change files")}
							hint={tr("What a bot may run on its own computer (reading files never asks)")}
							onUnauthorized={onUnauthorized}
							initial={props.initialPermissions}
							onSaved={setSavedMode}
						/>
						<p className="hint perm-hint">{tr(COMPUTER_INTERPLAY)}</p>
					</SettingGroup>
					<PermissionRules
						onUnauthorized={onUnauthorized}
						initial={props.initialPermissions}
						onSaved={setSavedMode}
					/>
					<section className="setting-group" aria-labelledby="perm-apps-title">
						<div className="setting-card">
							<div className="setting-row perm-card-row">
								<div className="bot-connector-info perm-card-copy">
									<h2 id="perm-apps-title" className="perm-card-title">
										{tr("App permissions")}
									</h2>
									<p className="hint">
										{tr("Your bots follow the approval settings you choose for each app's tools")}
									</p>
								</div>
								<div className="setting-control">
									<button
										type="button"
										className="perm-btn"
										disabled={!props.onConnectApps}
										onClick={props.onConnectApps}
									>
										{tr("Open apps")}
									</button>
								</div>
							</div>
						</div>
					</section>
				</div>
			</details>
			<details
				id="perm-history"
				className="perm-how"
				open={historyOpen}
				onToggle={(e) => setHistoryOpen(e.currentTarget.open)}
			>
				<summary>{tr("History")}</summary>
				{historyOpen ? (
					<div className="setting-card perm-how-body">
						{!bots ? <div className="skeleton line perm-skeleton" /> : null}
						{bots && slug ? (
							<>
								<div className="perm-pick">
									<span id={botLabelId}>{tr("Bot")}</span>
									<OptionMenu
										label={tr("History bot")}
										labelledBy={botLabelId}
										options={ordered.map((bot) => ({ value: bot.slug, label: displayName(bot) }))}
										value={slug}
										align="left"
										onSelect={(next) => setPicked(next)}
									/>
								</div>
								<Log
									key={slug}
									slug={slug}
									name={names[slug] ?? slug}
									version={version}
									onUnauthorized={onUnauthorized}
								/>
							</>
						) : null}
						{bots && !slug ? <p className="quiet">{tr(NO_REQUESTS)}</p> : null}
					</div>
				) : null}
			</details>
			<details
				id="perm-rule"
				className="perm-how"
				open={ruleOpen}
				onToggle={(e) => setRuleOpen(e.currentTarget.open)}
			>
				<summary>{tr("How it works")}</summary>
				<div className="setting-card perm-how-body">
					<ul className="perm-rules">
						{PERMISSION_RULES.map((line) => (
							<li key={line}>{tr(line)}</li>
						))}
					</ul>
					<p className="hint perm-hint">
						{tr(
							"Which websites a bot's scripts and commands may reach is set on its Websites page",
						)}
						{link && slug ? (
							<>
								{" "}
								({tr("for example")} <a href={link}>{names[slug] ?? slug}</a>)
							</>
						) : null}
						.
					</p>
				</div>
			</details>
		</>
	);
}
