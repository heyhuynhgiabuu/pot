# Pot Mobile UX/DX Plan (iPhone PWA + iPad)

> **Status:** Revised after advisor audit (2026-12-24) — target deployment: `https://pot.hbuu.tech` (iOS Safari standalone PWA + iPad landscape split-view). Adapts mission-control usability patterns from Google Antigravity iOS while preserving Pot's design system (`docs/pot-ui-redesign.md`, `docs/design.md`), P0-6 security invariants (full URL always visible on approval cards), strict CSP (`style-src 'self'`, no inline `style={}` or `innerHTML`), and first-load JS budget (`scripts/ui-budget.ts`, ceiling `213,858 B` gzip — ~`4.3 KiB` headroom left from `209,501 B` gzip, so keep new overlays/pickers lazy-loaded via `lazyScreen`).

## 1. Verified Current Mobile Friction

- **Crushed Composer on 375–390px Phones:** `.dock` keeps `padding: 0 24px 16px` (`web/styles/composer.css`) and places `+`, `textarea`, Context Ring, Mic, Live Voice, and Send in one flex row (`web/src/Composer.tsx`), squeezing the typing field down to ~51–110px. (Existing touch rules already size `button.round` / `.composer button.icon-btn` to `44px` and `.voice-btn`/`.live-voice-btn` to `40px`.)
- **Broken Live Browser Touch & Keyboard Control:** `web/src/BrowserPane.tsx` handles only `onWheel` (no touch-drag scrolling) and `onKeyDown` on a `<div>` (never opens the iOS soft keyboard for 2FA or login). `.browser-pane` (`web/styles/browser-pane.css`) lacks `env(safe-area-inset-*)` and uses `28px` `.browser-icon-btn` targets.
- **iOS Keyboard & Safe-Area Gaps:** `web/index.html` has no `window.visualViewport` coordination (`--vvh` / `data-kb-open`), so `100dvh` (`web/styles/layout.css`) lets iOS Safari scroll the top header off-screen when the soft keyboard opens. `InfoPane` (`web/styles/info-pane.css`) and `Sidebar` (`web/styles/sidebar.css`) already handle safe areas; the real missing safe-area insets are `.settings-modal` (`web/styles/settings.css`), `.browser-pane` (`web/styles/browser-pane.css`), and mobile `.undo-toasts` (`web/styles/needs-you.css`, `top: 8px`). Real `< 44px` touch targets: `.queued-btn` (`26px`), `.browser-icon-btn` (`28px`), `.library-delete` (`32px`), `.reaction-chip` (`24px`), `.voice-live-chip`, and `.inbox-actions button`.
- **Desktop-Shaped Modals & Missing Jump-to-Bottom:** `NeedsYouCard`, `CommandPalette` (`max-height: 320px`), `LibraryDocModal`, `LibraryWidgetModal`, and `LibraryMediaModal` render as centered `.modal` boxes with 32px horizontal margins (`web/styles/modal.css`) instead of bottom or full-bleed sheets. `web/src/Chat.tsx` has no floating jump-to-bottom button. `.transcript` keeps 24px side padding (`web/styles/chat.css`), and `.chat-head` hides `.pill-state` at `<= 480px` while reserving 56px on the right for the rarely used Share button (`web/styles/header.css`).
- **Drawer & Top-Left Reach:** `web/src/App.tsx` opens straight to the last chat with bots/rooms/Needs you/Settings behind top-left `.nav-toggle`, and `.sidebar` drawer (`web/styles/sidebar.css`) has no swipe-to-dismiss gesture.

## 2. Explicit Non-Goals (Cut from Antigravity iOS / First-Principles Audit)

- **No "All Devices / Remote Agents / Remote Control" switcher:** Pot connects to one self-hosted server (`pot.hbuu.tech`).
- **No Git Diff / Branch / Worktree view:** Pot is a personal assistant ("Jarvis"), not a coding IDE. Artifacts live in Library (Markdown + inline `<document-comments>`, HTML widgets, media players, and Job transcripts).
- **No Thinking level picker or `/` skills menu in PR M1:** `web/src/api.ts` exposes `PUT /api/bots/:slug/model` and `job-model` only — there is no backend `thinking` API, and the composer `+` menu is attach-only today. Do not conflate net-new backend features with mobile layout polish.
- **No `Deny with note…` backend field:** `src/web/approvals-api.ts` accepts `{ conversation, decision: "allow" | "deny", scope?: "once" | "chat" }` only. Reuse `NeedsYouCard`'s existing `onReply` form instead.
- **No hiding P0-6 full URLs behind a fold:** Full URLs (query strings included) remain directly visible on approval cards (`web/src/approvals.ts`, `web/src/ApprovalCard.tsx`).
- **No native iOS lock-screen interactive `Allow`:** Redacted Web Push and APNs banners cannot show the command/URL being approved; keep approval inside the app (see `docs/apple-continuity-architecture.md`).

## 3. Screen-by-Screen Specification

### Screen 0 — Global Mobile Shell, Keyboard & Safe Area

- Track `window.visualViewport` (`resize` and `scroll`) to toggle `data-kb-open="true"` on `:root` and publish `--vvh` when `window.innerHeight - vv.height > 100`.
- When `data-kb-open="true"` on `<= 767px`, set `.app { height: var(--vvh, 100dvh); padding-bottom: 0; }` so `env(safe-area-inset-bottom)` (~34px on iOS standalone PWAs) does not leave a dead gap above the soft keyboard. Keep `useStickOnResize` calm when the reader is scrolled up (`stick.current === false`).
- Apply `env(safe-area-inset-top/right/bottom/left)` on `.settings-modal`, `.browser-pane`, mobile `.undo-toasts` (`top: calc(8px + env(safe-area-inset-top))`), full-bleed modals, and bottom sheets.
- Raise remaining undersized controls under `@media (hover: none), (max-width: 767px)`: `.queued-btn` (`40px`), `.browser-icon-btn` (`44px`), `.reaction-chip` (`36px`), `.voice-live-chip` (`44px`), `.inbox-actions button` (`44px`), and full-width `44px` `.choices .choice` chips at `<= 767px`.
- Keep `font-size: 16px` on every `input`, `textarea`, and `select` (`web/styles/touch.css`) to prevent iOS Safari focus auto-zoom.
- Keep `BotMenuPortal` top-layer rendering (`web/src/BotMenu.tsx`) intact so menus launched inside `Modal` and `Composer` continue to work; give `.menu-item` `min-height: 44px` and bound `.menu` width to `calc(100vw - 16px)` on touch/narrow viewports.

### Screen 1 — Chat Screen (Header, Transcript, Jump, 2-Tier Composer)

- **Header (`<= 767px`):**
  - Hide `.share-btn` inside `.chat-head` on mobile and keep `.chat-head.with-share` symmetric (`minmax(44px, 1fr) minmax(0, auto) minmax(44px, 1fr)`). Surface a **Share** action inside `InfoPane` for 1:1 bots so the flow stays reachable.
  - On `<= 480px`, keep `.pill-state` visible (do NOT visually hide live state); hide only `.pill-sub` (role subtitle) and `.status-words`.
- **Transcript:**
  - Reduce horizontal padding to `12px` at `<= 767px` (`scroll-padding-bottom: 16px`); expand `.bubble` `max-width` to `88%`.
  - Add a floating `44px` **Jump-to-bottom** button anchored above `.dock`, backed by the single `< 40px` threshold already maintained by `web/src/useChatScroll.ts` (avoid a second competing `IntersectionObserver` sentinel).
- **2-Tier Composer (`<= 767px` only; desktop keeps 1 row):**
  - Reduce `.dock` horizontal padding from `24px` to `8px` (`padding-bottom: 8px`).
  - Wrap `.composer` so `textarea` takes `100%` width on the top row (`order: -1`, `max-height: 120px`), leaving the bottom rail for `[+]` and `[Context Ring]` on the left and `[Mic]` / `[Live Voice]` / `[Send ↑]` / `[Stop ■]` on the right. Add `.has-draft` when text or chips exist so `live-voice-btn` hides and `[Send ↑]` gets room.

### Screen 2 — Live Browser Sheet (`BrowserPane`)

- Add `env(safe-area-inset-*)` padding on `.browser-pane` at `<= 960px` and `44px` `.browser-icon-btn` targets at `<= 767px`.
- Keep desktop single top bar at `> 767px`; at `<= 767px`, keep a compact top bar (`Close`, URL form, `Take control / Release control` pill `>= 40px`) and dock a `44px` bottom toolbar (`Back`, `Forward`, `Reload`, `Keyboard`, `Screenshot`, `More` menu for Downloads/Open external/Close session).
- **Interactive Touch Stage (`touch-action: none`):** For `pointerType === "touch"`, tap `< 8px` sends CDP `click` (with synthetic `click` suppression to prevent double clicks); drag `>= 8px` sends throttled (~50ms) CDP `wheel` (finger up → positive `deltaY`). Reset cleanly on `pointercancel`.
- **Virtual Keyboard Bar:** Real `16px` `<input type="text" autoCapitalize="off" autoCorrect="off" spellCheck={false} />` with `Send text`, `Enter`, `Tab`, and `Backspace` keys (`Input.insertText` / `keydown` via CDP). Auto-open on `login` or `2fa` handoffs on narrow/touch viewports. Note: `Input.insertText` does not emit per-character `keydown`/`keyup` on custom JS-keystroke inputs.
- **Viewport-Resize Freeze (Mandatory):** Freeze `ResizeObserver`'s `POST /api/bots/:slug/browser/viewport` sync while the virtual keyboard bar is open or focused so the iOS soft keyboard never shrinks remote Chrome to ~`390×250px` mid-login/2FA. Re-sync when closed.

### Screen 3 — Needs You Bottom Sheet & Live Voice Dock

- **Focused Approval Sheet (`NeedsYouCard` at `<= 767px`):** Bottom-anchored sheet (`max-height: 88dvh`, top radius `20px`, `env(safe-area-inset-bottom)` footer) with `1 / N` header, `44px` `‹ ›` buttons, horizontal touch swipe between pending items (ignored on `pre`/`input`/`textarea`/`button`/`select`), scrollable ask body (full P0-6 URL, args, and skill body visible directly), and sticky thumb footer reusing the existing `onReply` form.
- **Live Voice Dock (`web/styles/composer.css` at `<= 767px`):** 2-row layout so Row 1 holds mini orb + status/timer + `44px` red `End` button, and Row 2 holds full-width caption + `44px` `Mute` + `44px` voice switcher.

### Screen 4 — Full-Bleed Artifact, Library & Search Sheets + Swipe Drawer

- At `<= 767px`, render `.library-doc-modal`, `.library-widget-modal`, `.library-media-modal`, and `.palette` (`CommandPalette`) full-bleed (`width: 100%`, `height: var(--vvh, 100dvh)`, `border-radius: 0`, full `env(safe-area-inset-*)` padding). Give `.palette` a `flex: 1` scrolling list, `48px` rows, and a `44px` Cancel button.
- Tuck Library file Delete inside each row's `44px` `⋯` menu on `<= 767px` (preserving `BotMenuPortal`) and hide the exposed inline `.library-delete` button to prevent accidental taps while scrolling.
- Add touch swipe-left-to-dismiss on the open mobile `.sidebar` drawer (`>= 56px` dominant horizontal drag, ignoring horizontally scrollable children like `.dock-strip`).
- **iPad split-view:** Keep `INFO_WIDE_QUERY = "(min-width: 1024px)"` (`web/src/info-pane.ts`) so Chat is never squeezed to `298px` beside `272px` sidebar + `330px` InfoPane. (A future `900–1023px` split would need automatic `64px` rail collapse first.)

### Screen 5 — Optional Deferred: Mobile Home Hub & Unified Hash Router

Only build if the swipeable drawer still feels slow on real iPhone usage after PRs M1–M3 ship. Requires first unifying `useHashRoute` (`web/src/useHashRoute.ts`), `Place` (`web/src/settings.ts`), and `openTargetInHash` (`web/src/open-target.ts`, which currently wipes `window.location.hash` via `replaceState`), and keeping new UI lazy-loaded to stay inside `scripts/ui-budget.ts`.

## 4. Web Platform & Browser Support Guardrails

- Follow `AGENTS.md` Baseline rules: Widely available features by default; zero polyfill dependencies.
- `>= 44×44px` hit targets for coarse pointers and `scroll-padding-bottom` on scroll containers covering bottom bars and safe areas.
- Avoid Safari-unsupported `scrollsnapchange` and `container-type: scroll-state`.
- Full English and Vietnamese i18n (`web/src/i18n-vi.ts`). Zero inline `style={}` or `innerHTML`.

## 5. Phased Delivery (Reordered by Real Daily ROI)

1. **PR M1 — Mobile Foundation, 2-Tier Composer & Chat Polish:** `useVisualViewport` (`--vvh` + `data-kb-open` zero bottom inset), safe-area fixes (Settings, Undo toast), touch-target sweep, `12px` chat margins, header cleanup (Share moved into `InfoPane`, `.pill-state` kept on `<= 480px`), 2-tier Composer, and Jump-to-bottom button (`useChatScroll` `< 40px` state).
2. **PR M2 — Live Browser Touch/Keyboard, Needs You Bottom Sheet & 2-Row Live Voice Dock:** Touch-drag CDP scroll + tap guard, `16px` virtual keyboard bar with viewport-resize freeze, bottom-sheet `NeedsYouCard` with horizontal swipe + existing `onReply`, and 2-row `.voice-live-dock`.
3. **PR M3 — Full-Bleed Artifact/Library/Search Sheets, Safe Delete & Swipe Drawer:** Full-bleed `LibraryDoc`/`LibraryWidget`/`LibraryMedia`/`CommandPalette` sheets, Library delete inside `⋯`, `44px` touch `.menu-item`, and swipe-left drawer dismiss.
4. **PR M4 (deferred / optional):** Mobile Home Hub + Bottom Tab Bar + unified `#/` hash router (only if needed after real iPhone testing of M1–M3).

## 6. Verification per PR

- `npm run check` exits 0 with zero warnings.
- `npm run build:ui && node scripts/ui-budget.ts` stays within gzip ceilings (`213,858 B` JS, `43,823 B` CSS).
- Bounded full test suite (`perl -e 'alarm 900; exec @ARGV' -- npm test`) passes.
- Independent fresh `reviewer` clears exact PR head (`Verdict: mergeable`).
- Real-browser E2E (light & dark) at `390×844` (iPhone) and `1280×800` (desktop), plus real iPhone Safari PWA smoke test on `https://pot.hbuu.tech` after deploy.
