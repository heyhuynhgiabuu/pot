# Browser Automation & Live Handoff Design (P2-2)

Status: **D1–D4 approved by owner (2026-12-05). Slices 1–4 implemented.** Addresses the top capability gap from
`docs/app-packs-and-extensions-design.md` §6 and `PLAN.md` ("Open problems: Vault login", "Deferred: Browser automation
& upgraded `vault_login`").

---

## 1. Problem & Why `web_fetch` Alone Is Not Enough

Today pi-bot has no real browser runtime:

- `web_fetch` (`src/core/web.ts`) is a pure `node:http`/`https` GET client that strips static HTML to plain text. Any
  JS-rendered SPA (banks, Shopee/Lazada/TikTok Shop Seller Center, tax/ERP portals, booking sites, seat maps, internal
  dashboards) returns an empty shell or "Please enable JavaScript".
- `vault_login` (`src/core/vault-login.ts:17-18`, folded into `web_fetch.login`) parses static `<form>` HTML only. It
  cannot fill JS/React login forms, handle two-step email-then-password flows, pause for 2FA/OTP/CAPTCHA, or keep
  authenticated sessions across server restarts (`cookie-jar.ts` is memory-only).
- There is no live **Browser Side Pane** where the owner can watch what a bot is doing on a site or step in directly to
  complete 2FA, OTP, CAPTCHA, or payment challenges.

**Complementary division of labor (zero overlap):**
- `web_fetch` remains the fast (~50 ms, 0 MB browser RAM) reader for static articles, docs, JSON, and RSS.
- `browser` launches lazily only when a page requires JavaScript rendering, interactive UI steps, JS-rendered Vault
  sign-in, or human-in-the-loop handoff. When `web_fetch.login` encounters a JS-rendered sign-in form, it tells the
  model to use `browser(action: "open")` + `browser(action: "fill_login")`.

---

## 2. Brutal Engine & Architecture Comparison

Evaluated against pi-bot's non-negotiable invariants: Node 24 native runtime, minimal dependencies (`AGENTS.md` exact
pins + `--ignore-scripts`), socket-level SSRF & DNS-rebinding defense, server-side Vault password injection (never
visible to model/VM/logs), per-bot isolation, and live human handoff without heavy VNC/Xvfb containers.

| Option | Deps & Footprint | Security (SSRF / Debug Port / Secrets) | Agent Quality (SPA / Refs / Live View) | Human Handoff (2FA / CAPTCHA) | Verdict for pi-bot |
|---|---|---|---|---|---|
| **1. Raw CDP over `--remote-debugging-pipe` (stdio FD 3/4) to system Chrome/Chromium + Node 24 in-process SSRF CONNECT proxy** | **0 npm deps.** Reuses installed Chrome/Chromium (`scripts/chrome.ts` `findChrome()`) + Node 24 built-in `net`/`http`/pipes. **0 MB** added to `node_modules`. | **S+:** Zero TCP debug ports opened (immune to local/DNS-rebinding CDP hijack). In-process CONNECT proxy pins DNS once via `resolvePublic` on every TCP socket + disables WebRTC UDP leaks. Vault passwords injected server-side via CDP `Input.insertText`. | **A+:** Native `Accessibility.getFullAXTree` for compact `@e1` ref snapshots (~10x fewer tokens than HTML), `Target.createBrowserContext` per bot, `Page.startScreencast` + `Input.dispatchMouseEvent`/`KeyEvent` (`isTrusted: true`). | **S+:** Native JPEG frame stream + raw human click/type/scroll injection via CDP with zero Xvfb/VNC. | **RECOMMENDED (#1)** behind a clean `BrowserEngine` seam. |
| **2. `playwright-core` connecting to system Chrome/Chromium** | ~20–30 MB npm package + internal driver layer (still needs system Chrome or 300 MB bundled binary). | **A:** Context isolation is strong, but `page.route()` does **not** prevent socket-level DNS rebinding and misses some subresources/WebSockets — we still must build our own local CONNECT SSRF proxy AND still use `newCDPSession()` for screencast/handoff. | **S:** Best-in-class auto-waiting, shadow DOM piercing, iframe locators, downloads. | **A:** Uses CDP `newCDPSession` underneath anyway. | **Runner-up (#2).** Swap behind `BrowserEngine` only if raw CDP iframe/shadow-DOM edge cases become painful. |
| **3. `puppeteer-core`** | ~5–10 MB npm deps (`ws`, etc.); Chromium-only. | **B+:** Still requires our own local CONNECT SSRF proxy and raw CDP for screencast/AX tree. | **B+:** No Playwright auto-wait locators and no `@e1` AX-tree snapshot — forces writing the same helpers anyway. | **A:** Same CDP screencast. | **Rejected** — pays npm dep cost without Playwright's locator advantage. |
| **4. `agent-browser` (Vercel) / `PinchTab` (external CLI daemon)** | External Rust or Go binary to ship/install per OS & arch. | **C (Deal-breaker):** External process breaks pi-bot's single-process trust boundary for host-side Vault injection (risks leaking passwords across CLI/IPC), breaks per-action Approval Cards, and cannot share pi-bot's DNS-pinned proxy. | **A+ (Pattern to steal):** `@e1` ref-based accessibility snapshot (`button "Sign in" [@e1]`) is the cleanest LLM browser grammar available. | **B:** Built for terminal coding agents, not an embedded web split-pane. | **Steal `@e1` AX-tree pattern; reject external binary.** |
| **5. `Lightpanda` (Zig headless engine)** | External Zig binary (young ecosystem, incomplete layout/CSS/Canvas). | **B:** CDP-compatible, low RAM. | **C+:** No pixel rendering means broken visual SPAs and zero screenshots. | **F:** Cannot stream visual frames for 2FA/CAPTCHA human handoff. | **Rejected** as primary (everyday sites need real rendering). |
| **6. `WebDriver BiDi`** | W3C standard still maturing across browsers. | **B:** Fragmented proxy/network control. | **C+:** Lacks standardized `Page.startScreencast` and full AX-tree parity today. | **C:** No native screencast standard. | **Rejected for now.** |

**Honest trade-off of Option 1 (Raw CDP) vs Option 2 (`playwright-core`):**
- With Raw CDP we own ~400–550 lines of focused engine code (`browser-cdp.ts` pipe transport, `browser-ax.ts` AX-tree
  ref builder + `DOM.resolveNode`/`DOM.getBoxModel` click/type helpers, basic settle-wait after click/navigation).
- Because both `playwright-core` and Raw CDP need our own **in-process SSRF CONNECT proxy** and our own **CDP
  screencast/input bridge**, Raw CDP eliminates ~25 MB of third-party driver overhead and opens **zero TCP debug ports**.
- Wrapping it behind an internal `BrowserEngine` interface guarantees we can plug in `playwright-core` later without
  changing the `browser` tool, approvals, Vault fill, or UI.

---

## 3. Security Architecture & Threat Model (Fail-Closed)

1. **Zero exposed CDP port:**
   - Launch Chrome with `--remote-debugging-pipe` (`stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"]` — FD 3 write,
     FD 4 read, `\0`-delimited JSON-RPC). No `--remote-debugging-port` is ever opened on loopback or LAN.
   - Launch flags disable risky side-channels: `--headless=new`, `--no-first-run`, `--no-default-browser-check`,
     `--disable-background-networking`, `--disable-sync`, `--disable-extensions`,
     `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, `--mute-audio`.
2. **Socket-level SSRF & DNS-rebinding defense (`src/core/browser-proxy.ts`):**
   - pi-bot starts a lightweight in-process HTTP + `CONNECT` proxy bound strictly to `127.0.0.1:0` with a per-launch
     random proxy auth token (`Proxy-Authorization` handled cleanly via CDP `Fetch.authRequired`, never leaked on the
     command line if auth is used, or loopback-bound ephemeral port verified per-process).
   - Chrome launches with `--proxy-server=http://127.0.0.1:<port>` and `--proxy-bypass-list=<-loopback>` (so even
     `localhost` / `127.0.0.1` traffic is forced through the proxy and rejected!).
   - On every HTTP request and `CONNECT` tunnel, the proxy resolves DNS **once** via `resolvePublic` (reusing
     `src/core/web.ts`'s IPv4/IPv6/IPv4-mapped private, loopback, link-local, and cloud-metadata blocks) and opens the
     outbound TCP socket directly to the validated IP.
   - Top-level navigations to non-HTTP(S) schemes (`file://`, `chrome://`, `javascript:`, `data:`) are refused before
     calling `Page.navigate`.
   - **Result:** Hostile JS on a visited page (`fetch`, XHR, WebSocket, `<img src>`, redirects, DNS rebinding) can never
     reach pi-bot (`127.0.0.1:8787`), local LAN devices, or `169.254.169.254`.
3. **URL Provenance & Read/Write Approval Gate:**
   - `open(url)`: enforces the same URL-provenance rule as `web_fetch` (`src/core/web.ts`) — allowed automatically only
     if the URL appeared in a user message or verbatim `web_search` result (or short no-query path on an already-seen
     host, or a host explicitly allowed in this chat via **Allow \<host\> in this chat** on an interactive `GET`/`OPEN` card);
     otherwise raises an inline `Approval.kind: "web"` (`method: "OPEN"`) card showing the full URL directly (Option A).
     Off-host top-level redirects/navigations on non-exact opens are blocked via CDP `Fetch.enable` (`Document` frame).
   - **Read actions** (`snapshot`, `scroll`, `back`, `wait`, clicking non-submitting tabs/links on the current origin):
     run without interrupting the user; clicking an unproven cross-origin link raises an `OPEN` approval card, and
     top-level off-host navigations during `act` are gated.
   - **Mutating / external side-effect actions** (clicking `type="submit"` or buttons with mutating labels like Buy, Pay,
     Order, Send, Delete, Confirm, Publish, Submit, or cross-origin form submission): raise an inline **Permission Card**
     (Option A: page URL + action + target element label directly on the card, zero `<details>` fold) before clicking.
   - **Routine turns:** strictly read-only. Any action requiring an approval card or human handoff is refused cleanly.
4. **Server-side Vault Credential Injection (`fill_login`):**
   - Preserves all 4 fail-closed gates of `src/core/vault-login.ts`:
     1. Item exists as a `login` in Vault.
     2. HTTPS-only + registrable-domain binding (`hostMatchesWebsites`) verified against the live top-frame URL.
     3. First use by a bot raises an approval card (`vault-grants.ts`).
     4. Server locates the username/email and password inputs via CDP DOM/AX inspection, focuses each, and injects text
        via `Input.insertText`. Passwords never reach the model, VM, transcript, screenshots, or logs.
5. **Untrusted Data Boundary:**
   - Every AX snapshot and extracted text block returns wrapped in `<untrusted-web>` framing with BiDi controls
     stripped. Page text is data only and can never grant permissions, trigger approvals, or invoke `fill_login`.
6. **Human-in-the-Loop Handoff (Never Bypass CAPTCHA / 2FA / Payment):**
   - On CAPTCHA, 2FA/OTP, complex OAuth, or payment flows, the bot calls `handoff(reason, message)`, pauses its turn,
     and surfaces **Needs you** + the **Live Browser Side Pane**.
   - While the owner has control, no keystrokes or frames are written to disk or sent to the model. Only when the owner
     clicks **Continue** does the bot take a fresh AX snapshot and resume.

---

## 4. Tool Contract (`browser` — 1 Server Tool, Max Tools 14 → 15)

A single server-side tool `browser` (requires owner approval under `AGENTS.md` tool rule), declared `replay: "unsafe"`
because browser state and interactions have side effects:

| Action | Arguments | Behavior & Output |
|---|---|---|
| `open` | `{ action: "open", url: string }` | Validates scheme + URL provenance (approval card if needed), navigates, waits for load/settle, returns URL + title + compact AX snapshot (`gen`). |
| `snapshot` | `{ action: "snapshot", focus?: "interactive" \| "all" }` | Captures `Accessibility.getFullAXTree`, prunes noise, assigns generation-scoped refs (`@e1`, `@e2`, …), returns compact untrusted-framed text (`<= 256 KB`, typically 500–2,000 tokens). |
| `screenshot` | `{ action: "screenshot" }` | Captures viewport JPEG and returns an `image` content block + URL/title (for visual inspection of charts, seat maps, layout/QA). Never permitted while Vault credentials are being filled. |
| `tabs` | `{ action: "tabs", op: "list" \| "switch" \| "close", tabId?: string }` | Lists, switches, or closes tabs inside the bot's `BrowserContext` (capped at max 3 tabs per bot so `target="_blank"` links or popups do not strand the bot on an old tab). |
| `viewport` | `{ action: "viewport", preset: "desktop" \| "mobile" }` | Switches the active tab viewport between `desktop` (`1280×800`) and `mobile` (`390×844`). |
| `act` | `{ action: "act", kind: "click" \| "hover" \| "type" \| "select" \| "press" \| "scroll" \| "back" \| "reload" \| "wait", ref?: string, gen?: number, text?: string, clear?: boolean, value?: string, key?: string, direction?: "up" \| "down", ms?: number }` | Rejects stale `gen` (forces fresh `snapshot` after DOM/URL change so the model never misclicks). Enforces mutating-action approval gate (`Approval.kind: "web"`, `method: "ACT"`). Returns concise outcome + updated URL/title. |
| `fill_login` | `{ action: "fill_login", item: string }` | Server-side Vault fill on the active HTTPS sign-in page (domain-bound + first-use approval). Returns confirmation or plain refusal reason; never returns secrets. |
| `upload` | `{ action: "upload", ref: string, gen: number, path: string }` | Sets a file on `<input type="file">` from the bot's own `/workspace` (strictly contained via `resolveContainedWorkspaceFile` + symlink check). Always raises an inline Approval Card (`Approval.kind: "web"`, `method: "UPLOAD"`) because uploading sends data out. |
| `handoff` *(Slice 3)* | `{ action: "handoff", reason: "login" \| "2fa" \| "captcha" \| "payment" \| "other", message: string }` | Pauses the turn cleanly, notifies owner (`Needs you` + opens Browser pane prompt), waits until owner clicks **Continue** or **Cancel**. |
| `close` | `{ action: "close" }` | Saves per-bot `0600` session cookies/storage (Slice 2), closes the bot's `BrowserContext` cleanly. |

**Intentionally omitted:** arbitrary page JavaScript `eval`. Running model-supplied JS inside an authenticated page
creates a wide prompt-injection and cookie/DOM exfiltration surface and is unnecessary for everyday sites covered by
AX snapshots, typed `act` actions, `screenshot`, and `fill_login`.

---

## 5. Session Isolation, Persistence & Resource Limits

- **Lazy single Chrome process:** 0 MB RAM until a bot actually calls `browser`. Auto-shuts down after 5 minutes with no
  active bot contexts.
- **Per-bot isolation:** Each bot gets its own `Target.createBrowserContext` (separate cookies, cache, storage). Max 3
  tabs per bot, max 3 concurrent bot browser contexts install-wide.
- **Persistent sessions (`0600`):** On navigation settle / `close` / server shutdown, save per-bot cookies (and
  non-empty origin `localStorage` entries) atomically at `0600` under `<dataDir>/state/browser-sessions/<slug>.json`.
  Restored on next `browser.open`. Deleted automatically when a bot is deleted, plus a **"Clear browser data"** button
  in Bot Settings.
- **Hard caps:** 15 s navigation timeout, 10 s action timeout, 256 KB max snapshot size, 0 FPS screencast when the
  Browser pane is closed, 2–4 FPS JPEG (quality 65, viewport `1280×800`) when open.

---

## 6. Web UI Design (Antigravity-Inspired, Pi-Bot Native)

1. **Chat Timeline:**
   - Browser steps render as plain-language inert rows inside the existing bounded scrollable drawer (`Opened
     shop.example.com`, `Clicked Sign in`, `Filled saved login for shop.example.com`, `Waiting for you in Browser`) —
     never raw CSS selectors, XPaths, or CDP JSON.
   - Live status row shows `Opening shop.example.com…` / `Using browser…` / `Waiting for you in Browser…`.
2. **Live Browser Side Pane (lazy chunk, zero WebSocket server dep):**
   - Reuses `.workspace` split-pane layout (sibling of `InfoPane`), loaded lazily via `lazyScreen` so first-load JS
     stays under the `213,858 B` budget.
   - When a bot has an active browser session, a compact pill appears in the chat header (`Browser · shop.example.com`).
   - **Frame streaming via SSE:** `GET /api/bots/:slug/browser/stream` streams JPEG frames (base64 or frame-id fetch via
     `GET /api/bots/:slug/browser/frame/:seq` — using same-origin `/api/.../frame/:seq` avoids even widening CSP
     `img-src` beyond `'self'`!). Zero new WebSocket server dependency; inherits existing cookie auth and CSRF Origin
     checks automatically.
   - **Human input relay:** `POST /api/bots/:slug/browser/input` forwards mouse (`click`, `move`, `wheel`) and keyboard
     (`keydown`, `text`) events to CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` **only** while the owner
     has **Take control** enabled or the bot is paused in `handoff`.
   - **Pane controls:** Back, Reload, read-only URL bar (origin highlighted), **Take control** toggle, **Done —
     continue** button (during handoff), **Expand / Restore** full-screen toggle, Close.
   - **Adaptive full-bleed viewport:** `ResizeObserver` on `.browser-stage` posts CSS dimensions + DPR to
     `POST /api/bots/:slug/browser/viewport`, updating CDP `Emulation.setDeviceMetricsOverride` so the website fills
     the pane edge-to-edge without letterboxing (split-pane, expanded full-screen, and mobile).
   - **Mobile (`390×844`):** Opens as a full-screen `100dvh` sheet matching Connect Apps & Info Pane.
   - **UI invariants:** Zero `style={}` props, zero `innerHTML`, CSP `style-src 'self'`.

---

## 7. Phased Build Slices

1. **Slice 1 — Core Engine, SSRF Proxy & Headless Read (`open`, `snapshot`, `screenshot`, `tabs`, `viewport`, `close`):**
   - `src/core/browser-proxy.ts` (in-process DNS-pinned CONNECT/HTTP SSRF proxy + adversarial tests: loopback, LAN,
     IPv6, IPv4-mapped, metadata `169.254.169.254`, DNS rebinding).
   - `src/core/browser-cdp.ts` (`--remote-debugging-pipe` JSON-RPC client, lazy Chrome lifecycle, idle timeout,
     `BrowserEngine` interface).
   - `src/core/browser-ax.ts` (`Accessibility.getFullAXTree` → compact `@e1` ref snapshot + generation tracking +
     `<untrusted-web>` framing).
   - Wire read-only `browser` actions (`open`, `snapshot`, `screenshot`, `tabs`, `viewport`, `close`) with URL-provenance
     gate + restart test.
2. **Slice 2 — Interactive Actions, Approval Gate, Vault `fill_login`, `upload` & Persistent `0600` Sessions:**
   - `act` (`click`, `hover`, `type` with `clear`, `select`, `press`, `scroll`, `back`, `reload`, `wait`) with stale-`gen`
     rejection and mutating-action Permission Card (Option A).
   - `fill_login` (server-side CDP Vault injection, domain-bound + HTTPS + first-use approval + zero-leak tests).
   - `upload` (bot `/workspace`-contained file input + symlink guard + Approval Card).
   - `src/core/browser-sessions.ts` (`0600` atomic cookie/storage persistence + Bot Settings "Clear browser data" +
     restart durability test).
3. **Slice 3 — Human Handoff & Live Browser Side Pane:**
   - `handoff` action + `Needs you` integration + durable pause/resume across UI reload.
   - `src/web/browser-api.ts` (SSE frame stream, same-origin frame endpoint, CSRF-checked input relay, continue/cancel).
   - Lazy `web/src/BrowserPane.tsx` + `web/styles/browser-pane.css` (Desktop split pane + Mobile `100dvh` sheet +
     real-browser E2E QA in Dark & Light).
4. **Slice 4 — Site Playbooks:**
   - Bundled `site-playbooks` skill guidance combining `skill` + `browser` (read-only routine playbooks + interactive
     owner-supervised workflows).

---

## 8. Owner-Approved Decisions (2026-12-05)

All four decisions were approved by the owner on 2026-12-05 ("ok nghe hợp lý chốt"):

- **D1 — Engine (approved):** Zero-dependency Raw CDP (`--remote-debugging-pipe`) behind `BrowserEngine`, keeping
  `playwright-core` swappable later without changing the tool or UI.
- **D2 — Tool budget (approved):** Add **1 new server tool `browser`** (max built-in tools 14 → 15 per `AGENTS.md`).
- **D3 — Chrome binary (approved):** Reuse installed Chrome/Chromium (`findBrowserChrome()`, with a clear install hint
  if absent) instead of auto-downloading Chromium on `npm install`.
- **D4 — Delivery order (approved):** Build **Slice 1 → Slice 2 → Slice 3** (then Slice 4) sequentially.
