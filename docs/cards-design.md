# Choice cards in the chat (the Grok ask–answer flow), design

Approved by the user's screenshots of Grok Bot (2026-11-18): a bot can ask a question with clickable
options in the chat (single- or multi-select, a free-text "Something else", a Done button), use it to
onboard a new bot into a role, and apply the agreed role with the user's explicit press. Companion to
`docs/design.md` (§ references there). Slice 1 (tint, typing, shimmer, role title) is a separate change.

## 1. How a bot offers choices (no new tool, no harness change)

The bot's standing instructions gain one paragraph (see §3): to offer choices it ends its answer with a
fenced block:

````
?-card
question: Which role should I take?
multi: yes
- Personal assistant
- Research and reports
- Something else
````

`src/core/cards.ts` parses the LAST such fence out of an assistant answer (a complete block at the end counts; so
does the last "```?-card" block followed only by prose without another fence, the prose then shown above the
card, except an apply-role block, which stays text there; a bot that cannot produce one just talks normally): `{ question, options[], multi }`, at
most 8 options × 120 characters, question ≤ 200. Malformed blocks stay as literal text (never a 500).
The parsed card is stored on the answer ENTRY as data (`card`) and the fence is stripped from the
displayed text — the same storage pattern as a reply's `to`. Survives restarts, streams through the
existing entry DTO as an additive field.

## 2. Answering

- **Single-select:** clicking an option sends the user message at once (the option's text).
- **Multi-select:** clicks toggle; **Done** sends the joined text ("Personal assistant, Research and
  reports"); "Something else" opens the composer with the card's context (the typed answer is the text).
- The sending user entry stores `answers: <card entry id>`; the UI then renders the card as answered
  (options frozen, the chosen ones marked) — the same "later entry annotates an earlier one" pattern as
  the reply chip. An unanswered card stays clickable; a card that already has an answer never is.
- A plain typed message while a card is open is still just a message (the bot may ignore the card) —
  the card stays open until something answers it.

## 3. Where the rule lives

`createBot` composes the conversation instructions as `role + CARD_RULE` (one shared paragraph in
`src/core/cards.ts`): how to emit the block, when to use it (offering discrete choices), to keep
options short, to always include "Something else" when it cannot guess, and that the user's pick
arrives as a normal message. `updateBot` keeps reconfiguring instructions, so the rule survives role
edits. Room turns are untouched in this slice (1:1 chats only); the block in a room answer is just
text there.

## 4. Onboarding (the greeting + role proposal)

A fresh bot has the starter role and never spoke; Grok's Jarvis greets first. `createBot` therefore
submits one **onboarding turn** after the create commit: a submission in the bot's own conversation
with request id `onboarding:<slug>` (idempotent — a crash after the submit never double-sends), whose
input tells the bot: the user just created you, greet them briefly, propose 3–6 roles you could take
and ask with a `?-card` (`multi: yes`, last option "Something else"). The greeting is a normal run
(the model must answer; the faux provider makes it deterministic in tests). It is user-visible, so the
frame goes in as a system/developer-marked input, not as user text. A bot created by the CLI with an
explicit role skips the onboarding clause (its instructions get no onboarding paragraph when a role
was given; the greeting turn only fires for starter-role bots).

## 5. Applying the role (the confirm card)

When the conversation converges, the bot proposes the final role text inside a **confirm variant**:

````
?-card
apply-role: Thư ký cá nhân của Buu. Đọc và tóm tắt email …
````

The UI renders old → new (old from the bot's current `role`). **Auto-apply** (the user's call, brutal-UX
round 2026-11-18): a proposal that ARRIVES live is applied at once — the card had already been negotiated
through the choice cards, so asking Apply again would be a double confirmation; the card then reads
"Done — this is what it does now". A proposal loaded from history (nobody saw it happen) keeps Apply /
Discard. Reverting is About's editor (and the chat keeps the proposal as the record). `Apply` calls
`PATCH /api/bots/:slug { role }` for the history case. Discard does nothing (the bot keeps talking).
After apply the pill/composer show the new title (slice 1's `roleTitle`). Whether a proposal is applied
is derived from the bot's current role (no stored mark), so a reload agrees with what was done.

## 6. What this slice does not build

Cards in group chats; images/other widget types; editing a sent card; the bot revising its own card
(it sends a new one); scheduling a routine from a choice (routines stay where they are).

## 7. Tests (the shape)

- Parser table: valid block (single/multi), malformed (stays text), fence not at the end (a card when only prose follows, else ignored; role blocks stay text),
  > 8 options / over-long fields (truncated or rejected per §1), no card in a plain answer.
- Entry storage + DTO/stream field; restart keeps the card.
- Onboarding: create → exactly one onboarding submission (`onboarding:<slug>`); crash between submit
  and run → still one; role given at creation → no onboarding turn; the instructions contain the rule.
- API: unchanged routes; answering is a normal message; PATCH apply works.
- UI SSR: single card, multi card with Done, answered card (frozen, chosen marked), confirm card with
  old → new and Apply/Discard; vocabulary rules (no "slug", no jargon).

## Landed (2026-11-18) — what was built, and where it differs from the text above

Built as designed in `src/core/cards.ts`, `src/web/dto.ts`, `src/core/bots.ts`, `src/web/api.ts`, `web/src/{cards.ts,CardView.tsx,
Timeline.tsx,turns.ts,Chat.tsx,Composer.tsx}`, `web/app.css`; tests `test/cards.test.ts`, `test/web/cards.test.ts`, onboarding in
`test/bots.test.ts`, the DTO and `answers` in `test/web/api.test.ts`, the cards' server render in `test/web/design.test.ts`.
Deviations:

- **§1, storage:** the card is NOT written onto the answer entry. The answer entry is committed by pi-durable's generation task and no
  hook can change its text or data (hooks are `onYield`, `afterRun`, … — read-only on the answer). The parser therefore runs when the
  entry is turned into its DTO (`entryDto`, `dto.ts`): `text` is the answer without the fence, `card` the parsed block, from the same
  stored text every time — deterministic, restart-proof, nothing to migrate. The model still sees its own full answer (fence included)
  in later turns, which is what it should. The streaming `partial` hides a block that is still being written (`hideOpenCard`).
- **§1, limits:** over-long fields and more than 8 options are REJECTED (the block stays literal text), not truncated; a card needs a
  question and at least 2 options; `multi:` defaults to no; a stray line, a second `question:` or a fence inside makes it malformed.
- **§2:** `answers` is an optional field of `POST /api/bots/:slug/messages|steer` (a whole number ≥ 1, else 400), stored in the user
  entry's data and put on the user DTO. The UI always sends card picks as `messages` (never a steer). "Something else" opens the
  composer with a chip "Answering: <question>" (the typed message then carries `answers`). The open card always has a final
  "Something else" row, added by the UI when the bot did not list one. The picked options are read back from the message text
  (`chosenOptions`), so Done always joins in the card's order.
- **§3:** `createBot` and `updateBot` compose `botInstructions(role)` = role + `CARD_RULE` (+ `ONBOARDING_RULE` at creation for a bot
  made without a role); the registry keeps the plain role. The PRIMARY bot is unchanged (its `instructions` stay the plain role; its
  prompt is built by `lead.ts`): it cannot offer cards yet — follow-up: add the rule to the lead section.
- **§4:** the greeting is opt-in on `createBot` (`onboard: true`; the web API passes it, the CLI never does and always has a role).
  Reason: ~100 existing tests create role-less bots with a scripted model, and a greeting run would eat their responses. The input is
  a hidden entry of its own kind (`pibot.onboarding`, `SubmissionDraft.entry`), not a user message, so the chat shows the greeting
  and no bubble; the request id is `onboarding:<slug>` and the harness dedupes it (tested across a restart in the middle of the
  greeting). A crash between the create commit and the submit leaves a bot that never greets (it works normally).
- **§5:** `appliedRole` is NOT stored. A proposal is "applied" when the bot's current role equals the proposed text
  (`roleApplied`, derived in the renderer; plus local state right after the click), so a reload agrees without a write. Consequences:
  the proposal stops being offered as soon as the text is in place, whoever put it there; Discard is local (a reload shows the
  buttons again) — and only the newest proposal of a chat shows buttons, so an old one never puts an outdated text back.
- The empty chat's "Say hello" block is not shown while the bot is busy and nothing has arrived (a new bot's greeting is on its way).
