# M3 design — routines (M3a) then approvals (M3b) — APPROVED by the user 2026-11-16 (all three recommendations)

Inputs: code map (explore task mwjdcjvl-721e), advisor (mwjdfzm9-5aed), Grok Bot / MausBot / piggery notes in
docs/research/. Facts verified by the lead: pi-durable `beforeTool` can only allow or block (types.d.ts:972); there
is no durable pause inside a tool call; `sleepUntil` takes epoch ms, no timezone or cron in the library.

## Order
M3a routines first, M3b approvals second. Routines are the visible value and the first unattended risk; approvals then
gate something real. M3a gates nothing on the network: routine runs have the same network as chat (the website
allowlist), and the floor is only that a routine run cannot use `routine` or `ask_bot`; the network gate (approval doc,
card, "Needs you" section) is M3b. The lead prompt only gains "approvals are enforced by the app"
in M3b, scoped to sending data out.

## M3a — routines
- **Create/edit by talking:** one `routine` tool (create, update, pause, resume, delete, list) with structured fields
  — never cron text: `{name, prompt, schedule: {kind: daily|weekdays|weekly|monthly|every, time, days?, minutes?}}`.
  The bot reads the schedule back in plain words ("Every weekday at 7:00"). Timezone = the owner's choice, or
  "Auto-detect" = the server's Intl zone, nothing stored (changed 2026-11-17 with the Grok-style picker; was "stored once").
- **Engine:** one pi-durable task per fire (`defineTask`, `sleepUntil`), self-rescheduling after it delivers; routine
  definitions in a doc family per bot. Next time computed with Intl only (no new dependency); DST gap/overlap tested.
- **Missed runs (computer asleep/server down):** run once if late by ≤ min(1 h, half the interval); otherwise skip and
  record "skipped — computer was asleep". Never backfill several; recompute the next time from now.
- **Busy bot:** the fire task waits for the current run to finish. If the bot cannot start by 30 minutes after
  the planned time, record "skipped — bot busy too long". The wait survives restart and the cursor of a poll
  advances only on admission. Auto-pause after 3 failures in a row, shown to the user: a
  quiet line in the chat (display-only entry `pibot.routine-paused`, never sent to the model) and the reason in About.
- **Safety in M3a (decided):** the network is NOT gated in M3a (no read-only/GET-HEAD block for routine runs; that gate
  is M3b and covers chat and routines alike). The floor is code: a routine run cannot create or edit routines, and its
  ask_bot calls are refused. Anything that would send = a draft in the message (prompt advice only, not enforced).
- **Reporting (built):** one message in the bot's thread with a provenance line "From routine 'Morning news' · 7:00"
  ("Test of routine …" for a test); a scheduled run that answers `NOTHING_NEW` leaves no trace in the chat, the
  terminal or the sidebar (the stored thread keeps it: transcripts are append-only), only a "Nothing new" line in the
  routine's runs. A test run is never hidden.
- **UI (built, M3a-2):** About panel "Routines" (after Websites): plain schedule, the next run ("Next run tomorrow at
  7:00"), on/off switch (the same pause/resume as the tool; no-op when already in that state), Test (same path,
  marked test; one at a time per routine, also for the bot's own tool: "A test of this routine is already running."
  / HTTP 409), the **last 5 runs** (the core keeps 20) and why the app paused it. The owner's time zone is set in the
  same section (place names only, any letter case: `asia/ho_chi_minh` is stored as `Asia/Ho_Chi_Minh`; `EST` and
  `+05:00` are refused). The sidebar's second line shows "Next run tomorrow at 7:00" when the bot is idle and its last
  run did not fail (working and "Couldn't finish" win). No create/edit/delete in the UI: talk to the bot.
- **Limits:** ≥ 5 min apart, ≤ 10 routines per bot, a per-run time cap.
- **One-shot routines (M3a-3, built):** `{kind: "once", at: "YYYY-MM-DDTHH:MM"}` is a reminder ("remind me tomorrow at
  3"): a local wall clock in the owner zone, in the future at create and at most about a year ahead. It fires once, then
  `enabled` goes false and the routine records `done {at, status}` — shown as "Done", or "Skipped" — and nothing is
  scheduled after it: a restart between create and fire still fires it, and it never fires twice. The late rule is the
  other kinds' rule with the gap replaced by the 1 h cap: up to an hour late it runs, later it is recorded `skipped`
  ("missed (server was off)"), because a reminder three hours late is usually wrong. A finished one-shot cannot be
  resumed or given a new time (a new time means a new routine); Test and Delete work as for the other kinds. A time zone
  change moves the wall clock, so a one-shot it leaves more than an hour in the past is recorded skipped, never fired.
  The relative time stays the model's job: the user's message already starts with the current date and time in the
  owner's zone (`src/core/user-input.ts`), and the tool description says to use it. From `docs/research/hermes-agent.md`
  §2.4 and §3 row 1 (hermes `cron/jobs.py` ISO one-shot, `cron/AGENTS.md` catch-up window).
- **Plumbing for M3b:** approval doc family `{id (= taskId-based), bot, conversation, origin chat|routine|bot,
  kind egress|tool, host, method, pathPreview, status pending|allowed|denied|expired|cancelled, decidedBy,
  decidedAt, expiresAt}`, a card component, the "Needs you" sidebar section, decision log.

## M3b — approvals
- **Spike first (no UI):** prove the egress loop. The network policy runs in the sandbox launcher process, not in
  pi-bot's process, so it needs a file-based channel: the launcher logs blocked `{method, host, path}` to a 0700
  state file, the bash wrapper reads it after the command and raises the card; grants go back via a file the launcher
  re-reads per request. Spike checks: one log line per attempt for `curl -X POST`, Python `requests` and a redirecting
  POST; a readable failure message in bash output; success on retry after the grant. If the spike fails, M3b ships
  only the tool-level floor and says so plainly.
- **What is gated:** sending data out — any non-GET/HEAD request to an allowed website. Reads pass. Not gated: every
  bash call (noise), pattern-guessing bash (bypassable), file edits inside the bot's own workspace (Undo/snapshots are
  the better answer later). Known limit, documented: a GET query string can still carry data, and so can a WebSocket
  upgrade (it is a GET and can carry data to an allowlisted host); the website allowlist stays the control for both.
- **Card:** "Pi Bot wants to send data to example.com" + plain detail; **Allow once** / **Deny**; "This can't be undone"
  wording. "Always allow" deferred (bash is the carrier; PLAN forbids always for shell).
- **Grant:** one-shot on (bot, host, method, path-and-query), consumed by the first matching request, 30-min TTL. Allow submits a
  follow-up "the user allowed it — retry" with `requestId: approve:<id>` (idempotent).
- **Cancel/expiry:** a new user message in a 1:1 chat cancels that chat's pending cards and revokes the unused grants of every card of the chat, allowed ones included (same commit as the admission; a replay of the same request id does neither). Rooms: a user-origin room turn raises a `chat` card and a teammate/floor turn a `bot` card (expires), but until G4 every card raised in a room conversation expires after 30 minutes (origin stays `chat` for the record) and cancel-on-user-message in rooms is deferred to G4 (`docs/group-chat-design.md`), not a general rule. Cards from
  routines or other bots expire after 30 min; the run does not wait — it ends with "draft, not sent" and the card stays
  in Needs you; a late Allow creates the grant and a retry.
- **Record:** every decision kept (who, when, what) — the base of the phase-B audit log.

## M3b, built so far (server core only, 2026-11-19)

- **Spike: passed.** Measured results and the "not run" list are in `docs/m3b-spike.md`. The file channel works: one log
  line per attempt, a readable 403 in the command's output, a one-shot grant the retry consumes.
- **Gate:** `src/sandbox/egress.ts` `createEgressGate`, installed as `vmOptions` `onRequest`. Any method but GET/HEAD to a
  host on the bot's allowlist needs a grant `{id, host, method, path, expiresAt}` (path = the 300-character preview the card shows, compared exactly) in `grants.json`, else it is refused with a
  plain 403 and logged. A host off the allowlist is still refused by the allowlist and gets no card. The gate runs before
  requests leave, and a redirect hop is a request of its own: a 307 asks again, a 302 turns the POST into a GET (nothing
  sent).
- **Docs and decisions:** `src/core/approval-store.ts` (`pibot.approval` family + index, `pibot.approval` entry for the
  thread), `src/core/approvals.ts` (bash wrapper → cards → grants → retry; `cancelIn`/`cancelFor`, `expireDue`, `decide`).
  A new user message cancels in the same commit as its admission. `requestId: approve:<id>` and a decide that only moves
  `pending` (or a late `expired`) make it replay-safe.
- **Review fixes (2026-11-19):**
  - *Replay-safe decide.* The decision commits first (a `transitioned` flag comes out of the commit); the grant file is
    written only for an `allowed` card whose `grantWritten` flag is unset, and the flag is set right after. A replay after
    a crash between the commit and the write therefore still writes the grant; one that finds the flag never grants again,
    so a consumed grant is not re-granted. Narrow remaining case: a crash after the write but before the flag re-adds a
    grant under the same id once.
  - *Another bot's slug* is refused by `decide` (the card's `bot` must match).
  - *`grants.json` across processes:* pi-bot and the launcher each read-modify-write it with an atomic rename and write
    only when something changed, but there is no lock: a change by one process inside the other's read→rename gap is
    lost. A lost add means the send is refused and asks again; a lost removal leaves a revoked/consumed grant until its
    TTL. Accepted.
  - *`blocked.jsonl`:* taken by rename, then read (a line appended meanwhile lands in the new file); the taken lines go
    back if raising throws, and a file a crash left behind is recovered by the next take. The log is per bot: lines from
    a background process or a concurrent run of the same bot (e.g. a room conversation) are attributed to the next bash
    call that takes them.
  - *Known rare case:* a crash between `raise` storing the cards and `takeBlocked`'s `done()` leaves the taken file, which the next take recovers after a minute, so the same attempts can raise a duplicate card.
  - *Card cap:* 5 cards per tool call; the rest are one "and N more blocked sends" note in the diagnostic, with no card
    and no grant.
  - *Grant burned by a later refusal:* gondolin runs its own allowlist and DNS/IP-policy checks after `onRequest`
    (`qemu/http.js`), and the hook cannot see their outcome, so consuming after them is not possible. A grant may be
    consumed by a request that a later DNS/IP check then refuses; nothing was sent, the retry asks again. Documented, not
    fixed.
  - *Bot deletion* retires the approval docs of the bot's room conversations too; *bot creation* removes any egress dir
    left for the slug by a crashed delete.
  - *CA env:* verified in a real VM that `/run/gondolin/ca-certificates.crt` exists and contains the MITM CA; the three
    bundle variables point at it.
- **API routes (built, `src/web/approvals-api.ts`):** `POST /api/bots/:slug/approvals/:id {conversation, decision}` calls
  `decide` and returns the card as a DTO (`{id, bot, conversation, origin, kind, method, host, pathPreview, status,
  decidedBy, decidedAt, createdAt, expiresAt}`; `decidedAt`/`expiresAt` null when none); 404 unknown bot, id, another bot's
  card or a conversation that is not the bot's, 400 malformed body, 200 with the current state for a final card.
  **The id is unique per conversation only** (`a1` is every conversation's first card), so a client keying cards across
  conversations (a pending list, a strip) keys by `conversation:id`; inside one thread the id alone is fine.
  `GET /api/approvals` is the "Needs you" list: every pending card of every bot and room conversation, oldest first;
  `expireDue` runs on read, so a card past its TTL is expired, not listed. It also tells the sidebar which bots are
  "Waiting for your OK" (no count on the bot list DTO). `GET /api/bots/:slug/approvals` is the decision log, newest first,
  capped at 200.
- **In the thread (built):** the messages load and the stream add `{id, kind: "approval", approval}` at the place the card
  was raised (the bash call), with the card's current status. A decision that moves a card appends a display-only
  `pibot.approval-decision` entry in the SAME commit as the decision (`decide`, only when that commit moved the card — a
  replay or a concurrent answer appends nothing more), which the stream sends as `{kind: "approval-update", approval}` (a
  messages load hides it). A cancel (a new message, "Start over") or an expiry appends nothing: the client sees them on the
  next load or from the pending list; room-conversation cards are not in any stream (the room log is another conversation).
- **Reset (built):** "Start over" (`POST …/reset` and the CLI's `/reset`) cancels this chat's pending cards and drops
  their unused grants, as a new user message does. `conversation.reset()` takes no transaction, so the cancellation is its
  own commit right before it (a crash in between cancels cards of a chat that was not reset — the harmless direction).
- **Reads write nothing (built):** the pending list and the decision log sweep with `expireDue` before they read, and
  `expireDue` commits only when a `pending` card is actually due (`expiresAt > 0 && expiresAt <= now`); a GET with nothing
  due stores no commit (`observeCommits`).
- **Not built (deliberate):** the card component, the "Needs you" section, the Permissions page, "Always
  allow", any new tool. The tool list is unchanged (AGENTS.md invariant, test).
- **Found in the spike, then fixed:** a Python venv's `requests` uses its own `certifi` bundle, which lacks the sandbox's
  MITM CA, so it failed TLS *before* the gate (no card). `guestEnv()` now exports the four CA variables (see
  `docs/m3b-spike.md`); a real-VM test covers it.

## Biggest risk + cheapest test
The cross-process egress loop (opaque curl error, the model not linking it to the card, a retry that misses the grant
because of redirects/CDN hosts/preflights/client retries). The M3b spike above is the test; it runs before any UI.

## Decisions (approved 2026-11-16)
1. Order: M3a routines first, then M3b approvals.
2. Missed runs: run once if late ≤ min(1 h, half the interval), otherwise skip.
3. M3b cards: Allow once / Deny only; "Always allow" deferred.
4. Also in M3 (from the Grok Bot screens): lettered question card A–E + "Something else" for routine setup and
   approvals; Mark as Unread beside "Needs you"; timezone "Auto-detect (<zone>)", editable.

## Notes after superbot grok-bot-internals (2026-11-16)
- Grok Bot defaults to a model-based Auto Review that lets most actions run; pi-bot M3b deliberately gates only
  sending data out (non-GET/HEAD) and asks every time. Say so in the UI copy; do not imply a model reviews actions.
- M3b card adds one line: "Safety checks always apply" (the floor cannot be turned off by any rule).
- Open for M3b review, not decided: an "Always allow sending to <host>" scoped to host + method (never shell), only if
  routines produce repeated cards in practice.
- Later (M9/M14): routine webhook trigger — POST with a bearer key, 200 = run started.
- From Grok Bot screen 29 (real approval card): card inline in the thread where the request happened (also listed in
  Needs you), title = a question naming the scope ("Allow <bot> to send data to <host>?"), one plain line + a Details
  disclosure for method/URL/body preview, "Allow once" as the primary button, "Deny" secondary; the bot keeps talking
  ("waiting for your OK") — matches block-and-retry.
- From Grok Bot screen 30: after a decision the card collapses to one quiet line in the thread whose wording carries the
  scope ("… this time" vs permanent); per-command approval produced 8 cards in a row for one read-only task and pushed
  the user to "Always allow" (every bot, real machine) — card fatigue leads to the least safe choice. Keep the gate at
  "sending data out"; if repeated cards still appear, prefer "Allow for this task" (this bot, this host, until the run
  ends) over "Always allow". Sidebar subtitle: "Waiting for your OK" while a card is pending.

## Reaction is never an approval (screens 41–42, 2026-11-17)

An emoji reaction on a message (P3a) is an acknowledgement only. The approval card (this milestone) is the ONLY way to
approve a risky action; a 👍 on any message or card-adjacent surface must never be read as consent — it is too easy
to press by accident. Bots have no tool to place reactions, so a bot cannot "ack" its own turn either.

## Stop means stop everything (P0-7)

`POST /api/bots/:slug/abort` (the composer's Stop) ends the bot's turn AND its background work, then answers
`{ ok, stopped, notStopped }` (plain sentences; the chat shows one line, e.g. "Stopped: reply from Researcher, routine
Morning mail."). Code: `src/core/stop-all.ts`.

- `ask_bot` work the bot started: its reply-delivery tasks (they live in the target's conversation; the input names the
  asker) are aborted, so no late answer arrives; a question still queued in the target is withdrawn. A question the
  target already works on cannot be taken back: it is listed in `notStopped` ("… is already working on the question; its
  answer will not be delivered") and only there — a placed question never also counts as stopped. The question's
  submission is read only after the delivery task settled, so a question placed as Stop arrived is still seen.
- Incoming questions waiting for the bot to become idle are marked stopped before its current turn is aborted.
  A stopped delivery releases the queue reservation and sends the asker a no-answer note with the original chain and
  hop. Stop reports it as a stopped question.
- Routine fires queued behind a busy bot and runs already delivering their input are both aborted and recorded
  `skipped` ("stopped before it finished"). The routine is not disabled and its next fire stays scheduled. A routine that
  is only waiting for its time is not touched. A poll routine that is inside its connector call right now (its fire
  task is still in the `fire` phase) cannot be stopped either; it is reported ("routine X is checking its app right
  now and cannot be stopped") if the call is still in flight when Stop returns. The connector call can finish on its
  own. Stop records the fire's task ID before freeing the bot, so the result cannot start a new turn.
- Nothing is scanned from history: ask deliveries are found with one task scan per LIVE status (the storage filters
  finished tasks out, so terminal tasks are never read) and routine runs through the routines' own `RoutineDoc.pending`
  pointers. A task that throws while being stopped is reported on its own and does not hide the others.
- Anything that does not end within 5 seconds goes to `notStopped`. Rooms keep their own stop (`/api/rooms/:id/stop`).
