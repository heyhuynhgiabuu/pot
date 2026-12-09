# Web research tools (`web_search`, `web_fetch`) — P0-6 design

## What is built

- **Server-side extension (`src/core/web.ts`, wired in `src/core/harness.ts`):**
  - `web_search(query, count)` and `web_fetch(url)` are registered in the baseline extension set via `defineExtension` so they run in the pi-bot server process, never inside the Gondolin VM. The VM's bash egress allowlist remains untouched.
- **`web_fetch(url)`:**
  - **GET only** (`method: "GET"`, `redirect: "manual"`, max 5 hops).
  - **SSRF protection:** rejects non-`http:`/`https:` schemes, embedded credentials, local/internal hostnames (`localhost`, `*.localhost`, `*.local`, `*.internal`, `metadata.google.internal`), and private/loopback/link-local/metadata/CGNAT/reserved IPv4 and IPv6 ranges (including IPv4-mapped IPv6 `::ffff:0:0/96`, NAT64, 6to4, ULA, link-local), checked on IP literals and on every DNS answer. **DNS is pinned per hop:** each hop resolves once (`resolveAndCheckDns`), validates every answer, and `requestPinned` connects via `node:http`/`node:https` with a `lookup` that returns only the validated address (`agent: false`), keeping `Host` and the TLS `servername` from the URL (`servername` is omitted for IP literals), so there is no resolve-then-reconnect rebinding gap. Each redirect hop is re-validated, re-resolved and re-pinned. Resolution happens only after the routine/approval/grant decision: a refused URL causes no DNS query (syntax validation does no I/O).
  - **Size and time limits:** `AbortController` timeout (`DEFAULT_TIMEOUT_MS = 15_000`) and streaming body byte cap (`DEFAULT_MAX_RESPONSE_BYTES = 2 MiB`) plus extracted character cap (`DEFAULT_MAX_OUTPUT_CHARS = 50_000`).
  - **Content extraction:** built-in zero-dependency `htmlToText` (strips `<script>`, `<style>`, `<noscript>`, `<svg>`, comments; converts block tags to newlines; decodes entities). Refuses binary content types.
  - **Untrusted framing:** output is wrapped in `<untrusted_web_content url="..." fetched_at="...">` with the final URL after redirects and ISO timestamp.
- **URL-provenance rule (anti-exfiltration via GET):**
  - Free fetch only when the URL appeared in a user message (a `UserEntry`, `USER_ENTRY_KIND` / `pibot.user`; scanning stops at a `ResetEntry`) or verbatim in a `web_search` result (`WebProvenanceDoc` / `pibot.web-provenance`).
  - Otherwise, in the user's chat only, free when there is no query string, `pathname.length <= 64`, **and the host was already seen** (in a user message or a `web_search` result). A short path on an unseen host needs approval.
  - Otherwise in interactive chat: raises a `kind: "web"` approval card (`src/core/approvals.ts`, `src/core/approval-store.ts`) showing the full URL (`pathPreview`), backed by one-shot grants in `<dataDir>/state/egress/<bot>/web-grants.json` (`src/core/web-grants.ts`).
  - Routine turns: any URL without user/search provenance is refused (no short-path exemption) and recorded in `WebBlockedDoc` (`pibot.web-blocked`, readable via `bot.web.listBlocked(conversationId)`).
- **`web_search(query, count)`:**
  - Pluggable provider config in `<dataDir>/state/web-search.json` (`searxng`, `brave`, `tavily`, or `null`).
  - API keys stored only in pi-bot's server vault (`vault.json` via `ConnectorVault`, key `_web-search`), never in the VM, config JSON, or model-visible text; errors are redacted via `redactWith`.
  - Unconfigured provider returns a clear instruction sentence with no fallback to any hosted service.
- **Minimal settings API (`src/web/web-api.ts`, `src/web/app.ts`):**
  - `GET /api/settings/web-search` → `{ provider, searxngUrl, hasKey }` (never returns secrets).
  - `PUT /api/settings/web-search` → validates and stores provider config / vault key.
  - `DELETE /api/settings/web-search` → clears config and removes keys from vault.

## What is unverified / follow-up

- **Settings UI:** Not built (only the minimal API route and stored config are implemented).
- **Rich HTML/PDF extraction:** Built-in `htmlToText` is used instead of adding npm packages (`@mozilla/readability`, `turndown`, `unpdf` are follow-ups if richer extraction is needed).
- **Real network / live provider calls:** Verified with faux `fetch` and injectable `resolveDns`; live SearXNG, Brave, and Tavily endpoints and real DNS resolution were not exercised in tests.
- **Baseline tool pin:** done; `test/extension-pin.test.ts` pins the `web_search`/`web_fetch` descriptions and `test/tools.test.ts` (`EXPECTED_TOOLS`) pins the 11-tool baseline.
