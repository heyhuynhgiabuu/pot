// Per-bot connector and tool toggles (docs/connectors-design.md slice 5b): the Connected apps card on a bot's
// Settings page. Reads the owner's configured servers and per-bot `statuses` from `GET /api/connectors/servers`, plus
// each server's tool catalog, and saves every change via `PATCH /api/bots/:slug { connectors }` (list-replaces
// semantics). A refused PATCH shows the server's sentence and changes nothing locally.
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	api,
	type BotConnectorPatch,
	type BotInfo,
	type ConnectorCatalog,
	type ConnectorPresetInfo,
	type ConnectorServerInfo,
	type ConnectorStatusInfo,
	type ConnectorToolInfo,
	type ConnectorToolMode,
	UnauthorizedError,
} from "./api.ts";
import { Card } from "./Card.tsx";
import {
	type BotCatalogLoader,
	botConnectorStatus,
	botConnectorTargets,
	botStatusText,
	checkKey,
	createBotCatalogLoader,
	DEFAULT_ACCOUNT,
	failureText,
	isPresetAccountConnected,
	keyRefused,
	setBotToolAndCommit,
	setBotToolGroupAndCommit,
	toConnectorPatches,
	toggleBotServerAndCommit,
	toolGroups,
} from "./connectors.ts";
import { tr } from "./i18n.ts";
import { ToolPermissionsGroups } from "./ToolPermissions.tsx";

/** The bot's record as the server has it now (`GET /api/bots`): what a list-replaces PATCH must be built from. */
const readBot = async (slug: string): Promise<BotInfo | undefined> =>
	(await api.bots()).find((one) => one.slug === slug);

/** Preloaded state for server-side rendering tests (omitted in the browser). */
export type BotConnectorsInitial = {
	servers: ConnectorServerInfo[];
	presets?: ConnectorPresetInfo[];
	statuses: ConnectorStatusInfo[];
	catalogs: Record<string, ConnectorCatalog>;
	catalogErrors?: Record<string, string>;
	retrying?: Record<string, boolean>;
};

/**
 * The per-bot switch of slice 5b, drawn here and on the Connect apps app page (`ConnectApps.tsx`): one control, one look.
 * The state is in the knob's side and the track (a filled `--ok` one when on; a `--line` one with a 1px `--ink-3` outline
 * and an `--ink-3` knob when off — never colour alone), in `aria-checked` for a screen reader, and in words beside the track
 * unless `words` is false (the app page's per-tool rows, owner 2026-11-24). Without the words the switch is `bare`, and
 * app.css gives its OFF track that outline and knob: 3:1 or more against the card and the track in both themes.
 */
export function Switch(props: {
	on: boolean;
	label: string;
	busy: boolean;
	disabled?: boolean;
	onToggle: () => void;
	/** Whether "On"/"Off" is written beside the track (the default). */
	words?: boolean;
}) {
	const { on, label, busy, disabled = false, onToggle, words = true } = props;
	return (
		<div className="setting-control">
			<button
				type="button"
				role="switch"
				// `bare`: no words, so app.css gives the OFF state its outline and knob (3:1 or more, both themes).
				className={["switch", on ? "on" : "", words ? "" : "bare"].filter(Boolean).join(" ")}
				aria-checked={on}
				aria-label={label}
				aria-busy={busy}
				disabled={disabled}
				onClick={onToggle}
			>
				<span className="switch-track" aria-hidden="true">
					<span className="switch-knob" />
				</span>
				{words ? <span className="switch-text">{on ? tr("On") : tr("Off")}</span> : null}
			</button>
		</div>
	);
}

/** One server's row and, when enabled for this bot, its per-bot status and grouped tool toggles. */
function BotServerBlock(props: {
	server: ConnectorServerInfo;
	label: string;
	preset?: ConnectorPresetInfo;
	botName: string;
	entry: BotConnectorPatch | undefined;
	status: ConnectorStatusInfo | undefined;
	catalog: ConnectorCatalog | undefined;
	catalogError: string | undefined;
	saving: boolean;
	retrying: boolean;
	onToggleServer: (enabled: boolean) => void;
	onSetToolMode: (toolName: string, mode: ConnectorToolMode) => void;
	onSetGroupMode: (tools: readonly ConnectorToolInfo[], mode: ConnectorToolMode) => void;
	onRetryCatalog: () => void;
	onRetryConnector: () => void;
}) {
	const {
		server,
		label,
		preset,
		botName,
		entry,
		status,
		catalog,
		catalogError,
		saving,
		retrying,
		onToggleServer,
		onSetToolMode,
		onSetGroupMode,
		onRetryCatalog,
		onRetryConnector,
	} = props;
	const enabled = entry !== undefined;
	const groups = catalog ? toolGroups(catalog) : [];

	return (
		<div className="bot-connector" data-server={server.name}>
			<div className="setting-row">
				<div className="bot-connector-info">
					<h3 className="setting-label">{label}</h3>
					<span className="bot-connector-origin">{server.origin}</span>
				</div>
				<div className="bot-connector-actions">
					{status ? (
						<span className={`bot-connector-status ${status.state}`}>{botStatusText(status)}</span>
					) : null}
					{status?.state === "unavailable" ? (
						<button
							type="button"
							className="ghost small"
							disabled={retrying}
							onClick={onRetryConnector}
						>
							{retrying ? tr("Retrying…") : tr("Retry")}
						</button>
					) : null}
					<Switch
						on={enabled}
						label={tr("Use {app} with {bot}", { app: label, bot: botName })}
						busy={saving}
						onToggle={() => onToggleServer(!enabled)}
					/>
				</div>
			</div>
			{status?.detail ? <p className="hint">{status.detail}</p> : null}
			{catalogError && !catalog ? (
				<div className="bot-connector-error">
					<p className="quiet">{catalogError}</p>
					<button type="button" className="ghost small" onClick={onRetryCatalog}>
						{tr("Try again")}
					</button>
				</div>
			) : null}
			{enabled ? (
				<div className="bot-connector-tools">
					{catalog ? (
						groups.length === 0 ? (
							<p className="quiet">{tr("This app offers no tools right now.")}</p>
						) : (
							<ToolPermissionsGroups
								idPrefix={`bot-tools-${server.name}`}
								appPrefix={server.name}
								groups={groups}
								entry={entry}
								busy={saving}
								readOnly={preset?.allowWrite === false}
								initialOpenGroups={{ read: true, write: true }}
								onSetToolMode={(toolName, _group, mode) => onSetToolMode(toolName, mode)}
								onSetGroupMode={(tools, _group, mode) => onSetGroupMode(tools, mode)}
							/>
						)
					) : status?.state === "needs-credential" ? (
						<p className="quiet">
							{keyRefused(status.detail)
								? tr("Replace its key in Connect apps to choose individual tools.")
								: tr("Add a key in Connect apps to choose individual tools.")}
						</p>
					) : status?.state === "reconnect" || (preset !== undefined && !preset.connected) ? (
						<p className="quiet">
							{tr("Sign in again in Connect apps to choose individual tools.")}
						</p>
					) : catalogError ? null : (
						<p className="quiet">{tr("Loading tools…")}</p>
					)}
				</div>
			) : null}
		</div>
	);
}

/** The Connected apps section of a bot's Settings page. */
export function BotConnectorsSection(props: {
	bot: BotInfo;
	botName: string;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	initial?: BotConnectorsInitial;
}) {
	const { bot, botName, onChanged, onUnauthorized, initial } = props;
	const [servers, setServers] = useState<ConnectorServerInfo[] | undefined>(initial?.servers);
	const [presets, setPresets] = useState<ConnectorPresetInfo[]>(initial?.presets ?? []);
	const [statuses, setStatuses] = useState<ConnectorStatusInfo[] | undefined>(initial?.statuses);
	const [catalogs, setCatalogs] = useState<Record<string, ConnectorCatalog>>(
		initial?.catalogs ?? {},
	);
	const [catalogErrors, setCatalogErrors] = useState<Record<string, string>>(
		initial?.catalogErrors ?? {},
	);
	const [loadError, setLoadError] = useState<string | undefined>();
	const [saveError, setSaveError] = useState<string | undefined>();
	const [saving, setSaving] = useState(false);
	const [retryingServers, setRetryingServers] = useState<Record<string, boolean>>(
		initial?.retrying ?? {},
	);

	// Unmount guard: async loads, catalog fetches and commits bail out before touching state after unmount.
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// M1: keep the latest bot.connectors in a ref so `load` only depends on `bot.slug` and `onUnauthorized`.
	const botConnectorsRef = useRef(bot.connectors);
	botConnectorsRef.current = bot.connectors;
	const slugRef = useRef(bot.slug);
	slugRef.current = bot.slug;
	const onUnauthorizedRef = useRef(onUnauthorized);
	onUnauthorizedRef.current = onUnauthorized;
	// M1: sequence ref ensures stale `connectorServers()` responses never overwrite fresher state.
	const requestSeq = useRef(0);
	// M2: synchronous lock prevents same-tick double clicks from firing two PATCHes from the same stale list.
	const commitLocked = useRef(false);
	const retryingRef = useRef<Set<string>>(new Set());

	const clearCatalogError = useCallback((key: string): void => {
		setCatalogErrors((current) => {
			if (!(key in current)) return current;
			const next = { ...current };
			delete next[key];
			return next;
		});
	}, []);

	const catalogLoaderRef = useRef<BotCatalogLoader | undefined>(undefined);
	if (catalogLoaderRef.current === undefined) {
		catalogLoaderRef.current = createBotCatalogLoader({
			fetchTools: api.connectorTools,
			onSuccess: (key, catalog) => {
				setCatalogs((current) => ({ ...current, [key]: catalog }));
				clearCatalogError(key);
			},
			onError: (key, message) => {
				setCatalogErrors((current) => ({ ...current, [key]: message }));
			},
			onClearError: clearCatalogError,
			onUnauthorized: () => onUnauthorizedRef.current(),
			isMounted: () => mountedRef.current,
		});
	}

	const refreshServers = useCallback(
		async (withCatalogs: boolean): Promise<void> => {
			const seq = ++requestSeq.current;
			if (withCatalogs) setLoadError(undefined);
			try {
				const answer = await api.connectorServers();
				if (!mountedRef.current || seq !== requestSeq.current) return;
				setServers(answer.servers);
				setPresets(answer.presets);
				setStatuses(answer.statuses[bot.slug] ?? []);
				if (withCatalogs) {
					if (!mountedRef.current) return;
					for (const server of answer.servers) {
						const account =
							botConnectorsRef.current?.find((c) => c.server === server.name)?.account ??
							DEFAULT_ACCOUNT;
						void catalogLoaderRef.current?.load(server.name, account);
					}
					for (const preset of answer.presets) {
						const serverName = `app-${preset.id}`;
						const account =
							botConnectorsRef.current?.find((c) => c.server === serverName)?.account ??
							preset.accounts?.[0] ??
							DEFAULT_ACCOUNT;
						if (
							preset.state === "unavailable" ||
							!isPresetAccountConnected(preset, account) ||
							answer.servers.some((one) => one.name === serverName)
						)
							continue;
						void catalogLoaderRef.current?.load(serverName, account);
					}
				}
			} catch (cause) {
				if (!mountedRef.current || seq !== requestSeq.current) return;
				if (cause instanceof UnauthorizedError) onUnauthorizedRef.current();
				else if (withCatalogs) setLoadError(failureText(cause).message);
			}
		},
		[bot.slug],
	);

	useEffect(() => {
		if (initial !== undefined) return;
		retryingRef.current.clear();
		setRetryingServers({});
		setSaveError(undefined);
		void refreshServers(true);
	}, [initial, refreshServers]);

	const retryConnector = async (serverName: string, account: string): Promise<void> => {
		const slug = bot.slug;
		const retryKey = `${slug}\0${serverName}`;
		if (retryingRef.current.has(retryKey)) return;
		retryingRef.current.add(retryKey);
		setRetryingServers((current) => ({ ...current, [serverName]: true }));
		setSaveError(undefined);
		try {
			const { statuses: nextStatuses } = await api.retryConnectors(slug, serverName);
			if (!mountedRef.current || slugRef.current !== slug) return;
			requestSeq.current += 1;
			setStatuses(nextStatuses);
			const updated = nextStatuses.find((one) => one.server === serverName);
			if (updated?.state === "ready") {
				void catalogLoaderRef.current?.retry(serverName, account);
				void readBot(slug)
					.then((fresh) => {
						if (mountedRef.current && slugRef.current === slug && fresh) onChanged(fresh);
					})
					.catch(() => {});
			}
		} catch (cause) {
			if (!mountedRef.current || slugRef.current !== slug) return;
			if (cause instanceof UnauthorizedError) onUnauthorizedRef.current();
			else setSaveError(failureText(cause).message);
		} finally {
			retryingRef.current.delete(retryKey);
			if (mountedRef.current && slugRef.current === slug) {
				setRetryingServers((current) => {
					if (!(serverName in current)) return current;
					const next = { ...current };
					delete next[serverName];
					return next;
				});
			}
		}
	};

	const runCommit = async (task: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
		if (commitLocked.current) return;
		commitLocked.current = true;
		setSaving(true);
		setSaveError(undefined);
		try {
			const result = await task();
			if (!mountedRef.current) return;
			if (!result.ok && result.error !== undefined) setSaveError(result.error);
		} finally {
			commitLocked.current = false;
			if (mountedRef.current) setSaving(false);
		}
	};

	const targets =
		servers === undefined ? undefined : botConnectorTargets(servers, presets, bot.connectors);
	const current = toConnectorPatches(bot.connectors);

	return (
		<Card id="connectors" title={tr("Connected apps")}>
			{loadError ? <Alert message={loadError} live /> : null}
			{saveError ? <Alert message={saveError} live /> : null}
			{targets === undefined && !loadError ? <div className="skeleton line" /> : null}
			{targets !== undefined && targets.length === 0 ? (
				<p className="quiet">{tr("No apps added yet. Add one in Connect apps.")}</p>
			) : null}
			{targets && targets.length > 0 ? (
				<div className="bot-connectors-list">
					{targets.map(({ server, label, preset }) => {
						const entry = current.find((one) => one.server === server.name);
						const account = entry?.account ?? preset?.accounts?.[0] ?? DEFAULT_ACCOUNT;
						const displayLabel =
							entry && account !== DEFAULT_ACCOUNT ? `${label} · ${account}` : label;
						const key = checkKey(server.name, account);
						const catalog = catalogs[key];
						const catalogError = catalogErrors[key];
						return (
							<BotServerBlock
								key={server.name}
								server={server}
								label={displayLabel}
								preset={preset}
								botName={botName}
								entry={entry}
								status={botConnectorStatus(server.name, statuses, bot.connectors)}
								catalog={catalog}
								catalogError={catalogError}
								saving={saving}
								retrying={Boolean(retryingServers[server.name])}
								onRetryCatalog={() => void catalogLoaderRef.current?.retry(server.name, account)}
								onRetryConnector={() => void retryConnector(server.name, account)}
								onToggleServer={(enabled) =>
									void runCommit(async () => {
										const loader = catalogLoaderRef.current;
										if (!loader) return { ok: false };
										const res = await toggleBotServerAndCommit({
											slug: bot.slug,
											readBot,
											server: server.name,
											account,
											enabled,
											catalog,
											catalogError,
											loadCatalog: (srv, acc) => loader.load(srv, acc),
											patchBot: api.patchBot,
											onChanged: (updated) => {
												if (mountedRef.current) onChanged(updated);
											},
											onUnauthorized: () => onUnauthorizedRef.current(),
											refreshServers: () => refreshServers(false),
											isMounted: () => mountedRef.current,
										});
										return res.ok
											? { ok: true }
											: res.reason === "patch-failed" || res.reason === "aborted-no-record"
												? { ok: false, error: res.error }
												: { ok: false };
									})
								}
								onSetToolMode={(toolName, mode) =>
									void runCommit(() =>
										setBotToolAndCommit({
											slug: bot.slug,
											server: server.name,
											toolName,
											mode,
											readBot,
											patchBot: api.patchBot,
											onChanged: (updated) => {
												if (mountedRef.current) onChanged(updated);
											},
											onUnauthorized: () => onUnauthorizedRef.current(),
											refreshServers: () => refreshServers(false),
										}),
									)
								}
								onSetGroupMode={(tools, mode) =>
									void runCommit(() =>
										setBotToolGroupAndCommit({
											slug: bot.slug,
											server: server.name,
											tools,
											mode,
											readBot,
											patchBot: api.patchBot,
											onChanged: (updated) => {
												if (mountedRef.current) onChanged(updated);
											},
											onUnauthorized: () => onUnauthorizedRef.current(),
											refreshServers: () => refreshServers(false),
										}),
									)
								}
							/>
						);
					})}
				</div>
			) : null}
		</Card>
	);
}
