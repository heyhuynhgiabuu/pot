# Google apps (Gmail, Calendar, Drive, Sheets) in Connect apps — design (M10)

Status: **approved 2026-11-30** (owner: "ok lgtm go ahead with what you recommend", D1–D6 as written). Nothing is
built yet; slice 0 (the spike) ran on 2026-12-01 (§9) and opens slice A. Updated 2026-12-01 (owner: "phần nào chưa kiểm chứng thì phải
kiểm chứng"): the setup UX in §4–§6 and D4/D5 now rest on Google pages read that day (§8); what is still open is listed
in §8 "Still unconfirmed". Facts about Google come from
Google's own docs, read on 2026-11-30 (sources in §8); facts about pi-bot from the code at `e4e1452`. Anything not
checked against a real Google account is marked *unverified*, and the spike (slice 0) is the gate for it.

## 1. Problem

PLAN M10 promises "Google (Gmail, Calendar, Drive, Sheets) read-first via OAuth". The app catalog connects Todoist,
Notion and Linear through one MCP OAuth flow (`docs/app-catalog-design.md`): pi-mcp discovers the provider's sign-in
server, **registers a client by itself** (dynamic client registration) and signs in with PKCE. Google breaks two of
those steps:

- **No self-registration.** Google's sign-in server metadata (`accounts.google.com/.well-known/oauth-authorization-server`)
  has no `registration_endpoint`, and the Gmail MCP server has no protected-resource metadata (404). Every Google
  sign-in needs a client the owner made in Google Cloud.
- **The client must be made by each owner.** pi-bot is self-hosted with no central server (owner decision, app
  catalog §0). A client shipped by the pi-bot project would be one public app reading strangers' mail: Gmail and Drive
  read scopes are *restricted*, which means Google's review plus a yearly paid security assessment, or else the
  100-user cap and a refresh token that dies after 7 days ("Testing" status).

*Example.* Today an owner who asks "what's on my calendar tomorrow?" gets nothing, and Connect apps has no Google
entry. With this design the owner spends about 10 minutes once in Google Cloud (§4), pastes two values into pi-bot,
presses Connect on Google Calendar, signs in at Google, and the bot can list tomorrow's events. Writing (sending a mail,
adding an event) stays off.

## 2. What Google offers (facts that shape the design)

1. **Official hosted MCP servers** for Gmail, Drive, Sheets and Calendar (announced 2025-12-10). Endpoints
   `https://gmailmcp.googleapis.com/mcp/v1`, `drivemcp…`, `sheetsmcp…`, `calendarmcp…`, plus a `/mcp/v1self` variant
   for clients without form elicitation. Transport: Streamable HTTP, the transport pi-bot's connectors already use.
   Tools are labelled read-only or write (Gmail: `search_threads`, `get_thread`, `get_message`, `list_labels`, … read;
   `send_message`, `reply`, `trash_*`, … write). *Status conflict:* the Workspace tools reference says generally
   available; Google Cloud's MCP product page says Developer Preview for Gmail, Drive and Calendar.
2. **The client must be marked "Use this client for an AI-powered agent"** in Google Auth Platform › Clients to call the
   MCP servers.
3. **Personal mode** (a Google Cloud project type): only the Google Account that created it can sign in; no app review,
   no unverified-app screen, **no 100-user cap and no 7-day token expiry**. One page ("Quick setup for personal use")
   creates the project, enables the APIs and MCP services and makes the client. Works for a personal account: the spike (§9) signed in and
   listed tools on all four servers with one; whether that account is @gmail.com was not recorded.
4. **Refresh tokens** (`access_type=offline`, `prompt=select_account consent`): stop working after 6 months unused, when the password
   changes (Gmail scopes), or when an account holds more than 100 for one client (the oldest dies silently). A client
   unused for 6 months is deleted by Google. A client secret is shown **once**, at creation.
5. **Read scopes:** `gmail.readonly` (restricted), `calendar.readonly` or `calendar.events.readonly` (sensitive, by
   Google's own example), `drive.readonly` (restricted; Drive MCP asks for it), `spreadsheets.readonly` (sensitive).
   In Personal mode none of these needs review.
6. **Quotas** are far above one person's use. The one that matters is the MCP layer's 5,000 requests per day per
   project per product, with Gmail `search_threads` counting as 10.

## 3. Decisions (approved 2026-11-30)

**D1 — Use Google's official MCP servers, not our own Google adapter.** Each Google app is one more `app-*` preset
pointing at Google's MCP URL. Everything after sign-in is reused unchanged: code mode only, read tools by name,
writes behind a one-shot card, per-bot tool switches, statuses, redaction (`connectors.ts`). The alternative, calling
the four REST APIs from a small MCP server inside pi-bot (`scripts/connectors-mcp-server.ts` is a precedent), means
writing and maintaining 20+ tools ourselves. *Fallback:* if the spike shows the MCP servers refuse a Personal-mode
client or a personal account, we come back with the REST design instead of building on a guess.

**D2 — The owner brings their own Google client.** There is no way around it for a self-hosted app (§1). pi-bot guides
the owner through Personal mode: one Google page, then paste the client ID and secret into pi-bot. The guide names
Personal mode first and warns that the older "External / Testing" recipe gives a 7-day sign-in.
*Grok Bot deviation (architecture):* Grok Bot connects Google with one click because it ships its own reviewed client;
pi-bot cannot (§1). Stated in `docs/design.md` with the UI slice.

**D3 — One Google client, four separate apps.** The owner enters the client once (Settings › Connect apps › Google
setup). Gmail, Calendar, Drive and Sheets stay four catalog entries, each with its own Connect, its own read scopes and
its own sign-in, as Todoist and Notion are. One sign-in for all four would ask for mail access to read a calendar.

**D4 — Read-first.** Each preset asks only for its read scope and lists its read tools by name (`readTools`, as
Todoist). Write tools exist on Google's server but stay off; turning one on per bot puts it behind the existing
one-shot card. The app page says honestly that the sign-in itself allows only reading (unlike Todoist and Notion,
whose grant allows writes): with read-only scopes, Google's API refuses a write even if a tool is switched on. Source: Gmail's REST
`users.messages.send` "Requires one of the following OAuth scopes" and lists `mail.google.com`, `gmail.modify`,
`gmail.compose` and `gmail.send`, not `gmail.readonly` (§8). Confirmed against the real Gmail MCP server on
2026-12-06 (§9): approving `create_draft` on a `gmail.readonly` token creates no draft; the refusal surfaces through
pi-bot's connector auth path as `ERROR: the app-gmail connector needs you to sign in again` and sets Gmail's status to
reconnect (reads on other apps stay connected). pi-bot never relies on a particular HTTP code: a refused write is shown
as an error of that call.

**D5 — The https rule stays.** The catalog's owner decision is https only, with no loopback exception (app catalog §0 and
§10 row C). Google accepts an https redirect to the owner's own origin for a "Web application" client, so nothing changes
in pi-bot. Google's rule (checked 2026-12-01, §8): a redirect URI "must use the HTTPS scheme, not plain HTTP",
"Hosts cannot be raw IP addresses", and the host's top-level domain must be on the public suffix list; only localhost is
exempt from the first two. So an https address on a LAN IP or on a name like `pibot.local` is refused, and an owner
without a public https hostname cannot connect Google at all (§7). pi-bot checks this itself before the owner starts
(§5 "Pre-check"). Google's localhost exemption does not help: the catalog keeps no loopback exception.
Over plain http, Connect says sign-in isn't available here, as it does for Todoist.

**D6 — The client secret is stored like other secrets.** It goes in `vault.json` (0600) under a new key, is never sent
to a model, a VM, an API response or a log, and the form shows only "Saved" and the last 4 characters. The client ID is
not secret, but it lives in the vault too, so one place holds the Google setup. The four apps' grants hold only their
tokens: sign-in and refresh read the client from this one key, so replacing the client never leaves stale copies.
Today's `ConnectorOAuthGrant` requires `clientInformation` and `discovery` (`src/core/connector-vault.ts`), so slice A
changes the grant type, its parser and the refresh path for static grants.

### Considered: `badlogic/pi-skills` (gmcli, gccli, gdcli; read 2026-11-30)

Three MIT skills, each a SKILL.md over a global npm CLI (`@mariozechner/gmcli` 0.2.0, `gccli` 0.1.2, `gdcli` 0.1.1)
calling Google's REST APIs through `googleapis`. The user makes a Desktop-app client (External, "Add test users"),
and the CLI signs in on a loopback port. Not used as is, because it breaks pi-bot rules:

- **Tokens would sit in the VM.** The refresh token and client secret are in `~/.gmcli/accounts.json` (no file mode
  set) where the CLI runs. In pi-bot that is the bot's VM, which the model can read with bash. Our invariant is that
  credentials never reach a model or VM: the host holds them and sends each request (`connector-auth.ts`).
- **Full read-write scopes only** (`https://mail.google.com/`, `auth/calendar`, `auth/drive`), so it cannot be
  read-first (D4). Send, delete and share are one CLI call away and go through no approval card.
- **Testing mode without saying so**: "Add test users" means an External/Testing client, so a 7-day refresh token. The
  skills never mention it.
- Installing three npm packages globally in the VM needs the owner's approval for each dependency, plus egress to
  Google's API hosts from the VM.

**What we take from it** (for the REST fallback in D1, and for skills in slice D): its tool shapes (Gmail search with
Gmail's query syntax and a next-page token; read a thread as plain text plus an attachment list; events between two
times, expanded and ordered; free/busy; Drive list vs full-text search; a Google Sheet downloaded as CSV through Drive
export), compact tab-separated output for the model, and one lesson: its search fetches every thread in full (N+1,
about 605 quota units for 10 hits instead of 55), which a polling routine must avoid. It has no Sheets skill.

### Considered: Composio (composio.dev; read 2026-12-01) — not used (owner, 2026-12-01: "chúng ta sẽ không thêm composio")

Composio runs its own Google OAuth apps, so a user clicks Connect with no Google Cloud project. It is not used because:
tokens live in Composio Cloud and tool calls run there, with request and response data kept up to a year by default
(zero retention only on Enterprise); raw tokens cannot be exported, so leaving means every user signs in again; the
consent screen names Composio and its Google scopes are fixed (a Drive read-only narrowing is reported blocked,
ComposioHQ/composio#3281); Google restricted its default app once (status.composio.dev, 2025-09-29/30) and Composio itself
advises an own client for production, which brings back the setup this was meant to avoid. Self-hosting is Enterprise
only. Facts from Composio's docs, pricing and status pages, read by a scout on 2026-12-01.

### Considered: creating the client by script (`gcloud`, Terraform) — not possible

A project can be created (Resource Manager `projects.create`) and APIs enabled (Service Usage) by API, but a standard
OAuth client cannot: the IAP OAuth Admin API "was shut down on March 19, 2026. You can no longer create or manage OAuth
brands or clients programmatically", `gcloud iam oauth-clients` is "only for Workforce Identity Federation", and
Terraform's `google_iap_client` says "External clients must be manually created via the GCP console" (§8). No API for
the consent screen, Personal mode or the AI-agent flag is documented. Cloud Shell would remove the `gcloud` install, but
not this gap. So the owner clicks through Google's console once, and pi-bot makes that short (§4).

## 4. What the owner does once (the guide pi-bot shows)

0. pi-bot's pre-check passes (§5): the address is https on a public name. If not, the guide stops here and says why.
1. Click pi-bot's **Open Google setup** button. It opens Google's own Personal-mode quick setup link, the one Google's
   MCP guide gives for a web agent client:
   `https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true`.
   Google then "enables core Google Workspace APIs and MCP services in your project and creates your OAuth client"
   (§8). If the owner has no Personal-mode project yet, Google makes one, "named personal-mode-app by default";
   otherwise the owner picks theirs. One page replaces "create project, enable the APIs and MCP services, create
   client, tick the agent box". If Google warns "Some requested APIs could not be auto-enabled", the guide shows
   Google's two `flows/enableapi` links (product APIs, then MCP services, §8) to turn them on by hand.
2. On that same page, in the client details ("If Application type is Web application, in Authorized redirect URIs,
   click + Add URI", §8), add the four redirect URIs pi-bot shows, each with a Copy button:
   `https://<your pi-bot address>/api/connectors/oauth/callback/<app>` for `gmail`, `google-calendar`, `google-drive`
   and `google-sheets`. They go in before the client is created, so the downloaded file in step 3 lists them.
   The link should pre-select "Use this client for an AI-powered agent" (`isAgent=true`); Google says to verify that it
   is selected, and the guide says so too.
3. In the "client created" dialog click **Download JSON** (Google: "after you close this dialog, the full client secret
   will not be visible or downloadable again"), then drop that file on pi-bot. Pasting the client ID and secret into two
   fields stays as the other way.
4. pi-bot runs **Test connection** (§5) and says either "Google is set up" or which step to fix.

Checked against Google's pages and the owner's screenshot on 2026-12-01 (§9): this page has the redirect-URI field
before the client is created. Still open (§8): whether the link pre-ticks the AI-agent box, the exact screen wording,
and the downloaded file's shape.

## 5. Changes in pi-bot

- **Static-client OAuth** (`src/core/connector-oauth.ts`): a preset with `auth: { kind: "static-oauth", issuer }` skips
  discovery and registration. It uses pi-mcp's public `startAuthorization`, `exchangeAuthorizationCode` and
  `refreshAuthorization` with fixed Google metadata and the owner's client (`pi-mcp/dist/oauth/flow.d.ts:72-98`,
  1.7.0). `access_type=offline` and `prompt=select_account consent` are added to the authorize URL. Everything else is kept: PKCE
  S256, state, the attempt map, the refresh lock, `replaceOAuth`, and the exact-origin fetch (`accounts.google.com`,
  `oauth2.googleapis.com`). The client secret joins the redaction secrets, so slice A's canary covers it. The callback
  stays one whole path per app (`src/web/static.ts` `OAUTH_CALLBACK_FILES`, and `finish` refuses another app's
  attempt), so no shared Google callback and no routing change.
- **Presets** (`connector-presets.ts`): `gmail`, `google-calendar`, `google-drive`, `google-sheets`, each with its MCP
  URL, scope, `readTools` from Google's tools reference, a skill, and a logo (`app-logos.ts`). The MCP fetch stays
  one origin per app.
- **Google setup** (vault key + `GET/PUT/DELETE /api/connectors/google-client`): saves and clears the client. A Google
  app shows "Set up Google first" until a client is saved. Clearing the client, or replacing it with a different client
  ID, disconnects the four apps: their refresh tokens belong to the old client.
- **Pre-check** (before the guide starts): pi-bot's own address must be https, not a raw IP, and under a public suffix
  (D5). It refuses what is decidable offline (IP literals, `.local`, `.lan`, `.home`, `.internal`) and leaves anything
  else to Google. Plain words: "Google only signs in to an https address with a public name. Yours is …".
- **Client file import:** `PUT /api/connectors/google-client` also takes the downloaded JSON (`{"web": {client_id,
  client_secret, redirect_uris, …}}`, §8). pi-bot keeps only `client_id` and `client_secret`, refuses an `installed`
  (Desktop) client, and compares `redirect_uris` with the four it needs: a missing one is named ("Add this address in
  Google: …") before any sign-in. The file is parsed in memory and never stored or logged.
- **One setup check, two doors:** `checkGoogleSetup()` (server) answers, per step, ok or what to fix: pre-check, client
  saved, client file shape, and per app whether its last sign-in or refresh worked. The Settings page's **Test
  connection** (`POST /api/connectors/google-client/check`) and `node scripts/google-doctor.ts` both call it, so support
  asks "what does the doctor say" instead of guessing. It never prints the secret or a token.
- **Where the setup state lives:** "last worked" is a timestamp and status on each app's existing connector state, and
  the guide's step ticks are derived (pre-check passes, client saved, check passed) rather than stored. Neither is in
  the vault grant and neither holds a secret.
- **Errors in plain words** (one table, `google-errors.ts`, each row tested against the fake issuer; codes from §8):

  | Google says | Where | pi-bot says |
  |---|---|---|
  | `redirect_uri_mismatch` | on Google's own page, not sent back to pi-bot (*unconfirmed*) | prevented by the import check; the guide shows what this page means |
  | `access_denied` | back on the redirect | "You pressed Cancel on Google. Try again." |
  | `invalid_client` ("The OAuth client secret is incorrect") | token endpoint (*unconfirmed*: Google lists it as a page error too) | "The Google client secret is wrong or was changed — set up Google again." |
  | `deleted_client` ("The OAuth client … has been deleted"; restorable for 30 days) | Google's page or token endpoint (*unconfirmed*) | "The Google client was deleted. Restore it in Google within 30 days, or set up Google again." |
  | `invalid_grant` on refresh | token endpoint | "Sign in to Google again" (6 months unused, password change, 100-token limit) |
  | 403 `SERVICE_DISABLED` with an `activationUrl` | API/MCP call | "Turn on <app> in Google"; the button opens that URL |

  The MCP-specific shape of the 403 is not documented; the row matches on `SERVICE_DISABLED` and otherwise falls back
  to the app's existing "couldn't reach" status.
- **After setup:** each Google app page shows when it last worked; a dead sign-in shows the existing reconnect state,
  and the owner signs in again with one button, never re-doing the setup.
- **Revoke on Disconnect:** not done, the same as the catalog. Disconnect forgets the token, and the guide says how to
  remove access at myaccount.google.com.

## 6. Slices (each a PR through the usual merge steps)

| Slice | What | Done when |
|---|---|---|
| **0 spike** (owner runs) | `scripts/google-spike.ts` (merged, #157): the owner's client from the quick-setup link, real sign-in, `tools/list` on all four MCP servers, one read call each, forced refresh. | The owner has run it on their account; the result table and a description of the owner's screenshot are in §9. **Gate for slice A.** Answers: `/mcp/v1` or `/mcp/v1self`, personal-account limits, the exact tool names, whether Calendar's MCP server takes `calendar.readonly` or needs `calendar.events.readonly`, whether quick setup turned on all four MCP services, whether the quick-setup page has the redirect-URI field, the downloaded file's shape, and the 403 shape for a service that is off. **Done 2026-12-01** (§9); the last two stay open. |
| **A static-client core** | `static-oauth` auth kind; Google client in the vault; pre-check; `google-errors.ts`; `checkGoogleSetup()`; tests against the fake issuer with discovery and registration turned off. | Sign-in, refresh, `invalid_grant` → reconnect and `invalid_client`/`deleted_client` → setup are tested, and a secret canary never shows in responses or logs. **Done (#160).** |
| **B presets + routes** | Four presets, the Google-client routes (fields and JSON file import, `POST …/google-client/check`), start/finish for static clients, `scripts/google-doctor.ts`. | The catalog lists four Google apps; Connect needs the client; the bot sees only `readTools` by default. **Done (#161).** |
| **C UI** | The read-only note's wording waits for a write-refusal check against the real server (D4). Google setup page (pre-check, **Open Google setup** button, the four redirect URIs to copy, drop the JSON file or two fields, **Test connection**, step ticks derived each visit), four app pages with "last worked", logos, the honest read-only note, `design.md` deviation. | Devin E2E against the fake issuer, light and dark. **Done (#162).** |
| **D skills + docs + real check** | A skill per app, README, PLAN, a real-account checklist for the owner. | The owner signs in through the shipped flow on all four apps. **Skills, docs, and `docs/google-real-check.md` done; owner real-account check open (see `PLAN.md` deferred).** |

## 7. Risks

- **Preview status.** If Google changes or removes the MCP servers, the four apps break together. They break on
  `tools/list` or a call, which shows as the app's "couldn't reach" status, never silently.
- **Personal mode is one-way** ("a one-time selection", support 15544987). If Google changes it, the 7-day Testing
  recipe is the documented fallback, and the guide says so.
- **Gmail search costs 10 of the 5,000 daily MCP units.** This matters only for a routine that polls mail in a tight
  loop. Routines run at most every few minutes, so the realistic worst case is under the cap. Not enforced; noted for
  routines.
- **No public https hostname, no Google.** Google refuses an IP or a private name in the redirect URI (D5, confirmed
  2026-12-01), so an owner on a LAN address cannot connect Google. The pre-check says so first; a tunnel with a public
  name is the owner's way out.
- **The quick-setup link is a console URL, not an API.** If Google changes its parameters, the button still opens
  Personal mode and the guide's screenshots go stale; the spike's screenshots are dated so a re-check is easy.
- **Untrusted text.** Mail bodies and documents are web content: data, never instructions (pi-bot invariant). The
  existing redaction and the code-mode boundary apply unchanged.

## 8. Sources (read 2026-11-30; entries marked (2026-12-01) read that day)

- Workspace MCP tools reference: developers.google.com/workspace/guides/mcp-server-tools
- Gmail MCP setup (AI-agent client, personal quick setup): developers.google.com/workspace/gmail/api/guides/configure-mcp-server
- Personal mode: support.google.com/cloud/answer/15544987 and /15549945
- Scopes: Gmail …/gmail/api/auth/scopes, Drive …/drive/api/guides/api-specific-auth, Sheets …/sheets/api/scopes
- Refresh tokens and limits: developers.google.com/identity/protocols/oauth2
- Client secret shown once, inactive clients deleted: support.google.com/cloud/answer/15549257
- MCP quota tiers: developers.google.com/workspace/guides/quota-usage-tiers
- Announcement: cloud.google.com/blog/products/ai-machine-learning/announcing-official-mcp-support-for-google-services
- (2026-12-01) MCP setup with the Personal-mode quick-setup link (`clientType=web&isAgent=true`), the service names
  (`gmailmcp`, `calendarmcp`, `drivemcp`, `sheetsmcp.googleapis.com`) and the multi-API `flows/enableapi` link:
  developers.google.com/workspace/guides/configure-mcp-servers (fetched and checked by hand)
- (2026-12-01) Redirect URI rules: developers.google.com/identity/protocols/oauth2/web-server#uri-validation (checked by
  hand) and support.google.com/cloud/answer/15549257
- (2026-12-01) Download JSON, secret not visible again, Personal mode limits, the `personal-mode-app` default name and
  the "could not be auto-enabled" warning, and that Personal mode is one-way ("a one-time selection"):
  support.google.com/cloud/answer/15544987 (checked by hand)
- (2026-12-01) `invalid_client` ("secret is incorrect") vs `deleted_client` ("Deleted clients can be restored within 30
  days of the deletion"), and the token endpoint `https://oauth2.googleapis.com/token`:
  developers.google.com/identity/protocols/oauth2/web-server (checked by hand)
- (2026-12-01) Composio facts (§3 "Considered: Composio"): composio.dev/pricing, docs.composio.dev (managed-auth,
  security/token-custody, security/data-retention, deployment), github.com/ComposioHQ/composio/issues/3281,
  status.composio.dev — read by a scout, not re-checked by hand; they only support a rejection.
- (2026-12-01) No API for OAuth clients: docs.cloud.google.com/iap/docs/programmatic-oauth-clients,
  cloud.google.com/iap/docs/deprecations, docs.cloud.google.com/iam/docs/workforce-manage-oauth-app,
  registry.terraform.io (google_iap_client, google_iam_oauth_client)
- (2026-12-01) Error codes: developers.google.com/identity/openid-connect/reference and …/oauth2/web-server;
  `SERVICE_DISABLED` + `activationUrl` pattern: developers.google.com/data-manager/api/devguides/concepts/understand-errors
- (2026-12-01) Gmail send scopes: developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send;
  scope error 401 vs 403: …/gmail/api/guides/handle-errors and developers.google.com/analytics/devguides/MCP
- (2026-12-01) Client JSON fields (`web.client_id`, `client_secret`, `redirect_uris`, …) for the Clients page's
  download: docs.cloud.google.com/gemini-enterprise-agent-platform/scale/runtime/manage-agent-access

**Still unconfirmed** after the spike and the 2026-12-06 real-account check (§9): whether `isAgent=true` pre-ticks the AI-agent box; how a leaked secret is
replaced; the exact screen wording before the client dialog; whether `redirect_uri_mismatch` stays on Google's page; where Google reports
`invalid_client` and `deleted_client` in this flow; the 403 body of an MCP server whose service is off; the raw HTTP status code of an MCP write refusal (confirmed refused with no draft created, mapped to `needs you to sign in again`); any API for the consent screen, Personal mode or the agent flag (none found). One
Google page conflicts: "client secrets aren't used for Web applications" (workspace/guides/create-credentials) against
the support and MCP pages that have the owner copy it; the design follows the MCP guide, and the spike's exchange and
refresh used the secret.

## 9. Spike result

Run by the owner on 2026-12-01 with a personal Google account, a Personal-mode client made from the quick-setup link
(§4), and `https://127.0.0.1:8787/api/connectors/oauth/callback/<app>` as redirect URIs (assumed from the run commands; the screenshot
cuts them at `https://127.0.0.1:8787/api/conne…`) (Google's localhost exemption;
the product keeps D5). Output pasted by the owner; codes and tokens were redacted by the script.

**Setup screens** (owner's screenshot): the Personal-mode onboarding page has the "Authorised redirect URIs" field with
+ Add URI before the client is created; "Use this client for an AI-powered agent" was ticked; the "OAuth client created"
dialog shows the client ID, the secret, "OAuth access is restricted to the original creator", the warning that the
secret cannot be viewed or downloaded after closing, and **Download JSON**. The screenshot does not show whether the link or the owner ticked the agent box. A screenshot
of that dialog shows the secret in clear: the guide must say to cover it. How to replace a leaked secret on the Clients
page is *unconfirmed* (Google's secret-rotation steps are not yet in §8).

| App | Variant | Granted scope | Refresh token | Read call | Refresh | Hosts | Tools (read / all) |
|---|---|---|---|---|---|---|---|
| Gmail | `/mcp/v1` | `gmail.readonly` | yes | `list_drafts` ok | ok, token kept | `oauth2.googleapis.com`, `gmailmcp.googleapis.com` | 7 / 30 |
| Calendar | `/mcp/v1` | `calendar.readonly` | yes | `list_events` ok | ok, token kept | `oauth2…`, `calendarmcp.googleapis.com` | 5 / 9 |
| Drive | `/mcp/v1` | `drive.readonly` | yes | `list_recent_files` ok (17,860 chars) | ok, token kept | `oauth2…`, `drivemcp.googleapis.com` | 9 / 15 |
| Sheets | `/mcp/v1` | `spreadsheets.readonly` | yes | skipped: both read tools have required arguments | ok, token kept | `oauth2…`, `sheetsmcp.googleapis.com` | 2 / 9 |

All four: `iss` = `https://accounts.google.com` in the redirect, `expires_in` 3599, no refusals, so the four MCP services
were on and a personal account works. `/mcp/v1self` is not needed. Calendar works with
`calendar.readonly`.

**Read tools as Google labels them** (the presets' `readTools` start from these):
- Gmail: `search_threads`, `get_thread`, `get_message`, `list_labels`, `list_drafts`, `get_draft`, `list_filters`.
  Proposed default: all but `list_filters` (it shows the owner's mail rules and no everyday ask needs it).
- Calendar: `list_events`, `get_event`, `list_calendars`, `search_events`, `suggest_time` (requires attendee
  emails and a time range).
- Drive: `search_files`, `list_recent_files`, `get_file_metadata`, `read_file_content`, `download_file_content`,
  `get_file_permissions`, `list_file_revisions`, `list_shared_drives`, `get_shared_drive_metadata`.
- Sheets: `get_spreadsheet`, `get_values`.

**What it changes:**
- **Sheets cannot find a spreadsheet by itself:** both read tools require `spreadsheetId` (`get_values` also a
  `range`), and there is no list or search tool. A bot finds sheets through Drive's `search_files`, or the user pastes the sheet's link. The Sheets skill
  (slice D) says so, and the Sheets app page suggests connecting Drive too.
- **Drive answers can be large** (17,860 characters for one `list_recent_files`). The code-mode boundary and output
  limits apply unchanged; the Drive skill asks for narrow searches.
- **Write tools exist for every app** (Gmail 23, Calendar 4, Drive 6, Sheets 7) and stay off (D4). Confirmed on
  2026-12-06 that Google's Gmail MCP server refuses `create_draft` on a `gmail.readonly` token.

### Real-account check (2026-12-06)

Run through the shipped UI on `https://admins-macbook-pro.taila980b7.ts.net/` (details in `docs/google-real-check.md`):
- **Setup & doctor:** Downloaded `{"web": ...}` JSON imported cleanly; all 4 apps connected; **Test connection** and
  `node scripts/google-doctor.ts` passed 6/6 `ok`.
- **Live reads (bot Scout, zero approval cards):** Gmail `list_labels` (25 labels), Calendar `list_events`, Drive
  `search_files` (found a Google Spreadsheet), and Sheets `get_spreadsheet` (on that ID) all succeeded.
- **Write-refusal check (Gmail `create_draft`):** Approval card gated the call; after **Allow once**, no draft was
  created and pi-bot reported `ERROR: the app-gmail connector needs you to sign in again` (flipping Gmail's Connect apps
  status to reconnect while Calendar/Drive/Sheets remained connected). Switched `create_draft` back to **Blocked**.
  Steps 5 (1h expiry), 8 (disable service), and 9–10 (remove/disconnect) were not run to preserve the live setup.
