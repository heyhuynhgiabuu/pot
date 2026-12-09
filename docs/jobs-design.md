# Jobs + bot responsibility (design, 2026-11-21, approved by owner 2026-11-21: 60 min per job, max 3 concurrent)

Source: advisor read of src/core + pi-durable d.ts. Slices 1–3 are merged; remaining unverified items belong to Slices 4–5.

## Decision
- A job = a `background: true` task `pibot.job-run` owned by the parent bot's conversation, which owns ONE child conversation
  (`ownership: { kind: "task", taskId }`) bound to the same bot slug (same VM, identity, connectors, memory read).
- `responsibility { goal, successCheck?, mayDo?, mustAsk? }` is an additive field on `BotDoc`, rendered by a cache-stable
  prompt section right after Identity. Header: "App-enforced approval gates always apply regardless of mayDo."
- Routines and `ask_bot` run as jobs (kinds `routine`, `delegated`), so nothing is refused for "busy" and nothing pollutes the 1:1 chat.
- Concurrency: 1 active job per bot; globally `max(1, maxRunningVms - 1)` (keeps one VM for interactive chat).

## Data (all additive, no migration)
- `pibot.job` doc on parent: id, bot, conversation, task, kind (user|routine|delegated), title, prompt, source, status
  (queued|running|needs-you|done|failed|cancelled), timestamps, deadlineMs (default 60m), checkIns[], summary, evidence[], error, quiet.
- `pibot.job-index` on parent: ids (cap 200), activeIds, next.
- `pibot.job-meta` on child: jobId, parentConversation, kind, origin, restricted — O(1) lookup for hooks.
- `Approval.jobId?`, `Routine.activeJobId?`, usage source `"job"`.

## Lifecycle
queued (spend cap, per-bot/global caps; sleepUntil poll) → setup (create child, bind, meta; separate commit because submit cannot
happen in the creation commit) → dispatch (requestId `job:<id>:step:<n>`) → await (turn wait raced with 10m check-in timer;
check-in = progress note to parent + `continue`; pending approvals → needs-you, resume on Allow) → finalize (terminal status,
result to parent, ask-reply for delegated, notify unless quiet). Abort cascades to the child. Crash: phases idempotent via
requestId; `jobs.revive()` at start cleans faulted/orphaned jobs. Checkpoint per 10m slice so restartLimit (5) is not hit.

## Parent ↔ job
- Tools: `start_job`, `follow_up_job`, `read_job`. Child tool noise stays in the child.
- Parent gets display-only `job-started` / `job-checkin` entries, and on finish a passive `type: "write"` `pibot.job-result`
  (summary ≤1500 chars, untrusted framing) that does not wake the parent. Delegated replies wake the asker (`input`, followUp).

## Approvals, memory, cost, stop
- Cards stay on the child (grant isolation) with `Approval.jobId`; a mirrored display-only `pibot.approval-ref` entry in the
  parent drives the chat timeline, the Needs-you list and the push notification; `decide` writes the decision entry into
  both conversations. A parent chat message never cancels job cards; Stop does; an unanswered card follows the existing
  TTL (a 24 h auto-deny is Slice 4).
- The job's await loop polls the child's cards: pending → status `needs-you` (checkpoint written, so the wait does not
  burn restartLimit); all allowed → `running` again by joining the retry turn `decide` submitted (`approve:<id>`), and
  a restart between Allow and the resume re-joins it via `submissionByRequest`. Deny or TTL expiry ends the job failed
  with the note `you denied the approval it was waiting for (<method> <host>)` / `the approval it was waiting for
  expired unanswered`. Waiting counts toward user/delegated deadlines; routine execution budgets pause durably.
- `GET /api/approvals` and `POST /api/bots/:slug/approvals/:id` cover every active job's child conversation (owner-only,
  same checks); card DTOs carry `jobId`/`jobTitle` and the web card shows "From the background job …".
- Memory: user jobs may write bot scope only; routine/delegated jobs are memory read-only (prompt-injection persistence).
- Per-bot bash mutex so parent and job egress logs (`blocked.jsonl`) are not cross-attributed.
- Usage hooks inherited; spend card goes to the parent. Stop everything aborts all active jobs within the 5 s deadline.
- deleteBot / allow-host changes refused while jobs are active.

## UI (minimal)
Inline JobCard in the parent chat (status, check-ins, summary/evidence, Cancel, View steps read-only), sidebar second line
"1 job running", Info pane Activity list, Responsibility editor in bot settings (Goal / How to check / Allowed on its own / Always ask first).

## Risks to falsify first
- Egress cross-attribution without the bash mutex (test concurrent curl in parent + job).
- Orphaned child after restartLimit fault (simulate 6 crashes).
- UNVERIFIED: `createConversation` with task ownership inside `TaskRuntime.commit()`, and `afterResponse` usage hooks on task-owned children.

## Slices
1. Responsibility: field, validation, cache-stable section, editor. AC: persists; prompt byte-stable across turns; cannot bypass gates.
2. Job core: state machine, tools, caps, bash mutex, stop/spend/delete integration, revive. AC: survives restart, runs >10m with
   check-ins, Stop cancels <5 s, spend cap aborts + card, no child noise in parent.
3. ~~Job approvals: mirroring, needs-you pause/resume, approvals API covers job conversations.~~ Done — plus Deny/
   TTL notes, restart-safe retry join, and a mirrored decision entry in the parent.
4. Routines + ask_bot on jobs: no 1:1 pollution, hop/storm caps intact, busy target still answered.
5. UI + HTTP API for jobs.

## Slice 4 A/D: routine jobs

Each routine fire admits a quiet `kind: routine` job and checkpoints its id atomically. Its isolated child carries
`routineId`; the parent receives only the existing passive job result and started entry. A busy parent chat does not
block admission. For a scheduled job waiting for a slot, admission expires at the planned time plus 30 minutes, even if
a slot frees before the next queue poll. It fails as "bot busy too long" without creating a child. Routine history maps
that to skipped; cancelled jobs are skipped as "stopped before it finished".
Stop, pause, edit and delete also abort the fire's job. Routine children retain the routine tool, memory, skill-save and
URL-provenance safety floors and routine approval origin; usage is attributed to jobs.

Legacy queue checkpoints now admit jobs; legacy await checkpoints finish their existing parent submissions. Startup
fills absent `preauth`, `missedPolicy` and `missed` fields with `[]`, `catch-up` and `null`, preserving pending tasks and history.

## Additions approved 2026-11-21

Owner-approved additions (2026-11-21), now implemented in Slice 4:
- Per-routine preauthorizations limited to safe computer reads and web GET hosts. Egress sends, vault first use, skill
  save and connector Ask tools are never preauthorizable.
- Computer preauthorizations are exact whitespace-tokenized commands, without wildcards, shell expansion or parent
  directory paths. Each verb has a safe flag allowlist; unknown flags and unsafe short-option clusters are refused at
  save and match time. Legacy wildcard grants are ignored. The settings form requests an exact command.
- Unanswered routine job approval cards auto-deny after 24 hours; approval waiting does not consume the routine deadline.
- Per-routine missed-run settings: catch up once, skip, or ask when the server was off or asleep.

Slice 4 done: owner-only PATCH settings with runtime revalidation; routine card TTL, final auto-denials and durable
paused execution budgets; startup/wake/revive missed policies, one catch-up marker per missed time and transactional
owner Run/Skip answers. Acceptance coverage includes restarts, safe/forbidden preauthorizations and idempotent choices.
Owner routine settings expose missed-run choices and safe read permissions, with server refusals shown inline.
Pending missed runs offer Run now / Skip; approval cards show the automatic-denial note. General jobs UI remains deferred.
Passive job results now show title, status and a plain-text summary in web chat, including entries written before the
display fields existed. Quiet scheduled routine sentinels stay hidden; general job controls remain Slice 5.
Routine results and owner Test results contribute sidebar preview/activity and notifications; scheduled NOTHING_NEW
results do not. Their start/result entries remain durable display history, with quiet results flagged for the web
timeline to hide the pair. Quiet scheduled results and busy-skips carry no model message. Missed ask notices remain
visible after handling, but only the currently unanswered missed run offers Run now / Skip in chat.
Routine-fire job waits and routine job approval waits checkpoint recovery progress, so repeated process crashes during
a 24-hour approval wait do not exhaust the restart limit or create another job. Revive rejoins an admitted job rather
than applying missed-run policy again. Catch-up request ids use the missed timestamp, and poll catch-ups advance their
cursor after starting. The fire task applies the catch-up window before admitting a job. If a job gets a slot on its
first check, including after a restart, the queue does not recheck that window or enforce the busy deadline. Stop
waits for the fire and its job, reports the routine once, and never records a skip for a fire displaced by
pause/edit/delete.

## Slice 5: owner visibility and control

The chat uses one card per job. The bot's Jobs tab shows all active jobs and the latest 50 finished jobs. The sidebar counts
active jobs across bots and lists the queued and running ones ("Running now", `docs/design.md`). Stop uses the same abort and wait path as Stop everything. Follow up queues an owner instruction
through the durable `follow_up_job` operation. The child transcript is read-only. Scheduled routine starts and quiet
results stay in Jobs and routine history. Chat shows loud scheduled results and manual Test runs.

The collapsed Work receipt uses executed tool records, approvals, and provider usage from the child conversation. It
includes redacted command and file previews, fetched host counts, elapsed run time, and recorded model cost. Routine Last
runs uses the same receipt.

Work receipts, like job transcripts, are owner-only. Bash previews that mention curl or wget show only the client names
and up to three literal HTTP(S) hostnames, clipped to 100 characters. With no literal hosts, they show “details hidden”.
Other commands use heuristic masking. Obfuscated command names can evade hostname-only treatment, and positional
credentials from other tools can still appear.

Each run that reaches execution gets `/workspace/runs/<routine-or-job-id>/<job-id>/` as
its working directory. The VM mount allows writes to the current run. Routine inputs include the preceding run's read-only
folder. The bot retains the latest 20 folders per routine and 50 standalone job folders per bot.
With `PI_BOT_SANDBOX=off`, tools access host paths directly and prior output has no read-only guarantee.

## Still planned (learned from w01fb0ss/PiBot, Apache-2.0)
- Later: coordinator plans in group chats (plan card with steps/deps/cost estimate → owner confirms → each step a job);
  multi-file skill packages (scripts run only in the bot VM, behind the skill-save card) → then import pibot-roles.
- Not adopting: LLM auto memory extraction, YOLO mode, importing other tools' configs, custom pairing crypto.
