// Connector credentials (docs/connectors-design.md, decision C, slice 3): the secret behind ONE account of ONE MCP server,
// held in pi-bot's vault. One store, not two: this is `credentials.ts`'s pi-CLI credential format over
// `fileCredentialStore` — atomic 0600 writes, a read of an existing but broken file THROWS instead of reading as empty,
// values never printed or logged — in a file of pi-bot's own: `<dataDir>/state/vault.json`.
//
// Why a separate FILE and not `~/.pi/agent/auth.json`: the pi CLI owns that file and rewrites it when the owner logs in,
// and pi-bot reads it by provider id (`models.getAvailable`). A connector key would show up there as an unknown provider,
// and a login that rewrote the file from the CLI's own view could drop it. The format and the write path are shared; only
// the file differs, and this one lives under the data directory pi-bot already protects with mode 0700.
//
// Key: `connector:<server>:<account>`, the shape the Grok Bot reference uses (appId + accountId), so several accounts of
// one server are separate entries from the start and need no migration. Neither part may contain ":", so a key names
// exactly one (server, account) pair.
//
// The secret is read at REQUEST time (connector-auth.ts, `authProvider`) and copied nowhere else: not into the bot record,
// a card, a transcript, `pi.agent` state or the egress log. Text built from a failure is redacted against the account's
// secret (`redactWith`) before it is stored in a status or written to stderr, because a server's error body may echo
// the credential it was just sent.
//
// The app catalog's OAuth grants live in the same file under `connector-oauth:<server>:<account>` (docs/app-catalog-design.md
// §4, PR B1), beside `connector:` and `_secret:`, so no key can collide. An entry is JSON inside the same api-key
// envelope, written through the same queue, and is read back only in the shape this module wrote (`parseOAuthGrant`):
// a hand-edited or older entry reads as missing. `connector-oauth.ts` (PR B2) is what writes, refreshes and reads them at the
// connection gate; no DTO, status or list ever carries a grant.
//
// The static-client sign-in (docs/google-design.md D6, slice A) adds ONE more key, `google-client`: the owner's own Google
// client (id and secret), so the four Google apps' grants hold only their tokens and replacing the client never leaves a
// stale copy behind. It is the same 0600 atomic file and queue; `connector:`/`connector-oauth:`/`_secret:` prefixes cannot
// collide with it, and removing a server never drops it.
import type {
	OAuthClientInformationMixed,
	OAuthDiscoveryState,
	OAuthTokens,
} from "@earendil-works/pi-mcp/oauth";
import { fileCredentialStore } from "./credentials.ts";

/** The account a connector uses when it names none (`connector.account` absent). */
export const DEFAULT_ACCOUNT = "default";

/** What replaces a secret found in a message (`connector-auth.ts` `redactWith`). */
export const REDACTED = "[redacted]";

/**
 * A stored value the vault refuses (empty, whitespace inside, not printable as a header). Its own type, so a caller can
 * answer 400 for the owner's input and 500 for a store that could not be written (review m3) without reading messages.
 */
export class ConnectorSecretError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConnectorSecretError";
	}
}

/** Letters, digits, ".", "_" and "-", 1 to 64 characters: a value that is safe inside a vault key. */
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Whether `value` can be a connector account id. */
export function isValidAccount(value: unknown): value is string {
	return typeof value === "string" && ACCOUNT_PATTERN.test(value);
}

/**
 * The vault key of one server account. Refuses a server name that could make two pairs share one key (an empty name or
 * one with the ":" separator) and an account that is not `isValidAccount`.
 */
function accountKey(prefix: string, server: string, account: string): string {
	if (server === "" || server.includes(":"))
		throw new Error(
			`a connector server name must be non-empty and must not contain ":": ${JSON.stringify(server)}`,
		);
	if (!isValidAccount(account))
		throw new Error(
			`a connector account must be 1 to 64 letters, digits, "." , "_" or "-": ${JSON.stringify(account)}`,
		);
	return `${prefix}${server}:${account}`;
}

/** The key of one server account's secret: `connector:<server>:<account>`. */
export function connectorVaultKey(server: string, account: string): string {
	return accountKey("connector:", server, account);
}

/**
 * The key of one server account's OAuth grant: `connector-oauth:<server>:<account>`, with the same refusal of a server or
 * account that could make two pairs share one key.
 */
export function oauthVaultKey(server: string, account: string): string {
	return accountKey("connector-oauth:", server, account);
}

/**
 * The vault key of the owner's own Google client (docs/google-design.md D6, slice A): `google-client`, one entry for the
 * install. It holds no ":", so no `connector:`/`connector-oauth:`/`_secret:` key can collide with it.
 */
export const GOOGLE_CLIENT_KEY = "google-client";

const OAUTH_CLIENT_APP_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The vault key of one `static-oauth` app's owner-supplied OAuth client: `"google-client"` for Google (keeping
 * backward compatibility with existing vaults) and `"oauth-client:<appId>"` for any other App Pack.
 */
export function oauthClientVaultKey(appId: string): string {
	if (!OAUTH_CLIENT_APP_PATTERN.test(appId))
		throw new Error(
			`an OAuth client appId must be 1 to 64 lowercase letters, digits or "-": ${JSON.stringify(appId)}`,
		);
	return appId === "google" ? GOOGLE_CLIENT_KEY : `oauth-client:${appId}`;
}

/**
 * The credential as it is stored and sent: trimmed, and refused (before anything is written) if it could not be a header
 * value. A secret is copied from a password manager or a web page and often arrives with a trailing newline or space; a
 * stored "  tok\n" is a token the server rejects with a 401 that looks like a wrong key. Whitespace INSIDE a secret is
 * refused too, since no bearer token or API key has one and it is the shape of a paste that carried two things.
 *
 * The messages never quote the value: an error about a credential must not become the way the credential reaches a log.
 */
export function normalizeSecret(value: unknown): string {
	const text = typeof value === "string" ? value.trim() : "";
	if (text === "") throw new ConnectorSecretError("a connector credential cannot be empty");
	// Whitespace anywhere inside (a space, a tab, a line break) or a control character: a scan by code point rather than
	// a regex, so this file holds no control-character pattern of its own.
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f)
			throw new ConnectorSecretError(
				"a connector credential must not contain spaces, tabs or control characters",
			);
	}
	try {
		// What the transport will actually do with it (`Authorization: Bearer <secret>`): a value a header cannot carry
		// must be refused here, where the message is ours, not thrown later from `Headers.set` quoting the value.
		new Headers().set("x-pibot-credential-check", text);
	} catch {
		throw new ConnectorSecretError(
			"a connector credential must be printable text an HTTP header can carry",
		);
	}
	return text;
}

/** What the vault holds for one server account: the secret (already normalized), nothing, or why it could not be read. */
export type ConnectorSecret =
	{ state: "present"; secret: string } | { state: "missing" } | { state: "error"; detail: string };

/**
 * One server account's OAuth grant as the vault stores it (docs/app-catalog-design.md §4, PR B1): what a reconnect and a
 * refresh need, nothing else. `codeVerifier` and `oauthState` are never written: they belong to one sign-in attempt and
 * die with it (§3). `tokensExpireAt` is in milliseconds since the epoch, as pi-mcp's own state keeps it
 * (`oauth/provider.d.ts` `McpOAuthState.tokensExpireAt`).
 *
 * `clientInformation` and `discovery` are the sign-in that REGISTERED its own client (a `mcp-oauth` app): a refresh needs
 * that client and the server it discovered. A static-client app (docs/google-design.md D6, `static-oauth`) stores neither:
 * its client lives in the vault's one `google-client` key, so a grant is tokens, expiry, scope and redirect URI alone.
 * Both fields are present together or absent together (`parseOAuthGrant`).
 */
export type ConnectorOAuthGrant = {
	clientInformation?: OAuthClientInformationMixed;
	tokens: OAuthTokens;
	tokensExpireAt: number;
	discovery?: OAuthDiscoveryState;
	/** The scope the sign-in asked for, saved with the tokens when the response names none (§3). */
	scope: string;
	/** The redirect URI the client was registered for: a sign-in at another redirect drops the client first (§3). */
	redirectUri: string;
};

/**
 * What the vault holds for one server account's grant. A malformed entry is `missing`, not `error`: it is not a grant we
 * wrote, so the account is simply not connected (and the owner signs in again). `error` is a vault that cannot be read.
 */
export type ConnectorOAuthGrantRead =
	| { state: "present"; grant: ConnectorOAuthGrant }
	| { state: "missing" }
	| { state: "error"; detail: string };

/** The checked record as the type pi-mcp gives it; called only after the fields read by name were checked. */
const asType = <T>(value: Record<string, unknown>): T => value as T;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The grant inside a stored value, or `undefined` when the entry is not one this module wrote. The vault file is a trust
 * boundary (hand-edited), so the fields a reconnect and a refresh read by name are checked; anything else is left as
 * stored. Never throws and never quotes the value: a malformed entry reads as missing.
 */
export function parseOAuthGrant(value: unknown): ConnectorOAuthGrant | undefined {
	if (!isRecord(value)) return undefined;
	const { clientInformation, tokens, tokensExpireAt, discovery, scope, redirectUri } = value;
	if (!isRecord(tokens) || typeof tokens.access_token !== "string") return undefined;
	if (tokens.token_type !== undefined && typeof tokens.token_type !== "string") return undefined;
	if (tokens.refresh_token !== undefined && typeof tokens.refresh_token !== "string")
		return undefined;
	// `Number.isFinite`: a NaN written through JSON.stringify becomes null, an entry that would silently read as missing.
	if (typeof tokensExpireAt !== "number" || !Number.isFinite(tokensExpireAt)) return undefined;
	if (typeof scope !== "string" || typeof redirectUri !== "string") return undefined;
	// A registered sign-in's client and discovery come together, and a static-client grant has neither (docs/google-design.md
	// D6): one without the other is never a grant this module wrote.
	const hasClient = clientInformation !== undefined || discovery !== undefined;
	const client: Pick<ConnectorOAuthGrant, "clientInformation" | "discovery"> =
		hasClient &&
		isRecord(clientInformation) &&
		typeof clientInformation.client_id === "string" &&
		isRecord(discovery) &&
		typeof discovery.authorizationServerUrl === "string"
			? {
					clientInformation: asType<OAuthClientInformationMixed>(clientInformation),
					discovery: asType<OAuthDiscoveryState>(discovery),
				}
			: {};
	if (hasClient && client.clientInformation === undefined) return undefined;
	return {
		...client,
		tokens: asType<OAuthTokens>(tokens),
		tokensExpireAt,
		scope,
		redirectUri,
	};
}

/** An owner-supplied static OAuth client (client ID + client secret). Never a token. */
export type OAuthClient = {
	clientId: string;
	clientSecret: string;
};

/** What the vault holds for a static OAuth client: it, nothing, or why it could not be read (fail closed). */
export type OAuthClientRead =
	| { state: "present"; client: OAuthClient }
	| { state: "missing" }
	| { state: "error"; detail: string };

/** The owner's Google client (docs/google-design.md D2/D6): the client ID and secret Google showed once. Never a token. */
export type GoogleClient = OAuthClient;

/** What the vault holds for the owner's Google client: it, nothing, or why it could not be read (fail closed). */
export type GoogleClientRead = OAuthClientRead;

/**
 * The static OAuth client inside a stored value, or `undefined` when the entry is not one this module wrote (or one whose
 * secret could not be a header value). The vault file is a trust boundary (hand-edited), so both fields are checked:
 * `clientId` rejects control characters and ":" (HTTP Basic auth separates user and secret on ":"), and `clientSecret`
 * follows `normalizeSecret` rules. Never quotes a value in any message.
 */
export function parseOAuthClient(value: unknown): OAuthClient | undefined {
	if (!isRecord(value)) return undefined;
	const { clientId, clientSecret } = value;
	if (typeof clientId !== "string" || clientId === "") return undefined;
	for (const character of clientId) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || character === ":") return undefined;
	}
	if (typeof clientSecret !== "string") return undefined;
	let secret: string;
	try {
		secret = normalizeSecret(clientSecret);
	} catch {
		return undefined;
	}
	return { clientId, clientSecret: secret };
}

/** Alias kept for Google callers (`docs/google-design.md` D6). */
export const parseGoogleClient = parseOAuthClient;

/**
 * The grant as the string the vault stores: JSON inside the api-key envelope, so the file stays one format (§4). A grant
 * that would read back as missing (a field missing, a non-finite expiry) is refused before the queue, so it never reaches
 * the file; the message names fields only, never a value.
 */
function grantJson(grant: ConnectorOAuthGrant): string {
	const parsed = parseOAuthGrant(grant);
	if (parsed === undefined)
		throw new Error(
			"a connector OAuth grant needs tokens.access_token, a finite tokensExpireAt, scope and redirectUri, and clientInformation.client_id with discovery.authorizationServerUrl when it holds a registered client",
		);
	// The parsed copy, not the caller's object: a pi-mcp state object passed whole would otherwise carry its codeVerifier
	// and oauthState into the file.
	return JSON.stringify(parsed);
}

/** pi-bot's vault for connector credentials: one file, one entry per (server, account). */
export type ConnectorVault = {
	/** The file the secrets live in (for a doctor read and for tests; never read directly elsewhere). */
	readonly file: string;
	/** The account's secret, `missing` when nothing is stored, `error` when the vault cannot be read (fail closed). */
	read(server: string, account: string): Promise<ConnectorSecret>;
	/** Store `secret` for the account (0600, atomically), replacing any previous one: the next request uses it. */
	write(server: string, account: string, secret: string): Promise<void>;
	/** Forget the account's secret. Idempotent. */
	remove(server: string, account: string): Promise<void>;
	/**
	 * Forget every account of `server` except the api-key account explicitly kept, if any, and every account's OAuth grant.
	 * A server the owner removes must not leave its secrets behind: add a server of the same name at another address and the old key would be sent there. Idempotent.
	 */
	removeServer(server: string, keepAccount?: string): Promise<void>;
	/** The account's OAuth grant (docs/app-catalog-design.md §4, PR B1): `present`, `missing` when nothing is stored or the
	 * entry is not one we wrote, `error` when the vault cannot be read (fail closed, as for a secret). */
	readOAuth(server: string, account: string): Promise<ConnectorOAuthGrantRead>;
	/** Store the account's OAuth grant (0600, atomically), replacing any previous one. */
	writeOAuth(server: string, account: string, grant: ConnectorOAuthGrant): Promise<void>;
	/**
	 * Store the grant only while the account still has one, and say whether it did: a refresh that completes after a
	 * Disconnect writes nothing, so the Disconnect is not undone (§3, instead of generation counters). The check and the
	 * write are one turn in the queue, so no removal can land between them. With `from` (the tokens a refresh started
	 * with) it also writes nothing when the stored grant holds other tokens: a sign-in that landed meanwhile is not undone.
	 */
	replaceOAuth(
		server: string,
		account: string,
		grant: ConnectorOAuthGrant,
		from?: { access_token: string; refresh_token?: string },
	): Promise<boolean>;
	/** Forget the account's OAuth grant. Idempotent. */
	removeOAuth(server: string, account: string): Promise<void>;
	/**
	 * Every account id of `server` that currently holds a valid OAuth grant in the vault, sorted with `"default"` first
	 * then ASCII. Lets vault read errors throw (like `listSecrets`) so destructive callers fail closed.
	 */
	listOAuthAccounts(server: string): Promise<string[]>;
	/** The owner's Google client (docs/google-design.md D6): `present`, `missing`, or `error` (fail closed). */
	readGoogleClient(): Promise<GoogleClientRead>;
	/** Store the owner's Google client (0600, atomically), replacing any previous one: the next sign-in uses it. */
	writeGoogleClient(client: GoogleClient): Promise<void>;
	/** Forget the owner's Google client. Idempotent. */
	removeGoogleClient(): Promise<void>;
	/** Generalized static OAuth client for `appId` (`oauth-client:<appId>`, or `google-client` for `"google"`). */
	readOAuthClient(appId: string): Promise<OAuthClientRead>;
	/** Store the static OAuth client for `appId` (0600, atomically), replacing any previous one. */
	writeOAuthClient(appId: string, client: OAuthClient): Promise<void>;
	/** Forget the static OAuth client for `appId`. Idempotent. */
	removeOAuthClient(appId: string): Promise<void>;
	/** P0-8 named secrets the owner saved in Settings → Vault: names and saved dates only, never a value. */
	listSecrets(): Promise<{ name: string; savedAt: number }[]>;
	/** The P0-8 secrets' values, ONLY for the one-time move into the Vault (vault-items.ts `migrate`). */
	readSecrets(): Promise<Map<string, string>>;
	/** Save (or replace) a named secret. The value may hold spaces (a passphrase) but not be empty. */
	writeSecret(name: string, value: string): Promise<void>;
	/** Forget a named secret. Idempotent. */
	removeSecret(name: string): Promise<void>;
};

/**
 * P0-8: owner secrets live in the same file under `_secret:<name>`. Connector keys always start with `connector:`, so the
 * two can never collide. No tool or API reads a value back: the bot cannot read these.
 */
const SECRET_PREFIX = "_secret:";
export const MAX_USER_SECRET_CHARS = 4096;

/**
 * A vault over `file` in the pi CLI credential format (`credentials.ts` `fileCredentialStore`).
 *
 * Writes and removals are SERIALISED here (one promise chain, `credentials.ts` unchanged): `modify` and `delete` are each
 * a read-modify-write of the whole file, so two of them overlapping can lose one entry (three writes for three accounts
 * leave two), and a removal that overlaps a write can be undone by it (the write read the file before the delete). Reads
 * are not serialised: the store renames atomically, so a read sees the file before or after a write, never a torn one.
 */
export function createConnectorVault(file: string): ConnectorVault {
	const store = fileCredentialStore(file);
	/** Tail of the queue: every mutation waits for the one before it, failures included. */
	let tail: Promise<unknown> = Promise.resolve();
	function serial<T>(operation: () => Promise<T>): Promise<T> {
		const run = tail.then(operation, operation);
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
	return {
		file,
		async read(server, account) {
			try {
				const credential = await store.read(connectorVaultKey(server, account));
				// Only an api_key entry is a connector secret; anything else in the slot is not one we wrote.
				const secret = credential?.type === "api_key" ? credential.key : undefined;
				if (typeof secret !== "string" || secret.trim() === "") return { state: "missing" };
				// A hand-edited or older file can hold something `write` would refuse (a stray newline, a value a header
				// cannot carry): refuse it instead of handing it to the transport, whose own error quotes the value.
				return { state: "present", secret: normalizeSecret(secret) };
			} catch (error) {
				// A broken or unreadable vault is a refusal, not an empty vault: the message holds the file path, no value.
				// An invalid stored secret reads as `error` too, and its message is ours (never the value).
				return {
					state: "error",
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		},
		async write(server, account, secret) {
			const key = connectorVaultKey(server, account);
			// Normalized BEFORE the queue: a refused value never takes a turn, and never reaches the file. Async, so a
			// refusal is a rejection like any other store failure (a caller awaits it either way).
			const value = normalizeSecret(secret);
			await serial(async () => {
				await store.modify(key, async () => ({ type: "api_key", key: value }));
			});
		},
		remove(server, account) {
			const key = connectorVaultKey(server, account);
			return serial(async () => {
				await store.delete(key);
			});
		},
		async readOAuth(server, account) {
			try {
				const credential = await store.read(oauthVaultKey(server, account));
				// Only an api_key entry holds a grant we wrote; anything else in the slot is not one.
				if (credential?.type !== "api_key" || typeof credential.key !== "string")
					return { state: "missing" };
				let grant: ConnectorOAuthGrant | undefined;
				try {
					grant = parseOAuthGrant(JSON.parse(credential.key));
				} catch {
					return { state: "missing" };
				}
				return grant ? { state: "present", grant } : { state: "missing" };
			} catch (error) {
				return {
					state: "error",
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		},
		async writeOAuth(server, account, grant) {
			const key = oauthVaultKey(server, account);
			const value = grantJson(grant);
			await serial(async () => {
				await store.modify(key, async () => ({ type: "api_key", key: value }));
			});
		},
		async replaceOAuth(server, account, grant, from) {
			const key = oauthVaultKey(server, account);
			const value = grantJson(grant);
			return serial(async () => {
				const current = await store.read(key);
				if (current === undefined) return false;
				if (from) {
					let stored: ConnectorOAuthGrant | undefined;
					try {
						stored =
							current.type === "api_key" && typeof current.key === "string"
								? parseOAuthGrant(JSON.parse(current.key))
								: undefined;
					} catch {
						stored = undefined;
					}
					if (
						stored?.tokens.access_token !== from.access_token ||
						stored.tokens.refresh_token !== from.refresh_token
					)
						return false;
				}
				await store.modify(key, async () => ({ type: "api_key", key: value }));
				return true;
			});
		},
		removeOAuth(server, account) {
			const key = oauthVaultKey(server, account);
			return serial(async () => {
				await store.delete(key);
			});
		},
		async listOAuthAccounts(server) {
			if (!server || server.includes(":"))
				throw new Error(
					`connector server name cannot be empty or contain ":": ${JSON.stringify(server)}`,
				);
			const prefix = `connector-oauth:${server}:`;
			const accounts: string[] = [];
			for (const { providerId } of await store.list()) {
				if (!providerId.startsWith(prefix)) continue;
				const account = providerId.slice(prefix.length);
				if (!isValidAccount(account)) continue;
				const entry = await store.read(providerId);
				if (entry?.type !== "api_key" || typeof entry.key !== "string") continue;
				let grant: ConnectorOAuthGrant | undefined;
				try {
					grant = parseOAuthGrant(JSON.parse(entry.key));
				} catch {
					grant = undefined;
				}
				if (grant) accounts.push(account);
			}
			accounts.sort((a, b) => {
				if (a === DEFAULT_ACCOUNT) return b === DEFAULT_ACCOUNT ? 0 : -1;
				if (b === DEFAULT_ACCOUNT) return 1;
				return a < b ? -1 : a > b ? 1 : 0;
			});
			return accounts;
		},
		async readOAuthClient(appId) {
			const key = oauthClientVaultKey(appId);
			try {
				const credential = await store.read(key);
				if (credential?.type !== "api_key" || typeof credential.key !== "string")
					return { state: "missing" };
				let client: OAuthClient | undefined;
				try {
					client = parseOAuthClient(JSON.parse(credential.key));
				} catch {
					return { state: "missing" };
				}
				return client ? { state: "present", client } : { state: "missing" };
			} catch (error) {
				return {
					state: "error",
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		},
		async writeOAuthClient(appId, client) {
			const key = oauthClientVaultKey(appId);
			// Refused BEFORE the queue, so a value that would read back as missing never reaches the file (the message names
			// fields only, never a value). Both fields pass `parseOAuthClient` (secret through `normalizeSecret` rules).
			const checked = parseOAuthClient({
				clientId: typeof client.clientId === "string" ? client.clientId.trim() : "",
				clientSecret: typeof client.clientSecret === "string" ? client.clientSecret.trim() : "",
			});
			if (checked === undefined)
				throw new ConnectorSecretError(
					appId === "google"
						? "a Google client needs a client ID and a client secret without spaces or line breaks"
						: "an OAuth client needs a client ID and a client secret without spaces or line breaks",
				);
			await serial(async () => {
				await store.modify(key, async () => ({
					type: "api_key",
					key: JSON.stringify(checked),
				}));
			});
		},
		removeOAuthClient(appId) {
			const key = oauthClientVaultKey(appId);
			return serial(async () => {
				await store.delete(key);
			});
		},
		readGoogleClient() {
			return this.readOAuthClient("google");
		},
		writeGoogleClient(client) {
			return this.writeOAuthClient("google", client);
		},
		removeGoogleClient() {
			return this.removeOAuthClient("google");
		},
		async listSecrets() {
			const out: { name: string; savedAt: number }[] = [];
			for (const { providerId } of await store.list()) {
				if (!providerId.startsWith(SECRET_PREFIX)) continue;
				const entry = (await store.read(providerId)) as { savedAt?: unknown } | undefined;
				out.push({
					name: providerId.slice(SECRET_PREFIX.length),
					savedAt: typeof entry?.savedAt === "number" ? entry.savedAt : 0,
				});
			}
			return out.sort((a, b) => a.name.localeCompare(b.name));
		},
		async readSecrets() {
			const out = new Map<string, string>();
			for (const { providerId } of await store.list()) {
				if (!providerId.startsWith(SECRET_PREFIX)) continue;
				const entry = (await store.read(providerId)) as { key?: unknown } | undefined;
				if (typeof entry?.key === "string")
					out.set(providerId.slice(SECRET_PREFIX.length), entry.key);
			}
			return out;
		},
		async writeSecret(name, value) {
			if (!isValidAccount(name))
				throw new ConnectorSecretError(
					'a secret name must be 1 to 64 letters, digits, "." , "_" or "-", starting with a letter or digit',
				);
			if (typeof value !== "string" || value.trim() === "")
				throw new ConnectorSecretError("a secret cannot be empty");
			if (value.length > MAX_USER_SECRET_CHARS)
				throw new ConnectorSecretError(`a secret is at most ${MAX_USER_SECRET_CHARS} characters`);
			const entry = { type: "api_key", key: value, savedAt: Date.now() } as never;
			await serial(async () => {
				await store.modify(`${SECRET_PREFIX}${name}`, async () => entry);
			});
		},
		removeSecret(name) {
			return serial(async () => {
				await store.delete(`${SECRET_PREFIX}${name}`);
			});
		},
		removeServer(server, keepAccount) {
			const keepKey = connectorVaultKey(server, keepAccount ?? DEFAULT_ACCOUNT);
			const prefix = `connector:${server}:`;
			// Every account's OAuth grant goes too, whatever `keepAccount` says: it names a kept api-key secret (web.ts), and a
			// grant of a removed server must not be inherited by a later server of that name (docs/app-catalog-design.md §4).
			const oauthPrefix = `connector-oauth:${server}:`;
			return serial(async () => {
				for (const { providerId } of await store.list())
					if (
						providerId.startsWith(oauthPrefix) ||
						(providerId.startsWith(prefix) && (keepAccount === undefined || providerId !== keepKey))
					)
						await store.delete(providerId);
			});
		},
	};
}
