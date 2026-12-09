# App catalog (Todoist, Notion, Linear) over one shared MCP OAuth flow — design

Status: **design + spike, PRs A, B1, B2 and C built** (2026-11-23). The presets, the catalog DTO and the reserved `app-*` names
ship (`src/shared/connector-presets.ts`, §10 row A); the OAuth core (`src/core/connector-oauth.ts`, §10 row B2) connects an
`app-*` server that holds a grant, and the routes of PR C (`src/web/connector-oauth-api.ts`) create one, but no button does yet (PR D). `scripts/oauth-spike.ts` is the manual spike
(PR 0 below) and the gate for PR B: it runs the real flow against the real providers through pi-mcp's public exports, and
what it learned is in "Spike result". Provider metadata was fetched and checked on 2026-11-23 (see the table).
The owner ran a full real sign-in (exchange, `tools/list`, forced refresh) on Notion, Todoist and Linear on 2026-11-23
through the spike (§11); a repeat through the shipped product flow is still part of PR E's release checklist.

This merges Devin's first draft with the advisor review (which overrides it where they differ) and the owner's decisions.

## 0. What is fixed, and what changed since the first draft

**Owner decisions (fixed):**

- OSS and self-hosted; there is no central server. Tokens stay on the owner's install.
- HTTPS is required. Over plain http the UI says plainly that app sign-in isn't available here.
- No pi-mcp patch: pi-bot writes a local wrapper over pi-mcp's public exports.
- Write tools are off by default, and the app page says honestly that the grant itself allows writes.
- Tokens are files at 0600, not encrypted, and the docs say so.
- The account label may be just "Connected".
- A real sign-in on every provider is an early release gate.

**Advisor changes applied here (Devin's draft said otherwise):**

- pi-mcp 1.5.2 **does** take a custom `fetch` in `authorizeMcp` and `refreshAuthorization` (`oauth/flow.d.ts:43,69`). Only
  the convenience helpers don't: `startMcpSignIn`/`completeMcpSignIn` hard-code `timedFetch()` (`oauth/sign-in.js:159-167`),
  `createMcpAuthProvider` defaults to the global fetch and passes the transport's fetch on a 401
  (`oauth/auth-provider.js:29,56,65`), and `adaptOAuthProvider` passes the transport fetch (`oauth/flow.js:346`). The
  wrapper uses none of them. There is no upstream PR 1 any more.
- Runtime refresh calls `refreshAuthorization` directly, never `authorizeMcp({ refreshOnly: true })`.
- Cut: `PI_BOT_APP_ORIGIN` (the redirect URI is derived from the request `Origin`, https required), generation counters,
  revoke on Disconnect, the popup, multiple accounts (v1: `default` only), identity probes, catalog search and the
  Recommended block, grant recovery, the rate limiter.
- Callback: the cookieless app shell (like `/import`) posts the query to an authenticated `finish` route. No server
  handoff token, no session digest. Attempts live in a `Map<state, …>` (10-minute TTL, at most ~20, one per preset+account).
- Refresh lock: an in-process `Map`, not a cross-process lock.
- Optional, recommended in §4: OAuth entries in the existing `vault.json` under a new key prefix.

All pi-mcp line references below are to `node_modules/@earendil-works/pi-mcp/dist/` at 1.5.2 (`package.json:25`), and were
read for this document.

## 1. Facts that shape it

- **The session cookie is `SameSite=Strict`** (`src/web/auth.ts:153-161`). The provider's redirect back to pi-bot is a
  cross-site top-level navigation, so that first request carries no cookie. pi-bot already has the answer: `/import` is the
  app shell served without the session (`src/web/app.ts:838-848`, `src/web/static.ts:67-95`), and the shell's own same-origin
  requests (`/app.js`, API calls) are same-site again and do carry it (`web/src/import-link.ts:1-6`, `web/src/main.tsx:13-16`).
  Everything under `/api/` and every `UI_FILES` path is behind the gate (`src/web/app.ts:849-870,904-909`); the Host header
  is checked against the allowed names first (`src/web/app.ts:824-825`); every non-GET is same-origin and JSON
  (`src/web/app.ts:936-941`, `checkOrigin` at `src/web/http.ts:55-74`). Every response already carries `Cache-Control:
  no-store` and `Referrer-Policy: no-referrer` (`src/web/http.ts:34-40`).
- **MCP traffic and OAuth traffic go to different hosts.** Todoist's resource is `ai.todoist.net` and its authorization
  server is `todoist.com` (table below). pi-bot's `createGatedFetch` reaches exactly the server's own origin and refuses
  redirects (`src/core/connector-auth.ts:97-130`), so it can never carry a code or a refresh token; the OAuth flow needs its
  own fetch. The module header already names OAuth as the seam: "one more `ConnectorAuth` kind whose `token()` returns the
  OAuth provider's token; nothing else in this module changes" (`src/core/connector-auth.ts:20-24`).
- **pi-mcp's public surface is enough** (`oauth/index.d.ts:1-10`): `McpOAuthProvider` + `McpOAuthStateStore`
  (`oauth/provider.d.ts:13-16,36`), `authorizeMcp` (`oauth/flow.d.ts:104`), `refreshAuthorization` (`oauth/flow.d.ts:95-97`),
  `responseFromRedirectUrl` (`oauth/loopback.d.ts:50`), `selectResource`, and the `AuthProvider` interface
  (`auth-provider.d.ts:11-18`) the streamable transport calls (`transports/streamable-http.js:293-310,315`).
  `refreshStoredTokens` is not exported.
- **What `authorizeMcp` does, and doesn't** (`oauth/flow.js`): discovery through `options.fetch ?? globalThis.fetch`
  (`oauth/discovery.js:54,81,117`); DCR only when no client is stored, and it is saved (`:227-234`); with `skipRefresh` it
  never reads stored tokens (`:263`); it generates the state through the provider (`:283`, `oauth/provider.js:37-44`), builds
  the PKCE pair and saves the verifier (`:284-292`), hands the URL to `onRedirect` (`:293`). At finish it enforces the
  redirect URI (`:213-217`) and RFC 9207 `iss` when the response carries one or the server promised one (`:247-251`),
  exchanges with the stored verifier and saves the tokens (`:252-261`). It does **not** check `state` at finish — that is
  `completeMcpSignIn`'s job (`oauth/sign-in.js:140-147`), which we don't use, so the attempt map is the check. On
  `invalid_client`/`unauthorized_client` it invalidates **all** stored credentials and re-runs, on `invalid_grant` it drops
  the tokens and re-runs (`:296-322`): the wrapper must treat any `OAuthError` at finish as a failed attempt and never
  leave a half-written grant.
- `refreshAuthorization` returns the old refresh token when the server issued none (`oauth/flow.js:152-155`), so "a new
  refresh token was issued" can only be read as "the value changed".
- pi-mcp's own proactive-refresh skew is 30 s (`oauth/auth-provider.js:11`) and its OAuth request timeout 15 s
  (`oauth/client-settings.js:78`); the wrapper uses the same numbers.
- **One guarded request** is `guardedRequest(url, { method: GET|POST, headers, body?, signal? }, { resolveDns })`
  (`src/core/web.ts:813-835`): URL checked, DNS resolved once, private answers refused, the connection pinned to the checked
  address, redirects returned never followed. OAuth needs exactly GET (metadata) and POST (register, token).
- **Existing shapes to extend, not replace:** per-bot records are `{server, account?, tools}` (`src/core/connectors-store.ts:25-29`,
  modes `:18`); install-supplied servers win a name clash (`src/core/connectors.ts:597-600`); the connection gate fails
  closed without a credential (`src/core/connectors.ts:675-684`), builds the auth provider and the gated fetch for one
  account (`:694-707`) and maps a refused credential to `needs credential` (`:725-731`); the server DTO labels every
  non-bearer server `api-key` (`src/web/connectors-api.ts:47-56`); the UI runs `tools/list` on every server on load
  (`web/src/ConnectApps.tsx:151-156`); server names must match `src/core/connector-servers.ts:65`.

**Provider metadata, checked 2026-11-23.** All three advertise S256, dynamic client registration, `token_endpoint_auth_method:
none`, the `refresh_token` grant, and Client ID Metadata Documents (which pi-bot does not use in v1: a document would have
the provider's servers fetch a file from the owner's install, and the owner decided on DCR + PKCE, so `clientMetadataDocument`
stays unset).

| App | Resource and scope | Authorization server | Notes |
|---|---|---|---|
| Todoist | `https://ai.todoist.net/mcp`, `data:read_write` (the only scope it advertises) | `https://todoist.com`: `/oauth/authorize`, `/oauth/register`, `/oauth/access_token`; revoke `/api/v1/revoke` | Split host. `resource_parameter_supported`. No `authorization_response_iss_parameter_supported`, so `iss` is checked only if the response carries one. The grant allows writes. |
| Notion | `https://mcp.notion.com/mcp`, `default` | `https://mcp.notion.com`: `/authorize`, `/register`, `/token`; revoke `/token` | `authorization_response_iss_parameter_supported: true`. The grant allows writes. |
| Linear | `https://mcp.linear.app/mcp/readonly`, `read` | `https://mcp.linear.app`: `/authorize`, `/register`, `/token` | `iss` supported. The read-only resource is truly read-only; `/mcp` (read+write) is not used in v1. |

## 2. Presets and registry

**Where it lives:** `src/shared/connector-presets.ts` (pure, so the browser bundle may read it), shipped with the release. Nothing in the catalog is a secret.

```ts
type ConnectorPreset = {
	id: "todoist" | "notion" | "linear";
	label: string;          // "Todoist"
	description: string;    // what the user can do, not the protocol: "Find tasks and see what's due."
	developer: string;      // "Doist" | "Notion" | "Linear"
	category: "Productivity"; // closed union; category chips deferred until >= 8–10 apps across >= 3 categories
	website: string;        // bare product host ("todoist.com" / "notion.so" / "linear.app"), never MCP URL or OAuth origins
	icon: string;           // key of a local asset
	url: string;            // the MCP resource
	scope: string;
	auth: { kind: "mcp-oauth" };
	allowWrite: boolean;    // false for Linear; the page's honest note depends on it
	readTools?: string[];   // tools a bot may call while writes are off; absent only when allowWrite is false (Linear's /mcp/readonly)
	skill: string;          // a bundled SKILL.md (§8)
};
```

| id | Label, description | Resource, scope | Grant |
|---|---|---|---|
| `todoist` | Todoist — "Find tasks and see what's due." | `https://ai.todoist.net/mcp`, `data:read_write` | allows writes |
| `notion` | Notion — "Find and read pages in your workspace." | `https://mcp.notion.com/mcp`, `default` | allows writes |
| `linear` | Linear — "Find issues and check project progress." | `https://mcp.linear.app/mcp/readonly`, `read` | read-only |

**Mapping onto the registry:**

- Internal registry keys `app-todoist`, `app-notion`, `app-linear` (they pass `SERVER_NAME_PATTERN`,
  `src/core/connector-servers.ts:65`). `createConnectors` itself registers each one (`src/core/connectors.ts`), after the
  install's and the owner's servers, as `{ name: app-<id>, url: preset.url, auth: { kind: "mcp-oauth" }, preset: id }`;
  they are never written to `connector-servers.json`, and a `preset` flag on an install-supplied server is dropped (only
  `createConnectors` sets it). Per-bot records stay `{server, account?, tools}`; `setBotConnectors`
  (`src/core/bots.ts:1130`) already commits a bot's change. **Connected is a vault fact, not a registry one:** the entry is
  there before the sign-in and after a Disconnect. A bot may enable `app-<id>` with no grant: the change is saved with
  status `reconnect` and fetches nothing (the tools route answers 409). A catalog app's tool modes come from the catalog,
  not the server's hints: `allowWrite: false` makes every tool `read`; otherwise exactly `readTools` are reads and the rest
  writes (a tool the server hints `readOnlyHint`, that the catalog does not list, is a write). The model's
  `[Connectors: …]` line never offers an app the bot does not use. **Connecting an account enables nothing for any bot:**
  an app's tools reach a bot only through the owner's own change — a PATCH, or a template import while the grant exists.
  An import never pre-wires an app with no grant: that record is dropped with a note ("Connect the app first, then add it
  to this bot."), while a custom server with no key is kept as before (it reports `needs credential`). Removing a legacy
  custom `app-<id>` server puts the app back in the registry at once, with no grant.
- **Collisions.** A custom server the owner named `todoist` is a different server (`todoist` vs `app-todoist`): untouched.
  If the install already holds a server named `app-todoist`, that server keeps its slot (no app entry is registered under
  the name, and the app's sign-in is unavailable), and the preset is shown as unavailable with "This app is already
  set up as a custom connection." (the opposite of the install-wins rule, which stays for every other name). No credential
  migration, no rebinding.
- **Accounts:** v1 has exactly `default`. The UI never offers "Add another account".

**API:** `GET /api/connectors/servers` gains `presets: [{ id, label, description, developer, category, website, icon, connected, state, allowWrite, readTools?, reason? }]`
(next to `servers`, `src/web/connectors-api.ts:92-101`), and `serverDto.kind` gets `mcp-oauth` instead of the `api-key`
fallback (`src/web/connectors-api.ts:53`). `servers` never lists the apps' own `app-<id>` entries (the catalog is where the
client sees them), `presets` is built from the other servers' names, and `PUT`/`DELETE /api/connectors/credentials` for an
`mcp-oauth` server answers 409 (its token is the sign-in's; no typed secret is written). The DTO never carries an MCP URL
or OAuth origin (`website` is always a bare product host such as `"todoist.com"`). The UI's automatic `tools/list` loop (`web/src/ConnectApps.tsx:151-156`) skips
presets that are not connected.

## 3. The OAuth wrapper (`src/core/connector-oauth.ts`, PR B)

Public pi-mcp exports only; one module; three operations.

**Start.** One attempt = one in-memory `McpOAuthStateStore` seeded with `{ serverUrl }`, plus `clientInformation` when the
vault holds a client that was registered for this very redirect URI (the wrapper checks `redirect_uris` itself; a client
registered for another redirect is dropped with its tokens before the attempt, because `authorizeMcp` would otherwise send
its `client_id` with a `redirect_uri` it was not registered for). Then:

```ts
const provider = new McpOAuthProvider({ serverUrl, redirectUrl, store, clientMetadata: { client_name: "pi-bot" }, onRedirect });
await authorizeMcp(provider, { serverUrl, scope, fetch: oauthFetch, skipRefresh: true });   // "REDIRECT"
const state = await provider.state();
```

After this the attempt's store holds `{ serverUrl, clientInformation, discovery, codeVerifier, oauthState }`: the DCR
client is reused by the finish and by later reconnects, the verifier belongs to this attempt alone, and no shared store can
mix one sign-in's verifier into another's exchange. The attempt record is `{ presetId, account: "default", serverUrl,
scope, redirectUrl, createdAt, expiresAt, store }`, keyed by `state`.

**Finish.** A new `McpOAuthProvider` over the same attempt store, then:

```ts
await authorizeMcp(provider, {
	serverUrl, scope,               // the scope requested at start: saved with the tokens when the response names none
	authorizationCode, iss, authorizationRedirectUrl: redirectUrl, fetch: oauthFetch,
});                                 // "AUTHORIZED", or an OAuthError → failed attempt, nothing written
```

`responseFromRedirectUrl` (`oauth/loopback.js:73-97`) has already checked origin + pathname, thrown on `error`, and matched
`state`; the attempt-map lookup is the second, server-side `state` check. On success the wrapper writes the vault entry
(§4) from the attempt store and deletes the attempt.

**Runtime `AuthProvider`** (ours; replaces `createConnectorAuthProvider` for `mcp-oauth` servers, same slot at
`src/core/connectors.ts:694-698`):

- `token()`: read the entry; when `tokensExpireAt - 30_000 <= now` and a refresh token exists, refresh first; a failed
  refresh falls through and the request goes out with the old token, so the server's 401 decides (as pi-mcp does,
  `oauth/auth-provider.js:48-58`).
- `onUnauthorized({ response, token })`: `parseWwwAuthenticate`; `insufficient_scope` → mark the account **Reconnect** and
  throw (a refresh keeps the granted scope; pi-bot never asks for broader scopes); otherwise, if the current access token
  differs from `token`, return (another request already refreshed); otherwise refresh. The transport retries once
  (`transports/streamable-http.js:293-310`). `context.fetch` is never used.
- **Refresh** = `refreshAuthorization(discovery.authorizationServerUrl, { metadata, clientInformation, resource, fetch:
  oauthFetch, refreshToken })` then `provider.saveTokens`-equivalent into the vault entry. Never `refreshOnly`, never
  `authorizeMcp` for a refresh: its retry on `invalid_grant` would drop the tokens and re-run the flow (`oauth/flow.js:316-319`).
  `OAuthError` → Reconnect; a network error or timeout → "unavailable", shown separately.
- **Refresh lock:** `Map<"preset:account", Promise<void>>`; the second caller awaits the first. The attempt's `store` makes
  a refresh racing a finish impossible for the same account (one live attempt per preset+account). **Instead of generation
  counters:** a refresh saves only if the vault still has an entry for that account, so a Disconnect that landed meanwhile
  is not undone (my assumption; the cheapest guard that keeps the cut).
- Redaction: every failure text passes `redactWith` for the account's **current** access token and refresh token
  (`src/core/connectors.ts:721,831`), so a rotated token in a server's error body is still caught.

**The OAuth fetch** (`src/core/connector-oauth-fetch.ts`): a `McpFetch` over `guardedRequest`:

- Allowlist: the preset's exact resource origin and its exact issuer origin, nothing else (Todoist: two). Hosts that
  discovery names are **not** trusted automatically: a changed authorization server fails closed until the preset is updated.
- https only; method GET or POST; `redirect: "manual"` is `guardedRequest`'s own (`src/core/web.ts:832-834`) and a 3xx is
  returned as the response, never followed; headers from `init.headers` as a plain record; body `string`
  (`URLSearchParams.toString()`), anything else refused;
  `signal = AbortSignal.any([init.signal, AbortSignal.timeout(15_000)])`; `resolveDns` = the platform lookup, as `createWeb`
  passes it (`src/core/web.ts:844`).
- Size cap: the wrapper reads at most 64 KiB of the body and hands pi-mcp a `Response` over those bytes (pi-mcp calls
  `.json()`/`.text()` itself, `oauth/flow.js:112,142`); a larger body is refused.
- MCP traffic keeps `createGatedFetch` (`src/core/connector-auth.ts:97-130`) unchanged. The two fetches never swap.

**Never:** `createMcpAuthProvider`, `adaptOAuthProvider`, `startMcpSignIn`, `completeMcpSignIn` (reasons in §0).

## 4. Where tokens live

Owner decision: files at 0600, no encryption, documented (backup exclusion included). Two shapes were on the table; PR B
picks one, and the recommended one is the advisor's option:

- **Recommended: the existing `<dataDir>/state/vault.json`** (`src/core/connector-vault.ts:4`, written atomically at 0600
  by `src/core/credentials.ts:37-44`, mutations serialized at `src/core/connector-vault.ts:135-151`) under a new key prefix
  `connector-oauth:<server>:<account>` beside `connector:` (`:11`) and `_secret:` (`:129`), so no key can collide. The
  `ConnectorVault` methods (`readOAuth`, `writeOAuth`, `replaceOAuth` for a refresh's save-only-if-present, `removeOAuth`;
  B1) go through the same queue and store; the entry is JSON inside the pi-CLI credential envelope so the file stays one
  format. `removeServer` (`:228-239`) also drops `connector-oauth:<server>:` entries (B2, with the gate).
- Alternative: Devin's own file `state/connector-oauth.json` with the same write path (`{ version: 1, accounts: {...} }`,
  fail closed on a bad file or unknown version).

**Entry:** `{ resource, issuer, redirectUrl, discovery: OAuthDiscoveryState, clientInformation, tokens, tokensExpireAt,
grantedScope, connectedAt }`. `codeVerifier` and `oauthState` are **never** written: they live in the attempt's store and die
with the attempt. Old bearer secrets are never reinterpreted as grants; no migration.

**Disconnect** (`DELETE /api/connectors/oauth/accounts/:presetId/:account`): drop the pending attempt, release cached
clients for the account, delete the entry. No revocation call. Copy: "Disconnected. Also remove access in your app's
settings." Per-bot settings are kept so a reconnect changes no permission.

## 5. Routes and the callback (`src/web/connector-oauth-api.ts`, PR C)

**No new setting.** The redirect URI is `${Origin}/api/connectors/oauth/callback/<presetId>`, built from the `Origin`
header the browser sends on the start POST (already required to equal `Host`, `src/web/http.ts:67-69`). When that origin is
not https, start answers `{ kind: "unavailable" }` and the UI shows: "App sign-in isn't available here. Open pi-bot through
its secure address." and, when that origin is a loopback address (no TLS anywhere, so there is no secure address to open),
"Ask the person who set up pi-bot to turn on secure access." Custom connectors keep working. No URL or variable name
appears in the UI.

| Route | Contract |
|---|---|
| `POST /api/connectors/oauth/start` | Body `{ presetId }`. Session, `checkOrigin`, JSON (all already enforced for non-GET, `src/web/app.ts:936-941`), https `Origin`, preset known and not colliding. Replaces any pending attempt for the preset. Returns `{ kind: "redirect", authorizeUrl, expiresAt }` or `{ kind: "unavailable" }`. |
| `GET /api/connectors/oauth/callback/:presetId` | Routed before the gate next to `/import` (`src/web/app.ts:838-848`), served through `serveStatic` from a new whole-path map with the app shell and `Cache-Control: no-store` (an entry header overrides the default, `src/web/static.ts:143-147`). The server never reads the query. HEAD is harmless (no state changes). |
| `POST /api/connectors/oauth/finish` | Body `{ presetId, state, code?, iss?, error? }`. Session + CSRF + https `Origin`. Looks the attempt up by `state`: missing, expired (10 min), or another preset → `{ kind: "expired" }`. Deletes it at once (single use). `error` → `{ kind: "cancelled" }`. `code` and `error` together, or neither → 400. Otherwise runs Finish (§3): success → `{ kind: "connected" }`; `OAuthIssuerMismatchError` → `{ kind: "failed", reason: "issuer" }`; any other failure → `{ kind: "failed", reason: "provider" \| "network" }`, with nothing written. |
| `DELETE /api/connectors/oauth/accounts/:presetId/:account` | §4. |

**Attempt storage:** `Map<state, Attempt>` in host memory. TTL 10 minutes, swept on each start and finish; one pending
attempt per app, so the catalog size bounds the map. A restart clears them and the user starts again.

**The shell** (`web/src/oauth-callback.ts`, booted from `main.tsx` beside `bootImport`, `web/src/main.tsx:13-16`): when the
path is a callback path, read `code`, `state`, `iss`, `error` from `location.search` once, `history.replaceState` to the
bare path (the address bar, history and screenshots lose the code), POST them to `finish` (same-site, so the Strict cookie
and the `Origin` header are sent), show one line, and go to the app page. A 401 shows the plain not-signed-in sentence
(the `IMPORT_FALLBACK_TEXT` pattern, `src/web/static.ts:81-82`). No third-party asset; the existing CSP.

**Same tab only.** Connect navigates the tab to the authorize URL; the provider returns to the same install, origin and
browser profile, and the app reads the server's state on load. There is no popup, no status polling and no pasted-code flow.

## 6. Runtime integration

- `ConnectorAuth` gains `{ kind: "mcp-oauth" }` (`src/core/connector-auth.ts:29-33`). At the gate
  (`src/core/connectors.ts:675-684`) a preset without a vault entry fails closed as **Reconnect**, not `needs credential`.
- The connection gets our `AuthProvider` and the unchanged gated fetch (`src/core/connectors.ts:694-707`).
- Statuses: `ready`, `reconnect` (terminal auth failure: refresh refused, `insufficient_scope`, entry missing) and
  `unavailable` (network). The bot's text for `reconnect` says the owner has to sign in again; a model never triggers it.
- `settled()`: on shutdown the harness awaits the in-process refresh `Map` before closing.

## 7. UI states and copy (`web/src/ConnectApps.tsx`, PR D)

Where it stays: "Add custom connector" as an advanced action; per-bot permissions in `BotConnectors.tsx`
(`docs/design.md:636-645`). The catalog is the three presets as a plain list — **no search, no Recommended block** (cut).
Detail page section order: before connecting, Header (logo, name, state, Connect) -> description -> Accounts ("Default")
-> Read tools -> Information (Developer, Category, Website bare-host link, Access) -> honest write/read-only note; once
connected (slice 2), Header (logo, name, state, Disconnect/Reconnect) -> description -> Accounts ("Default") -> **Tool
permissions** -> Information (plus `Tools` from the live `app-<id>` catalog) -> honest write/read-only note (custom
servers follow the same order with Key, Tools, Information [`Source: Added by you`, Tools when loaded], and Remove at
the bottom).

When connected, `AppDetail` fetches the live `app-<id>` tool list (`GET /api/connectors/servers/app-<id>/tools`, no
fetch when not connected) and renders the **Tool permissions** card:
- `"Use with <bot name>"` switch for the open bot (or a bot picker defaulting to the primary bot when no bot is open).
- Collapsed-by-default `"Reads (n of N on)"` and `"Writes (n of N on)"` groups (no Writes group for read-only Linear,
  `allowWrite: false`), each with a group switch and per-tool switches (`role="switch"`, `aria-checked`, label = tool name).
- Write tools enabled for a bot save as `"write"` (one-shot ask-first approval); `defaultConnectorTools` starts reads as
  `"read"` and writes as `"off"`. Group and tool switches are disabled while the app is off for the bot.
- Edits commit via `PATCH /api/bots/:slug { connectors }` optimistically with rollback and an inline error on failure,
  preventing double submit while saving.

**Grok Bot parity** (`docs/research/grok-bot-screens.md:67-72`, `docs/connectors-design.md:462-470`) with three recorded
deviations, each for a security or architecture reason, to be written into `docs/design.md` in PR E: Disconnect instead of
Uninstall (the presets ship with the release); tokens on the owner's install, not a vendor backend; no marketplace search.

| State | Copy and action |
|---|---|
| Not connected | "Not connected" · **Connect** |
| Not available here | "App sign-in isn't available here. Open pi-bot through its secure address." (+ the setup sentence when the origin is loopback) · no button |
| Already a custom connection | "This app is already set up as a custom connection." · no button |
| User cancelled | "Sign-in was cancelled. Nothing changed." · **Connect** |
| Attempt expired | "Sign-in took too long. Please try again." · **Connect** |
| Needs sign-in again | "Notion needs you to sign in again." · **Reconnect** (bot choices kept) |
| Connected | "Connected" · **Disconnect** |
| Provider unreachable | "We couldn't reach Notion. Try again in a moment." |
| Honest note (Todoist, Notion) | "This connection can also change your Todoist data. Writing tools start off; turn them on per bot." (Linear: "This connection is read-only.") |

## 8. Bundled skill per app (PR E)

`src/core/connector-skills/{todoist,notion,linear}/SKILL.md` with `name`/`description` frontmatter, parsed by
`parseSkillMarkdown` (`src/core/skills.ts:191`). Not the global skills dir: `listBotSkills`/`readSkillForBot`
(`src/core/skills.ts:305,334`) would show them to every bot. `connectors.ts::build` adds a deterministic `section(...)` to
the bot's connector extension only when that preset is enabled for the bot and at least one of its tools is usable; the
text comes from the release file only. Guides: Todoist — search before creating, to avoid duplicates; Notion — fetch the
page before quoting it; Linear — read the issue and its project before summarizing. Permissions: existing per-tool modes;
writes start off and **Ask** is the default when a write is enabled.

## 9. Test plan (fake issuer, never live providers in CI)

- `test/connector-presets.test.ts`: definitions, `allowWrite`, both collision cases, the catalog DTO, `kind: "mcp-oauth"`.
- `test/connector-oauth.test.ts`: start produces a URL with PKCE + state + `resource`; DCR once, client reused; finish
  refuses wrong state, wrong preset, expired, replayed, `code`+`error`; a failed exchange writes nothing; `iss` mismatch;
  the redirect-change check drops the client; scope saved when the response names none.
- `test/connector-oauth-auth.test.ts`: `token()` refreshes inside 30 s and not before; concurrent 401s share one refresh;
  `insufficient_scope` → Reconnect without a broader scope; a refresh whose entry was removed meanwhile saves nothing;
  rotation redacted.
- `test/connector-oauth-fetch.test.ts`: split host allowed (Todoist), a discovered host not in the preset refused,
  redirects/private DNS/http refused, oversize body refused, MCP requests never use the OAuth fetch.
- `test/web/connector-oauth-api.test.ts` (pattern `test/web/connectors-integration.test.ts`): callback served without the
  cookie and with `no-store`; finish without the cookie → 401; cross-site `Sec-Fetch-Site` → 403; http `Origin` →
  `unavailable`; grants survive a harness reopen, pending attempts don't; Disconnect keeps per-bot settings.
- Browser (`test/web/connect-apps.test.ts`, `scripts/connect-apps-browser.ts`): every copy row; the shell strips the query
  and nothing is left in `location`.

## 10. PR slicing — end state of each

Each PR is reviewable alone and leaves `npm run check` and `npm test` green. Sizes are estimates.

| # | Scope | End state (acceptance) |
|---|---|---|
| **0** | Spike: `scripts/oauth-spike.ts`, this document, the PLAN entry | **Done in this PR.** The script typechecks under the repo tsconfig, runs against Linear to the authorize URL with stdin closed (DCR accepted, 3 requests on one host), and prints the summary without a secret. |
| **A** | `connector-presets.ts`, catalog DTO (`presets` in `GET /api/connectors/servers`), reserved `app-*` names with the flipped collision rule, `kind: "mcp-oauth"` in `serverDto`. **No Connect button.** | **Done (2026-11-23).** The three apps are in Connect apps as "Not connected" rows with no button (an app whose `app-<id>` name a server of the install holds says "This app is already set up as a custom connection."); `connector-presets.test.ts` and the DTO cases in `test/web/connectors-api.test.ts` cover the data, the readTools rule (data and type), the collision and the reserved names (refused on the add path only, so an existing custom one keeps working); a bot's `connectors` PATCH rejects an `app-*` name that is not a real server; the UI's `tools/list` loop runs over `servers` alone; no code path reads a preset's URL. Each preset carries its `readTools` list (Todoist and Notion, from the spike's `tools/list`; Linear none). Not in A, by design: the Connect button and detail page (D), `connected` in the DTO (B/D). |
| **B1** | The OAuth fetch, `connector-oauth-fetch.ts` (a `McpFetch` over `guardedRequest`: the preset's exact origins, https, manual redirects, a 15 s deadline, a 64 KiB body cap, host-only error text), and the vault entries (`connector-oauth:<server>:<account>` as four `ConnectorVault` methods: `readOAuth`, `writeOAuth`, `replaceOAuth` — the refresh's save-if-present, no generation counters — and `removeOAuth`). Nothing calls them yet: no flow, no gate branch, no route. | **Done (2026-11-23).** `test/connector-oauth-fetch.test.ts` proves each rule with an injected resolver and socket (no network); `test/connector-oauth-vault.test.ts` proves the round trip, the 0600 file, the no-op after a Disconnect, a malformed entry read as missing and the other entries untouched. No DTO, status or list carries a grant. |
| **B2** | `connector-oauth.ts` (start/finish/refresh/AuthProvider, refresh `Map`), the `mcp-oauth` branch at the connection gate, `removeServer` dropping `connector-oauth:<server>:` entries. No routes yet. | Against a fake issuer on a second host: start → finish → `tools/list` through the real `connectors.ts` path; refresh within skew, one refresh for concurrent 401s, `insufficient_scope` → Reconnect; a refresh that completes after a Disconnect saves nothing (`replaceOAuth`); restart keeps the grant; Disconnect (store level) deletes it. **Gate: the spike has run a full real sign-in on at least one provider first** (met: Notion, §11). **Done (2026-11-23).** `test/connector-oauth.test.ts` runs all of that against a fake issuer on todoist.com (injected socket and resolver) with the MCP traffic through the connectors' own gated `fetch`; `test/connector-oauth-vault.test.ts` covers `removeServer`. Decisions made in B2: `ConnectorStatus.state` gains `reconnect` (an `insufficient_scope`, a refused refresh or a missing grant; `status()` also reports it for a refusal found while a call ran), and `unavailable` stays for a network fault or a server fault at refresh. The gate refuses a server named `app-<id>` whose URL is not the preset's, so a grant is never sent to another address. A client registered for another redirect URI is not reused in the new attempt (it registers anew) and the old grant stays until a finish replaces it, instead of being dropped at start. Errors from the flow are classified (`issuer` / `provider` / `network`, or the fixed Reconnect / unavailable sentences) and pi-mcp's `HTTP <status>: <body>` and `error_description` are never copied; the redaction test plants a canary in both. A rotated-out access token is not redacted (only the current one is; the refresh token never goes to an MCP server). `Connectors.oauth` exposes start / finish / disconnect for PR C. |
| **C** | `connector-oauth-api.ts`: start / callback shell / finish / disconnect routes, the attempt map, the shell script `oauth-callback.ts`. | Over real HTTP: a callback without the cookie serves the shell; the shell's POST finishes the sign-in and the vault holds the grant; wrong state, expired, replay, cross-site and http-origin all refused; nothing in `location` after finish. **Done (2026-11-23).** `test/web/connector-oauth-api.test.ts` (real HTTP, fake issuer from `test/helpers/fake-oauth-issuer.ts`) and `test/web/oauth-callback.test.ts` (the shell script, fake browser) cover all of that plus a provider-text canary and disconnect. Decisions made in C: the callback is served from a whole-path map (`OAUTH_CALLBACK_FILES`, one path per app, `no-store`); an attempt is also bound to the session that started it (a web-side `state → session` map, so another session's `finish` hears `expired` and leaves the attempt alone); plain http is `unavailable` at start and 403 at finish (no loopback exception: the owner decision is https only); `GET /api/connectors/servers` presets gain `connected`; the harness passes `connectors.oauthFetch` through (tests only). The shell script is `web/src/oauth-callback.ts`, booted from `main.tsx`; it shows one fixed line and goes to `/` on success. No React UI. |
| **D** | UI: the catalog list, detail page, every state and copy row, same-tab navigation and return. | A user can connect, reconnect and disconnect an app end to end against the fake issuer in a browser; plain http shows the "isn't available here" copy; the honest write note shows for Todoist and Notion only. **D1 done (2026-11-23):** Connect, Reconnect and Disconnect (behind a plain question) in the list and on each app's page (`PresetRows`, `AppDetail`); every §7 row has its exact words in `presetView` (`web/src/connectors.ts`); Connect sends the same tab to the address `start` returned (https only). The return: the shell leaves `{presetId, outcome}` in the tab's sessionStorage for connected, cancelled and expired and goes to `/`; the app opens Connect apps on that app's page (the list alone would not say what happened), showing Connected or the cancelled / too-long sentence. `reconnect` is in the web types; "sign in again" and "couldn't reach" come from the bots' `statuses` for `app-<id>` (an app no bot uses shows Connected until a bot's call finds the problem). Tests: `test/web/connect-apps.test.ts`, `test/web/oauth-callback.test.ts`. **Not in D1:** the real-Chrome path (Connect → fake issuer → return → Connected → Disconnect): Chrome's `Origin` on `http://127.0.0.1` is http, so start answers "unavailable"; it needs an https front (a self-signed proxy and host mapping for the app and for the issuer's authorize page), a design decision left for review. D2: the custom form's wording and the saved-key display. |
| **S1** | Catalog apps as servers (core + API, after D2): `createConnectors` registers the three apps flagged `preset`, `catalog()` modes from the catalog, `servers` without them, 409 on a typed credential, the sign-in's collision check and the model's connector line ignoring the apps' own entries. | **Done.** `connector-presets.test.ts` pins the registry rule (an install-supplied or owner's server under `app-<id>` keeps its slot; a `preset` an install passes is dropped; the add path still refuses the name) and the catalog's tool modes (a hinted read that is not in `readTools` is a write); `test/web/connectors-api.test.ts` pins: a bot enables `app-todoist` with no grant (200, `reconnect`, nothing fetched; the tools route 409), PUT/DELETE credentials 409 with the api-key slot empty, `servers` empty and the catalog `not-connected`, the sign-in's redirect, the tools grouped by `readTools` once the fake issuer granted, Disconnect keeping the record (the same PATCH still 200 `reconnect`), a reopen with the apps still registered, and no token in a response or on stderr. Supersedes A's "a bot's PATCH rejects an `app-*` name" and "no code path reads a preset's URL": `createConnectors` reads the URL to register the entry. Review minors: a template import drops an app's record with no grant (a keyless custom server is kept; `template-api.test.ts`); removing a legacy custom `app-<id>` re-registers the app at once (`connectors-api.test.ts`); the add path refuses `kind: "mcp-oauth"` and a `preset` field. **Review fix (PR 75):** with two bots on one app, a Disconnect left both "ready": `refresh` rebuilt each bot's extension while the other still counted the shared `app-<id>@default` client, `connect` handed it back before the vault check, the catalog listed a signed-out app's tools and an import attached the app to a new bot. Now a REMOVED grant closes the account's client before any extension is rebuilt, whatever counts it, and `connect` reads the vault again before it caches a connection (an attempt that began under the grant is closed, never cached): the tools route answers 409 and the import drops the app (`test/web/connectors-api.test.ts`, two tests). Invariant: no grant ⇒ no connection reuse and no pre-wire. The review's four open items are deferred to the two rows below, not fixed in S1. |
| **S2** | Apps as servers, the web side (its scope is written with its PR). Carries what S1 left in the UI. | **Done (2026-11-26).** (a) `importServerNames` (`web/src/bot-template.ts`) in `TemplateImport` (`web/src/TemplateDetails.tsx`) counts connected, non-colliding presets alongside custom servers and excludes disconnected ones so the preview agrees with `POST /api/templates/import` (`test/web/template-api.test.ts`). (b) `botConnectorTargets` (`web/src/connectors.ts`) + `BotConnectors.tsx` show connected or already-attached catalog presets with per-tool toggles, label/website, and `"Sign in again in Connect apps to choose individual tools."` when disconnected, while never fetching tools for disconnected presets and keeping colliding custom servers on the custom path (`test/web/connect-apps.test.ts`). (c) `resolveConnectTarget` in `ConnectAppsDialog.tsx` routes a `connect: app-<id>` card directly to `{ at: "app", id }` when non-colliding and keeps exact custom matches on `{ at: "detail" }`. |
| **S3** | Apps as servers, core follow-ups (its scope is written with its PR). | **Done (2026-11-26).** `createConnectors` records `installServerNames` from `options.servers` and `removeServer` returns `false` upfront for any install-held name, so a hand-edited `connector-servers.json` collision never wipes vault secrets or re-registers a preset over an install-supplied server (`test/connector-presets.test.ts`). |
| **E** | Bundled skills, per-bot prompt tests, README + `docs/design.md` deviations, the real-provider checklist. | **Code, tests & docs done (2026-11-26); live-provider manual checklist open for the owner.** Release-bundled skills live at `src/core/connector-skills/{todoist,notion,linear}/SKILL.md` (parsed by `src/core/connector-skills.ts`, hidden from `listBotSkills`/`readSkillForBot`), and `connectors.ts::build` injects `<connector-skill-<id>>` only into bots with that preset enabled and ≥1 usable tool (`test/connector-skills.test.ts`, including multi-turn determinism and SQLite reopen). `README.md` documents `state/vault.json` (`0600`, unencrypted, exclude from unencrypted backups) and `docs/design.md` §12b documents the three Grok Bot deviations. Remaining manual release gate: the owner's live-provider checklist (deny and retry, read a fixture, restart and read again, disconnect, from a phone, record scopes and label behaviour) on Todoist, Notion and Linear. |

## 11. Spike result (2026-11-23) and open risks

**Spike result.** `node scripts/oauth-spike.ts linear https://example.com/cb` with stdin closed: protected-resource
metadata, authorization-server metadata and one dynamic registration, 3 requests, all on `mcp.linear.app`; **Linear accepted
a dynamic registration for an `https://example.com` redirect**; the authorize URL carried `response_type=code`, PKCE S256,
`redirect_uri`, `state`, `scope=read` and `resource=https://mcp.linear.app/mcp/readonly`. The script stopped at the
authorize URL as designed. The same run against Notion and Todoist (2026-11-23): both accepted a dynamic registration for
the `https://example.com` redirect; Todoist touched `ai.todoist.net` (resource metadata) and `todoist.com` (authorization
server, issuer `https://todoist.com`), so its allowlist needs both origins.

**Full real sign-in, Notion (2026-11-23, owner's account):** DCR accepted; issuer `https://mcp.notion.com` (the `iss` in
the redirect matched); granted scope `default`; `expires_in` 28800 (8 h); a refresh token was issued; `tools/list`
returned **77 tools**; one forced refresh succeeded, again 28800 s, and **rotated the refresh token** (so the wrapper must
save the new one every time); every request stayed on `mcp.notion.com`. Gate for PR B: **met**. Note for PR A: 77 tools,
most of them writes (create/update/delete pages, calendar events, sessions), so the read-only default needs an explicit
per-preset allowlist, not a name heuristic.

**Full real sign-in, Todoist and Linear (2026-11-23, owner's accounts):**

| | Todoist | Linear (`/mcp/readonly`) |
|---|---|---|
| DCR for a self-hosted https redirect | accepted | accepted |
| Issuer | `https://todoist.com` (the redirect carried **no `iss`**) | `https://mcp.linear.app` (`iss` matched) |
| Granted scope | `data:read_write` | `read` |
| `expires_in` | 3600 (1 h) | 86100 (~24 h) |
| Refresh token | yes; refresh ok; **rotated** | yes; refresh ok; **rotated** |
| `tools/list` | 52 tools, mostly writes | 38 tools, all reads |
| Hosts | `ai.todoist.net`, `todoist.com` | `mcp.linear.app` |

Consequences: all three providers rotate refresh tokens, so every refresh must persist the new one before it is used; a
missing `iss` must be accepted when the issuer does not advertise `authorization_response_iss_parameter_supported`
(Todoist); Todoist's 1-hour tokens make the in-process refresh lock a real path, not an edge case; Linear's read-only
endpoint exists and needs no tool allowlist, while Todoist (52) and Notion (77) need an explicit per-preset read list.
**Spike gate (real sign-in on all three): met.** The release gate is a repeat through the shipped flow (PR E).

**Risks and open questions:**

1. **Real sign-in proven by the spike only** (§11). The shipped flow (routes, callback shell, vault) still needs one real
   sign-in per provider before release (PR E checklist); providers may change TTLs or rotation, so forced expiry and
   rotation stay in the fake-issuer tests.
2. **Write grants.** Todoist and Notion grants allow writes even while pi-bot blocks write tools. Decided: writes off,
   honest note. Residual risk: a user reads "Connected" as "read-only".
3. **No encryption.** Decided: 0600 files. The docs must say that a backup of `state/` carries the grants, and the
   installer's backup advice must exclude it.
4. **pi-mcp's retry semantics at finish.** `authorizeMcp` invalidates and re-runs on `invalid_client`/`invalid_grant`
   (`oauth/flow.js:296-322`). With a per-attempt store the damage is confined to the attempt; the wrapper still treats any
   `OAuthError` as a failed attempt and never writes a partial grant.
5. **Provider endpoint changes.** A changed issuer or token endpoint fails closed (exact-origin allowlist) until a release
   updates the preset. That is a visible outage of one app, accepted over trusting a discovered host.
6. **Vault shape.** `vault.json` under `connector-oauth:` (recommended) vs a separate file: PR B decides; both keep the
   write path and permissions.
7. **Refresh vs Disconnect without generation counters.** The "entry still exists" check at save time is the proposed
   replacement; PR B's tests must show a refresh that completes after a Disconnect saves nothing.
8. **Callback URL in proxy logs.** The code rides in the query of the callback GET; pi-bot never logs it, but a reverse
   proxy's access log may. Documented; `replaceState` removes it from the browser afterwards.
9. **Account label.** "Connected" (decided). No identity probe, no `openid`/`email` scope for a name.

## 12. Spike result, four candidates (no sign-in, observed 2026-11-23)

Run of `node scripts/oauth-spike.ts <server-url> https://example.com/cb <scope>` (the script now takes any https server URL
plus a scope and prints the discovery facts, no tokens, codes or client secrets; its authorize-URL line still shows the client id), stdin closed, one registration per app, no authorize step. Each successful run made 3 requests (resource
metadata, authorization-server metadata, registration). The research report that named these apps (a Devin session, `/tmp/grok-report.md` on the
owner's machine, not in the repo) was treated as unverified. These are one-time observations; vendors can change their metadata.

| App | Endpoint, scope asked | Origins a preset needs | DCR, PKCE, `iss`, refresh | Quirks (vs the report) | Verdict |
|---|---|---|---|---|---|
| Calendly | `https://mcp.calendly.com` (resource `https://mcp.calendly.com/`), `mcp:scheduling:read mcp:scheduling:write` (the facts in this row come from this run; a first run with `mcp:scheduling:read` alone was rejected, see Quirks) | `https://mcp.calendly.com`, `https://calendly.com` (issuer `https://calendly.com/`, trailing slash) | DCR accepted, `none`; S256; no `iss` advertised; `refresh_token` registered; no `scopes_supported` at the issuer, no `offline_access` | **Observed: registration with `mcp:scheduling:read` alone returned HTTP 400 and no client was created; the message asked for both `mcp:scheduling:read` and `mcp:scheduling:write`.** Only the read+write registration succeeded. Other scope combinations, and whether the scope at the authorize step may be narrower than the registered one, were not tried, so a read-only start is unconfirmed. Resource also lists `mcp:notetaker:read`. | blocked for a read-only start (registration asked for write too); needs the owner's decision on a write-capable grant, then a real sign-in |
| Airtable | `https://mcp.airtable.com/mcp` (resource `https://mcp.airtable.com`), `data.records:read` | `https://mcp.airtable.com`, `https://airtable.com` (issuer `https://airtable.com/oauth2/v1`; authorize, token, register all on `airtable.com`) | DCR accepted, `none`; S256; no `iss` advertised; `refresh_token` registered; no `offline_access` | Scopes advertised: records, schema, comments, `workspacesAndBases:read`. Resource is the origin without `/mcp`; the issuer has a path. | ready for a real sign-in |
| Neon | `https://mcp.neon.tech/mcp`, `read` | `https://mcp.neon.tech` only | DCR accepted, `none`; S256; `iss` advertised (`true`); `refresh_token` grant advertised; no `offline_access` | Scopes `read write`. `?readonly=true` was not exercised; whether the URL suffix or scope `read` restricts tools is open until `tools/list`. | ready for a real sign-in |
| ClickUp | `https://mcp.clickup.com/mcp`, `read` | `https://mcp.clickup.com` only | DCR accepted, `none`; S256; `iss` advertised (`true`); **no `refresh_token` grant advertised or registered** (only `authorization_code`, jwt-bearer); no `offline_access` | Scopes `read write`. Client id is a long signed token. Without refresh, the grant lasts one token lifetime. | ready for a real sign-in, to learn token lifetime and whether a refresh token is issued; blocked if none |

All four accepted a dynamic registration for the `https://example.com` redirect (none refused it); no redirect was followed.
Not verified: authorize and token behaviour, real token lifetimes, rotation, `tools/list` and tool counts, the `?readonly=true`
effect, free-plan limits, and whether the redirect is refused at the authorize step (only registration was reached).
Real sign-in needs the owner's own account at each app (Calendly, Airtable, Neon, ClickUp), with
`node scripts/oauth-spike.ts <server-url> <https-redirect-url> <scope>`; Calendly needs `"mcp:scheduling:read mcp:scheduling:write"`.
