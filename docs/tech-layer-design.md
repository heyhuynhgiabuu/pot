# Technical layer (Tavrix group B)

Status: approved (2026-12-05, owner: "ok lgtm go ahead with what you recommend"). All eight open questions settled as
recommended; Grok deviations approved for all three slices. Phase 2 builds one PR per slice in the order below.

Ideas only from the Tavrix agent components (`PLAN.md` decision 2026-12-04): no Tavrix code, no affectUI, own CSS on
`web/styles/tokens.css`, plain words. Screenshots read for this design: `/tmp/tavrix-tool-call-card.png`,
`/tmp/tavrix-context-compaction.png`, `/tmp/tavrix-thinking-loader.png`, `/tmp/tavrix-overview.png` (all four existed).

## What is fixed before the slices

- **Two layers.** The chat, the sidebar and Settings stay in Simple mode: plain words, no tool names, no token counts, no
  JSON (`docs/design.md` §10, `docs/ux-tool-groups.md` §E; `BANNED` in `test/web/design.test.ts` checks every closed
  view). The technical layer is behind progressive disclosure: a collapsed fold or a closed row, opened by an explicit
  click, and loaded as a lazy chunk.
- **Invariants that hold for all three slices.** Seventeen tools, no new one (`test/tools.test.ts`); no new dependency;
  system-prompt sections stay deterministic (nothing here touches a prompt); no `style={}` (`test/web/design.test.ts`
  "web sources: no style props"), no `innerHTML`, no `:has()` (`test/web/connect-apps.test.ts`), no colour literal outside
  the token block (`design.test.ts` "no hard-coded colours"); every string from the server reaches the DOM as a React text
  child. A bar is an inline `<svg>` with attributes (`width`, `x`), never a style.
- **Bundle budget.** `node scripts/ui-budget.ts` on `b9add9f` (there is no `npm run ui-budget` script): first-load JS
  212,230 B gzip against a 213,858 B ceiling, **1,628 B of headroom** (the journal's 2,034 B was before the Away Summary
  and minors PRs; `PLAN.md` says "~3 KB", which is also stale); `app.css` 23,579 B against 43,823 B. So anything bigger
  than a button goes in a lazy chunk, the way `RunningNow.tsx` loads `RunningList.tsx` (`lazyScreen`, prefetch on pointer
  or focus). `Settings.tsx` is already a lazy screen (`App.tsx` imports it dynamically), so a section added to a Settings
  page costs the first load nothing.
- **Grok parity.** Grok Bot has none of the three. Each slice states its deviation; each needs the owner's explicit OK and
  goes into `docs/design.md` in the same PR (`AGENTS.md` Grok Bot parity rule).
- **Build order and gate.** Slice 1, then 2, then 3. Each PR: `npm run check` and `npm test` exit 0, `node
  scripts/ui-budget.ts` exit 0, an independent reviewer on the exact head, CI green, Devin E2E in light and dark.

## Slice 1 — Opened Tool Call Card

> **Retired from chat (owner decision, 2026-12-05):** Clickable `ToolCallDetails` on chat `StepRow`s was removed so
> step lists stay clean, inert single-line rows (Antigravity-style). Server-side argument redaction (`redactSecretArgs`)
> and `durationMs` recording remain active, and technical run inspection lives in Slice 3 (`Settings › Computer › Run trace`).

### Problem

The steps of a finished turn read "Ran a command", "Opened shop.example", "Looked at 2 files" (`web/src/turns.ts`
`titleOf`). That is right for most people. A technical owner whose bot did the wrong thing, or took a minute, cannot see
which tool ran, with what, or for how long, without reading logs. Tavrix's card (`tavrix-tool-call-card.png`) shows the tool
name (`search_web`), a one-line summary and a duration on every row; we show that only after a click.

### Trace

1. The owner asks Scout to read `report.csv` and open a price page. The turn ends with "Looked at a file, ran a command and
   opened shop.example · Show steps" (today's footer).
2. **Show steps** opens the list (today's behaviour): three plain rows.
3. The owner clicks the "Ran a command" row. It opens in place, under its title: `bash`, the command
   `python3 parse.py report.csv`, `1.4s`.
4. The owner opens "Looked at 2 files" (two merged `read` calls): two small blocks, `read a.csv · 12ms` and
   `read b.csv · 18ms`.
5. The owner opens "Looked at a page in Notion": `app-notion · fetch`, plus the subject already shown as muted detail. No
   arguments: a connected-app call never puts raw arguments on the wire (`dto.ts` `appCall`).

### Solution

- **Closed rows do not change.** Same title, icon, muted detail and explanation as today. No tool name, no duration, no
  chevron colour that reads as an error. (This is the deliberate difference from the Tavrix card.)
- **The control.** The row's first line (`.step-line`, `Timeline.tsx` `StepRow`) becomes a `<button type="button"
  aria-expanded aria-controls>` with a 12px trailing chevron (`--ink-3`, `aria-hidden`). `.step-note`, which can hold the
  "Edit websites" button, stays a sibling of the button, so no button nests in a button. On touch or under 768px the row is
  at least 44px high (`docs/design.md` §0). The open panel is a sibling `<div id>` after the line.
- **Keyboard and screen reader.** One tab stop per row; Enter and Space toggle; focus stays on the button; the name is the
  row's existing words (status prefix, title, detail), so nothing new is read while closed; `aria-expanded` says open or
  closed. The panel appears with no animation, so a click never moves the line the reader pressed (`docs/ux-tool-groups.md`
  §G, "Disclosure without animation"). No live region. Open state is client state for the mounted chat, like the steps
  fold; a reload starts closed.
- **Who sees it.** Everyone, behind two clicks (Show steps, then the row). No Settings switch: the docs already decided
  against a Simple/Detailed toggle (`docs/ux-tool-groups.md` §F), and the connected-app approval card already hides its
  identifiers behind a "Technical details" fold the same way. The Computer approval card already shows the full command to
  the owner (`docs/design.md` §5), so showing a redacted command in a step is not a new kind of exposure.
- **What is shown.** The raw tool name (`Call.name`), the arguments as redacted below, and the duration. Not shown: the
  tool's output (it can be a whole web page or file, and is untrusted), the call id, any path outside the workspace.
- **Duration, no new endpoint.** pi-durable already stores it: `ToolResultMessage.durationMs`, "Milliseconds the tool's
  execution took, measured with a monotonic clock. Absent for legacy results"
  (`node_modules/@earendil-works/pi-ai/dist/types.d.ts:461`), written by `appendToolResult`
  (`node_modules/@earendil-works/pi-durable/dist/harness/tool.d.ts:100-105`). `entryDto` drops it today
  (`src/web/dto.ts`, the `ToolResultEntry` branch). The change adds an optional `durationMs` to the `kind: "tool"` DTO and
  to `Call` (`web/src/turns.ts`). Absent means no duration is drawn: old transcripts, a call still running, and the nested
  app calls of a script (`NestedToolSummary.durationMs` exists only live,
  `node_modules/@earendil-works/pi-durable/dist/harness/live.d.ts:52`; the stored `calls` rows do not carry it).
  A merged step lists its calls, each with its own time.
- **Arguments are untrusted and may hold secrets: redact on the server, then escape on the client.**
  Today `toolCalls()` (`src/web/dto.ts`) puts `clip(jsonText(block.arguments), 500)` on the wire for every tool except
  `codemode`, unredacted. The client does not render it, but the opened card would. So the redaction moves in front of the
  wire, not into the component:
  1. Every argument object goes through `redactSecretArgs` (`src/core/secret-guard.ts:172-214`): key shapes (`sk-`, `ghp_`,
     `xox`, `AKIA`, `AIza`, JWT), private keys, Luhn card numbers, password phrases, bearer headers, URL credentials and
     long high-entropy tokens become `"[redacted]"`.
  2. `vault_login` takes `{ action, url?, item? }` (`src/core/vault-login.ts:214-222`); the password never enters its
     arguments, the server fills it. Still: `url` keeps origin and path (userinfo, query and fragment dropped), and `item`
     (a Vault id) is shown as `[saved login]`. Result text of this tool is never shown anyway.
  3. `web_fetch`: `url` loses userinfo, query and fragment; host and path stay.
  4. `bash`: query strings, `NAME=value` assignments whose name looks like a secret, `-H`/`--header` values, `-u`/`--user`
     values and anything `looksLikeSecret` are masked; verbs and hostnames stay, so `webHost()` in `turns.ts` still names
     the site in the plain title. This is the same scrub the Work receipt applies (`commandPreview`,
     `src/core/run-receipt.ts:68-112`, with its `SECRET_NAME` at line 64); Phase 2 exports that scrub step and reuses it
     without the 100-character clip and the "curl → hosts" summary, so the receipt and this card cannot disagree. It is a
     heuristic, as `docs/jobs-design.md` says of the receipt: obfuscated commands and positional credentials of other tools
     can still show. That is the reason the whole card is behind a click and the output is never shown.
  5. `write` and `edit`: `path` stays; `content`, `oldText` and `newText` become `[N characters]`.
  6. `codemode` and connected apps: unchanged, `args` stays `""`; the opened card shows server, tool and the projected
     subject only.
  7. Truncation: the wire already clips at `MAX_TOOL_TEXT` (500). A clipped value ends with `…` and the card says
     "(shortened)". The `<pre>` is wrapped (`overflow-wrap: anywhere`), at most 220px tall with its own scroll, and focusable
     when it scrolls (`tabindex="0"`, labelled), so keyboard users can read it.
  8. Escaping: React text only. Bidirectional controls (`U+202A–U+202E`, `U+2066–U+2069`) are removed before display, so a
     crafted argument cannot reorder the line.
- **Where the code goes.** `Timeline.tsx` keeps only the button and a `lazyScreen` for `ToolCallDetails.tsx`, loaded on
  pointer or focus like `RunningNow.tsx`. Format of a duration: `340ms` under a second, `1.2s` above (a small pure helper
  in `turns.ts`'s sibling; `formatDuration` there rounds to whole seconds and never says `0s`, so it is not reused).

### Why it is needed

The data is already recorded. Without this the only way to answer "what did it actually run, and how long did it take" is
the server's logs, which the target owner cannot read, and which are not tied to a chat line.

### Not built

Tool output; copy as `curl`; live stdout inside a step; re-running or editing one call; a Settings switch; showing
arguments of connected-app calls; the always-visible tool name and time of the Tavrix card.

### Files

- Add `src/core/tool-args-redact.ts` (the per-tool rules above), `web/src/ToolCallDetails.tsx`.
- Change `src/core/run-receipt.ts` (export the scrub step), `src/web/dto.ts` (redact in `toolCalls()`, add `durationMs`),
  `web/src/state.ts` and `web/src/turns.ts` (`durationMs` on the DTO and on `Call`, duration text),
  `web/src/Timeline.tsx` (button, panel, lazy import), `web/styles/chat.css` (`.step-toggle`, `.step-details`,
  `.step-args`, tokens only).

### Tests

- `test/tool-args-redact.test.ts`: per tool, a secret in a header, a query, an assignment, a `write` body and a vault URL
  is absent from `entryDto` output and from `liveDto` output; it fails if `toolCalls()` stops calling the redactor.
- `test/web/` (extend `dto`/`turns` tests): `durationMs` reaches `Call`, is absent for a legacy result, and `webHost`,
  `basename` and the plain titles are unchanged on redacted arguments.
- `test/web/design.test.ts`: the closed chat (every existing chat variant) contains no raw tool name, no `{`-JSON, no
  banned word, no `style=`; an opened step renders `<script>` and a bidi character as inert text.
- Browser (CI browser-checks style, like `scripts/stick-browser.ts`): Show steps, Enter opens a row, the line under the
  pointer does not move, `aria-expanded` flips, 390px has no horizontal overflow. Devin E2E light and dark.
- A test that fails when the behaviour breaks: drop the `redactSecretArgs` call and the `bash` secret case fails.

### Docs

`docs/ux-tool-groups.md` §E ("Never shown in the chat UI": add the opened-step exception) and §F; `docs/design.md` §6 with
the deviation; `docs/reference.md`; the `PLAN.md` row.

### Grok parity deviation

Grok's transcript never shows tool names or arguments. Here the default and closed views are identical to today; the
technical card appears only after two clicks. **Owner: approve or reject.**

## Slice 2 — Context Compaction panel

### Problem

A long chat grows until pi-durable compacts it by itself: a background summary above `contextWindow − reserveTokens −
backgroundTokens`, and a blocking one before a request above `contextWindow − reserveTokens`
(`node_modules/@earendil-works/pi-durable/dist/harness/generation.js:355-356`; the defaults are
`reserveTokens 16384`, `keepRecentTokens 20000`, `backgroundTokens 32768`, `agent.js:11-16`). The owner sees none of
it, and the only manual control is **Start over**, which makes the bot forget. pi-bot sets no compaction override
(`rg compaction src/` finds only comments), so the defaults apply today.

### Trace

1. Settings › Scout. Above Danger zone, a closed fold: **Chat length**, with the words "Getting long" on its right.
2. The owner opens it. A lazy chunk loads and reads `GET /api/bots/scout/context`: a bar, "About 112K of 200K · auto-
   summarizes near 151K", the model name, "Last summarized: never", and **Compact now**.
3. **Compact now** is pressed. The button disables and a polite line says "Summarizing earlier messages…".
4. Closing Settings, or restarting the server, does not stop it: the task is durable.
5. When it finishes the line says "Summarized. Earlier messages stay in your chat history." and the bar shows "Measured
   after the next reply".

### Where the number comes from, and the honest signal

- **A split by kind is not possible.** The Tavrix card draws System prompt, Tools, You, Agent, Files, Summary. The provider
  reports one input total per request (system prompt and tool schemas included), and pi-ai's estimator
  (`estimateMessageTokens`, `node_modules/@earendil-works/pi-ai/dist/utils/estimate.d.ts:15`) sees only
  `ContextView.messages` (`node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts:840-849`), not the system
  prompt or the tools. Any slice drawing would be invented. It is not built.
- **What can be computed.** `Conversation.context(ctx)` (`types.d.ts:893-895`) gives the view. pi-durable's own measure,
  `estimateContext` (`dist/harness/compaction.js:290-305`: the usage of the newest assistant message after the head
  marker, plus estimates of what follows it), is not exported from the package root (`dist/index.d.ts:6` exports only
  `CompactionTask` and its types). The panel re-implements the same rule from two public functions,
  `calculateContextTokens` and `estimateMessageTokens` (`pi-ai/dist/utils/estimate.d.ts:12,15`). A test pins it to the
  harness (below).
- **The limit.** `Model.contextWindow` (`pi-ai/dist/types.d.ts:693`) from `models.getModel(provider, modelId)` (as
  `compaction.js:66` does). `BotHarness` does not expose `models` today; one read-only method, `modelInfo(ref)`, returning
  `{ contextWindow, maxTokens }` is added (no credentials).
- **Three honest states.**
  1. *Measured:* an assistant message with usage exists after the head marker, and the model's `contextWindow` is known:
     a percentage, the number, and a tick at the auto-summarize line.
  2. *Not measured yet:* right after a reset or a summary there is no usage in context, and the only figure available is
     an estimate that leaves out the system prompt and the tool schemas, so it would be an under-count. No percentage and
     no bar fill: "Measured after the next reply". The count of messages in context may be shown.
  3. *Unknown window:* a custom model with no `contextWindow`: the measured number if any, no percentage.
- **Thresholds** are `blockingAt = contextWindow − reserveTokens` and `autoAt = blockingAt − backgroundTokens`, taken from
  the effective policy: `DEFAULT_COMPACTION_POLICY` (`dist/index.d.ts:5`) overlaid by `agent.compaction` from
  `Conversation.agent(ctx)`, so the panel stays right if an override is ever added.
- **When Compact now is allowed.** pi-durable's `selectCut` (`compaction.js:229-253`, also not exported) decides whether a
  compaction has anything to summarize; with nothing, the task completes empty (`compaction.js:407-412`). The panel
  mirrors the rule so the button says "Not enough earlier messages yet" instead of doing nothing.

### Closed state and wording

A native `<details>` in the bot's page, right above Danger zone (`web/src/BotPage.tsx`): summary **Chat length**, and
at its right one of "Fresh chat", "Plenty of room", "Getting long", "Summarizing soon", "Summarizing…". The words
"context", "token" and "compaction" appear only after the fold is opened (and even there the button says "Compact now"
because the owner asked for that name; the line under it says "Summarizes older messages to make room."). Open: numbers,
bar, last summarized (the time on the head marker), **Compact now**. No confirmation dialog: nothing is deleted, the old
messages stay in the history and `search_chat` still finds them (`docs/reference.md` chat recall).

### Compact now: a write that changes state

- **Endpoints.** `GET /api/bots/:slug/context` (read) and `POST /api/bots/:slug/compact` (write). Both are owner-session
  routes through the router's gate like every `/api` route (`src/web/app.ts`): signed cookie, Origin/Host and
  Sec-Fetch-Site checks, JSON content type for the POST. `:slug` goes through `resolveBot` (404 unknown).
- **Body.** `{ requestId }`, validated with the same pattern `submitApi` uses for chat messages (`REQUEST_ID`,
  1–100 characters of `A-Z a-z 0-9 . _ : -`, `src/web/api.ts:671-674`). The page makes one per button press.
- **Refusals, as `submitApi` does them** (`src/web/api.ts:675-696`): 409 with the existing sentence when the bot has no
  model; 409 with `spendLimitRefusal` / `weeklyLimitRefusal` when `bot.usage.blockReason(conversation.id)` is set. A summary
  is a paid model call and `PLAN.md` already lists "compaction calls are not in the ledger"; refusing at the limit is the
  cheap part of that gap, the ledger itself is not touched here. Nothing to summarize: 200 `{ status:
  "nothing-to-compact" }`.
- **Durability and replay.** `Conversation.compact(instructions, ctx)` (`types.d.ts:886`; `harness.js:48-52`) creates the
  task and its `pi.live` status in one commit and returns the task id. It takes no request id and does not deduplicate: two
  calls make two tasks. (The summary entry itself is placed with `requestId: "compaction:<taskId>"`, `compaction.js:401`,
  so one task cannot place two summaries.) So the route supplies the stable key:
  1. a per-conversation in-process lock around the whole route (a double click);
  2. if `LiveDoc.compactions` already lists a task (`live.d.ts:170`), answer 202 `{ status: "running", taskId }`, no new task;
  3. a small conversation document `pibot.compact-req` `{ requestId, taskId, at }` (`defineDoc`, `history: "latest"`, the
     pattern of `RunActivityDoc` in `run-receipt.ts`): the same `requestId` again returns that task's state from
     `harness.getTask`, no new task;
  4. otherwise `compact()`, then the document, then 202 `{ status: "started", taskId }`.
  A crash between 4's two commits leaves a running or finished task and no document: a retry then finds the running task
  (step 2) or finds nothing to summarize (a finished one moved the head), so no second model call is made. The task itself
  is durable: it resumes after a restart (`CompactionTask` phases are checkpointed, `compaction.js:54-187`).
- **What the user sees afterwards.** `LiveDto` gains `compacting` and, from `LiveState.compactionFailure`
  (`live.d.ts:175`), a plain `compactionError` sentence ("Couldn't summarize right now. Try again in a moment."; the raw
  message stays in the server log, as for turn failures, `docs/ux-tool-groups.md` §D). The panel polls the context route
  every 2 s while `compacting` is true and the fold is open (the bot's chat stream is not open on a Settings page). The
  summary entry is not a chat row: `entryDto` returns `undefined` for it (`dto.ts` header comment).
  While the bot is working the button still works: pi-durable places a conversation-owned summary at the next boundary, or drops it as stale (`compaction.js:389-392` comment).

### Why it is needed

The owner can see when a chat is about to be summarized and can do it on their own time instead of in the middle of a
reply, without losing the history the way Start over does.

### Not built

A split by kind; a custom summary instruction field; per-bot thresholds; showing the summary text; fixing the usage ledger
for automatic compaction (stays in `PLAN.md` open problems); a bar in the chat header.

### Files

- Add `src/core/context-info.ts` (reading, the `selectCut` mirror, the request document, the lock),
  `src/web/context-api.ts`, `web/src/ContextPanel.tsx`, `web/src/context-words.ts`.
- Change `src/core/harness.ts` (`modelInfo`), `src/web/app.ts` (two routes), `src/web/dto.ts` (`LiveDto.compacting`,
  `compactionError`), `web/src/api.ts`, `web/src/BotPage.tsx` (the fold), `web/styles/settings.css` (tokens only).

### Tests

- `test/context-info.test.ts` (faux provider, fake clock): honest states (new chat: not measured; after an answer with
  known usage: exact tokens; unknown window: no percentage); **the mirror is pinned to the harness**: the tokens and the
  eligibility equal what a real `conversation.compact()` does on the same transcript (nothing to summarize ⇒ the task
  completes with no summary entry).
- **Restart test:** start the route with a `requestId`, close and reopen the harness over the same SQLite file mid-task,
  the summary lands once; the same `requestId` after the restart starts no task; a second call while running joins it.
- Spend limit: at the monthly and at the weekly limit the route answers 409 and the faux provider got no call.
- Auth: no cookie 401, bad Origin 403, malformed `requestId` 400.
- `test/web/` (pure words, SSR): the closed fold has no banned word and no `style=`; the SVG bar uses attributes.
- Browser + Devin E2E, light and dark: the fold, the bar, Compact now to "Summarized", 390px.
- A test that fails when it breaks: remove the lock and the double-click test starts two tasks.

### Docs

`docs/design.md` §5 (bot page) with the deviation; `docs/settings-design.md` (bot page order); `docs/reference.md`; the
`PLAN.md` row.

### Grok parity deviation

Grok Bot has no context meter and no manual summary. The control sits behind a closed fold on the bot's own page and says
"Chat length" until opened. **Owner: approve or reject.**

## Slice 3 — Web Trace view

### Problem

`state/trace.sqlite` exists (OFF by default, 0600, seven days, content-free by construction,
`src/core/run-trace.ts`), the switch exists (`GET|PUT /api/settings/trace`, `src/web/trace-api.ts`) and the reader exists
(`pi-bot trace`, `src/core/trace-read.ts`). But the switch has no Settings row (`PLAN.md` Deferred), and the reader is a
terminal command a non-technical owner will not run.

### Trace

1. Settings › Computer. After Secure access, a closed fold **Run trace**, "Off".
2. Opened: a switch "Record runs", the sentence for its state, and the list (empty).
3. The switch goes on. The server answers `{ enabled: true, active: false }`: "Turned on. Recording starts when this server
   is restarted." (the recorder is chosen once at start, `src/core/harness.ts:527`).
4. After the restart and a task where Pi asked Scout, the fold says "Recording. Kept for 7 days. Never includes message
   text, prompts or tool arguments." The list shows two runs, newest first: Scout · answered another bot · 2.1s, and Pi ·
   your message · 3.4s.
5. The owner opens Pi's run: its steps with times (thinking 0.9s, model request in 4.2k out 310 0.9s, ask another bot
   2.2s) and a chip "Handed off to Scout"; the chip opens Scout's run, which carries "Started by Pi".

### Solution

- **Where.** A closed `<details>` **Run trace** in Settings › Computer (`web/src/Computer.tsx`), which is already inside the
  lazy Settings chunk. Opening it loads `TracePanel.tsx` as a nested lazy chunk. No new nav entry: the page is the owner's
  "this server" page and a trace is a server diagnostic. First-load JS: 0 B.
- **Minimum view.** A filter row (bot, "Only runs that failed", Refresh), a list of runs (20 per page and **Load older**),
  and per run, opened in place: its steps in order with start offset and duration, a small timing bar, model requests with
  token counts and cost, and the handoff chips. Read-only. No delete, export, metrics, live tail or flame graph.
- **The switch.** A `role="switch"` bound to `GET|PUT /api/settings/trace`. Four states, in words, because stored and
  running can differ until a restart:

  | `enabled` | `active` | Words |
  |---|---|---|
  | false | false | "Off. Turn on, then restart this server, to record runs." |
  | true | false | "Turned on. Recording starts when this server is restarted." |
  | true | true | "Recording. Kept for 7 days. Never includes message text, prompts or tool arguments." |
  | false | true | "Turned off. Recording stops when this server is restarted." |

  `true`/`false` (switch on, recorder stopped) is also what a disk error looks like (`traceActive()` goes false after a
  write failure, `harness.ts`). The GET answer gains `stopped: true` when `enabled` was true at start and the recorder
  has since stopped, so the panel can say "Recording stopped because of a storage problem" instead of "waiting for a
  restart". Rows already stored stay readable while the switch is off, until they age out.
- **API (read-only).** `GET /api/traces?limit&cursor&bot&errors` and `GET /api/traces/:id`, owner session like every route.
  Validation before anything touches SQLite: `limit` 1–50 (default 20); `bot` matches the bot slug pattern
  (`^[a-z][a-z0-9-]{0,31}$`, `run-trace.ts` `SLUG`); `errors` is `1` or `true`; `cursor` must parse as `[positive integer,
  trace id]` with the trace id matching chord's id shape (`run-trace.ts` `CHORD_ID`), because chord's `findTraces`
  `JSON.parse`s the cursor itself (`node_modules/@earendil-works/chord/dist/telemetry-sqlite/store.js:67-70`) and a bad one
  would throw inside it; `:id` matches the same id shape. Anything else is 400; a missing or aged-out id is 404. The
  query is chord's own: `findTraces({ limit, cursor, errors, attributes: { "pibot.bot": bot } })`
  (`store.js:47-76`; `getTrace` for the detail).
- **Opening the file.** The reader opens the store read-only (`openTelemetryStore`) and must never write the data
  directory. With the recorder off, the existing `snapshotCopy` rule applies (`trace-read.ts:319-332`: `immutable=1` when
  there is no `-wal`, else a copy in temp). With the recorder on, this process already holds the file in WAL mode, so the
  read-only open sees the committed rows directly with no copy, and does not create files. Phase 2 confirms both with a
  test that lists the directory before and after.
- **Handoffs between bots.** Today `trace-read.ts` reads no `links`. pi-durable's schema says an input submission "start[s]
  root traces linked to their callers"
  (`node_modules/@earendil-works/pi-durable/dist/harness/telemetry.d.ts:6`), so bot B's run triggered through `ask_bot` is a
  trace of its own with a link to the span of A's tool call; `run-trace.ts` keeps links to recorded spans
  (`redactingTelemetry`, `addLink`/`start`). The design reads `links` of each trace's spans:
  `linkedFrom` (traces this one points to) and `linkedTo` (traces that point to this one, a bounded read-only query on
  `telemetry_spans.links` whose hits are then confirmed against the parsed array, so a `LIKE` cannot false-match).
  **Unverified:** that the asynchronous `ask_bot` path (`conversation.admit(tx, …)` inside a task commit,
  `src/core/team.ts:203,790`) produces a link as the synchronous `submit` path does; the schema text names `submit(draft,
  context)` and calls `submit(tx, draft)` "provisional". No existing test covers it (`test/run-trace.test.ts` has no
  `ask_bot` case). Phase 2 writes that test first; if the async path has no link, the view says nothing about handoffs
  rather than guessing from timestamps, and the chips are dropped from this slice.
- **What is shown and what is dropped (redaction).**
  *Layer 1, already shipped:* the recorder keeps only pi-bot's own vocabulary; no message text, prompt, tool argument or
  result, command, path, URL, error message, `response.id` or `tool.call_id` reaches the file, and connector tool names
  (an MCP server's bytes) are dropped (`run-trace.ts` header, `ENTRY_KINDS`, `ERROR_NAMES`, `DROP_KEYS`).
  *Layer 2, new, at the read:* the file is on disk and can be edited, damaged, or written by another version
  (`trace-read.ts` already says so for damage). So the API builds its answer from a closed projection and never forwards a
  stored span, attribute map, event or status.
  Shown, each re-validated: trace id; short id; bot (a valid slug, else "unknown", never "conversation 42"); start and
  duration (finite, non-negative); outcome (`done`, `unanswered`, `error`); what woke the bot (the closed `WOKE` mapping
  of `trace-read.ts`, else "a run"); request count, input, output, cache read, cache write, cost (finite numbers); per
  step: depth, kind, a plain label, offset, duration, `ok` or `error`, a closed error name (`ERROR_NAMES` of
  `run-trace.ts`), a model as `provider/model` of at most 120 characters, tokens and cost; the two handoff lists.
  Dropped always: `status.error.message`, every attribute or event not in the projection, `response.id`, `tool.call_id`,
  raw conversation, submission, task and entry ids, and SQL error text (a file that cannot be parsed answers
  `{ runs: [], corrupt: "The trace file can't be read. Delete state/trace.sqlite to start fresh." }`, the same stance as
  `traceReport`). A tool name comes from the registry's closed set or is shown as "a tool".
  Every string is a React text child; bars are `<svg>` attributes.
- **Why a second layer when the first exists.** The first layer protects what is written. It cannot protect what is read
  if the file was written by something else, and the read goes to a browser. A test below breaks it on purpose.

### Bundle estimate against the ceiling (estimates; measured in Phase 2 with `node scripts/ui-budget.ts`)

| | First-load JS (gzip) | Lazy chunk (gzip) | `app.css` (gzip) |
|---|---|---|---|
| Today (`b9add9f`) | 212,230 / 213,858 B (1,628 B left) | — | 23,579 / 43,823 B (20,244 B left) |
| Slice 1 | +250 to +400 B (toggle, lazy import, `durationMs`) | ~1.5 to 2.2 KB | +~350 B |
| Slice 2 | +0 to +60 B (API client types; page already lazy) | ~2.0 to 2.8 KB | +~400 B |
| Slice 3 | 0 B (Computer page already lazy) | ~3.5 to 4.8 KB | +~650 B |
| All three | ~212,480 to 212,690 B (1,170 to 1,380 B left) | ~7 to 10 KB | ~25.0 KB (18.8 KB left) |

Slice 1 is the only one that touches the first load, and it does so inside the chat, which is why it is first and why
`ui-budget` is its gate. If its measured cost passes 800 B, the toggle logic moves into the lazy chunk and the row keeps
a one-line button. The estimates are guesses from the size of sibling files (`RunningList.tsx`), not measurements.

### Why it is needed

The trace is the one place that says why a run was slow or failed. The switch has been hidden since it shipped.

### Not built

A flame graph, a waterfall with zoom, a live tail, deleting or exporting the file, a raw span view, the metrics table, a
Settings nav entry of its own.

### Files

- Change `src/core/trace-read.ts` (structured page and detail readers, the closed projection, links, read-only open),
  `src/web/trace-api.ts` (`GET /api/traces`, `GET /api/traces/:id`, query validation, `stopped`), `src/web/app.ts` (routes),
  `web/src/Computer.tsx` (the fold), `web/src/api.ts`, `web/styles/settings.css`.
- Add `web/src/TracePanel.tsx`, `web/src/trace-words.ts`.

### Tests

- `test/trace-web-api.test.ts`:
  - **Layer 2 breaks on purpose:** a hand-inserted row with a secret in `status.error.message`, an unlisted attribute and
    a connector tool name; neither route returns any of them; a hand-corrupted JSON column answers `corrupt`.
  - Pagination and filters: 25 runs give 20 and a cursor, then 5; `bot` and `errors` filter; a malformed `cursor`, a
    `limit` of 0 or 51 and a bad `:id` are 400; no cookie is 401.
  - Directory untouched: file names and sizes in `state/` are identical before and after reads, recorder on and off.
  - Handoff: A asks B with the trace on; if the link is there, B's detail has `linkedFrom` A and A's has `linkedTo` B
    (written first, see above).
  - Switch and **restart**: `PUT enabled true` answers `{ enabled: true, active: false }`; close and reopen the harness
    over the same data directory, `GET` answers `active: true` and a new run is listed.
- `test/web/trace-panel.test.ts`: the four state sentences; the closed Computer page has no banned word and no `style=`.
- Browser + Devin E2E, light and dark: the switch, Load older, opening a run, a handoff chip, 390px.

### Docs

`docs/design.md` §5 Computer with the deviation; `docs/settings-design.md`; `docs/reference.md` (the two routes; `README`
only if it lists routes); `PLAN.md` (the Deferred trace line becomes done when built).

### Grok parity deviation

Grok Bot has no run trace. It sits closed at the end of Settings › Computer, on the page that already holds this server's
address and Secure access. **Owner: approve or reject.**

## Risks to falsify first (Phase 2)

1. The async `ask_bot` link (Slice 3), by a test, before any chip is drawn.
2. That the `estimateContext` and `selectCut` mirrors equal the harness on real transcripts (Slice 2), by the pinning test.
3. That `commandPreview`'s scrub step exports cleanly and the plain titles do not change (Slice 1).
4. The measured first-load cost of Slice 1 against the 800 B line.
5. That a read-only open of a live WAL trace file creates no file in `state/` (Slice 3).

## Rejected, not now

- **Voice telemetry** (Tavrix Voice Session): waits for M8 voice, which is not started.
- **Group C** (Scheduled Runs with 5-hour slots, Petri Net, Flame Graph, Metro Map, Judge Bracket): rejected for now, to be
  discussed later (`PLAN.md` decision 2026-12-04). Not designed here. The Agent Branches and Checkpoints cards on
  `tavrix-overview.png` are in the same family and are not designed either.
- **Thinking Loader** (`tavrix-thinking-loader.png`): nothing to add. The chat already has one live row with the bot's own
  avatar, a stable phrase and the elapsed time (`docs/design.md` §6, owner decision 2026-11-25).

## Open questions for the owner (resolved 2026-12-05)

All eight recommendations below were approved by the owner on 2026-12-05 ("ok lgtm go ahead with what you recommend"):

1. **Slice 1, who sees the opened card.** Everyone, after two clicks, or only with a Settings switch? Recommend: everyone,
   two clicks, no switch (the Computer approval card already shows the full command; a switch is one more setting for the
   non-technical user to wonder about).
2. **Slice 1, the deviation** (raw tool name, redacted arguments and time in an opened step). Recommend: approve.
3. **Slice 1, `bash` commands.** Show the redacted command in full (as the Computer approval card does), or only the verb
   and hosts (as the Work receipt does)? Recommend: the redacted command, because "what exactly ran" is the point.
4. **Slice 2, where.** Only on the bot's Settings page, or also in the info pane? Recommend: the Settings page only.
5. **Slice 2, spend limit.** Refuse Compact now at the monthly or weekly limit? Recommend: yes, as chat messages are
   refused.
6. **Slice 3, where.** A fold at the end of Settings › Computer, or a new Settings nav entry? Recommend: the fold.
7. **Slices 2 and 3, the deviations.** Recommend: approve both.
8. **Slice 3, handoffs.** If the async `ask_bot` path turns out to carry no link, drop the chips from the slice (and say so
   in the PR) or ask pi-durable for one? Recommend: drop the chips; no upstream change for a diagnostic view.
