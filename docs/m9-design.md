# M9 – personal channel: Telegram (PLAN.md §M9)

> **Status: Removed (2026-12-08).** The Telegram channel (M9) was removed from Pot; phone access uses PWA + Web Push + Tailscale Serve. Kept for historical reference.

Chat with your bots and decide approvals from Telegram. Host-side adapter, no new dependency, no new bot tool. Status:
**designed; D1–D4 approved by the owner 2026-11-29 ("ok lgtm go ahead with what you recommend")**. Sources: Telegram Bot API 10.5 (core.telegram.org/bots/api,
/bots/features, /bots/faq, checked 2026-11-29); pi-bot code paths cited inline.

## Problem and trace

The owner is away from the computer. A routine finds something, or a bot needs an approval, and the owner only sees it
later in the web UI. Today's push (M7) says "something needs you" but the answer still needs the web UI.

Trace with M9: owner types "tóm tắt mail hôm nay" in Telegram → the poller gets the update → the message goes into the
active bot's 1:1 conversation with `requestId tg:<chat>:<message>` → Telegram shows "typing…" → the bot raises a
connector write approval → Telegram gets the card with **Allow once / Deny** → owner taps Allow → `Approvals.decide`
retries → the final answer arrives in Telegram as one or more messages.

## Owner decisions (approved 2026-11-29)

- **D1. One Telegram bot per install.** One BotFather token for the whole install, not one per pi-bot bot. Messages go
  to the primary bot (`primarySlug`, `src/core/bots.ts`) by default; `/bot <name>` switches, `/bots` lists. With more
  than one bot, replies start with the bot's name in bold. `@name` in text is not intercepted: as in the web 1:1 chat it
  reaches the bot you talk to, which uses `ask_bot` (PLAN.md §M5).
- **D2. Approve in Telegram.** Approval cards come with Allow once / Deny buttons in the owner's private chat, not
  only a link to the web UI.
- **D3. Settings › General.** A "Telegram" row with a Connect dialog, not a new Settings tab. Grok Bot has no Telegram
  screen (docs/research/grok-bot-screens.md; its only external chat is a "Team Bots" row in General, S13), so this is a
  stated deviation: a self-hosted channel lets the owner chat and approve on the phone without exposing the server.
- **D4. Not in v1:** voice notes (M8; v1 replies "Voice messages aren't supported yet"), rooms, photo albums as one
  message, sending the bot's files to Telegram.

## Design

**Token and state.** `<dataDir>/state/telegram-auth.json` `{ token }` and `telegram-state.json` (owner ids, active bot,
offset, sent markers), both 0600 in a 0700 dir, atomic temp+rename like `writePrivateFile` (`src/core/credentials.ts`);
a corrupt auth file fails closed. The token never reaches a model, VM, API response or log. It is in every Bot API URL
(`/bot<token>/…`, `/file/bot<token>/…`), so URLs are built only inside `telegram-fetch.ts` and its errors carry only
`{ method, status }`.

**Pairing.** Settings shows `https://t.me/<bot>?start=<code>` and a copyable `/start <code>`: 128-bit base64url code
(22 chars, within Telegram's 64-char `[A-Za-z0-9_-]` payload), memory only, 10 minutes, single use. It pairs only from a
private chat, a non-bot sender, while no owner is set (re-pair needs Disconnect), compared with `timingSafeEqual`. Then
every message and button press must come from `ownerUserId` in a private chat. Anyone else, groups, and wrong codes are
dropped silently (no reply reveals the bot is pi-bot) and the offset moves past them.

**Inbound, exactly once.** `getUpdates(offset, timeout 30, allowed_updates [message, callback_query])`, then per update
in order: gate → usage/model check (as `submitApi`, `src/web/api.ts`, replay first so an accepted message is never
refused on replay) → optional file save → `userInput` → `submitUserMessageWithCancellation(..., requestId
tg:<chat_id>:<message_id>)` → only then persist `offset = update_id + 1`. A crash before the commit redelivers; a crash
between the commit and the offset write redelivers and `submissionByRequest` returns the first submission. Telegram
keeps updates 24 h and picks a random `update_id` after a week idle, so an offset older than 24 h is dropped.

**Outbound.** One `harness.observeCommits` subscription (the `src/core/notify.ts` pattern), no per-bot watch. A
conversation the owner wrote to from Telegram is "awaiting"; when its run ends, entries after the last sent one are
read and the final assistant text is sent (`stopReason` not `toolUse`; `error` → a plain line, `aborted` → "Stopped.";
a trailing card fence is stripped via `parseCard`). No tool chatter; `sendChatAction typing` every 4 s while the run
lives (15 min cap). Text goes as `parse_mode HTML` (only `& < >` to escape; MarkdownV2 needs 18) with common Markdown
turned into Telegram's tags, link previews off, split at ≤3800 source chars, and resent as plain text if Telegram
refuses the markup. One serial queue, ≥1 s apart (Telegram FAQ: about 1 message/s per chat), 429 waits `retry_after`.
`lastSentByConv` is saved after Telegram accepts a message: a crash in between can send one message twice (outbound is
at-least-once; inbound is exactly once). Telegram delivery does not mark the web chat seen.

**Cards.** Approvals: `ap:y|n:<convId>:<approvalId>` (approval ids are per conversation, `src/core/approval-store.ts`),
well under 64 bytes → `readApproval` → `Approvals.decide` (idempotent) → `answerCallbackQuery` always (it clears
Telegram's spinner) → `editMessageText` shows the outcome and drops the buttons. Allow makes the conversation awaiting
again. Skill and new-bot cards show a summary and "Full details in the web UI". Single-choice cards (≤8 options) get
buttons `ch:<convId>:<entryId>:<idx>`, answered as a message with `answers` like the web UI; multi-choice, role and
connect cards say "Open the web UI to finish this". Turns the owner did not start from Telegram (routines, web chats)
reach Telegram only through `notify-policy.ts` (3 min unread, the bot's Notify switch), as a second `Notifier` beside web
push.

**Files.** A photo (largest size) or document up to 20 MB (Telegram's `getFile` limit, equal to `UPLOAD_MAX_BYTES`) is
downloaded through the same client and saved with `saveUpload`, then sent as an attachment with the caption.

**Untrusted text.** The owner's own message has the same authority as the web UI. A forwarded message
(`forward_origin`) is someone else's words: its text is wrapped as data in `<untrusted-forwarded-message>` with `<`/`>`
escaped and the sender name cleaned with `oneLine`. `userInput` gains an optional channel argument that adds
`[Channel: Telegram]` and `data.channel`; web and CLI input stay byte-identical, and no system prompt section changes.
A turn started by a bare forward is still an owner turn (the owner chose to forward), but its text never counts as
owner-typed (no `web_fetch` provenance, not shown as the owner's words).

**Fetch.** `telegram-fetch.ts` over `guardedRequest` (`src/core/web.ts`), like `createOAuthFetch`: only origin
`https://api.telegram.org`, GET/POST, no redirects, 15 s and 2 MiB for calls, 45 s for the 30 s long poll, 60 s and
20 MiB for files. Start: `getMe` (Bot API 10.5 returns `BotFullInfo`; read `id`, `username` only) and
`deleteWebhook`; HTTP 409 (another poller) backs off 10/30/60 s and Settings says "Another app is using this Telegram
bot". `requestPinned` (`src/core/web.ts`) sets no socket timeout of its own, only the caller's `signal`, so the
45 s abort is the only limit on the 30 s hold.

## Slices

1. **Core — done:** `telegram-fetch.ts`, `telegram-store.ts`, `telegram-format.ts` (escape, Markdown→HTML, split,
   callback codec), `userInput` channel and forwarded framing. Tests: no token in any error, origin and redirect
   refusal, 0600 and fail-closed store, split at fences, byte-identical web input.
2. **Runtime — done (review-hardened):** the runtime lives in three `telegram-*.ts` modules — `telegram.ts`
   (lifecycle, poll loop, pairing and access gate, `/bot`, admission, `status()`, `startTelegram`),
   `telegram-outbound.ts` (the ONE serial send queue with pacing/429/400 fallback, typing, answer and card
   delivery, the second `Notifier`), and `telegram-cards.ts` (card words, the takes-buttons rule, keyboards, the
   `ap:`/`ch:` callback handler) — wired in `server.ts` start/stop. Restart tests over real SQLite with a fake
   Telegram and faux provider: crash after commit before offset (pinned: the offset file still holds the old
   value), crash before send, offset-write rollback (the next poll still sends the previous offset), replayed
   button press (an in-process redelivery, not a restart). Done notes and decided deviations:
   - Inbound order is exactly the design's: gate → replay check (`submissionByRequest`) → model and usage refusals
     (plain replies, replay first so an accepted message is never refused) → file save (after the checks, so a
     replay never saves twice) → `userInput` → `submitUserMessageWithCancellation` with
     `requestId tg:<chat>:<message>` → then persist `offset = update_id + 1`. A failed offset write rolls the
     in-memory offset back and backs off, so the next poll never acks an update whose save failed; the redelivery
     replays harmlessly. Admission records a delivery floor (the submitted entry id): only answers newer than the
     owner's own input are delivered — a replay or restart delivers what a crash left, never an older web-chat
     answer, and the immediate idle delivery runs only on replay/catch-up and after Allow.
   - Awaiting is per run: a Telegram-started conversation is marked awaiting on submit (and on a replayed submit or
     pick, and after an Allow), and released once its answer is delivered and no newer owner input or approval
     retry waits behind it. Later routine results in that chat therefore reach Telegram through notify-policy like
     any non-Telegram turn, as the design says.
   - Outbound: ONE serial queue for every `sendMessage`/`editMessageText` (answers, cards, outcomes, commands,
     refusals, notification relays) ≥1 s apart, HTML with a plain-text fallback on 400 (link previews stay off
     there too), 429 waits `retry_after` (at most 6 attempts per chunk; a card edit is one bounded edit),
     `lastSentByConv` after every chunk arrived (pruned to the newest conversations), and a catch-up on start plus
     after a replayed submit, so a crash before the send delivers exactly once after the restart. The bold
     bot-name prefix reserves its HTML budget, so a chunk plus the name never crosses 4096.
   - Cards: the send-data kinds (egress, web, connector tool, computer, vault login) get Allow once / Deny buttons
     → `readApproval` → `Approvals.decide`, `answerCallbackQuery` always first, then ONE bounded `editMessageText`
     with the outcome (allowed/denied/cancelled) and the buttons removed; a broken decide answers a plain failure
     line once and the update advances (never a retry loop). Allow re-arms awaiting unless the card belongs to a
     job (whose answer stays in the parent chat). **Deviation:** `skill` and `bot` cards get no buttons — a summary
     and "Full details in the web UI." is the whole card — because a phone tap would commit a skill body or create
     a bot the owner never saw (a press on one answers "Decide this in the web UI."). Single-choice cards
     (≤ 8 options, one pick) get `ch:` buttons answered exactly like the web UI (`answers` naming the card entry,
     the option as the message text); multi-choice, role and connect answers say "Open the web UI to finish this."
     Choice button labels are cut to Telegram's 64 characters; the pick always sends the full option.
     `sentApprovals` dedupes per conversation + approval id. Card words and outcomes are sent escape-only (never
     through Markdown→HTML), so model-controlled names and URLs cannot inject links.
   - A forwarded message never runs slash commands: `/bot` or `/bots` inside a forward is data, not a command.
   - The Telegram `Notifier` relays what notify-policy already decided (3 min unread, the bot's Notify switch) for
     non-Telegram turns: final answers, quiet job results and pending cards (through the same delivery the commit
     observer uses, so a card is never sent twice), skipping room targets (D4) and any conversation awaiting a
     Telegram reply or already sent (`lastSentByConv`). `server.ts` composes it beside web push in one fan-out —
     push joins before `resume()` and keeps the exact object the default path used, so push behaviour is unchanged,
     and with no token nothing changes at all.
   - Only the voice kinds get the fixed line (voice, audio, video_note); other unsupported media (stickers,
     albums, plain video) is dropped silently with the offset advanced, like a stranger (D4 scope).
   - The monthly/weekly refusal sentences are mirrored in core (`monthlyLimitRefusal`/`weeklyLimitRefusal`,
     core does not import the web layer); a test pins them byte-equal to `submitApi`'s.
   Not pinned by a test: the re-set of the delivery floor on a replayed choice press. The re-set is NOT redundant in
   process, despite the first press having committed the submit: when that press's awaiting save failed after the
   submit committed (the Allow branch's redelivery case), `markAwaiting` threw before the floor was set, so the
   replay is what establishes the floor — it must stay. Known gap: the floor is in memory only, so after a restart
   the catch-up runs with floor 0 and can send one stale web-chat answer that landed between the last sent answer and
   an unanswered Telegram turn. Text messages have the same gap. A stale message in a narrow window; persisting the
   floor is the fix if it is ever seen.
3. **Web — done:** `GET /api/telegram`, `PUT /api/telegram/token`, `POST /api/telegram/pair`,
   `DELETE /api/telegram` (disconnect: owner and state cleared, token kept), `DELETE /api/telegram/token` (remove;
   never the token — pinned: the status never carries it, not even when the transport leaks it into an error or a
   log); Settings › General row and Connect dialog; `docs/design.md` deviation; README.
   `status()` already exposed what the row needs (paired, owner, active bot, @username, `conflict` with its backoff);
   the API adds only `tokenSet`. Decisions, all under D3's "stated deviation":
   - **A token saved in Settings starts the channel in-process — no server restart.** The manager
     (`src/web/telegram-api.ts`) owns the runtime: start-after-save and Disconnect both stop the live runtime and
     build a fresh one, because the runtime reads its state once at creation, so a fresh runtime is the honest way to
     see cleared pairing state; the new runtime's catch-up delivers whatever the swap left undelivered. The manager's
     notifier is registered beside web push ONCE, before `resume()` (server.ts), and forwards to whichever runtime is
     live (a no-op while none runs) — so the fan-out now always exists and push behaviour is unchanged whether or not
     a token exists. Swaps are serialized, so two quick writes cannot leave two runtimes polling the same bot.
     Pinned by tests: a save while polling aborts the first poller and leaves one; saves in succession start, stop,
     start; and a save whose stop must wait on a busy loop (a send in flight, the pairing greeting, a catch-up) ends
     with one poller. The last one is the lock's own job: `stop()` aborts only the poll request, so while the loop
     is busy elsewhere the second swap would otherwise build a runtime and the first another after its stop
     returns, orphaning a poller. Two known limits: the
     manager's `stop()` waits for a swap in flight, but a shutdown that lands just before a write can let that swap
     start a runtime after `stop()` resolved (the server exits right after, so only tests and embedders see it); and
     while a swap stops the old runtime, a notification that arrives in that window is dropped for Telegram.
   - **Disconnect keeps the token** (the design: re-pair needs Disconnect, and it needs no re-entry); it clears the
     owner AND the whole state file (a fresh pairing starts from a fresh state: the old owner's ids and every
     delivery marker go). **Remove** (`DELETE /api/telegram/token`, the row's Remove in the waiting state) takes the
     token away, the state with it, and stops the channel.
   - `PUT` validates the BotFather shape (`^\d+:[A-Za-z0-9_-]{20,}$`, trimmed first), stores 0600 via the store, and
     refuses without ever quoting what was sent. `POST pair` mints a fresh code per call (the previous one dies with
     it), returns it with `expiresAt` and the one-tap link when the bot's @username is known, and answers 409 while
     paired (re-pair needs Disconnect) or without a token.
   - The dialog requests the code only once the bot's @username is known (the link needs it), polls lightly while
     open (2 s) for the "Connected" flip, and shows the countdown from the same words the tests pin. The row and the
     dialog render server-side from pure words (`web/src/telegram.ts`); a jargon test holds every visible string to
     the plain-words rule.
   Not pinned: the QR-less phone flow is exercised only by the fake-Telegram tests; the real-token smoke test with
   BotFather stays open for the parent's E2E QA.
   Devin's browser QA (2026-11-29, head `6308f87`) found three small fails, fixed: an error raised in the dialog
   stayed on the row after Close (the row and the dialog shared one error state; Close now clears it), the pairing
   step's text had no gap under its heading (it now uses the token step's form grid), and a token Telegram refuses
   was reported as "can't reach Telegram" with no way to enter a new one. The runtime now reports `rejected` for a
   401 (pinned by an API test), the row and dialog say "Telegram didn't accept this token" and the dialog offers
   "Save a new token". The words also say Pot (the app's on-screen name) and "this computer", and the token step
   explains where a token comes from. Not testable without a real bot: the pairing code step, the Connected state,
   Disconnect. Devin's re-test on `8a262d2` found two more small things, fixed: the error still showed on the row
   behind the open dialog (the row now shows only its own errors while the dialog is open), and the token field lost
   the focus after "Save a new token" (it takes the focus again). Both, plus the error clearing on Close, are pinned
   by a real-Chrome test of the live group (`test/web/telegram-browser.test.ts`, skipped without Chrome).
   Also (pulled forward, done with slice 2 per the slice-1 review): `EntryDto` gained a `forwarded` field
   (`src/web/dto.ts`, `web/src/state.ts`), and Retry (`retryEligible`, `web/src/answer-actions.ts`) and Try again
   (`web/src/Chat.tsx`) skip forwarded prompts, so a retry can never resend someone else's words as the owner's.

## Risks

Token leak through an error (test the substring never appears), a forwarded message read as an order (test the
model-visible input), a stale offset after a week idle (fake-clock test), a duplicate outbound message on a crash
(accepted, documented above). Real-token smoke test with BotFather before M9 is called done.
