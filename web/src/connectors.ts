// The Connect apps dialog's own logic (docs/connectors-design.md slice 5a): pure, so a node test needs no DOM — the rules
// for a row's state and its words, the search, the account ids, the two forms' reducers (a credential's state is a reducer
// so that "saved" provably clears what was typed from the client's state) and the plain-text naming of a server's tools.
//
// Nothing here fetches a route of its own: the dialog (ConnectApps.tsx) hands the slice-4 calls it needs to
// `createConnectorChecks`, so every rule below — the states, the ordering of handshakes, the forms — is a node test's to
// drive with a fake `tools` function and no DOM.

import { KEY_REFUSED_PHRASE } from "../../src/shared/connector-key-words.ts";
import { GOOGLE_CLIENT_MISSING_TEXT } from "../../src/shared/google-errors.ts";
import type { ConnectorCatalog as ApiConnectorCatalog } from "./api.ts";
import {
	ApiError,
	type BotConnectorInfo,
	type BotConnectorPatch,
	type BotInfo,
	type ConnectorPresetInfo,
	type ConnectorServerInfo,
	type ConnectorServersInfo,
	type ConnectorStatusInfo,
	type ConnectorToolInfo,
	type ConnectorToolMode,
	UnauthorizedError,
} from "./api.ts";
import { appLabel } from "./cards.ts";
import { type ConnectedAppIcon, isPresetConnected } from "./connected-app-icons.ts";
import { setAppToolGroupMode, setAppToolMode } from "./permission-modes.ts";

export {
	CONNECTED_APPS_START,
	type ConnectedAppIcon,
	type ConnectedAppsAction,
	type ConnectedAppsSnapshot,
	type ConnectedAppsState,
	clearRememberedServers,
	connectedAppsReducer,
	isPresetConnected,
	loadRememberedServers,
	mergeConnectedApps,
	parseRememberedServers,
	presetProblem,
	REMEMBERED_SERVERS_KEY,
	saveRememberedServers,
} from "./connected-app-icons.ts";

/** The account a server uses when the owner adds none; the same id the server's vault key starts with. */
export const DEFAULT_ACCOUNT = "default";

/**
 * What the dialog knows about one server's tools right now. It is the answer to `GET …/servers/:server/tools` for the
 * account shown — NOT the `statuses` of `GET /api/connectors/servers`, which are per bot: a server no bot uses has no
 * status at all, and "Connected" here means what it means in Grok Bot's dialog, "this app answers with its tools".
 */
export type ServerCheck =
	| { state: "checking" }
	| {
			state: "connected";
			catalog: { read: ConnectorToolInfo[]; write: ConnectorToolInfo[] };
	  }
	| { state: "needs-credential"; detail?: string }
	/** `reach: "pi-bot"` when the request to pi-bot itself could not be made (a fetch `TypeError`): nothing is known
	 * about the app then, and saying it "did not answer" would blame the wrong party. */
	| { state: "unavailable"; detail?: string; reach?: "pi-bot" };

export type ServerState = ServerCheck["state"];

/** A server's tools, as `GET …/servers/:server/tools` answers them. */
export type ConnectorCatalog = { read: ConnectorToolInfo[]; write: ConnectorToolInfo[] };

/**
 * Why a check failed, in the dialog's own words. A 409 is the server wanting a (new) key; a request that never reached
 * pi-bot is NOT the app's fault (the browser could not reach us, so nothing is known about it); anything else is "it did
 * not answer".
 */
export function checkFailed(cause: unknown): ServerCheck {
	const detail = cause instanceof Error ? cause.message : String(cause);
	if (cause instanceof ApiError && cause.status === 409)
		return { state: "needs-credential", detail };
	// A fetch that threw before an answer EXISTED is not the app's silence: the browser could not reach pi-bot itself (the
	// dev server restarted, the network went). `ApiError` only exists once a response came back, so anything that is a bare
	// TypeError is ours, not the server's.
	if (cause instanceof TypeError) return { state: "unavailable", detail, reach: "pi-bot" };
	return { state: "unavailable", detail };
}

/**
 * What a person is told when a request to pi-bot itself could not be made (a dropped connection, a dev server that
 * restarted): never "the app didn't answer", because nothing about the app is known.
 */
export const UNREACHABLE_PI_BOT =
	"Pi-bot could not be reached. Check your connection and try again.";

/** One failure, in the words the dialog shows it: a sentence and, when there is one, the reason behind Details. */
export function failureText(cause: unknown): { message: string; details?: string } {
	if (cause instanceof TypeError) return { message: UNREACHABLE_PI_BOT };
	if (cause instanceof Error && cause.message !== "") return { message: cause.message };
	return { message: String(cause) };
}

/**
 * What the dialog draws before it has the servers. `loading` is the skeleton; `failed` is the Alert with its Retry (the
 * first load failing must never leave a skeleton on screen for ever); `ready` is the list, whatever it holds.
 */
export function listPhase(
	servers: readonly ConnectorServerInfo[] | undefined,
	error: string | undefined,
): "loading" | "failed" | "ready" {
	if (servers !== undefined) return "ready";
	return error === undefined ? "loading" : "failed";
}

/**
 * The state in plain words (docs/design.md §10: no technical vocabulary in Simple mode).
 */
export const SERVER_STATE_WORDS: Record<ServerState, string> = {
	checking: "Checking…",
	connected: "Connected",
	"needs-credential": "Needs a key",
	unavailable: "Unavailable",
};

/** Whether a "needs a key" detail is the server's sentence for a saved key it refused (`KEY_REFUSED_PHRASE`), not "no key". */
export function keyRefused(detail: string | undefined): boolean {
	return detail?.includes(KEY_REFUSED_PHRASE) === true;
}

/** The state's words: "Key not accepted" when a key is saved and the app refused it, else `SERVER_STATE_WORDS`. */
export function serverStateText(check: ServerCheck | undefined): string {
	const state = check?.state ?? "checking";
	if (check?.state === "needs-credential" && keyRefused(check.detail)) return "Key not accepted";
	return SERVER_STATE_WORDS[state];
}

/**
 * A catalog app's state in plain words (docs/app-catalog-design.md §7): "Not connected", or the one sentence that says
 * why it cannot be connected here (its name is taken by a custom connection). The sentence is the server's `reason`.
 */
export function presetStateText(preset: ConnectorPresetInfo): string {
	return preset.state === "unavailable" ? (preset.reason ?? "Not available") : "Not connected";
}

/** What the person last learned about an app that the server's list does not say (kept by the dialog, per app). */
export type PresetOutcome = "cancelled" | "expired" | "unavailable-here" | "failed";

/**
 * What a Connect attempt ended as (`connectPreset`): the outcome, and pi-bot's OWN sentence when the server had one —
 * "Set up Google first", or the address Google refuses (docs/google-design.md §5, D5). Never a word a provider sent; the
 * app's page shows it as React text.
 */
export type PresetAttempt = { outcome: PresetOutcome; message?: string };

/**
 * An attempt per app id, as the rows read it: whole, MESSAGE included. A row says pi-bot's own sentence ("Set up Google
 * first", the refused address) rather than the generic "We couldn't reach …", so going back from an app's page does not
 * lose what the owner was just told (review, M10 Google slice C).
 */
export function presetOutcomes(
	attempts: Record<string, PresetAttempt>,
): Record<string, PresetAttempt> {
	return { ...attempts };
}

/** The one button an app's row and page can have. */
export type PresetAction = "Connect" | "Reconnect" | "Disconnect";

/** An app's state as a row and the page draw it: words, a colour class and the button (none = no button). */
export type PresetView = { text: string; tone: string; action?: PresetAction };

/** The sentences of docs/app-catalog-design.md §7. The setup sentence is added only where there is no secure address to open. */
const NOT_HERE = "App sign-in isn't available here. Open Pot through its secure address.";
const NOT_HERE_SETUP = "Ask the person who set up Pot to turn on secure access.";

/** An app's state and button, in the words of §7. `loopback`: pi-bot is open on this computer's own address. */
export function presetView(
	preset: ConnectorPresetInfo,
	context: {
		problem?: "reconnect" | "unavailable";
		outcome?: PresetOutcome;
		/** pi-bot's own sentence for the attempt, where it has one: shown INSTEAD of the generic words below. */
		message?: string;
		loopback?: boolean;
		/** The Google client was checked and is missing, so this Google app cannot sign in yet. */
		needsGoogleSetup?: boolean;
	} = {},
): PresetView {
	const { problem, outcome, message, loopback } = context;
	const unreachable = `We couldn't reach ${preset.label}. Try again in a moment.`;
	if (preset.state === "unavailable")
		return { text: preset.reason ?? "Not available", tone: "unavailable" };
	if (context.needsGoogleSetup === true && !preset.connected)
		return { text: GOOGLE_CLIENT_MISSING_TEXT, tone: "not-connected" };
	if (preset.connected) {
		if (problem === "reconnect")
			return {
				text: `${preset.label} needs you to sign in again.`,
				tone: "needs-credential",
				action: "Reconnect",
			};
		if (problem === "unavailable")
			return { text: unreachable, tone: "unavailable", action: "Disconnect" };
		return { text: "Connected", tone: "connected", action: "Disconnect" };
	}
	if (outcome === "unavailable-here")
		return {
			text: message ?? (loopback ? `${NOT_HERE} ${NOT_HERE_SETUP}` : NOT_HERE),
			tone: "unavailable",
		};
	if (outcome === "cancelled")
		return {
			text: "Sign-in was cancelled. Nothing changed.",
			tone: "not-connected",
			action: "Connect",
		};
	if (outcome === "expired")
		return {
			text: "Sign-in took too long. Please try again.",
			tone: "not-connected",
			action: "Connect",
		};
	if (outcome === "failed")
		return { text: message ?? unreachable, tone: "unavailable", action: "Connect" };
	return { text: "Not connected", tone: "not-connected", action: "Connect" };
}

/** The honest note about what a connection can do (§7): the app's own name, and "read-only" where that is true. */
export function presetNote(preset: ConnectorPresetInfo): string {
	// A static-client app's sign-in asks Google for a READ scope only (docs/google-design.md D4). D4's stronger sentence ("the
	// sign-in doesn't allow changes") waits for a write-refusal check against the real server, which has not been run
	// (google-design.md §8 "Still unconfirmed"), so this says only what is known: what the sign-in asks Google for, and that
	// the write tools start off.
	if (preset.readOnlyGrant)
		return `This connection reads your ${preset.label} data. The sign-in asks Google only for read access, and writing tools start off.`;
	return preset.allowWrite
		? `This connection can also change your ${preset.label} data. Writing tools start off; turn them on per bot.`
		: "This connection is read-only.";
}

/** The plain question before an app (or a specific non-default account of it) is disconnected. */
export function disconnectQuestion(preset: ConnectorPresetInfo, account?: string): string {
	const name =
		account !== undefined && account !== DEFAULT_ACCOUNT
			? `${preset.label} (${accountLabel(account)})`
			: preset.label;
	return `Disconnect ${name}? Your bots keep their choices, and you can connect again. Also remove access in ${preset.label}'s own settings.`;
}

/**
 * Connect or Reconnect: ask the server where to send the tab and send it (the same tab: the provider returns to this
 * install). Resolves to what the person must be told when the tab is NOT going anywhere.
 */
export async function connectPreset(
	presetId: string,
	deps: {
		start: (presetId: string) => Promise<{
			kind: string;
			authorizeUrl?: string;
			/** When the server's attempt ends (epoch ms). */
			expiresAt?: number;
			/** pi-bot's own sentence for why the tab goes nowhere ("Set up Google first", the refused address). */
			message?: string;
		}>;
		navigate: (url: string) => void;
		/** Called with the go-ahead, right before the tab leaves (the page forgets everything else). */
		onRedirect?: (answer: { authorizeUrl: string; expiresAt?: number }) => void;
	},
): Promise<PresetAttempt | undefined> {
	const answer = await deps.start(presetId);
	if (answer.kind === "redirect" && answer.authorizeUrl?.startsWith("https://")) {
		deps.onRedirect?.({ authorizeUrl: answer.authorizeUrl, expiresAt: answer.expiresAt });
		deps.navigate(answer.authorizeUrl);
		return undefined;
	}
	const outcome: PresetOutcome = answer.kind === "unavailable" ? "unavailable-here" : "failed";
	return { outcome, ...(answer.message === undefined ? {} : { message: answer.message }) };
}

/** Read/write tool counts formatted for the Information card (e.g. "24 read · 6 write"). */
export function formatToolCount(catalog: ConnectorCatalog): string {
	const parts: string[] = [];
	if (catalog.read.length > 0) parts.push(`${catalog.read.length} read`);
	if (catalog.write.length > 0) parts.push(`${catalog.write.length} write`);
	return parts.length > 0 ? parts.join(" · ") : "None";
}

/**
 * The row's one button. "Connect" where a key is what it needs, "Manage" otherwise (Grok Bot's pair), and "Open
 * settings" where a local permission is what is missing — the case of a Mac app that the helper cannot read yet. pi-bot has
 * no local apps (docs/connectors-design.md: "This Mac" is deferred), so nothing sets `permissionMissing` today: the rule is
 * here, tested, so the list does not have to be rewritten when that slice lands.
 */
export type RowAction = "Connect" | "Manage" | "Open settings";

export function rowButton(state: ServerState, permissionMissing = false): RowAction {
	if (permissionMissing) return "Open settings";
	return state === "needs-credential" ? "Connect" : "Manage";
}

/**
 * The key under which the dialog keeps one server account's check: `server@account`. A server name is `[a-z0-9-]` and an
 * account is `[A-Za-z0-9._-]`, so "@" cannot appear in either and two pairs can never share a key.
 */
export function checkKey(server: string, account: string): string {
	return `${server}@${account}`;
}

/**
 * The state maps with every pair of `server` taken out: a removed server leaves nothing behind (a state kept under its
 * name would answer a server added later under the same name with the old one's tools).
 */
export function withoutServerKeys<T>(states: Record<string, T>, server: string): Record<string, T> {
	const next: Record<string, T> = {};
	for (const [key, value] of Object.entries(states))
		if (!key.startsWith(`${server}@`)) next[key] = value;
	return next;
}

/**
 * The icons of every app that currently reads "Connected": catalog apps first (in catalog order, using their own logo),
 * then hand-added servers (with the globe mark) whose default account answers with its tools. Shared by `ConnectedSummary`
 * in the dialog and the sidebar's "Connect apps" pill so the two always agree.
 */
export function connectedIcons(
	servers: readonly ConnectorServerInfo[],
	checks: Record<string, ServerCheck>,
	presets: readonly ConnectorPresetInfo[] = [],
	statuses: Record<string, readonly ConnectorStatusInfo[]> = {},
): ConnectedAppIcon[] {
	return [
		...presets
			.filter((preset) => isPresetConnected(preset, statuses))
			.map((preset) => ({ key: `preset:${preset.id}`, icon: preset.icon })),
		...servers
			.filter((server) => checks[checkKey(server.name, DEFAULT_ACCOUNT)]?.state === "connected")
			.map((server) => ({ key: `server:${server.name}`, icon: "globe" as const })),
	];
}

/** `server:<name>` keys whose default-account probe is still `undefined` or `"checking"`. */
export function pendingConnectedKeys(
	servers: readonly ConnectorServerInfo[],
	checks: Record<string, ServerCheck>,
): string[] {
	return servers
		.filter((server) => {
			const check = checks[checkKey(server.name, DEFAULT_ACCOUNT)];
			return check === undefined || check.state === "checking";
		})
		.map((server) => `server:${server.name}`);
}

/**
 * How many of the owner's servers answer with their tools, on their default account (the rows' own state), plus any
 * catalog apps whose row currently reads "Connected": the dialog's "N connected" line.
 */
export function connectedCount(
	servers: readonly ConnectorServerInfo[],
	checks: Record<string, ServerCheck>,
	presets: readonly ConnectorPresetInfo[] = [],
	statuses: Record<string, readonly ConnectorStatusInfo[]> = {},
): number {
	return connectedIcons(servers, checks, presets, statuses).length;
}

/** The servers a search leaves: the name, its shown label or the address contains what was typed (ignoring case and surrounding space). */
export function visibleServers(
	servers: readonly ConnectorServerInfo[],
	query: string,
): ConnectorServerInfo[] {
	const needle = query.trim().toLowerCase();
	if (needle === "") return [...servers];
	return servers.filter(
		(server) =>
			server.name.toLowerCase().includes(needle) ||
			appLabel(server.name).toLowerCase().includes(needle) ||
			server.origin.toLowerCase().includes(needle),
	);
}

/**
 * Whether the key form offers Remove: a key this dialog stored, or a server that answers (`connected`) while it is one
 * that takes a key — a key stored before this dialog was opened is exactly that, and it must be revocable.
 */
export function canRemoveKey(props: {
	stored: boolean;
	requiresCredential: boolean;
	check: ServerCheck | undefined;
}): boolean {
	if (props.check?.state === "needs-credential" && keyRefused(props.check.detail)) return true;
	return props.stored || (props.requiresCredential && props.check?.state === "connected");
}

/** The label of one account in the Accounts block: the default one says so. */
export function accountLabel(account: string): string {
	return account === DEFAULT_ACCOUNT ? "Default account" : account;
}

/**
 * The accounts a server's page lists (the Accounts block): the default one, the ids added in this dialog (`current`, kept
 * while it is open) and every account a bot's connector uses for the server (`statuses`, per bot). A bot's tools can be
 * changed only on the page of its own account (`ToolsCard`: a switch's save edits that one connector, whatever account is
 * on screen), so an account a bot uses must be there to choose, default or not.
 */
export function listedAccounts(
	server: string,
	statuses: Record<string, readonly ConnectorStatusInfo[]>,
	current: readonly string[],
): readonly string[] {
	const accounts = current.includes(DEFAULT_ACCOUNT) ? [...current] : [DEFAULT_ACCOUNT, ...current];
	for (const bots of Object.values(statuses))
		for (const one of bots)
			if (one.server === server && !accounts.includes(one.account)) accounts.push(one.account);
	return accounts;
}

/** Letters, digits, ".", "_" and "-", 1 to 64 characters, starting with a letter or digit (`isValidAccount`, server side). */
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Why `id` cannot be another account of this server, or undefined when it can: the server's own rule, checked here so the
 * person hears it before a request is sent, and a repeat of an account already listed.
 */
export function accountProblem(id: string, accounts: readonly string[]): string | undefined {
	const trimmed = id.trim();
	if (trimmed === "") return "Give the account a name.";
	if (!ACCOUNT_PATTERN.test(trimmed))
		return 'Use letters, digits, "." , "_" or "-" only, starting with a letter or a digit.';
	if (accounts.includes(trimmed)) return "That account is already in the list.";
	return undefined;
}

/**
 * Whether a refusal from `POST /api/connectors/servers` is the IP-literal rule (SSRF, review M1): the address names an
 * address, not a name, and the owner has to say `allowPrivate: true` for it. That is the only case the tick appears in,
 * because it is the only case where the owner's own acceptance is what the server waits for.
 */
export function ipLiteralRefused(message: string): boolean {
	return /may not name an IP address/i.test(message);
}

/** One group of a server's tools, as the detail view lists them (read-only here; the toggles are slice 5b). */
export type ToolGroup = { id: "read" | "write"; title: string; tools: ConnectorToolInfo[] };

/** A catalog grouped Reads then Writes, without an empty group (the way a new connector pre-fills them, decision D2). */
export function toolGroups(catalog: {
	read: ConnectorToolInfo[];
	write: ConnectorToolInfo[];
}): ToolGroup[] {
	const groups: ToolGroup[] = [
		{ id: "read", title: "Reads", tools: catalog.read },
		{ id: "write", title: "Writes", tools: catalog.write },
	];
	return groups.filter((group) => group.tools.length > 0);
}

// ───────────────────────────── the credential form's state ─────────────────────────────

/**
 * What the sign-in form holds: the secret being typed (in memory only), whether a request is in flight, whether this
 * dialog watched a secret being stored, and a refusal's sentence.
 *
 * `stored` starts false and is only ever set by a save THAT SUCCEEDED in this dialog: the API never says whether a secret
 * exists (no route answers with one, by design), so claiming "stored" from anything else would be a guess.
 */
export type CredentialState = {
	secret: string;
	busy: boolean;
	stored: boolean;
	problem?: string;
};

export const CREDENTIAL_START: CredentialState = { secret: "", busy: false, stored: false };

export type CredentialAction =
	| { type: "type"; value: string }
	| { type: "save" }
	| { type: "saved" }
	| { type: "remove" }
	| { type: "removed" }
	| { type: "failed"; message: string };

/**
 * The form's one reducer. The point of it: `saved` and `removed` return state with `secret: ""`, so the typed secret is
 * gone from the dialog the moment the server has it — the input is cleared by the same step that reports "Stored", and no
 * later render can bring it back.
 */
export function credentialReducer(
	state: CredentialState,
	action: CredentialAction,
): CredentialState {
	switch (action.type) {
		case "type":
			return { ...state, secret: action.value, problem: undefined };
		case "save":
			// The value has been handed over (see `credentialSubmit`): the field empties at the press, so nothing is left
			// in this state while the request is in flight, and a refusal asks for it again rather than keeping it.
			return { ...state, secret: "", busy: true, problem: undefined };
		case "remove":
			return { ...state, busy: true, problem: undefined };
		case "saved":
			return { secret: "", busy: false, stored: true };
		case "removed":
			return { ...CREDENTIAL_START };
		case "failed":
			return { ...state, busy: false, problem: action.message };
	}
}

/**
 * What the form's submit does: the secret to send (only when there is one and nothing is in flight) and the state it
 * renders next. `next` NEVER holds the secret — that is the whole point of the split, and the test that says so is the
 * test that the value cannot survive in this component's state (`next.secret === ""`).
 */
export function credentialSubmit(state: CredentialState): {
	send?: string;
	next: CredentialState;
} {
	if (state.busy || state.secret.trim() === "") return { next: state };
	return { send: state.secret, next: credentialReducer(state, { type: "save" }) };
}

/** The body `POST /api/connectors/servers` gets for a filled-in add form (empty fields already refused by `submit`). */
export function addBody(state: AddState): {
	name: string;
	url: string;
	kind: NewKind;
	header?: string;
	allowPrivate?: true;
} {
	const header = state.header.trim();
	return {
		name: state.name.trim(),
		url: state.url.trim(),
		kind: state.kind,
		// `header` is only for an api-key server, and the server fills in `x-api-key` when it is left empty.
		...(state.kind === "api-key" && header !== "" ? { header } : {}),
		...(state.allowPrivate ? { allowPrivate: true as const } : {}),
	};
}

// ───────────────────────────── the add-a-connector form's state ─────────────────────────────

/** How a new server authenticates, as the form offers it (the server also allows none; the owner API's two are these). */
export type NewKind = "bearer" | "api-key";

/** The add form's fields. `askPrivate` shows the tick (and its warning) — only after an address was refused as an IP. */
export type AddState = {
	name: string;
	url: string;
	kind: NewKind;
	header: string;
	allowPrivate: boolean;
	busy: boolean;
	askPrivate: boolean;
	problem?: { field?: "name" | "url"; message: string };
};

export const ADD_START: AddState = {
	name: "",
	url: "",
	kind: "bearer",
	header: "",
	allowPrivate: false,
	busy: false,
	askPrivate: false,
};

export type AddAction =
	| { type: "field"; field: "name" | "url" | "kind" | "header" | "allowPrivate"; value: string }
	| { type: "submit" }
	| { type: "refused"; message: string; ipLiteral: boolean }
	| { type: "problem"; field: "name" | "url"; message: string }
	| { type: "done" };

/**
 * The add form's reducer. `submit` is the ONLY step that turns `busy` on, and it does so only when both fields have
 * something in them and nothing is in flight: the form takes `addReducer(state, { type: "submit" })` and sends the request
 * only when the answer is a NEW state that is busy, so a field the person left empty is a sentence under it, never a
 * request, and a second press cannot send the same server twice.
 */
export function addReducer(state: AddState, action: AddAction): AddState {
	switch (action.type) {
		case "field": {
			const next: AddState = { ...state, problem: undefined };
			if (action.field === "allowPrivate") next.allowPrivate = action.value === "true";
			else if (action.field === "kind")
				next.kind = action.value === "api-key" ? "api-key" : "bearer";
			else next[action.field] = action.value;
			return next;
		}
		case "submit":
			// A second press while one is in flight changes nothing at all (not even a new object): the form sends the
			// request only when this step returned something other than the state it was given.
			if (state.busy) return state;
			if (state.name.trim() === "")
				return { ...state, busy: false, problem: { field: "name", message: "Give it a name." } };
			if (state.url.trim() === "")
				return {
					...state,
					busy: false,
					problem: { field: "url", message: "Add the app's address." },
				};
			return { ...state, busy: true, problem: undefined };
		case "problem":
			return { ...state, busy: false, problem: { field: action.field, message: action.message } };
		case "refused":
			return {
				...state,
				busy: false,
				askPrivate: state.askPrivate || action.ipLiteral,
				problem: { message: action.message },
			};
		case "done":
			return { ...ADD_START };
	}
}

// ───────────────────────────── the state of a check, and which answer wins ─────────────────────────────

/** The shape `createConnectorChecks` reports to its renderer: `patch` merges, `get` reads the current one. */
export type CheckStore = {
	/** One server's state as it stands (undefined = never asked). */
	read(server: string, account: string): ServerCheck | undefined;
	/** Drop cached check state for `server` (or only `(server, account)` when `account` is passed). */
	clear(server: string, account?: string): void;
	/**
	 * Ask a server for its tools. `force` starts a NEW attempt even while one is in flight — the save and the remove use it,
	 * because a handshake begun before the key changed can only answer about the old one.
	 */
	check(server: string, account: string, force?: boolean): Promise<void>;
};

/**
 * The check/answer bookkeeping of the Connect apps dialog, apart from React so a test can drive it with promises it
 * controls. Two rules, both of them a bug the review found:
 *
 *  - One attempt per (server, account) at a time, so a second render does not start a second handshake;
 *  - and a FORCED attempt supersedes whatever was in flight: every attempt takes a generation number, only the newest
 *    generation for a pair may write, and the answers of an older one are dropped. Without that, a handshake that started
 *    before the key was saved lands afterwards and overrules the answer that knew about the key — the dialog then says
 *    "Needs a key" about a key it just stored.
 *
 * `tools` is the one call it makes (`api.connectorTools` in the dialog, a fake in the test); `apply` writes a state.
 */
export function createConnectorChecks(
	tools: (server: string, account: string) => Promise<ConnectorCatalog>,
	apply: (key: string, check: ServerCheck) => void,
	onUnauthorized: () => void,
): CheckStore {
	const running = new Set<string>();
	// The newest generation begun for each pair: an answer from an older one is dropped, not written.
	const newest = new Map<string, number>();
	let generation = 0;
	const states = new Map<string, ServerCheck>();

	const check = async (server: string, account: string, force = false): Promise<void> => {
		const key = checkKey(server, account);
		if (running.has(key) && !force) return;
		const mine = ++generation;
		newest.set(key, mine);
		const current = (): boolean => newest.get(key) === mine;
		running.add(key);
		const write = (next: ServerCheck): void => {
			if (!current()) return;
			states.set(key, next);
			apply(key, next);
		};
		write({ state: "checking" });
		try {
			const catalog = await tools(server, account);
			write({ state: "connected", catalog: { read: catalog.read, write: catalog.write } });
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			write(checkFailed(cause));
		} finally {
			// A forced attempt that replaced this one leaves the pair "running" under the newer attempt's own care.
			if (current()) running.delete(key);
		}
	};

	return {
		read: (server, account) => states.get(checkKey(server, account)),
		clear: (server, account) => {
			if (account !== undefined) {
				const key = checkKey(server, account);
				states.delete(key);
				running.delete(key);
				newest.delete(key);
				return;
			}
			for (const key of [...states.keys()]) if (key.startsWith(`${server}@`)) states.delete(key);
			for (const key of [...running]) if (key.startsWith(`${server}@`)) running.delete(key);
			for (const key of [...newest.keys()]) if (key.startsWith(`${server}@`)) newest.delete(key);
		},
		check,
	};
}

// ───────────────────────────── the list, and which answer wins ─────────────────────────────

/** The dialog's list loader (`createConnectorListLoader`): one `load`, answering the list or `undefined`. */
export type ConnectorListLoader = {
	load(): Promise<ConnectorServerInfo[] | undefined>;
};

/** What the list loader reports back: the dialog's own state, or a test's log. */
export type ConnectorListOwner = {
	/** The list as the server answered it: the servers, the catalog, the bots' states (the accounts are seeded from them). */
	apply(answer: ConnectorServersInfo): void;
	/** Why the list could not be read, or none. */
	error(message: string | undefined): void;
	onUnauthorized(): void;
};

/**
 * The owner's list (`GET /api/connectors/servers`) with the rule `BotConnectors.refreshServers` already keeps: only the
 * NEWEST of overlapping requests may write. `load` runs on open, after a write, on a Retry and after a card's enable, and an
 * older, slower request landing after a newer one must not put the servers, the bots' states and the accounts back. So every
 * request takes a sequence number; an answer that is no longer the newest is still returned to its caller (a removal's reload
 * must not be told "could not be read") but writes nothing. `undefined` is a failed load, as before; a 401 signs out.
 */
export function createConnectorListLoader(
	servers: () => Promise<ConnectorServersInfo>,
	owner: ConnectorListOwner,
): ConnectorListLoader {
	let newest = 0;
	const load = async (): Promise<ConnectorServerInfo[] | undefined> => {
		const mine = ++newest;
		owner.error(undefined);
		try {
			const answer = await servers();
			if (mine === newest) owner.apply(answer);
			return answer.servers;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) owner.onUnauthorized();
			else if (mine === newest) owner.error(failureText(cause).message);
			return undefined;
		}
	};
	return { load };
}

// ───────────────────────────── the calls that change a server ─────────────────────────────

/** The four requests the dialog makes to change something (`api.ts` in the dialog; a fake in the test). */
export type ConnectorApi = {
	servers(): Promise<{ servers: ConnectorServerInfo[] }>;
	putCredential(server: string, account: string, secret: string): Promise<void>;
	deleteCredential(server: string, account: string): Promise<void>;
	removeServer(server: string): Promise<void>;
};

/** What the writes report back: the dialog's own state, or a test's log. */
export type ConnectorWritesOwner = {
	/** A check, forced after a write: it must be able to supersede one already in flight. */
	check(server: string, account: string, force: boolean): Promise<void>;
	/** Whether a key is stored for one pair, as far as this dialog knows. */
	known(server: string, account: string, stored: boolean): void;
	/** The list again; `undefined` when it could not be read. */
	reload(): Promise<ConnectorServerInfo[] | undefined>;
	/** Everything kept about a removed server is gone. */
	dropped(server: string): void;
	/** A quiet note, or none. */
	note(message: string | undefined): void;
};

/** The note shown when a server was removed and the list afterwards could not be read: the removal stands. */
export const STALE_LIST_NOTE =
	"Removed. The list could not be refreshed: close this and open it again to see it.";

/**
 * The note shown when a key was written and the list afterwards could not be read: the key stands (the form says so), but
 * the bots' states on screen (`statuses`) are the ones from before, so a bot may still be told to add the key it just got.
 */
export const STALE_AFTER_KEY_NOTE =
	"The app list could not be refreshed: close this and open it again to see each bot's current state.";

/** A 404 on a credential's removal: there was nothing stored, which is the state the form wanted anyway. */
export function nothingStored(cause: unknown): boolean {
	return cause instanceof ApiError && cause.status === 404;
}

/** After a key was written: the list again, for the bots' states; a list that could not be read is a note, never an error. */
async function reloadAfterKey(owner: ConnectorWritesOwner): Promise<void> {
	if ((await owner.reload()) === undefined) owner.note(STALE_AFTER_KEY_NOTE);
}

/**
 * Save, remove and delete, with the three rules reviews found missing:
 *
 *  - the check that follows a write is FORCED. The handshake begun when the dialog opened may still be in flight, and its
 *    answer is about the key as it was before: without the force it lands after the write and the dialog reports the old
 *    state ("Needs a key" about a key it just stored). `createConnectorChecks` drops the older answer;
 *  - a key write reads the list again. The server rebuilds every bot connector that uses the account on a PUT or a DELETE,
 *    and the dialog's per-bot `statuses` come from the list it read when it opened: without the reload the Tools card keeps
 *    a bot on "Add its key above" after the key that answers was saved (`botConnectorStatus` prefers those statuses);
 *  - a removal drops the server LOCALLY first. A reload that then fails must not put the row back or make the removal look
 *    as though it did not happen: it is the list that is stale, and the note says so.
 */
export function createConnectorWrites(apiClient: ConnectorApi, owner: ConnectorWritesOwner) {
	return {
		/** Store the key, remember that it is there, look again (the forced check above), then read the list (the bots' states). */
		async saveSecret(server: string, account: string, secret: string): Promise<void> {
			owner.note(undefined);
			await apiClient.putCredential(server, account, secret);
			owner.known(server, account, true);
			await owner.check(server, account, true);
			await reloadAfterKey(owner);
		},
		/** Forget it. A 404 (nothing stored: a key taken away elsewhere) is the state the form wanted anyway. */
		async removeSecret(server: string, account: string): Promise<void> {
			owner.note(undefined);
			try {
				await apiClient.deleteCredential(server, account);
			} catch (cause) {
				if (!nothingStored(cause)) throw cause;
			}
			owner.known(server, account, false);
			await owner.check(server, account, true);
			await reloadAfterKey(owner);
		},
		async removeServer(server: string): Promise<void> {
			owner.note(undefined);
			await apiClient.removeServer(server);
			owner.dropped(server);
			if ((await owner.reload()) === undefined) owner.note(STALE_LIST_NOTE);
		},
	};
}

// ───────────────────────────── per-bot connectors (slice 5b) ─────────────────────────────

/** A bot's own app status's words: "Key not accepted" when its detail says the saved key was refused. */
export function botStatusText(status: ConnectorStatusInfo): string {
	if (status.state === "needs-credential" && keyRefused(status.detail)) return "Key not accepted";
	return BOT_STATUS_WORDS[status.state];
}

/** A bot's own connector status in plain words (`statuses` from `GET /api/connectors/servers`). */
export const BOT_STATUS_WORDS: Record<ConnectorStatusInfo["state"], string> = {
	ready: "Ready",
	"needs-credential": "Needs a key",
	reconnect: "Sign in again",
	// A Google app whose CLIENT Google refused or that has none saved (docs/google-design.md §5): signing in again cannot
	// help, the owner sets up Google again — so the words are not "Sign in again".
	"needs-setup": "Set up Google again",
	unavailable: "Unavailable",
};

/**
 * Turn a bot's current `connectors` DTO list into the `PATCH /api/bots/:slug { connectors }` shape (list-replaces
 * semantics, a fresh copy so nothing mutates the bot record).
 */
export function toConnectorPatches(
	connectors: readonly BotConnectorInfo[] | undefined,
): BotConnectorPatch[] {
	return (connectors ?? []).map((connector) => ({
		server: connector.server,
		...(connector.account !== DEFAULT_ACCOUNT ? { account: connector.account } : {}),
		tools: { ...connector.tools },
	}));
}

/** What the owner is told when a save finds the bot gone (deleted elsewhere while its page was open). */
export const BOT_GONE = "This bot is no longer here.";

/** The account a bot's connector uses: the PATCH shape (`toConnectorPatches`) leaves the default one out. */
export function connectorAccount(connector: { account?: string }): string {
	return connector.account ?? DEFAULT_ACCOUNT;
}

/**
 * The default tool map when turning a server ON for a bot (docs/app-catalog-design.md): `read` tools start as `"read"`,
 * `write` tools start as `"off"`. When the catalog is unavailable (e.g. needs credential), `{}` is sent and accepted as
 * intent.
 */
export function defaultConnectorTools(
	catalog: { read: readonly ConnectorToolInfo[]; write: readonly ConnectorToolInfo[] } | undefined,
): Record<string, "read" | "write" | "off"> {
	if (catalog === undefined) return {};
	const tools: Record<string, "read" | "write" | "off"> = {};
	for (const tool of catalog.read) tools[tool.name] = "read";
	for (const tool of catalog.write) tools[tool.name] = "off";
	return tools;
}

/** Whether a tool is enabled for a bot; unlisted or `"off"` is disabled (fail closed). */
export function isToolEnabled(
	connector: Pick<BotConnectorPatch, "tools"> | undefined,
	toolName: string,
): boolean {
	const mode = connector?.tools?.[toolName];
	return mode === "read" || mode === "allow" || mode === "review" || mode === "write";
}

/**
 * How many of a catalog's tools a bot has enabled: the "n of total" of an app's page. A tool the catalog lists but the
 * bot's entry does not name is off (the same rule as `isToolEnabled`).
 */
export function countEnabledTools(
	catalog: { read: readonly ConnectorToolInfo[]; write: readonly ConnectorToolInfo[] },
	connector: Pick<BotConnectorPatch, "tools"> | undefined,
): { enabled: number; total: number } {
	const names = [...catalog.read, ...catalog.write].map((tool) => tool.name);
	return {
		enabled: names.filter((name) => isToolEnabled(connector, name)).length,
		total: names.length,
	};
}

/** Whether a specific account of a catalog preset currently has a stored OAuth grant. */
export function isPresetAccountConnected(
	preset: Pick<ConnectorPresetInfo, "connected" | "accounts">,
	account: string,
): boolean {
	if (preset.accounts !== undefined) return preset.accounts.includes(account);
	return account === DEFAULT_ACCOUNT && preset.connected;
}

/**
 * Switch a bot's existing connector for `server` to `account`, resetting its tool permissions to safe defaults
 * (`read` on, `write` off) so write approvals never carry over across accounts.
 */
export function switchServerAccount(
	current: readonly BotConnectorPatch[],
	server: string,
	account: string,
	catalog: { read: readonly ConnectorToolInfo[]; write: readonly ConnectorToolInfo[] },
): BotConnectorPatch[] {
	const nextEntry: BotConnectorPatch = {
		server,
		...(account !== DEFAULT_ACCOUNT ? { account } : {}),
		tools: defaultConnectorTools(catalog),
	};
	return [...current.filter((one) => one.server !== server), nextEntry];
}

/**
 * Return the next `connectors` list with `server` switched on or off for one bot (list-replaces semantics). Does not
 * mutate `current`.
 */
export function toggleServerConnector(
	current: readonly BotConnectorPatch[],
	server: string,
	enabled: boolean,
	catalog?: { read: readonly ConnectorToolInfo[]; write: readonly ConnectorToolInfo[] },
	account?: string,
): BotConnectorPatch[] {
	if (!enabled) return current.filter((one) => one.server !== server);
	if (current.some((one) => one.server === server)) return [...current];
	return [
		...current,
		{
			server,
			...(account !== undefined && account !== DEFAULT_ACCOUNT ? { account } : {}),
			tools: defaultConnectorTools(catalog),
		},
	];
}

/**
 * Return the next `connectors` list with one tool of `server` switched on (`group` mode) or `"off"`. Does not mutate
 * `current` or any entry's `tools`.
 */
export function toggleToolMode(
	current: readonly BotConnectorPatch[],
	server: string,
	toolName: string,
	group: "read" | "write",
	enabled: boolean,
): BotConnectorPatch[] {
	return current.map((one) =>
		one.server === server
			? {
					...one,
					tools: {
						...(one.tools ?? {}),
						[toolName]: enabled ? group : "off",
					},
				}
			: one,
	);
}

/**
 * Return the next `connectors` list with every tool in `tools` for `server` switched on (`group` mode) or `"off"`.
 * Does not mutate `current` or any entry's `tools`.
 */
export function toggleToolGroupMode(
	current: readonly BotConnectorPatch[],
	server: string,
	tools: readonly ConnectorToolInfo[],
	group: "read" | "write",
	enabled: boolean,
): BotConnectorPatch[] {
	const mode = enabled ? group : "off";
	return current.map((one) => {
		if (one.server !== server) return one;
		const nextTools = { ...(one.tools ?? {}) };
		for (const tool of tools) nextTools[tool.name] = mode;
		return { ...one, tools: nextTools };
	});
}

/**
 * Optimistically apply a connector change for a bot, then read the bot's latest record from the server and commit via
 * `PATCH /api/bots/:slug`. On any failure (`readBot` error, gone bot, or refused PATCH), calls `rollback()` so the UI
 * reverts cleanly and returns the error message.
 */
export async function commitOptimisticBotConnectors(params: {
	slug: string;
	current: readonly BotConnectorPatch[];
	build: (current: readonly BotConnectorPatch[]) => BotConnectorPatch[];
	applyOptimistic: (next: BotConnectorPatch[]) => void;
	rollback: () => void;
	readBot: (slug: string) => Promise<BotInfo | undefined>;
	patchBot: (
		slug: string,
		change: { connectors: BotConnectorPatch[] },
	) => Promise<{ bot: BotInfo }>;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	refreshServers?: () => Promise<void>;
}): Promise<{ ok: true } | { ok: false; error?: string }> {
	params.applyOptimistic(params.build(params.current));
	let record: BotInfo | undefined;
	try {
		record = await params.readBot(params.slug);
	} catch (cause) {
		params.rollback();
		if (cause instanceof UnauthorizedError) {
			params.onUnauthorized();
			return { ok: false };
		}
		return { ok: false, error: failureText(cause).message };
	}
	if (record === undefined) {
		params.rollback();
		return { ok: false, error: BOT_GONE };
	}
	const next = params.build(toConnectorPatches(record.connectors));
	const res = await commitBotConnectors(params.slug, next, {
		patchBot: params.patchBot,
		onChanged: params.onChanged,
		onUnauthorized: params.onUnauthorized,
		...(params.refreshServers !== undefined ? { refreshServers: params.refreshServers } : {}),
	});
	if (!res.ok) params.rollback();
	return res;
}

/**
 * Read the bot's record as the server has it NOW (`readBot`), apply `build` over `toConnectorPatches(record.connectors)`,
 * and PATCH the full connector list (`commitBotConnectors`). Nothing is sent when the bot is gone or unreadable; a 401
 * signs out and anything else returns the error sentence.
 */
async function commitBotToolEdit(params: {
	slug: string;
	build: (current: readonly BotConnectorPatch[]) => BotConnectorPatch[];
	readBot(slug: string): Promise<BotInfo | undefined>;
	patchBot(slug: string, change: { connectors: BotConnectorPatch[] }): Promise<{ bot: BotInfo }>;
	onChanged(bot: BotInfo): void;
	onUnauthorized(): void;
	refreshServers?(): Promise<void>;
}): Promise<{ ok: true } | { ok: false; error?: string }> {
	let record: BotInfo | undefined;
	try {
		record = await params.readBot(params.slug);
	} catch (cause) {
		if (cause instanceof UnauthorizedError) {
			params.onUnauthorized();
			return { ok: false };
		}
		return { ok: false, error: failureText(cause).message };
	}
	if (record === undefined) return { ok: false, error: BOT_GONE };
	return commitBotConnectors(params.slug, params.build(toConnectorPatches(record.connectors)), {
		patchBot: params.patchBot,
		onChanged: params.onChanged,
		onUnauthorized: params.onUnauthorized,
		...(params.refreshServers !== undefined ? { refreshServers: params.refreshServers } : {}),
	});
}

/**
 * Set one tool of `server` to `mode` for a bot and save it over the bot's record as the server has it NOW (`readBot`),
 * preserving every other connector, account and tool.
 */
export async function setBotToolAndCommit(params: {
	slug: string;
	server: string;
	toolName: string;
	mode: ConnectorToolMode;
	readBot(slug: string): Promise<BotInfo | undefined>;
	patchBot(slug: string, change: { connectors: BotConnectorPatch[] }): Promise<{ bot: BotInfo }>;
	onChanged(bot: BotInfo): void;
	onUnauthorized(): void;
	refreshServers?(): Promise<void>;
}): Promise<{ ok: true } | { ok: false; error?: string }> {
	return commitBotToolEdit({
		...params,
		build: (current) => setAppToolMode(current, params.server, params.toolName, params.mode),
	});
}

/**
 * Set every tool in `tools` of `server` to `mode` for a bot and save it over the bot's record as the server has it NOW
 * (`readBot`), preserving every other connector, account and tool.
 */
export async function setBotToolGroupAndCommit(params: {
	slug: string;
	server: string;
	tools: readonly Pick<ConnectorToolInfo, "name">[];
	mode: ConnectorToolMode;
	readBot(slug: string): Promise<BotInfo | undefined>;
	patchBot(slug: string, change: { connectors: BotConnectorPatch[] }): Promise<{ bot: BotInfo }>;
	onChanged(bot: BotInfo): void;
	onUnauthorized(): void;
	refreshServers?(): Promise<void>;
}): Promise<{ ok: true } | { ok: false; error?: string }> {
	return commitBotToolEdit({
		...params,
		build: (current) => setAppToolGroupMode(current, params.server, params.tools, params.mode),
	});
}

/**
 * Switch one tool of `server` for a bot and save it, over the bot's record as the server has it NOW (`readBot`), never the
 * one a page holds: the list a PATCH sends REPLACES the bot's, and a page's record can be behind — an app a chat card
 * enabled for the bot a moment ago is not in it until the bot list's next poll — so a list built from it would drop that
 * app again. Only the one tool changes in the fresh list. Nothing is sent when the bot is gone or could not be read: a
 * 401 signs out, anything else is the sentence the page shows (as a refused PATCH is).
 */
export async function toggleBotToolAndCommit(params: {
	slug: string;
	server: string;
	toolName: string;
	group: "read" | "write";
	enabled: boolean;
	/** The bot's record as it is now: its own connector list is what the PATCH replaces. */
	readBot(slug: string): Promise<BotInfo | undefined>;
	patchBot(slug: string, change: { connectors: BotConnectorPatch[] }): Promise<{ bot: BotInfo }>;
	onChanged(bot: BotInfo): void;
	onUnauthorized(): void;
	refreshServers?(): Promise<void>;
}): Promise<{ ok: true } | { ok: false; error?: string }> {
	return setBotToolAndCommit({
		...params,
		mode: params.enabled ? params.group : "off",
	});
}

/** One connected-app row or preset entry for a bot's Settings › Connected apps section. */
export type BotConnectorTarget = {
	server: ConnectorServerInfo;
	label: string;
	preset?: ConnectorPresetInfo;
};

/**
 * The entries shown in a bot's Settings › Connected apps section (`BotConnectors.tsx`): every configured custom
 * server (`servers`), plus each catalog preset (`presets`) that is connected or already attached to the bot — excluding
 * colliding custom servers (already in `servers`) and unattached disconnected presets.
 */
export function botConnectorTargets(
	servers: readonly ConnectorServerInfo[],
	presets: readonly ConnectorPresetInfo[],
	botConnectors: readonly BotConnectorInfo[] | undefined,
): BotConnectorTarget[] {
	const targets: BotConnectorTarget[] = servers.map((server) => ({
		server,
		label: appLabel(server.name),
	}));
	const customNames = new Set(servers.map((s) => s.name));
	const attached = new Set((botConnectors ?? []).map((c) => c.server));
	for (const preset of presets) {
		const name = `app-${preset.id}`;
		if (preset.state === "unavailable" || customNames.has(name)) continue;
		if (!preset.connected && !attached.has(name)) continue;
		targets.push({
			server: {
				name,
				origin: preset.website,
				requiresCredential: true,
				kind: "mcp-oauth",
			},
			label: preset.label,
			preset,
		});
	}
	return targets;
}

/**
 * Resolve where a `connect: <server>` chat card opens in Connect apps: an exact custom server (including a colliding
 * `app-<id>` custom entry) opens its `detail` view; a non-colliding catalog preset name opens its `app` view; anything
 * else falls back to the list (`none`).
 */
export function resolveConnectTarget(
	serverName: string,
	servers: readonly ConnectorServerInfo[],
	presets: readonly ConnectorPresetInfo[],
): { kind: "detail"; server: string } | { kind: "app"; id: string } | { kind: "none" } {
	if (servers.some((s) => s.name === serverName)) {
		return { kind: "detail", server: serverName };
	}
	const preset = presets.find(
		(one) => one.state !== "unavailable" && `app-${one.id}` === serverName,
	);
	if (preset !== undefined) return { kind: "app", id: preset.id };
	return { kind: "none" };
}

/**
 * The per-bot status for `server`, reading `statuses` (from `GET /api/connectors/servers`) first and falling back to
 * `bot.connectors`. Undefined when the bot does not use `server`.
 */
export function botConnectorStatus(
	server: string,
	statuses: readonly ConnectorStatusInfo[] | undefined,
	botConnectors: readonly BotConnectorInfo[] | undefined,
): ConnectorStatusInfo | undefined {
	const fromStatuses = statuses?.find((one) => one.server === server);
	if (fromStatuses !== undefined) return fromStatuses;
	const fromBot = botConnectors?.find((one) => one.server === server);
	if (fromBot === undefined) return undefined;
	return {
		server: fromBot.server,
		account: fromBot.account,
		state: fromBot.status,
		...(fromBot.detail !== undefined ? { detail: fromBot.detail } : {}),
	};
}

/**
 * Save a bot's updated `connectors` list via `PATCH /api/bots/:slug`. On refusal, `onChanged` is NOT called and the
 * server's sentence is returned so the caller shows it and changes nothing locally.
 */
export async function commitBotConnectors(
	slug: string,
	next: BotConnectorPatch[],
	deps: {
		patchBot: (
			slug: string,
			change: { connectors: BotConnectorPatch[] },
		) => Promise<{ bot: BotInfo }>;
		onChanged: (bot: BotInfo) => void;
		onUnauthorized: () => void;
		refreshServers?: () => Promise<void>;
	},
): Promise<{ ok: true } | { ok: false; error?: string }> {
	try {
		const { bot: updated } = await deps.patchBot(slug, { connectors: next });
		deps.onChanged(updated);
		await deps.refreshServers?.();
		return { ok: true };
	} catch (cause) {
		if (cause instanceof UnauthorizedError) {
			deps.onUnauthorized();
			return { ok: false };
		}
		return { ok: false, error: failureText(cause).message };
	}
}

export type CatalogLoadResult =
	| { ok: true; catalog: ApiConnectorCatalog }
	| { ok: false; needsCredential: boolean; unauthorized: boolean; error?: string };

export type BotCatalogLoader = {
	load(server: string, account: string, options?: { force?: boolean }): Promise<CatalogLoadResult>;
	retry(server: string, account: string): Promise<CatalogLoadResult>;
};

/**
 * Per-bot catalog loader (slice 5b):
 * - Dedupes in-flight `connectorTools` requests per `server@account` key so a toggle during a mount-time fetch awaits
 *   the same request instead of firing a second one;
 * - Tracks a generation number per key so a stale earlier result/failure can never overwrite a later attempt, and a
 *   superseded caller awaits the winning attempt instead of returning a catalog whose `onSuccess` was skipped;
 * - Treats 409 (`ApiError` status 409) as `needsCredential` (not a catalog failure: no `onError` / no "Try again");
 * - Guards all state callbacks and `onUnauthorized` with `isMounted` so an unmounted section never updates state.
 */
export function createBotCatalogLoader(deps: {
	fetchTools: (server: string, account: string) => Promise<ApiConnectorCatalog>;
	onSuccess: (key: string, catalog: ApiConnectorCatalog) => void;
	onError: (key: string, message: string) => void;
	onClearError: (key: string) => void;
	onUnauthorized: () => void;
	isMounted?: () => boolean;
}): BotCatalogLoader {
	const inFlight = new Map<string, Promise<CatalogLoadResult>>();
	const latestPromise = new Map<string, Promise<CatalogLoadResult>>();
	const newest = new Map<string, number>();
	let generation = 0;
	const mounted = deps.isMounted ?? (() => true);

	const load = (
		server: string,
		account: string,
		options?: { force?: boolean },
	): Promise<CatalogLoadResult> => {
		const key = checkKey(server, account);
		if (!options?.force) {
			const existing = inFlight.get(key);
			if (existing !== undefined) return existing;
		}
		const mine = ++generation;
		newest.set(key, mine);

		let promise!: Promise<CatalogLoadResult>;
		promise = (async () => {
			try {
				const catalog = await deps.fetchTools(server, account);
				if (!mounted()) return { ok: false, needsCredential: false, unauthorized: false };
				if (newest.get(key) !== mine) {
					const winning = latestPromise.get(key);
					if (winning !== undefined && winning !== promise) return await winning;
					return { ok: false, needsCredential: false, unauthorized: false };
				}
				deps.onSuccess(key, catalog);
				return { ok: true, catalog };
			} catch (cause) {
				if (!mounted()) return { ok: false, needsCredential: false, unauthorized: false };
				if (newest.get(key) !== mine) {
					const winning = latestPromise.get(key);
					if (winning !== undefined && winning !== promise) return await winning;
					return { ok: false, needsCredential: false, unauthorized: false };
				}
				if (cause instanceof UnauthorizedError) {
					deps.onUnauthorized();
					return { ok: false, needsCredential: false, unauthorized: true };
				}
				if (cause instanceof ApiError && cause.status === 409) {
					return { ok: false, needsCredential: true, unauthorized: false };
				}
				const error = failureText(cause).message;
				deps.onError(key, error);
				return { ok: false, needsCredential: false, unauthorized: false, error };
			} finally {
				if (newest.get(key) === mine) inFlight.delete(key);
			}
		})();

		inFlight.set(key, promise);
		latestPromise.set(key, promise);
		return promise;
	};

	const retry = (server: string, account: string): Promise<CatalogLoadResult> => {
		const key = checkKey(server, account);
		if (mounted()) deps.onClearError(key);
		return load(server, account, { force: true });
	};

	return { load, retry };
}

export type ToggleServerResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "aborted-catalog-failed"
				| "aborted-unauthorized"
				| "aborted-unmounted"
				/** The bot's record could not be read first: it is gone (`BOT_GONE`), or the read itself failed (its sentence). */
				| "aborted-no-record"
				| "patch-failed";
			error?: string;
	  };

/**
 * Toggle a server ON or OFF for one bot and commit via `PATCH /api/bots/:slug`, over the bot's record as the server has it
 * NOW (`readBot`, read right before the PATCH; `toggleBotToolAndCommit` for a tool): the list a PATCH sends REPLACES the
 * bot's, and the record a page holds can be behind it (an app a chat card enabled a moment ago).
 * - Turning ON when the catalog previously failed (`catalogError !== undefined`) does NOT send `tools: {}`: it aborts
 *   so the switch stays off and the caller shows the failure sentence with "Try again".
 * - Turning ON when the catalog is not yet loaded awaits `loadCatalog`:
 *   - 409 (`needsCredential`) saves intent with `tools: {}` (no error, no "Try again");
 *   - 502/network failure or 401 aborts the commit with no PATCH.
 */
export async function toggleBotServerAndCommit(params: {
	slug: string;
	/** The bot's record as it is now: its own connector list is what the PATCH replaces. */
	readBot(slug: string): Promise<BotInfo | undefined>;
	server: string;
	account: string;
	enabled: boolean;
	catalog: ApiConnectorCatalog | undefined;
	catalogError: string | undefined;
	loadCatalog: (server: string, account: string) => Promise<CatalogLoadResult>;
	patchBot: (
		slug: string,
		change: { connectors: BotConnectorPatch[] },
	) => Promise<{ bot: BotInfo }>;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	refreshServers?: () => Promise<void>;
	isMounted?: () => boolean;
}): Promise<ToggleServerResult> {
	const mounted = params.isMounted ?? (() => true);
	/** Read the bot's record, then PATCH the list `build` makes of it: nothing is built from what a page holds. */
	const commit = async (
		build: (current: readonly BotConnectorPatch[]) => BotConnectorPatch[],
	): Promise<ToggleServerResult> => {
		let record: BotInfo | undefined;
		try {
			record = await params.readBot(params.slug);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				params.onUnauthorized();
				return { ok: false, reason: "aborted-unauthorized" };
			}
			return { ok: false, reason: "aborted-no-record", error: failureText(cause).message };
		}
		if (record === undefined) return { ok: false, reason: "aborted-no-record", error: BOT_GONE };
		let unauthorized = false;
		const res = await commitBotConnectors(
			params.slug,
			build(toConnectorPatches(record.connectors)),
			{
				patchBot: params.patchBot,
				onChanged: params.onChanged,
				onUnauthorized: () => {
					unauthorized = true;
					params.onUnauthorized();
				},
				refreshServers: params.refreshServers,
			},
		);
		return res.ok
			? { ok: true }
			: {
					ok: false,
					reason: unauthorized ? "aborted-unauthorized" : "patch-failed",
					...(res.error !== undefined ? { error: res.error } : {}),
				};
	};

	if (!params.enabled) {
		return commit((current) => toggleServerConnector(current, params.server, false));
	}

	let resolved = params.catalog;
	if (resolved === undefined) {
		if (params.catalogError !== undefined) {
			return { ok: false, reason: "aborted-catalog-failed", error: params.catalogError };
		}
		const loaded = await params.loadCatalog(params.server, params.account);
		if (!mounted()) return { ok: false, reason: "aborted-unmounted" };
		if (loaded.ok) {
			resolved = loaded.catalog;
		} else if (!loaded.needsCredential) {
			return loaded.unauthorized
				? { ok: false, reason: "aborted-unauthorized" }
				: { ok: false, reason: "aborted-catalog-failed", error: loaded.error };
		}
	}

	return commit((current) =>
		toggleServerConnector(current, params.server, true, resolved, params.account),
	);
}

// ───────────────────────────── a connect card's bot (review M4) ─────────────────────────────

/**
 * The bot a connect card came from: the dialog opened from that bot's chat. A server is per bot in this app — the key is
 * the owner's, but a bot gets an app's tools only when the bot's own connector list names it (slice 5b) — so a card that
 * only saved a key would leave the bot still without the app, and the bot (reading "available to connect" on its next
 * turn) would ask again. That re-ask loop is exactly what the prompt's "suggest it once" rule forbids.
 */
export type ConnectCardBot = { slug: string; name: string };

/**
 * Whether the dialog should now switch `server` on for the card's bot: only when it was opened from a card and the app
 * answers (`connected` — so its key was just saved, or it needs none / already had one). Whether the bot already has it
 * is decided by the PATCH path itself (`enableServerForConnectCard` sends nothing then), so this stays a pure question
 * about the state the dialog has already observed.
 */
export function shouldEnableForCard(props: {
	bot: ConnectCardBot | undefined;
	server: string;
	check: ServerCheck | undefined;
}): boolean {
	if (props.bot === undefined || props.server === "") return false;
	return props.check?.state === "connected";
}

export type ConnectCardEnableDeps = {
	/** The bot's record as it is now (its own connector list is what the PATCH replaces). */
	readBot(slug: string): Promise<BotInfo | undefined>;
	patchBot(slug: string, change: { connectors: BotConnectorPatch[] }): Promise<{ bot: BotInfo }>;
	onChanged(bot: BotInfo): void;
	onUnauthorized(): void;
	refreshServers?: () => Promise<void>;
};

export type ConnectCardEnableResult =
	/** No card opened this dialog (the sidebar's Connect apps): nothing to enable, nothing was sent. */
	| { state: "not-a-card" }
	| { state: "enabled"; bot: BotInfo }
	/** The bot already uses the server: the list is as it should be, so no PATCH was sent. */
	| { state: "already"; bot: BotInfo }
	| { state: "failed"; error?: string };

/**
 * Add `server` to the card's bot through the existing per-bot connectors API (`PATCH /api/bots/:slug { connectors }`,
 * slice 5b): the same call `BotConnectors.tsx` makes, with the same default tool map for a new server (decision D2).
 * `catalog` is what the dialog just read; without one (a server that needs a key but did not answer) the tools list is
 * `{}` and the server is switched on as intent, as the per-bot toggle does.
 */
export async function enableServerForConnectCard(
	params: {
		bot: ConnectCardBot | undefined;
		server: string;
		account: string;
		catalog?: ConnectorCatalog;
	},
	deps: ConnectCardEnableDeps,
): Promise<ConnectCardEnableResult> {
	if (params.bot === undefined) return { state: "not-a-card" };
	const record = await deps.readBot(params.bot.slug);
	if (record === undefined) return { state: "failed", error: BOT_GONE };
	const current = toConnectorPatches(record.connectors);
	if (current.some((one) => one.server === params.server)) return { state: "already", bot: record };
	const next = toggleServerConnector(current, params.server, true, params.catalog, params.account);
	let updated: BotInfo | undefined;
	const committed = await commitBotConnectors(params.bot.slug, next, {
		patchBot: deps.patchBot,
		onChanged: (bot) => {
			updated = bot;
			deps.onChanged(bot);
		},
		onUnauthorized: deps.onUnauthorized,
		...(deps.refreshServers !== undefined ? { refreshServers: deps.refreshServers } : {}),
	});
	if (!committed.ok)
		return {
			state: "failed",
			...(committed.error !== undefined ? { error: committed.error } : {}),
		};
	return { state: "enabled", bot: updated ?? record };
}
