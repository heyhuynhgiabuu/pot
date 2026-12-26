// Connector state & mutation hook for the Connect apps dialog.
import { useCallback, useEffect, useRef, useState } from "react";
import {
	api,
	type BotInfo,
	type ConnectorPresetInfo,
	type ConnectorServerInfo,
	type ConnectorStatusInfo,
} from "../api.ts";
import { appLabel } from "../cards.ts";
import {
	type CheckStore,
	type ConnectCardBot,
	type ConnectorListLoader,
	checkKey,
	createConnectorChecks,
	createConnectorListLoader,
	createConnectorWrites,
	DEFAULT_ACCOUNT,
	enableServerForConnectCard,
	listedAccounts,
	type ServerCheck,
	shouldEnableForCard,
	withoutServerKeys,
} from "../connectors.ts";
import { type AddBody, readBot } from "./shared.tsx";

/** The account ids known for a server, plus `account`. */
function withAccount(accounts: readonly string[], account: string): readonly string[] {
	return accounts.includes(account) ? accounts : [...accounts, account];
}

/**
 * The servers, their states and the calls that change them: one per open dialog.
 *
 * The checks themselves are `createConnectorChecks` (connectors.ts) so that its ordering rule — a forced attempt beats one
 * already in flight — is tested with promises a test controls rather than in a browser. `onBotChanged` is App's: a card's
 * save hands it the bot the server answered with, so the dialog (and Settings) draw the record of now, not the one from
 * before the save.
 */
export function useConnectors(
	onUnauthorized: () => void,
	onBotChanged: ((bot: BotInfo) => void) | undefined,
) {
	const [servers, setServers] = useState<ConnectorServerInfo[] | undefined>();
	/** The app catalog (docs/app-catalog-design.md PR A): its own list, apart from `servers`, so nothing that runs per server
	 * — the `tools/list` checks below, the search, Manage — ever takes a preset for one. */
	const [presets, setPresets] = useState<ConnectorPresetInfo[]>([]);
	/** What each bot's connectors report (an app's "sign in again" and "can't reach" come from here). */
	const [statuses, setStatuses] = useState<Record<string, ConnectorStatusInfo[]>>({});
	const [checks, setChecks] = useState<Record<string, ServerCheck>>({});
	const [accounts, setAccounts] = useState<Record<string, readonly string[]>>({});
	/** Accounts whose key this dialog stored. The API never says whether one exists (no route reports one), so only a
	 * save made here proves it; a connected server that takes a key also offers Remove (`canRemoveKey`). */
	const [known, setKnown] = useState<Record<string, boolean>>({});
	const [error, setError] = useState<string | undefined>();
	/** Something that happened after an action of the owner's and is not about the list itself (a removal whose reload
	 * failed, a key that was already gone). Shown as a quiet note, and dropped on the next action. */
	const [notice, setNotice] = useState<string | undefined>();

	// Built once: its own refs are the bookkeeping (in flight pairs, generations).
	// The 409 an account without a key answers is the DESIGNED state signal (`checkFailed`: no route says whether a key
	// exists), and the browser logs any non-2xx request as an error line: that line is how the row learns "Needs a key".
	const store = useRef<CheckStore | null>(null);
	if (store.current === null)
		store.current = createConnectorChecks(
			(server, account) => api.connectorTools(server, account),
			(key, next) => setChecks((current) => ({ ...current, [key]: next })),
			onUnauthorized,
		);

	/** Ask a server for its tools as one account: the answer IS the state (connected / needs a key / unavailable). */
	const check = useCallback(
		(server: string, account: string, force?: boolean) =>
			store.current?.check(server, account, force) ?? Promise.resolve(),
		[],
	);
	const readCheck = useCallback(
		(server: string, account: string) => store.current?.read(server, account),
		[],
	);
	const clearCheck = useCallback((server: string, account?: string) => {
		store.current?.clear(server, account);
		setChecks((current) => {
			if (account === undefined) return withoutServerKeys(current, server);
			const key = checkKey(server, account);
			if (!(key in current)) return current;
			const next = { ...current };
			delete next[key];
			return next;
		});
	}, []);

	// Built once too: the list's own bookkeeping (only the newest of overlapping requests may write), apart from React.
	const lister = useRef<ConnectorListLoader | null>(null);
	if (lister.current === null)
		lister.current = createConnectorListLoader(() => api.connectorServers(), {
			apply: (answer) => {
				setServers(answer.servers);
				setPresets(answer.presets);
				setStatuses(answer.statuses);
				// Every server starts on its default account; ids added here are kept while the dialog is open, and the accounts the
				// bots' connectors use are listed too (a bot's tools are changed only on its own account's page).
				setAccounts((current) => {
					const next: Record<string, readonly string[]> = {};
					for (const server of answer.servers)
						next[server.name] = listedAccounts(
							server.name,
							answer.statuses,
							current[server.name] ?? [],
						);
					for (const preset of answer.presets) {
						const serverName = `app-${preset.id}`;
						const seed = [...(preset.accounts ?? []), ...(current[serverName] ?? [])];
						next[serverName] = listedAccounts(serverName, answer.statuses, seed);
					}
					return next;
				});
			},
			error: setError,
			onUnauthorized,
		});

	/** The owner's list, or undefined when it could not be read (the reason is in `error`). */
	const load = useCallback(
		(): Promise<ConnectorServerInfo[] | undefined> =>
			lister.current?.load() ?? Promise.resolve(undefined),
		[],
	);

	// The list, then every server's own state on its default account (in parallel: each is one handshake).
	useEffect(() => {
		void load().then((list) => {
			for (const server of list ?? []) void check(server.name, DEFAULT_ACCOUNT);
		});
	}, [load, check]);

	/** Another account of a server: an id only, and the vault keeps its key under it. */
	const addAccount = (server: string, account: string): void => {
		setAccounts((current) => ({
			...current,
			[server]: withAccount(current[server] ?? [], account),
		}));
		void check(server, account);
	};

	/** Another account of a catalog OAuth app: tracked in UI state without probing tools until signed in. */
	const addPresetAccount = (presetId: string, account: string): void => {
		const server = `app-${presetId}`;
		setAccounts((current) => ({
			...current,
			[server]: withAccount(current[server] ?? [DEFAULT_ACCOUNT], account),
		}));
	};

	/** Forget everything kept for one server: its row, its states, its accounts and the keys this dialog stored. */
	const drop = (server: string): void => {
		setServers((current) => (current ?? []).filter((one) => one.name !== server));
		setChecks((current) => withoutServerKeys(current, server));
		setAccounts((current) => withoutServerKeys(current, server));
		setKnown((current) => withoutServerKeys(current, server));
	};

	/** Save, remove and delete: `createConnectorWrites` (connectors.ts), so the ordering rules are a node test's. */
	const writes = createConnectorWrites(
		{
			servers: () => api.connectorServers(),
			putCredential: (server, account, secret) =>
				api.putConnectorCredential(server, account, secret).then(() => {}),
			deleteCredential: (server, account) =>
				api.deleteConnectorCredential(server, account).then(() => {}),
			removeServer: (server) => api.removeConnectorServer(server).then(() => {}),
		},
		{
			check: (server, account, force) => check(server, account, force),
			known: (server, account, stored) =>
				setKnown((current) => ({ ...current, [checkKey(server, account)]: stored })),
			reload: load,
			dropped: drop,
			note: setNotice,
		},
	);

	/**
	 * Review M4: a card opened this dialog for one bot, so saving its key (or finding the app already connected) also
	 * switches the app ON for that bot — through `PATCH /api/bots/:slug { connectors }`, the per-bot API of slice 5b.
	 * Without it the bot would read "available to connect" on its next turn and ask again, the re-ask loop P0-2 forbids.
	 */
	const [enabledFor, setEnabledFor] = useState<{ server: string; bot: string } | undefined>();
	const enableForCard = async (
		bot: ConnectCardBot,
		server: string,
		account: string,
	): Promise<void> => {
		const check = store.current?.read(server, account);
		if (!shouldEnableForCard({ bot, server, check })) return;
		const result = await enableServerForConnectCard(
			{ bot, server, account, ...(check?.state === "connected" ? { catalog: check.catalog } : {}) },
			{
				readBot,
				patchBot: (slug, change) => api.patchBot(slug, change),
				// The bot the server answered with goes to App at once: a tool switched on another app's page a moment later must
				// not be saved over the list from before this one.
				onChanged: (updated) => onBotChanged?.(updated),
				onUnauthorized,
				refreshServers: async () => {
					await load();
				},
			},
		);
		if (result.state === "failed")
			setNotice(
				`${bot.name} could not be given ${appLabel(server)}${result.error ? `: ${result.error}` : "."}`,
			);
		else setEnabledFor({ server, bot: bot.name });
	};

	const addServer = async (body: AddBody): Promise<void> => {
		setNotice(undefined);
		const { server } = await api.addConnectorServer(body);
		setServers((current) => [...(current ?? []).filter((one) => one.name !== server.name), server]);
		setAccounts((current) => ({
			...current,
			[server.name]: withAccount(current[server.name] ?? [], DEFAULT_ACCOUNT),
		}));
		void check(server.name, DEFAULT_ACCOUNT);
	};

	return {
		servers,
		presets,
		statuses,
		checks,
		accounts,
		known,
		error,
		notice,
		setNotice,
		check,
		readCheck,
		clearCheck,
		addAccount,
		addPresetAccount,
		saveSecret: writes.saveSecret,
		removeSecret: writes.removeSecret,
		addServer,
		removeServer: writes.removeServer,
		reload: load,
		enableForCard,
		enabledFor,
	};
}
