# Pot Apple Continuity Architecture

> **Status:** Decided (2026-12-24) — reviewed across three advisor audits against `main` (`04e9932`). Companion to `docs/mobile-ux-plan.md` and `docs/remote-access-vps.md`.

## 1. Product Positioning & Scope

Pot is a **personal AI assistant ("Jarvis")**, not a multi-user coding ADE like upstream `earendil-works/pi/apps/roam`.

- **Ecosystem focus:** Apple-only (**macOS** personal desktop + **iOS** iPhone) plus **Web browser** (`https://pot.hbuu.tech` for work laptops and iPhone Safari standalone PWA). Windows and Android are intentionally out of scope.
- **Core promise:** Instant continuity between macOS and iPhone over one self-hosted server, with security invariants stronger than upstream defaults.
- **Why not rebase on `@earendil-works/pi-roam` (`1.11.0`):** Pot already uses the same core packages (`@earendil-works/{chord,pi-durable,pi-ai,pi-codemode,pi-env,pi-mcp,pi-schema}` and `gondolin` `0.15.0`). Rewriting into a Pi Roam plugin suite would throw away hardened invariants (Gondolin-by-default, DNS-pinned SSRF, P0-6 full-URL approvals, deterministic prompt cache, 3,190+ tests) to babysit an alpha upstream whose defaults run opposite to Pot (`This device` default, agent-triggered host plugin apply).

## 2. Three-Layer + One-Contract Architecture

```text
Layer 1 — Pot Brain (src/core + src/sandbox + pi-durable + SQLite)
  • Gondolin Linux micro-VM per bot is the default (This device disabled).
  • /workspace-only mount, allowlist-only egress + M3b one-shot grants,
    Vault 0600 isolated from VM & model, Owner-only host code.
  • Single source of truth for durability, routines, jobs, approvals, voice.

Contract — src/shared/ + HTTP/SSE/WS
  • Cookie auth (Web / WKWebView) + future scoped Device Bearer (devices.json, 0600).
  • Ephemeral control-plane /api/sync/stream (Stage 2) + Web Push / future APNs.
  • Minimal host-bridge v1 (existing: hello, ready, appearance, badge, open).

Layer 2 — One Adaptive Web UI (web/)
  • Desktop (>= 1024px) = Command Desk (Web + apps/pot-mac).
  • Mobile (<= 767px) = Pocket Jarvis (docs/mobile-ux-plan.md).
  • Shared surfaces: Library Markdown + inline comments, HTML Widgets,
    Live Browser, Settings.

Layer 3 — Thin Apple Shells Sharing Swift 6 PotCore (apps/pot-mac, future apps/pot-ios)
  • apps/pot-mac: WKWebView + host-bridge v1 + Menu Bar π + local/remote modes.
  • apps/pot-ios (Stage 3, requires Apple Developer $99/yr): WKWebView +
    Keychain scoped Bearer + APNs + Share Extension + Gemini Live WS voice.
```

## 3. Remote Access: Pure `cloudflared` Tunnel

Because `pot.hbuu.tech` is already orange-cloud Proxied through Cloudflare, keeping Oracle VPS + Caddy + `frps`/`frpc` duplicates TLS termination and ops surface without preventing Cloudflare from seeing edge traffic.

- **Target network path:** `Client -> Cloudflare Edge (TLS + WAF) -> cloudflared on Home Mac -> http://127.0.0.1:8787`.
- **No Cloudflare Access login wall on `/api/*`:** A login redirect wall breaks Service Worker fetches, SSE reconnects, and native iOS extensions with `302 HTML` instead of `401 JSON`. Rely on Pot auth (Passkey + 10-min one-time tokens + per-IP rate limiting + optional Cloudflare WAF rate-limit/country rules).
- **Mandatory configuration & hardening (PR 0):**
  - Keep `Host: pot.hbuu.tech` (do **not** set `httpHostHeader: 127.0.0.1:8787` in `cloudflared` ingress), set `PI_BOT_EXTERNAL_URL=https://pot.hbuu.tech`, `PI_BOT_TRUST_PROXY=1`, and optionally `PI_BOT_TRUST_CF_CONNECTING_IP=1` (loopback-peer gated, `net.isIP`-validated `CF-Connecting-IP`).
  - Passkey `authChallenges` (`src/web/passkey.ts`): cap per-client pending auth challenges and evict oldest challenge from the highest-count client when at global ceiling so one IP spamming `POST /api/auth/passkey/options` cannot lock out owner sign-in with `429`.
  - Live Voice WS (`src/web/ws-frame.ts`): send server `OPCODE_PING` every `30s` (cleared on close) so muted voice sessions survive Cloudflare's `100s` idle timeout. (SSE already sends `: hb` every `15s`.)
  - Known edge limit: Cloudflare Free/Pro enforces a decimal `100 MB` (`100,000,000` B) request body cap, slightly below Pot's `100 MiB` (`104,857,600` B) media cap.
- If a future requirement demands third-party-blind TLS, keep `docs/remote-access-vps.md` (with `request>headers>Authorization delete` added to Caddy log filtering) and switch DNS to **DNS-only (grey cloud)**.

## 4. Continuity Roadmap (Stage 2 — After Mobile PRs M1–M3)

1. **Unify `seen`/`unread` first:** Today sidebar unread dots and "Mark as unread" live in `localStorage` (`web/src/unread.ts`, `web/src/useSeenSync.ts`), disconnected from `notify.sqlite` `seen_markers` (`src/core/seen-store.ts`). Merge them (with an explicit unread override if "Mark as unread" should sync across devices) before expecting sidebar dots to match between Mac and iPhone.
2. **Ephemeral `/api/sync/stream` (control-plane only, no durable event log):**
   - Emit `{ bootId, seq, topics }` topic invalidations only (`event: reset` on `bootId` change or gap), never full payloads.
   - Replace all five polling loops: `useBotList`, `useRoomList`, `useInboxPolling`, `useJobCount`, and browser-status polling.
   - Add `/api/sync/stream` to `skipSessionRefresh` (`src/web/app.ts`) and debounce `observeCommits` so streaming LLM tokens never flood `cloudflared` or local connections.
   - Use `BroadcastChannel` leader election across same-origin windows so local `apps/pot-mac` (`http://127.0.0.1:8787`, HTTP/1.1 6-connection cap) never stalls `fetch()` with multiple windows open.
3. **Scoped Device Bearer Auth (`devices.json`, `0600`):**
   - Never mix non-browser tokens into `sessions.json`. Store SHA-256 hashes only with narrow scopes (`approval:decide`, `share:send`, `voice:live`, `sync:read`), rate-limited and revocable in Settings.
   - Bypass `checkOrigin` strictly for requests authenticated via `Authorization: Bearer` with no cookie fallback; update `/api/voice/live/ws` upgrade to accept scoped Bearer tokens.
   - Keep `Authorization` stripped from any reverse-proxy logs (`docs/remote-access-vps.md` updated in PR 0).
4. **Cross-device notification clearing:**
   - **Web Push today:** Safari/Chrome require a visible `showNotification()` per push (silent Web Push risks permission revocation). Approving on Mac within `15s` suppresses the push entirely (`DEFAULT_APPROVAL_NOTIFY_DELAY_MS`); foreground PWA clears cards/notifications via `reconcileApprovalNotifications`.
   - **APNs (Stage 3):** Use `apns-push-type: background` + `content-available: 1` for `removeDeliveredNotifications` (subject to Apple `dasd` throttling — best-effort, not guaranteed `< 300ms`).
   - **Security rule — no blind Lock-screen `Allow`:** Redacted notifications carry no URL/command, so APNs Lock-screen actions are limited to **`Deny`** and **`Open to review`** (never `Allow`).

## 5. Native Apple Roadmap (Stage 3)

- **macOS (`apps/pot-mac`):** Independent ~80-line Carbon `RegisterEventHotKey` summoning `showMainWindow` — requires no Accessibility permission and **no** Device Bearer token.
- **iOS (`apps/pot-ios`, reuses `PotCore`):** Thin `WKWebView` wrapping `web/` Mobile UI + native Face ID gate, Keychain scoped Bearer token, APNs (`Deny` / `Open to review` + background clear), Share Extension / Action Button, and **Gemini Live WS background voice only** (`URLSessionWebSocketTask` + `AVAudioEngine`, zero external deps, server-side transcript persistence). Do not bundle OpenAI Realtime `WebRTC.xcframework` into Swift (client-side transcript persistence breaks continuity on backgrounding).
- **Minimal `host-bridge` additions (only when `apps/pot-ios` lands):** Add `signedOut`, `summon`, and `haptic` to `host-bridge`. Skip `insets` (`viewport-fit=cover` already handles safe areas), `titlebarAreaInsetRight` (no custom titlebar), and `fileDrag`.
- **Widgets v2 (separate track, after mobile):** Hybrid `<widget>.html` + `/workspace/<widget>.json` sidecar synced over `postMessage` (`ETag`/`If-Match`, atomic write, `<= 1 MiB`, `connect-src 'none'`, `event.source` check), owner-triggered error feedback, and user-gesture-gated `pi.send`. Zero new tools, zero new SQLite tables.

## 6. Permissions & Alert-Fatigue Policy

Do **not** weaken Pot's P0-6 URL-provenance or full-URL visibility invariants:
- Never relax `web_fetch` provenance on "clean" turns (`pibot.user`, `<vault>` metadata, and user-pasted text are already in context, and `MemoryTaintDoc` sticks on the first search).
- Never create permanent per-bot `"Always allow reading <host>"` grants (query-string exfiltration sink).
- Never fold the full URL/query behind a collapsed `Details` toggle on approval cards (`web/src/approvals.ts`).
- Do not promise rollback/undo on external writes (Todoist/Notion/Gmail/MCP); use delayed execution (`Auto-run in 5s — Cancel` before sending) if friction Reduction is needed later.
- **Root-cause fix for weather/public-data prompts:** Configure `web_search` (SearXNG/Brave/Tavily) for non-Anthropic/custom providers, instruct models in `WEB_ANSWERS_TEXT` to use `web_search` for live facts instead of inventing API URLs for `web_fetch` (PR 0), and add typed read-only App Packs (numeric params only, no free-text query) when structured zero-card data is needed.

## 7. Execution Sequence

1. **PR 0:** This doc + revised `docs/mobile-ux-plan.md` + Caddy `Authorization` redaction doc + `passkey.ts` DoS fix + `ws-frame.ts` 30s server ping + `PI_BOT_TRUST_CF_CONNECTING_IP=1` + `WEB_ANSWERS_TEXT` weather rule.
2. **PR M1–M3:** Mobile UX/DX fixes per `docs/mobile-ux-plan.md`.
3. **Later (after real-device validation):** Unify `seen` -> `/api/sync/stream` -> macOS Global Hotkey -> `devices.json` + APNs + `apps/pot-ios` (when Apple Developer membership is enabled) -> Hybrid Widgets v2.
