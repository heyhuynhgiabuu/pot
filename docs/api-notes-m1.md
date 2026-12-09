# pi-durable API notes for M1–M3 (v1.5.2, installed)

Source: explore task mwimjlwu-5a98 (2026-11-16), from `.d.ts` + README only (runtime JS not read).
Lead spot-checked: `applyImmutable` (chord/dist/delta/index.d.ts:99), `defineDoc`/`ConversationTranscript` exports
(pi-durable/dist/index.d.ts:2,19), `beforeTool` (pi-durable/dist/harness/types.d.ts:973).
`PD` = `node_modules/@earendil-works/pi-durable/dist`, `CH` = `node_modules/@earendil-works/chord/dist`.

## 1. App-owned documents
- `defineDoc`, `defineDocFamily` from package root (`PD/index.d.ts:2`; `PD/documents.d.ts:11-30`).
  - Global: `{ scope: "session" }` → `SessionDocToken<T>`.
  - Per conversation: `{ scope: "conversation", history: "latest", fork: "current"|"initial" }` → `ConversationDocToken<T>`.
  - Common: `{ kind, version, initial(), migrate?, checkpointWhen(value, ops, info) }` — `checkpointWhen` REQUIRED.
  - Family (`family: true`, `initial(seed)`): bot registry (member per bot), pending approvals (member per request).
- Write: `conv.commit(async (tx) => { const d = await tx.doc(Token, conv.id); d.x = ... }, ctx)` (`PD/types.d.ts:945-956`).
  Inside commit read only via `tx`. `conversation.submit(tx, draft)` must come before first table write (`ReadAfterWrite`).
- Read: `harness.snapshot(token, [conversationId,] ctx)`; watch: `watchDoc`; sync: `observeDoc` (`PD/types.d.ts:1009-1095`).
- Seed docs for every new conversation: `HarnessOptions.conversationCreated(tx, conversation)` (`PD/harness/types.d.ts:598-604`).
- Never use deferred persistence for memory/registry/approvals.

## 2. Sections
- `section(key, render, { tag? })` (`PD/harness/define.d.ts:10`); `render(input, ctx)` where `input.read` =
  `{ snapshot, snapshotAsOf }`, `input.conversationId` → memory injection per bot works:
  `section("memory", async (i, c) => (await i.read.snapshot(BotMemory, i.conversationId, c))?.text)`.
- Changing section text breaks prompt caching; memory changes only via commits.

## 3. Custom tasks / routines
- `defineTask({ name, version, initial, phases, abort, migrate?, hooks? })` (`PD/tasks.d.ts:3`; `PD/types.d.ts:318-341`).
- `runtime.sleepUntil(until, checkpoint, ctx)` (`PD/types.d.ts:315`); `runtime.commit(fn, ctx)` (`:255`);
  `runtime.conversation(id, ctx)` → handle with `submit` (`:288`). No `createConversation` on runtime → `tx.createConversation()`.
- Recurring: sleep → deliver (submit with `requestId: routine:${task.id}`) + `tx.createTask(Routine, next, { ownership })`
  in the same commit, then terminal.
- Host-created: `conv.commit((tx) => tx.createTask(T, input, { ownership: { kind: "conversation" }, conversationId }), ctx)`.
  Task must be registered in an extension's `tasks: [...]` or it's `blocked: missing_task`.

## 4. Hooks / approvals
- `hook(ToolTask, { beforeTool(call, api, ctx) → { arguments?, block? } | undefined })` (`PD/harness/types.d.ts:962-980`);
  `afterTool` can replace results.
- NO durable pause of a tool call. Design for M3: `beforeTool` blocks + writes pending-approval doc; user approves →
  host writes approval doc and submits `continue`/input; model retries the call and hook now allows it.
- `HookApi` has no `createTask`/`sleepUntil`.

## 5. Bot A asks bot B
- Tool `replay: "safe"`; `api.conversation(botBId, ctx)` → `submit({ type: "input", content, requestId: \`ask:${api.taskId}\` })`
  → `.wait(ctx)` (`PD/harness/types.d.ts:72-76,241,287`). Background: `api.createTask` + `api.waitForTask`.

## 6. watch() → browser
- `conv.watch(ctx, window?)` → `WatchHandle<ConversationView>`; view = `{ conversation, entries, before?, docs }`
  (`PD/harness/view.d.ts:7-24`); `docs["pi.live"]` = `LiveState` (`PD/harness/live.d.ts:134-171`: run, generation, tools,
  nestedTools, compactions, runFailure); also `pi.inbox`, `pi.usage`, `pi.agent`, `pi.provider`.
- Calls: `{ kind: "value", value, ops, retired }` (`CH/watch.d.ts:26-33`).
- Client: `applyImmutable(target, ops)` from `@earendil-works/chord/delta` (`CH/delta/index.d.ts:99`); `decoder()`/`encoder()`
  for wire. `chord/react` `useWatch` expects Chord Watchables → pi-bot writes a small store adapter.

## 7. Misc
- `new ConversationTranscript(load, { pageSize? })`: `merge`, `loadEarlier`, `fillGap`, `resume` (`PD/harness/transcript.d.ts:46-64`).
- `harness.usage(ctx)` → `{ models, tools }` (`PD/harness/types.d.ts:876`).

## Gaps / risks
1. Approvals can't pause a call (see 4) — UX is "blocked + retry after approval".
2. `watchEvents` absent in 1.5.2.
3. Upstream examples 21/22/25/31 not in the npm tarball.
4. One writer process per storage → routines/approvals live in the single server.
5. `harness.watchDoc` per README; typed path not fully confirmed.
