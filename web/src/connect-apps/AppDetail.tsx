// Catalog app detail view and header state helper.
import { useEffect, useRef, useState } from "react";
import { isBareHost } from "../../../src/shared/connector-presets.ts";
import { Alert } from "../Alert.tsx";
import {
	type BotConnectorPatch,
	type BotInfo,
	type ConnectorPresetInfo,
	type ConnectorStatusInfo,
	UnauthorizedError,
} from "../api.ts";
import { displayName } from "../avatar.ts";
import { Switch } from "../BotConnectors.tsx";
import { ServerIcon } from "../ConnectedIcons.tsx";
import {
	accountLabel,
	type ConnectorCatalog,
	checkKey,
	connectorAccount,
	DEFAULT_ACCOUNT,
	disconnectQuestion,
	failureText,
	formatToolCount,
	isPresetAccountConnected,
	type PresetAttempt,
	type PresetView,
	presetNote,
	presetProblem,
	presetView,
	type ServerCheck,
	switchServerAccount,
	toConnectorPatches,
	toggleServerConnector,
	toolGroups,
} from "../connectors.ts";
import { tr } from "../i18n.ts";
import { setAppToolGroupMode, setAppToolMode } from "../permission-modes.ts";
import { navBots } from "../settings.ts";
import { ToolPermissionsGroups } from "../ToolPermissions.tsx";
import { humanizeToolName } from "../tool-labels.ts";
import { Accounts } from "./ServerDetail.tsx";
import { type HeadingRef, InfoRow, InformationCard } from "./shared.tsx";
import { useFocusAfterCommit } from "./useFocusAfterCommit.ts";

/** A switch without "On"/"Off" text for the app pages (owner 2026-11-24). */
function AppSwitch(props: Omit<Parameters<typeof Switch>[0], "words">) {
	return <Switch {...props} words={false} />;
}

/**
 * What a Google app's page needs beyond the catalog (docs/google-design.md D2/D3/D4, §4, §5, §9; M10 Google slice C): the
 * setup page instead of Connect until a client is saved, the app's "last worked", the one way out of a service Google turned
 * off, and the Sheets page's hint about Drive. Absent for Todoist, Notion and Linear.
 */
export type AppGoogle = {
	/** No client is saved yet: the page's one button is "Set up Google first" and opens the setup page (D2, §5). */
	setupFirst?: true;
	onOpenSetup: () => void;
	/** "Last worked …" from the check's own app step (§5). */
	lastWorked?: string;
	/** A Google service that is off for the owner's project: its words and Google's own activation URL (§5). */
	activation?: { text: string; url: string };
	/** The Sheets page suggests connecting Drive too (§9: its read tools need a spreadsheet id, and Drive finds one). */
	suggestDrive?: boolean;
};

/**
 * One catalog app's page: its mark, name and one line, its state, the one button (Connect, Reconnect or Disconnect — the
 * last behind a plain question), Accounts (default plus any additional accounts), Tool permissions (when connected; Read
 * tools preview before connecting), Information, and the honest note about what the connection can do.
 */
export function AppDetail(
	props: {
		preset: ConnectorPresetInfo;
		view: PresetView;
		/** Active OAuth account id being viewed/configured (default `"default"`). */
		account?: string;
		/** Known account ids for this app (connected accounts + any newly added in this session). */
		accounts?: readonly string[];
		onPickAccount?: (account: string) => void;
		onAddAccount?: (account: string) => void;
		/** Already-loaded tool catalog, when available (omitted when not loaded yet). */
		catalog?: ConnectorCatalog;
		/** Live tool catalog load state while `catalog` is absent on a connected app. */
		toolsState?: "loading" | "needs-credential" | "unavailable";
		/** Optional failure sentence when `toolsState === "unavailable"`. */
		toolsError?: string;
		/** The bot whose chat was open as the dialog opened; absent shows a bot picker defaulting to the primary bot. */
		openBot?: BotInfo;
		/** All bots, used for the bot picker when `openBot` is absent. */
		bots?: readonly BotInfo[];
		/** Commits an optimistic connector change for a bot via `PATCH /api/bots/:slug`. */
		onCommitConnectors?: (params: {
			slug: string;
			current: readonly BotConnectorPatch[];
			build: (current: readonly BotConnectorPatch[]) => BotConnectorPatch[];
			applyOptimistic: (next: BotConnectorPatch[]) => void;
			rollback: () => void;
		}) => Promise<{ ok: true } | { ok: false; error?: string }>;
		/** Initial group expansion state (collapsed by default for both Reads and Writes). */
		initialOpenGroups?: { read?: boolean; write?: boolean };
		/** Resolves true when the tab is on its way to the app's sign-in page: the button then stays busy. */
		onConnect: () => Promise<boolean | undefined>;
		onDisconnect: () => Promise<void>;
		onUnauthorized: () => void;
		onOpenSecureAccess?: () => void;
		/** Google only: the setup page, "last worked", a service that is off, the Sheets hint (§4–§5, §9). */
		google?: AppGoogle;
	} & HeadingRef,
) {
	const {
		preset,
		view,
		account = DEFAULT_ACCOUNT,
		accounts,
		onPickAccount,
		onAddAccount,
		catalog,
		toolsState,
		toolsError,
		openBot,
		bots,
		onCommitConnectors,
		initialOpenGroups,
		onConnect,
		onDisconnect,
		onUnauthorized,
		onOpenSecureAccess,
		google,
		headingRef,
	} = props;
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	const [pickedSlug, setPickedSlug] = useState<string | undefined>();
	const [optimistic, setOptimistic] = useState<
		{ slug: string; connectors: BotConnectorPatch[] } | undefined
	>();
	const [saving, setSaving] = useState(false);
	const [permError, setPermError] = useState<string | undefined>();
	const saveLocked = useRef(false);
	const cancelButton = useRef<HTMLButtonElement>(null);
	const actionButton = useRef<HTMLButtonElement>(null);
	const focusAfterCommit = useFocusAfterCommit();
	useEffect(() => {
		if (confirming) cancelButton.current?.focus();
	}, [confirming]);
	/** Leave the question: the focus goes back to the button that asked. */
	const closeQuestion = (): void => {
		setConfirming(false);
		focusAfterCommit(() => actionButton.current);
	};
	const run = async (work: () => Promise<unknown>): Promise<void> => {
		setBusy(true);
		setProblem(undefined);
		try {
			// A sign-in page is coming: stay busy, so a second click cannot start a second attempt.
			if ((await work()) === true) return;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setProblem(failureText(cause).message);
		}
		setBusy(false);
		closeQuestion();
	};
	const confirmingNow = view.action === "Disconnect" && confirming;
	const accountConnected =
		isPresetAccountConnected(preset, account) && preset.state !== "unavailable";
	const accountList =
		accounts && accounts.length > 0
			? accounts.includes(account)
				? accounts
				: [...accounts, account]
			: [account];
	const reads = preset.readTools ?? [];
	const orderedBots = openBot === undefined && bots ? navBots(bots) : [];
	const defaultBot = orderedBots.find((one) => one.primary) ?? orderedBots[0];
	const activeBot =
		openBot ??
		(pickedSlug !== undefined
			? (orderedBots.find((one) => one.slug === pickedSlug) ?? defaultBot)
			: defaultBot);
	const serverName = `app-${preset.id}`;
	const currentConnectors = activeBot ? toConnectorPatches(activeBot.connectors) : [];
	const shownConnectors =
		activeBot && optimistic?.slug === activeBot.slug ? optimistic.connectors : currentConnectors;
	const entry = shownConnectors.find((one) => one.server === serverName);
	const entryAccount = entry !== undefined ? connectorAccount(entry) : undefined;
	const onOtherAccount = entryAccount !== undefined && entryAccount !== account;
	const appEnabled = entry !== undefined && !onOtherAccount;
	const activeBotName = activeBot ? displayName(activeBot) : "";
	const groups = catalog
		? toolGroups(catalog).filter((group) => group.id === "read" || preset.allowWrite)
		: [];
	const runPermChange = async (
		build: (current: readonly BotConnectorPatch[]) => BotConnectorPatch[],
	): Promise<void> => {
		if (saveLocked.current || activeBot === undefined || onCommitConnectors === undefined) return;
		saveLocked.current = true;
		setSaving(true);
		setPermError(undefined);
		try {
			const res = await onCommitConnectors({
				slug: activeBot.slug,
				current: currentConnectors,
				build,
				applyOptimistic: (next) => setOptimistic({ slug: activeBot.slug, connectors: next }),
				rollback: () => setOptimistic(undefined),
			});
			if (res.ok) setOptimistic(undefined);
			else if (res.error !== undefined) setPermError(res.error);
		} finally {
			saveLocked.current = false;
			setSaving(false);
		}
	};
	return (
		<>
			<div className="app-head">
				<ServerIcon icon={preset.icon} size="big" />
				<div className="app-head-text">
					<h3 className="connect-app-name" ref={headingRef} tabIndex={-1}>
						{preset.label}
					</h3>
					<div className="app-head-meta">
						<span className={`connect-state ${view.tone}`}>
							{view.text}
							{onOpenSecureAccess ? (
								<>
									{" "}
									<button type="button" className="link" onClick={onOpenSecureAccess}>
										Open Secure access
									</button>
								</>
							) : null}
						</span>
						{google?.lastWorked === undefined ? null : (
							<>
								<span className="app-head-sep" aria-hidden="true">
									·
								</span>
								<span className="connect-row-origin">{google.lastWorked}</span>
							</>
						)}
					</div>
				</div>
				{/* Without a client, an available Google app links to setup instead of starting sign-in. */}
				{google?.setupFirst === true && preset.state !== "unavailable" && !confirmingNow ? (
					<button
						type="button"
						className="app-head-action primary"
						ref={actionButton}
						aria-label={`Set up Google first: ${preset.label}`}
						onClick={google.onOpenSetup}
					>
						Set up Google first
					</button>
				) : view.action && !confirmingNow ? (
					<button
						type="button"
						className={`app-head-action ${view.action === "Disconnect" ? "ghost" : "primary"}`}
						ref={actionButton}
						aria-label={`${view.action} ${preset.label}`}
						disabled={busy}
						onClick={() =>
							view.action === "Disconnect" ? setConfirming(true) : void run(onConnect)
						}
					>
						{view.action}
					</button>
				) : null}
			</div>
			<p className="app-about">{preset.description}</p>
			{/* A Google service that is off for the project (§5): Google's own activation URL, and nothing else. */}
			{google?.activation === undefined ? null : (
				<div className="google-activation" role="status">
					<p>This Google service is turned off for your project.</p>
					<a
						className="ghost small"
						href={google.activation.url}
						target="_blank"
						rel="noopener noreferrer"
					>
						{google.activation.text}
					</a>
				</div>
			)}
			{google?.suggestDrive === true ? (
				<p className="hint google-suggest-drive">
					Google Sheets needs a spreadsheet's address. Connect Google Drive too, so a bot can find
					the sheet for you.
				</p>
			) : null}
			{problem ? <Alert message={problem} live /> : null}
			{confirmingNow ? (
				<div
					className="confirm"
					role="alertdialog"
					aria-label={
						account === DEFAULT_ACCOUNT
							? `Disconnect ${preset.label}?`
							: `Disconnect ${preset.label} (${accountLabel(account)})?`
					}
					onKeyDown={(event) => {
						if (event.key !== "Escape") return;
						event.preventDefault();
						event.stopPropagation();
						if (!busy) closeQuestion();
					}}
				>
					<p>{disconnectQuestion(preset, account)}</p>
					<div className="card-actions">
						<button
							type="button"
							className="danger"
							disabled={busy}
							onClick={() => void run(onDisconnect)}
						>
							Disconnect
						</button>
						<button
							type="button"
							className="ghost"
							disabled={busy}
							ref={cancelButton}
							onClick={closeQuestion}
						>
							Cancel
						</button>
					</div>
				</div>
			) : null}
			{onPickAccount && onAddAccount ? (
				<Accounts
					server={serverName}
					headingId={`app-accounts-${preset.id}`}
					accounts={accountList}
					active={account}
					onPick={onPickAccount}
					onAdd={onAddAccount}
					hint={tr(
						"Sign in separate accounts (e.g. personal, work) and assign each bot the one it should use.",
					)}
				/>
			) : (
				<section className="connect-card" aria-labelledby={`app-accounts-${preset.id}`}>
					<h4 id={`app-accounts-${preset.id}`}>Accounts</h4>
					<p className="quiet">{account === DEFAULT_ACCOUNT ? "Default" : accountLabel(account)}</p>
				</section>
			)}
			{accountConnected ? (
				<section className="connect-card" aria-labelledby={`app-tool-permissions-${preset.id}`}>
					<h4 id={`app-tool-permissions-${preset.id}`}>Tool permissions</h4>
					{openBot === undefined && orderedBots.length > 0 ? (
						<label className="perm-pick" htmlFor={`app-bot-pick-${preset.id}`}>
							<span>Bot</span>
							<select
								id={`app-bot-pick-${preset.id}`}
								value={activeBot?.slug ?? ""}
								disabled={saving}
								onChange={(event) => {
									setPickedSlug(event.target.value);
									setPermError(undefined);
								}}
							>
								{orderedBots.map((one) => (
									<option key={one.slug} value={one.slug}>
										{displayName(one)}
									</option>
								))}
							</select>
						</label>
					) : null}
					{activeBot === undefined ? (
						bots === undefined ? (
							<div className="skeleton line" />
						) : (
							<p className="quiet">Create a bot to choose its tools.</p>
						)
					) : onOtherAccount ? (
						<>
							<p className="quiet">
								{tr("{bot} currently uses {account}.", {
									bot: activeBotName,
									account: accountLabel(entryAccount),
								})}
							</p>
							{permError ? <Alert message={permError} live /> : null}
							<div className="card-actions">
								<button
									type="button"
									className="primary small"
									disabled={saving || catalog === undefined}
									onClick={() => {
										if (catalog === undefined) return;
										void runPermChange((list) =>
											switchServerAccount(list, serverName, account, catalog),
										);
									}}
								>
									{tr("Switch {bot} to {account}", {
										bot: activeBotName,
										account: accountLabel(account),
									})}
								</button>
							</div>
							<p className="hint">{tr("Write tools reset to off.")}</p>
						</>
					) : (
						<>
							<div className="bot-tool-row app-use-row">
								<span className="tool-name">{`Use with ${activeBotName}`}</span>
								<AppSwitch
									on={appEnabled}
									label={`Use with ${activeBotName}`}
									busy={saving}
									disabled={
										!appEnabled &&
										catalog === undefined &&
										(toolsState === "loading" || toolsState === "unavailable")
									}
									onToggle={() =>
										void runPermChange((list) =>
											toggleServerConnector(list, serverName, !appEnabled, catalog, account),
										)
									}
								/>
							</div>
							{permError ? <Alert message={permError} live /> : null}
							{catalog === undefined ? (
								toolsState === "needs-credential" ? (
									<p className="quiet">Sign in again above to choose individual tools.</p>
								) : toolsState === "unavailable" ? (
									<p className="quiet">
										{toolsError ?? "This app didn't answer, so there are no tools to show."}
									</p>
								) : (
									<div className="skeleton line" />
								)
							) : groups.length === 0 ? (
								<p className="quiet">This app offers no tools right now.</p>
							) : (
								<ToolPermissionsGroups
									idPrefix={`app-tools-${preset.id}`}
									appPrefix={preset.id}
									groups={groups}
									entry={entry}
									disabled={!appEnabled}
									busy={saving}
									readOnly={!preset.allowWrite}
									initialOpenGroups={initialOpenGroups}
									onSetToolMode={(toolName, _group, mode) =>
										void runPermChange((list) => setAppToolMode(list, serverName, toolName, mode))
									}
									onSetGroupMode={(groupTools, _group, mode) =>
										void runPermChange((list) =>
											setAppToolGroupMode(list, serverName, groupTools, mode),
										)
									}
								/>
							)}
						</>
					)}
				</section>
			) : (
				<section className="connect-card" aria-labelledby={`app-tools-${preset.id}`}>
					<div className="card-title">
						<h4 id={`app-tools-${preset.id}`}>Read tools</h4>
						{reads.length > 0 ? <span className="card-count">{reads.length}</span> : null}
					</div>
					{reads.length > 0 ? (
						<ul className="tool-list app-tools" aria-labelledby={`app-tools-${preset.id}`}>
							{reads.map((name) => (
								<li className="tool-row app-tool" key={name}>
									<span className="tool-name">{humanizeToolName(name, preset.id)}</span>
									<span className="tool-kind">Read</span>
								</li>
							))}
						</ul>
					) : (
						<p className="quiet">Sign in to see the tools it offers.</p>
					)}
				</section>
			)}
			<InformationCard id={`app-info-${preset.id}`}>
				<InfoRow label="Developer">{preset.developer}</InfoRow>
				<InfoRow label="Category">{preset.category}</InfoRow>
				<InfoRow label="Website">
					{isBareHost(preset.website) ? (
						<a href={`https://${preset.website}`} target="_blank" rel="noopener noreferrer">
							{preset.website}
						</a>
					) : (
						preset.website
					)}
				</InfoRow>
				{/* The row agrees with the note below it: a read-scope sign-in (D4) asks only for read access (whether Google
				    refuses a write is unverified), so it shows "Read access" rather than claiming "Can change data" or "Read only". */}
				<InfoRow label="Access">
					{!preset.allowWrite
						? "Read only"
						: preset.readOnlyGrant
							? "Read access"
							: "Can change data"}
				</InfoRow>
				{catalog !== undefined ? <InfoRow label="Tools">{formatToolCount(catalog)}</InfoRow> : null}
			</InformationCard>
			<p className="hint">{presetNote(preset)}</p>
		</>
	);
}

/** The app page's header view: live `needs-credential` on `app-<id>@<account>` promotes to Reconnect like a bot `reconnect` status. */
export function appPresetView(
	preset: ConnectorPresetInfo,
	context: {
		statuses: Record<string, readonly ConnectorStatusInfo[]>;
		checks?: Record<string, ServerCheck>;
		/** The account being viewed (default `"default"`). */
		account?: string;
		/** The attempt's outcome, and pi-bot's own sentence when the server had one ("Set up Google first"). */
		attempt?: PresetAttempt;
		loopback?: boolean;
		/**
		 * A Google app on an install with no client saved (D2, §5): the state line says so before any Connect, because the
		 * button beside it is "Set up Google first" and pressing Connect could not work.
		 */
		needsGoogleSetup?: boolean;
		/** A Google app when the vault could not be read: show the server's check text instead of Connect or Set up Google first. */
		googleError?: string;
	},
): PresetView {
	const account = context.account ?? DEFAULT_ACCOUNT;
	const accountConnected = isPresetAccountConnected(preset, account);
	const check = context.checks?.[checkKey(`app-${preset.id}`, account)];
	const problem =
		check?.state === "needs-credential"
			? "reconnect"
			: presetProblem(context.statuses, preset.id, account);
	if (context.googleError !== undefined) return { text: context.googleError, tone: "unavailable" };
	return presetView(
		{ ...preset, connected: accountConnected },
		{
			problem,
			outcome: context.attempt?.outcome,
			needsGoogleSetup: context.needsGoogleSetup,
			...(context.attempt?.message === undefined ? {} : { message: context.attempt.message }),
			...(context.loopback === undefined ? {} : { loopback: context.loopback }),
		},
	);
}
