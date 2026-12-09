// App Pack detail view inside Connect Apps (docs/app-packs-and-extensions-design.md Slice 4):
// shows status, Approve/Revoke/Remove controls, Vault CredentialForm, per-bot ToolsCard, metadata, and collapsible source files.
import { useCallback, useEffect, useState } from "react";
import { Alert } from "../Alert.tsx";
import {
	api,
	type BotConnectorPatch,
	type BotInfo,
	type ConnectorStatusInfo,
	type ConnectorToolInfo,
	type ConnectorToolMode,
	UnauthorizedError,
} from "../api.ts";
import { displayName } from "../avatar.ts";
import {
	type ConnectorCatalog,
	DEFAULT_ACCOUNT,
	setBotToolAndCommit,
	setBotToolGroupAndCommit,
	toConnectorPatches,
} from "../connectors.ts";
import { AppPackIcon } from "./AppPackIcon.tsx";
import { type AppPackDetailResponse, appPacksApi } from "./app-packs-api.ts";
import { CredentialForm, ToolsCard } from "./ServerDetail.tsx";
import { type HeadingRef, InfoRow, InformationCard, readBot } from "./shared.tsx";

function authLabel(kind: string): string {
	switch (kind) {
		case "none":
			return "None";
		case "bearer":
		case "api-key":
			return "API key";
		case "basic":
			return "Username & password";
		case "oauth2":
			return "OAuth sign-in";
		default:
			return kind;
	}
}

function driverDescription(driver: AppPackDetailResponse["app"]["driver"]): string {
	if (driver === "mcp") return "MCP server";
	if (driver === "http-declarative") return "REST (no script)";
	return "Sandboxed QuickJS script";
}

function integrityText(app: AppPackDetailResponse["app"]): { text: string; tone: string } {
	if (app.integrity === "invalid") return { text: "Invalid", tone: "needs-credential" };
	if (app.integrity === "needs-review") return { text: "Needs review", tone: "needs-credential" };
	if (app.authKind !== "none" && !app.hasCredential)
		return { text: "Needs key", tone: "needs-credential" };
	return { text: "Ready", tone: "connected" };
}

export function AppPackDetail(
	props: {
		packId: string;
		openBot?: BotInfo;
		statuses: Record<string, readonly ConnectorStatusInfo[]>;
		onBotChanged?: (bot: BotInfo) => void;
		onPackChanged: () => Promise<void>;
		onRemoved: () => void;
		onUnauthorized: () => void;
	} & HeadingRef,
) {
	const {
		packId,
		openBot,
		statuses,
		onBotChanged,
		onPackChanged,
		onRemoved,
		onUnauthorized,
		headingRef,
	} = props;

	const serverName = `app-${packId}`;
	const [detail, setDetail] = useState<AppPackDetailResponse | undefined>(undefined);
	const [catalog, setCatalog] = useState<ConnectorCatalog | undefined>(undefined);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [savingTools, setSavingTools] = useState(false);
	const [problem, setProblem] = useState<string | undefined>(undefined);
	const [toolProblem, setToolProblem] = useState<string | undefined>(undefined);
	const [botState, setBotState] = useState<BotInfo | undefined>(openBot);

	useEffect(() => {
		setBotState(openBot);
	}, [openBot]);

	const load = useCallback(async () => {
		setProblem(undefined);
		try {
			const res = await appPacksApi.detail(packId);
			setDetail(res);
			if (res.app.integrity === "bundled" || res.app.integrity === "approved") {
				try {
					const tools = await api.connectorTools(serverName, DEFAULT_ACCOUNT);
					setCatalog({ read: tools.read, write: tools.write });
				} catch {
					setCatalog(undefined);
				}
			} else {
				setCatalog(undefined);
			}
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			setProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, [packId, serverName, onUnauthorized]);

	useEffect(() => {
		void load();
	}, [load]);

	const handleApprove = async () => {
		if (!detail) return;
		setBusy(true);
		setProblem(undefined);
		try {
			await appPacksApi.approve(detail.app.id, detail.app.hash);
			await onPackChanged();
			await load();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			setProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const handleRevoke = async () => {
		if (!detail) return;
		setBusy(true);
		setProblem(undefined);
		try {
			await appPacksApi.revoke(detail.app.id);
			await onPackChanged();
			await load();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			setProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const handleRemove = async () => {
		if (!detail) return;
		setBusy(true);
		setProblem(undefined);
		try {
			await appPacksApi.remove(detail.app.id);
			await onPackChanged();
			onRemoved();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			setProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const handleEnableForBot = async () => {
		if (!botState || !catalog) return;
		setSavingTools(true);
		setToolProblem(undefined);
		try {
			const fresh = (await readBot(botState.slug)) ?? botState;
			const current = toConnectorPatches(fresh.connectors);
			if (!current.some((c) => c.server === serverName)) {
				const initialTools: Record<string, ConnectorToolMode> = {};
				for (const t of catalog.read) initialTools[t.name] = "read";
				for (const t of catalog.write) initialTools[t.name] = "write";
				const next: BotConnectorPatch[] = [
					...current,
					{ server: serverName, tools: initialTools, account: DEFAULT_ACCOUNT },
				];
				const { bot: updated } = await api.patchBot(fresh.slug, { connectors: next });
				setBotState(updated);
				onBotChanged?.(updated);
				await onPackChanged();
			}
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			setToolProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSavingTools(false);
		}
	};

	if (loading) {
		return <div className="skeleton line" />;
	}
	if (!detail) {
		return <Alert message={problem ?? "Could not load app pack."} live />;
	}

	const { app } = detail;
	const state = integrityText(app);
	const takesKey =
		app.authKind === "bearer" || app.authKind === "apiKey" || app.authKind === "basic";
	const botEntry = botState
		? toConnectorPatches(botState.connectors).find((c) => c.server === serverName)
		: undefined;
	const botStatus = botState
		? statuses[botState.slug]?.find((s) => s.server === serverName)
		: undefined;
	const botLabel = botState ? displayName(botState) : undefined;

	const onSetToolMode = (toolName: string, mode: ConnectorToolMode) => {
		if (!botState || !botEntry) return;
		setSavingTools(true);
		setToolProblem(undefined);
		void setBotToolAndCommit({
			server: serverName,
			slug: botState.slug,
			toolName,
			mode,
			readBot,
			patchBot: api.patchBot,
			onChanged: (updated) => {
				setBotState(updated);
				onBotChanged?.(updated);
			},
			onUnauthorized,
			refreshServers: onPackChanged,
		})
			.catch((cause) => {
				setToolProblem(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => {
				setSavingTools(false);
			});
	};

	const onSetGroupMode = (tools: readonly ConnectorToolInfo[], mode: ConnectorToolMode) => {
		if (!botState || !botEntry) return;
		setSavingTools(true);
		setToolProblem(undefined);
		void setBotToolGroupAndCommit({
			server: serverName,
			slug: botState.slug,
			tools,
			mode,
			readBot,
			patchBot: api.patchBot,
			onChanged: (updated) => {
				setBotState(updated);
				onBotChanged?.(updated);
			},
			onUnauthorized,
			refreshServers: onPackChanged,
		})
			.catch((cause) => {
				setToolProblem(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => {
				setSavingTools(false);
			});
	};

	return (
		<>
			<div className="app-head">
				<AppPackIcon id={app.id} size="big" />
				<div className="app-head-text">
					<h3 className="connect-app-name" ref={headingRef} tabIndex={-1}>
						{app.label}
					</h3>
					<span className={`connect-state ${state.tone}`}>{state.text}</span>
				</div>
				{app.source === "custom" && app.integrity === "needs-review" ? (
					<button
						type="button"
						className="primary app-head-action"
						disabled={busy}
						onClick={() => void handleApprove()}
					>
						{busy ? "Approving..." : "Approve"}
					</button>
				) : app.source === "custom" && app.integrity === "approved" ? (
					<button
						type="button"
						className="ghost app-head-action"
						disabled={busy}
						onClick={() => void handleRevoke()}
					>
						{busy ? "Revoking..." : "Revoke"}
					</button>
				) : null}
			</div>

			{app.description ? <p className="app-about">{app.description}</p> : null}
			{app.error ? <Alert message={app.error} live /> : null}
			{problem ? <Alert message={problem} live /> : null}

			{takesKey ? (
				<CredentialForm
					server={serverName}
					account={DEFAULT_ACCOUNT}
					stored={app.hasCredential}
					onSave={async (secret) => {
						await api.putConnectorCredential(serverName, DEFAULT_ACCOUNT, secret);
						await onPackChanged();
						await load();
					}}
					onRemove={async () => {
						await api.deleteConnectorCredential(serverName, DEFAULT_ACCOUNT);
						await onPackChanged();
						await load();
					}}
					onUnauthorized={onUnauthorized}
				/>
			) : null}

			{catalog ? (
				<div className="connect-card">
					{botState && !botEntry ? (
						<div className="card-actions">
							<button
								type="button"
								className="primary"
								disabled={savingTools || (takesKey && !app.hasCredential)}
								onClick={() => void handleEnableForBot()}
							>
								{savingTools ? "Enabling..." : `Enable for ${botLabel}`}
							</button>
							{takesKey && !app.hasCredential ? (
								<span className="hint">Save a key above first to enable this app.</span>
							) : null}
						</div>
					) : null}
					<ToolsCard
						server={serverName}
						catalog={catalog}
						account={DEFAULT_ACCOUNT}
						bot={
							botState && botLabel && botEntry
								? {
										name: botLabel,
										entry: botEntry,
										status: botStatus,
										saving: savingTools,
										problem: toolProblem,
										onSetToolMode,
										onSetGroupMode,
									}
								: undefined
						}
					/>
				</div>
			) : null}

			<InformationCard id={`pack-info-${app.id}`}>
				<InfoRow label="Type">{driverDescription(app.driver)}</InfoRow>
				<InfoRow label="Origins">{app.origins.join(", ") || "None"}</InfoRow>
				<InfoRow label="Auth">{authLabel(app.authKind)}</InfoRow>
				{app.version ? <InfoRow label="Version">{app.version}</InfoRow> : null}
				<InfoRow label="Source">{app.source === "bundled" ? "Built-in" : "Custom"}</InfoRow>
				{app.source === "custom" && app.hash ? (
					<InfoRow label="SHA-256">{`${app.hash.slice(0, 16)}...`}</InfoRow>
				) : null}
			</InformationCard>

			{app.source === "custom" && (detail.manifest || detail.skillText || detail.handlerCode) ? (
				<details className="connect-card pack-source-details">
					<summary>Source files</summary>
					{detail.manifest ? (
						<div>
							<p className="hint">app.json</p>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code block must take keyboard focus */}
							<pre className="pack-source-pre" tabIndex={0}>
								{JSON.stringify(detail.manifest, null, 2)}
							</pre>
						</div>
					) : null}
					{detail.skillText ? (
						<div>
							<p className="hint">SKILL.md</p>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code block must take keyboard focus */}
							<pre className="pack-source-pre" tabIndex={0}>
								{detail.skillText}
							</pre>
						</div>
					) : null}
					{detail.handlerCode ? (
						<div>
							<p className="hint">handler.js</p>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code block must take keyboard focus */}
							<pre className="pack-source-pre" tabIndex={0}>
								{detail.handlerCode}
							</pre>
						</div>
					) : null}
				</details>
			) : null}

			{app.source === "custom" ? (
				<div className="connect-card">
					<h4>Remove app pack</h4>
					<p className="quiet">
						Removes this custom app pack from disk and revokes its approval pin.
					</p>
					<div className="card-actions">
						<button
							type="button"
							className="danger"
							disabled={busy}
							onClick={() => void handleRemove()}
						>
							{busy ? "Removing..." : "Remove app pack"}
						</button>
					</div>
				</div>
			) : null}
		</>
	);
}
