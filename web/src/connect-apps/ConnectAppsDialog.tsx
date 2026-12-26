// The Connect apps dialog shell, navigation stack, focus routing, and view wiring.
import { useEffect, useRef, useState } from "react";
import { Alert } from "../Alert.tsx";
import { api, type BotInfo, type ConnectorPresetInfo } from "../api.ts";
import { displayName } from "../avatar.ts";
import {
	botConnectorStatus,
	type ConnectCardBot,
	type ConnectedAppsSnapshot,
	checkKey,
	commitOptimisticBotConnectors,
	connectedIcons,
	connectPreset,
	DEFAULT_ACCOUNT,
	isPresetAccountConnected,
	listPhase,
	type PresetAttempt,
	type PresetView,
	pendingConnectedKeys,
	presetOutcomes,
	resolveConnectTarget,
	setBotToolAndCommit,
	setBotToolGroupAndCommit,
	toConnectorPatches,
	UNREACHABLE_PI_BOT,
} from "../connectors.ts";
import {
	appGoogleView,
	googleVaultErrorText,
	isGoogleApp,
	isGoogleSetupScreen,
} from "../google-setup.ts";
import { tr } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { browserImportStorage } from "../import-link.ts";
import { Modal } from "../Modal.tsx";
import { OAUTH_LAUNCH_TTL_MS, rememberLaunch } from "../oauth-callback.ts";
import { isClientLoopback } from "../secure-access.ts";
import { AppDetail, type AppGoogle, appPresetView } from "./AppDetail.tsx";
import { AppPackDetail } from "./AppPackDetail.tsx";
import { AppPacksSection } from "./AppPacksSection.tsx";
import { ListView, SearchView } from "./CatalogViews.tsx";
import { GoogleSetup } from "./GoogleSetup.tsx";
import { ManageView } from "./ManageView.tsx";
import { DetailView, type ToolsBot } from "./ServerDetail.tsx";
import { type ConnectView, LoadFailure, readBot, SearchField } from "./shared.tsx";
import { useConnectors } from "./useConnectors.ts";
import { useFocusAfterCommit } from "./useFocusAfterCommit.ts";
import { useGoogleSetup } from "./useGoogleSetup.ts";

/**
 * The dialog. One `<dialog>`, named "Connect apps" on every screen (Grok Bot's too): the back arrow returns, it never
 * renames the dialog.
 *
 * Focus, which is the whole of what a dialog has to get right: on open it is on Close (a control of this dialog); entering
 * a screen moves it to that screen's heading (`tabIndex={-1}`, so a screen reader reads where it landed); the back arrow
 * puts it back on the row (or the Manage button) it came from, and on Close when that control has gone — which is what
 * happens after the last app is removed.
 */
export function ConnectAppsDialog(props: {
	onClose: () => void;
	onUnauthorized: () => void;
	/** Optional server id to open directly on its detail view (e.g. from a chat `connect:` card). */
	initialServer?: string;
	/**
	 * The bot whose chat a `connect:` card came from (review M4). Present only for a card: then saving the app's key (or
	 * finding the app already connected) also enables that app for this bot, and the dialog says so. The sidebar's
	 * "Connect apps" opens with none, so nothing is enabled for anyone.
	 */
	bot?: ConnectCardBot;
	/** Where an app sign-in came back from (oauth-callback.ts): the dialog opens on that app's page. */
	returned?: { presetId: string; outcome: string; account?: string };
	/**
	 * The bot whose chat was open as the dialog opened (App.tsx remembers its slug): an app page's per-tool switches are
	 * this bot's (slice 5b). Absent when no bot was open: DetailView is read-only, while AppDetail offers a bot picker.
	 */
	openBot?: BotInfo;
	/** All bots (passed from App.tsx so AppDetail can offer a bot picker when no bot is open). */
	bots?: readonly BotInfo[];
	/** A per-tool switch was saved: App's list of bots learns the new record, so the bot's Settings page shows the same. */
	onBotChanged?: (bot: BotInfo) => void;
	/** Opens Settings › Computer's Secure access card when app sign-in isn't available here. */
	onOpenSecureAccess?: () => void;
	/** Reports the connected app icons and pending server probes whenever the dialog loads or updates. */
	onConnectedChange?: (snapshot: ConnectedAppsSnapshot) => void;
}) {
	const {
		onClose,
		onUnauthorized,
		initialServer,
		bot,
		returned,
		openBot,
		bots,
		onBotChanged,
		onOpenSecureAccess,
		onConnectedChange,
	} = props;
	const connector = useConnectors(onUnauthorized, onBotChanged);
	/** Which visit to the Google setup page this is: each one re-reads the two answers (see useGoogleSetup.ts). */
	const [googleVisit, setGoogleVisit] = useState(0);
	// The screens, as a stack: the back arrow POPS it. A single "where I came from" is not enough — back from a detail
	// opened in Manage must return to Manage, and the next back to the list (a mistake the Chrome check caught).
	const [history, setHistory] = useState<ConnectView[]>(() =>
		returned
			? [
					{ at: "list" },
					{
						at: "app",
						id: returned.presetId,
						...(returned.account ? { account: returned.account } : {}),
					},
				]
			: initialServer
				? [{ at: "list" }, { at: "detail", server: initialServer, account: DEFAULT_ACCOUNT }]
				: [{ at: "list" }],
	);
	/** What the person last learned about each `(app, account)` (a cancelled or timed-out return, an address that cannot sign in). */
	const [attempts, setAttempts] = useState<Record<string, PresetAttempt>>(() =>
		returned && (returned.outcome === "cancelled" || returned.outcome === "expired")
			? {
					[checkKey(returned.presetId, returned.account ?? DEFAULT_ACCOUNT)]: {
						outcome: returned.outcome,
					},
				}
			: {},
	);
	const loopback = isClientLoopback(
		typeof window === "undefined" ? undefined : window.location.hostname,
	);
	const view = history[history.length - 1] as ConnectView;
	const servers = connector.servers ?? [];
	const detail = view.at === "detail" ? servers.find((one) => one.name === view.server) : undefined;
	// A server removed (or never there) under an open detail: back to the list, unless it resolves to a catalog preset.
	const connectTarget =
		view.at === "detail" && connector.servers !== undefined && detail === undefined
			? resolveConnectTarget(view.server, servers, connector.presets)
			: undefined;
	const matchedApp =
		connectTarget?.kind === "app"
			? connector.presets.find((one) => one.id === connectTarget.id)
			: undefined;
	const gone =
		view.at === "detail" &&
		connector.servers !== undefined &&
		detail === undefined &&
		matchedApp === undefined;
	const app = view.at === "app" ? connector.presets.find((one) => one.id === view.id) : matchedApp;
	const appGone = view.at === "app" && connector.servers !== undefined && app === undefined;
	const [packRefresh, setPackRefresh] = useState(0);
	const at: "list" | "manage" | "detail" | "search" | "app" | "google" | "pack" =
		matchedApp !== undefined ? "app" : gone || appGone ? "list" : view.at;
	/**
	 * Google setup (docs/google-design.md D2/D3, §4–§5, M10 Google slice C): asked only while on the Google setup screen
	 * or one of the four Google app pages, so opening the list, a custom server, or Todoist/Notion/Linear sends no Google
	 * request at all.
	 */
	const google = useGoogleSetup(
		isGoogleSetupScreen(at, app?.id),
		googleVisit,
		onUnauthorized,
		async () => {
			await connector.reload();
		},
	);
	const [query, setQuery] = useState("");
	const closeButton = useRef<HTMLButtonElement>(null);
	const searchField = useRef<HTMLInputElement>(null);
	const headerSearch = useRef<HTMLInputElement>(null);
	const heading = useRef<HTMLHeadingElement | null>(null);
	/** What had the focus on the screen this one came from: the back arrow puts it back there. */
	const opener = useRef<HTMLElement | null>(null);
	const focusAfterCommit = useFocusAfterCommit();

	useEffect(() => {
		closeButton.current?.focus();
	}, []);

	/**
	 * Review M4, the other half: a card whose app is ALREADY connected (the key was saved in an earlier visit) still has
	 * to leave the bot able to use it, so the check that comes back "connected" enables it for the card's bot too. Once
	 * per (bot, server): a re-check after a save goes through `onSave`'s own call.
	 */
	const cardAsked = useRef<string | undefined>(undefined);
	const cardServer = bot !== undefined ? initialServer : undefined;
	const cardCheck =
		cardServer !== undefined ? connector.checks[checkKey(cardServer, DEFAULT_ACCOUNT)] : undefined;
	useEffect(() => {
		if (bot === undefined || cardServer === undefined || cardCheck?.state !== "connected") return;
		const key = `${bot.slug}@${cardServer}`;
		if (cardAsked.current === key) return;
		cardAsked.current = key;
		void connector.enableForCard(bot, cardServer, DEFAULT_ACCOUNT);
	}, [bot, cardServer, cardCheck, connector]);

	const phase = listPhase(connector.servers, connector.error);

	useEffect(() => {
		if (connector.servers === undefined) return;
		onConnectedChange?.({
			icons: connectedIcons(
				connector.servers,
				connector.checks,
				connector.presets,
				connector.statuses,
			),
			pendingServerKeys: pendingConnectedKeys(connector.servers, connector.checks),
		});
	}, [
		connector.servers,
		connector.checks,
		connector.presets,
		connector.statuses,
		onConnectedChange,
	]);

	/**
	 * The app page's per-tool level menus: the same write path as `BotConnectors.tsx` (`setBotToolAndCommit` /
	 * `setBotToolGroupAndCommit`), reading the bot's record as the server has it NOW before PATCHing the full
	 * connector list. Nothing changes here until the server answers, so a refusal leaves every menu where it was and
	 * says why. One save at a time.
	 */
	const [toolSave, setToolSave] = useState<{
		saving: boolean;
		/** The refusal, kept for the server it was about: another app's page does not inherit it. */
		problem?: { server: string; message: string };
	}>({ saving: false });
	const toolSaveLocked = useRef(false);
	const commitToolChange = async (
		server: string,
		task: (slug: string) => Promise<{ ok: boolean; error?: string }>,
	): Promise<void> => {
		if (openBot === undefined || toolSaveLocked.current) return;
		toolSaveLocked.current = true;
		setToolSave({ saving: true });
		try {
			const result = await task(openBot.slug);
			setToolSave(
				result.ok || result.error === undefined
					? { saving: false }
					: { saving: false, problem: { server, message: result.error } },
			);
		} finally {
			toolSaveLocked.current = false;
		}
	};
	/** What the app page needs about the open bot for one server; undefined when no bot is open. */
	const toolsBot = (server: string): ToolsBot | undefined =>
		openBot === undefined
			? undefined
			: {
					name: displayName(openBot),
					entry: toConnectorPatches(openBot.connectors).find((one) => one.server === server),
					status: botConnectorStatus(server, connector.statuses[openBot.slug], openBot.connectors),
					saving: toolSave.saving,
					problem:
						toolSave.problem !== undefined && toolSave.problem.server === server
							? toolSave.problem.message
							: undefined,
					onSetToolMode: (toolName, mode) =>
						void commitToolChange(server, (slug) =>
							setBotToolAndCommit({
								slug,
								server,
								toolName,
								mode,
								readBot,
								patchBot: api.patchBot,
								onChanged: (updated) => onBotChanged?.(updated),
								onUnauthorized,
								// The bots' own states (`statuses`) may have moved with the bot's tools: read the list again, as the page does.
								refreshServers: async () => {
									await connector.reload();
								},
							}),
						),
					onSetGroupMode: (tools, mode) =>
						void commitToolChange(server, (slug) =>
							setBotToolGroupAndCommit({
								slug,
								server,
								tools,
								mode,
								readBot,
								patchBot: api.patchBot,
								onChanged: (updated) => onBotChanged?.(updated),
								onUnauthorized,
								refreshServers: async () => {
									await connector.reload();
								},
							}),
						),
				};
	useEffect(() => {
		if (view.at !== "detail" || matchedApp === undefined) return;
		setHistory((current) => {
			const top = current[current.length - 1];
			if (top?.at !== "detail" || top.server !== view.server) return current;
			return [...current.slice(0, -1), { at: "app", id: matchedApp.id }];
		});
	}, [view, matchedApp]);
	// Back from the app's sign-in: the page of that app opens, and the focus lands on its name, once.
	const returnFocused = useRef(false);
	useEffect(() => {
		if (!returned || app === undefined || returnFocused.current) return;
		returnFocused.current = true;
		focusAfterCommit(() => heading.current);
	}, [returned, app, focusAfterCommit]);
	const activeAppAccount =
		at === "app" && app !== undefined
			? ((view.at === "app" ? view.account : undefined) ??
				openBot?.connectors?.find((one) => one.server === `app-${app.id}`)?.account ??
				app.accounts?.[0] ??
				DEFAULT_ACCOUNT)
			: DEFAULT_ACCOUNT;
	const appAccountConnected =
		at === "app" && app !== undefined
			? isPresetAccountConnected(app, activeAppAccount) && app.state !== "unavailable"
			: false;
	const appServer =
		at === "app" && app !== undefined && appAccountConnected ? `app-${app.id}` : undefined;
	const appCheck =
		appServer !== undefined ? connector.checks[checkKey(appServer, activeAppAccount)] : undefined;
	useEffect(() => {
		if (appServer === undefined) return;
		const current = connector.readCheck(appServer, activeAppAccount);
		if (current?.state === "connected" || current?.state === "checking") return;
		void connector.check(appServer, activeAppAccount, current !== undefined);
	}, [appServer, activeAppAccount, connector.readCheck, connector.check]);

	/** The app's name in the top bar once its own title has scrolled out of sight (Grok Bot does the same). */
	const sheet = useRef<HTMLDialogElement | null>(null);
	const [titleGone, setTitleGone] = useState(false);
	const barTitle = at === "app" ? app?.label : at === "google" ? "Google setup" : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the title element changes with the screen, not with a ref.
	useEffect(() => {
		setTitleGone(false);
		const title = heading.current;
		const root = sheet.current;
		if (barTitle === undefined || !title || !root || typeof IntersectionObserver === "undefined")
			return;
		const watch = new IntersectionObserver(
			([entry]) => setTitleGone(entry?.isIntersecting === false),
			{
				root,
				// 72px = the sticky bar (32px sheet padding + 36px button + 8px padding-bottom, web/app.css .connect-apps.sub .connect-head).
				// The sticky bar covers the top of the sheet: the title is gone once it slides under it.
				rootMargin: "-72px 0px 0px 0px",
			},
		);
		watch.observe(title);
		return () => watch.disconnect();
	}, [barTitle, phase]);

	/** One screen further in: the opener (the control that was pressed) is remembered for the way back. */
	const forward = (next: ConnectView): void => {
		opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		// Entering the setup page counts as a visit in the same commit as the route change so `useGoogleSetup` reads once.
		if (next.at === "google") setGoogleVisit((seen) => seen + 1);
		// A new screen is a new page: the list's scroll must not hide its heading under the sticky bar.
		sheet.current?.scrollTo({ top: 0 });
		setHistory((current) => [...current, next]);
		focusAfterCommit(() => heading.current);
	};

	/** One screen back: the focus returns to the control that led here, or to the heading when that control has gone. */
	const back = (): void => {
		const had = opener.current;
		const rowLeft =
			view.at === "app"
				? `.connect-row[data-app-id="${CSS.escape(view.id)}"] button`
				: view.at === "detail"
					? `.connect-row[data-server="${CSS.escape(view.server)}"] button`
					: view.at === "google"
						? `.connect-row[data-google-setup="true"] button`
						: undefined;
		setHistory((current) => (current.length > 1 ? current.slice(0, -1) : current));
		focusAfterCommit(() => {
			// The list unmounted while the app's page was open, so its old button cannot be connected: find the same app's
			// new row button instead. When that app is no longer listed, the list's Search is the fallback.
			const pill =
				rowLeft === undefined ? undefined : sheet.current?.querySelector<HTMLElement>(rowLeft);
			return (
				pill ??
				(had?.isConnected ? had : (heading.current ?? searchField.current ?? closeButton.current))
			);
		});
	};

	/**
	 * The screen before this one, after the open app has gone: the row that opened it went with it, so the focus lands on
	 * the first row left — and on Close when that was the last app (review M4).
	 */
	const backAfterRemoval = (): void => {
		setHistory((current) => (current.length > 1 ? current.slice(0, -1) : current));
		focusAfterCommit(
			() =>
				document.querySelector<HTMLElement>(".connect-apps .connect-row button") ??
				closeButton.current ??
				undefined,
		);
	};

	/** The list, from anywhere (Clear, an emptied search field). */
	const toList = (): void => {
		setQuery("");
		setHistory([{ at: "list" }]);
		focusAfterCommit(() => searchField.current);
	};

	/** Typing in the box is a screen of its own (Grok Bot's search view); emptying it goes back to the list. */
	const search = (value: string): void => {
		setQuery(value);
		if (value === "") {
			toList();
			return;
		}
		if (view.at !== "search") {
			forward({ at: "search" });
			focusAfterCommit(() => headerSearch.current);
		}
	};

	const appView = (preset: ConnectorPresetInfo, account: string): PresetView => {
		const googleApp = isGoogleApp(preset.id);
		const clientMissing = googleApp && google.client?.state === "missing";
		const googleError =
			googleApp && google.client?.state === "error"
				? googleVaultErrorText(google.check, preset.id)
				: undefined;
		return appPresetView(preset, {
			statuses: connector.statuses,
			checks: connector.checks,
			account,
			attempt: attempts[checkKey(preset.id, account)],
			loopback,
			// No client saved (D2, §5): a GOOGLE app's page says "Set up Google first" and its button opens the setup page.
			// Todoist, Notion and Linear never use that client, so their pages are untouched. Vault error shows the check sentence.
			...(clientMissing ? { needsGoogleSetup: true } : {}),
			...(googleError === undefined ? {} : { googleError }),
		});
	};
	const setOutcome = (id: string, account: string, attempt: PresetAttempt | undefined): void =>
		setAttempts((current) => {
			const next = { ...current };
			const key = checkKey(id, account);
			if (attempt === undefined) delete next[key];
			else next[key] = attempt;
			return next;
		});
	const listAttempts = Object.fromEntries(
		Object.entries(attempts).map(([key, value]) => {
			const sep = key.lastIndexOf("@");
			return [sep >= 0 ? key.slice(0, sep) : key, value] as const;
		}),
	);

	/** What a Google app's page shows beyond the catalog (§4–§5, §9); undefined for Todoist, Notion and Linear. */
	const googleFor = (preset: ConnectorPresetInfo): AppGoogle | undefined => {
		const view = appGoogleView(
			preset.id,
			google.client,
			google.check,
			connector.statuses,
			Date.now(),
		);
		if (view === undefined) return undefined;
		return {
			...(view.needsSetup ? { setupFirst: true as const } : {}),
			...(view.lastWorked === undefined ? {} : { lastWorked: view.lastWorked }),
			...(view.activation === undefined ? {} : { activation: view.activation }),
			suggestDrive:
				view.suggestDrive &&
				!connector.presets.some((one) => one.id === "google-drive" && one.connected),
			onOpenSetup: () => forward({ at: "google" }),
		};
	};

	const manage = (
		<>
			<ManageView
				servers={servers}
				checks={connector.checks}
				presets={connector.presets}
				statuses={connector.statuses}
				onOpen={(name) => forward({ at: "detail", server: name, account: DEFAULT_ACCOUNT })}
				onOpenApp={(id) => forward({ at: "app", id })}
				headingRef={heading}
			/>
			<AppPacksSection
				key={packRefresh}
				onOpenPack={(id) => forward({ at: "pack", id })}
				onUnauthorized={onUnauthorized}
			/>
		</>
	);

	return (
		<Modal
			labelledBy="connect-apps-title"
			// The sentence is only in the list (the skeleton has it not yet): a describedBy that pointed at nothing would be
			// a broken reference, not a description.
			describedBy={at === "list" && phase === "ready" ? "connect-apps-intro" : undefined}
			className={at === "list" ? "modal connect-apps" : "modal connect-apps sub"}
			dialogRef={sheet}
			onClose={onClose}
		>
			<div className="modal-head connect-head">
				{at === "list" ? null : (
					<button
						type="button"
						className="ghost icon-btn back-arrow"
						aria-label={tr("Back to apps")}
						onClick={() => {
							if (at === "search") toList();
							else back();
						}}
					>
						<Icon name="arrow-left" />
					</button>
				)}
				{at === "search" ? (
					<>
						<SearchField fieldRef={headerSearch} query={query} onQuery={search} />
						<button type="button" className="ghost small" onClick={toList}>
							{tr("Clear")}
						</button>
					</>
				) : at === "list" && phase === "ready" ? (
					<SearchField fieldRef={searchField} query={query} onQuery={search} />
				) : (
					<h2 id="connect-apps-title">{tr("Connect apps")}</h2>
				)}
				{at === "search" ? (
					<h2 id="connect-apps-title" className="sr-only">
						{tr("Connect apps")}
					</h2>
				) : null}
				{barTitle !== undefined ? (
					<span className="connect-bar-title" aria-hidden="true" hidden={!titleGone}>
						{barTitle}
					</span>
				) : null}
				<button type="button" className="ghost icon-btn" ref={closeButton} onClick={onClose}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			{connector.notice ? <Alert message={connector.notice} tone="note" live /> : null}
			{connector.enabledFor ? (
				<p className="hint connect-for-bot">
					{tr("Enabled for {bot}", { bot: connector.enabledFor.bot })}
				</p>
			) : bot ? (
				<p className="hint connect-for-bot">{tr("For {bot}", { bot: bot.name })}</p>
			) : null}
			{phase === "loading" ? (
				<div className="skeleton line" />
			) : phase === "failed" ? (
				<LoadFailure reason={connector.error} onRetry={() => void connector.reload()} />
			) : at === "search" ? (
				<SearchView
					servers={servers}
					checks={connector.checks}
					query={query}
					onOpen={(name) => forward({ at: "detail", server: name, account: DEFAULT_ACCOUNT })}
					headingRef={heading}
				/>
			) : at === "list" ? (
				<ListView
					servers={servers}
					presets={connector.presets}
					statuses={connector.statuses}
					outcomes={presetOutcomes(listAttempts)}
					googleClientMissing={google.client?.state === "missing"}
					loopback={loopback}
					onOpenApp={(id) => forward({ at: "app", id })}
					onOpenGoogle={() => forward({ at: "google" })}
					onOpenSecureAccess={onOpenSecureAccess}
					checks={connector.checks}
					query={query}
					onQuery={search}
					searchRef={searchField}
					searchInHead
					onOpen={(name) => forward({ at: "detail", server: name, account: DEFAULT_ACCOUNT })}
					onManage={() => forward({ at: "manage" })}
					onAdded={connector.addServer}
					onUnauthorized={onUnauthorized}
				/>
			) : at === "manage" ? (
				manage
			) : at === "pack" && view.at === "pack" ? (
				<AppPackDetail
					key={view.id}
					packId={view.id}
					openBot={openBot}
					statuses={connector.statuses}
					onBotChanged={onBotChanged}
					onPackChanged={async () => {
						setPackRefresh((n) => n + 1);
						await connector.reload();
					}}
					onRemoved={() => {
						setPackRefresh((n) => n + 1);
						back();
					}}
					onUnauthorized={onUnauthorized}
					headingRef={heading}
				/>
			) : at === "google" ? (
				<GoogleSetup
					origin={typeof window === "undefined" ? "" : window.location.origin}
					client={google.client}
					check={google.check}
					checkError={google.error}
					checking={google.checking}
					saving={google.saving}
					problem={google.problem}
					justSaved={google.justSaved}
					justRemoved={google.justRemoved}
					onSave={google.save}
					onRemove={google.remove}
					onTest={google.test}
					headingRef={heading}
				/>
			) : app ? (
				<AppDetail
					key={`${app.id}@${activeAppAccount}`}
					preset={app}
					view={appView(app, activeAppAccount)}
					account={activeAppAccount}
					accounts={connector.accounts[`app-${app.id}`] ?? [DEFAULT_ACCOUNT]}
					onPickAccount={(account) => {
						setHistory((current) => [...current.slice(0, -1), { at: "app", id: app.id, account }]);
					}}
					onAddAccount={(account) => {
						connector.addPresetAccount(app.id, account);
						setHistory((current) => [...current.slice(0, -1), { at: "app", id: app.id, account }]);
					}}
					catalog={appCheck?.state === "connected" ? appCheck.catalog : undefined}
					toolsState={
						appServer === undefined
							? undefined
							: appCheck === undefined || appCheck.state === "checking"
								? "loading"
								: appCheck.state === "needs-credential"
									? "needs-credential"
									: appCheck.state === "unavailable"
										? "unavailable"
										: undefined
					}
					toolsError={
						appCheck?.state === "unavailable" && appCheck.reach === "pi-bot"
							? UNREACHABLE_PI_BOT
							: undefined
					}
					openBot={openBot}
					bots={bots}
					onCommitConnectors={({ slug, current, build, applyOptimistic, rollback }) =>
						commitOptimisticBotConnectors({
							slug,
							current,
							build,
							applyOptimistic,
							rollback,
							readBot,
							patchBot: api.patchBot,
							onChanged: (updated) => onBotChanged?.(updated),
							onUnauthorized,
							refreshServers: async () => {
								await connector.reload();
							},
						})
					}
					headingRef={heading}
					onConnect={async () => {
						// Same tab: the app's sign-in page, then the callback page brings the person back here. The card's bot is
						// remembered for that return (once, this tab, until this attempt ends) so the app's page offers ITS
						// switches; nothing is switched on by the return itself.
						const attempt = await connectPreset(app.id, {
							start: (id) => api.startConnectorOAuth(id, activeAppAccount),
							navigate: (url) => window.location.assign(url),
							onRedirect: (go) =>
								rememberLaunch(browserImportStorage(), {
									presetId: app.id,
									...(bot ? { bot: bot.slug } : {}),
									expiresAt: go.expiresAt ?? Date.now() + OAUTH_LAUNCH_TTL_MS,
								}),
						});
						setOutcome(app.id, activeAppAccount, attempt);
						return attempt === undefined;
					}}
					onDisconnect={async () => {
						await api.disconnectConnectorOAuth(app.id, activeAppAccount);
						connector.clearCheck(`app-${app.id}`, activeAppAccount);
						setOutcome(app.id, activeAppAccount, undefined);
						await connector.reload();
					}}
					onUnauthorized={onUnauthorized}
					onOpenSecureAccess={
						attempts[checkKey(app.id, activeAppAccount)]?.outcome === "unavailable-here"
							? onOpenSecureAccess
							: undefined
					}
					google={googleFor(app)}
				/>
			) : detail ? (
				<DetailView
					server={detail}
					account={view.at === "detail" ? view.account : DEFAULT_ACCOUNT}
					accounts={connector.accounts[detail.name] ?? [DEFAULT_ACCOUNT]}
					check={
						connector.checks[
							checkKey(detail.name, view.at === "detail" ? view.account : DEFAULT_ACCOUNT)
						]
					}
					stored={
						view.at === "detail" && connector.known[checkKey(detail.name, view.account)] === true
					}
					bot={toolsBot(detail.name)}
					headingRef={heading}
					onPick={(account) => {
						// Another account of the same screen: a replacement, not another step of the history.
						setHistory((current) => [
							...current.slice(0, -1),
							{ at: "detail", server: detail.name, account },
						]);
						void connector.check(detail.name, account);
					}}
					onAddAccount={(account) => {
						connector.addAccount(detail.name, account);
						setHistory((current) => [
							...current.slice(0, -1),
							{ at: "detail", server: detail.name, account },
						]);
					}}
					onSave={async (secret) => {
						const account = view.at === "detail" ? view.account : DEFAULT_ACCOUNT;
						await connector.saveSecret(detail.name, account, secret);
						// Review M4: a card is per bot, so the save also switches the app on for that bot.
						if (bot) await connector.enableForCard(bot, detail.name, account);
					}}
					onRemoveSecret={() =>
						connector.removeSecret(
							detail.name,
							view.at === "detail" ? view.account : DEFAULT_ACCOUNT,
						)
					}
					onRemoveServer={async () => {
						await connector.removeServer(detail.name);
						backAfterRemoval();
					}}
					onUnauthorized={onUnauthorized}
				/>
			) : null}
		</Modal>
	);
}
