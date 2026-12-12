# M2.7 design — Settings (Grok Bot parity) — APPROVED by the user 2026-11-17

**Revision 2026-12-02 (layout) — APPROVED by the owner 2026-12-02 ("ok thế cứ làm theo mày đề xuất đi").** The owner
found Settings cluttered ("bây giờ tao nhìn hơi rối"). An advisor read and a Devin read of the live pages agreed on the
problems: General and Models share an icon, as do Permissions and Vault; General has about ten groups and opens on
Sign out everywhere; a bot's About card holds five unrelated things; Usage puts the one control (spend limit) last
under an empty 250px chart; Permissions copy names modes ("Ask", "Never") the menus no longer use. No backend
feature changes; pages are moved and folded, not rewritten. Where this revision and the text below disagree, it wins.

- **Nav order:** General, Computer, Permissions, Vault, Usage, **AI accounts** (the page `models`; label renamed for
  non-technical users, URL `#/settings/models` kept so old links work), then a separate **Bots** group at the end
  (heading, one entry per bot), so many bots never push the other pages down. Every entry has its own icon. ⌘K lists
  every Settings page. While no AI account is connected, General shows a banner "Connect an AI account" linking to
  that page (the page itself stays last).
- **General:** Appearance → Bots (time zone, Import) → On your phone (Notifications, Telegram; the long notification
  text folds behind "Why it might not arrive") → Your data and
  About in one quiet group → Account (Sign out everywhere) last. Secure access moves to Computer; Web search moves to
  AI accounts.
- **Computer:** the server's state ("Online", without the product name; address and version as their own rows, not folded: owner 2026-12-03), then Secure access, then a closed **Run trace** fold (`docs/tech-layer-design.md` Slice 3).
- **Permissions** is the one place for approvals: the rule "Run commands and change files" moves here from Computer.
  Waiting now comes first and shows only when something waits; History is folded. Copy uses the menus' own words.
  The Computer rule sits right under the Approvals menu, above the rule lists: it changes what each Approvals mode does
  (Auto-review follows it, Ask every time asks even when it is Always allow), and the line beside it says so.
- **Usage:** Subscriptions → Monthly spend limit → the weekly chart (collapsed while empty) → the detail table folded.
- **A bot's page (slice 4, done):** About (short: avatar, name, address; "What it does" and Tools are closed folds) →
  Notifications → Model (a Connect link to AI accounts when no account is connected) → Routines → Memory → Connected apps
  → Safety (Computer access as the styled `OptionMenu`, Websites with one status line, and Responsibility, which had no slot
  in the spec) → Usage → Chat length (closed fold) → Danger zone.
- **Deviations from current Grok Bot (stated):** Grok's current docs list General, Computer, Vault, Usage & billing,
  Updates and keep per-bot settings in the conversation's details. pi-bot keeps a Permissions page (one VM per bot and
  its own approval rules) and per-bot pages in Settings (each bot has its own VM, website list, routines and memory).
  Vault keeps its Payments and Contact info kinds; `docs/design.md` is corrected to match.
- **Slices, one PR each, most visible first:** (1) nav order, icons, the AI accounts label, ⌘K entries, the bot
  page's styled select, Permissions copy; (2) General clean-up, Secure access and Web search moved; (3) approvals
  gathered on Permissions; (4) a bot's page; (5) Usage, Vault and the phone layout. **All five are done** (slice 5 as
  PR #174, 2026-12-03).
- **Not in these slices:** the product name. "Stoa" is a placeholder the owner has not settled (2026-12-02); UI copy
  that says "pi-bot" is left until the name is chosen.

**Revision 2026-11-17 (Grok screen 35) — DONE (2026-11-17):** Settings is a centred **modal dialog** over the dimmed,
inert chat (close ×, Esc, focus trapped inside and given back to the opener), not a page replacing the chat; nav items
have icons. General = labelled groups of rows (label left, control right). Group **Bot** has one row, **Timezone**: a
picker button "Auto-detect (Asia/Saigon) ▾" opening a popover with a "Search timezone" field (clear ×) and a list —
first "Auto-detect (<zone>)", then every IANA zone A–Z — each row showing the current time there (refreshed every
minute while open) and ✓ on the selected one; ↑/↓/Home/End move, Enter chooses, Esc closes the popover only, and the
choice is saved with the same `PUT /api/settings/timezone` the text form used. The old "Change time zone" text form is
gone; Routines keeps "Times are in <zone> time." with a link to General. Everything below about places/routes still
applies except "replaces the chat area" (and "Back to chat": the close × does that now).

Where the revision and the text below disagree, the revision wins. Code: `web/src/Settings.tsx` (the dialog),
`SettingRows.tsx` (groups and rows), `TimeZonePicker.tsx` + `timezone.ts` (the picker), `SettingsPages.tsx` (General).

Source: Grok Bot screens 5, 6, 12–18, 24–26 (`docs/research/grok-bot-screens.md`); user rule "UI like Grok Bot"
(`AGENTS.md`). Replaces the right-hand bot panel (`docs/design.md` §5).

## Places
- **Settings is a dialog**, not a drawer and not a page of its own: a centred modal over the dimmed chat (the sidebar
  and the chat stay on screen behind it, inert). Left: a nav column; right: the selected page, sections stacked, one
  column, max width like Grok's (~720px). The close × (and Esc) returns to the chat that was open.
- **Ways in:**
  - account avatar at the bottom of the sidebar → menu (Usage this week → Usage, Settings, Install app, Log out);
  - ⌘, (Ctrl+, elsewhere);
  - the bot menu (right-click/⋯) gains "Settings…" → that bot's page. The chat header's "About <bot>" button is gone
    (`docs/grok-parity-plan.md` §4 decision 3, P1a): the header holds the bot pill alone.
- URL reflects the place (`#/settings/general`, `#/settings/bots/<slug>`, …) so reload and Back work.

## Nav and pages
1. **General** — Time zone ("Auto-detect (Asia/Saigon)" + change; moved from the Routines section), Notifications,
   Appearance, Web search, Import, a line "Your data stays on this computer" (screen 14 adaptation, no switch),
   and the installed Version.
2. **Bots** — nav lists every bot (avatar + name, primary first, then pinned, then the rest); each bot page has, in
   order (layout slice 4, 2026-12): **About** (avatar, name, address; "What it does" and **Tools** are folds,
   closed), **Notifications** (Notify me), **Model** (with a Connect link to AI accounts while none is connected),
   **Routines**, **Memory**, **Connected apps**, **Safety** (Computer access, a styled menu; **Websites it may open**,
   one status line; **Responsibility**), **Usage**, **Chat length** (closed fold opening the lazy Context Compaction panel with honest context usage and **Compact now**, `docs/tech-layer-design.md` Slice 2), **Danger zone** (Start over, Delete — the bot that is the main bot cannot be deleted;
   the server decides, `DELETE /api/bots/:slug` 403; the main bot is the `primary` flag of `GET /api/bots`, not the slug).
   Deviation from Grok Bot (stated): Grok has one shared computer and no per-bot page; pi-bot has one VM, one website
   list, one memory per bot, so these live on the bot's page.
   **Autonomy dial (2026-12-04, `docs/autonomy-design.md`):** Permissions opens with a three-stop dial ("How much your bots do
   on their own": Ask me first / Ask before changes / Work on their own) over the saved Approvals and Computer rules, with a
   live preview of what runs and what asks; Save writes `mode` and `computer` together. The Approvals and Computer menus, the
   rule lists and App permissions sit under **More options**. A stored Computer Never reads as "Custom" and asks before a stop turns
   commands back on. Tool menus have four levels (Always allow, Auto-review, Needs approval, Blocked; the stored modes are
   `read` / `allow`, `review`, `write`, `off`), not the three described below.
3. **Permissions** (permissions wave 4, `web/src/Permissions.tsx`, Grok screen 17) — **Approvals** first: row **Approvals**,
   "Your bots check each action against your rules and ask when one needs your OK", and a Grok-style menu popover
   (**Ask every time / Auto-review / Allow everything**, `GET/PUT /api/settings/permissions`) with only the selected
   mode's description shown as a short hint line under the card (matching the exact table in `docs/design.md` §5).
   The server's saved value wins; disable during saving and show its sentence on failure.
   **Always ask** and **Allow without asking** follow Approvals as plain rows (no bordered card, no "No rules yet."
   placeholder), with **Add rule** on the right, a small caveat hint line on Allow without asking, and saved rules
   listed under their row with **Remove** when non-empty. Add rule has Applies to, clickable examples, Save/Cancel and
   inline server errors. Each list holds up to 50 trimmed rules of 1–1000 characters. The default model judges relevant
   actions; ask wins and failed checks ask first. Security deviations: allow rules never skip website sends, first-use
   logins, skill saves, untrusted-address cards or connector tools set Ask. Arguments over 16 KB (JSON) ask without a
   model call. A deterministic injection floor keeps the card when arguments carry override markers (ignore previous/all,
   system prompt, `"ask":null`, allow without asking, pre-approved) or the check's random labels: allow matches are
   dropped, and with Always ask rules a "no match" fails closed (poll triggers skip). Rule ids and dates never reach the
   model; tool, server and arguments sit in the nonce-fenced user message. Successful verdicts are cached for 10 minutes
   (200 entries) per model, action and rule set; failed checks never are. Cards explain matched ask rules or
   failed checks. Approvals mode remains the fixed baseline, not an AI reviewer.
   **App permissions** is a card ("Your bots follow the approval settings you choose for each app's tools") with
   **Open apps** opening the Connect apps dialog; app pages (`AppDetail`, `DetailView` / `ToolsCard`, and bot Settings
   `BotConnectors.tsx`) render Grok-style 3-level tool permission menus (`OptionMenu`, quiet borderless buttons):
   **Always allow** (`read` for read tools, `allow` for write tools), **Needs approval** (`write`), and **Blocked**
   (`off`), with `"Use with <bot>"` kept as a switch. Read-only apps (`allowWrite: false`, e.g. Linear) offer only
   **Always allow** and **Blocked**, while continuing to show and preserve any already-stored `write` across saves.
   Groups show `Reads N` / `Writes N` with a collapse chevron and a group-level menu (`Mixed` when differing), one hint
   line underneath, and 1-line clamped tool descriptions expanded on click/Enter. The stored modes (`read` / `allow` /
   `write` / `off`) are unchanged. If the catalog cannot be listed, new `read` settings
   are refused (409); an existing `read` on the same bot/server/account may be retained when a credential is missing.
   Other catalog failures remain 502. List-replace PATCH preserves other connectors, tools and accounts. Poll triggers
   skip app calls under Ask every time and record why, without
   counting a failure or pausing the routine. Auto-review and Allow everything still poll read tools.
   **How it works** is expanded by default behind a native `<details><summary>How it works</summary>` disclosure below **History**:
   Auto-review is a fixed rule, not an AI; first use of a saved login, saving a skill, sending data to a website and
   opening an address found in untrusted text always ask, and the Websites-page link sits at the end. App tools set to
   Ask still ask under Allow everything because they act on owner accounts (email, payments). **Waiting now** keeps
   Allow once / Deny; **History** sits above **How it works**, folded by default (lazy-loaded on expand), with a
   per-bot picker, newest-first log paginated 10 per page (relative time, full date, 2-line request clamp with expand),
   and owner decisions only.
   Computer cards show the full command or path plus content/old/new edits instead of
   websites. Changes whose complete preview exceeds 500 characters are refused with a request to split, never hidden
   behind a truncated card. Failed loads show the
   server's sentence and Retry; 401 follows the expired-session path.
   **Computer** (`web/src/Computer.tsx`, `#/settings/computer`) is between General and Permissions in the nav.
   The row **Run commands and change files** (select **Always allow / Ask every time / Never allow**, saves `computer`)
   now lives on Permissions (slice 3), under Approvals. **This server** shows the Online dot; the main app address and the
   version from `GET /api/server` are rows of their own (Address, Version), shown without a fold (owner 2026-12-03); failure sentence + Retry. Architectural deviations: no devices list, no Update/Reset computer
   (one VM per bot), no Route traffic/Messages (bots never control the owner's machine).
4. **Usage** — all bots: the week's total with a "By source / By bot" chart toggle ("By source" first — revised from
   the Grok screen 25 default in the 2026-12-02 layout revision), week-to-week Previous/Next, and a collapsed
   "Details by bot and model" fold with the per-bot and per-model tables (`web/src/SettingsPages.tsx` `UsageReport`).

Vault is adopted (decision D1, 2026-11-21; `docs/design.md` §5 "Vault"). Not adopted now: Updates (M11), Computer devices list (architecture differs), Microsoft Teams,
data-sharing switch.

## Settings Wave 1 — done

- **G1/G2/G4:** Follow System, Light or Dark; Bot color or a fixed palette color for chat bubbles; Check Spelling
  While Typing. Settings are per browser, like the send shortcut. The theme is resolved before the stylesheet paints.
- **G8:** Import Memory copies a prompt and lets the owner review and paste one note per line. Add to Memory stores
  notes shared by all bots and rejects the whole paste if it resembles a secret or would exceed memory limits.
  No model call, direct transfer or background import.
- **G10:** The account menu shows this week's ledger tokens and API spend where known, not a plan percentage (Pot
  has no plan of its own). Install app uses the browser prompt when available, with manual steps otherwise.
- **UP1:** About Pot shows the running package's Version. No updates checker.
- **B1/B3:** A bot's What it does pairs its editable description with its available tools in plain words. General
  configures the existing web search service (built-in Anthropic search, SearXNG, Brave Search or Tavily); saved keys
  are never shown. The Vault and Permissions pages are unchanged.

## Rules
- Same tokens, words and a11y rules as `docs/design.md`; nav is a list of links with `aria-current="page"`; each page
  has one `h1`; sections keep their existing components (Sites, Routines, Memory, Usage) — moved, not rewritten.
- No `innerHTML`, no `style={}`; plain words.
- Below 768px: the dialog fills the screen, the nav becomes the first screen, a page opens full width with a back arrow. Every primary control there (close, back, selects, buttons, text fields,
  fold summaries, menu entries, the nav's links, a spend-limit radio's label) is 44px tall (`touch.css`, slice 5); a plain link inside a sentence and
  a website chip's × are not (a 44px × doubled every chip).
- The right bot panel and its open/close state are removed; tests that assert it move to the Settings page.
  **Reversed 2026-11-18 (the user: "y như grok bot"):** a right column returns as the **info pane** (avatar, name, avatar
  editor; later Activity, and a group chat's Members) — spec `docs/info-pane-plan.md`. It holds none of the old panel's
  sections (role, websites, routines, memory, usage and the danger zone stay on the bot's Settings page, whose About shows the
  avatar read-only), and Settings stays a dialog.
