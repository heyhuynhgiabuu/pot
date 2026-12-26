// The app catalog's OAuth wrapper (docs/app-catalog-design.md §3 and §6, PR B2): start, finish and refresh of one preset's
// sign-in, and the `AuthProvider` a connection to it uses. It is built on pi-mcp's PUBLIC oauth exports only
// (`authorizeMcp`, `startAuthorization`, `exchangeAuthorizationCode`, `refreshAuthorization`, `McpOAuthProvider`; never
// `createMcpAuthProvider`, `adaptOAuthProvider`, `startMcpSignIn` or `completeMcpSignIn`), and every OAuth request goes
// through `createOAuthFetch` (connector-oauth-fetch.ts).
//
// Two kinds of sign-in share everything else (docs/google-design.md D2/D6, M10 Google slice A):
//  - `mcp-oauth` (Todoist, Notion, Linear): `authorizeMcp` discovers the server's authorization server and REGISTERS
//    pi-bot's own client. The grant keeps that client and the discovery (`ConnectorOAuthGrant`).
//  - `static-oauth` (Google, slice A): discovery and registration are OFF. Fixed metadata for the preset's `issuer`
//    (`google-oauth.ts`), and the client the OWNER created, kept once in the vault (`google-client`) rather than copied
//    into each grant. `startAuthorization`, `exchangeAuthorizationCode` and `refreshAuthorization` are called directly
//    (`pi-mcp/dist/oauth/flow.d.ts:72-82` start, `:90-94` exchange, `:95-97` refresh; pi-mcp 1.7.0), with
//    `access_type=offline` and `prompt=select_account consent` added to the authorize URL so Google shows the account chooser and returns a refresh token.
//
// What this guarantees, and why each part exists:
//  - The flow state (PKCE verifier, `state`, the half-made client) lives in ONE in-memory store per attempt and dies with
//    the attempt. It is never persisted and never handed to the vault: only a finished grant is (`writeOAuth`), built field
//    by field, so a restart loses pending attempts and keeps grants.
//  - One refresh per account at a time (`refreshing`): concurrent 401s, or a 401 and the proactive refresh, share it. All
//    three providers rotate the refresh token, so a second refresh with the old one would lose the grant (§11).
//  - A refresh saves through `replaceOAuth`, which writes only while an entry exists: a Disconnect that landed meanwhile is
//    not undone (§3 "Instead of generation counters"). The new refresh token is saved BEFORE the new access token is used.
//  - A refresh uses `refreshAuthorization`, never `authorizeMcp`: its retry on `invalid_grant` would drop the tokens and
//    start a new flow (`oauth/flow.js:296-322`). For a `static-oauth` app the refusal is read through `google-errors.ts`
//    first, so `invalid_grant` is "sign in again" while `invalid_client`/`deleted_client` are "set up Google again".
//  - Every async sign-in or refresh is fenced by ONE structural rule (`capture` / `isCurrent`):
//      1. `epochs` holds a per-`(server, account)` counter and `disconnectsInFlight` counts active `disconnect` calls,
//         both updated synchronously on `disconnect` (and bumped again in `finally` after `removeOAuth`) and on any Google
//         client change for static apps; `clientGeneration` and `clientChangesInFlight` fence Google client writes/removals
//         (serialized through `serialClient` after synchronous input validation).
//      2. Every async path (`start`, `finish`, `finishStatic`, `saveGrant`, `refreshGrant`, `staticRefreshError`, `grantOf`,
//         `authProvider().token()`) captures its key's `epoch` (plus `clientGeneration` for static apps) BEFORE its first
//         `await`.
//      3. Every state mutation after an `await` — queuing a vault grant write, updating `outcomes`, `setup`, or `reconnect`,
//         or registering an attempt — checks `isCurrent(key, snapshot)` immediately before mutating with no `await` in
//         between. A stale path still returns/throws its normal failure to its caller, and records nothing.
//  - Text that leaves this module is fixed. pi-mcp's errors carry `HTTP <status>: <body>` and the server's own
//    `error_description` (`oauth/flow.js:119-121`); both are server-controlled and reach a status, a log and the owner's
//    screen, so a failure is classified (`reason`, and for a Google app the `google` row) and the original message is never
//    copied or attached.
import { randomBytes } from "node:crypto";
import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import {
	type AuthorizationServerMetadata,
	authorizeMcp,
	exchangeAuthorizationCode,
	McpOAuthProvider,
	MemoryOAuthStateStore,
	OAuthError,
	OAuthIssuerMismatchError,
	type OAuthTokens,
	parseWwwAuthenticate,
	refreshAuthorization,
	selectResource,
	startAuthorization,
} from "@earendil-works/pi-mcp/oauth";
import {
	CONNECTOR_PRESETS,
	type ConnectorAppId,
	type ConnectorPreset,
	presetByServerName,
	presetServerName,
} from "../shared/connector-presets.ts";
import {
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_SIGN_IN_AGAIN_TEXT,
	type GoogleFailure,
	googleOAuthFailure,
} from "../shared/google-errors.ts";
import {
	createOAuthFetch,
	OAuthFetchError,
	type OAuthFetchOptions,
} from "./connector-oauth-fetch.ts";
import {
	type ConnectorOAuthGrant,
	type ConnectorSecret,
	ConnectorSecretError,
	type ConnectorVault,
	DEFAULT_ACCOUNT,
	isValidAccount,
	parseGoogleClient,
} from "./connector-vault.ts";
import { GOOGLE_AUTHORIZE_PARAMS, googleAuthorizationServerMetadata } from "./google-oauth.ts";

/** pi-mcp's own proactive-refresh skew (`oauth/auth-provider.js:11`, §1): the same number. */
export const OAUTH_REFRESH_SKEW_MS = 30_000;
/** How long a started sign-in waits for its redirect (§5). */
export const OAUTH_ATTEMPT_TTL_MS = 10 * 60_000;

/** The account's grant is gone or refused: the owner has to sign in again. The text is fixed (no server-supplied part). */
export class ConnectorOAuthReconnectError extends Error {
	constructor(server: string) {
		super(`the ${server} connector needs you to sign in again`);
		this.name = "ConnectorOAuthReconnectError";
	}
}

/**
 * The app's CLIENT is what Google refuses (docs/google-design.md §5: `invalid_client`, `deleted_client`, or no client saved
 * at all): signing in again cannot help, so the owner redoes Google setup. The text is the §5 sentence.
 */
export class ConnectorOAuthSetupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConnectorOAuthSetupError";
	}
}

/** The sign-in server could not be reached or answered with a server fault: shown as "unavailable", not "reconnect". */
export class ConnectorOAuthUnavailableError extends Error {
	constructor(server: string) {
		super(`the ${server} connector could not reach its sign-in server`);
		this.name = "ConnectorOAuthUnavailableError";
	}
}

/**
 * Why a sign-in failed, as a fixed word (never a server's text). `client` = no owner's client is saved for a `static-oauth`
 * app; `setup` = Google refused the client (docs/google-design.md §5); `cancelled` = the owner pressed Cancel.
 */
export type OAuthFailureReason =
	"issuer" | "provider" | "network" | "client" | "setup" | "cancelled";

export type OAuthStartResult =
	| { kind: "redirect"; authorizeUrl: string; state: string; expiresAt: number }
	| { kind: "failed"; reason: OAuthFailureReason };

/**
 * What a finish answers. A `failed` carries pi-bot's fixed sentence when one helps (`message`): never a word the provider
 * sent. The web's return page answers on `kind` alone.
 */
export type OAuthFinishResult =
	| { kind: "connected"; account?: string }
	| { kind: "expired" }
	| { kind: "failed"; reason: OAuthFailureReason; google?: GoogleFailure; message?: string };

/**
 * What a cancelled sign-in answers (docs/google-design.md §5's `access_denied` row): the owner pressed Cancel on the
 * provider's page, so the attempt is burnt and nothing changed. `message` is the §5 sentence, or absent for a provider whose
 * cancel means nothing to pi-bot.
 */
export type OAuthCancelResult = { kind: "cancelled"; message?: string } | { kind: "expired" };

/**
 * What the owner's own Google client is, for the setup form: the id (not a secret) and the last 4 characters (D6). An
 * unreadable vault is `error`, with no detail: the vault's own message names a file and never belongs in an answer.
 */
export type GoogleClientState =
	| { state: "present"; clientId: string; secretLast4: string }
	| { state: "missing" }
	| { state: "error" };

/** The result of saving or clearing the client: the apps whose grants went with it (they need a new sign-in). */
export type GoogleClientChange = { disconnected: readonly ConnectorAppId[] };

/**
 * Whether one app's last sign-in or refresh worked (docs/google-design.md §5 "Where the setup state lives"): derived from
 * the vault's grant plus what this process saw, never stored in the vault and never holding a token.
 */
export type OAuthLastWorked =
	| { state: "worked"; at: number | null }
	| { state: "failed"; at: number; reason: OAuthFailureReason; message: string }
	| { state: "never" };

export type ConnectorOAuthOptions = {
	vault: ConnectorVault;
	/** The harness clock (epoch ms); default `Date.now`. */
	now?: () => number;
	/** Passed to `createOAuthFetch`: the socket and resolver tests inject; default the guarded real ones. */
	fetch?: OAuthFetchOptions;
	/** The catalog's apps; default the shipped `CONNECTOR_PRESETS`. A test runs a `static-oauth` app before slice B ships them. */
	presets?: readonly ConnectorPreset[];
	/**
	 * The fixed metadata of a `static-oauth` issuer, or `undefined` for an unknown one. Default Google's own table
	 * (`google-oauth.ts`); the tests' fake issuer passes its own.
	 */
	metadata?: (issuer: string) => AuthorizationServerMetadata | undefined;
};

/** The OAuth side of the connectors of one install. */
export type ConnectorOAuth = {
	/** Begin a sign-in for `presetId` (`account`, default `"default"`) at `redirectUrl`: the authorize URL and the `state` that keys the attempt. */
	start(presetId: ConnectorAppId, redirectUrl: string, account?: string): Promise<OAuthStartResult>;
	/** End the sign-in `state` with the provider's `code` (and `iss`): on success the grant is in the vault. Single use. */
	finish(
		presetId: ConnectorAppId,
		state: string,
		code: string,
		iss?: string,
	): Promise<OAuthFinishResult>;
	/**
	 * End the sign-in `state` because the owner pressed Cancel on the provider's page (`error=access_denied`, §5): the
	 * attempt is burnt exactly once, no exchange is made, and the grant is untouched.
	 */
	cancel(presetId: ConnectorAppId, state: string): Promise<OAuthCancelResult>;
	/** Forget the pending attempt and delete the grant of `presetId`'s account. */
	disconnect(presetId: ConnectorAppId, account?: string): Promise<void>;
	/** Every known account of `server` (stored OAuth grants union in-memory failure/status keys), sorted `"default"` first then ASCII. */
	listAccounts(server: string): Promise<string[]>;
	/** The `AuthProvider` of one connection: reads the grant per request, refreshes inside the skew and after a 401. */
	authProvider(server: string, account: string): AuthProvider;
	/** The account's access token as a redaction secret (`redactWith`), or why there is none. */
	secret(server: string, account: string): Promise<ConnectorSecret>;
	/**
	 * Every secret a text about this account must be redacted against: its access token and, for a `static-oauth` app, the
	 * owner's Google client secret (D6: it joins the redaction secrets).
	 */
	redactionSecrets(server: string, account: string): Promise<readonly ConnectorSecret[]>;
	/** Whether the account was found to need a sign-in again since it last connected (`insufficient_scope`, refused refresh). */
	needsReconnect(server: string, account: string): boolean;
	/**
	 * The §5 sentence of a CLIENT Google refused since the account last connected (`invalid_client`, `deleted_client`), or
	 * `undefined`. A status that was `ready` when such a refusal happened is a `needs-setup`, not a reconnect.
	 */
	setupNeeded(server: string, account: string): string | undefined;
	/** Whether the account's last sign-in or refresh worked, for the setup check (§5). Never holds a secret. */
	lastWorked(server: string, account: string): Promise<OAuthLastWorked>;
	/** The owner's saved Google client as the setup form shows it: the id and the last 4 characters, never the secret. */
	googleClientState(): Promise<GoogleClientState>;
	/**
	 * Save (or replace) the owner's Google client. Replacing it with a DIFFERENT client id disconnects every `static-oauth`
	 * app: their refresh tokens belong to the old client (D6, §5).
	 */
	setGoogleClient(client: { clientId: string; clientSecret: string }): Promise<GoogleClientChange>;
	/** Forget the owner's Google client and disconnect every `static-oauth` app (D6, §5). */
	clearGoogleClient(): Promise<GoogleClientChange>;
	/** Resolves when no refresh is in flight: the harness awaits it before it closes (§6). */
	settled(): Promise<void>;
};

/** What every attempt carries: the app and account it is for, where it returns to, and when it stops being usable. */
type AttemptBase = {
	preset: ConnectorPreset;
	account: string;
	redirectUrl: string;
	expiresAt: number;
};

/** A `mcp-oauth` attempt: pi-mcp's provider state (PKCE verifier, `state`, the client it registered). */
type RegisteredAttempt = AttemptBase & { kind: "registered"; store: MemoryOAuthStateStore };

/** A `static-oauth` attempt: the PKCE verifier its exchange needs, and the client ID it started with. */
type StaticAttempt = AttemptBase & { kind: "static"; codeVerifier: string; clientId: string };

/** One sign-in in flight. Tagged, so neither kind can reach a field the other holds (and neither is optional). */
type Attempt = RegisteredAttempt | StaticAttempt;

/** Build the OAuth side over `options.vault`. */
export function createConnectorOAuth(options: ConnectorOAuthOptions): ConnectorOAuth {
	const { vault } = options;
	const now = options.now ?? Date.now;
	const presets = options.presets ?? CONNECTOR_PRESETS;
	const metadataOf = options.metadata ?? googleAuthorizationServerMetadata;
	const attempts = new Map<string, Attempt>();
	const refreshing = new Map<string, Promise<void>>();
	const reconnect = new Set<string>();
	/** The §5 sentence of a refused client, per account: a status that was `ready` becomes `needs-setup` (§5, minor 2). */
	const setup = new Map<string, string>();
	/**
	 * Per-`(server, account)` epoch, bumped synchronously on `disconnect` (and again in `finally` after `removeOAuth`) and
	 * on any Google client change for static apps.
	 */
	const epochs = new Map<string, number>();
	/** Per-`(server, account)` count of `disconnect` calls currently awaiting `removeOAuth`. */
	const disconnectsInFlight = new Map<string, number>();
	/**
	 * How many times the owner's Google client was changed (bumped on start and in `finally` on completion).
	 */
	let clientGeneration = 0;
	/**
	 * How many `setGoogleClient` / `clearGoogleClient` operations are queued or running (`serialClient`). Stops a sign-in or
	 * refresh that read the old client while a change is pending from queuing behind the vault write/removal (D6, §5).
	 */
	let clientChangesInFlight = 0;
	/** Serializes `setGoogleClient` and `clearGoogleClient` so read-compare-write never interleaves across client changes. */
	let clientTail: Promise<unknown> = Promise.resolve();
	function serialClient<T>(operation: () => Promise<T>): Promise<T> {
		const run = clientTail.then(operation, operation);
		clientTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
	/** The last outcome of one account's sign-in or refresh (in memory: a restart derives it from the grant again). */
	const outcomes = new Map<string, OAuthLastWorked>();
	const fetches = new Map<ConnectorAppId, McpFetch>();
	// One allowlist per app, from the preset's own `oauthOrigins` (§3, §5): a `static-oauth` app names Google's two, and the
	// endpoints it calls are in them (google-oauth.test.ts asserts that of the shipped table, so the two cannot drift apart).
	const oauthFetch = (preset: ConnectorPreset): McpFetch => {
		let made = fetches.get(preset.id);
		if (!made) {
			made = createOAuthFetch(preset.oauthOrigins, options.fetch);
			fetches.set(preset.id, made);
		}
		return made;
	};
	const keyOf = (server: string, account: string) => `${server}@${account}`;
	const validAccount = (account: string): string => {
		if (!isValidAccount(account))
			throw new ConnectorSecretError(
				'the account must be 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit',
			);
		return account;
	};
	const trackedAccountsOf = (server: string): Set<string> => {
		const prefix = `${server}@`;
		const found = new Set<string>();
		const scan = (keys: Iterable<string>) => {
			for (const key of keys) if (key.startsWith(prefix)) found.add(key.slice(prefix.length));
		};
		scan(epochs.keys());
		scan(refreshing.keys());
		scan(reconnect);
		scan(setup.keys());
		scan(outcomes.keys());
		for (const attempt of attempts.values())
			if (presetServerName(attempt.preset.id) === server) found.add(attempt.account);
		return found;
	};
	const staticPresets = () => presets.filter((preset) => preset.auth.kind === "static-oauth");

	type Snapshot = { epoch: number; clientGeneration?: number };
	const epochOf = (key: string): number => epochs.get(key) ?? 0;
	const bumpEpoch = (key: string): void => {
		epochs.set(key, epochOf(key) + 1);
	};
	const bumpStaticEpochs = (): void => {
		for (const preset of staticPresets()) {
			const server = presetServerName(preset.id);
			const accounts = trackedAccountsOf(server);
			accounts.add(DEFAULT_ACCOUNT);
			for (const account of accounts) bumpEpoch(keyOf(server, account));
		}
	};
	const capture = (key: string, isStatic: boolean): Snapshot => ({
		epoch: epochOf(key),
		...(isStatic ? { clientGeneration } : {}),
	});
	const isCurrent = (key: string, snapshot: Snapshot): boolean =>
		epochOf(key) === snapshot.epoch &&
		(disconnectsInFlight.get(key) ?? 0) === 0 &&
		(snapshot.clientGeneration === undefined ||
			(clientGeneration === snapshot.clientGeneration && clientChangesInFlight === 0));

	/** Drop expired attempts and any attempt of `(presetId, account)`: at most one pending attempt per app account. */
	function sweep(presetId?: ConnectorAppId, account?: string): void {
		for (const [state, attempt] of attempts)
			if (
				attempt.expiresAt <= now() ||
				(presetId !== undefined &&
					attempt.preset.id === presetId &&
					(account === undefined || attempt.account === account))
			)
				attempts.delete(state);
	}

	/** The owner's Google client in pi-mcp's shape, or the reason a `static-oauth` step cannot go on. */
	async function googleClient(): Promise<
		| { ok: true; client: { client_id: string; client_secret: string } }
		| { ok: false; reason: OAuthFailureReason; message: string }
	> {
		const read = await vault.readGoogleClient();
		if (read.state === "present")
			return {
				ok: true,
				client: { client_id: read.client.clientId, client_secret: read.client.clientSecret },
			};
		if (read.state === "missing")
			return { ok: false, reason: "client", message: GOOGLE_CLIENT_MISSING_TEXT };
		return { ok: false, reason: "provider", message: "the connector vault could not be read" };
	}

	async function start(
		presetId: ConnectorAppId,
		redirectUrl: string,
		rawAccount = DEFAULT_ACCOUNT,
	): Promise<OAuthStartResult> {
		const account = validAccount(rawAccount);
		const preset = presetOf(presetId, presets);
		sweep(presetId, account);
		const key = keyOf(presetServerName(presetId), account);
		const snapshot = capture(key, preset.auth.kind === "static-oauth");
		if (preset.auth.kind === "static-oauth")
			return startStatic(preset, account, redirectUrl, key, snapshot);
		const serverUrl = String(new URL(preset.url));
		const store = new MemoryOAuthStateStore();
		// The DCR client of an earlier sign-in is reused only for the redirect URI it was registered for: `authorizeMcp`
		// would otherwise send its `client_id` with a `redirect_uri` it does not know. Another redirect registers anew in
		// the attempt; the old grant stays until a finish replaces it.
		const stored = await vault.readOAuth(presetServerName(presetId), account);
		store.save({
			serverUrl,
			...(stored.state === "present" && stored.grant.redirectUri === redirectUrl
				? { clientInformation: stored.grant.clientInformation }
				: {}),
		});
		let authorizeUrl: URL | undefined;
		const provider = providerFor(serverUrl, redirectUrl, store, (url) => {
			authorizeUrl = url;
		});
		try {
			await authorizeMcp(provider, {
				serverUrl,
				scope: preset.scope,
				fetch: oauthFetch(preset),
				skipRefresh: true,
			});
			const state = await provider.state();
			if (!authorizeUrl) return { kind: "failed", reason: "provider" };
			if (!isCurrent(key, snapshot)) return { kind: "failed", reason: "provider" };
			const expiresAt = now() + OAUTH_ATTEMPT_TTL_MS;
			attempts.set(state, { kind: "registered", preset, account, redirectUrl, store, expiresAt });
			return { kind: "redirect", authorizeUrl: authorizeUrl.href, state, expiresAt };
		} catch (error) {
			return { kind: "failed", reason: reasonOf(error) };
		}
	}

	/**
	 * A `static-oauth` start (docs/google-design.md §5, slice A): the owner's client and Google's FIXED metadata, so
	 * nothing is discovered and nothing is registered. `access_type=offline` and `prompt=select_account consent` let the
	 * owner pick the right account (multi-account sign-in) and make Google return a refresh token (§2 point 4, §9).
	 */
	async function startStatic(
		preset: ConnectorPreset,
		account: string,
		redirectUrl: string,
		key: string,
		snapshot: Snapshot,
	): Promise<OAuthStartResult> {
		const issuer = staticIssuerOf(preset);
		const metadata = metadataOf(issuer);
		if (!metadata) return { kind: "failed", reason: "provider" };
		const client = await googleClient();
		if (!client.ok) return { kind: "failed", reason: client.reason };
		const state = randomState();
		try {
			const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
				metadata,
				clientInformation: client.client,
				redirectUrl,
				scope: preset.scope,
				state,
			});
			for (const [name, value] of GOOGLE_AUTHORIZE_PARAMS)
				authorizationUrl.searchParams.set(name, value);
			if (!isCurrent(key, snapshot)) return { kind: "failed", reason: "client" };
			const expiresAt = now() + OAUTH_ATTEMPT_TTL_MS;
			attempts.set(state, {
				kind: "static",
				preset,
				account,
				redirectUrl,
				codeVerifier,
				clientId: client.client.client_id,
				expiresAt,
			});
			return { kind: "redirect", authorizeUrl: authorizationUrl.href, state, expiresAt };
		} catch (error) {
			return { kind: "failed", reason: reasonOf(error) };
		}
	}

	async function finish(
		presetId: ConnectorAppId,
		state: string,
		code: string,
		iss?: string,
	): Promise<OAuthFinishResult> {
		const attempt = attempts.get(state);
		// Deleted at once: an attempt is single use, whatever the exchange does next.
		attempts.delete(state);
		if (!attempt || attempt.preset.id !== presetId || attempt.expiresAt <= now())
			return { kind: "expired" };
		const account = attempt.account;
		const key = keyOf(presetServerName(presetId), account);
		const snapshot = capture(key, attempt.kind === "static");
		if (attempt.kind === "static") return finishStatic(attempt, code, iss, key, snapshot);
		const { preset, redirectUrl, store } = attempt;
		const serverUrl = String(new URL(preset.url));
		const provider = providerFor(serverUrl, redirectUrl, store, () => {});
		try {
			await authorizeMcp(provider, {
				serverUrl,
				scope: preset.scope,
				authorizationCode: code,
				...(iss === undefined ? {} : { iss }),
				authorizationRedirectUrl: redirectUrl,
				fetch: oauthFetch(preset),
			});
		} catch (error) {
			return { kind: "failed", reason: reasonOf(error) };
		}
		const done = await store.load();
		if (!done?.tokens || !done.clientInformation || !done.discovery)
			return { kind: "failed", reason: "provider" };
		// Field by field: the store's `codeVerifier` and `oauthState` must not reach the vault.
		const grant: ConnectorOAuthGrant = {
			clientInformation: done.clientInformation,
			tokens: done.tokens,
			tokensExpireAt: expiryOf(done.tokens, now()),
			discovery: done.discovery,
			scope: done.tokens.scope ?? preset.scope,
			redirectUri: redirectUrl,
		};
		const saved = await saveGrant(preset, account, grant, snapshot);
		return saved
			? { kind: "connected", ...(account === DEFAULT_ACCOUNT ? {} : { account }) }
			: { kind: "expired" };
	}

	/**
	 * A `static-oauth` finish: the code exchange at Google's fixed token endpoint with the owner's client. The grant holds
	 * only the tokens (D6): the client stays in its one vault key. RFC 9207 (`iss`) is checked here, since the flow is not
	 * `authorizeMcp`'s.
	 */
	async function finishStatic(
		attempt: StaticAttempt,
		code: string,
		iss: string | undefined,
		key: string,
		snapshot: Snapshot,
	): Promise<OAuthFinishResult> {
		const { preset, account, redirectUrl, codeVerifier } = attempt;
		const issuer = staticIssuerOf(preset);
		const metadata = metadataOf(issuer);
		if (!metadata) return { kind: "failed", reason: "provider" };
		if (iss !== undefined && iss !== metadata.issuer) return { kind: "failed", reason: "issuer" };
		const client = await googleClient();
		if (!client.ok) return { kind: "failed", reason: client.reason, message: client.message };
		if (client.client.client_id !== attempt.clientId)
			return { kind: "failed", reason: "client", message: GOOGLE_SIGN_IN_AGAIN_TEXT };
		let tokens: OAuthTokens;
		try {
			tokens = await exchangeAuthorizationCode(issuer, {
				metadata,
				clientInformation: client.client,
				code,
				codeVerifier,
				redirectUrl,
				fetch: oauthFetch(preset),
			});
		} catch (error) {
			const failed = failedStatic(error, "exchange");
			if (failed.google?.kind === "setup" && isCurrent(key, snapshot)) {
				const server = presetServerName(preset.id);
				noteFailure(server, account, "setup", failed.google.message);
				needSetup(server, account, failed.google.message);
			}
			return failed;
		}
		const granted = withScope(tokens, preset.scope);
		const saved = await saveGrant(
			preset,
			account,
			{
				tokens: granted,
				tokensExpireAt: expiryOf(granted, now()),
				scope: granted.scope ?? preset.scope,
				redirectUri: redirectUrl,
			},
			snapshot,
		);
		if (!saved) {
			// A disconnect or client change raced with the exchange or vault write: nothing was recorded.
			const held = await vault.readGoogleClient();
			return {
				kind: "failed",
				reason: "client",
				message: held.state === "present" ? GOOGLE_SIGN_IN_AGAIN_TEXT : GOOGLE_CLIENT_MISSING_TEXT,
			};
		}
		return { kind: "connected", ...(account === DEFAULT_ACCOUNT ? {} : { account }) };
	}

	/** A cancelled sign-in: burn the attempt, exchange nothing, and say what §5 says about it. */
	async function cancel(presetId: ConnectorAppId, state: string): Promise<OAuthCancelResult> {
		const attempt = attempts.get(state);
		attempts.delete(state);
		if (!attempt || attempt.preset.id !== presetId || attempt.expiresAt <= now())
			return { kind: "expired" };
		const row =
			attempt.kind === "static"
				? googleOAuthFailure("access_denied", "authorize")
				: ({ kind: "unchanged" } as const);
		return row.kind === "cancel"
			? { kind: "cancelled", message: row.message }
			: { kind: "cancelled" };
	}

	async function disconnect(presetId: ConnectorAppId, rawAccount = DEFAULT_ACCOUNT): Promise<void> {
		const account = validAccount(rawAccount);
		for (const [state, attempt] of attempts)
			if (attempt.preset.id === presetId && attempt.account === account) attempts.delete(state);
		const key = keyOf(presetServerName(presetId), account);
		disconnectsInFlight.set(key, (disconnectsInFlight.get(key) ?? 0) + 1);
		bumpEpoch(key);
		reconnect.delete(key);
		setup.delete(key);
		outcomes.delete(key);
		try {
			await vault.removeOAuth(presetServerName(presetId), account);
		} finally {
			bumpEpoch(key);
			const next = (disconnectsInFlight.get(key) ?? 1) - 1;
			if (next <= 0) disconnectsInFlight.delete(key);
			else disconnectsInFlight.set(key, next);
		}
	}

	/** Write one finished grant and forget this account's failures, then note that its sign-in worked (only if current). */
	async function saveGrant(
		preset: ConnectorPreset,
		account: string,
		grant: ConnectorOAuthGrant,
		snapshot: Snapshot,
	): Promise<boolean> {
		const server = presetServerName(preset.id);
		const key = keyOf(server, account);
		if (!isCurrent(key, snapshot)) return false;
		await vault.writeOAuth(server, account, grant);
		if (!isCurrent(key, snapshot)) return false;
		reconnect.delete(key);
		setup.delete(key);
		outcomes.set(key, { state: "worked", at: now() });
		return true;
	}

	/** The grant, or the error a connection reports for it: missing is a sign-in again, an unreadable vault is not. */
	async function grantOf(
		server: string,
		account: string,
		snapshot?: Snapshot,
	): Promise<ConnectorOAuthGrant> {
		const preset = presetOfServer(server, presets);
		const key = keyOf(server, account);
		const captured = snapshot ?? capture(key, preset.auth.kind === "static-oauth");
		const read = await vault.readOAuth(server, account);
		if (read.state === "present") return read.grant;
		if (read.state === "missing") {
			if (
				preset.auth.kind === "static-oauth" &&
				(await vault.readGoogleClient()).state === "missing"
			) {
				if (isCurrent(key, captured)) {
					noteFailure(server, account, "client", GOOGLE_CLIENT_MISSING_TEXT);
					needSetup(server, account, GOOGLE_CLIENT_MISSING_TEXT);
				}
				throw new ConnectorOAuthSetupError(GOOGLE_CLIENT_MISSING_TEXT);
			}
			throw needReconnect(server, account, captured);
		}
		throw new Error(`the connector vault could not be read, so nothing was sent: ${read.detail}`);
	}

	function needReconnect(
		server: string,
		account: string,
		snapshot?: Snapshot,
	): ConnectorOAuthReconnectError {
		const key = keyOf(server, account);
		if (!snapshot || isCurrent(key, snapshot)) {
			reconnect.add(key);
			// A sign-in again replaces a setup refusal: the two are never true of one account at once.
			setup.delete(key);
		}
		return new ConnectorOAuthReconnectError(server);
	}

	/** Note that Google refused the CLIENT: the account needs setup, not a sign-in (§5). Returns nothing on purpose. */
	function needSetup(server: string, account: string, message: string): void {
		const key = keyOf(server, account);
		setup.set(key, message);
		reconnect.delete(key);
	}

	/**
	 * Forget every static app's "the client is wrong" refusal — its flag and its recorded outcome — for the account the client is
	 * saved for. The owner replaced the client those sentences were about (a rotated secret for the same id), so they are no
	 * longer true. A `worked` outcome and a sign-in-again refusal stay: only a `setup` failure belongs to the old secret.
	 */
	function forgetSetupRefusals(): void {
		for (const preset of staticPresets()) {
			const prefix = `${presetServerName(preset.id)}@`;
			for (const key of [...setup.keys()]) {
				if (key.startsWith(prefix)) setup.delete(key);
			}
			for (const [key, outcome] of [...outcomes.entries()]) {
				if (key.startsWith(prefix) && outcome.state === "failed" && outcome.reason === "setup")
					outcomes.delete(key);
			}
		}
	}

	/** Note that an account's last sign-in or refresh failed, with the fixed sentence a status and the setup check show. */
	function noteFailure(
		server: string,
		account: string,
		reason: OAuthFailureReason,
		message: string,
	): void {
		outcomes.set(keyOf(server, account), { state: "failed", at: now(), reason, message });
	}

	/** One refresh per account: a caller that finds one in flight waits for it instead of starting a second. */
	function refresh(server: string, account: string, stale: string | undefined): Promise<void> {
		const key = keyOf(server, account);
		const running = refreshing.get(key);
		if (running) return running;
		const run = refreshGrant(server, account, stale).finally(() => refreshing.delete(key));
		refreshing.set(key, run);
		return run;
	}

	async function refreshGrant(
		server: string,
		account: string,
		stale: string | undefined,
	): Promise<void> {
		const preset = presetOfServer(server, presets);
		const key = keyOf(server, account);
		const snapshot = capture(key, preset.auth.kind === "static-oauth");
		const grant = await grantOf(server, account, snapshot);
		// Another request already replaced the token this one was refused with: nothing to refresh.
		if (stale !== undefined && grant.tokens.access_token !== stale) return;
		if (!grant.tokens.refresh_token) {
			if (isCurrent(key, snapshot))
				noteFailure(server, account, "provider", new ConnectorOAuthReconnectError(server).message);
			throw needReconnect(server, account, snapshot);
		}
		let tokens: OAuthTokens;
		// The PRESET decides where the client comes from (D6): a `static-oauth` app reads the owner's one vault key, and the
		// grant's own client (written by an older, registered sign-in) is never preferred over it — that is what "replacing
		// the client never leaves stale copies" means.
		if (preset.auth.kind === "static-oauth") {
			const client = await googleClient();
			if (!client.ok) {
				// An unreadable vault is unavailable, not a broken setup: never blame the owner's client or mark needs-setup.
				if (client.reason === "provider") throw new ConnectorOAuthUnavailableError(server);
				if (isCurrent(key, snapshot)) {
					noteFailure(server, account, client.reason, client.message);
					if (client.reason === "client") needSetup(server, account, client.message);
				}
				throw new ConnectorOAuthSetupError(client.message);
			}
			const metadata = metadataOf(staticIssuerOf(preset));
			if (!metadata) throw new ConnectorOAuthUnavailableError(server);
			try {
				tokens = await refreshAuthorization(staticIssuerOf(preset), {
					metadata,
					clientInformation: client.client,
					fetch: oauthFetch(preset),
					refreshToken: grant.tokens.refresh_token,
				});
			} catch (error) {
				throw staticRefreshError(server, account, error, snapshot);
			}
		} else {
			if (!grant.discovery) throw needReconnect(server, account, snapshot);
			try {
				tokens = await refreshAuthorization(grant.discovery.authorizationServerUrl, {
					metadata: grant.discovery.authorizationServerMetadata,
					clientInformation: grant.clientInformation as NonNullable<
						ConnectorOAuthGrant["clientInformation"]
					>,
					resource: selectResource(preset.url, grant.discovery.resourceMetadata),
					fetch: oauthFetch(preset),
					refreshToken: grant.tokens.refresh_token,
				});
			} catch (error) {
				// An OAuth refusal (`invalid_grant`, `invalid_client`…) is final; a server fault or a network failure is not.
				if (error instanceof OAuthError && error.code !== "server_error") {
					if (isCurrent(key, snapshot))
						noteFailure(
							server,
							account,
							"provider",
							new ConnectorOAuthReconnectError(server).message,
						);
					throw needReconnect(server, account, snapshot);
				}
				throw new ConnectorOAuthUnavailableError(server);
			}
		}
		if (!isCurrent(key, snapshot)) {
			if (
				preset.auth.kind === "static-oauth" &&
				(await vault.readGoogleClient()).state === "missing"
			)
				throw new ConnectorOAuthSetupError(GOOGLE_CLIENT_MISSING_TEXT);
			throw new ConnectorOAuthReconnectError(server);
		}
		// A refresh without `scope` keeps the grant's (RFC 6749 §6).
		const next = { ...tokens, scope: tokens.scope ?? grant.tokens.scope };
		const saved = await vault.replaceOAuth(
			server,
			account,
			{
				...grant,
				tokens: next,
				tokensExpireAt: expiryOf(next, now()),
				scope: next.scope ?? grant.scope,
			},
			grant.tokens,
		);
		if (!isCurrent(key, snapshot)) {
			// A disconnect or client change landed while `replaceOAuth` ran: record nothing and fail the stale caller.
			if (
				preset.auth.kind === "static-oauth" &&
				(await vault.readGoogleClient()).state === "missing"
			)
				throw new ConnectorOAuthSetupError(GOOGLE_CLIENT_MISSING_TEXT);
			throw new ConnectorOAuthReconnectError(server);
		}
		if (!saved) {
			// Gone meanwhile (e.g. removed on disk), or replaced by a concurrent sign-in: never undo a newer grant, and if
			// the client is gone for a static app leave `needs-setup` rather than `reconnect`.
			if ((await vault.readOAuth(server, account)).state !== "present") {
				if (
					preset.auth.kind === "static-oauth" &&
					(await vault.readGoogleClient()).state === "missing"
				) {
					if (isCurrent(key, snapshot)) {
						noteFailure(server, account, "client", GOOGLE_CLIENT_MISSING_TEXT);
						needSetup(server, account, GOOGLE_CLIENT_MISSING_TEXT);
					}
					throw new ConnectorOAuthSetupError(GOOGLE_CLIENT_MISSING_TEXT);
				}
				throw needReconnect(server, account, snapshot);
			}
			return;
		}
		reconnect.delete(key);
		setup.delete(key);
		outcomes.set(key, { state: "worked", at: now() });
	}

	/** A refused `static-oauth` refresh, read through the §5 table: sign in again, set up Google again, or unavailable. */
	function staticRefreshError(
		server: string,
		account: string,
		error: unknown,
		snapshot: Snapshot,
	): Error {
		const key = keyOf(server, account);
		if (error instanceof OAuthError) {
			const row = googleOAuthFailure(error.code, "refresh");
			if (row.kind === "sign-in-again") {
				if (isCurrent(key, snapshot)) noteFailure(server, account, "provider", row.message);
				return needReconnect(server, account, snapshot);
			}
			if (row.kind === "setup") {
				if (isCurrent(key, snapshot)) {
					noteFailure(server, account, "setup", row.message);
					needSetup(server, account, row.message);
				}
				return new ConnectorOAuthSetupError(row.message);
			}
			if (row.kind === "cancel") {
				if (isCurrent(key, snapshot)) noteFailure(server, account, "cancelled", row.message);
				return needReconnect(server, account, snapshot);
			}
			// A code §5 does not name is final all the same (a refresh cannot succeed twice with one token): reconnect.
			if (error.code !== "server_error") {
				if (isCurrent(key, snapshot))
					noteFailure(
						server,
						account,
						"provider",
						new ConnectorOAuthReconnectError(server).message,
					);
				return needReconnect(server, account, snapshot);
			}
		}
		return new ConnectorOAuthUnavailableError(server);
	}

	function authProvider(server: string, account: string): AuthProvider {
		const preset = presetOfServer(server, presets);
		const key = keyOf(server, account);
		const isStatic = preset.auth.kind === "static-oauth";
		return {
			async token() {
				const snapshot = capture(key, isStatic);
				await refreshing.get(key)?.catch(() => undefined);
				let grant = await grantOf(server, account, snapshot);
				if (grant.tokens.refresh_token && grant.tokensExpireAt - OAUTH_REFRESH_SKEW_MS <= now()) {
					// A failed refresh falls through: the request goes out and the server's 401 decides (`oauth/auth-provider.js:48-58`).
					await refresh(server, account, grant.tokens.access_token).catch(() => undefined);
					grant = await grantOf(server, account, snapshot);
				}
				return grant.tokens.access_token;
			},
			async onUnauthorized({ response, token }) {
				const snapshot = capture(key, isStatic);
				const challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
				// A refresh keeps the granted scope, and pi-bot never asks for a broader one: the owner signs in again. Under the
				// same fence as every other async path (`capture`/`isCurrent`): another request may already have replaced the token
				// this one was refused with (then nothing is recorded), and the owner may have changed or cleared the Google client
				// meanwhile (then the answer is a setup error, not a sign-in again — D6, §5).
				if (challenge.error === "insufficient_scope") {
					// Throws "sign in again" (or the setup sentence) when the grant went with a Disconnect: that IS the answer.
					const grant = await grantOf(server, account, snapshot);
					// A token that is no longer the one refused means another request refreshed it: this refusal is stale.
					if (token !== undefined && grant.tokens.access_token !== token) return;
					if (isStatic && (await vault.readGoogleClient()).state === "missing") {
						// Checked AFTER the read and with no `await` in between (the fence rule): a client saved meanwhile does not
						// turn this answer into a setup error, and one cleared meanwhile does.
						if (isCurrent(key, snapshot)) {
							noteFailure(server, account, "client", GOOGLE_CLIENT_MISSING_TEXT);
							needSetup(server, account, GOOGLE_CLIENT_MISSING_TEXT);
						}
						throw new ConnectorOAuthSetupError(GOOGLE_CLIENT_MISSING_TEXT);
					}
					throw needReconnect(server, account, snapshot);
				}
				await refresh(server, account, token);
			},
		};
	}

	/** The account's access token, as a redaction secret; a static-client app adds the owner's client secret (D6). */
	async function secretOf(server: string, account: string): Promise<ConnectorSecret> {
		const read = await vault.readOAuth(server, account);
		if (read.state === "present")
			return { state: "present", secret: read.grant.tokens.access_token };
		return read.state === "missing" ? read : { state: "error", detail: read.detail };
	}

	return {
		start,
		finish,
		cancel,
		disconnect,
		async listAccounts(server) {
			const stored = await vault.listOAuthAccounts(server);
			const all = new Set<string>(stored);
			const prefix = `${server}@`;
			for (const key of outcomes.keys())
				if (key.startsWith(prefix)) all.add(key.slice(prefix.length));
			for (const key of setup.keys()) if (key.startsWith(prefix)) all.add(key.slice(prefix.length));
			for (const key of reconnect) if (key.startsWith(prefix)) all.add(key.slice(prefix.length));
			return [...all].sort((a, b) => {
				if (a === DEFAULT_ACCOUNT) return b === DEFAULT_ACCOUNT ? 0 : -1;
				if (b === DEFAULT_ACCOUNT) return 1;
				return a < b ? -1 : a > b ? 1 : 0;
			});
		},
		authProvider,
		secret: secretOf,
		async redactionSecrets(server, account) {
			const out: ConnectorSecret[] = [await secretOf(server, account)];
			const preset = presetByServerName(server, presets);
			if (preset?.auth.kind === "static-oauth") {
				const read = await vault.readGoogleClient();
				if (read.state === "present")
					out.push({ state: "present", secret: read.client.clientSecret });
			}
			return out;
		},
		needsReconnect: (server, account) => reconnect.has(keyOf(server, account)),
		// The §5 sentence of a refused client, for a status that was already `ready` when the refusal landed (§5, D6).
		setupNeeded: (server, account) => setup.get(keyOf(server, account)),
		async lastWorked(server, account) {
			const seen = outcomes.get(keyOf(server, account));
			if (seen) return seen;
			// A restart: the vault still says the app is signed in, so it worked; the exact time of that run is gone.
			return (await vault.readOAuth(server, account)).state === "present"
				? { state: "worked", at: null }
				: { state: "never" };
		},
		async googleClientState() {
			const read = await vault.readGoogleClient();
			if (read.state === "present")
				return {
					state: "present",
					clientId: read.client.clientId,
					secretLast4: lastFour(read.client.clientSecret),
				};
			// A vault that could not be read says only that: its own message names a file, and a caller may show it.
			return read.state === "missing" ? { state: "missing" } : { state: "error" };
		},
		async setGoogleClient(client) {
			const checked = parseGoogleClient({
				clientId: typeof client.clientId === "string" ? client.clientId.trim() : "",
				clientSecret: typeof client.clientSecret === "string" ? client.clientSecret.trim() : "",
			});
			if (checked === undefined)
				throw new ConnectorSecretError(
					"a Google client needs a client ID and a client secret without spaces or line breaks",
				);
			clientChangesInFlight += 1;
			clientGeneration += 1;
			bumpStaticEpochs();
			return serialClient(async () => {
				try {
					const stored = await vault.readGoogleClient();
					const sameId = stored.state === "present" && stored.client.clientId === checked.clientId;
					// Only a DIFFERENT client id invalidates the grants: the same id saved again (a rotated secret for the same
					// client) leaves the tokens valid (D6, §5).
					if (!sameId) await disconnectStaticApps();
					await vault.writeGoogleClient(checked);
					// The secret the owner just replaced was the one Google refused, so whatever said "set up Google again" was
					// about the client that is gone: it goes with it (the GRANTS stay: the id never changed).
					if (sameId) forgetSetupRefusals();
					return { disconnected: sameId ? [] : staticPresets().map((preset) => preset.id) };
				} finally {
					clientGeneration += 1;
					bumpStaticEpochs();
					clientChangesInFlight -= 1;
				}
			});
		},
		async clearGoogleClient() {
			clientChangesInFlight += 1;
			clientGeneration += 1;
			bumpStaticEpochs();
			return serialClient(async () => {
				try {
					await disconnectStaticApps();
					await vault.removeGoogleClient();
					return { disconnected: staticPresets().map((preset) => preset.id) };
				} finally {
					clientGeneration += 1;
					bumpStaticEpochs();
					clientChangesInFlight -= 1;
				}
			});
		},
		async settled() {
			await Promise.allSettled([...refreshing.values(), clientTail]);
		},
	};

	/** Disconnect every account of every `static-oauth` app: their refresh tokens die with the client that issued them (D6, §5). */
	async function disconnectStaticApps(): Promise<ConnectorAppId[]> {
		const done: ConnectorAppId[] = [];
		for (const preset of staticPresets()) {
			const server = presetServerName(preset.id);
			const accounts = new Set<string>(await vault.listOAuthAccounts(server));
			for (const account of trackedAccountsOf(server)) accounts.add(account);
			accounts.add(DEFAULT_ACCOUNT);
			for (const account of accounts) await disconnect(preset.id, account);
			done.push(preset.id);
		}
		return done;
	}
}

/** What a sign-in needs from a `static-oauth` preset: its issuer, which the metadata table is keyed by. */
function staticIssuerOf(preset: ConnectorPreset): string {
	if (preset.auth.kind !== "static-oauth")
		throw new Error(`${JSON.stringify(preset.id)} is not a static-client app`);
	return preset.auth.issuer;
}

/** A `static-oauth` failure as the flow reports it: the §5 row when one matches, the fixed word otherwise. */
function failedStatic(
	error: unknown,
	phase: "authorize" | "exchange" | "refresh",
): { kind: "failed"; reason: OAuthFailureReason; google?: GoogleFailure; message?: string } {
	if (error instanceof OAuthError) {
		const row = googleOAuthFailure(error.code, phase);
		if (row.kind === "cancel")
			return { kind: "failed", reason: "cancelled", google: row, message: row.message };
		if (row.kind === "setup")
			return { kind: "failed", reason: "setup", google: row, message: row.message };
		if (row.kind === "sign-in-again")
			return { kind: "failed", reason: "provider", google: row, message: row.message };
		if (row.kind === "turn-on-app")
			return { kind: "failed", reason: "provider", google: row, message: row.message };
	}
	return { kind: "failed", reason: reasonOf(error) };
}

/** The last 4 characters of a secret, for the setup form (D6: never more). */
function lastFour(secret: string): string {
	return secret.slice(-4);
}

/** A fresh, unguessable `state` (RFC 6749 §10.12): 32 random bytes, hex, so it fits a URL without escaping. */
function randomState(): string {
	return randomBytes(32).toString("hex");
}

function presetOf(id: ConnectorAppId, presets: readonly ConnectorPreset[]): ConnectorPreset {
	const preset = presets.find((candidate) => candidate.id === id);
	if (!preset) throw new Error(`${JSON.stringify(id)} is not an app of the catalog`);
	return preset;
}

/** The preset behind a registry name (`app-todoist`): the one place a server config is tied to a preset. */
function presetOfServer(server: string, presets: readonly ConnectorPreset[]): ConnectorPreset {
	const preset = presetByServerName(server, presets);
	if (!preset) throw new Error(`${JSON.stringify(server)} is not an app of the catalog`);
	return preset;
}

function providerFor(
	serverUrl: string,
	redirectUrl: string,
	store: MemoryOAuthStateStore | undefined,
	onRedirect: (url: URL) => void,
): McpOAuthProvider {
	return new McpOAuthProvider({
		serverUrl,
		redirectUrl,
		store,
		clientMetadata: { client_name: "pi-bot" },
		onRedirect,
	});
}

/** When the access token ends, by OUR clock (pi-mcp's store reads `Date.now`); no `expires_in` means no proactive refresh. */
function expiryOf(tokens: OAuthTokens, at: number): number {
	return tokens.expires_in === undefined ? Number.MAX_SAFE_INTEGER : at + tokens.expires_in * 1000;
}

/** A token response without `scope` grants the scope that was asked for (RFC 6749 §5.1): recorded for a step-up. */
function withScope(tokens: OAuthTokens, scope: string): OAuthTokens {
	return tokens.scope === undefined ? { ...tokens, scope } : tokens;
}

/** The failure as a fixed word: never the error's message, which can carry `HTTP <status>: <body>` or `error_description`. */
function reasonOf(error: unknown): OAuthFailureReason {
	if (error instanceof OAuthIssuerMismatchError) return "issuer";
	if (error instanceof OAuthFetchError) return "network";
	return "provider";
}
