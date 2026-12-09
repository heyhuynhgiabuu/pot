// Connector authentication, slice 3 (docs/connectors-design.md decisions C and D4): the `authProvider` and the gated
// `fetch` one MCP connection gets, both reading the account's secret from the vault AT REQUEST TIME.
//
// What this guarantees, and why each part exists:
//  - The secret never leaves the host process. The transport asks `token()` before every request it waits on (pi-mcp
//    `AuthProvider`, transports/streamable-http.js `headers()`), so the model, a code mode script and the sandbox VM never
//    hold it; the request is made here, by the host, with the header set here.
//  - Reading per request, not per connection, is what makes rotation work without a restart: a new secret in the vault is
//    what the NEXT call carries (`test/connectors.test.ts`, "a rotated credential is what the next call carries").
//    pi-mcp caches one thing only, the token of the last request, and uses it for the closing DELETE; nothing else.
//  - The gated fetch reaches the server's OWN origin and nothing else, and refuses a redirect instead of following it: a
//    `302` to another host would otherwise carry the `Authorization` header (or the api key) to a third party. The gate
//    that replaced the VM's egress allowlist for MCP (decision C) is this check plus the per-bot connector record.
//  - An https URL is required, except on this machine (`127.0.0.1`, `::1`, `localhost`), which is how the tests reach a
//    fake server; a URL carrying a userinfo password is refused outright (a secret belongs in the vault).
//  - `auth: { kind: "apiKey", header }` is for servers that want their own header instead of `Authorization: Bearer`.
//    pi-mcp's transport sets `Authorization` from the token, so the API-key header is set in the fetch itself, still read
//    per request.
//
// OAuth is a documented seam, not built: pi-mcp DOES ship an OAuth client (`@earendil-works/pi-mcp/oauth`: sign-in with a
// loopback callback, dynamic client registration, a refresh lock), but wiring it needs a browser flow, a token store per
// (server, account) and a UI to start it — slice 5's vault form. Until then a server that answers 401 is reported as
// "needs credential" (fail closed, decision D4) instead of silently retried. Adding it later means one more
// `ConnectorAuth` kind whose `token()` returns the OAuth provider's token; nothing else in this module changes.
// The app catalog's presets carry that kind as their data (connector-presets.ts, docs/app-catalog-design.md §2); the gate
// and the provider that connect with it are `connector-oauth.ts` (§6, PR B2).
import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import { type ConnectorSecret, REDACTED } from "./connector-vault.ts";

/** How a connector authenticates. Absent on a server config = the server needs no credential (slice 2). */
export type ConnectorAuth =
	/** `Authorization: Bearer <secret>`, the usual remote MCP server. */
	| { kind: "bearer" }
	/** A server-specific header, e.g. `X-Api-Key: <secret>`. */
	| { kind: "apiKey"; header: string }
	/** `Authorization: Basic <base64(secret)>`, for REST APIs using HTTP Basic auth. */
	| { kind: "basic" }
	/**
	 * The app catalog's sign-in (docs/app-catalog-design.md §6). The gate and the `AuthProvider` that connect with it are
	 * `connector-oauth.ts` (PR B2): with no grant it fails closed as a Reconnect, and a stored api-key secret is never sent
	 * (neither the bearer provider nor an api-key header is built).
	 */
	| { kind: "mcp-oauth" }
	/**
	 * The same sign-in with a client the OWNER created (docs/google-design.md D2/D6, M10 slice A): no discovery, no dynamic
	 * registration, fixed metadata for `issuer`. `issuer` is data only (where the authorize and token endpoints live); the
	 * whole flow, gate and refresh are shared with `mcp-oauth` in `connector-oauth.ts`.
	 */
	| { kind: "static-oauth"; issuer: string };

/** Hosts that may be reached over plain http: this machine, which is how a test reaches a fake server. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/**
 * The ONE origin a connector's client may reach: the configured URL's own. Throws for a URL that cannot be one (no
 * https off this machine, embedded credentials), before any request is made — the message never repeats a password.
 */
export function connectorOrigin(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("a connector server URL is not a valid URL");
	}
	if (parsed.username !== "" || parsed.password !== "")
		throw new Error(
			"a connector server URL must not carry credentials: store the secret in the vault instead",
		);
	if (
		parsed.protocol !== "https:" &&
		!(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
	)
		throw new Error(
			`a connector server must be https (http is allowed only on this machine, for tests): ${parsed.origin}`,
		);
	return parsed.origin;
}

/** What the model, a status line and the log say about a connector whose credential is absent or refused. */
export function needsCredentialText(server: string): string {
	return `${server} needs a key: add it in Connect apps`;
}

/** The origin `location` points at, resolved against `origin`; never the full URL (a query string can carry data). */
function redirectOrigin(location: string, origin: string): string {
	try {
		return new URL(location, origin).origin;
	} catch {
		return "an address that is not a URL";
	}
}

export type GatedFetchOptions = {
	/** The only origin requests may reach (connectorOrigin of the server's URL). */
	origin: string;
	/** The server's name, for the refusal messages. */
	server: string;
	/** The account whose secret is sent, for the refusal messages. */
	account: string;
	/** The account's secret, read per request: a rotation takes effect on the next one. */
	secret: () => Promise<ConnectorSecret>;
	/** Header an api-key server expects; absent = the transport sets `Authorization: Bearer` from the auth provider. */
	header?: string;
	/** The fetch underneath; default the platform's. */
	base?: McpFetch;
};

/**
 * The `fetch` an MCP transport gets: same-origin only, no redirects followed, the api-key header (when the server wants
 * one) read from the vault per request. Every refusal is an error the tool reports as "the call did not happen", never a
 * request to another host.
 */
export function createGatedFetch(options: GatedFetchOptions): McpFetch {
	const base: McpFetch = options.base ?? ((input, init) => fetch(input, init));
	return async (input, init = {}) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		if (url.origin !== options.origin)
			throw new Error(
				`refused: the ${options.server} connector reaches only ${options.origin}, not ${url.origin}`,
			);
		const headers = new Headers(init.headers);
		if (options.header) {
			const secret = await options.secret();
			if (secret.state !== "present") {
				if (secret.state === "missing") throw new Error(needsCredentialText(options.server));
				throw new Error(
					`the connector vault could not be read, so nothing was sent: ${secret.detail}`,
				);
			}
			headers.set(options.header, secret.secret);
		}
		// `manual`: a redirect is a decision for this module, not something fetch takes on its own. Following one would
		// repeat the headers (the credential included) at whatever host the server named.
		const response = await base(url, { ...init, headers, redirect: "manual" });
		if (response.status >= 300 && response.status < 400) {
			const to = response.headers.get("location");
			await response.body?.cancel().catch(() => {});
			throw new Error(
				`refused a redirect from ${options.origin}${to ? ` to ${redirectOrigin(to, options.origin)}` : ""}: ` +
					`the ${options.server} connector reaches only its configured origin`,
			);
		}
		return response;
	};
}

/**
 * The `authProvider` of one (server, account) connection: the bearer token is the account's secret, read per request.
 * No `onUnauthorized`: there is no OAuth refresh yet (the module comment says what it would take), so a 401 fails the
 * call and the connector reports "needs credential" rather than retrying with a token it does not have.
 */
export function createConnectorAuthProvider(options: {
	server: string;
	account: string;
	secret: () => Promise<ConnectorSecret>;
}): AuthProvider {
	return {
		async token() {
			const secret = await options.secret();
			if (secret.state === "present") return secret.secret;
			if (secret.state === "missing") throw new Error(needsCredentialText(options.server));
			throw new Error(
				`the connector vault could not be read, so nothing was sent: ${secret.detail}`,
			);
		},
	};
}

/** `text` with the account's secret taken out, for anything a user, the model or a log line will read. */
export function redactWith(text: string, secret: ConnectorSecret | undefined): string {
	return secret?.state === "present" ? text.split(secret.secret).join(REDACTED) : text;
}

/**
 * `text` with EVERY secret of `secrets` taken out (a `static-oauth` app's access token AND the owner's client secret,
 * docs/google-design.md D6). A missing or unreadable entry contributes nothing: it holds no secret to match.
 */
export function redactWithAll(text: string, secrets: readonly ConnectorSecret[]): string {
	return secrets.reduce((out, secret) => redactWith(out, secret), text);
}
