# Room conversations: one conversation per (room, bot)

Status: approved by the user (2026-11-18). Replaces group-chat-design.md §13 open question 3 ("room turns appear in
each bot's own chat") with the fallback that doc named: a conversation per (room, bot), bound to the bot.

## Why
Room turns were submitted into the bot's 1:1 conversation (`rooms.ts` deliver, `bot.conversationId`). That mixed the
two transcripts both ways (model context and UI). Grok keeps a bot's 1:1 and each room as separate threads.

## Decisions
- Topology: each (room, bot) gets its own ownerless conversation, created lazily in the runner's `deliver` commit
  (raw `tx.createConversation({ ownership })` — it takes no `agent`, so `configure(tx, id, change)` in the same
  commit sets instructions/model; types.d.ts:915, bots.ts:772). Bound to the bot's slug like the 1:1 one.
- Shared through the binding (no new code): VM/workspace, allow-hosts (`bot-envs.ts:46`), bot memory
  (`memory.ts:224-228` memoryOwner resolves to the 1:1 conversation), user memory.
- Copied and kept in sync: role/instructions and model. `patchBot` (and the card role apply, which goes through it)
  must `configure` every room conversation of the bot in the same commit.
- Private: transcripts. Neither side reads the other's. Memory is the only bridge — accepted for now (rooms = the
  user + bots); the room input tells the bot other bots read the room.
- Routines stay owned by the 1:1 conversation (already blocked in restricted room runs).
- Lookups: `RoomDoc` stores `convs[slug]` (room → conversation); the bot's record keeps an index of its room
  conversations (bot → conversations); the binding answers conversation → bot.
- Concurrency: serialize per bot in the runner's `gate`: wait while the bot's 1:1 or another of its room conversations
  is running. A room never blocks the 1:1. The await cap counts from `deliver`.
- Lifecycle: leave room keeps the conversation (rejoin resumes it); delete room and delete bot unbind their room
  conversations. `setBotAllowHosts`/`deleteBot` busy checks cover every bound conversation.
- Migration: none in storage. Old `pibot.room` entries in 1:1 conversations are hidden from the 1:1 DTO (filter, not
  delete); they stay in that conversation's model context (accepted).
- Floor hook / RoomRunDoc already key on the running conversation id; they move with the turn unchanged.

## Slices (end states)
1. Routing — a room turn appends nothing to the bot's 1:1 conversation; the room conversation is bound to the bot,
   resolves the bot's VM and memory, carries the bot's instructions and model; restart right after the creating commit
   → exactly one room conversation and one submission per requestId.
2. Busy + lifecycle — a room turn waits in `gate` while the bot's 1:1 runs; setBotAllowHosts/deleteBot refuse while
   any bound conversation runs; delete bot / delete room leave no bound room conversations.
3. Propagation — after patchBot(role) or a model change, the next room turn's system prompt has the new role/model.
4. UI — the 1:1 timeline renders no `room` DTOs; the 1:1 sidebar preview ignores them.

## Task map
- S1+S3: done (worker mwkjgndh-bd04, lead-verified). Deviation: create (own commit, re-checked) then submit — runtime.conversation reads committed records only (harness.js:138).
- S2: done (worker; lead to verify). Busy signal = `LiveDoc.run` of every bound conversation (`botBusy`, bots.ts); queued inputs only wait behind a live run, so they are covered. No leave/rejoin API exists yet: the test edits `RoomDoc.members` directly.
- S4: done (lead) — legacyRoomIds in dto.ts hides old room turns from the 1:1 timeline and sidebar preview.
