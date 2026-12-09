# UX spec: working steps and tool groups (M2.2)

**Principle (user decision, 2026-11-16):** the user is a normal, non-technical person. Reduce confusion above all.
The answer is the main thing on screen; how the bot worked is available but quiet.

Source research: opencode `anomalyco/opencode` (`dev`), package `session-ui` — `src/tools/tool-renderer.tsx`
(`CurrentContextToolGroup`, `toolTitle`), `src/timeline/projection.ts` (`turnCommentary`, `groupMessages`),
`src/timeline/detail.ts` (presets), `packages/ui/src/i18n/en.ts`, component specs (`tool-group.spec.ts`,
`read-group.spec.ts`, `patch-group.spec.ts`). We copy the structure and go further toward plain language
(opencode titles like `Used 4 Shell, Read, Agent` are still jargon for our audience).

## A. Turn layout
- A pending approval raised during the open turn says `Waiting for your approval…` until answered; retrying takes priority.
- A **turn** = everything the bot produced between two user messages.
- Text after the last tool call is the **answer** (shown prominently, markdown). Text before it is **commentary**
  (short "I'll check…" lines): shown as quiet muted prose blocks (`.turn-commentary`) outside the step `<ul>` inside
  `.turn-work` when expanded, not as separate bubbles and not indented inside the step list.
- Above the answer (one unified toggle, no duplicate bottom footer): `<summary> · <duration>` with a trailing
  chevron (`>` / `v`) and subtle hover pill. Steps are collapsed once finished. When an expanded turn has more than
  6 items, `.turn-work.scrollable` caps its height at `240px` (`overflow-y: auto; overscroll-behavior: contain`)
  with a subtle top/bottom fade mask so long tool runs do not blow up the chat column. Short turns stay flat.
- Resolved connected-app approvals already shown on an `asked` step do not repeat as a standalone line below the turn.
- While the turn is running, its commentary streams as plain prose (the acknowledgement is a message, owner decision
  2026-11-22) and its steps open by default. When the turn ends, they collapse to a summary unless the reader chose
  to open or close that group; the choice lasts while the chat is mounted. A reload uses the current live turn, if
  any, and starts with history folded. Failed steps stay visible during the turn with their explanation and action
  even if the reader folds the group. One live row:
  the bot's 24px live `<Avatar>` (`aria-hidden`) alongside the stable plain-language status (`Thinking…`, `Writing…` once
  partial prose starts, else the running step's `Looking at 3 files…` / `Asking scout…` — never
  rotating with time) with the elapsed time, plus the streamed answer as plain prose below (a caret at its end, no
  shimmer). No header phrase, no typing row, no helper pill, no 1:1 composer busy hint: the row is the only indicator.

## B. Grouping inside the steps
- All tool calls of the turn form one **steps** list, in order.
- Sub-merge consecutive calls of the same family into one row: `read` (filenames joined, `+N more` after 5),
  `write`/`edit` (one file-change row with file names), `memory` add (old name `remember`). `bash`, `ask_bot` (old
  `team_ask`, `subagent`) never merge.
- Connected apps show the script's app calls in order, not an extra row for the script. Consecutive reads in the
  same app and with the same status share a row (`Looked at 2 pages in Notion` or `Looked in Notion 2 times`).
  Writes, failures and calls that asked for approval each keep their own row.
- Summary title (footer + collapsed header) = verb phrases, max 3 segments, then `+N more`:
  `Looked at 3 files · Ran 2 commands · Asked scout`.

## C. Plain-language titles (running → done → error)
| tool | running | done | error |
|---|---|---|---|
| bash | `Running a command…` | `Ran a command` / `Ran 2 commands` | `A command didn't work` |
| bash (curl/wget to a URL) | `Opening <host>…` | `Opened <host>` | `Couldn't open <host>` |
| web_search | `Searching the web…` | `Searched the web` | `Couldn't search the web` |
| web_fetch (`url` → host, else `a site`) | `Opening <host>…` | `Opened <host>` | `Couldn't open <host>` |
| start_job (`title` clipped to 60) | `Starting "<title>"…` | `Started a background job` | `Couldn't start that job` |
| follow_up_job | `Updating a background job…` | `Updated a background job` | `Couldn't update that job` |
| read_job | `Checking a background job…` | `Checked a background job` | `Couldn't check that job` |
| routine | `Setting up a routine…` | `Updated a routine` | `Couldn't change that routine` |
| read | `Reading a file…` | `Looked at 3 files` | `Couldn't open that file` |
| write | `Creating a file…` | `Created app.ts` | `Couldn't create that file` |
| edit | `Editing a file…` | `Edited 2 files` | `Couldn't make that change` |
| subagent (removed in M2.3; old transcripts only) | `Asking a helper…` | `A helper looked into it` | `The helper couldn't finish` |
| memory `add` (old: remember) | `Saving that…` | `Remembered: <≤60 chars>` | `Couldn't save that` |
| memory `remove` (old: forget) | `Removing that…` | `Forgot a note` | `Couldn't remove that` |
| memory_list (removed; old transcripts only) | `Checking notes…` | `Checked notes` | `Couldn't check notes` |
| team_list (removed; old transcripts only) | `Checking the team…` | `Checked the team` | `Couldn't check the team` |
| ask_bot (old: team_ask) | `Asking <bot>…` | `Asked <bot>` | `<bot> is busy right now` / `<bot> couldn't answer` |
| connected app (example) | `Creating a page in Notion…` | `Created 3 pages in Notion` | `Couldn't create a page in Notion` |
| connected app (unknown action) | `Using <App>…` | `Used <App>` | `Couldn't use <App>` |
| script without app calls | `Working it out…` | `Worked something out` | `That didn't work` |
| unknown | `Working…` | `Did a step` | `A step didn't work` |
- Basenames only (never absolute paths); commands truncated to 60 chars.
- A connected-app step can add a short page title, task name, search query or readable issue key as muted detail.
  The server sends only the projected action, count and subject, not the raw arguments or output. An approval-blocked
  call keeps its semantic or app icon in `--attention` with a waiting dot and `Waiting for your answer on the card`,
  distinct from failed steps (static `--bad` alert glyph).
- The approval card itself uses the same server vocabulary. Chat and Needs you ask what operation the user
  would allow, with essential target/details shown directly inline on the card (no extra Details click; only long
  app pack manifest/code bodies fold). See `docs/design.md` → Connected-app approval card.
- The server resolves names against the bot's configured tools and the preset catalog. If a custom tool is no longer
  configured, only the surviving part of its saved name can inform the action; the row falls back to the app name
  when the action isn't clear.

## D. Errors
- Step errors stay inside the steps (muted), never red alerts.
- Known causes get a plain explanation + next action:
  - egress `403 … blocked by request policy` → `This bot isn't allowed to open <host>. Add it under Network hosts.`
    (with a button that opens the hosts editor);
  - `ask_bot` (or old `team_ask`) busy → `<bot> is busy right now — try again in a moment.`
- Turn failure (no answer): one plain sentence (no technical details; technical reasons go to the server's stderr log) + `Try again`.
- Older failed turn (not the newest turn): one quiet muted line (`Couldn't answer this one.`); aborted turns stay `Stopped.` in both places.
- Never in the chat UI: exit codes, HTTP codes, stack traces, provider/model ids, `ECONNREFUSED`, raw tool names, JSON args, or raw tool outputs.

## E. Never shown in the chat UI
Closed and expanded chat step rows never show raw tool names (`memory`, `ask_bot`, and the old `memory_list`,
`team_ask`), JSON args, harness diagnostics (`<harness>…</harness>`), internal ids, absolute paths, or token counts.
Step rows are inert single-line plain-language summaries (`nowrap` + ellipsis); technical run inspection lives in
`Settings › Computer › Run trace` (`docs/tech-layer-design.md` Slice 3).

## G. From paseo (getpaseo/paseo `main`, read from source 2026-11-16)
Adopted:
- **Flat rows in one ~820px column; only user messages are bubbles.** The answer is plain prose (no card), so it reads
  as the page (`packages/app/src/components/message.tsx`).
- **Outcome grammar for summaries**, joined with "and": `Edited 2 files and ran 3 commands`; reads/edits count
  **unique files**, commands count calls; thinking is never part of the summary
  (`packages/app/src/tool-calls/detail-level/overview/label.ts`). This replaces the "·"-joined form in A/B.
  For apps: `Created a page in Notion`, `Used Notion 3 times`, or `Used Notion and Todoist`. Calls that asked for
  approval don't count; failed calls still add the `N steps didn't work` tail.
- **Finished turns fold**: the steps of a finished turn collapse to one summary + duration header line (trailing
  chevron) between the question and the reply; the latest turn stays open while it runs. No duplicate bottom footer.
- **Group body height cap** (`240px` + top/bottom fade mask + `overscroll-behavior: contain`) activates only when an
  expanded turn has more than 6 items (owner decision, 2026-12-05, adopted from Antigravity's bounded action drawer);
  short turns stay flat with no scrollbar.
- **Approvals (M3)**: inline card at the end of the transcript, above the composer — never a modal; it shows the
  same plain-language step it is asking about; buttons are data (`allow`/`deny`, emphasis, "always"). Sending a new
  message while an approval is pending answers it as "deny" first so the user is never stuck.
- **Attention ordering** for the sidebar / "waiting on you": `needs you` → `failed` → `new reply` → `working` → `idle`
  (`packages/protocol/src/agent-state-bucket.ts`), with a **count badge** for pending approvals.
- Copy rules: sentence case, short noun phrases for empty states ("No bots yet"), imperative buttons, errors state
  what happened (not apologies); one noun per concept (Bot, Note, Routine, Network hosts) — no "agent/session/
  workspace/host/provider" in the UI (`docs/design.md` §10, `docs/glossary.md`).
- Disclosure without animation: expanding a step keeps the clicked line where it was (no scroll jump).

From the paseo.sh homepage screenshot (user, 2026-11-16):
- **Sidebar grouped by status sections with a word + icon header**: "Ready to review" / "Working" / "Done". For
  pi-bot: **Needs you** / **Working** / **Idle** (primary bot stays pinned on top). Each row: name, one muted meta
  line, time-ago on the right ("now", "12m").
- **Steps in the open turn are quiet one-liners**: small icon + plain label + muted detail (`Shell  gh issue list…`,
  `List agent profiles`) — no cards, no borders; assistant prose between them is normal text. Finished turns still
  fold (above). pi-bot uses its plain titles ("Ran a command", "Asked scout") with the muted detail after it.
- **Helper pill above the composer**: dropped 2026-11-22 with the typing row — a running `ask_bot` (old: `subagent`,
  `team_ask`) step already names itself in the one working line ("Asking scout…"), so nothing repeats it above the
  composer.
- **Composer**: one large rounded box; placeholder states what to do; a small toolbar row under the text
  (attach, model, mic) — pi-bot keeps it minimal: text + Send/Stop; model choice lives in bot details.
- Right "Files / Changes" panel is developer tooling — later, as a simple "Files" list of the bot's workspace.

Avoid (confusing for non-technical users):
- Colour-only status dots → always dot **plus a word** ("Working", "Needs you", "Done").
- Two different "you must act" states that look alike → one "Needs you" state.
- Hidden queue-vs-steer duality on Enter → Enter while busy = add to the current task (steer) with a visible
  hint "Bot is working — your message will be added"; Stop is a separate visible button.
- Icon-only controls, hover-only actions (copy etc. must be visible or reachable by keyboard/touch).
- Unbounded scroll areas or nested scroll on short turns (only expanded turns with > 6 items use `.turn-work.scrollable`
  with `overscroll-behavior: contain`); different behaviour per device for the same element.
- Runtime `<style>` injection (paseo's shimmer) — keyframes live in `app.css` (CSP `style-src 'self'`).

## F. Single view
There is one plain-language view for all users (no Simple/Detailed toggle and no clickable technical details drawer on
chat step rows; technical run inspection lives in `Settings › Computer › Run trace`, while full failure traces go to
the server's stderr log).

## H. From bb (get-bb/bb, MIT; README, docs/system-overview.md, verify-bb feature specs — not its CSS/components; 2026-11-16)

bb is a developer IDE ("for builders"), so take its interaction patterns, not its vocabulary or trust model.

Adopt:
- **Status in three tense words**, always as text next to the icon: "Working…", "Needs you" (bb: "Waiting for your input"),
  "Worked for 9s". Matches A/F; the M2.2a footer "Worked 32s" becomes "Worked for 32s".
- **Outcome vocabulary** confirms G: "Explored 4 files" ≈ our "Looked at 4 files"; "Ran tests · 4s".
- **Approvals (M3) are a persistent inline card above the composer, never a modal**: survives switching bots, shows the
  bot's avatar + one plain sentence ("scout wants to open react.dev") + Allow / Don't allow; a *plan* approval is a
  separate card type so a generic "yes" never approves a plan. Questions from a bot: numbered choices + "Other…".
  The sidebar "Needs you" section (M2.2b) lists every bot with an open card.
- **Undo over confirm** for reversible actions (archive a bot, clear memory note): do it, show "Undone?" toast with Undo
  for ~8s; confirm dialogs only for irreversible deletes.
- **Sidebar**: pinned main bot, sections by status (G), unread dot on bots that finished while you were elsewhere.

Avoid:
- Dev words in primary UI (thread, environment, host, worktree, provider, compaction, context ring). pi-bot words:
  Bot, Workspace, Files, Network hosts, Memory.
- Keyboard-first flows (shortcuts are a bonus, never the only path); a chip row of model/permission/branch on the composer.
- Notifications that vanish on reload — the "Needs you" state must come from the server (LiveDoc), not client toasts.
- bb's trust model: unauthenticated local API and "permission mode" instead of a sandbox. pi-bot keeps VM-per-bot,
  signed-cookie auth and CSRF guards; telemetry stays off.

Unverified: bb's visual design (colors, widths, type, motion), onboarding and screenshots — the scout could not read them.
