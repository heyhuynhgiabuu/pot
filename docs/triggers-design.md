# Routine Triggers Design (P0-3 Phase 1 & P2-3)

## Built

### P2-3: VM cap & idle VM stopping (`src/core/bot-envs.ts`)
- `BotEnvs` caps concurrently running sandbox VMs (`maxRunningVms`, default `DEFAULT_MAX_RUNNING_VMS = 4`).
- When all slots are full, booting another bot's VM evicts the least-recently-used idle VM (`activeCalls === 0`). If all running VMs have active calls, the caller waits for a call to finish, for at most `acquireTimeoutMs` (default `DEFAULT_ACQUIRE_TIMEOUT_MS` = 5 minutes), then fails with a clear error. The deadline starts when the caller reaches the front of the slot queue, so it is per caller: N callers queued behind each other can wait up to N × 5 min in total.
- A proxy captured before an eviction or idle stop re-reads the bot's current allowlist (the registry reader of its last `resolve`) when it rebuilds, never the list the stale entry was built with.
- Idle VMs are stopped automatically after `idleTimeoutMs` (default `DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000`; `0` or `Infinity` disables). Activity resets the timer; timers are `.unref()`'d and cleared on `invalidate` / `close`.
- Verified with a fake sandbox factory in `test/bot-envs-cap.test.ts` and `test/computer-status.test.ts`.

### P0-3 Phase 1: Connector Poll Triggers (`src/core/schedule.ts`, `routine-store.ts`, `routines.ts`, `connectors.ts`, `bots.ts`, `web/src/Routines.tsx`)
- **Trigger type**: `Schedule` (aliased as `Trigger`) extended with `{ kind: "poll"; server; tool; args?; cursorPath; everyMinutes }` (`everyMinutes >= 5`).
- **Read-only enforcement**: `ops.create` and `ops.update` validate via `callTarget` (`connectors.ts`) and `botForConversationInTx` (`bots.ts`) that the tool is configured as `"read"` on the bot's connector; `"write"`, `"off"`, and unknown tools are refused at creation/update and at execution (`Connectors.callReadTool`).
- **Cursor & quiet runs**: `extractCursor` reads `cursorPath` from the JSON response. A null cursor means "not yet baselined": the first poll only takes a baseline (stores the cursor, `quiet`, no model run). An empty first list still baselines, storing `""` (baselined, nothing seen), so the first real item afterwards wakes the model. Changing a poll routine's server, tool, args or cursorPath on update clears the cursor (it baselines again). When there is no new cursor (or empty result), the fire task records `status: "quiet"` without submitting to the conversation or waking the model. When a new cursor is seen, `doc.cursor` is updated atomically in the same commit as `handle.submit` (only if the routine is still in the index and its `pending.task` is this task; otherwise nothing is written or submitted). The item is therefore consumed at submit: a run that fails or times out afterwards does not see it again. Cursors are capped at 200 characters, so two values that differ only after the 200th character compare as equal.
- **Untrusted data framing & floor**: New items enter the run via `pollRoutineInput` wrapped in `[UNTRUSTED DATA from <server>.<tool> ...]` / `[END UNTRUSTED DATA]` with explicit instructions to treat the payload strictly as data. The `floor` hook continues to block `routine`, `ask_bot`, and `stage_template` (the `skill` tool's `propose` action is not blocked by the floor: it is refused in routine runs by `skills.ts` itself, and the run prompt says so) during poll runs.
- **Storm protection**: Per-routine (poll routines only; schedule routines are never capped) runs-per-hour cap (`maxRunsPerHour`, default `12`) and event coalescing window (`coalesceMs`, default `5_000` ms) skip excess/rapid triggers without advancing the cursor.
- **Persistence**: `Routine` adds optional `cursor` and `recentRunsAt` fields on `RoutineDoc` v1; existing schedule-only routine docs load unchanged and continue firing; absent fields are read as unset, no migration is needed.
- **UI**: `web/src/Routines.tsx` displays poll schedules via `describeSchedule` and states that routines only run while the server is on.

## Not Built
- **P0-3 Phase 2 (Webhook triggers)**: No `{ kind: "webhook" }` trigger type, per-routine webhook secret/HMAC endpoint, `src/web/` webhook route, or tunnel setup docs.

## Unverified
- End-to-end polling against a real external MCP server (e.g., Gmail/Calendar) or real Gondolin VMs under the VM cap (tested with a fake sandbox factory and a local fake MCP server).
- Full `npm run check` across unrelated files in the shared working tree (`src/core/web.ts` and `test/web-tools.test.ts` are owned by another worker).
