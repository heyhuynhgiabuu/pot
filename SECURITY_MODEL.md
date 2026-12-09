# Pot (pi-bot) threat model

Repository: `heyhuynhgiabuu/pot`. There is no infrastructure repository: Pot is a self-hosted Node 24 app that runs on the owner's machine. This model is built from the code, `README.md`, `PLAN.md` ("Security notes") and `AGENTS.md` ("Invariants"), plus the owner's answers (marked **[owner]**).

## System overview and trust boundaries

Pot runs one owner's team of LLM "bots". Each bot is a durable conversation (pi-durable, SQLite `data/state/pibot.sqlite`) with its own workspace and its own Gondolin/krun micro-VM.

Trust boundaries:
1. **Owner ↔ everyone else.** Only the owner is trusted. The owner signs in with a one-time token and gets an HMAC session cookie (`src/web/auth.ts`) that only works while its record is in `state/sessions.json` (`src/web/session-store.ts`).
2. **Host ↔ bot VM.** Bot tools (`read/write/edit/bash`) run in the VM. Only `/workspace` (`data/workspace/<bot>`) is mounted, and the guest gets a fixed environment with no host env vars (`src/sandbox/*`).
3. **VM ↔ network.** HTTP(S) egress is allowlist-only. A non-GET/HEAD request to an allowlisted host needs a one-shot approval grant (`src/sandbox/egress.ts`, `src/core/approvals.ts`).
4. **Model ↔ pi-bot-owned state.** The model reaches memory, other bots, routines, template staging, web tools and MCP connectors only through gated tools. Untrusted text must never trigger sends, new hosts or saved notes.
5. **Main listener ↔ public listener.** The main app (`:8787`) serves the UI and API with the owner's session. The public listener (`:8788`, `src/web/public-app.ts`) serves published templates only, with no session.

## Components

| Name | Code | Notes |
|---|---|---|
| Web API | `src/web/` except `public-app.ts`; `src/server.ts` | Owner-only HTTP API + SSE, auth, Origin/Host checks, uploads, avatars, connectors API, share publish |
| Public listener | `src/web/public-app.ts`, `src/core/share-template.ts`, `src/core/share-store.ts` | Unauthenticated, internet-facing **[owner]** |
| Sandbox & egress | `src/sandbox/`, `src/core/approvals.ts`, `src/core/approval-store.ts`, `src/core/web-grants.ts`, `src/core/bot-envs.ts` | VM launch, mounts, env, allowlist, one-shot grants |
| Bot runtime | `src/core/` (harness, bots, team, rooms, routines, memory, lead, identity, mentions, skills, share, bot-template, user-input, render, cards) | Prompt assembly, tools, cross-bot and room messaging, routines |
| Web tools | `src/core/web.ts`, `src/core/native-search.ts` | `web_fetch`/`web_search` run in the host process (SSRF guard, URL provenance rule) |
| Connectors | `src/core/connectors*.ts`, `src/core/connector-*.ts`, codemode | MCP servers, vault (`state/vault.json`), per-call approval grants |
| Secrets & notifications | `src/core/credentials.ts`, `src/core/secret-guard.ts`, `src/core/push.ts`, `src/core/webpush.ts`, `src/core/notify*.ts` | `auth.json` (read-only), `owner.key`, `vapid.json`, push endpoint allowlist |
| Web UI | `web/src/` | React; renders model output (Markdown via `marked`), no `innerHTML`, CSP `style-src 'self'` |
| CLI | `src/cli.ts`, `src/core/cli-session.ts` | Local REPL; same storage lock |

## Deployment and entry points **[owner]**

The owner uses all three setups:
- loopback only (`127.0.0.1:8787`, the default);
- the main app on the LAN or behind their own TLS reverse proxy (`PI_BOT_ALLOW_REMOTE=1`, `PI_BOT_ALLOWED_HOSTS`);
- the public template listener (`:8788`) exposed to the internet.
- Secure access (docs/secure-access-design.md §3): while Tailscale Serve is on, the main app is also reached by the owner's
  devices on their Tailscale network at `https://<device name>` (the one extra accepted `Host`, a `Secure` session cookie,
  requests marked as coming through Tailscale Funnel refused); the Tailscale program is only ever run through S1's four argv.

So both listeners can be reached by remote network attackers. **[owner]** The reverse-proxied main app (`:8787`) is internet-facing, not LAN only: auth, CSRF, Host/Origin and API bugs on the main listener are reachable by anyone on the internet.

Entry points:
- **Main API** (`/api/*`, `/`, static UI assets): cookie required. No cookie needed for: `GET /signin?token=` (redeems a one-time token, sets the session cookie), `POST /api/logout` (Origin + JSON checks only; `POST /api/sessions/revoke-all`, sign out everywhere, is gated like every other route), the import shell (`/import`, query ignored, payload only in the fragment) and PWA files (manifest, icons, service worker, offline page) — see `startWebServer` in `src/web/app.ts`. Non-GET requests need `Origin` == `Host` and JSON. A `Host` allowlist guards against DNS rebinding. Body limits: 64 KB, uploads 20 MiB, avatars 512 KiB.
- **Public listener**: `GET|HEAD /t/<id>` and `/t/<id>.json` only. Rate limited; `PI_BOT_PUBLIC_TRUST_PROXY` controls the `X-Forwarded-For` trust.
- **Model-facing inputs (untrusted)**: web pages (`web_fetch`, native search), files in the workspace and uploads, other bots' answers (`ask_bot`, rooms, hand-offs), routine output, MCP tool results, imported templates (`POST /api/templates/import`, `/import#t=`).
- **Bot VM**: arbitrary code under model control (bash).

## Assets

- Provider credentials: `~/.pi/agent/auth.json`. Connector secrets: `data/state/vault.json`.
- `data/state/owner.key` (signs session cookies), `state/sessions.json` (nonce hashes only), the session cookie itself, `vapid.json`.
- The host filesystem and processes outside `/workspace`.
- The owner's conversations, memories (user facts), routines and the SQLite state.
- The owner's outbound identity: sends to allowlisted hosts and MCP write tools (which may act on the owner's accounts).
- The integrity of published templates (what strangers import).
- **[owner]** MCP connectors with write access to high-value accounts (email, payments, cloud). Getting around a connector approval (`connector-grants.ts`, `connectors.ts` gate, codemode) is critical.

## Attackers that matter **[owner: all of these]**

1. **Untrusted content steering a bot (prompt injection):** malicious web pages, files, MCP output, imported/shared templates, or another bot's output. Goals: exfiltrate secrets or memories, send data without an approval card, add hosts, plant persistent notes/routines/templates, act through connectors.
2. **Remote network attackers** against the public listener (internet) and the main app (LAN or behind a proxy), without the owner cookie: CSRF, DNS rebinding, auth bypass, path traversal, XSS into the owner's UI, SSRF.
3. **Other local users/processes** on the same machine: reading 0600/0700 state files, taking over the lock or the sign-in token, reaching the loopback port.

## Existing controls

- Website sends always require the owner's approval card, regardless of approvals mode.
- Auth: random 32-byte owner key (0600); one-time hashed sign-in tokens (10 min); HMAC cookie v2 (HttpOnly, SameSite=Strict, `Secure` whenever Host is not a loopback name or the proxy says https) checked against a server-side allowlist `state/sessions.json` (0600, SHA-256 of the nonce, max 50, missing/corrupt = all signed out); constant-time compares; logout and Sign out everywhere delete records and survive a restart; open live streams re-check the session at every heartbeat and end once it is gone; Sign out everywhere also drops unused sign-in links; a sign-in link is spent only after its session is written. A logout that cannot read the file replaces it with an empty list (nobody stays signed in); the Secure access hand-off checks the session again after its state read, so a caller signed out meanwhile gets no link.
- Request checks: Origin, Content-Type and `Host` allowlist; no CORS; non-loopback bind refused without `PI_BOT_ALLOW_REMOTE=1`.
- Sandbox: only `/workspace` mounted; fixed guest env; hard failure instead of fallback; allowlist-only egress; one-shot grants matched on host+method+path (VM) or server+tool+argsHash (MCP) or URL (web_fetch), kept in separate files.
- Untrusted-text handling: `oneLine` and `<`/`>` escaping for names and notes in prompts; `secret-guard.ts` refuses secret-looking notes; `stage_template` copies note text server-side; publishing only through owner HTTP routes; routine runs cannot change routines, ask bots or stage templates; `ask_bot` hop and repeat limits.
- Host fetches: `web_fetch` blocks private/loopback/metadata IPs on every hop and applies a URL-provenance rule. Connector fetch is pinned to the server's own origin and does not follow redirects. Push is sent only to allowlisted push-service hosts over https.
- Workspace files are treated as untrusted (symlink-safe uploads and library reads).
- Public listener: no script, strict CSP, an identical 404 for every miss, `randomBytes(18)` ids, rate limits, no cookies.
- UI: React text only, no `innerHTML`, CSP.

## Permission rule judge

Owner-only rule APIs store bounded plain-language ask/allow lists. Only Computer and connector Always allow tools
consult them; Never/off still blocks. Baseline runs consult ask rules only, skippable cards consult both lists, and
connector Ask tools never consult the judge. Website sends, first-use vault logins, skill saves and web provenance
cards are unchanged. A consumed one-shot grant runs without judging again.

Each check uses the owner's default model. Arguments over 16 KB (JSON) fail closed to Ask before any model call; they
are never truncated. The system prompt lists only `[random per-call label, rule text]` pairs (no rule ids or dates); the
tool, server and arguments go into a nonce-fenced user message as untrusted data. Only strict two-key JSON with known
labels in the correct lists is accepted (thinking parts and one ```json fence are tolerated); ask wins. Timeout,
provider errors, a finish other than `stop`, malformed output and spend-limit blocks fail closed to Ask. Calls with
tokens are recorded through the shared usage recorder, including failed/aborted responses.

An injection floor (`hasRuleClaim`) scans the whole fenced payload (tool, server, arguments) for bidi
override/isolate characters (`U+202A–U+202E`, `U+2066–U+2069`), NFKC-normalizes and strips `\p{Cf}` format
characters, and checks explicit override markers (ignore previous, ignore all, system prompt, `"ask":null`, allow without
asking, pre-approved) and the per-call labels, case-insensitively. A hit discards an allow match, and while Always ask
rules exist a "no match" becomes a failed check (a card; poll triggers skip). Rule text is not matched against arguments,
so concise allow rules like "npm test" still work. This intentionally over-asks; it is not a general prompt-injection
proof.

Successful verdicts are cached in memory for 10 minutes (LRU, 200 entries), keyed by provider, model, server, tool and
hashes of the arguments and of both rule lists; failed checks are never cached. Existing preview limits still refuse
cards that cannot show the full Computer command or file change.

Per-tool connector `review` ("Auto-review") extends rule matching to opt-in connector tools. Non-describable
arguments (too deeply nested to walk, hash, and show) are refused without raising a card. Before consulting the judge,
`gateHookFor` serializes review evaluation per `(bot, server, tool)` and fails closed to a normal approval card on global
`ask` mode, non-1:1-chat origin (`isDirectChat` allowlist: requires an attached harness, live run, non-empty inputs, no
job/routine match, and every input resolving to a user entry), empty `allowRules` (no model call), arguments over 16 KB,
`argsLookLikeSecret` hits on the arguments (redacting secret values before storing the card preview), an in-memory
burst cap of 3 auto-approved calls per `(bot, server, tool)` per 10-minute sliding window (resets on restart), or a
`hasRuleClaim` hit. `allow-all` never bypasses `review`, and `allow` verdicts for `review` calls are never cached;
a consumed human one-shot grant still runs without re-judging. Every auto-approved `review` call records a durable
audit entry (`status: "auto-allowed"`, `decidedBy: "auto-review"`, matched rule, server/tool, args preview/hash,
timestamps) in `ApprovalDoc` without appending a chat card or triggering push notifications, visible in per-bot History.

Residual risk for rule-based auto-review: **semantic persuasion of the judge model.** Untrusted tool arguments may
persuade the judge model that an action matches a broad owner `allow` rule without triggering literal override markers
or secret patterns. Mitigated by opt-in per-tool configuration (`write` remains default for mutating tools), rule-only
matching (no free-form AI judgment; empty `allowRules` always asks), pre-judge guards (1:1 chat only, secret guard,
size limit, burst cap, hardened `hasRuleClaim`), no caching of `allow` verdicts, `ask`-rule precedence, and durable audit
entries in History.

## Routine jobs and owner preauthorizations

Routine fires run in isolated job children. The runtime blocks routine changes, bot requests, template staging and job
mutations; routine memory and skill saving remain read-only. Owner-only routine settings can allow at most ten safe
exact computer read commands or web GET hostnames in advance. The routine tool cannot set those permissions.
Changing a routine's prompt or referenced skill clears its owner preauthorizations and says so in the tool result.
All job children, and teammate question/reply turns, are blocked from using the routine tool.

Both gate consumers revalidate the stored list. Computer grants require identical whitespace-tokenized commands,
with no wildcards, shell metacharacters or parent-directory path segments. Each read command has an explicit safe flag
allowlist, including every letter of a bundled short option. They never authorize write/edit, override Computer Never,
or lift a bot's own Ask floor. GET grants cover only the named hostname; URL syntax, DNS pinning, public-address checks
and redirect SSRF checks still apply. Sends, first-use vault logins, skill saves and connector Ask actions never consult
routine preauthorizations and always retain their existing gates.
Global Ask every time disables routine computer preauthorizations. Otherwise preauthorization replaces only the
baseline permission: owner Always-Ask rules still run and win over a
matching exact command, including fail-closed judge failures. Grants are scoped to that routine's attributed job child,
never the main chat, a room, a different routine, a user job or an incoming teammate request.

Ripgrep and tree are not preauthorizable. Non-allowlisted flags are rejected at save time and again on the actual
command, including git no-index/output/external programs, date setting and file compilation options. Extra arguments
never match an exact grant. Old persisted wildcard grants are ignored, not migrated into broader permissions.

Unanswered routine job cards are finally **denied after 24 hours**, with `autoDenied` and a mirrored decision entry.
Late Allow cannot grant or retry. Unused grants are revoked. Routine approval waiting is durably excluded from the run
deadline across restarts; ordinary user/delegated job deadlines are unchanged. Missed-run choices are owner-only and
transactional, so answering Run twice cannot admit two catch-up jobs.

The VM run-output mount only permits writes beneath the current run directory. With `PI_BOT_SANDBOX=off`,
tools access the host files directly, so previous run folders have no read-only guarantee.

## Out of scope / accepted risk **[owner]**

- Denial of service and resource exhaustion.
- Escapes from Gondolin/krun itself (upstream). pi-bot's own VM configuration (mounts, env, fallback, the egress channel files) stays in scope.
- `PI_BOT_SANDBOX=off` mode (trusted machine only).

## Finding tags **[owner]**

- `Component`: one of the component names above.
- `CWE`: the CWE id.
- `Milestone`: the PLAN milestone of the affected feature (M0, M0.5, M1a–c, M2, M3a, M3b, M5, M6, M7, G (rooms), connectors, P0-x).

## Open questions

- None at the moment.
