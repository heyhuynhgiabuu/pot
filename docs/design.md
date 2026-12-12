# pi-bot UI design rules (M2.2b, 2026-11-16)

Synthesised from `docs/research/ui-survey.md` (nuphos, suparagent, OpenMausBot, kwant, gawkbot) and
`docs/ux-tool-groups.md` (timeline). Users are non-technical: **reduce confusion first, then look calm**. These are
rules; `test/web/design.test.ts` enforces the mechanical ones.

> **Pot UI redesign (v5) shipped (2026-12-07):** `docs/pot-ui-redesign.md` is now shipped in `web/` (`#206` Slice 1,
> `#207` Slice 2, `#208` Slice 3, and Slice 4 brand alignment), superseding the Grok Bot-parity sidebar tile grid,
> main-bot star badge, chat header pill, group row framing, composer context/quota indicator, and visible `Stoa` brand
> copy with `Pot` while keeping the layout, Info Pane, Settings dialog, tokens, and plain-language rules below.

## 0. The shell (M7a, `docs/m7-design.md`)
The page is an installable app: `web/index.html` links the manifest, the icons and the theme colours (light/dark
`--canvas`) and sets `viewport-fit=cover`, so `.app` pads itself with `env(safe-area-inset-*)` and the fixed layers
(the sidebar drawer, the info pane) add their own; under 768px or on touch, fields are 16px (no iOS focus zoom).
**Touch targets (M7c):** on a touch screen or below 768px the controls a finger aims at are at least 44px in both
directions — the message actions (26px with a mouse, three in a row), the composer's send and "+" buttons, the chat
header's icon buttons, and the notification controls (Settings' Enable/Disable, a bot's Notify switch).

## 1. Places
Two places only: the **sidebar** (bots) and one main area, the **chat** (one column). **Settings** (§5) is a dialog
over them, not a third place: the chat stays on screen behind it, dimmed and inert. Settings never sit in the chat header
or the chat body. No tabs row: memory, usage, network and the bot's description are sections of the bot's Settings page.
(M2.7 removed the right-hand bot panel; the Grok screen 35 revision made Settings a dialog.)

## 2. Tokens (one file, `web/styles/tokens.css`; semantic names only; light + dark via `prefers-color-scheme`)
Base = nuphos warm neutrals (Apache-2.0 values), status from suparagent.

| token | light | dark |
|---|---|---|
| `--canvas` (sidebar, app) | `#F5F4F2` | `#141312` |
| `--sheet` (chat, settings) | `#FCFBF9` | `#1A1917` |
| `--raised` (composer, cards, menus) | `#FFFFFE` | `#242321` |
| `--sunken` (code, inputs, rules) | `#EEECE8` | `#272624` |
| `--ink` / `--ink-2` / `--ink-3` | `#1C1A17` / `#5C5852` / `#69645D` | `#F2F0EC` / `#B8B4AD` / `#A09C95` |
| `--line` (control borders only) | `#E2DFDA` | `#33312E` |
| `--link` (the only blue) | `#2F4F7F` | `#7C9CCB` |
| `--ok` / `--warn` / `--bad` | `#17703F` / `#8F5200` / `#B92B27` | `#4CC38A` / `#E5A03A` / `#FF7B7B` |
| `--attention` (needs you) | `#B83A0A` | `#F47A3F` |
| `--hover` / `--selected` | ink at 4% / 7% | white at 5% / 8% |
| `--user-bubble` | `#EBE7DD` | `#2A2A30` |

- Primary action = ink background with sheet text (no brand colour). Status colours only for status.
- **No divider lines between areas**: canvas vs sheet surfaces separate them. Borders only on controls and raised cards
  (0.5–1px `--line`).
- Shadows only on floating/raised things: `0 1px 2px rgb(0 0 0/.06), 0 8px 24px -12px rgb(0 0 0/.18)` (light), stronger
  in dark.
- Radii: 6 (menu rows, chips inside), 8 (rows, fields, buttons), 12 (cards, menus, settings sections), 16 (bubbles),
  22 (composer), 999 (pills, avatars).
- Type: system UI stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`), mono
  `ui-monospace, "SF Mono", Menlo, monospace`. Scale: meta 12/16 · body 13/20 · row name 14/20 500 · chat 15/24 ·
  section 17/24 600 · title 20/28 600 (-0.01em). Weights 400/500/600 only. `tabular-nums` for times and counts.
- Spacing 4, 8, 12, 16, 20, 24, 32. Motion 120 ms (hover, colour/opacity only), 180 ms (open), easing
  `cubic-bezier(.22,1,.36,1)`, never scale from 0 (start at 96%), all off under `prefers-reduced-motion`.
- CSS dimension tokens used by Needs you and the shared approval text: `--text-meta` (12px), `--text-body`
  (13px), `--leading-body` (20px), `--space-xs/sm/md` (4/8/12px), `--radius-menu-item/field/card` (6/8/12px),
  `--border-width` (1px), `--focus-inset` (−2px, the inset ring used on menu rows),
  `--menu-min-width` (200px, existing bot menu), `--dialog-wide` (560px, existing wide modal), and
  `--code-preview-max-height` (320px, existing approval preview).
- Contrast: body text ≥ 4.5:1 on its surface, `--ink-3` included (test).

## 3. Sidebar (272px by default, 220–420px by drag or keys; ⌘B for the rail; ⌘K for Search; below 768px a drawer)
- No title and no New bot button (`docs/grok-parity-plan.md` §4 decision 1, P1a; the product name stays in the HTML title, the
  signed-out screen and the sign-in pages). Adding a bot is the "+" at the top right (P1c, below), and **Add new bot** in
  the rail's footer.
- The main bot is the **first, centred tile**, above everything (it is never pinned or hidden; P1c, Grok Bot S37: its own
  one-tile row, `<ul class="tiles main-tile" aria-label="Main bot">`, centred, so it reads as the bot you talk to first).
  Below it the **pinned bots as tiles**
  (P1b, `docs/grok-parity-plan.md` §5, Grok Bot S31: tiles that fill the row and adapt to the sidebar's width — three across at
  the default width, two when it is narrow (user 2026-11-19, as Grok Bot does on resize) — a 64px avatar with the name
  below, 12px `--ink-2`, one line, truncated — in the manual order, no heading, no count; the primary bot is the grid's
  first tile and a tile has no ⋯ button (right-click and the ContextMenu key open its menu; user 2026-11-19), then **one flat list** of the rest,
  then a collapsed **Hidden** group at the bottom. **The order is the user's** (P4, `docs/grok-parity-plan.md` §8): each group
  follows the server's `position` (`GET /api/bots` sends bots in creation order and each carries `position`, its index in
  the manual order; the client sorts by it, never by array order). The status sections are gone: a working, failed or
  waiting bot does not float, it keeps its row and shows the state in the row — the status dot and the second line. The
  rail, ⌘1–9, the palette and Settings' bot list read the same order. The row's
  own second line says what is happening — "Waiting for your OK" in `--attention` (the words carry it; the colour only agrees), the
  same state on its tile and its rail avatar for a screen reader and as an `--attention` dot, from `GET /api/approvals`
  (read at start, after a decision, when a card is raised, and every 30 s while the tab is visible). A tile is a button like a row (`aria-current` when it is the open bot, the same "⋯" menu, right-click and
  the ContextMenu key) and carries the state in words for a screen reader (", working", ", didn't finish") since the
  status dot alone is not enough; the star badge there has no `title` (the tile's own text already names the bot).
- **The rail's divider** (user 2026-11-19, Grok Bot S5): one 1px `--line` under the pinned group (main bot + pinned bots), with the rooms and the unpinned bots below it, shown whenever the pinned group is not empty and something sits below; decorative (`aria-hidden`), the list order carries the meaning.
- **Width** (P1b, Grok Bot S1): the column is `--sidebar-width` on the app grid — 272px by default, clamped to
  220–420px, remembered in `localStorage` (`pibot.sidebarWidth`). The right edge holds a focusable
  `role="separator"` ("Resize sidebar", `aria-orientation="vertical"`, `aria-valuenow/min/max` and a value in pixels):
  ←/→ step 16px, Home/End jump to the ends, a pointer drag follows the pointer, a double click returns to 272px, and
  dragging more than 40px past the minimum snaps to the rail. The logic is `web/src/sidebar-width.ts` (pure, tested).
- **The rail** (P1b, Grok Bot S5/S32; entered and left by dragging since P1c, Grok Bot S36): ⌘B (Ctrl+B elsewhere) or
  dragging the handle more than 40px past the minimum collapses the sidebar to 64px of avatars — the main bot, then every
  shown bot in the same order, each with its status dot and its state in words (`sr-only`), the unread dot kept, the
  current one `aria-current`; the footer stack stays. **There is no collapse button** (P1c): the rail keeps the same
  focusable separator as its way back out — → opens at the width it had, End at 272px, a double click at 272px, and a drag
  to the right past the snap zone opens it and goes on as a resize, the edge following the pointer (`railWidthAfterKey`, `railDragWidth` in
  `web/src/sidebar-width.ts`). A rail avatar has no "⋯" button (the rail has no room; open the sidebar for it) but right-click and the ContextMenu key open the same menu beside the avatar (user 2026-11-19), and hidden bots are not in the rail
  (⌘K reaches them). The choice is remembered (`pibot.rail`). The shortcut is ignored while typing (⌘B is bold in an
  editor) and while a menu or dialog is open. Below 768px the drawer always shows the full list. Esc closes the drawer (unless a menu or dialog is open and takes
  it first) and so does a tap on the scrim; either way the focus returns to the menu button that opened it
  (`web/src/useDrawerEscape.ts`).
- **Preview card** (P1b, Grok Bot S31/S32): hovering a tile or a rail avatar, or reaching it with the keyboard, shows a
  small card beside the sidebar (name 13/600, then the start of the bot's last answer, two lines, ellipsis) — drawn
  outside the scrolling list so it is never clipped, `aria-hidden` (a tile and a rail avatar carry the same sentence in `sr-only` words, plus "new messages" with the unread dot), hidden below
  768px, and closed when the list scrolls or the pointer leaves.
- Row (h56, radius 8, padding 8, gap 12): 32px avatar (initial on the bot's colour) with an 8px status dot bottom-right
  ringed in the row colour (working = `--ok` pulsing, failed = `--bad` ring not fill); name 14/500 truncated; second
  line 13px `--ink-2`, one plain sentence: what it is doing now ("Working…", "Looking at 3 files"), else that it did not
  finish, else the next routine run ("Next run tomorrow at 7:00"), else the start of its last answer, else "Say hello" —
  never the role prompt, never the slug. Right: time 12px `--ink-3` tabular ("now",
  "12m", "3h", "Mon"). Unread = 8px `--link` dot where the time is (finished while you looked elsewhere; client-side
  last-seen per bot in localStorage is fine). Selected = `--selected` + `aria-current`; hover = `--hover`.
- Row menu (M2.6): right-click, the "⋯" button (hover/focus; always visible on touch and below 768px; name "More options
  for <name>") or ContextMenu / Shift+F10 opens a `role="menu"`: Rename, Settings…, Mark as unread (not on the open chat), Pin/Unpin, **Move up / Move down** (**Move left / Move right** on a pinned tile), Hide from sidebar, a line, Delete (`--bad`,
  opens the delete dialog, disabled while the bot works). *Move* (P4-client-A, Grok Bot's WCAG 2.5.7 alternative to dragging): it goes one place within the bot's own group (Pinned, or the list) — "Move up" is not offered at the top of the group, "Move down" not at the bottom, a bot alone in its group has neither, and crossing groups stays Pin / Unpin. It sends `PATCH /api/bots/:slug {before, pinned}` (`before` = the neighbour it goes in front of, `null` = the end of the group); the row moves at once and a poll cannot put it back until the list is read again after the PATCH; a refusal shows the server's sentence as a notice; a page-wide polite live region says "Moved Scout up" / "Moved Scout down". The main bot and hidden bots have no Move.
  *Drag (P4-client-B):* with a mouse or pen (not touch, not the rail, not the mobile drawer) a row or pinned tile can also be dragged: pointer events with `setPointerCapture` (no native drag and drop), a 4 px threshold (below it the release is an ordinary click, and the click that ends a drag is swallowed). A 2 px line (`aria-hidden`) shows where it will land, the dragged bot is dimmed and nothing else moves; Esc cancels and sends nothing; near the top or bottom edge the list scrolls. Dropping on a tile puts it before that tile (left half) or after it; on a row, before or after by half height; below the last row means the end. Dropping in the other group pins or unpins it (`{before, pinned}`; a same-group drop sends `{before}` only); the main bot, group chats and hidden bots are not targets, and a drop on its own place sends nothing. It goes through the same controller as Move, silently (the drop is seen, so no live-region line). Touch drag is not built.
  Main bot: Rename, Settings…, Mark as unread, Replace with a different bot (last). Hidden rows: Rename, Settings…, Mark as unread, Show in sidebar, Delete.
  *Server rule (2026-11-19):* the main bot is whichever bot the `pibot.primary` pointer names (`primary` in `GET /api/bots`),
  not the slug: it cannot be pinned, hidden or deleted (`POST /api/primary {slug}` hands the role on). Every web read of
  "the main bot" (sidebar, nav, ⌘1, star, delete rule) follows that flag; only a main bot with no stored avatar wears the
  white circle. "Replace with a different bot" (the main bot's menu only, no extra button) opens the dialog "Choose a
  primary Bot": a search field (case and accents ignored) over every other bot, hidden ones too, ↑/↓ and Enter to pick, then
  Cancel / Confirm. Confirm sends one request and refetches the list; the open chat stays open (no switch to the new main
  bot). The server's refusal (409 while either bot works) shows inline and the dialog stays open.
  Arrows move, Esc/Tab close and return the focus, a click elsewhere closes. Rename is a small dialog (same name rules as New bot).
- The top right of the expanded sidebar (P1c, `docs/grok-parity-plan.md` §4 decision 5, Grok Bot S37) holds two round 36px
  icon buttons, right-aligned: **Search** (a magnifier; tooltip "Search ⌘K"; opens the ⌘K palette, below) and **"+"**
  (**New bot**; opens the New bot dialog). The old "To:" picker and the rail toggle are gone — Search finds a bot, and the
  width is dragged. The rail has no top buttons (64px is too narrow): its "+" lives in the footer.
- **⌘K palette** (P1c, Grok Bot S7/S38; `web/src/CommandPalette.tsx`, pure rules in `web/src/palette.ts`): a modal
  "Search Bots, Chats, Settings…" over the dimmed app, opened by Search or ⌘K/Ctrl+K (never over another dialog; the key is
  always taken so the browser's own ⌘K does not fire). Groups: **Bots** (every bot, hidden ones tagged "Hidden", each with
  its row sentence) and **Actions** (New bot, Settings and each Settings page). Combobox + listbox: ↑/↓/Home/End move,
  the active row is scrolled into view, Enter runs it, Esc closes and gives the focus back; case- and accent-insensitive
  match on names; "No results" when nothing matches; an IME's Enter (also Safari's `keyCode 229`) is never a choice. No
  ⌘1–9 hints in the palette rows (the shortcuts dialog lists them), no group chat actions yet. Actions also has **Keyboard shortcuts**.
- **Keyboard shortcuts** (P2, Grok Bot S2; `web/src/shortcuts.ts`, `ShortcutsDialog.tsx`): **⌘/** (Ctrl+/ elsewhere) opens a
  modal native `<dialog>` listing ⌘K, ⌘1–9, ⌘B, ⌘⇧I (Ctrl+Alt+I), ⌘, and ⌘/ — one table, `SHORTCUTS`, that the dialog draws
  and `test/web/shortcuts.test.ts` feeds to each key handler, so a listed key always works. **⌘1–9** (Ctrl+1–9) open the n-th
  bot in the sidebar's order (main bot, pinned in pin order, then the list; hidden bots and group chats are not counted; a
  number beyond the last bot is left to the browser). Both work from the composer like ⌘K, never during an IME
  composition, over a menu or a dialog, or (⌘1–9) in the New group chat form, which picks bots with ⌘1–6. **⌘N is not
  offered**: browsers reserve ⌘N / Ctrl+N for New window and a page never receives it; "+" and the palette's New bot are
  the ways in. **Mark as unread** (S27): a bot's menu item (not on the chat that is open) sets the bot's last-seen
  just before its newest activity, so the sidebar's unread dot shows; opening its chat clears it. Client-side per browser
  (`pibot.seen`, `web/src/unread.ts`), like the dot for new activity — no server state.
- Footer (P1a, `docs/grok-parity-plan.md` §4 decision 4, Grok Bot S33; horizontal since P1c, Grok Bot S37): **expanded**, one
  row — the **account avatar** (a 28px `--sunken` disc with a person icon, `aria-haspopup="menu"`) on the left, then the
  **Connect apps** pill (the words "Connect apps", followed by a decorative stack of up to 3 connected app icons — catalog logos first, then globe — when at least one app reads Connected, or the words alone when none; the collapsed rail keeps its single icon; radius 999px; opens the Connect apps dialog, §12b)
  filling the rest. **In the rail**, the vertical stack of three 36px icon buttons: **Add new bot** (+; the New bot
  dialog), **Connect apps** and the account avatar. An icon-only button has its name as `sr-only` text and the same words
  as a tooltip to its right on hover and keyboard focus (`.side-tip`, as the copy button in a code block); the pill needs
  no tooltip, its words are visible.
  The account avatar opens the same `role="menu"` as the row menu, upward (Grok Bot S34): **Usage this week**
  (Settings › Usage), **Settings**, **Install app**, a line, **Log out** — each with a thin-line icon. As Pot is
  self-hosted, the weekly ledger shows tokens and API spend rather than a plan percentage; Install app replaces
  the mobile prompt with native PWA install or manual steps. No Upgrade or Add account. The bot's row
  menu gains **Settings…** (after Rename; the main bot has Rename and Settings…). While Settings is open no row is the
  current one.
- **Needs you (issue 31)**: the wide sidebar's section above the bot list ("Needs you v2" below) is the one entry —
  there is no inbox icon row beside it, so the count is never duplicated. It is not there at all while nothing waits:
  the section exists only for a pending ask, and its heading is one button to the inbox page. The rail has no room for
  the section, so it has a **bell** (an icon of the set, `bell`) with the count badge (9+ at most) as its only entry;
  the bell is there only while something waits or the inbox page is open (then `aria-current="page"`), so a quiet
  install shows neither. Either appears or leaves only while the pointer is outside the sidebar and the focus is not
  on it (see "Needs you v2"), with a 150 ms opacity fade — none under reduced motion.
- **Done while you were away (Desk-lite, Grok Bot deviation)**: Grok Bot has no cross-bot finished-work section in its
  sidebar; pi-bot adds **Done while you were away** directly under **Needs you** and above the bot tiles in the wide
  sidebar (omitted in the compact rail), because background jobs and scheduled routines finish asynchronously across bots
  and the owner asked for one place with deep links instead of checking each unread bot one by one (`PLAN.md` decision of
  2026-11-23; see "Done while you were away" below).

## 4. Chat header (h56, on the sheet, no border)
**Info pane revision (2026-11-18, `docs/info-pane-plan.md`; where it disagrees with the next paragraphs, this wins):** the pill
is ONE line — 32px avatar, name, chevron — and a **button** inside the `h1` (`<h1 tabindex="-1"><button class="bot-pill"
aria-expanded aria-controls="info-pane">`) that toggles the info pane (also ⌘⇧I on a Mac, Ctrl+Alt+I elsewhere; not Ctrl+Shift+I, which opens DevTools). There is no status subline:
idle and busy show no working words (2026-11-22, owner decision — assistant-style chat: the transcript's one working
line says it); only "Reconnecting…" and "Didn't finish" appear beside the pill, outside the button, as
a polite live region (`.status-words`, `role="status"`). The `h1` stays focusable (`dialog.ts` falls back to it). The pane:
`<aside id="info-pane" aria-label="About <name>">`, a 330px column beside the chat from 1024px (the chat narrows), a dialog
over it from 768 to 1023px (focus trapped, Esc and the scrim close it), a full-screen sheet under 768px. Opening moves the
focus to the pane's heading; closing (×, the shortcut, Esc inside) gives it back to the pill. Open or closed is one
per-browser choice (localStorage), not per bot and not in the URL; switching bot or group chat keeps it open and its content
follows. Slice 1 holds the 64px avatar (hover or focus shows a pencil; it opens the inline editor — the New bot shape grid
and 12 colour swatches, picks apply at once, "Reset" goes back to the derived look, the main bot's white circle), the name,
and an empty Activity area; a group chat's pane shows its stacked avatar and title.

One **bot pill** in the middle (P1a, `docs/grok-parity-plan.md` §4 decision 3, Grok Bot S6): 32px avatar + name 15/600 + one
muted line 12px with the status in words ("Working · 12s", "Ready", "Didn't finish", "Reconnecting…"), on `--raised`
with a 1px `--line` edge, radius 999 and the shadow token. The status is words, never colour alone. Nothing else in the
header: no "About <name>" button (the bot's page is reached from its row menu's **Settings…**, the account menu and ⌘,),
no role paragraph, no hosts, no tabs, no view switch — there is one plain-language view (the old Simple/Detailed
toggle was removed). Below 768px the drawer toggle sits at the left of the same grid.

**Share (M6, `docs/share-plan.md` slice S6; Grok Bot's top-right Share).** A bot's own chat header carries one action at its
right end: a ghost pill, **Share** as words on wide screens and the 16px share icon alone on phones (≤767px, 44px target, the word kept for screen readers) (`.head-end`, in the right-hand cell beside the status words, so the two
`1fr` side columns stay equal and the pill stays centred; a fourth column would have pushed it left by half the button). Never in a group chat's header and never in the New group chat form.
It opens the app's ordinary menu (`BotMenu`, `role="menu"`, arrow keys/Home/End, Esc and Tab close, a click elsewhere
closes), read lazily: `GET /api/bots/:slug/share` on open and again after every action. **Nothing published** (nothing
staged, or a draft only): exactly one item, **Create a copy** / *Share a template link* — it sends
`Create a public template of yourself that I can share with somebody else` as the person through the composer's own route
and busy rule (a steer while the bot works), consumes nothing the composer holds (draft, chips, quote), and the card
(S3) then appears in the timeline. **Published**: Grok's three, in this order — **View template details** / *See the shared
copy* (the S1 `TemplateDialog`, read-only, built from the snapshot's name, description, memory count and "Last updated",
with **Copy link** in its footer; the GET shape carries no full snapshot, so a draft that is not the live one shows that
sentence instead of inventing the instructions and memories), **Update template** / *Sync your latest changes* (sends
`Update my shared template with my latest setup — stage a new version of it`), and **Delete template** / *Turn off the
public link* in the danger colour, apart, behind a confirmation ("Delete this template? The link stops working immediately
and cannot be turned back on — publishing again makes a new link. Your bot is unchanged.", Cancel focused first) that
calls `DELETE …/share` and toasts "Template deleted". A failure is the chat's inline alert, never a disabled or dead item.
A draft staged while a link is live makes its card offer **Update link** instead of Publish (`PUT …/share`, same id).
**Deviation (stated, `docs/share-plan.md` D1/D2):** the tap target is deliberately a menu, not Grok's menu-plus-sheet; and
the link is served by the owner's **own** pi-bot on a second, public-only listener with its own domain — never a hosted
registry and never a third-party tunnel; without `PI_BOT_PUBLIC_URL` nothing can be published, and the card's file
download is the fallback (the menu still offers Create a copy: the card explains the download).

**The role title (Grok Bot: "Jarvis · Thư ký cá nhân").** When the person wrote the bot's role as a title in About, the name is
followed by `· <title>` in the same line of the pill (a `.role-title` span inside the `h1`: weight 400, `--ink-2`; the pill's
ellipsis cuts a long one). `roleTitle(role)` (`web/src/avatar.ts`): a role that starts "You are …" / "You're …" — the starter
role, any prompt-style role — has **no** title (a fresh bot shows only its name, as in Grok); otherwise the first line, cut at the
first `.` `,` `;` or `—`, then at 28 characters (a cut ends in "…"), trailing space and punctuation trimmed. The composer's
placeholder says the same: "Message Jarvis · Thư ký cá nhân" (`messagePlaceholder`, `web/src/composer.ts`); while working
it stays "Add to what Jarvis is doing". The field's accessible name stays "Message to Jarvis"; About's "What it does" row is unchanged.

## 5. Settings dialog (M2.7; the spec is `docs/settings-design.md`, user-approved 2026-11-17, revised for Grok screen 35)
Replaces the former right-hand bot panel (Grok Bot has a Settings dialog, not a drawer, and not a page that hides the
chat). **Reversed 2026-11-18 (the user: "y như grok bot"):** a right column comes back as the **info pane** — avatar,
name and its avatar editor, Suggested ("Create a routine" fills the composer; Hide is remembered), the bot's computer (Awake / Asleep, or "Runs directly on this computer") and, for a group chat, its Members — spec `docs/info-pane-plan.md`; it does not
bring the old panel's sections back (they stay on the bot's page), and Settings stays a dialog. Avatar upload (slice 5): `PUT`/`GET /api/bots/:slug/avatar`, `avatarImage` on the bot entry (a version string; it wins over `avatar`), stored outside the bot's workspace; the server contract is in `README.md` and `docs/info-pane-plan.md`. It is a **centred modal over the chat**: a `--scrim` backdrop dims the chat, which stays mounted and on screen
behind it (its draft, scroll position and live stream are kept) but is `inert` — no click, no Tab, nothing read out.

- **The dialog.** A native `<dialog>` (`.settings-modal`, shown with `showModal()` through `web/src/Modal.tsx`; the browser
  supplies the `::backdrop` in `--scrim`, the inert page and the focus containment; see "Modals" below), named by the page's `h1` — `settings-page-title` — or, on a narrow screen with no
  page open, by the nav's `settings-nav-title`. Radius 16, `--sheet`, the shadow token, `min(880px, 100%)` wide and
  `min(680px, 100%)` tall, 16px of backdrop around it. A `.settings-bar` on top holds one icon button, the close **×** (`aria-label="Close settings"`). Tab and
  Shift+Tab stay inside it; **Esc** closes it, but not through the dialog's own `cancel`: Settings passes
  `escapeCloses={false}`, so `Modal` swallows `cancel` (and re-opens the dialog if Chrome closes it anyway, which it does
  for a second Esc without a user gesture in between) and **App's own Esc rule** (`settingsShortcut`) closes it — not
  while a menu or another dialog is open, nor while typing in a field, and the time zone popover takes Esc first, closing only itself; the focus goes back to whatever opened it (a reload has
  no opener: the chat's `h1` takes it).
- **Layout inside.** A nav column (248px) and the page. The page scrolls; its column is `max-width: 720px`, centred,
  padding 24/32. One `h1` per page (20/28 600, `tabindex="-1"`: focus moves to it whenever the page changes and it carries
  no ring). Below 768px the dialog fills the screen: the nav is the first screen (its own h1 "Settings") and a page opens
  full width with a back-arrow link to it; the close × stays.
- **Nav** = a `nav aria-label="Settings"` with links only, each with its own 14px thin-line icon; the open one has
  `aria-current="page"`: **General**, **Computer**, **Permissions**, **Vault**, **Usage**, **AI accounts**, then a
  separate **Bots** group at the end (a label, then one link per bot with its 20px avatar and name: the main bot, the
  pinned ones in pin order, then the rest, hidden bots included).
- **URL** is the place: `#/settings` (nav on narrow, General on wide), `#/settings/general`, `#/settings/computer`,
  `#/settings/permissions`, `#/settings/vault`, `#/settings/usage`, `#/settings/models` (AI accounts),
  `#/settings/bots/<slug>`. Reload restores the page; the browser's Back returns to the chat that was open.
- **Ways in.** Account menu → Settings (and → Usage); **⌘,** (Ctrl+, elsewhere); the bot menu's "Settings…"; the
  "Edit websites" error action (opens the bot's page with the add field focused). Not the chat header (P1a).
- **General.** Labelled groups of rows, the label on the left and the control on the right (`SettingGroup`/`SettingRow`). While no AI account is connected (available models loaded with zero groups and no error), a **Connect an AI account** banner sits at the top linking to `#/settings/models`. The groups, in order:
  **Appearance** with **Theme** (Follow System / Light / Dark), **Accent** (Bot color or a fixed color), **Check Spelling
  While Typing**, **Reduce Animations** (WCAG 2.2.2, sets `data-motion="reduced"` on `:root`) and the send shortcut.
  The first four are kept in the browser; a same-origin script sets the theme and reduced-motion attribute before the
  stylesheet paints;
  **Bots** with **Timezone** and **Import Memory** (opens a two-step **Import Memory** dialog; unlike Grok Bot, the
  paste goes into Pot's shared user notes, without an AI call, only after review, explicit confirmation and the secret
  guard);
  **On your phone** with **Notifications on this device** (M7c: On / Off / Blocked / Not available here / Add Pot to your
  Home Screen first / Checking…, with at most one button — Enable or Disable — and the long notes about the browser
  maker's push service, the secure address, the iPhone and the server's contact address `PI_BOT_PUSH_SUBJECT` folded
  behind a native `<details>` **Why it might not arrive**; a state the browser cannot change gets no button, only the
  reason, docs/m7-design.md C2) and **Quiet hours**;
  **About** combining "Your data stays on this computer." and **Version** in one quiet group (no updates checker for
  this self-hosted build);
  **Account** (M11) last, with its row **Sign out everywhere**, button **Sign out** (avoiding duplicate text), and the
  line "Signs out this browser and every other phone or computer." — a small deviation from Grok Bot's **Sign Out**,
  because pi-bot is reached from several devices and its sessions live on the server (`POST /api/sessions/revoke-all`);
  it ends in the same signed-out screen as Log out. **Sign out** asks first (owner 2026-12-03): a confirm dialog like Delete
  bot, "Sign out on every device?", says that getting back in needs a restart of the app on its computer and the new
  sign-in link it prints; focus starts on **Cancel**, Esc cancels, and a failure keeps the dialog open with "Could not sign out everywhere.
  Try again.".
  A group is a small `h2` (12/16 600, `--ink-2`) over one raised card (radius 12); a row is a 14/20 500 label
  on the left, its control on the right, at least 48px tall. Left and right are the same for the row and for the helper
  lines under it in a bot's Notifications card (M7c's Notify row), which is plain `setting-row` markup rather than a group.
- **The Timezone row** is a picker: a button reading "Auto-detect (Asia/Saigon) ▾" (`aria-haspopup="listbox"`,
  `aria-expanded`) that opens a popover — a "Search timezone" field with a search icon and a clear × — over a listbox:
  first "Auto-detect (<this computer's zone>)", then every IANA zone A–Z, each row showing the time there now ("8:50 AM",
  looked at again every minute while open) and a ✓ on the chosen one. The field filters as you type (case does not matter,
  `_` and spaces are the same); ↑/↓/Home/End move, Enter chooses, Esc closes the popover only. Choosing saves through the
  same `PUT /api/settings/timezone` the old text form used, so every routine moves with it. The old "Change time zone"
  text form is gone; the Routines section still says "Times are in <zone> time." and links here.
- **A bot's page**, sections in this order, each the panel's component moved (layout slice 4): **About** (avatar, name, the
  address in `--ink-3` only here, and two native `<details>` folds, closed by default: **What it does** and **Tools**),
  **Notifications** (a **Notify me** switch (M7c: the routines' `role="switch"`, off by default, one click writes
  `PATCH /api/bots/:slug {notify}`, with the sentence "Tell me on this device when this bot has answered or needs your OK
  and you haven't looked after a few minutes." and, for a bot in a group chat, "In a group chat, a message tells you when
  any bot in it has this on."; a device with notifications off gets one gentle line saying the switch alone does nothing)),
  **Model** (the bot's model select; while no AI account is connected it says **Connect an AI account**, a link to
  Settings › AI accounts), **Routines** (it names the time zone and links to General), **Memory**, **Connected apps**,
  **Safety** (**Computer access**, the same menu as Approvals (`OptionMenu`) with *Same as your setting / Ask every time /
  Run on its own / Never*, `PATCH { computer }`, `null` for the first, and one link to Permissions under it; then
  **Websites it may open** with one status line; then **Responsibility**), **Usage**, a closed **Chat length** fold
  (tech layer Slice 2, `docs/tech-layer-design.md`; Grok Bot deviation, owner-approved 2026-12-05: Grok Bot has no
  context meter or manual summary; here it stays closed in plain words until opened, showing an honest SVG bar when
  measured, model/message metadata, and an idempotent **Compact now** button backed by `GET /api/bots/:slug/context`
  and `POST /api/bots/:slug/compact`), and **Danger zone** (danger border:
  **Start over** with its confirmation, **Delete bot** with its dialog — for the main bot a sentence says it can't be
  deleted; disabled with "Stop <name> first." while it works). **"What it does"** is the bot's instructions, never changed
  behind your back. Opening its fold shows the text and **Edit** (a button: click or Enter), which swaps the text for a
  labelled textarea (≤ 4000 characters, the same limit as the server) with **Save** and **Cancel** and the line "<Name>
  follows the new text from its next message." Esc cancels and the focus goes back to Edit; Save shows the new text at once
  and sends `PATCH /api/bots/:slug { role }`; if that fails the old text returns and the editor reopens (its fold is held
  open) with what you typed and the reason under it. Empty text is refused ("Say what it does."). It works for the main bot
  too; the **Tools** fold lists the bot's available tools in words. (The words "role" and "system prompt" never appear.)
  Deviation from Grok Bot (stated): Grok has one shared computer and no per-bot page; pi-bot has one VM, one website
  list and one memory per bot, so these live on the bot's page.
- **Permissions** (permissions wave 4, Grok screen 17): the page opens with the **Autonomy dial**
  (`web/src/AutonomyDial.tsx`, rules in `web/src/autonomy.ts`, spec `docs/autonomy-design.md`): three radios over the
  saved Approvals and Computer rules ("Ask me first" = `mode: ask`; "Ask before changes" = `auto` + Computer `ask`; "Work
  on their own" = `auto` + `allow`, today's default), a live preview ("Does on its own", "Asks you first", "Always asks
  (can't be changed here)", "Turned off", and the caveats that are true for the saved rules and bots) and one Save. Choosing
  a stop only moves the preview; Esc and Cancel go back; a stored Computer Never reads as Custom and asks before a stop turns
  commands back on. It never writes `allow-all`, per-bot rules, rule lists or tool levels. **Deviation from Grok Bot
  (stated, owner-approved 2026-12-04):** Grok's page is one menu; the dial is a plain-words front for people who should not
  have to combine two settings (a UX reason, not a security one). The Grok menus, the rule lists and App permissions stay
  under **More options**. Below that, **Approvals** is the first group. Row **Approvals** says
  "Your bots check each action against your rules and ask when one needs your OK"; a Grok-style menu popover
  (**Ask every time / Auto-review / Allow everything**) loads and saves `GET/PUT /api/settings/permissions`. It shows
  the saved server value, locks while saving, and shows the server's sentence on failure. Only the currently selected
  mode's description line appears under the card, explaining the table below.
  **Always ask** and **Allow without asking** follow Approvals as plain rows (no card, no "No rules yet." text), with
  **Add rule** on the right, a small caveat hint line on Allow without asking, and saved plain-language rules listed
  under their row with **Remove** when non-empty. Add rule opens a native dialog with an Applies to textarea
  (1–1000 characters), clickable examples and Save/Cancel. Lists hold up to 50 rules each.
  **App permissions** is a card ("Your bots follow the approval settings you choose for each app's tools") with
  **Open apps** opening the Connect apps dialog; app pages (`AppDetail`, `DetailView` / `ToolsCard`, and bot Settings
  `BotConnectors.tsx`) render Grok-style tool permission menus (`OptionMenu`, quiet borderless buttons) with four levels:
  **Always allow** (`read` for read-group tools, `allow` for write-group tools), **Auto-review** (`review`; offered only
  for write-group tools of writable apps: it runs only when one of your Allow without asking rules matches, else asks),
  **Needs approval** (`write`), and **Blocked** (`off`). Read-only apps (`allowWrite: false`, e.g. Linear) offer only **Always allow** and **Blocked**,
  while still displaying and preserving any already-stored `write` (`Needs approval`) across saves. Groups show
  `Reads N` / `Writes N` with a chevron to collapse and a group-level menu that sets every tool in the group (showing
  the common level, or `Mixed` when they differ), one hint line underneath (`"Always allow runs without asking. Needs
  approval asks you each time. Blocked hides the tool from the bot."`), and 1-line clamped tool descriptions toggled by
  click/Enter on the tool name; `"Use with <bot>"` remains a switch. The stored modes (`read` / `allow` / `write` /
  `off`) are unchanged.
  If the catalog cannot be listed, only a tool already saved as `read` for that bot, server and account can retain it
  when a credential is missing; new unverified `read` settings return 409 without changing the bot. Other catalog
  failures remain 502. Connect the app and retry, or choose `allow`/`write`/`off`; these do not claim safe replay.
  A save rereads the bot and replaces its full connector list, preserving other tools, connectors and accounts. Existing
  bot-page switches still count `allow` as on.
  Poll triggers cannot present per-call approvals: under Ask every time they do not call app tools and record a skipped
  poll with that reason (not a failure); Auto-review and Allow everything still poll tools configured as `read`.
  **History** is folded behind a native `<details>` above **How it works** (lazy-loaded on expand) and keeps a bot
  picker and newest-first decision log paginated 10 per page (with 2-line request clamping and expand), with owner
  decisions only. **How it works** is expanded by default behind a native `<details><summary>How it works</summary>`
  disclosure, explaining Auto-review is a fixed rule, never an AI, the first-use login, skill-save and untrusted-address
  exceptions, and linking to a bot's Websites page. **Waiting now** comes first and shows only while a card
  waits (no empty card), with Allow once / Deny;
  The **Run commands and change files** group sits under Approvals (above the rule lists), with a line in the menus' own
  words about how the two interact. Computer cards say **Run on its computer**,
  show the command or the full file change as wrapping, keyboard-scrollable plain text, and use the same card/retry
  flow. Write shows path and content; edit shows path and every old/new replacement. Calls needing approval whose
  complete preview exceeds 500 characters are refused with a request to split, without a card or grant; previews are
  never truncated.
  The owner's default model checks relevant actions once; Always ask wins.
  **Security deviations:** Allow rules never skip website sends, first-use logins, skill saves, untrusted-address cards
  or connector tools set Ask. Failed checks ask first. Arguments over 16 KB ask without a model call. An injection floor
  discards allow matches, and with Always ask rules turns "no match" into a failed check, when arguments carry override
  markers (ignore previous/all, system prompt, `"ask":null`, allow without asking, pre-approved) or the check's random
  labels. False positives keep the card. Matching ask rules
  and failed checks explain why on the chat card and Waiting list. The table below is the baseline before these rules.

  Exact effective-rule table (including Allow everything; `src/core/permissions-store.ts`):

  | Gate | Ask every time | Auto-review (= today's fixed rule, unchanged) | Allow everything |
  |---|---|---|---|
  | egress send (non-GET to allowlisted host, approvals.ts raise after bash) | card | card | card |
  | connector tool set Always allow | card | runs | runs |
  | connector tool set Ask | card | card | card (still asks: connector writes act on owner accounts — email, payments, purchases — which SECURITY_MODEL.md marks critical) |
  | connector tool set Never | blocked (not offered) in every mode | blocked (not offered) in every mode | blocked (not offered) in every mode |
  | Computer rule allow (bash/write/edit) | card | runs | runs |
  | Computer rule ask | card | card | runs, no card |
  | Computer rule never | blocked in every mode, with a plain sentence to the model | blocked in every mode, with a plain sentence to the model | blocked in every mode, with a plain sentence to the model |
  | vault login first use, skill save, web_fetch URL-provenance card | card in every mode | card in every mode | card in every mode |

  `read` is never gated by the Computer rule. Defaults remain Auto-review and Computer Always allow. In particular,
  Allow everything still asks before sending data to a website, using a saved login for the first time, saving a skill, opening a web address found
  in untrusted text, and using app tools set to Ask (actions on owner accounts such as email and payments).
- **Computer** (permissions wave 4, Grok screen 15): `#/settings/computer`, nav between General and Permissions.
  The rule **Run commands and change files** (**Always allow / Ask every time / Never allow**, saves `computer`) moved to
  **Permissions** (layout slice 3), right under Approvals, because the two work as a pair. **This server** shows one
  **Online** dot; the bound address (never `PI_BOT_PUBLIC_URL`, which is the separate public template listener) and
  the version from `GET /api/server` are the rows **Address** and **Version**, always shown (owner 2026-12-03: no fold); a failure shows its sentence
  and **Retry**. **Secure access** (S4, `docs/secure-access-design.md`) sits after **This server** (moved from General):
  hidden when `unavailable` (off `127.0.0.1`); otherwise shows the plain state copy and one primary action — **Start**
  (`ready-off`, `needs-permission`), **Open on this computer** plus **Copy** and **Stop** with pi-bot's own `https://…`
  address (`on`), or a plain warning with **Stop** only when `canTurnOff` (`exposed`, never **Start**); polls lightly
  while open and visible, and Connect apps' "App sign-in isn't available here…" state points here via **Open Secure
  access** (`#/settings/computer`). **Architectural deviations:** no devices list and no Update/Reset computer because
  there is one VM per bot, not one shared owner device; no Route traffic or Messages because bots do not control the
  owner's computer. **Run trace** (tech layer Slice 3, `docs/tech-layer-design.md`; Grok Bot deviation, owner-approved
  2026-12-05: Grok Bot has no trace viewer): a closed `<details id="run-trace">` fold after Secure access showing
  plain status ("Off", "Turning on", "Recording", "Turning off", "Stopped"). Opening it loads `TracePanel` as a nested
  lazy chunk with the "Record runs" switch (`GET|PUT /api/settings/trace`), bot and failed-only filters, paginated run
  list (20/page + **Load older**), in-place step timeline with inline `<svg>` timing bars, and cross-bot handoff chips
  (`GET /api/traces`, `GET /api/traces/:id`).
- **Usage** (Grok Bot S24–S25 "Usage & Billing", `GET /api/usage/report`; order set by layout slice 5): **Subscriptions**
  first (one block per connected subscription or provider used this week, tokens and requests, and the note that the plan
  sets its own limits and the monthly spend limit does not stop it), then **Monthly spend limit** (Off / Set a limit, spend
  and reset date), then **This week**: a big dollar total (tokens when the week has no cost), range and Previous / Next
  week. While the week has no calls the By source / By bot toggle and the chart are not drawn; one quiet line, "No usage
  this week.", stands in (no 250px empty chart) and the chart appears as soon as a call is counted. With data: a stacked
  bar and legend with values and shares, and a daily stacked area chart with a hover tooltip, arrow/Home/End keyboard
  navigation, Escape/blur dismissal and a screen-reader table fallback. By bot uses the top five and Other bots. Last, one
  closed native fold, **Details by bot and model** (`<details id="usage-details" class="notify-details">`), holds the **By bot** and
  **By provider and model** tables.
  The bot page's Usage section shows that bot's weekly ledger line, source split, range, See all usage link, and
  (decided 2026-11-28 by owner "swarm M11") its opt-in **Weekly spend limit** (Off by default, dollars of API-key spend
  over the ledger's Monday–Sunday week, stating that bots on subscriptions are not limited). At 80% a quiet notice
  appears once per bot per week in that bot's chat and on its Usage card; at 100% the bot is blocked like the monthly
  limit with a **Weekly limit reached for \<bot\>** card linking to that bot's Settings page (monthly wins with one card
  when both trip).
  **Chart deviation:** Grok's By source has no Bots asking bots; pi-bot shows it only when non-zero because `ask_bot`
  lets bots ask each other, so the bar sums to the total. Units are dollars/tokens, not percent.
  **Deviations (stated):** Grok's limit is "On-demand monthly limit — billed as you go" on top of a weekly plan pool with a
  % meter; pi-bot has no plan of its own (the owner's API keys and subscriptions pay), so the page shows dollars and tokens,
  not "% used", and the limit is a hard stop on API-key spend only (owner decision D3) — Grok's "Unlimited" is "Off". When
  the limit is hit the chat shows a **Monthly spend limit reached** card (the approval card's shape: title, one sentence,
  "Open Usage settings"). Grok Bot has no per-bot weekly API spend limit; pi-bot adds it so an owner can cap a single
  busy or routine-heavy bot's API-key spend each week with an 80% warning before the hard stop.
- "Add it under Websites it may open" error actions open the bot's page with the add field focused.

- **Vault** (decision D1, Grok Bot screens 18–20; `web/src/VaultPage.tsx`): one card "Vault" with **New item ▾** (a small
  `role="menu"`: Login, Card, Contact info, Secret, Import; Esc closes and returns focus), chips **All · Logins ·
  Payments** and a **More ▾** menu (Contact info, Other), each with a count (`aria-pressed` buttons in a fieldset), and
  **Search Vault**. Empty: "Nothing saved yet. Add a login, card, contact info or secret with New item." **New login**:
  Website (example.com) + **Add website** (up to 10), "Username or email (Optional)", "Password" (masked; on Edit an empty
  password keeps the saved one), "Hints (Optional)" with the placeholder "Tell the bot when to use this entry", the note
  "The bot can use this login to sign in for you. It never sees the password, and asks you before its first use.", and
  **Save login** (disabled until a website and a password are filled). **Card** and **Contact info** are private
  forms (`VaultPrivateForm.tsx`) whose values are never shown again (the list shows `•••• last4` or "Contact details
  hidden"); **Secret** = name + value (the old Secrets page; chip "Other"); **Import** reads a CSV of logins
  (`VaultImportForm.tsx`). The list shows a login's first website, username, other websites and hints, a card's last four
  digits, and a secret's name: never a value. The login approval card reads "Allow {bot} to sign in to {host} with
  your saved login?" with **Allow** (not "Allow once") because the answer is remembered per bot + login. Under the login's Website
  fields a note says the login is filled only on those websites and their subdomains, and asks for every address a site
  signs in on: the fail-closed domain rule (`registrable-domain.ts`) treats an unlisted `<generic>.<2-letter ccTLD>` as a
  public suffix, so such a site's subdomains do not share its login unless listed (`web.de` is allow-listed).
- **AI accounts** (M11 redesign, `#/settings/models`): Settings › AI accounts uses a connected-first layout inspired by Docker Agentic Platform:
  **Default model** (`ModelSelect` with `"Used by new bots."`) at top; **Connected accounts** as a semantic list
  showing each connected provider's brand mark (`web/src/app-logos.ts` / `icons.tsx`), active method badge
  (`Subscription` / `API key` / `Sign-in`), model count (`Connected · N models` or `Set up on this server · N models`
  when active only via server env vars), and inline `Reconnect` / `Update key` / `Set up` / `Sign out` actions; then
  **Add an account** with a 2-column grid of unconnected popular providers (Anthropic, OpenAI, ChatGPT (Codex), Google
  Gemini, OpenRouter, xAI (Grok)) and a dashed **More providers…** button opening a searchable `<dialog>` (`Modal`)
  with alias matching over the remaining providers. Picking any provider or action opens a focused `Connect` / `Update`
  `<dialog>` that lets dual-method providers pick sign-in vs API key and preserves all existing OAuth, device-code,
  manual-code, and 409 key-replace flows (`web/src/model-providers.ts`, `web/src/ModelsPage.tsx`). Below the accounts sits
  **Web search** (moved from General, as its own group): configures the existing search service without ever showing a
  saved key; with none set, the row reads **Built in (models that can search the web do it on their own)** — no model
  vendor's name on screen, like no variable or protocol name anywhere in Settings (Devin QA 2026-11-23).
  **Deviation from Grok (stated):** Grok routes through its own hosted account and plan; pi-bot connects the owner's
  own AI subscriptions and API keys on this self-hosted computer, never exposes stored secrets, and distinguishes saved
  credentials from server env vars.
## 6. Chat column
One column `max-width: 760px`, centred, padding 12/24. User bubble `--user-bubble` radius 16 (6 on the bottom-right
corner), right-aligned, max 80%. **In a bot's own chat the user bubble takes the bot's colour** (Grok Bot: purple Jarvis →
purple bubbles): the chat root is `chat accent accent-p<n>` (the stored avatar's palette colour `n`, from `AvatarsContext` or
`BotInfo.avatar`) or `accent-d<n>` (the derived disc's `--av-<n>`), which sets `--accent`; `.chat.accent .bubble.user` is
`color-mix(in srgb, var(--accent) var(--tint-amount), var(--sheet))` — 22 % in light, 24 % in dark — with the same radii and
`--ink` text (≥ 4.5:1 on every one of the 20 possible tints in both themes, test-checked; the 12 palette hexes are the `--pal-<n>`
tokens, equal to `AVATAR_PALETTE`). Where `color-mix` is unknown the plain `--user-bubble` stays. The bot's answer stays plain
prose and another bot's question keeps its `--sunken` bubble. With **Bot color**, a group chat has no `.accent` (no single
bot owns it), so its bubbles are unchanged. Selecting a fixed accent tints user bubbles in both kinds of chat; the bot's
own markup pen keeps its true color. Bot answer: plain prose, full column, no bubble. Ask-from-bot messages: bubble on the
left with a 20px avatar and "From scout". Turn footer per `docs/ux-tool-groups.md`, styled as a 12px `--ink-3` line,
holding the time and "Show steps" only (a fixed 28px height, so a running turn never jumps when it ends).
**Opened step details (tech layer Slice 1, `docs/tech-layer-design.md`; Grok Bot deviation, owner-approved 2026-12-05):**
Grok's transcript never shows tool names or arguments. Here closed rows stay plain language; clicking a step row opens a
lazy detail card in place (no animation) showing the raw tool name, server-redacted arguments (stripped of BiDi controls,
inert React text, scrollable `<section>` with `<pre>`), and call duration when recorded (connected-app calls show server,
tool, and projected subject only, never raw arguments).

**The reader's place (2026-11-27).** "Load older messages" keeps what the reader looks at where it is: the click
remembers the first line of text shown in the window, past the button, whose words occur once in the transcript (a line
is an element with words and no line inside it: a paragraph with line breaks is one line, an inline mark with words
such as bold, code or a mention is a line of its own; when every line in the window occurs more than once, the
transcript's height decides alone), and where it was; while the page
loads every scroll, the reader's or the browser's own, moves that place with it; once an older page is in, the transcript
scrolls by how far that line moved (`web/src/prepend-anchor.ts`, `web/src/useShownPlace.ts`). By the line, not by the
transcript's height: a job card is drawn at its first entry, so when that entry arrives with the older page the card
moves from below the reader to above without changing the height, and output landing meanwhile changes the height
without moving the reader's line. The line is held by its words, not by its element, because the framework draws the
turn a page starts in anew once the prompt that belongs to it arrives. When the page brings more lines with the same
words, the one meant is where the reader's line is: where it was, moved down by what the transcript gained (counted from
the height the chat kept up to date, so output that landed below does not count) and up by every scroll since, the
browser's scroll anchoring included. The scroll of the restore itself is not taken for the reader's. Left as it is: a
change in height above the reader's line during the load that is no new entry (a job card of an older turn growing) is
not kept, because the browser's own scroll for it counts as the reader's and the line comes back shifted by it. A load can bring
several pages, each its own render: the record is armed again for the next. When the line is gone (the entries that held
it left the transcript), the transcript's height decides instead (`anchorStep`, `placeAfterPrepend`), kept current while
the load runs. The record is dropped as soon as a load ends with nothing prepended, and a jump from Needs you drops it
before its own load, since the jump places its card itself; a second click while a load runs is ignored. A message the
owner sends is followed wherever the reader was, in a bot's chat and in a group chat, and it wins over an older page
asked for just before: the first loaded page counts as shown, whichever entries it holds (a chat mounts empty), and
after that an own message counts as new only when it is newer than everything shown so far (a fast bot's answer can
land in the same update as the message, so the rule looks at the newest own message, not at the newest entry; an older
page's own messages never count, also in a chat whose newest page holds none). Devin's QA of PR #121 saw both broken on
`main`: a message moved from 487 px to 3,720 px down the page on "Load older messages", and a message sent from higher
up never came into view; its QA of this change found the job-card case (a message moved 199 px). `scripts/reader-place-browser.ts`
(CI's browser-checks) holds a real Chrome to all of it, with a copy of the reader's words landing below and a scroll of
the reader's during a load.

**The running turn (assistant-style chat).**
While a turn works, its commentary streams as plain prose (the acknowledgement is a message, not a step line), its
step group opens by default and collapses when the turn ends. A manual open or close wins while the chat is mounted;
on reload, the live turn opens and finished groups start folded. This follows Grok Bot's visible live step list, with
a per-turn fold control so readers can hide it. A failed step stays visible with its explanation and action while
the turn is running. The transcript's one working
line — the stable phrase (`Thinking…`, `Writing…` once partial prose arrives, or what the running step/approval/retry names) with the elapsed seconds — is the only status
indicator: no header phrase, no typing row above the composer, no helper pill. The streamed answer is prose with a
caret at its end, not a shimmer. The lead prompt (`docs/prompts/lead-bot.md`) tells the bot not to narrate its steps.

**Unified live presence (2026-11-25, owner decision):** "animation bot nên đặt cùng row với bộ như `working...` và bỏ dòng
`pi is working - your message will be added`". The bot's own 24px `<Avatar>` (`badge={false}` so the star badge is not clipped
inside the 28px row) sits left of the status label and elapsed time in `.status-row` using the single unified
`AvatarState` state machine (`idle | thinking | tool | streaming | retrying | done | approval | error` in `web/src/avatar.ts`,
also used by the header pill and sidebar). While a turn is open in 1:1 chat, the header pill yields (`state="idle"`) so two
avatars of the same bot never animate out of phase on screen; when the turn closes cleanly, `.status-row` unmounts and the
header pill plays the ~1s `done` (`^^`) beat. In light mode `.status-row .blob-body` gets an `--ink-3` outline so white blobs
stay crisp. All motion follows both OS `prefers-reduced-motion` and the app-wide **Reduce Animations** switch in Settings › General.

**Message actions (P3a; `docs/grok-parity-plan.md` row "P3a", Grok Bot screens 39–40).** Every MESSAGE — a bot answer,
the user's own bubble, another bot's question — carries a floating group of three icon buttons: **react** (smile-plus),
**reply** (a turning arrow) and **⋯**. The group floats BESIDE the bubble, outside it, at the message's bottom corner — right of the bot's answers and
of another bot's question, left of the user's own — so revealing it never changes the message's layout. It is `opacity: 0`
until `.msg:hover` or `.msg:focus-within`, and always visible (in the flow, under the message) on touch screens and below
1024px, where there is no room beside the message (`@media (hover: none), (max-width: 1023px)`). 120ms `--ease`, off
under `prefers-reduced-motion`.

- **React** opens a small popover with the five fixed emoji 👍 👎 ❤️ 😂 🎉 as `role="menuitemradio"` (aria-checked for
  the ones on the message; picking one again takes it off). No custom-emoji picker yet: it needs a searchable emoji
  library — deferred in the parity plan. Reactions live in a durable conversation document per message
  (`src/core/reactions.ts`, kind `pibot.reaction`, key = the entry id, one owner, at most 8 emoji, validated server-side
  against the same five). The `PUT /api/bots/:slug/reactions` reply carries the message's list and is applied to the
  timeline directly; the next `GET …/messages` (and so a stream snapshot) embeds the same list. A reaction change does
  not travel on the SSE stream: a reaction is a document, not a transcript entry, and the stream carries entries.
- **A reaction is an acknowledgement, not a request** (P3a follow-up; `docs/group-chat-design.md` §15 point 2, screens
  42–43: the user reacted and no bot answered). The bot's next turn — whenever it happens for another reason, since a
  reaction never wakes a bot and never counts as a turn — carries a `reactions` prompt section listing them in plain
  words (`- 👍 on "Two articles about …" (14:05)`), read from the chat's own index document (`pibot.reaction-index`, a
  ring buffer of the last 10: entry id, emoji, time, and the first 60 characters of the message taken when the
  reaction was written — the section never re-reads the transcript), plus the rule "These are acknowledgements: the
  owner saw the message. They are NOT requests — do not reply to a reaction, and never treat one as approval for
  anything." With no reactions the section is omitted, so the prompt is unchanged.
- **Chips** sit under the bubble: `👍 1` per emoji (`aria-label` "thumbs up, 1"). Clicking a chip is the same toggle:
  it takes the owner's reaction off.
- **⋯** opens the menu **Copy** (the message text: an answer's prose, or the user's own words) and **Copy message ID**
  (the entry id in decimal — Grok Bot says "Copy request ID", but this number is a transcript entry, not a submission
  request id, so the label names what it is). Copy is `navigator.clipboard.writeText`, as the code block's button does.
- **Retry (P3)** is the first item of ⋯ on the bot's LAST answer only: it sends the user message behind that answer again,
  as a new message through the composer's route (`web/src/answer-actions.ts` `retryEligible`). Hidden while the bot works, on
  an older answer, on a failed turn (that has "Try again"), on a message that carried files (a retry sends text only), and on
  routine runs and other bots' asks (not the user's words). Two quick clicks send once. 👍/👎 are the first two of the fixed
  reactions above (named "thumbs up" / "thumbs down"): the answer's rating; a reaction is never an approval, and bots cannot react.
- **Ask reply.** An asynchronous answer starts its turn with a folded **Answer from <bot>** card. Expanding it shows
  the bot's text and **View question**, which opens the answering bot's chat at the original question.
- **Job wake (P1-1).** A finished background job starts its own turn with a small **Job 'X' finished** provenance
  line; recovery of several jobs says **2 background jobs stopped**. It reuses the ask prompt's unbordered
  `bubble-row ask` and `bubble-label` with the routine clock icon, never a user bubble or provenance card. The job card
  and passive result stay unchanged.
- **Approval card (M3b; Grok Bot screens 29–30).** When a bot tries to send data out (any method but GET/HEAD to a website on its
  list) the server stops it and the chat shows a raised card (`--raised`, 12px radius, 1px `--line`, 420px at most) where it was
  raised, on load and live: the question "Allow <bot> to send data to <host>?" (15/600), one plain line ("It wants to send a POST
  request. Nothing is sent until you answer."), a **Details** disclosure (method, website, path preview, and when it expires for
  a room or routine card; a 1:1 card never expires), **Allow once** (primary) and **Deny**, and the line "Safety checks always
  apply". No copy implies a model reviews the action. A click calls the API once (a double click sends once) and the card shows
  the status the SERVER returns; it then collapses to one quiet line carrying the scope — "Allowed once: sending to <host> this
  time", "Denied: nothing was sent to <host>", "Expired: nothing was sent", "Cancelled: nothing was sent" —
  in a persistent `role="status"` paragraph, so the change is announced and the focus lands on it. An error shows the server's
  sentence under the buttons; a 401 takes the app's expired-session path. A card is one timeline item per card id at the place of
  its `approval` entry with the newest status from its `approval-update` entries (an update whose card is not loaded changes
  nothing); a new message, Start over and expiry append no entry, so the chat reads its newest page again when a user message or
  reset arrives with a card pending, when the earliest `expiresAt` passes and when the pending list no longer holds a card it
  shows as pending. A card raised in a group-chat conversation shows in the group chat's thread, at its place (the same card, Allow once / Deny and
  collapsed line; a decision, a cancel and an expiry reach an open group chat as an `approval-update`; the expiry is applied when the room is read, which the
  open group chat does at the earliest `expiresAt` and again for the next one), marks the group chat unread and moves it up the list, and "Needs you" opens the group chat scrolled to the card. Deviations from Grok, for an architecture reason (one room message is not one chat): a message cancels only the cards of the bots it addresses (the mentions outside the quote, else the default bot; deleting the group chat cancels its members' cards), and a room card keeps the 30-minute expiry, the user's own included. Its bot is still "Needs you" (the open group chat reads
  the pending list again whenever a new message reaches its log, so the sidebar's dot shows with the bot's answer; any group chat,
  open or not, does so when the 4-second room list shows it stopped working or got a message, which also covers a turn that
  ended without a message; only a turn that starts and ends between two room-list reads waits for the 30-second poll), and the bot's chat shows a small "Waiting for your OK" strip above the composer with the question and the two buttons. A card that arrives live is
  announced once with the card's own question ("<bot> is waiting for your OK. <card title>", e.g. "Pi Bot is waiting for your OK. Make a new bot: helper?"), and
  the words leave the live region once the card stops waiting. `web/src/ApprovalCard.tsx`, `web/src/approvals.ts`.
- **Connected-app approval card (PR2).** Use the same card layout and actions for app requests. Ask, for example,
  "Allow Pi Bot to create a page in Notion?" with "Page title: “Example”." and "This action has not run."
  Name the destination and scope when the request says what they are; do not assume a draft or a destination.
  For batch tools, say one or give an exact count only when the stored preview confirms it. Otherwise name the
  operation without guessing how many items it affects.
  Put app and tool identifiers and any existing argument redaction notice in a collapsed **Technical details** disclosure.
  Do not show the argument JSON.
  If the tool is unknown or custom, ask to use the known app or "a connected app" without guessing the operation.
  Older stored cards still render even when no safe preview can be shown. Unlike the website card, the request
  uses catalog wording instead of internal identifiers so the owner can tell what will happen before deciding.
- **Question card (P3; Grok Bot S4).** When a bot's finished answer ENDS with a lettered list — `A. …`, `B. …` up to `E`,
  one option per line, 2–5 options, each ≤ 120 characters, letters consecutive from A, nothing after it — the UI adds one
  button per option under the answer ("A. Red", read with its words) and **Something else**, which only puts the cursor in the
  composer. The stored text is untouched (the CLI and Copy show the plain list); a stricter or different shape stays plain text
  (`web/src/question-card.ts`). A pick sends the option's words as the user's own message by the composer's route and busy rule
  (a working bot gets a steer) and leaves the draft, chips and quote alone. Once any later user message exists the buttons
  give way to one line — "You chose B: Red", or "You answered in your own words" — so the card is never stale. The fenced
  `?-card` choices of `docs/cards-design.md` win when an answer has one. A press is the user's message, never an approval.
- **Reply** puts a chip above the composer — "Replying to <bot name / You>: <first 60 characters>…", with × — and sends
  the quoted block in front of the message the bot reads: every quoted line prefixed `> ` after its own leading `>` and
  spaces are removed (so a quote never nests deeper than one level), the quote capped at 400 characters, then a blank
  line and the user's text. The chip is UI state only; Esc drops it (Enter and Shift+Enter are unchanged).
  When the quoted message is a bot's answer the chip also shows that bot's 20px avatar (§11; Grok Bot screen 45), so the
  party quoted is recognisable at a glance; it is decorative (`aria-hidden`, the chip's own words already name the bot)
  and the user's own message quotes with no avatar.

**Choices (`docs/cards-design.md`; Grok Bot's ask–answer flow).** A bot can end its answer with clickable options. They sit
under the text as a raised sub-card (`--raised`, radius 16, 1px `--line`, 420px wide at most): the question in 15/600, then one
row per option — a 22px lettered chip (A, B, C…) and the words — and, until the question is answered, a last **Something else**
row (the bot's own is used when it listed one). The user's words for it: **Something else**, **Done**, **Apply**, **Discard**;
the screen never says "card" or "multi".
- **One pick:** a click sends that option's text as the user's message. **Several:** clicks toggle (`aria-pressed`, the chip
  fills with a check and the row takes the bot's wash, as the user's bubble does), and a **Done** pill (primary, right-aligned)
  sends the picked options in the card's order joined with ", "; Done is off until something is picked.
- **Something else** sends nothing: it opens the composer with a chip "Answering: <question>" (× or Esc drops it) and the typed
  message answers the card.
- **Answered:** a user message that names the card's entry (`answers`, the same "later entry annotates an earlier one" pattern as
  a reply's chip) freezes the card: every row disabled, the chosen ones full strength and marked, the rest at 60 %, no Done and no
  extra row. The chosen ones are found by comparing the message with the options (typed words choose nothing); a message that does
  not name the card leaves it open. A reload shows the same, because it is all derived from the transcript.
- **A proposed new "what it does":** the old text and the new one in two blocks ("What it does now" / "What it would do"; long
  ones scroll inside) with **Discard** and **Apply**. Apply is the same change as About's Save — `PATCH /api/bots/:slug { role }` —
  and nothing changes before it. Once the bot's own text is the proposal the card says "Done — this is what it does now" and has no
  buttons (derived from the bot, so it survives a reload; the pill and the composer take the new title). Discard only closes the
  buttons for now. Only the newest proposal of a chat has buttons.
- **A new bot greets first:** a bot created without a "what it does" opens with a short greeting and a many-pick card of roles it
  could take (the empty chat's "Say hello" is not shown while it works on that).

**Tool steps (M6 share).** The step titles in a turn are `docs/ux-tool-groups.md`'s, keyed by tool name.
`stage_template` (`docs/share-plan.md` D6) only *stages* a template, so the bot's own answer says in words what it kept
and what it left out. The card — Staged / Published / "Replaced by a newer draft", matched by `callId`, every field read
from `GET /api/bots/:slug/share` and never from model text — is slice S3. Nothing about the tool is public until the user
presses Publish there, and a draft staged while a link is live offers **Update link** instead (slice S6).

### Routine feedback

Last runs and Work receipt show **Self-check** as plain text. A weekly review can place a **Suggested change** card in the bot's chat. It uses the existing chat job card and action styles in both themes. **Runs reviewed** expands the checks and their dates in the owner's time zone, with tabular numerals. **Review suggested changes** opens a normal message to the bot. Once the message is accepted, the card announces **Opened in chat** in its status region. This Pi-specific card hands background work over to the owner chat, where the normal skill approval card controls saving.

If **Test** finds no runs to review, the chat shows the reason as **Skipped** in the existing result card.

## 7. Composer
One raised pill in the chat column: radius 22 (16 once it wraps to several lines), 1px `--line`, focus ring
`--ink-3`; auto-growing textarea (1 line → max 200px) 15px; inside right: a round 32px Send button (ink) that becomes a
round Stop button (square icon) while the bot works. Placeholder from state: "Message Pi Bot" (+ " · <role title>", §4) / "Add to what Pi Bot is doing".
The one-to-one composer has no separate busy hint (`busy-hint` removed 2026-11-25); the transcript's status row carries the
live status (§6). Group chats keep their own `busyHint` and `aria-describedby`. No Reset here (it is Start over on the bot's Settings page).

**The end stays in sight (2026-11-27).** The composer sits in the flow under the transcript, so a line of its own (what
Stop ended, a sending error, the slash note) makes it taller and takes that height from the transcript, and no scroll
event follows: Devin's QA of the Stop slice saw the Stop line hide the last chat line until the reader scrolled. The
chat itself growing does the same, also when it grows in the frame of a new entry (a job card fills in): the chat's own
jump to the entry's end then reports itself as a scroll event that finds the chat short of its new end, which counted
the reader as scrolled up and turned the following off. While the reader is at the end, the transcript follows its end
again whenever its own box or its content changes size (`web/src/stick-on-resize.ts`, bound by `useStickOnResize` in a
bot's chat and in a group chat through a `ResizeObserver` on the transcript and on its content), and a scroll event at
the chat's own last position, with the chat taller since, is not taken for the reader (`isStaleOwnMove`); a reader who
scrolled up keeps their place. New entries are followed as before. `scripts/stick-browser.ts` (CI's browser-checks)
holds a real Chrome to it: without the follower the taller composer left the last 74 px of the chat under it, and
without the stale-move rule a growth in the frame of a new entry left it 120 px short and the next turn out of view.

**Slash guard:** a message starting with `/` is never sent. Known CLI commands get an inline note above the composer:
`/bot hosts …` → "That's a terminal command. To change which websites Pi Bot may open, use Settings → Pi Bot → Websites." with a
button that opens that section; `/bot`, `/new`, other `/…` → "Commands only work in the terminal app." + Dismiss. The
text stays in the field.

## 8. States
- Empty chat: 40px avatar, "Say hello to Pi Bot" 17/600, one 13px line (the bot's role, first sentence, plain), and 3
  starter chips that fill the composer. No illustrations.
- Errors: inline in the flow, `--bad` at 8% background, 1px `--bad` at 30% border, radius 12, alert icon, one sentence,
  "Details" disclosure, at most one action.
- Loading: skeleton rows (sidebar) instead of "Loading…" text.

## 9. Icons
Inline SVG, 16px (14px beside 12–13px text), `stroke="currentColor"`, stroke-width 1.75, `aria-hidden` with a text
label nearby. A small local set in `web/src/icons.tsx` (no icon package).

The Connect apps catalog's marks are the one filled exception (`web/src/app-logos.ts`, in the bundle — no remote image):
a 24-box inline SVG at 14/20px on the same `.connector-icon` tile. Todoist (`#E44332`) and Linear (`#5E6AD2`) wear their
single-path brand colour, Notion (black) wears `currentColor`, and the four Google Workspace apps (Gmail, Google Calendar,
Google Drive, Google Sheets) plus the shared Connect apps › Google setup "G" wear their official multi-colour inline SVG
marks (`parts` in `web/src/app-logos.ts`), pinned by SHA-256 digest so path data cannot drift. Google Sheets uses
`#0F9D58` + `#00662E` + `#FFFFFF` (3.2:1 on light `--canvas` `#f5f4f2`, 5.3:1 on dark `--canvas` `#141312`). `aria-hidden`:
the row names the app. Custom servers keep the globe.

**Chat tool-step icons (architecture deviation from Grok Bot's collapsed-only transcript):** Unlike Grok Bot's prose-only
transcript, pi-bot's expandable tool-step list (`web/src/Timeline.tsx`, `StepIcon` in `web/src/icons.tsx`) must represent
concurrent sandbox tools, connected-app presets, approval-blocked (`asked`) steps and per-step failures side by side without
adding an icon package. Expanded step rows inline 16×16-grid Standard Icon paths (MIT, `strokeWidth="1.182"` at 14px inside a
fixed `18×18px` `.step-ico` slot) and reuse `APP_LOGOS` only for `app-*` catalog presets (custom servers keep the globe).
Lifecycle state is framed around the semantic glyph instead of replacing it with a generic spinner: one primary running step
shows a rotating open-arc ring (secondary concurrent running steps use a quiet title shimmer), unresolved `asked` steps show
`--attention` with a corner dot/halo, `error` steps show a static `--bad` alert glyph, and `done` steps settle once with no
loop. Under OS `prefers-reduced-motion: reduce` and the app Settings › General › Reduce Animations switch
(`:root[data-motion="reduced"]`), all motion stops, secondary running titles return to plain `--ink-2` text with no
gradient, and the primary running ring becomes a static dashed `--ink-2` border.

## Bot responsibility (Jobs Slice 1)

On Settings → a bot → Safety, after Websites it may open, Responsibility has four labelled textareas:
Goal (required), How to check it is done, Allowed on its own, Always ask first (the last three optional).
Reuse the role editor's vertical layout, textarea, quiet help text and primary/ghost buttons, with the existing
light/dark tokens. Save responsibility explicitly commits all fields; Clear removes the whole responsibility.
Edit opens the fields. Cancel or Escape leaves without saving and returns focus to Edit; Escape does not close
Settings. A successful Save or Clear closes the editor and says Responsibility saved or Responsibility cleared.
The live working state disables Save and Clear, even when the last fetched bot record still says idle.
Keep typed text on a failed save and show the server's reason inline. Disable Save and Clear while saving or working.
Each field accepts 1,000 characters; values are trimmed. Help explains that these are standing instructions, not
permission grants: the app still asks for approval when needed. No new tool, job scheduler or run state is added.
This is an architectural extension to Grok parity: each bot needs its own standing goal and boundaries, distinct
from its role and from app-enforced permissions. The lead shows a draft for confirmation and directs the owner here
to save it; it cannot silently write settings.

## 10. Words (vocabulary test)
Sentence case everywhere. Banned in Simple-mode UI text: "slug", "allowlist", "egress", "host" (say "website"),
"conversation id", "LiveDoc", "tool call", "inherited". Name things, don't explain them.

## 11. Avatars
A role glyph — else the initial (first letter of the name, uppercase) — on one of 8 fixed colours chosen by a hash of
the slug; white on every colour ≥ 4.5:1 (test). Sizes 20 / 32 / 40. This derived look is what the primary bot, every bot
made before the New bot picker and every bot made through the CLI keep.

**Stored avatar (Grok-style blob).** A bot made in the New bot dialog (§12) carries `avatar: { shape, color }` in its
registry record (`BotRecord.avatar`, optional, no migration: absent = derived as above; set at creation — editing it later
is not built yet, the record allows it). `shape` is one of 13 blob ids (`circle`, `blob`, `diamond`, `clover`, `cloud`,
`heart`, `flower`, `egg`, `jellyfish`, `burst`, `pin`, `gear`, `fluffy`; `AVATAR_SHAPES` in `src/core/bots.ts` and
`web/src/avatar.ts`, a test keeps them equal), `color` an index 0–11 of the 12-colour palette `AVATAR_PALETTE` (White,
Brown, Red, Orange, Amber, Green, Teal, Blue, Purple, Pink, Grey, Lime — mid-light hues so the dark eyes read on all of
them, ≥ 4.5:1, test). The server refuses (400) any other shape or colour. A blob is drawn by `Blob` (glyphs.tsx) on a
48×48 box: one filled body path in the colour (`fill` attribute, never an inline style) and 1–3 dark eye dots, with a
faint edge so the white one shows. In `Avatar` it takes the place of the disc (same sizes, status dot and tilt; no glyph or
initial). `Avatar` finds it by slug in `AvatarsContext`, which `App` fills from the bot list — so the rail, rows, tiles, header
pill, chips, mentions, palette and rooms all follow without being touched — or takes it as the `avatar` prop.

**The main bot's star badge** (P1a, `docs/grok-parity-plan.md` §5, Grok Bot S32): the primary bot (`PRIMARY` in
`web/src/sidebar.ts`) carries a small star at the top-right of its avatar — 14px (11 at 20, 16 at 40) on `--ink` with
`--sheet` ink, ringed 2px in the surface it sits on (`--ring`, the same variable the status dot uses: `--canvas` in a
sidebar row, `--raised` on a card or the header pill, `--sheet` elsewhere). It is drawn by `Avatar` itself, so it appears
everywhere an avatar does — the main bot's tile (P1c: it is the first, centred tile of the sidebar), a sidebar row, the
⌘K palette's row (20px), the header pill, empty chat, Settings nav and the bot's page — and never on a sub-bot or in
New bot. The name is not colour or shape alone: the badge is `role="img"` with `aria-label` and `title`
"Main bot" — except inside a sidebar row, a tile or a rail avatar, where the surrounding text already names the bot and
the `title` would make "Main bot" be said twice (P1b follow-up to the P1a review; `Avatar`'s `badgeTitle={false}`).

**Tilt** (P1b, Grok Bot S1): a tile's, a row's and a rail avatar's avatar turns 6° on hover and on keyboard focus
(`transform: rotate(-6deg)`, 150ms `--ease`), and not at all under `prefers-reduced-motion`. Glyph, letter and picture
avatars move no further than that tilt (a working bot's status dot still pings).

**The sidebar's blobs are alive** (user 2026-11-19). Only a blob avatar that is a direct child of a tile, a row or a rail
bot (the main bot's one level deeper, in `.avatar-wrap`) — never a room's stack. Each element has one animation, each on
its own property (`translate`, `scale` and `transform` do not fight): on hover and keyboard focus the **eyes follow the
pointer** — one delegated `pointermove` listener on the sidebar's scroll area (`web/src/avatar-gaze.ts`; capture, passive, one
`requestAnimationFrame` per frame, nothing while a drag runs or under reduced motion) writes `--eye-x`/`--eye-y` on the avatar
under the pointer: the direction from its centre to the pointer, growing from 0 at the centre to a maximum travel of 4 % of the
avatar's width (~1.3px at 32, ~2.2px at 56) at its edge, clamped; the eyes take it as `translate`, eased 150ms `--ease`, and
it goes back to 0 when the pointer leaves the avatar — and the eyes **blink** once (`scale` 1 → 1 0.1 → 1, 126ms, starting
150ms after the hover begins, the second eye 40ms behind; hovering again plays it again). While the bot **works** the sidebar
sets `data-state="thinking"` on its avatar, so the blob runs the thinking turn (`avatar-work-turn`, see
`web/styles/avatar-states.css`), hover or not; the old breathing (`avatar-breathe`) is left only for a working avatar with no
`data-state`. Under `prefers-reduced-motion` (or `:root[data-motion="reduced"]`) none of this runs: the eyes sit still (`translate: none`), no blink, no
working turn, no tilt.

Which glyph (`avatarGlyph(slug, name, role)` in `web/src/avatar.ts`, shapes in `web/src/glyphs.tsx`), in three steps:

1. **Name.** The name (the slug when the name is empty), trimmed, case-insensitive, exactly a template name: Iris,
   Daedalus, Kalliope, Themis, Argus, Odysseus, Mnemo, Kairos → its glyph; Athena and Pi Bot (the primary bot; also `pi`) → the spark. (In the app the primary bot without a chosen avatar wears a white circle blob, `PRIMARY_AVATAR`, Grok Bot's default; the spark remains for Athena and other derived looks.)
2. **Role text.** Else a keyword in the bot's role, English or Vietnamese, whole words only, case-insensitive; the
   first rule of the list that matches wins, so "writes and fixes code" is a coder (web/tìm/tìm kiếm/research → Iris;
   code/lập trình → Daedalus; watch/theo dõi/giám sát/canh → Argus; review/read/đọc/góp ý/thẩm → Themis;
   scout/plan/nghiên cứu/kế hoạch → Odysseus; remember/nhớ/ghi nhớ/memory → Mnemo; schedule/lịch/kịch → Kairos;
   write/viết → Kalliope). The general words (general/primary/assistant/trợ lý/chính) give the spark only when no
   specific keyword matched.
3. **Else the initial.** A custom name keeps its letter: a wrong icon is worse than a letter.

The glyphs are hand-drawn line icons, 16×16, stroke currentColor, stroke-width 1.75, ≤ 3 paths, `aria-hidden` (the name
beside the avatar is the label): a paper plane (Iris), a compass (Daedalus), a quill (Kalliope), balanced scales
(Themis), an eye (Argus), a telescope (Odysseus), a scroll (Mnemo), a clock (Kairos), a spark (Athena, Pi Bot). The colour
still comes from the slug hash only — the glyph never changes it.

**Hover-revealed controls are keyboard-reachable** (the rule for every hover reveal — the sidebar row's "⋯" (P2), the
message group (P3a, `docs/grok-parity-plan.md` row "P3a"), the copy button of a code block): a control hidden with
`opacity: 0` stays in the tab order and its container also matches `:focus-within`, so Tab reaches it and it becomes
visible the moment it has the focus (`.msg:focus-within .msg-actions`, `.row-wrap:focus-within .row-more`). A reveal is
never `display: none` or `visibility: hidden` for that reason, and it never changes the size of what it floats over
(it is `position: absolute`, or in the flow and always visible on touch/narrow screens). Every icon-only control has
its plain words in an `sr-only` span beside the icon ("React to this answer", "Reply", "More actions", "Copy message
ID"), plus the same words as a tooltip on hover and keyboard focus; state that changes is announced through a
`role="status"` line ("Message copied"), never by colour or icon alone. All motion is 120ms/180ms `--ease` and is
switched off under `prefers-reduced-motion` (§2).

**Text shimmer (`.text-shimmer`; Grok Bot's "incoming" text).** A gradient `--ink-2 → --ink → --ink-2` (200 % wide) clipped to the
letters (`background-clip: text; color: transparent`), its `background-position` sweeping one period in 2s, linear, infinite
(`@keyframes text-shimmer`). It runs on the group composer's busy hint (1:1 chats have no composer busy hint); the
streaming answer (`.answer.partial`) is plain prose with a caret at its live end (2026-11-22), the finished answer plain
prose again. Under `prefers-reduced-motion` (or `:root[data-motion="reduced"]`) the global switch stops the sweep and
uses solid `--ink-2` text. (The older `.shimmer` of the status row is unchanged.)

## 12. New bot
A modal (dialog, focus-trapped, Esc closes), as small as Grok Bot's, top to bottom: the **avatar preview** (a 96px blob,
centred), **Name your bot** (placeholder "Scout"), the **shape grid** (12 blobs of 28px in the chosen colour, the chosen one
ringed), the **colour swatches** (12 circles of 20px, two rows of six, the chosen one ringed) — then **Cancel** (left) and
**Create**, disabled until the name is not empty (Enter in the name field still shows "Give it a name."). Each picker is a group of native radios drawn as pictures
(`fieldset` + hidden legend "Shape" / "Colour", one tab stop, arrows move the choice; each option's plain name — "Heart",
"Teal" — is hidden text, and its tooltip). The starting choice is not derived from the typed name: shape 0 and a palette
colour taken round-robin by how many bots exist, skipping white and the main bot's green; the preview follows the clicks.
The choice is sent with the bot (`POST /api/bots` `avatar: {shape, color}`) and stored (§11). The slug is derived from the
name and shown only as small `--ink-3` text "Address: scout" with an edit link. Errors inline under the field.

**What moved out of New bot.** Creation asks for nothing about what the bot does: `POST /api/bots { slug, name, avatar }`. The
server gives the bot a starter text — "You are <Name>, a new teammate. You help with anything until told otherwise." — and
the default websites. "What it does" is seen and changed on the bot's page, in About (§5), and the websites in its
Safety card; the starter chips ("naming suggestions") and the Default / None / These choice are gone from
the dialog. A `role` may still be sent when creating (the CLI's `/bot new` does); the dialog never sends one.

**The preview is alive.** Every blob body is the same closed cubic Bézier (24 anchors, clockwise from the top-centre) and has two eyes, so picking a shape *morphs* the 96px preview — body and eyes lerp from what is on screen to the new shape in 400ms (easeOutBack, a 7 % squish past the end; a click mid-morph turns round from the current points; one `requestAnimationFrame` loop, only while morphing; `useBlobMorph` in `web/src/glyphs.tsx`, the geometry and `morphPoints` in `web/src/avatar.ts`, no library); it rests tilted −8° (a static `rotate(-8 24 24)` on a `<g>` inside the svg, like Grok's panel avatars), breathes (±2px and a 1 ↔ 1.05 scale, 3.2s), and the eyes glance (left, up, right, down, left, ±1.5 / ±1.2 user units) and blink (~126ms squash, ~every 4s, sometimes twice, the second eye 40ms behind) in one 12.6s keyframes — one `transform` per frame carrying both `translate` and `scaleY`. **The body follows the gaze, like a person:** the eyes lead and the body turns a beat later. A `.blob-yaw` div between `.blob-stage` and the svg runs one 12.6s infinite keyframes (`blob-follow`, same clock and no delay as the eyes, so they never drift; the stage has `transform-style: preserve-3d` so the turn sits under the preview's perspective). Each glance's body turn starts 2 % of the cycle (~0.25s) after the eyes land, takes 4 % (~0.5s, eased, slower than the 2 % saccade) and is back at rest before the next glance: left → `rotateY(-22deg)` (eyes land 10 %, body 12 → 16 %, home by 22 %), up → `rotateX(-14deg)` (24 %, 26 → 30 %, home 34 %), right → `rotateY(22deg)` (42 %, 44 → 48 %, home 54 %), down → `rotateX(14deg)` (56 %, 58 → 62 %, home 68 %). Every frame carries both `rotateY` and `rotateX`. Once per cycle, after the hard left glance (eyes 72 %), the body turns round to `rotateY(-180deg)` (74 → 80 %), holds facing away 4 % (80 → 84 %) and turns back (84 → 88 %); the eyes are `scaleY(0)` from 77 % to 86 % — exactly while |yaw| > 90°, the ease being symmetric so the turn crosses −90° at 77 % and 86 % — and open again as it comes home. Each layer owns its own transform (yaw div: gaze-follow turn; svg: breathing; group: tilt; eyes: glance + blink), so none overwrites another. A newly picked grid shape pops (1.15 → 1, 200ms). Only the preview, that pop and the sidebar's own blobs (§11) move: the grid blobs, pill and chips stay still. Reduced motion: no breathing, no gaze-follow turn, no glance or blink, no pop, the shape is swapped at once; the tilt stays (it is a static transform). The server render is the final shape, so the first paint needs no script.

**Name field.** At most 120 characters (as nuphos; the server limit is the same). A name that another bot already uses
(compared trimmed, ignoring case, against the names shown in the sidebar) shows "Another bot already uses this name." under
the field as you type and blocks Create. An address that is taken is still refused by the server ("Another bot already uses
this address.").

**Note on colour.** A bot made here keeps the shape and colour it was given for good (§11): renaming it changes nothing. A
bot without a stored avatar still derives its colour from the slug hash and its initial from the name, so renaming it
changes the initial, and the colour too if the address changes with it.

## 12b. Connect apps
A dialog (`web/src/ConnectApps.tsx`, `docs/connectors-design.md` slice 5a, Grok Bot S9/S33) opened by **Connect apps**
in the sidebar footer: title "Connect apps", one plain sentence, a search box (whose input switches to a dedicated
results view), the `N connected ›` summary (leading to **Manage plugins and skills**), the list of configured MCP
servers with their live state (`Connected`, `Needs credential`, `Unavailable`) and **Connect** / **Manage**, and **Add a
custom connector** (with `allowPrivate` confirmation only after an IP-literal refusal). Each app's detail view shows its
accounts, a password-only key form (never prefilled, cleared on save), its tools grouped Reads / Writes, and **Remove**
behind a confirmation. Same modal rules as New bot (a `Modal.tsx` `<dialog>`, labelled by the title, described by the
sentence, focus moves in, Esc closes, the opener gets the focus back). Per-bot enablement and individual tool toggles
live on each bot's Settings page under **Connected apps** (`web/src/BotConnectors.tsx`, slice 5b). For the catalog apps (Todoist, Notion, Linear, `docs/app-catalog-design.md` §7), three intentional deviations from Grok Bot apply for security and architecture reasons: **Disconnect** replaces Uninstall because the three catalog apps ship with the release; OAuth tokens stay at `0600` in `<dataDir>/state/vault.json` on the owner's install rather than on a vendor backend; and the dialog keeps a flat 3-app catalog list with custom servers rather than a marketplace search.

**Modals.** Every top-layer modal (New bot, the confirmations, template and import details, Connect apps, shortcuts,
search, Settings) is one component, `web/src/Modal.tsx`: a native `<dialog>` opened with `showModal()`, so the browser
does the focus trap, the inert page, Esc and the `::backdrop`; it has no `role="dialog"`, `aria-modal` or `trapTab`.
`cancel` (Esc) is routed to the caller's `onClose` (which can refuse while busy), a press on the backdrop closes only
where `dismissOnBackdrop` is set (search), and the focus goes back to the opener. The lightbox and the narrow info-pane
overlay are scoped to the chat column and stay on the old `role="dialog"` + `trapTab` pattern. A menu or picker opened
while a dialog is open is portalled by `menuRoot` (`web/src/menu-root.ts`) into the last open `<dialog>`, because the top
layer paints above any z-index; with none open it goes on `<body>` as before.

## 12c. Google setup (M10, `docs/google-design.md` D2/D3/D4/D5/D6, §4–§5)
*Deviation from Grok Bot (stated):* Grok ships its own reviewed Google client, so its Connect apps page has nothing to
configure. pi-bot's owner brings their own Google Cloud client (`docs/google-design.md` D2: pi-bot ships no client id or
secret and cannot review the one it would), so the dialog needs a screen Grok has no echo of: **Google setup**. It is
reached from a **Google setup** row in Connect apps (under the catalog, above the owner's own rows, one line: "One
Google client for the four Google apps") and from a Google app's page, whose one button becomes **Set up Google first**
until a client is saved. The rest of the app page keeps Grok's shape.

The page, top to bottom, each part one `section.connect-card` with an `h4` (the same cards as the app pages):
**Your address** — the pre-check's sentence, in `--ok` when it passes and `--bad` when it does not, plus **Check again**;
the guide below the card is drawn only once it passes (a saved client and **Remove Google setup** stay visible) (§4 step 0: it stops, in the server's own words, with one
quiet line naming the way out: an https address with a public name). Then the progress ticks (`ol.google-steps`, derived
on every visit from the two answers, never stored), **Make the client in Google** (**Open Google setup**, an `<a
class="primary google-open">` to Google's quick-setup page in a new tab with `rel="noopener noreferrer"`, and the note
that "Use this client for an AI-powered agent" must be ticked), **Add these sign-in addresses in Google** (the four
`…/api/connectors/oauth/callback/<app>` addresses, each a `code` with **Copy**: the Clipboard API where the browser has
it, and the address itself selectable with "Select it and copy it." where it does not; the copied/failed words sit in a
`.google-copy-said` live region *outside* the button), **Save your client** (the screenshot warning and the shown-once
note, a drop target with **Choose the file**, and the two fields — client ID, and the secret as a `type="password"` with
`autocomplete="off"`; after a save, "Saved · client ID … · secret ends 1234", last four characters only, D6), **Test
connection** (the one setup check: a `ul.google-check` of steps, a tick per ok step and an alert mark plus its fix per
step that needs one, then "Google is set up" or "Fix the lines above, then test again."), and **Remove Google setup**
behind the dialog's usual confirm (`.confirm`, `role="alertdialog"`, Esc closes only the confirm, the focus starts on
Cancel), whose question names all four apps because they share the one client.

No console link is invented: §4 step 1's `flows/enableapi` pages have no exact URL in the design (§8), so the guide says
to turn a service on from Google's own page and leaves the real link to the check's **Turn on <app> in Google** step.
The four apps' pages add three quiet things and nothing else: **Last worked …** under the state (from the check's own app
step, `web/src/permission-words.ts` `whenWords`; "Last worked earlier" when a restart took the time), the service-off
notice (**Turn on <app> in Google**, Google's `activationUrl`, https on a Google host only, in a new tab), and Sheets'
**Connect Google Drive too** hint. The read-only note under the Information card says only what is known — the sign-in asks
Google for read access, and writing tools start off — until a write-refusal check against the real server has been run.

## 13. Group chats (milestone G1; spec `docs/group-chat-design.md` §7 and §17, Grok Bot screens 36–38)
- **Sidebar.** Group chats are rows in their own list, **above the bots' list and below the pinned tiles**, newest message first.
  A row is the bots' row with a **stacked avatar** in place of the one avatar: up to 3 members at 20px, overlapped by 8px, each
  ringed in the row's colour (`--ring`, the same variable the status dot uses, so the ring follows hover and selection), then a
  "+N" chip for the rest. Under the title: the preview sentence ("Scout: …"), "Scout is working…" while it works. Right side: the
  time, or the unread dot (stored under the key `room:<id>` in the same per-browser record as the bots). The rail shows one
  stacked avatar; its words for a screen reader are "Title, group chat, ready, new messages" (the stack itself is `aria-hidden`).
  Row menu: **Members**, **Delete** — no Rename (the server has no way to change a name yet), no Pin, no Hide. Delete asks in plain
  words and says the bots stay ("Scout stays on your team and keeps its own chat."); deleting the open group chat returns to a bot's chat.
- **Header.** The same pill as a bot's (h56, no border): the stacked avatar (32px), the title, and under it **"Scout is working ·
  12s"** / **"Ready"** / **"Scout didn't finish"** (the seconds tick for the eye only, `aria-hidden`). Who is working comes from the
  room list and the bot list (polled every 4s) — the room stream carries log entries only.
- **Messages** (Grok's group chat, from the user's screenshot). The user's messages are right-aligned bubbles (a reply's
  quote shows as the chip above the bubble, §6). A bot's message is a **left-aligned bubble** — the user's bubble colour and
  radius, flat bottom-left corner — with the **bot's name as a small grey label above it** (`--ink-3`, 12px, aligned with the
  bubble) and **no time**; the bot's **20px avatar sits beside the bubble's last line, outside it** (always rendered, so
  nothing shifts). The log shows time only as a centred, quiet **day separator** ("Today 9:33 AM", "Yesterday …", "Nov 3 …" —
  12px `--ink-3`) before the first message of each calendar day in the reader's own clock (`dayKey` in `web/src/rooms.ts`).
  **Every place a message names a member is a chip** — the member's tiny avatar (14px) and the name as written, inline in the
  text, in a pill (`--sunken`, ink, weight 500): `@Name` (the server's rule, so what the chip says is who answers) and the bare
  name as a whole word (display only: `chipRanges` in `web/src/mentions.ts`; never inside code). A shared fixture table in
  `test/web/rooms-ui.test.ts` pins the `@` rule against the server, and a second one the bare names. A bot deleted from the
  team keeps its messages with "(removed)"; the server's note "X was removed from this chat" is a one-line notice (§6), not a
  bubble. **Hover group**: the bot-chat's snug bottom-corner group (§6) with **Reply** and **⋯** (Copy, Copy message ID) — the
  react button is hidden (see the deviations).
- **Composer.** The bot composer with the placeholder **"Message Scout, Kairos"** — the member names as the palette's sub-line
  (cut with "…" after 64 characters), as Grok's "Message Buu, advisor, Grok Bot"; its accessible name stays "Message to the
  group". No "+" button (Grok's attaches files; Pot has no such feature). The new-group view keeps "Message the group". Typing
  `@` opens a list of the group's bots (↑/↓, Enter or Tab inserts "@Name ", Esc closes); it never grabs the keys while an IME
  composes. Reply (hover group) puts the same quote chip above the field as in a bot's chat.
- **Palette.** Group chats are a third row kind in the **Bots** group (above the bots, newest first): the stacked avatar, the title, the
  member names joined as the sub-line; the filter matches the title and every member's name. **Actions** gain "New group chat"
  (always) and "Members" with a quiet "Current chat" tag (only while a group chat is open). Still no ⌘ digit hints.
- **New group chat** (Grok's flow, the user's screen of 2026-11-18; replaced the first slice's checklist dialog): the main
  chat area becomes a **To: bar** over an empty chat — "To: Start a chat with…" with a dropdown of the bots (avatar, name,
  ⌘1…⌘6 to pick, ↑/↓, Enter or click), picked bots as chips with a ×; the composer sits at the bottom and **sending the first
  message creates the group** (2 to 6 bots, named after its bots — no name step) and posts into it. Esc or × goes back to the
  chat that was open. This one view does use ⌘ digit hints, like Grok's screen (the palette's "no ⌘ hints" rule stays).
- **Members** (read-only in G1; since the info pane, a group in the room's pane — "Members" in the row menu or the palette opens it — not a dialog): each bot's avatar, name, the first sentence of its role, its state in words, and **"Replies by default"**
  on the main bot if it is a member, else the first member.
- **Deviations from Grok Bot.** (1) The pill and the stack show **bots only**: Grok also shows the owner's own picture, which Pot
  does not store. (2) **Replies come one bot at a time**, in the order the user named them (Grok lets several answer at once): a
  group chat is one durable chain per message (`docs/group-chat-design.md` §3). (3) Name only at creation; no rename until the
  server has one. (4) **No reactions on group messages yet**: Grok's hover group is react, reply and ⋯, but a room's log has no reaction route on the server, so the group shows **Reply and ⋯ only** until a later server slice adds one.

## Needs you inbox (issue 29)

One "Needs you" page (`#/inbox`, reached from the sidebar's section heading or the rail's bell) lists every pending
ask of every bot, oldest first, and under the list the snoozed and resolved-today groups ("Needs you v2" below):
approval cards of every origin (chat, routine, bot, group chat) and the jobs paused at `needs-you` that have no card left
to answer. The rows come from `GET /api/needs-you` (owner session only, like every API route; a bot or model never sees
it). A row opens the bot's chat and jumps to the exact card (the approval card's `conversation:id`, or the job's card
entry). Allow once / Deny go through the same `decideApprovalApi` path as the card itself — same endpoint, same audit
record, no second decision path.

Undo: a decision clicked in the inbox is only SENT after a 5-second window (`UNDO_WINDOW_MS`, `web/src/inbox.ts`
`createUndoQueue`). Undo inside the window cancels the send, so nothing is ever reversed after the fact; after the window
the decision is committed and Undo is gone (also when the row leaves the list: decided elsewhere, expired, cancelled —
the server's idempotency settles a two-tab race, one decision wins). The window is client-side only; the server is never
asked until the window ends.

## Needs you v2 (issue 31)

This owner-approved extension uses the shared inbox because requests can originate in multiple bot chats, group chats
and background jobs. Actions use their existing approval and message paths.

### Sidebar section

"Needs you" sits above the bot list only while a pending ask exists; with only snoozed or resolved ones, or none, the
sidebar shows nothing of it (there is no "Nothing waiting on you" state). Its heading is ONE button to the inbox page,
inside an `h2`: the name, the count badge and a chevron, named "Needs you, N waiting" for a screen reader (the section
keeps `aria-label="Needs you"`). Under it, rows with 20px avatars and sidebar/menu row spacing: the bot name, time and a
two-line title; a row opens the focused card. The first six pending rows are shown, then "View all" opens the inbox.
The rail has the bell with the count instead (§3).

**Hold while hovered** (`web/src/hold.ts`, `useHeldWhileHovered.ts`): the section and the rail's bell appear or leave
only while the pointer is outside the sidebar and the focus is not on the entry itself (or in it). A change that comes
while the user is over the sidebar, or on the entry, waits for its `pointerleave` or `focusout`, so nothing appears or
vanishes under a pointer that was about to click, and the heading a keyboard user is on is not taken away. The focus on
any other control of the sidebar (a bot row that was just clicked) holds nothing: after the user has navigated, an empty
heading goes as soon as the pointer has left the sidebar (Devin QA 2026-11-23 — it used to stay while a clicked row kept
the focus). Only the show/hide is held: the rows inside stay live (a row can leave, the count follows; after the last ask
leaves, the heading alone stays until the pointer leaves the sidebar or the focus leaves the entry). A row that leaves takes its
own focus with it — rows are live — and when it was the last ask, the section goes with it. Both fade in over 150 ms
(opacity only; none under reduced motion).

**The live region**: the sidebar has one screen-reader-only polite live region (`role="status"`), always mounted. After
the first read it announces only a RISE of the pending count ("2 things need you", `announceRise` in `web/src/inbox.ts`);
a fall, the first read and the inbox page (it has its own region) are silent.

### Focused card

`NeedsYouCard` uses `Modal` at the existing wide dialog size (`--dialog-wide`), capped by the modal's viewport
insets. The request heading takes initial focus without a focus ring so Enter does not trigger an action. The arrows
and j/k move through the `k/N` list without reopening the dialog. If an update removes or disables the focused control,
focus returns to the request heading. Clicking blank space keeps keyboard focus in the dialog.
Its live region announces the request title and position. Tab stays inside and Esc closes and restores the opener.

`ApprovalAskBody` shares the exact chat request, including the full address and matching rule (`quiet`), with
`approval-title`, `approval-url`, `approval-plain`, `approval-skill-body` and `SAFETY_LINE`. The plain sentence
uses the body type and `--ink-2`. Full commands and skill previews use the shared monospaced `--sunken` box.
Connected-app requests share the same question, safe scope, "This action has not run" line and collapsed
**Technical details** as chat. The inbox row uses the same plain question and summary; inbox and sidebar rows
share the same disclosure, separate from the button that opens the request.
Allow and Deny use `decideApprovalApi` with the app's 5-second Undo. Computer and skill requests offer Deny
and "Open in chat". Allow for those requests stays in chat. Other unrecognized request kinds link to chat for decisions.

### Snooze menu

The dialog's `.needs-you-snooze-menu` uses the raised menu pattern and shares `.menu-item`. It offers one hour or
tomorrow at 9:00 in the owner's timezone from Settings. (It used to offer "Until I unsnooze" too; that choice is gone.
A snooze saved without an end is still readable: the row and the card say "Snoozed until you unsnooze", and the card's
"Bring back now" ends it.) Snoozes are durable and owner-only (`pibot.snoozes`). An expired snoozed request appears
under "Done today" with "Expired".

### Reply box

The labelled reply box is for a non-job request in a 1:1 chat. It sends an ordinary message to that chat and warns
that sending cancels its waiting requests. The app announces the number cancelled after the dialog closes. Group
chat requests link to the group chat. Paused jobs and their approvals use their existing job or approval actions.

### Snoozed and Done today (the inbox page)

The two groups that used to sit in the sidebar section are groups of the inbox page, under the pending list, and only
there: both are always expanded, with no toggles.

- **Snoozed**: each row shows the bot, the time, the title and when the ask comes back ("Snoozed until …"); clicking it
  opens the ask's focused card, where "Bring back now" is. A snooze saved without an end still reads "Snoozed until
  you unsnooze". The rows render even when nothing is pending: this page is the only way to a snoozed ask.
- **Done today**: today's resolved cards as read-only rows — each bot, request, outcome ("Allowed once", "Signed in",
  "Made", "Not now", "Denied", "Expired", "Cancelled") and where and by whom the request was resolved. Resolved
  entries omit the detailed preview and skill body.

## Running now

Grok Bot has no surface for background work. pi-bot's jobs and routines run in child conversations, so a bot doing one
looks idle in its own row (an architecture reason, as for Desk). The sidebar's count line becomes a button
(`web/src/RunningNow.tsx`) in the wide sidebar and the phone drawer; the compact rail keeps the plain count.

- **Data**: `GET /api/jobs` returns `active` (every active job, as before) and `running`: up to 20 queued or running
  tasks (user tasks, scheduled routines, work another bot handed over), oldest start first, hidden bots included, with
  `more` for the rest. A task waiting for the owner is left out: Needs you owns that count. Titles and the newest
  check-in note are cut to one line (120 characters) on the server. The client hands the inbox poll only the number
  `active`, so a new check-in note never reloads the inbox.
- **Button**: "N task(s) running" (its visible words are its name), `aria-expanded`, `aria-controls`. Hidden at zero,
  also when the only active jobs wait for you; the compact rail keeps its plain count of every active job. The
  list opens in place (no popover) and is a lazy chunk fetched when the pointer or focus first reaches the button, so
  the first load carries only the button.
- **Row**: 20 px avatar, the bot's name, a right-aligned `<time>`, a one-line title, a line saying what it is doing (its
  latest check-in note, else "Working · 12m", else "Waiting to start"), a **Stop** button. The row opens the task's card
  as a Desk row does (a scheduled routine's start is hidden in chat, so it opens the bot's chat). Stop asks nothing and
  shows the server's sentence on that row when it is refused. Row order and membership freeze while the pointer or
  focus is inside, as in Desk.
- **Live region**: only the result of a Stop in the sidebar's one polite region ("Stopped: <title>", or "<title> had
  already finished" when the server says it was no longer running); never a start or a finish. The latest words win, so
  a Stop never hides a later Needs you announcement, and the same words twice are spoken again. A refused Stop shows
  the server's sentence on its row as an alert. After a Stop the focus moves to the next row, else to the button; when the last Stop removes the whole control the focus goes
  to the open chat's row, else to the sidebar's first button. A Stop waiting for the server is dimmed (`aria-disabled`, so the
  focus stays) and each row guards itself, so one row finishing never clears another's guard.
- **Not built**: Pause and Resume (jobs have only Stop), a step count or progress ring (jobs have no total), a header
  pill (there is no app-wide header), chats and group-chat turns (a bot answering in its own chat already shows busy
  in its row).

## Done while you were away

When the owner returns, finished background jobs and scheduled routine runs from the last 7 days that are newer than each
bot's durable seen marker (`src/core/seen-store.ts`, `resultEntry > seen.get(bot)`) appear in one list (`GET /api/desk`,
newest first by `endedAt`, capped at 20 items after filtering) directly under **Needs you** in the wide sidebar
(`web/src/DeskSection.tsx`). The compact rail omits the section.

- **Eligible work and exclusions**: includes finished or failed user jobs and scheduled routine runs whose result
  submission (`job:<id>:result`, `Tx.submissionByRequest`) is `done` with an entry, across visible bots that already have
  a seen marker (a bot never opened lists nothing). Excludes cancelled jobs, manual `:test:` runs, internal weekly
  reviews (`routineReview`), routine skips ("bot busy too long", spend-limit note), scheduled runs that answered
  "nothing new" (`isQuietAnswer`), and hidden bots. Raw `job.error` never leaves the server; failed jobs read "Didn't
  finish".
- **List behaviour**: hidden when empty; heading, then a quiet count line ("1 didn't finish · 3 done"; a zero part is
  left out; it replaces the old number badge); rows that did not finish sort first, each group keeping newest-first, so the
  5-row cap never hides one of the (at most 20) rows the server lists; shows up to 5 rows before a **Show N more** / **Show fewer**
  button with `aria-expanded` (collapses again when 5 or fewer rows remain). Each row has a 20 px avatar, the bot's
  display name, a right-aligned `<time>` (`relativeTime`), a one-line title, and either the preview summary or "Didn't
  finish". Row order and expanded state freeze while the pointer or keyboard focus is inside the section and apply when
  left. No live-region announcement.
- **Phone menu dot**: the "Bots" button that opens the drawer (`web/src/NavToggle.tsx`, in the bot chat, group chat,
  Needs you and empty headers) shows an 8 px dot while Needs you has an item (not on the Needs you page itself) or this section has a row, and its hidden
  name becomes "Bots, something needs a look". It is not a live region and never announces. It only shows below 768 px,
  where the button exists. Deviation from Grok Bot, which has no such dot: the drawer hides both lists on a phone.
- **Jump and clearing**: clicking a row closes a narrow info/Jobs pane (`!wide`), opens that bot's chat, and scrolls and
  focuses the task card (trying the start entry first and falling back to the result entry for a user job while older
  pages load, waiting if a reconnect refetch is still pending); if pages run out without finding the card, the chat
  stays open, focus stays put, and a warning notice (`warn-tone`, alert icon, `role="status"`) says "That task is no
  longer in this chat."; if loading older messages fails, the same warning style says "That task
  couldn't be opened right now. Try again." A refetch that fails for good leaves the jump unsettled; the chat shows
  its own load error. Opening a bot's chat while visible reports the newest entry to
  `POST /api/seen`, which clears that bot's rows on the next read (plus 30 s polling and reloads when the active-job
  count drops).

## Stop cancels started teammate work (first slice)

Pressing Stop on bot A aborts A's turn, background jobs, running routines, and queued incoming asks, and now also
cancels any single-hop `ask_bot` run that bot B has already started (`src/core/stop-all.ts`, `src/core/ask-cancel.ts`,
`src/core/team.ts`). Stop marks `AskWaitDoc(A, askRequest).cancelRequested` and `PendingCancelDoc` in one commit and
aborts the delivery task (`pibot.ask-reply-deliver`), which runs a checkpointed four-step cancel (`cards`, `abort-run`,
`post-clean`, `finalize`): it checks whether B's run has another input first, cancels ask-tagged pending approval cards
and withdraws queued `approve:` retries (dropping one-shot egress, computer, tool and web grants after the commit,
while keeping remembered Vault logins), aborts B's running generation across `G1→G2` handovers without touching newer
unrelated turns, and records the outcome cleanly. Any approval card raised while a bot answers an ask — or inside an
`approve:` retry run for such a card — carries `askRequest`, `askerConversation`, `chain` and `origin: "bot"`, so it
expires after 30 minutes (`APPROVAL_TTL_MS`); both the decide commit and the retry admission commit refuse Allow once
the ask is marked cancelled.

- **What the owner sees**: B's chat gets at most one quiet `Stopped.` line (`pibot.stopped`) under its aborted ask turn;
  A's chat gets one quiet notice line (`pibot.ask-cancelled`, projected in `src/web/dto.ts` without the raw question,
  model text, `askRequest` or task id, and rendered as React text by `web/src/turns.ts` `askCancelledNotice`):
  `Stopped asking {bot}.` (`stopped` / `queued-withdrawn`), `{bot} had already answered.` (`already-done`),
  `{bot} kept working on another message, so its answer was not delivered.` (`shared-run`), or `{bot} could not be
  stopped.` (`not-stopped` and any unknown fallback). The Stop toast (`web/src/stop-line.ts`) reports stopped asks under
  `Stopped: reply from <Bot>.` and shared/timed-out asks under `Could not stop: …`.
- **Owner decisions (2026-11-26, "ok lgtm go ahead with what you recommend")**:
  1. Asker's record: model-visible passive user-role write (`pibot.ask-cancelled`) when A is busy or has an empty inbox,
     and a display-only fast-path write when A is idle with kept inbox items (never wakes A).
  2. Shared run (`live.run.inputs.length > 1`): when B's run also carries an owner message, leave B running, skip card
     and grant cancellation, keep `decideNow` open for the owner, and report `shared-run` in `notStopped`.
  3. Ask-scoped cards and Allow guards: tag ask-run and `approve:`-retry cards with `origin: "bot"` (30-minute TTL),
     cancel/drop one-shot grants (preserving remembered Vault logins), and guard both `decideNow` and `submitRetry`.
  4. Slice-1 scope cuts deferred to `PLAN.md`.
- **Deferrals and consequences until slice 2**:
  - Hop-2 cascade (`A→B→C`, `rootAsker`, `CancelledChainsDoc`): if B already answered A before Stop, Stop on A does not
    cancel C and C's reply can still wake B (new hop-2 asks are blocked once B's parent ask is marked cancelled, and
    C's cards expire after 30 minutes).
  - Inbox drain on B and `usage.ts` `sourceOf` change: owner messages queued in B's inbox during a cancelled ask stay
    queued until B's next turn (matching rooms, routines and jobs today).
  - Inbox-based `queued` check: an ask admitted while B is idle with kept failed-run inbox items runs as a shared run
    and is reported honestly in `notStopped` (avoids 30-minute starvation).
  - `AskCancelSignal` and `ask_bot { wait: true }` parking: `abortTask` and `T_deliver.abort` cover `wait: true` today.
  - A reply on its way to the asking bot: Stop on the asking bot drops a teammate reply still waiting in its queue,
    like every queued input of that bot (as before this change); only a reply that arrives while the stopped turn is
    still ending stays queued for the asking bot's next message. Whether Stop should keep such a reply for the asking
    bot's next message is left to slice 2.
  - A card left over from an ask that already finished: stays until it expires (30 minutes) or the owner decides it; a
    later Stop on the asking bot leaves it alone, because there is no live ask to cancel.
- **Restart recovery**: `team.revive()` runs after `connectors.restore()` and `harness.resume()`, alongside `jobs.revive()`
  (`src/core/harness.ts`), never blocking `open()` on B's run: live unmarked delivery tasks are abort-marked, and
  terminal/faulted tasks are respawned and abort-marked up to `MAX_REVIVE_ATTEMPTS` (3), after which `revive()` records
  `cancelOutcome: "not-stopped"`, cancels remaining pending ask cards, drops their one-shot grants (keeping remembered
  Vault logins) and removes the `PendingCancelDoc` entry.
- **Release note (version 2 rollback)**: `pibot.ask-reply-deliver` moved from version 1 to version 2 with a passthrough
  `migrate`. Rolling code back to version 1 leaves live version 2 delivery tasks orphaned, so their askers will not
  receive those replies or notes.
- **Deviation from Grok Bot (`docs/research/grok-bot-screens.md`)**: Grok Bot has no cross-bot `ask_bot` delegation, so
  cancelling started teammate runs and showing the quiet outcome notice in the asking bot's chat is a pi-bot extension
  for multi-bot teamwork.

