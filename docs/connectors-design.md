# Per-bot tools and MCP connectors (M10 groundwork) — design

Status: **done** (slices 1–5b, 2026-11-20). Slices 1–4 are **done** (2026-11-20: the pin, then the adapter, code mode and the
gate against a local fake server, then the vault and per-account auth, then the owner's HTTP API against a real local MCP
server over real HTTP; `@earendil-works/pi-mcp` 1.5.2 added, exact). Slice 5 is the UI: **5a** (the Connect apps dialog
over that API) and **5b** (the per-bot tool toggles, and the `kind: "tool"` approval card's own words) are **done**. What slice 4 could NOT verify on
this machine (a live model driving the connector, Google's hosted MCP, OAuth) is listed under "What slice 4 did not
verify" below.
Sources: an advisor review, a map of pi-bot's tool code, and Pi's own docs
(`pi-coding-agent/docs/{extensions,mcp,codemode,sdk}.md`).

## Facts that shape it

- pi-bot is built on **pi-durable**, not on the pi-coding-agent SDK. Pi's extension API (`ExtensionAPI`, `registerTool`,
  `DefaultResourceLoader`, `createMcpExtension`) belongs to the other host and does not apply. pi-durable's own
  `Extension` (`{name, tools, sections, hooks, wraps, tasks}`), `defineTool`, `beforeTool`, `configure()` and
  `createCodemodeExtension` do. What carries over from Pi is the *design*: codemode as the one visible tool, MCP tools only
  callable from scripts, per-server exposure, nested calls passing through the same hooks.
- Today **every bot gets the same global registry** (`src/core/harness.ts:205-246`). Per-bot knobs are only `allowHosts`,
  avatar, pins, hidden (`src/core/bots.ts:93-125`).
- Approvals wrap **`bash`** and read the VM launcher's egress log (`src/core/approvals.ts:307-327`). An MCP tool calling
  HTTP from the host process never touches that, so MCP needs its own gate (D1–D4).
- `@earendil-works/pi-mcp` is **not** in pi-bot's `node_modules`; `pi-codemode` is (a pi-durable dependency).

## Decisions

**A. Where the settings live.** Whole extension bundles per conversation through pi-durable's `AgentState.extensions`
(`configure(tx, conversationId, {extensions: {add, remove}})`), not a new tool list in the bot record.
- Pin `HarnessSettings.extensions` to today's baseline so that a newly installed MCP/codemode extension does **not**
  reach every bot. Existing bots then need no migration and offer exactly the tools they offer now.
- The bot record gets only what the UI needs, additive like `pins`/`avatar`: `connectors?: { server, account?, tools: Record<tool,
  "read" | "allow" | "review" | "write" | "off"> }[]` (absent = none; `account` absent = `"default"`, an id only — the
  secret is in the vault, decision C).
- Apply the conversation config in the same commit to the bot's conversation **and every room conversation** it joins
  (copy `setBotModel`, `src/core/bots.ts:905-915`). Slice 2: `setBotConnectors` (bots.ts) also applies it to a room
  conversation **created later** (`ensureRoomConversation`), so a room the bot joins after the connector was enabled still
  gets it.
- Granularity: one extension per (bot, server); per-tool `tools: {remove}` only for tools set to "off". Slice 2 named it
  `mcp__<server>@<bot>` (a namespace plus the bot) for the reason in "Slices" 2 below — **per bot, not per server**, which
  corrects this decision as first written. That one extension also carries the gate hook, so the tools cannot be selected
  without it (same section, and MINOR 4 of the review).

**B. Reuse.** Adopt `createCodemodeExtension` from pi-durable as is (QuickJS worker on the host; scripts can only call
tools). Adopt `pi-mcp` as a **client library** only (`McpClient`, `StreamableHttpTransport` with a pluggable `fetch` and
`authProvider`, `ToolAnnotations`, `createMcpToolName`) and write a small adapter that turns MCP tools into `defineTool`s
with `callers: ["tools"]`. Do not adopt Pi's MCP extension or loader.

**C. Topology.**
- Remote (streamable HTTP) MCP clients run **in the pi-bot host process**. The token comes from the vault through
  `authProvider`; neither the VM nor the model ever sees it. The client's `fetch` is a gated fetch (bot allowlist plus
  D-gate), replacing what the VM launcher enforces for `bash`. Slice 3 built both: a **gated fetch** that reaches only the
  server's own origin, refuses any redirect instead of following it, and requires https off this machine; and an
  `authProvider` (`bearer`) or a per-request api-key header that reads the vault **on every request** (so rotation needs no
  restart). OAuth is a documented seam: pi-mcp ships an OAuth client, but wiring it needs a browser flow, a token store per
  (server, account) and the slice-5 form; until then a 401 is a fail-closed "needs credential".
- Custom **stdio** servers are out of the first milestone. Later: inside the bot's VM over `PipeTransport`, secrets as
  gondolin placeholders, never plain environment variables.
- Exposure: **codemode only**, one namespace per server (PLAN.md:203, "no one tool per endpoint"; keeps the prompt cache
  stable). Not direct. Deferred only if a small model cannot use codemode.

**D. Governance.**
1. A `beforeTool` hook in a `pibot-connectors` extension gates MCP calls (hooks also run for nested codemode calls via
   `ToolHookCall.parent`; a `wrapTool` might not).
2. Classification comes from the owner's per-tool setting. The server's `readOnlyHint` only pre-fills it and is untrusted;
   unknown, `destructiveHint` and `openWorldHint` tools default to "write".
3. A write call is blocked with a reason and raises a card like bash egress: one-shot grant on (bot, server, tool, hash of
   the arguments), 30-minute expiry, the arguments shown as plain text — every top-level key, each value cut to 300
   characters with an explicit "(N more characters)" marker, so no key can hide behind another. Built in slice 2 as
   `connector-grants.ts`:
   `<dataDir>/state/egress/<bot>/tool-grants.json`, deliberately a SEPARATE file from the egress launcher's
   `grants.json`, so an egress grant can never satisfy a tool call or the other way round (different matchers, different
   effects). The card is the same doc family (`Approval.kind: "tool"`, `host` = the server, `method` = the tool,
   `pathPreview` = the arguments, plus `argsHash`), so the existing pending list, decision log and expiry sweep carry it.
   PR2 projects the card at the shared web DTO: it reuses the catalog's app/action words and only reads the stored
   preview, not the raw call. Known safe titles and explicit destinations lead. Chat and Needs you show the technical
   identifiers and any existing redaction notice on demand, but do not send argument JSON to these cards.
   The stored preview, hash, audit record and grant/retry path are unchanged.
4. Fail closed: no record, unknown tool, vault miss, hook error, arguments the gate cannot hash or show, or a tool list
   that changed since the owner approved it.
5. Read tools `replay: "safe"`; `allow`, `review`, and `write` tools keep the default `unsafe`. `callReadTool` / poll
   triggers accept only `"read"`.
6. **Per-tool Auto-review (`"review"`):** opt-in per tool (never default, refused as a new mode on read-only presets,
   and tightened to `"write"` on template import). `allow-all` never bypasses `"review"`; a consumed human one-shot
   grant still runs without re-judging. Non-describable arguments are refused without raising a card. Before calling
   `rule-judge.ts` (with `ask` + `allow` rules and no `allow` verdict caching), `gateHookFor` serializes review
   evaluation per `(bot, server, tool)` and fails closed to a normal approval card on any hit in order: global `ask`
   mode; non-1:1-chat origin (`isDirectChat` allowlist requiring attached harness, live run, non-empty inputs, no
   job/routine match, and all inputs resolving to user entries); empty `allowRules` (0 model calls); args JSON > 16 KB;
   `argsLookLikeSecret` (secret values redacted from the resulting card preview); in-memory burst cap of 3 auto-approved
   calls per `(bot, server, tool)` per 10-minute sliding window (resets on process restart); or hardened `hasRuleClaim`
   (NFKC, `\p{Cf}` stripped, bidi override/isolate chars treated as claims). An `ask` match, `none`, or judge failure
   raises a normal card; an `allow` match writes a durable audit record (`status: "auto-allowed"`,
   `decidedBy: "auto-review"`, matched rule, tool/server, args preview/hash, timestamps) to `ApprovalDoc` (no chat card,
   no push/onRaised, absent from pending, visible in per-bot History) and runs the call.
7. Residual risks, stated not solved: untrusted tool results (prompt injection) can steer a later write — D3 protects the
   write; data can leave through GET query strings to allowlisted hosts (already a known limit, `docs/m3-design.md:62-65`);
   a codemode script can also call `bash` and `ask_bot`, whose own gates still apply — **checked in slice 2**
   (`test/connectors.test.ts`, "bash and ask_bot called from a script still go through their own gates"): both are hooked,
   both keep their own gate. Slice 3 adds two more, stated not solved: the vault is one 0600 JSON file, not an encrypted
   keychain (anything running as the owner can read it, as with `~/.pi/agent/auth.json` today), and redaction matches the
   account's exact current secret, so a server that reformats or partially echoes the credential is not caught.
   Per-tool `"review"` adds semantic persuasion of the judge model (mitigated by opt-in per tool, rule-only matching,
   pre-judge guards, no caching of `allow` verdicts, `ask` precedence, and durable History audit).

## Slices (each testable alone)

1. **Pin the baseline** (no dependency). `HarnessSettings.extensions` = today's list; test that every existing bot's offered
   tools are byte-identical before and after, including room conversations.
2. **Adapter + codemode against a local fake MCP server** with one read tool and one write tool (needs `pi-mcp`: ask).
   Proofs: a read works only for the bot it is enabled for; a nested write call is blocked and raises a card; Allow then
   retry consumes the grant; a throwing hook blocks; `beforeTool` fires for a nested call (`call.parent` set); a tool whose
   `callers` is only `["tools"]` is absent from `agent.tools` but present in `agent.callable`.
   **Done** (2026-11-20): `src/core/connectors.ts` (adapter + gate), `connectors-store.ts` (the record, the naming and the
   collision rules), `connector-grants.ts` (the one-shot tool grants), `setBotConnectors` in `bots.ts`, and
   `test/connectors.test.ts` over `test/helpers/fake-mcp-server.ts`. Facts worth keeping (review of 2026-11-20 folded in):
   - `beforeTool` does fire for a nested call, with `call.parent` set, and a hook that throws blocks the call: D1 holds as
     written, no workaround was needed.
   - **Names are per bot.** The extension is `mcp__<server>@<bot>`, although the code mode namespace stays `mcp__<server>`.
     The replay policy of a tool follows the owner's setting for one bot (D5), so two bots that allow the same server with
     different settings need different tool objects, and `registry.install` replaces by name. (This corrects the guess in
     "Decisions A" that one extension per server would do.)
   - **The gate is not an extension of its own.** It is a `beforeTool` hook ON each per-bot connector extension
     (`build` in connectors.ts), so a conversation that selects the tools selects the gate with them and there is no name
     it could select that offers a tool without the gate. One hook function, parameterised by the server's name prefix, so
     a bot with two connectors runs exactly one gate pass per call (two passes would consume the grant on the first and
     raise a second card on the second).
   - `codemode` is installed with `registry.install`, NOT through the harness's `install()` helper: that helper also appends
     to the pinned baseline, which would have offered a new tool to every existing bot (slice 1's pin).
   - **Tool grants live in their own file**, `<dataDir>/state/egress/<bot>/tool-grants.json`, beside the egress launcher's
     `grants.json` (see D3). Two matchers, two files; neither can satisfy the other.
   - The approval card shows **every top-level argument key**, each value cut to 300 characters with an explicit
     "(N more characters)" marker. A cut of the whole JSON block could hide a key (`to`) behind a long one (`body`) and let
     the user approve an unseen recipient.
   - The gate **dedupes and caps** like the egress `raise`: a pending card with the same bot, server, tool and argument hash
     is not raised again (a script looping 50 identical writes leaves one card), and past `MAX_CARDS_PER_CALL` pending tool
     cards the model is told to wait instead of burying the user.
   - **Names that would collide are refused** (`validateConnectorList`): two entries for one server; two tools that
     `createMcpToolName` maps to one name (`send-mail`/`send_mail`, `a__b+c`/`a+b__c`); two servers that share a code mode
     namespace (`-` becomes `_`). And `callTarget` answers with the STRICTEST mode when an older or hand-edited record does
     hold two entries for one name, never the first one it sees.
   - A code mode script's `bash` and `ask_bot` calls keep their own gates: the `bash` wrapper still raises the egress card
     for what the launcher logged, and `ask_bot`'s own rules still refuse, both for nested calls (verified in the test).
   - Fail closed covers cases the gate alone cannot see, all proven in the test: deleting a bot uninstalls its extensions
     (`deleteLocked`); a server whose tool list drifted from the record offers nothing, because an extension is built from
     the record AND the live list; arguments whose canonical JSON cannot be walked are refused with "too complex to show on
     an approval card" rather than approved unseen. That last guard is **unreachable through the current stack** — SQLite's
     `json_valid` rejects a record nested deeper than ~1000 levels before any hook runs (measured: depth 950 passes, 1000
     fails, while `argsHash` only overflows at 2500) — but it is kept and unit-tested, because the limit is the storage's,
     not the gate's.
   - `setBotConnectors` runs under `withBotLock` (the lock deletion takes), installs before its commit, and on a failed
     connect or commit rebuilds the previous list and uninstalls what the attempt added; a server's `McpClient` is closed
     once no bot's extension uses it any more.
   - **One connection per server, not per bot.** `connections` in connectors.ts is keyed by the server name, and the tool
     list is read once at connect and kept until the client closes (a restart, or the last bot dropping it). Slice 3 has to
     revisit both: a per-bot `authProvider`/token and a per-bot account cannot share one client, and a server whose tool
     list changes is only re-read on reconnect. Neither is a security problem in slice 2 (no auth is configured at all),
     but both must be settled before a real server is connected. **Settled in slice 3** for the first: connections are
     keyed `server@account`. The second is left as stated (a restart or `refresh` re-reads the list).
   - `@earendil-works/pi-codemode` is imported directly for `CodemodeSandbox` (the sandbox `createCodemodeExtension`
     requires) although `package.json` still names only `pi-mcp`: pi-durable declares it at the identical version. If that
     transitive dependency ever moves, this import is the line to fix — or the moment to pin the package properly.
3. **Vault entry + `authProvider`.** Proof: the secret appears in no transcript, tool output, `pi.agent` state or egress log.
   **Done** (2026-11-20): `src/core/connector-vault.ts` (the vault), `src/core/connector-auth.ts` (`authProvider` + gated
   fetch), `ConnectorRecord.account` (connectors-store.ts), per-account connections and `status`/`refresh` (connectors.ts),
   `setBotConnectors` saving an entry whose account has no credential, and the slice-3 tests in `test/connectors.test.ts`.
   **Review pass, same day:** five majors and five minors fixed, each with a test that fails without the fix — full-output
   redaction (MAJOR 1), redaction on every thrown path (MAJOR 2), vault trim/refusal (MAJOR 3), serialised vault mutation
   (MAJOR 4), synchronously registered connects (MAJOR 5); a 401 now takes the needs-credential path, `refresh` locks per
   bot and no longer swallows a registry failure, statuses are dropped with the connector, and `catalog` no longer owns a
   client it opened.
   Facts worth keeping:
   - **There was no vault to reuse, and the pi CLI's own credential file is the wrong place.** pi-bot stored no secret for
     anything but models; its one secret today is the web-auth key (`src/web/auth.ts`, its own 0600 file). `pi-env`'s
     "secrets" are gondolin HTTP placeholders for the VM (`createHttpHooks`), which is the right tool for a *guest*
     process and the wrong one for a token the host sends: the host would have to hold the value anyway and the guest would
     get a placeholder nobody needs. So the vault is `credentials.ts`'s existing pi-CLI credential format
     (`fileCredentialStore`: atomic 0600 writes, a broken file throws) in a pi-bot-owned file,
     `<dataDir>/state/vault.json`, keyed `connector:<server>:<account>`. It is NOT `~/.pi/agent/auth.json`: the pi CLI
     rewrites that file on login and pi-bot reads it by provider id, so a connector key there is both noise to
     `models.getAvailable` and one login away from being dropped.
   - **Key = server + account from the start** (Grok Bot reference: appId + accountId). `ConnectorRecord.account` is an id
     (absent = `"default"`, validated by `isValidAccount`), matched by `connectorVaultKey`, so a second account needs no
     migration and no record schema change beyond the optional field.
   - **Connections are per (server, account).** That is the reviewer's Note 1: two bots on different accounts of one server
     share neither client nor token (`test/connectors.test.ts` (c)), while two bots on the SAME account still share one
     connection. The extension name is still `mcp__<server>@<bot>` (it carries no account), so `installFor` drops the
     previous extension on a failed build and `countInstalled` releases the other account's connection on a successful
     switch — otherwise a bot moved to a new account would keep the old account's tools and token.
   - **The in-flight connect promise is registered synchronously** (review MAJOR 5): the vault read lives inside the
     attempt, so two callers in one tick share one handshake instead of opening two clients (the first of which would be
     lost). `catalog` reads that connection but does not own it: when the last concurrent listing finishes and no bot uses
     it, the client is closed, so browsing a server in a settings screen leaves nothing open.
   - **The secret is read per request, not per connection.** `authProvider.token()` and the api-key header both call
     `vault.read` each time, so a rotation is what the next call carries with no restart and no reconnect ((f)). The one
     place pi-mcp caches a token is the closing DELETE, which uses the last request's (documented in its own code).
   - **The vault trims, and refuses what a header cannot carry** (`normalizeSecret`, review MAJOR 3): the stored value is
     `value.trim()`, a value with whitespace or a control character inside it is refused before anything is written, and
     a value `Headers.set` rejects is refused with pi-bot's own message (its error quotes the value). Reads normalize too,
     so a hand-edited or older file holding an unusable value reports `error` instead of failing later in the transport.
   - **Vault writes and removals are serialised** in `createConnectorVault` (one promise chain; `credentials.ts` is
     unchanged, review MAJOR 4): `modify`/`delete` are each a read-modify-write of the whole file, so three concurrent
     writes for three accounts used to leave two, and a write racing a remove could resurrect the removed secret. Reads are
     not serialised — the store renames atomically.
   - **Redaction is needed, and it is not hypothetical.** A server that echoes the credential it was just sent would
     otherwise put it into the tool result (and so the transcript, the SQLite file and the next model request).
     **Where it runs (review fixes, 2026-11-20):**
     - On the FINAL model-visible output, not on the source fields: `redactResult` covers a text block, an embedded
       resource's `text` and `uri`, a resource link's `name`/`uri`/`title`/`description`, a binary resource's `uri`, and
       `structuredContent` (keys and values, which `toLlmContent` turns into JSON text when the result has no content
       blocks), and `mcpTool` then redacts every text block of `toLlmContent`'s output again, so a placeholder that
       `toLlmContent` synthesises from a URI is covered too. Before the fix only plain text blocks were redacted, and
       three shapes leaked: a resource link, a binary resource's placeholder, and structured-only results.
     - The image case is stated, not solved: an image's `data` is base64, the model reads it as bytes, and no text search
       covers it. A server that re-encodes the credential into an image would not be caught. (A redactor cannot fix that;
       only refusing images would.)
     - On every thrown path, not only in a status: `connect`, `catalog` and `installFor` rethrow `new Error(redactedText)`,
       and `setBotConnectors`'s rollback log line goes through `Connectors.redactError`. A server whose 403 body quotes the
       `Authorization` header it was sent therefore leaks it nowhere (`(MAJOR 2)` test: thrown message, stderr, status).
     - **Two exclusions, deliberate and stated:** a server's static `headers` (`ConnectorServerConfig.headers`) are
       configuration, not vault entries — they are sent as they are, they are NOT redacted, and they must never hold a
       secret; and redaction only covers the secret the vault holds AT THE TIME OF THE CALL, so a result that carries a
       PREVIOUS (rotated) secret is not matched. The (b) test proves the current-secret case with a recursive grep of the
       data dir plus stderr; reverting the redaction makes it fail (`pibot.sqlite-wal` holds the sentinel).
   - **Gated fetch = one origin, no redirects, https off-loopback only.** `createGatedFetch` compares `URL.origin` to the
     configured server's, sets `redirect: "manual"` and turns a 3xx into a refusal naming the origin it was sent to
     (never the full URL: a query string can carry data). A connector URL with userinfo or a non-loopback `http` origin is
     refused at connect (`connectorOrigin`), before any request. The test's redirect target is a second local server and
     the test asserts it received zero requests.
   - **A missing or refused credential is fail-closed with a status, not a failed change.** `connect` reads the vault
     first and throws `ConnectorNeedsCredentialError` BEFORE opening a client, so no handshake is sent without a
     credential; `setBotConnectors` saves the entry anyway (the owner's intent) and `connectors.status(slug)` reports
     `needs-credential` for the UI. A server that cannot be REACHED still fails the whole change, as in slice 2.
     A server that REFUSES the stored credential (`McpAuthRequiredError`, a 401) takes the same path since the review:
     record saved, no tools, `needs-credential` — it is the vault form's job to fix it, not the owner's to retry a change.
     `connectors.refresh(server, account)` rebuilds the affected bots after a vault write (each under `withBotLock`, and a
     registry read that fails is an error, not "no bots"), so a credential added or corrected later needs no restart.
     `statuses` are forgotten with the connector: `uninstall` (which bot deletion uses too) and `refresh` both drop them.
   - **OAuth is a seam, not a feature.** pi-mcp 1.5.2 does ship `createMcpAuthProvider` + `startMcpSignIn` (loopback
     callback, dynamic client registration, a refresh lock in a token store). Wiring it needs the browser flow, a token
     store per (server, account) and a UI to start it, i.e. slice 5; until then there is no `onUnauthorized`, so a 401
     fails the call and the connector reports the refusal instead of retrying. Adding it later is one more
     `ConnectorAuth` kind.
   - `connected()` now reports `server@account` keys, and the slice-2 tests were updated to say so.
4. **The owner's API over a real HTTP MCP server, checked live.** Proof: every route does its job for the owner and for
   nobody else; a stored credential is in no response and no record; the whole owner path — add a server, store its token,
   list its tools, give them to a bot, run a script that reads, then one whose write raises a card the route allows —
   works against a standalone local MCP server over real HTTP.
   **Done** (2026-11-20): `scripts/connectors-mcp-server.ts` (the real server), `src/core/connector-servers.ts` (the owner's
   server list), `src/web/connectors-api.ts` (the routes), `addServer`/`removeServer`/`servers()` in `connectors.ts`,
   `connectors` on `PATCH /api/bots/:slug`, the `connectors` field of the bot DTO, the API tests (`test/web/connectors-api.test.ts`,
   `test/web/connectors-integration.test.ts`, `test/connector-servers.test.ts`) and `scripts/connectors-live.ts` (the live
   check, run by hand).

   | Route | Body / query | Answer | Refusals |
   | --- | --- | --- | --- |
   | `GET /api/connectors/servers` | — | `{ servers: [{ name, origin, requiresCredential, kind, header? }], statuses: { <bot>: [{ server, account, state, detail? }] } }` | 401 |
   | `POST /api/connectors/servers` | `{ name, url, kind?: "bearer" \| "api-key", header?, allowPrivate? }` | 201 `{ server }` | 400 (name, URL, an IP-literal host without `allowPrivate: true`, unknown field, a static header, a value in `header`), 409 (the name is taken, or 50 servers exist) |
   | `DELETE /api/connectors/servers/:server` | — | 200 `{ removed }` | 404 (unknown, or an install-level server), 409 (a bot still uses it) |
   | `GET /api/connectors/servers/:server/tools` | `?account=<id>` | `{ server, account, read: [tool], write: [tool] }` | 404, 400 (account), 409 (no usable credential), 502 (unreachable: a generic sentence, the detail on stderr) |
   | `PUT /api/connectors/credentials/:server/:account` | `{ secret }` | 200 `{ server, account, stored: true }` | 404, 400 (the account, or the credential — `normalizeSecret`'s words), 409 (the server takes no credential), 500 (the vault could not be written) |
   | `DELETE /api/connectors/credentials/:server/:account` | — | 200 `{ server, account, removed: true }` | 404 (unknown server, or nothing stored) |
   | `PATCH /api/bots/:slug` | `{ connectors: [{ server, tools?, account? }] }` | 200 `{ bot }` (with `connectors` + `status`) | 400 (shape, unknown server or tool, two entries for one server), 502 (a server that cannot be reached), 404 |

   Every route is the router's: the session cookie, `Origin` = `Host` (a missing or foreign Origin is a 403, a `DELETE`
   included), `Content-Type: application/json`, and a small body cap (16 KiB for the two writes). There is one session —
   the owner's — so "owner-only" and "authenticated" are the same gate here. Facts worth keeping:
   - **Where the server list lives.** `<dataDir>/state/connector-servers.json`, `{ servers: [...] }`, 0600, written through
     a rename (`connector-servers.ts`), so `add`/`remove` survive a restart and nothing in the harness's own storage
     changed shape. The file holds WHAT a server is — name, URL, `kind`, the api-key header's NAME — and never a secret and
     never a header VALUE. An entry that a hand edit broke is reported on stderr and skipped, so one bad line does not keep
     the harness from opening; a file that is not JSON at all throws (it is never read as "no servers", which would silently
     drop the owner's connectors).
   - **`parseServerEntry` is strict where a secret could hide**: no `headers` object (a client that sent one hears that a
     static header is not stored, rather than having it silently dropped), no userinfo in the URL, no query string, no
     fragment, and an api-key header NAME must be a header token and must not be one the transport owns
     (`authorization`, `host`, `content-type`, `cookie`, `mcp-session-id`…; `Authorization` is refused with "use kind
     bearer instead"). https everywhere except loopback, decided by the same `connectorOrigin` the client uses, so a server
     cannot be added that the connection would then refuse.
   - **`addServer`/`removeServer` are on `Connectors`, not the routes.** The code mode extension's namespaces are read from
     one list the object mutates, so a server added at run time is a namespace for the next script with no restart, and no
     route can add a server that code mode does not know.
   - **Removing a server removes its secrets** (`vault.removeServer`, new in the vault): a server of the same name added
     later at another address must not inherit the old key. It refuses (409) while a bot still names it, so a removal
     cannot leave a record pointing at nothing.
   - **The bot DTO carries the connectors and their state** — `{ server, account, tools, status: "ready" |
     "needs-credential" | "unavailable", detail? }` — and never the secret: the record holds only the account id. A
     connector whose status was never reported reads `unavailable`, which is the fail-closed reading of "no tools".
   - **`PATCH { connectors }` is the same call a settings screen makes**, and it checks what a settings screen could get
     wrong: the `ConnectorRecord` shape, a known server, a known tool (the server is asked, unless the account has no
     credential — then the entry is saved as the owner's intent and the status says what it needs), no two entries for one
     server, no two tools that would become one name (`validateConnectorList`). The list REPLACES, `[]` turns everything
     off, and it may ride with another field (`{ name, connectors }`).
   - **A credential write rebuilds the connectors that use it** (`connectors.refresh(server, account)`), so the status the
     next `GET` reports is the one after the change: a connector that had no client when it was saved becomes callable
     without a restart, and a rotated or removed secret is what the next request carries (or refuses).
   - **Tool cards already worked; the routes carry them as they were.** `GET /api/approvals` and `GET
     /api/bots/:slug/approvals` return a `kind: "tool"` card with `host` = the server, `method` = the tool and
     `pathPreview` = the arguments as plain text (every top-level key, each value cut to 300 characters); the decision route
     is unchanged and Allow/Deny work for them, proven end to end in `test/web/connectors-integration.test.ts` (Allow writes
     exactly once, Deny writes nothing). Slice 5 gives that card its own words in the UI
     (`web/src/ApprovalCard.tsx` still says "Method / Website / Path"); the wire needs no change for it.
   - **Review fixes (same day, uncommitted slice 4).** Each has a test that fails without it:
     - **M1, SSRF.** `parseServerEntry` (not `connectorOrigin`: the existing loopback tests and the local server keep
       working) refuses any URL whose host is an IP LITERAL unless the body carries `allowPrivate: true`, which is then
       recorded on the entry, so the owner's acceptance is visible in the file rather than implied by a request. 10/8,
       172.16/12, 192.168/16, 127/8, 169.254/16 (cloud metadata), 100.64/10, 0.0.0.0, ::1, fc00::/7, fe80::/10 and the
       IPv4-mapped forms are all literals, and a public literal is one too: the rule is "the owner says so", not "the
       parser guesses intent". **DNS is not pinned**: a hostname is accepted as typed and resolved at connect time, so a
       name that resolves to a private address (or is rebound to one between the check and the request) is NOT caught.
       The owner is trusted with the network — this is a single-owner install and the same person can run curl — so the
       check stops an injected body, not a determined owner.
     - **M1, echo.** A server that fails `GET .../tools` is a GENERIC 502 to the client ("`<server>` did not answer", no
       remote status, no body): a server's error page can quote the request it was sent, and that text would otherwise
       travel to a browser. The redacted detail goes to stderr only, where the owner's log already is.
     - **M2, half-applied PATCH.** `PATCH /api/bots/:slug` now checks `connectors` (shape, known server, known tool via the
       catalog) BEFORE it commits any other field, and writes the connector list last: a bad list leaves the name and the
       pins as they were (`prepareBotConnectors`, then `applyBotConnectors`).
     - **m1, a credential racing a PATCH.** `Connectors.exclusive(task)` is one queue; `addServer`, `removeServer`, the
       PATCH's connector write and a credential PUT/DELETE with its `refresh` all run inside it. A credential stored while
       a PATCH was installing is therefore seen by the refresh that follows the commit (or by the PATCH's own install), so
       a connector cannot be left with a credential and no tools until a restart.
     - **m2, removal racing a PATCH.** A removal checks its users, then wipes the vault, then CHECKS AGAIN; if a bot
       started naming the server in the window, the server's file entry is written back and the removal is refused, so the
       record never points at a server nobody can re-add with its old secrets. A PATCH naming a removed server is a 400
       (`unknown server`) from the check that now runs first.
     - **m3, 500 vs 400.** A refused credential VALUE is the owner's 400 (`ConnectorSecretError`, with the vault's own
       sentence); any other vault failure is a 500 with a generic sentence and the detail on stderr.
     - **m4, a cap.** At most `MAX_CONNECTOR_SERVERS` (50) owner servers: the 51st is a 409 and nothing is written.
     - **m6, the example server.** `scripts/connectors-mcp-server.ts` answers only a loopback `Host`, refuses any request
       that carries an `Origin` (a browser, i.e. a cross-site POST), compares its bearer token in constant time, and caps
       a request body at 256 KiB (413 by declared length and by actual size).
   - **The real server** (`scripts/connectors-mcp-server.ts`) is a separate process on purpose, bound to 127.0.0.1 behind an
     optional bearer token: reads over `docs/` (`list_docs`, `read_doc`, `search_docs`) and one write (`append_note`, into a
     notes directory given by `--notes`, never into `docs/`). It writes its URL to `--url-file` once listening, which is
     how the test and the live script wait for the port without parsing stdout, and it never prints its token. It is the
     same wire a hosted server would use: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, plain JSON
     responses, and a `DELETE` session teardown.
   - **The integration test runs it as a child process** (`test/web/connectors-integration.test.ts`) and drives everything
     through the HTTP API — no core call shortcuts the routes — with the faux provider as the model. The live script
     (`scripts/connectors-live.ts`) does the same by hand against a real web server and a real harness, prints every check,
     and is not part of `npm test`.
5. **Connect apps UI**: an approval, a vault form (secrets never reach the model), per-tool toggles.
   **5a done** (2026-11-20): the Connect apps dialog is real. `web/src/ConnectApps.tsx` (the views),
   `web/src/connectors.ts` (its pure rules), the five slice-4 calls on `api.ts`, the dialog's CSS in `web/app.css`, the SSR
   tests in `test/web/connect-apps.test.ts` and the real-Chrome script `scripts/connect-apps-browser.ts`. What a screen
   shows, and why:
   - **List**: sticky search box + Close bar at the top (initial focus starts on Close, the existing dialog contract;
     the Bot templates link is deferred until the official pi-bot website hosts templates, and the bar keeps room on its
     right for it); below it (scrolling away), "Connect apps" and the
     `N connected ›` button (up to 3 connected apps' icons in a stack — catalog logos first, then globe — then the count),
     catalog app rows (own logo, name, state — kept screen-reader-only when plain Connected / Not connected — and
     Connect / Reconnect / Disconnect), one row per configured server (`name`, `origin`, state — kept screen-reader-only
     when Connected) with **Connect** where a key is what is missing and **Manage** otherwise, then "Add your own app".
     Empty: "No apps yet. Add your own app below…". The sidebar's **Connect apps** pill shows `"Connect apps"` followed
     by the same stack of up to 3 connected icons (on hover or keyboard focus, the pill's stacked icons fan out slightly with a short transform-only transition, disabled under `prefers-reduced-motion: reduce`, leaving the pill width and text untouched); on startup `App` reads `presets` + `statuses` from `GET /api/connectors/servers`
     (no per-server MCP probes on page load) and merges any remembered `server:<name>` keys from `localStorage` (`pibot.connected-servers`,
     names only — no URLs, accounts, or secrets) that are still present in the returned `servers` list (dropping removed ones),
     before dialog lifts replace it and sign-out clears it.
   - **Manage** (`‹ Connect apps`, "Manage plugins and skills"): the **Installed** list — connected catalog apps first
     (`preset.connected`, own logo, name, and any problem state via `presetView`), then hand-added servers (`ServerRow`
     with `card`, globe, name, "Added by you"). Each card drops the `.ghost` button pill and instead shows its state
     text visibly on the right (green "Connected" when connected, or the current warning/error words when not). The app
     name is a `<button type="button">` (`aria-label` `<name>, <state>`) whose `::after` covers the entire card
     (`position: relative` on `li`, `inset: 0`, `border-radius: 10px`, `cursor: pointer`, keyboard `:focus-visible`
     outline on `::after`) so the whole card is one tab stop and click target opening the app's page or server detail.
     "Nothing installed yet." only when both are empty.
     Installed cards are laid out in two columns on desktop and fall back to one column in a narrow dialog or on a phone.
     Grok Bot's **Private skills** section is **deferred**: pi-bot has no skills, so it is not drawn (not drawn empty)
     and nothing links to it. A row whose *local permission* is missing would say **Open settings** instead
     (`rowButton(state, permissionMissing)`), which is Grok Bot's Mac-app case: pi-bot has no local apps, so nothing
     sets it yet — the rule is tested and the list needs no rewrite when "This Mac" lands.
   - **Detail** (`‹ Connect apps`, the server's name): name, origin, state; **Accounts** (the default account, "Add
     another account" = another account id, each with its own vault key); the **key** form (a `type="password"` field that
     is never prefilled, Save, Remove once one is stored, and the sentence that the key is kept on this computer and never
     shown to bots); the **tools**, grouped Reads / Writes with the server's own title and description, read-only here
     (**the per-bot toggles are slice 5b**); and **Remove this app…** behind a confirm.
   - **Which state a row shows, and where it comes from.** The dialog asks each server for its tools
     (`GET .../servers/:server/tools`, per account) instead of reading `statuses` from `GET /api/connectors/servers`:
     `statuses` is per bot, so a server no bot uses has no status at all, and Grok Bot's "Connected" means "this app
     answers", not "some bot has it on". The four states are `checking`, `connected`, `needs-credential` (a 409: no
     usable key, or the server refused the one it has) and `unavailable` (anything else, including a 502). The
     `statuses` of the route are therefore still unread by any screen — slice 5b's per-bot toggles are where they belong.
   - **The two forms are reducers (`web/src/connectors.ts`), so the rules are testable without a DOM.** A submit with an
     empty name or address is a sentence under that field and no request. `askPrivate` — the tick that accepts an
     IP-literal address, with its warning — is turned on by **nothing but** the IP-literal refusal (matched on the
     server's own sentence, `ipLiteralRefused`), so it cannot appear before the owner has been told why. `allowPrivate`
     starts unticked: the owner says so themselves.
   - **The secret never survives in the client.** `credentialReducer`'s `save` empties the field at the press and `saved`
     reports "Stored" with `secret: ""`, so the value is in the component's state only while someone is typing and only
     as the input's own value; the only copy handed on is the argument to `PUT`. A refusal does not keep it for a retry.
     The tests assert the rendered DOM, the state after save and the whole dialog's `outerHTML` hold no sentinel, and the
     real-Chrome script asserts the same in a live browser. **"Stored" is only ever claimed from a save made in this
     dialog**: no route reports whether a key exists (by design), so any other claim would be a guess.
   - **A server's text is text.** `Tool` / `shownToolName` put a title and a description into text children (React
     escapes them) and never into markup or a link; the test feeds `<img onerror>` and `<a href>` in a title and a
     description and asserts no element and no `href` is built. A server's *name* is text too, in a row and in a detail.
   - **Accessibility and the phone.** `Modal.tsx` carries the native dialog (focus containment, Esc, the inert page, the
     focus back to the opener), the first control is focused on open and a back arrow returns the focus to the row it came
     from; errors are the existing `Alert`. At 375px the dialog is full width, every control in it is 44px tall (the tick
     keeps its own size, its label is the target) and neither the dialog nor the page scrolls sideways — measured in the
     Chrome script, not assumed. No emoji.
   - **Search is a screen of its own** (Grok Bot's own search: the box moves into the header with a Clear button at its
     right end, over a "Results" heading and a two-column grid of rows). Ours filters only the servers the owner added —
     there is no marketplace behind it, and no "Team" chip — so the empty state says exactly that ("Only the apps you added
     are searched"), and Clear (or an emptied box, or the back arrow) returns to the list.
   - **What the real-Chrome check does, and what it showed** (`node scripts/connect-apps-browser.ts`, **59 checks, exit
     0**; run by hand against a real web server and the MCP server under `scripts/` over real HTTP): the pill opens the
     dialog on an empty list ("0 connected") with the focus on Close; "Add a custom connector" focuses its first field, the
     local server's address is refused as an IP literal, the tick and its warning appear only then, and ticking it and
     pressing Add creates the row as "Needs credential"; Connect moves the focus to the app's name and shows an **empty
     password field**, the default account as current, and the tools waiting for a key; saving the token says "Stored.",
     clears the field, leaves the secret nowhere in the dialog's DOM, turns the state "Connected" and lists the real
     server's tools (`Reads · 3 | Writes · 1`, titles as text, no link, no image); `1 connected ›` opens Manage on its own
     heading with Installed / `1 connector` / the green state and **no** Private skills, and a detail opened from there
     comes back to Manage; typing in the search box switches to the results grid (one match), an unmatched query says so,
     and Clear empties the box and returns; the remove confirm takes the focus on **Cancel**, Esc closes only the confirm,
     Cancel puts the focus back on the button that asked, and after the second Remove the list is empty (the focus falls
     back to Close, the row that opened the detail having gone), the server answers `servers: []` and the vault holds no
     token. At 1280px and 375px: no horizontal scroll on the page or the dialog, the dialog fits 375px, and the search
     field, the summary and Add a custom connector are 44px tall. Screenshots in `/tmp/pibot-connect/`. Reviewed by eye:
     they caught a real CSS bug (the private-address tick stretched across the row by the base `input { width: 100% }`),
     now fixed.
   - **Not done in 5a, stated:** OAuth sign-in (still the seam of decision C); "This Mac" local apps and their per-tool
     controls; Private skills; a server's logo (a globe mark is drawn: nothing is fetched from a server).
   - **5b done** (2026-11-20):
     - **Per-bot tool permissions (`web/src/BotConnectors.tsx`, `web/src/ToolPermissions.tsx`, `web/src/BotPage.tsx`, `web/src/connectors.ts`, `web/src/api.ts`)**:
       each bot's Settings page has a **Connected apps** card (`#connectors`) after Memory and before Safety. It reads
       configured servers and per-bot `statuses` from `GET /api/connectors/servers` plus each server's tool catalog
       (`GET /api/connectors/servers/:server/tools`), lets the owner switch each server (shown by `name` and `origin`
       as plain text) on/off per bot (pre-filling `read`/`off` from the catalog) and set group or per-tool levels
       (`Always allow` / `Auto-review` / `Needs approval` / `Blocked` — with `Auto-review` only for write-group tools
       on writable apps/custom servers — via quiet `OptionMenu` buttons under collapsible `Reads N` /
       `Writes N` groups, with 1-line clamped tool descriptions expanded on click/Enter on the tool name and one hint line underneath),
       and displays the per-bot status (`Ready` / `Needs credential` / `Unavailable` plus `detail`). Changes save via
       `PATCH /api/bots/:slug { connectors }` (list-replaces semantics); a refused PATCH shows the server's sentence in
       an `Alert` and changes nothing locally.
     - **`kind: "tool"` approval card (`web/src/ApprovalCard.tsx`, `web/src/approvals.ts`)**: uses tool-specific words
       (`Allow <bot> to use <app>?`, `It wants to run <tool>. Nothing runs until you answer.`, and `App` / `Tool` /
       `Arguments` in Details instead of `Method` / `Website` / `Path`), with Allow once / Deny unchanged and all
       server-supplied text rendered strictly as React text children (never markup or links).
     - **Verified in 5b:** pure rules and SSR tests in `test/web/connect-apps.test.ts` and `test/web/approval-card.test.ts`
       (including hostile markup/links in server titles, tool names, descriptions, and arguments staying plain text), plus
       real-Chrome end-to-end checks in `scripts/connect-apps-browser.ts` at 1280px and 375px (per-bot server/tool
       toggling, `Ready` status, reload persistence, 44px touch targets, no horizontal scroll).
     - **5b review fixes:** extracted `createBotCatalogLoader` and `toggleBotServerAndCommit` in `web/src/connectors.ts`
       and wired `web/src/BotConnectors.tsx` to dedupe in-flight `loadCatalog` requests per `server@account` (with a
       generation guard so a stale failure cannot overwrite a later success and a superseded caller awaits the winning
       attempt), treat 409 `needs-credential` as intent (`tools: {}`) without setting `catalogErrors` or showing "Try
       again", abort switching a server ON without sending `tools: {}` on 502/network failure or 401 (including 401 from
       `patchBot`, keeping the switch off and showing the failure sentence with a 44px-min-height "Try again" button),
       and guard async state updates and the per-server catalog loop against unmount (`mountedRef`). Covered by
       controlled-promise + SSR tests in `test/web/connect-apps.test.ts` and the 375px `.bot-connector-error button`
       check in `scripts/connect-apps-browser.ts`.
     - **Not verified in 5b:** live `kind: "tool"` approval card click in the browser script (tested via SSR and
       `connectors-integration.test.ts` API flow); refused-PATCH UI state in Chrome (tested via pure/controlled-promise
       unit tests).

## What slice 4 did not verify

Stated plainly, so nothing below is read as proved:

- **A real model choosing the connector calls itself: unverified on this machine.** `scripts/connectors-live.ts --model`
  runs that turn only for a model whose endpoint is `127.0.0.1`/`localhost` (the company-machine rule: no request leaves
  to a third party), and this machine's credential file has no such provider available to pi-bot's provider list — it names
  `llama.cpp`, `hive`, `factory` and `antigravity`, none of which pi-bot's builtin providers include, and every provider it
  CAN select is hosted (25 models, `anthropic` and `zai`). The script says so and prints `unverified live model check`
  with the reason; it does not fake the turn. What IS proved is the same path with a scripted model
  (`test/web/connectors-integration.test.ts`), i.e. every layer except the model's own choice of code.
- **DNS is not pinned, stated not solved** (review M1): a hostname is accepted as typed and resolved when the connection
  is made, so a name that resolves to a loopback/private address, or is rebound to one, is not caught by the IP-literal
  check. Pinning would mean resolving once and connecting to that address with the `Host` header kept — worth doing if a
  server URL ever comes from somewhere other than the owner.
- **A hosted endpoint** (Google's MCP, or any internet server): not contacted, per the same rule. Everything about a remote
  https server is exercised only as far as `connectorOrigin`'s validation and the loopback wire can stand in for it. A real
  hosted server may differ in ways this slice cannot see (a longer handshake, OAuth, `WWW-Authenticate` challenges).
- **OAuth** is still a seam (decision C): no sign-in flow, no token store per account, no refresh; a 401 is a
  `needs-credential` status. Slice 5's vault form will need it for a hosted server that wants OAuth.
- ~~**The tool card still speaks egress words in the UI**~~ — **done in slice 5b** (`web/src/ApprovalCard.tsx` now
  shows `App` / `Tool` / `Arguments` for `kind: "tool"`).
- **`tools` a server lists but the owner turned on are re-checked on every PATCH**, not continuously: a server that removes
  a tool between the PATCH and a call makes that call fail closed (the extension is built from the record AND the live
  list), but nothing tells the owner until they reload the catalog.

## Open questions

- Does Google offer a usable hosted MCP endpoint, and how does OAuth refresh work for it? If not, the "Google" connector is
  a pi-bot adapter, not MCP. **Still open**: slice 4 shipped the API and the wire against a LOCAL server, and this machine
  may not contact a third party to check a hosted endpoint. Nothing about Google is verified.
- Does a `wraps` entry apply to nested calls? Not needed (D1 relies on hooks) but worth one test.
- ~~Whether `HarnessSettings` accepts `extensions`~~ — yes (slice 1: `settings: { extensions: baseline }`).
- Slice 3 left three small questions for slice 5, and slice 4 answers the first two: the vault form writes an api-key
  header per server (the owner names the header when the server is added — `POST /api/connectors/servers { kind:
  "api-key", header }` — and the secret goes in that header), and the UI does NOT need to call `connectors.refresh`: the
  credential route does it. The third stays: whether OAuth sign-in reuses the web server's origin for its redirect URI.
- ~~Slice 4 leaves slice 5 two: which words a `kind: "tool"` card uses in the UI, and whether the servers screen shows
  `statuses` per bot or only the bot's own list~~ — the second is answered by 5a: the Connect apps dialog reads no
  `statuses` at all (each server is asked for its tools, so a server no bot uses still has a state); the first stays for
  5b, with the card itself.

## Grok Bot reference: Connect Apps and the marketplace

Sources: xAI docs (docs.x.ai/grok-bot/computer-and-apps, how-grok-bot-works, settings-and-notifications, mobile),
x.ai/bot/marketplace, x.ai/bot/guides/templates-for-grok-bot, x.ai/changelog/bot, and the owner's screenshots of the
Connect Apps dialog (2026-11-20). Items marked (inferred) are not stated by any doc.

### How Grok Bot does it
- **Protocol:** an app is an MCP server. Catalog apps are OAuth-authorized MCP servers; OAuth tokens sit on Cursor's
  connector backend and the bot calls tools without receiving them.
- **Custom connector:** "Remote HTTPS" (server URL, optional headers, OAuth client ID and secret) or "Command" (command
  plus args, a stdio server). The OAuth redirect must finish within about 10 minutes, with Reconnect on failure.
- **Scope:** apps are account-wide; every bot can use a connected app. Some apps allow several accounts.
- **Local apps ("This Mac"):** Messages, Mail, Notes, Reminders, Calendar, Location, Contacts. Not MCP as far as the
  docs say: a per-device "Execution on this computer" setting defaults to Ask every time. The owner's screenshots
  (below) show the mechanism: a native helper app, "Grok Bot Computer Use", that the user grants macOS Full Disk Access.
- **Permissions:** per-tool levels Always allow / Auto-review / Needs approval / Blocked; approval cards offer Allow
  once, Always allow, Deny. Secrets come from a vault, 1Password or a secure form and never reach the model. Teams have
  an MCP allowlist. A personal account is capped at 100 MCP servers.
- **Marketplace:** x.ai/bot/marketplace lists bot templates (not connectors) in categories From Grok Bot Team,
  Engineering, Sales, Marketing, Design, Personal, Recruiting & People, Product, Operations. A template bundles
  instructions, selected memories, skills and plugins; it excludes secrets, custom code, private memories and
  user-added MCP servers. Each bot page shows its full instruction text; "Add Bot" is a deep link. No manifest format is
  documented. The connector catalog is probably Cursor's plugin catalog (inferred).

### What the screenshots show
- **Connect Apps dialog:** a "N connected" summary, a search across apps and skills, a "Bot templates" link, category
  chips (All, Mac, Password Managers, Productivity, Communication, Design, More: Code, Data, Sales, Marketing, Finance,
  Research, Support), a "Recommended for you" block, a "This Mac" block, and "Add a custom connector" at the bottom.
  Search results are grouped into "This Mac" and "Plugins".
- **App detail page:** icon, name, one-line description, Share (copies a link) and Connect. A "Apps" list of the
  bundle's parts (e.g. tldraw: one Connector). An Information card: Capabilities, Developer, Category, Website,
  Availability (Public).
- **After connecting:** the button becomes Uninstall. An Accounts block lists accounts ("default", renamable, Connected)
  with "Add Another Account". A "Tool permissions" block groups tools by kind ("Writes 6", expandable); the group and
  each tool (Search, Exec, Get canvas state, ...) have a level dropdown, default Auto-review.
- **Local app detail (Messages):** subtitle "On this Mac · Works while it's online". An Access row "This Mac: Not
  connected". Tools with a toggle or button each: Read Texts (button "Open settings", needs the OS permission), Send
  Texts (toggle, "Grok Bot asks before each text"), Show Contact Names (toggle). Footer: "Your Mac asks you to confirm
  each one".
- **Full Disk Access (System Settings):** Grok Bot shows a floating "Drag Grok Bot Computer Use into the list above to
  allow Full Disk Access" card beside the macOS pane. So the local helper is a separate signed app that reads the
  Messages data itself; tools are enabled one by one and sends need a confirmation each time. The app works only while
  the Mac is online.

### Default tools of each Mac app (screenshots)
Every app page reads "On this Mac · Works while it's online", has an Access row ("This Mac", button Connect) and a Tools
list written as plain sentences, one per tool group, not as tool names.

| App | Tools shown |
| --- | --- |
| Messages | Read Texts (needs the OS permission, "Open settings"); Send Texts (toggle, asks before each text); Show Contact Names (toggle) |
| Mail | Find and read your email; Draft emails in Mail; Send email you approve ("Grok Bot asks before each email") |
| Notes | Find and read your notes; Save new notes and add to existing ones |
| Calendar | See your schedule and free time; Add, move, and remove events |
| Reminders | See your reminders and what's due; Add, change, and check off reminders |
| Contacts | Look up names, numbers, and emails |
| Location | Find where this Mac is |

Pattern: each app has a read group and, when it can change things, a write group. Anything that sends to another person
(texts, email) is its own tool and asks every time; drafting is separate from sending. Contacts and Location are
read-only. Only Messages shows per-tool controls before connecting; the others list tools without controls.

### What pi-bot takes from it
1. MCP is the single connector protocol: remote HTTPS with OAuth, and stdio commands (slice 2 onward).
2. Tokens and secrets stay on the server; the model never sees them.
3. Connections are account-wide, but each bot chooses which connected apps it may use. Grok Bot has no per-bot choice;
   pi-bot keeps it because per-bot isolation already exists.
4. Key a connection by appId + accountId from the start, so several accounts per app need no later migration.
5. Tool permissions: group tools as read or write, one level per tool or group, reusing the existing approval cards.
   pi-bot has no Auto-review, so the default is Needs approval for writes and Always allow for reads.
6. Screens to build later: app list with search and category chips, app detail page, "Add a custom connector" dialog.
7. Deferred: "This Mac" local apps. They need a separate local helper process with its own OS permission (Full Disk
   Access for Messages), a per-tool toggle, a confirmation on every send, and an "only while the Mac is online" label.
   pi-bot already runs on the owner's Mac, so the helper could be a small stdio MCP server run under the same
   approval gate instead of a signed app (inferred, to be checked in its own design). Ship the same seven apps with the
   tool groups in the table above, reads allowed by default, writes needing approval, and sends needing approval every
   time with no "Always allow". and a template marketplace (a
   shareable bundle of instructions, skills and connector references, with no secrets). The existing share/import
   templates (S1 to S6) are the starting point for the latter.

### Not verified
Catalog sourcing and creator submission to the marketplace. The "This Mac" mechanism is now seen in screenshots, but
how the helper reads data is still not documented. Web search was partly
unavailable, so there is no independent third-party coverage.

## Plugins (Grok Bot reference)

**Information subset (slice 1) and app Tool permissions (slice 2) built; bundled skills and Share remain PROPOSED / not built.**

- **What Grok Bot shows:** a plugin is a package of **Apps** (an MCP connector) plus **Skills** (e.g. `x-mcp-guide`
  instructions bundled alongside the connector), an **Information** card (Capabilities, Developer, Category, Website,
  Availability), a copy-link action on logo hover (`x.ai/bot/plugin/<id>`), and a **Share** button.
- **What pi-bot builds for catalog app pages (slices 1–2, `web/src/ConnectApps.tsx`):**
  - **Section order:** Header (logo, name, state, Connect/Disconnect) -> description -> Accounts -> Tool permissions (when
    connected; Read tools preview before connecting) -> Information (custom servers add Remove at the bottom).
  - **Tool permissions card (`AppDetail`, `DetailView` / `ToolsCard`, `web/src/ToolPermissions.tsx`):** loads the live
    tool list when connected (never when not connected) and passes it as `catalog`; shows a `"Use with <bot name>"`
    switch for the open bot (or a bot picker defaulting to the primary bot when no bot is open on catalog apps),
    collapsed `"Reads N"` and `"Writes N"` groups (omitting Writes for read-only Linear) with a collapse chevron and a
    group level menu (`OptionMenu`, quiet borderless button) that sets every tool in the group (`Mixed` when they
    differ), per-tool level menus (`Always allow` → `read`/`allow`, `Auto-review` → `review` for write-group tools on
    writable apps/custom servers, `Needs approval` → `write`, `Blocked` → `off`, disabled while the app is off for the
    bot), 1-line clamped descriptions expanded on click/Enter on the tool name, and one hint line underneath (`"Always
    allow runs without asking. Needs approval asks you each time. Blocked hides the tool from the bot. Auto-review runs
    it only when one of your Allow without asking rules matches and safety checks pass; otherwise it asks."`). Read-only
    apps (`allowWrite: false`, e.g. Linear) offer only `Always allow` and `Blocked`, while keeping any already-stored
    `write` or `review` visible as `Needs approval` / `Auto-review` and preserving it across saves.
    Turning an app on for a bot defaults reads to `"read"` and writes to `"off"` (`defaultConnectorTools`). Changes
    save via `PATCH /api/bots/:slug { connectors }` (optimistically with rollback on `AppDetail`, and via
    `setBotToolAndCommit` / `setBotToolGroupAndCommit` over the server's current record on `DetailView` and
    `BotConnectors.tsx`) with an inline error on failure (no double submit).
  - **Information card (slice 1):** shown at the bottom of the app page (after Tool permissions / Read tools, before Remove
    for custom servers), both before and after connecting, without `Availability` or `Capabilities`:
    - **Catalog apps (`AppDetail`):** `Developer` (`"Doist"`, `"Notion"`, `"Linear"`), `Category` (closed union, currently
      `"Productivity"`), `Website` (bare product host link `https://<host>` with `target="_blank" rel="noopener noreferrer"`,
      never MCP URLs or OAuth origins), `Access` (`"Can change data"` / `"Read only"`), and `Tools` (e.g. `"24 read · 6 write"`)
      when loaded.
    - **Hand-added servers (`DetailView`):** `Source: Added by you` and `Tools` when loaded — never anything the remote
      server reports about itself, and never duplicating the server address in this card.
- **Category chips:** deferred until the catalog has >= 8–10 apps across >= 3 categories (currently 3 apps, all
  `"Productivity"`).
- **How it maps to pi-bot (PROPOSED / not built):**
  - **Connector:** the per-bot extension already built (`mcp__<server>@<bot>` in `src/core/connectors.ts`).
  - **Skill:** a prompt `sections` entry enabled together with the connector on the bot's extension. Because
    server-provided instructions are untrusted text (prompt-injection risk), the owner must review and approve them
    before they enter the bot's prompt.
  - **Shareable plugin:** a bundle of name + description + connector reference + skill, with **no secrets**, built later
    on top of the existing shareable templates and marketplace (S1–S6).

## Chat connect card and turn connector state (P0-2)

- **Connect card (`src/core/cards.ts`, `web/src/CardView.tsx`, `web/src/ConnectApps.tsx`):** `parseCard` supports
  `connect: <server-id>` inside a `?-card` fence. Server ids must match `isValidServerId` (`/^[a-z][a-z0-9-]{0,31}$/`,
  rejecting hostile ids) and, when `entryDto`/`entryDtos` supplies the install's configured servers, must name a
  configured server. `CardView` renders a `Connect <server>` button that opens `ConnectAppsDialog` with `initialServer`.
- **Per-turn state line (`src/core/user-input.ts`):** `describeConnectors` builds one `[Connectors: …]` line from
  in-memory `connectors.servers()` and `connectors.status(slug)` (no network call per turn: `connected`,
  `needs sign-in or key`, `error`, plus `available to connect: …`; omitted when no servers are configured). Placed in
  `userInput` right after `[Now: …]` so the system prompt and earlier messages stay byte-stable for prompt caching.
- **Prompts & About (`src/core/lead.ts`, `src/core/cards.ts`, `src/web/api.ts`, `web/src/BotPage.tsx`):** prompts
  instruct bots to describe abilities by real tools and connector state, state plainly what is not connected, and
  suggest a missing app once via `connect: <server-id>` without re-asking in prose, and only for an id on the
  `[Connectors: …]` line — with no such line no apps are set up, so no connect card. `botDto` includes `tools` from
  `conversation.agent().tools`, shown in the bot's About card.

- **Follow-up:** existing non-primary bots keep the `CARD_RULE` text stored in their instructions when they were created
  (without the connect-card paragraph) until their role is rewritten; only new bots and the primary bot pick up the
  new rule automatically. An unknown or removed server id in a `connect:` block renders no card: one quiet line, "<App>
  isn't set up here yet" (no button). An available card's button reads `Connect <App>` or `Connect <App> to <bot>`, with
  the app's name from `appLabel` (`web/src/cards.ts`). Room turns carry the same `[Connectors: …]` line.
