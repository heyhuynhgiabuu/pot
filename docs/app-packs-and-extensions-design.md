# App Packs, Sandboxed HTTP Extensions, and Adjacent Capability Gaps — design

Status: **implemented (2026-12-05 — Tier 1 + Tier 2 Slices 1–4 complete).** Follows the completed `docs/tool-model-redesign.md` (which established `routine.trigger.app`, `structuredOutputSchema`, and contextual gating). Owner approved adding `propose_app` (Slice 4, context-gated 1:1 owner chat, max 14 tools total) and selected **GitHub REST API** (`bearer` PAT) as the Slice 2 `http-declarative` pilot.

## 1. Context and product goals

Today `pi-bot`'s third-party app catalog is hardcoded in `src/shared/connector-presets.ts` (`todoist`, `notion`, `linear`, `gmail`, `google-calendar`, `google-drive`, `google-sheets`): TypeScript union types (`ConnectorPresetId`, `ConnectorPresetIcon`), bundled SVG keys, bundled `SKILL.md` paths, `oauthOrigins`, and `readTools` allowlists all require a code change and release to add or modify an app. Custom servers in `src/core/connector-servers.ts` only accept manual remote MCP URLs with `bearer` or `api-key` auth (no OAuth, no bundled skill, no plain REST API support).

The goal is to replace hardcoded presets with an extensible **App Pack** library that supports both technical and non-technical users:

- **Hybrid model:** prebuilt or shared App Packs handle hard auth/OAuth integrations out of the box, while users (tech or non-tech) can ask a bot to create a new integration or extend an already-connected App Pack conversationally.
- **No loss of `pi-bot` security boundaries:** extensions must never touch raw secrets, bypass per-write approval cards, or execute arbitrary code in the host Node process or browser bundle.

### Explicit rejection: Tier 3 host and UI plugins

Host-level plugin runtimes (such as DeepSeek Harness `dsh`/Cordis or migrating `src/web/` and `web/src/` onto `@earendil-works/chord/plugins` + `@earendil-works/chord/surfaces`) are **rejected** for `pi-bot`:

1. **Breaks core security boundaries:** arbitrary JS in the host process can read `<dataDir>/state/vault.json` and `model-auth.json` directly and bypass `beforeTool` gates; arbitrary UI plugin JS breaks the no-`innerHTML` and `CSP style-src 'self'` invariants.
2. **Full rewrite cost:** `pi-bot` currently uses `@earendil-works/chord` only for `context`, `delta`, `sqlite`, and `telemetry-sqlite`, with a standalone HTTP server (`src/web/`) and React SPA (`web/src/`). Adopting `chord/plugins` + `chord/surfaces` would rewrite both layers.

## 2. Invariants that must hold

1. **Secrets stay on the host:** credentials live in `<dataDir>/state/vault.json` (`0600`) and are injected per request on the host (`src/core/connector-auth.ts`, `src/core/connector-vault.ts`). Secrets never enter the LLM, the Gondolin VM, or QuickJS (`@earendil-works/pi-codemode`), and responses/errors pass through `redactWith`.
2. **17-tool and prompt-cache boundary:** App Pack tools register with `callers: ["tools"]` only and are exposed exclusively inside `codemode` namespaces (same as `src/core/connectors.ts`), keeping the baseline tool set and system prompt cache deterministic.
3. **Fail closed:** every write goes through `Approval.kind: "tool"` with a one-shot `argsHash` grant; network calls use `guardedRequest` (HTTPS only off loopback, DNS-pinned SSRF checks, `redirect: "manual"`); tampered or updated packs fail closed until re-approved.
4. **Untrusted data provenance:** all outputs returned by an App Pack (including Tier 2 script returns) are wrapped as untrusted external data, never instructions.
5. **Live reload without restart:** installing, updating, or removing an App Pack rebuilds `app__<id>@<bot>` extensions and calls `registry.install()` / `registry.uninstall()` on `@earendil-works/pi-durable`'s `Registry` (`node_modules/@earendil-works/pi-durable/README.md:569-579`).

## 3. Unified App Pack format (Tier 1 + Tier 2)

Every third-party app — bundled or custom — uses one self-contained **App Pack** directory.

### Storage layout and safety

Mirrors `src/core/skills.ts`:

- **Bundled (read-only, shipped with the release):** `apps/<id>/` (migrates the 7 existing presets from `src/shared/connector-presets.ts`).
- **Owner-installed / custom:** `<dataDir>/apps/<id>/`.
- **Naming & containment:** `<id>` matches `/^[a-z][a-z0-9-]{0,31}$/`. Path resolution verifies containment under the apps root with `lstatSync` / `realpathSync` to block path traversal and symlink escapes.

```text
<id>/
  app.json       # manifest: metadata, driver, origins, auth, limits, tools[]
  SKILL.md       # optional usage guide (parsed by parseSkillMarkdown in src/core/skills.ts)
  handler.js     # ONLY when driver === "http-script" (<= 64 KiB, pure ES script, zero imports)
```

### Three drivers under one manifest (`schemaVersion: 1`)

#### Driver 1a — `mcp` (Tier 1: remote MCP server)

Replaces the hardcoded entries in `src/shared/connector-presets.ts`. Declares `url`, `origins`, `auth`, `allowWrite`, and `readTools[]` (required when `allowWrite: true`, matching `ConnectorPreset` in `src/shared/connector-presets.ts:99-100`). No custom code runs.

#### Driver 1b — `http-declarative` (Tier 1: pure REST endpoints, zero JS)

Covers most straightforward REST APIs without executing script code, so non-technical owners can review the exact endpoints in plain language on an approval card.

Example (`sepay`):

```json
{
  "schemaVersion": 1,
  "id": "sepay",
  "version": "1.0.0",
  "label": "SePay",
  "description": "Read bank transactions and reconcile incoming transfers.",
  "driver": "http-declarative",
  "origins": ["https://my.sepay.vn"],
  "auth": { "kind": "bearer" },
  "tools": [
    {
      "name": "list_transactions",
      "description": "List recent bank transactions.",
      "access": "read",
      "inputSchema": {
        "type": "object",
        "properties": {
          "account_number": { "type": "string" },
          "limit": { "type": "number" }
        }
      },
      "request": {
        "method": "GET",
        "origin": "https://my.sepay.vn",
        "path": "/userapi/transactions/list",
        "query": {
          "account_number": "{account_number}",
          "limit": "{limit}"
        }
      },
      "response": { "pick": "transactions", "maxBytes": 65536 }
    }
  ]
}
```

**Hard boundary (anti-bloat rule):** `http-declarative` supports only `method` (`GET|POST|PUT|PATCH|DELETE`), `origin`, URL-encoded `{param}` interpolation in `path`/`query` (refusing `..` or `/` injection in path params), `jsonBody`, static non-auth `headers`, and a simple dot-path `response.pick` + `maxBytes` cap. **No loops, branching, or expression languages in JSON.** Any API needing pagination, multi-step calls, or response reshaping moves to Tier 2 (`http-script`).

#### Driver 2 — `http-script` (Tier 2: QuickJS-sandboxed HTTP extension)

For APIs that need pagination, filtering/aggregation before returning to the LLM, or multi-endpoint choreography. `app.json` still declares all static trust surfaces (`origins`, `auth`, `limits`, `tools[]` with `access: "read" | "write"` and `inputSchema`).

Example (`sapo-pos`):

```json
{
  "schemaVersion": 1,
  "id": "sapo-pos",
  "version": "1.0.0",
  "label": "Sapo POS",
  "description": "Summarize unpaid orders and add order notes in Sapo.",
  "driver": "http-script",
  "origins": ["https://myshop.mysapo.net"],
  "auth": { "kind": "apiKey", "header": "X-Sapo-Access-Token" },
  "limits": { "maxRequestsPerCall": 8, "timeoutMs": 20000 },
  "tools": [
    {
      "name": "unpaid_summary",
      "description": "Sum unpaid orders from the last N days.",
      "access": "read",
      "inputSchema": {
        "type": "object",
        "properties": { "days": { "type": "number" } },
        "required": ["days"]
      }
    },
    {
      "name": "add_order_note",
      "description": "Attach a note to an order.",
      "access": "write",
      "inputSchema": {
        "type": "object",
        "properties": {
          "orderId": { "type": "string" },
          "note": { "type": "string" }
        },
        "required": ["orderId", "note"]
      }
    }
  ]
}
```

`handler.js` runs inside `@earendil-works/pi-codemode`'s `CodemodeSandbox` (QuickJS compiled to WASM in a Node worker thread; `node_modules/@earendil-works/pi-codemode/README.md:3-56`). It receives **only two host-injected globals**: `CALL` (`{ tool, args }`) and `http.request(req)`. It has no `tools.*`, no `fetch`, no `fs`/`process`, and `store`/`load` are disabled (stateless):

```js
if (CALL.tool === "unpaid_summary") {
  const days = Math.min(Math.max(1, CALL.args.days), 30);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const orders = [];
  for (let page = 1; page <= 5; page++) {
    const res = await http.request({
      method: "GET",
      origin: "https://myshop.mysapo.net",
      path: "/admin/orders.json",
      query: { financial_status: "unpaid", created_on_min: since, page, limit: 50 },
    });
    if (res.status !== 200) throw new Error(`Sapo HTTP ${res.status}`);
    orders.push(...(res.json?.orders ?? []));
    if ((res.json?.orders ?? []).length < 50) break;
  }
  return { count: orders.length, total: orders.reduce((s, o) => s + Number(o.total || 0), 0) };
}
```

### Auth kinds in v1

Stored in `<dataDir>/state/vault.json` using existing prefixes (`connector:<appId>:<account>`, `connector-oauth:<appId>:<account>`):

- `none`, `bearer`, `apiKey` (named header), `basic`, `mcp-oauth` (DCR + PKCE), and `static-oauth` (generalizing `GOOGLE_CLIENT_KEY` in `src/core/connector-vault.ts:95` to `oauth-client:<appId>` so any non-DCR OAuth2 provider works without core code changes).
- **Explicit v1 cut (HMAC / custom signing):** raw secrets are **never** passed into QuickJS. APIs requiring HMAC or SigV4 request signing (e.g. Shopee, Lazada) must wait for a host-side auth driver or use a dedicated MCP server.

## 4. Execution trace and six security controls (Tier 2)

### Call trace

1. LLM runs an outer `pi-durable` `codemode` script that calls `await tools.app__sapo_pos__add_order_note({ orderId: "123", note: "Paid" })`.
2. Nested durable `ToolTask` starts and invokes the extension's `beforeTool` hook (`src/core/connectors.ts`).
3. **Layer 1 — Intent gate:** checks per-bot mode (`"read" | "write" | "review" | "allow" | "off"`), verifies `approvedHash` (`sha256`) against disk files, and for `"write"` consumes a one-shot `argsHash` grant or blocks with an `Approval.kind: "tool"` card.
4. **Layer 2 — Inner QuickJS worker:** acquires a slot from the global `acquireWorker()` pool, launches `CodemodeSandbox` (`memoryLimitBytes: 64 MiB`, `timeoutMs <= 30_000`, `tools: []`, `globals: [http.request]`, `CALL = { tool, args }`).
5. **Layer 3 — Host `http.request` capability gate:** enforces per-call request count, `manifest.origins` exact match, HTTP method lock (`GET`/`HEAD` only when running in `"read"` mode), strips script-supplied auth/cookie/host headers, reads the secret from `vault.json` per request, executes via `guardedRequest` (DNS-pinned, HTTPS-only, `redirect: "manual"`, 15 s per-request timeout, 2 MiB body cap), and applies `redactWith` before returning `{ status, headers, text, json }` to QuickJS.
6. **Layer 4 — Untrusted return:** return value is size-capped, redacted once more, and wrapped as untrusted external data.

### Six threat mitigations

1. **Read-tool write escalation:** `beforeTool` alone is insufficient for Tier 2 because a script declared `access: "read"` could call `POST`/`DELETE`. Host `http.request` hard-blocks every method except `GET` and `HEAD` whenever a tool's effective mode is `"read"`. An optional `allowReadPostPaths` escape hatch (for GraphQL/search endpoints) must be declared in `app.json` and highlighted prominently on the install approval card.
2. **Secret exfiltration and header spoofing:** host strips `authorization`, `cookie`, `host`, `x-api-key`, and the app's configured auth header from script inputs; injects auth only on the host; redacts current secrets from responses and error strings.
3. **Rug-pull updates and disk tampering:** when the owner approves or enables an App Pack, store `approvedHash = sha256(canonical(app.json) + handler.js)`. Any mismatch at load or call time fails closed (`needs-review`) and displays the diff of origins, tools, and code until re-approved.
4. **Double-QuickJS resource exhaustion (DoS):** because an outer `codemode` script can fire parallel calls into Tier 2 tools, enforce a global worker concurrency cap via `CodemodeSandboxOptions.acquireWorker` (`node_modules/@earendil-works/pi-codemode/dist/types.d.ts:149`, e.g. max 4 concurrent extension workers), `memoryLimitBytes: 64 MiB`, `maxRequestsPerCall <= 10`, response body cap <= 2 MiB, and disable `store`/`load` in the inner sandbox so extensions stay stateless.
5. **Crash replay safety:** `"read"` tools declare `replay: "safe"`; `"write"` tools declare `replay: "unsafe"` (never auto-replayed after a crash).
6. **Silent data manipulation / prompt injection:** all outputs from `handler.js` carry the same untrusted-data boundary as `web_fetch` and MCP tool results.

## 5. Conversational Builder UX ("ask the bot" for non-tech and tech users)

### Four real-world failure walls for non-tech users

1. **API & auth wall:** many everyday and Vietnamese business services (banks, Shopee, Lazada, TikTok Shop, Zalo OA) do not issue simple individual API keys, and LLMs frequently hallucinate undocumented or outdated local API endpoints.
2. **Code-review wall:** non-technical users cannot audit `handler.js` on an approval card and will rubber-stamp Allow; silent logic bugs (e.g. missing pagination or wrong totals) are worse than errors.
3. **Non-HTTP requests:** many "build me a plugin" asks are actually workflows over local files (`Skill` + `Routine` + VM), browser actions on API-less websites, or visual tracker tables.
4. **API rot:** when a third-party schema changes months later, non-tech users cannot debug stack traces.

### Five required product mechanisms

1. **Automatic triage:** the bot decides the right primitive without exposing jargon: reuse an existing bundled/shared App Pack first -> use `Skill` + `Routine` if no external API is needed -> prefer Tier 1b `http-declarative` over Tier 2 `http-script` -> if the service has no open individual API, say so immediately and suggest a realistic workaround (e.g. SePay/Casso or dropping exported CSV/Excel files into chat).
2. **Mandatory grounding:** never generate an App Pack from memory alone. Ground on official docs via `web_search`/`web_fetch`, user-supplied docs/OpenAPI/cURL, or forking an already-working connected App Pack (highest success rate for non-tech customization).
3. **Vault-form credential card:** guide the user in plain language to obtain their key and present a Vault entry card. Never ask users to paste secrets into the chat composer.
4. **Live read-only dry-run verification before saving:** run the draft in a temporary `GET`/`HEAD`-only sandbox against the owner's real Vault credential, allow up to 3 silent auto-repair passes on 4xx/parse errors (with secrets redacted), and show 2–3 real plain-language sample rows for visual confirmation. Only then raise a plain-language `Approval.kind: "app"` card (origins, Vault key, automatic read actions vs ask-before-write actions; collapsible technical diff of `app.json` + `handler.js` for technical users). Direct 1:1 owner chat only (refused in routines, group chats, and sub-bot turns).
5. **Self-heal repair loop:** when an installed extension repeatedly fails due to upstream schema changes, the bot proposes a fix, runs the same read-only dry-run with sample data, and raises a diff approval card that updates `approvedHash`.

## 6. Capability gaps outside HTTP extensions (surfaced backlog)

Analysis of real non-technical requests surfaced four distinct gaps that HTTP App Packs alone cannot solve:

1. **Browser automation + upgraded `vault_login` (Site Playbooks, P2-2):**
   - *Why:* banks, tax portals, marketplace seller centers, and internal HR/ERP web apps often lack open APIs.
   - *Current gap (`PLAN.md` Open problems, `docs/skills-design.md:34`):* `vault_login` cannot fill JS-rendered login forms or handle OTP/2FA/captcha, sessions are lost on restart, and Site Playbooks need a browser runtime.
   - *Direction:* sandboxed browser runtime paired with host-injected `vault_login` credentials (never visible to model/VM), **human-in-the-loop pause/handoff cards** for 2FA/OTP/CAPTCHA (owner completes challenges themselves; never bypassed), persistent `0600` session state across restarts, and reusable read-only site playbooks with Approval Cards before any mutating click/submit.
2. **Proactive engine, pre-briefs, and commitment tracking:**
   - *Why:* `routine` is currently a fixed cron schedule; `pi-bot` is pull-only (waits in a chat tab).
   - *Direction:* event-aware workflows built over existing Google Calendar, Memory, `search_chat`, Telegram, and Push — meeting pre-briefs (e.g. 10 min before a calendar event with past context and open items), commitment extraction from chats/emails into 1-tap reminder approvals, and an interrupt-budget policy that throttles notifications based on user responses.
3. **Declarative report and tracker views:**
   - *Why:* non-technical users asking for a tracker, reconciliation table, or summary dashboard only receive chat messages or raw files today (`PLAN.md` M5 notes *"not built: report pages"*).
   - *Direction:* safe structured views rendered by `pi-bot`'s own React components from validated JSON data (zero arbitrary extension JS/HTML; preserves CSP and no-`innerHTML`).
4. **Skills management UI:**
   - *Why:* `docs/skills-design.md:32-33` notes there is no Settings/Skills UI yet to browse, inspect, or edit shared and per-bot skills.

## 7. Codebase integration map, slice plan, and open decisions

### Reuse and touchpoints

- `src/core/connectors.ts`: keep per-`(bot, app)` extension naming (`app__<id>@<bot>`), `codemode` exposure, `beforeTool` gate, per-tool modes, and auto-review (`rule-judge.ts`). Extract an `AppDriver` interface with `mcp`, `http-declarative`, and `http-script` implementations.
- `src/shared/connector-presets.ts`: replace hardcoded presets and closed icon/id unions with bundled `apps/<id>/` packs (fallback globe icon for custom packs).
- `src/core/connector-vault.ts` + `src/core/connector-oauth.ts`: generalize `GOOGLE_CLIENT_KEY` to `oauth-client:<appId>`.
- `src/core/skills.ts`: reuse `parseSkillMarkdown` and containment/symlink validation for each pack's `SKILL.md`.
- `src/core/approval-store.ts`: reuse `Approval.kind: "tool"` for runtime writes; add `Approval.kind: "app"` (parallel to `kind: "skill"`) when conversational installation is enabled.

### Incremental slice plan

1. **Slice 1 — App Pack loader + migrate 7 presets (`mcp` driver):** move the 7 existing presets into `apps/<id>/app.json` + `SKILL.md`, load `<dataDir>/apps/<id>/`, add `sha256` integrity pinning and live `registry.install()` reload. No user-visible behavior regression.
2. **Slice 2 — `http-declarative` driver + generalized `oauth-client:<appId>`:** add plain REST API support without JS; validate against 1 real non-Grok API use case.
3. **Slice 3 — `http-script` QuickJS driver:** wire `CodemodeSandbox`, `acquireWorker` pool, host `http.request` capability gate, and adversarial test suite (read tool attempting `POST`, header spoofing, redirect to foreign host, request-budget overflow, on-disk tamper fail-closed).
4. **Slice 4 — Manage/Import UI + Conversational Builder UX (+ optional `propose_app` tool):** dry-run verification flow, plain-language approval card, and self-heal repair loop.

### Explicit non-goals (v1 cuts) and open decisions

- **Non-goals:** Tier 3 host/UI plugins, central online marketplace server, raw HMAC/secret access inside QuickJS, persistent `store`/`load` inside extension scripts, silent install without owner Allow.
- **Locked owner decisions (2026-12-05):**
  1. **Tool budget:** approved adding `propose_app` in Slice 4 (context-gated to 1:1 owner chat, with live read-only dry-run and `Approval.kind: "app"` card; max 14 tools total).
  2. **First real API anchor:** **GitHub REST API** (`bearer` PAT, read and write endpoints) validates Slice 2 (`http-declarative`).
- **Remaining open decision:**
  3. **Browser runtime for upgraded `vault_login` + site playbooks:** which sandboxed browser runtime to adopt when scheduling that track, and how it prioritizes against Owner Checks, Vietnamese UI (M6), and Phase B.
