# Pot UI Redesign (v5)

> **Status:** **Shipped** (2026-12-07) — spec (`#204`), Slice 1 (`#206`), Slice 2 (`#207`), Slice 3 (`#208`), and Slice 4 (visible `Pot` brand copy alignment). Supersedes the Grok Bot tile grid, star badge, chat header pill, group row framing, composer context/quota indicator, and visible `Stoa` brand copy in `docs/design.md` while keeping the Info Pane, Settings dialog, tokens, and plain-language rules.

## 1. Name & Design Philosophy

- **Finalized product name:** **Pot** (`P` from `pi` + `ot` from `bot`), replacing the tentative name `Stoa`. Internal package names, CLI flags, and env vars (`pi-bot`, `PI_BOT_*`) stay backward-compatible unless explicitly migrated in a later slice.
- **Philosophy:** Combines Mario Zechner's `pi` coding-agent principles — radical minimalism, primitives over chrome, progressive disclosure, BYOK + subscription honesty, and human-in-the-loop control — with `pi-bot`'s everyday-user plain language and existing living-blob animation engine (`web/src/avatar.ts`, `web/src/avatar-gaze.ts`, `web/styles/blob-avatars.css`, `web/styles/avatar-states.css`, `web/styles/connect-apps.css`).
- **Relationship to Grok Bot parity (owner decision 2026-12-07):**
  - **Supersedes:** Grok Bot's multi-row 64 px pinned tile grid, the main-bot star (`★`) badge, the plain chat header pill, and the flat unframed group row.
  - **Keeps:** Grok Bot's clean floating Right Info Pane (`Activity | Library | Jobs`), centered Settings `<dialog>`, `⋯` row/context menus, `Connect apps` 3-logo fan-out pill, and non-technical plain-language copy.

## 2. Living Creatures (`Playful π Walker` & 24-Anchor Primitives)

- **Main bot (`primary: true`):** Uses the custom **`Playful π Walker`** SVG silhouette (`viewBox="0 0 48 48"`, eyes at `[18.2, 15.0, 3.0]` and `[30.2, 15.0, 3.0]`, `--dot-y: 15.0`):
  ```text
  M 5.5,15.2 C 5.5,9.0 11.5,6.8 24,6.8 C 36.5,6.8 42.5,8.5 42.5,14.5 C 42.5,19.2 39.2,21.4 34.8,21.8 L 34.8,33.5 C 34.8,35.8 36.2,36.8 38.4,36.5 C 40.5,36.2 41.8,37.8 41.2,39.8 C 40.4,42.2 37.2,43.2 33.4,42.8 C 28.6,42.2 26.0,39.0 26.0,33.8 L 26.0,22.8 C 24.6,22.9 23.4,22.9 22.0,22.8 L 22.0,35.5 C 22.0,39.8 19.2,42.8 15.6,42.8 C 12.2,42.8 10.6,40.4 11.4,37.2 C 12.2,34.0 12.6,29.5 12.6,22.2 C 8.5,21.6 5.5,19.4 5.5,15.2 Z
  ```
- **No star badge anywhere:** The `Playful π Walker` silhouette alone identifies the main bot across the `π` Dock, Compact Rail, Top Navbar, and Right Info Pane. When the owner runs **Replace with a different bot**, the `Playful π Walker` silhouette moves with the `primary` flag.
- **Sub-bots:** Keep the existing 24-anchor Catmull-Rom geometric primitives (`cloud`, `diamond`, `clover`, `egg`, etc.), delegated pointer gaze tracking (`EYE_TRAVEL = 0.04`, `BODY_FOLLOW = 0.45`), 40 ms staggered hover blink, and all 8 state choreographies (`idle`, `thinking`, `tool`, `streaming`, `retrying`, `done`, `approval`, `error`).

## 3. Sidebar, `π` Dock, Row Menus & Resize Handle

- **Expanded header:** Brand wordmark **`Pot`** alone on the left (no subtitle/tagline). Right side holds two round icon buttons: **Search** (magnifying glass, tooltip `Search (⌘K)`) and **`+`** (New bot or group). No Collapse/Expand button on the header or rail top.
- **`π` Dock:** Replaces the multi-row 64 px tile grid with one compact horizontal shelf: `[ Main Bot (Playful π Walker) | 1px divider | pinned sub-bots ]` with live `watchGaze`. **Zero duplication:** pinned bots appear only in the `π` Dock; unpinned bots appear only under `more bots`.
- **Sections (clean i18n-friendly headers, no right-side badges or counts):**
  - `active` — bots currently working or waiting for approval, with direct jump to their chat.
  - `more bots` — unpinned 1:1 bots.
  - `groups` — group chats.
  - `hidden (N)` — collapsed by default, shown only when at least one bot is hidden.
- **Row layout & `⋯` context menus:**
  - Row timestamps sit inline in the flex title row (`justify-between`) so long bot/group names truncate cleanly on narrow sidebar widths without overlapping dates.
  - Hover, focus-within, or an open menu fades the timestamp and shows the `⋯` button on rows; Dock slots expose a subtle hover corner `⋯` and right-click (`contextmenu`); Compact Rail icons support right-click.
  - Menu items match `web/src/sidebar.ts`:
    - **Main bot (`primary`):** `Rename`, `Settings…`, `Mark as unread` (when not open), `Replace with a different bot`.
    - **Individual sub-bot (`pinned` / `shown` / `hidden`):** `Rename`, `Settings…`, `Mark as unread` (when not open), `Pin` / `Unpin` / `Show in sidebar`, `Hide from sidebar`, separator, `Delete` (disabled while working).
    - **Group chat (`room`):** `Members`, separator, `Delete`.
- **Right-edge resize handle (`web/src/sidebar-width.ts`):**
  - Drag to resize (`220–360px`); drag below snap threshold (`< 160px`) to collapse into the `64px` Compact Rail; drag right past `130px` from Rail to expand.
  - Double-click toggles Expanded ↔ Compact Rail.
  - **Hover-only subtle edge pill (`‹` / `›`)** centered on the divider — invisible at rest (zero visual chrome) and revealed on hover/focus so everyday and trackpad users never get trapped in Compact Rail.
  - `⌘B` / `Ctrl+B` shortcut kept.
- **Compact Rail (`64px`):** Starts directly with `Playful π Walker` at the top, hairline dividers separating Main Bot / Sub-bots / Groups, and floating hover preview cards explicitly distinguishing `1:1 bot` vs `Group · N`.
- **Footer:** Account/Settings button + `Connect apps` pill preserving the 3-logo fan-out animation.

## 4. Unmistakable 1:1 Bot vs Group Chat Distinction

| Surface | 1:1 Bot | Group Chat |
|---|---|---|
| Avatar framing | Free-floating living blob (no enclosing box) | Rounded-square group badge frame (`rounded-xl`, surface + hairline border) holding the member fan-stack + corner member-count pill (`3`, `2`, `1`) — even a 1-member group never resembles a 1:1 bot |
| Sidebar `⋯` menu | Bot actions (`Rename`, `Settings…`, `Mark as unread`, `Pin`/`Unpin`, `Hide`, `Delete`) | Group actions (`Members`, `Delete`) |
| Top Navbar right | `[Browser globe]` + `[⋯]` | `[⋯]` only (no Browser globe, no Share) |
| Right floating panel | `Activity \| Library \| Jobs` (64 px living avatar) | **Members** (view, remove, and add bots) |
| Composer | `[+]`, input, optional `[Context & Quota Ring]`, `[Voice Mic]`, `[Realtime Voice]`, `[Send ↑]` | `[+]`, input, `[Voice Mic]`, `[Send ↑]` (no Realtime Voice, no Context & Quota ring) |

## 5. Top Navbar Identity — `Peeking Notch`

- **Borderless floating bar:** Soft top fade (`linear-gradient`) over the scrolling transcript instead of a hard bottom border.
- **Centered tactile pill (`#btn-header-info`):**
  - The Living Avatar (`40px` main bot / `36px` sub-bot, or Group badge) peeks slightly above the pill's top edge (`margin-top: -10px`), with live `watchGaze` eye-tracking, hover tilt (`-6deg`), and staggered blink when idle.
  - Compact two-line stack inside the pill:
    - Line 1: `Name` + colored live-state dot and short state (`idle`, `running tool`, `waiting for approval`, etc.; or member count for groups).
    - Line 2: bot role (`main assistant`, `web & release watcher`, etc.; or `Group chat` for groups).
- **Single Info Pane trigger:** No redundant right-hand Info Pane icon button. Clicking the Peeking pill toggles the Right Panel (`aria-pressed`). Its right chevron `›` stays hidden at rest (keeping the centered pill symmetric) and slides in smoothly only on hover, keyboard focus, or while the Right Panel is open.

## 6. Composer — Provider-Aware Context & Quota / Spend Indicator

- **No permanent monospace statusline under the composer.**
- **Inline 18 px radial ring:** Sits inside the composer on 1:1 bots only (immediately before Voice Mic), governed by a new **`Settings › General › Appearance › Context & quota indicator`** control with three modes:
  - `Off` — always hidden (Chat length stays reachable in the Right Info Pane / Bot Settings).
  - `Auto` — hidden at rest; auto-surfaces in warning/error color once chat length reaches 50% (error at 85%) or subscription quota / API spend reaches 70% used (error at 90% or limit warned/reached).
  - `On` — always visible on 1:1 bots.
- **Lazy-loaded popover (3 honest sections grounded in real `pi-bot` + `@earendil-works/pi-ai` data):**
  1. **Context Window (`GET /api/bots/:slug/context`, `src/core/context-info.ts`):** `% used`, `used / window` tokens, horizontal bar with the `autoAt` auto-compact threshold tick, active model label, message count, and inline **`Compact now`**. Never fabricates an `Instructions vs Conversation` breakdown unless the backend measures it.
  2. **Usage / Quota (`src/core/usage.ts` `billing: "plan" | "api"` + `@earendil-works/pi-ai` `isSubscription` & `StreamOptions.onResponse` at `node_modules/@earendil-works/pi-ai/dist/types.d.ts:75,115`):**
     - **Subscription with rate-limit headers** (e.g. `anthropic` Claude Pro/Max, `openai-codex` ChatGPT Plus/Pro): `5h limit` and `Weekly limit` `% left`, reset time, and mini radial rings — captured passively from HTTP response headers via `onResponse` (zero extra polling requests; closed vocabulary, zero secrets persisted).
     - **Subscription without quota headers** (e.g. `kimi-coding`, `xai`, `meta`, `github-copilot` when window headers are absent): honest `Included in plan · Xk tokens · N calls this week` (never fake percentage rings).
     - **API Key (`billing: "api"`):** `Bot weekly spend` (`BotLimitState`) and `Workspace monthly spend` (`LimitState`) in USD with progress bars and reset dates.
  3. **Footer (1 line):** `Bot's computer: Running / Asleep` + `Usage settings ›`.

## 7. Implementation Slices & Guardrails

1. **Slice 1 — Sidebar & Living Creatures (`#206`, shipped):** `Playful π Walker` main-bot silhouette (remove `★`), `π` Dock, clean section headers (`active`, `more bots`, `groups`, `hidden`), flex row timestamps, Dock corner `⋯` menu, and hover-only edge pill on `sidebar-resizer`.
2. **Slice 2 — `Peeking Notch` Top Navbar & Group Badge Frame (`#207`, shipped):** Borderless floating `Peeking Notch` pill with role line, hover-only `›` chevron, header `watchGaze`, removal of redundant right-hand Info Pane toggle, and rounded-square group badge frame with corner member count across Sidebar/Rail/Navbar/Members pane.
3. **Slice 3 — Provider-Aware Context & Quota / Spend Indicator (`#208`, shipped):** Passive `onResponse` quota-header capture (closed vocabulary, in-memory/state without secrets), `Settings › General › Appearance › Context & quota indicator` (`off` / `auto` / `on`), inline 18 px radial ring in `Composer.tsx`, and lazy-loaded popover chunk.
4. **Slice 4 — Brand Copy Alignment (shipped):** Visible `Pot` title/sidebar/manifest/auth/PWA alignment while keeping `pi-bot` package/CLI/env backward compatibility.

**Guardrails (every slice):**
- First-load JS stays under `node scripts/ui-budget.ts` ceiling (Context & Quota popover is lazy-loaded).
- Zero inline `style={}` or `innerHTML` (CSP `style-src 'self'`); CSS follows `@layer tokens, base, components` (`docs/css-structure.md`).
- Full English and Vietnamese i18n coverage (`web/src/i18n-vi.ts`).
- `npm run check`, `npm test`, independent review, and Devin E2E QA (light & dark) before merge.
