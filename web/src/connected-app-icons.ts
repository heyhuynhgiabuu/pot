// Sidebar connected-apps pill state and remembered custom server keys (split from connectors.ts so ConnectApps stays lazy).
import type { ConnectorPresetIcon } from "../../src/shared/connector-presets.ts";
import type { ConnectorPresetInfo, ConnectorServerInfo, ConnectorStatusInfo } from "./api.ts";

/** What the bots say about an app (`statuses` of the servers list): a sign-in that must be redone, or an app out of reach. */
export function presetProblem(
	statuses: Record<string, readonly ConnectorStatusInfo[]>,
	presetId: string,
	account?: string,
): "reconnect" | "unavailable" | undefined {
	const mine = Object.values(statuses)
		.flat()
		.filter(
			(one) =>
				one.server === `app-${presetId}` && (account === undefined || one.account === account),
		);
	if (mine.some((one) => one.state === "reconnect")) return "reconnect";
	return mine.some((one) => one.state === "unavailable") ? "unavailable" : undefined;
}

/** Whether a catalog app's row reads "Connected": the same rule as the row, so the count can never disagree with it. */
export function isPresetConnected(
	preset: ConnectorPresetInfo,
	statuses: Record<string, readonly ConnectorStatusInfo[]> = {},
): boolean {
	return (
		preset.state !== "unavailable" &&
		preset.connected &&
		presetProblem(statuses, preset.id) === undefined
	);
}

/** One item in a connected-apps icon stack: a catalog app's logo or a hand-added server's globe. */
export type ConnectedAppIcon = { key: string; icon: "globe" | ConnectorPresetIcon };

/** A dialog snapshot lifted to the app shell: settled icons plus server keys whose probe has not settled yet. */
export type ConnectedAppsSnapshot = {
	icons: readonly ConnectedAppIcon[];
	pendingServerKeys: readonly string[];
};

/**
 * Merge a dialog snapshot into the app shell's connected icon list: presets and settled custom servers come from
 * `update.icons`, while any previously lifted `server:*` icon whose probe is still pending (`undefined` or `"checking"`)
 * is preserved so reopening and quickly closing the dialog never drops known globes.
 */
export function mergeConnectedApps(
	previous: readonly ConnectedAppIcon[],
	update: ConnectedAppsSnapshot,
): ConnectedAppIcon[] {
	const pending = new Set(update.pendingServerKeys);
	const seen = new Set(update.icons.map((item) => item.key));
	const kept: ConnectedAppIcon[] = [];
	for (const item of previous) {
		if (!item.key.startsWith("server:") || !pending.has(item.key) || seen.has(item.key)) continue;
		seen.add(item.key);
		kept.push(item);
	}
	return [...update.icons, ...kept];
}

/** App shell state for the sidebar connected-apps pill icons. */
export type ConnectedAppsState = {
	icons: ConnectedAppIcon[];
	/** True once ConnectAppsDialog has lifted its computed state: late startup reads must not overwrite it. */
	lifted: boolean;
};

/** Initial empty state before startup status or dialog updates arrive. */
export const CONNECTED_APPS_START: ConnectedAppsState = { icons: [], lifted: false };

/** Storage key for remembered hand-added `server:<name>` icon keys. */
export const REMEMBERED_SERVERS_KEY = "pibot.connected-servers";

type RememberStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultRememberStore(): RememberStore | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined;
	}
}

/**
 * Parse remembered `server:<name>` keys from storage. Corrupt JSON, non-arrays, non-strings, and any key not naming
 * a `server:<name>` are ignored safely.
 */
export function parseRememberedServers(raw: string | null | undefined): string[] {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const seen = new Set<string>();
	for (const item of parsed) {
		if (typeof item === "string" && item.startsWith("server:") && item.length > "server:".length)
			seen.add(item);
	}
	return [...seen];
}

/** Read remembered `server:<name>` keys from localStorage (missing/corrupt/blocked -> `[]`). */
export function loadRememberedServers(
	store: RememberStore | undefined = defaultRememberStore(),
): string[] {
	try {
		return parseRememberedServers(store?.getItem(REMEMBERED_SERVERS_KEY));
	} catch {
		return [];
	}
}

/**
 * Persist only the settled `server:<name>` keys (names + `"server:"` prefix only — never URLs, accounts, or secrets)
 * so hand-added globes survive a page reload until the dialog probes them again.
 */
export function saveRememberedServers(
	icons: readonly ConnectedAppIcon[],
	store: RememberStore | undefined = defaultRememberStore(),
): void {
	const keys = [
		...new Set(
			icons
				.map((item) => item.key)
				.filter((key) => key.startsWith("server:") && key.length > "server:".length),
		),
	];
	try {
		if (keys.length === 0) store?.removeItem(REMEMBERED_SERVERS_KEY);
		else store?.setItem(REMEMBERED_SERVERS_KEY, JSON.stringify(keys));
	} catch {}
}

/** Forget remembered server keys (on sign-out). */
export function clearRememberedServers(
	store: RememberStore | undefined = defaultRememberStore(),
): void {
	try {
		store?.removeItem(REMEMBERED_SERVERS_KEY);
	} catch {}
}

/** Actions handled by `connectedAppsReducer`. */
export type ConnectedAppsAction =
	| {
			type: "startup";
			presets: readonly ConnectorPresetInfo[];
			statuses: Record<string, readonly ConnectorStatusInfo[]>;
			servers?: readonly ConnectorServerInfo[];
			rememberedServerKeys?: readonly string[];
	  }
	| { type: "dialog"; snapshot: ConnectedAppsSnapshot; rememberedServerKeys?: readonly string[] }
	| { type: "sign-out" };

/**
 * App shell's connected-apps state: startup seeds authoritative presets/statuses plus any remembered `server:<name>`
 * icons that are still present in `servers` (dropping removed ones), unless the dialog already lifted; sign-out resets.
 */
export function connectedAppsReducer(
	state: ConnectedAppsState,
	action: ConnectedAppsAction,
): ConnectedAppsState {
	switch (action.type) {
		case "startup": {
			if (state.lifted) return state;
			const remembered = new Set(action.rememberedServerKeys ?? []);
			const servers = (action.servers ?? [])
				.filter((server) => remembered.has(`server:${server.name}`))
				.map((server) => ({ key: `server:${server.name}`, icon: "globe" as const }));
			return {
				icons: [
					...action.presets
						.filter((preset) => isPresetConnected(preset, action.statuses))
						.map((preset) => ({ key: `preset:${preset.id}`, icon: preset.icon })),
					...servers,
				],
				lifted: false,
			};
		}
		case "dialog": {
			// Before the first lift the remembered names are still the best guess (the dialog can lift before startup's
			// list arrives, e.g. right after an app sign-in returns); pending probes keep them until they settle.
			const remembered = state.lifted
				? []
				: (action.rememberedServerKeys ?? [])
						.filter((key) => key.startsWith("server:"))
						.map((key) => ({ key, icon: "globe" as const }));
			return {
				icons: mergeConnectedApps([...state.icons, ...remembered], action.snapshot),
				lifted: true,
			};
		}
		case "sign-out":
			return CONNECTED_APPS_START;
	}
}
