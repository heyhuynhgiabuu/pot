# Memory profile and journal design (P1-8)

Status: **deferred** (22/11/2026, after advisor review). Not built. Reasons: P1-9 (search old messages) answers "what did we decide last week?" from the real transcript; routines cannot write memory (`src/core/jobs.ts`), so the routine-failure example cannot happen; a hidden journal the owner cannot see or clear, a user-scope journal, FIFO pruning and unframed search output are each unsafe or unneeded. Revisit only if, after P1-9, real bots hit the 50-note profile cap with valid standing facts or cannot find past decisions. If built then: bot scope only, explicit actions instead of a `kind` default, untrusted-data framing on read, fix the job remove guard for `jb*` ids.

Original status: design only (no code changes). Implements the second half of `pi-bot-build-plan.md` §3b (line 282) and §6 (line 475), respecting `PLAN.md` line 5 ("Memory profile/log UI stays deferred" and the 14 KiB section budget).

---

## 1. Current state (code evidence)

- **Documents (`src/core/memory.ts:25-26, 51-67`):** Two `defineDoc` documents store `MemoryDocValue` (`{ notes: MemoryNote[]; next: number }`), where `MemoryNote` is `{ id: string; text: string; at: number; task?: number; by?: string }`.
  - `BotMemoryDoc` (`kind: "pibot.memory"`, `version: 1`, `scope: "conversation"`, `history: "latest"`, `fork: "current"`): per-bot notes (`b1`, `b2`, ...). `memoryOwner` (`src/core/memory.ts:280-285`) resolves any bound conversation (rooms, forks) to the bot's own conversation.
  - `UserMemoryDoc` (`kind: "pibot.user"`, `version: 1`, `scope: "session"`): shared user facts (`u1`, `u2`, ...).
- **Budgets (`src/core/memory.ts:28-37`):** `MAX_NOTES = 50` per scope, `MAX_NOTE_CHARS = 500`, `MAX_LIST_BYTES = 4000` per scope for base lines (`- [id] text`), `MAX_NOTE_EXTRA_BYTES = 56` (`(YYYY-MM-DD, saved by <32-char slug>) `), and `MAX_SECTION_BYTES = 14 * 1024` (14 KiB) for the whole `memory` prompt section.
- **Prompt rendering (`src/core/memory.ts:112-128, 290-297`):** `renderMemory` injects every note from both lists into the cached `memory` section with its UTC save date and saving bot slug (`- [b1] (2026-11-20, saved by pi) ...`). `listLines` (`src/core/memory.ts:100-106`) keeps the newest-fitting suffix if a list ever exceeds `MAX_LIST_BYTES`.
- **Tool (`src/core/memory.ts:176-272`):** One `memory` tool with `action: "add" | "remove"`, `replay: "safe"` (deduped via `task` id in `api.commit`), `cleanText` normalization, and `looksLikeSecret` blocking (`src/core/secret-guard.ts`).
- **Prompt rules:**
  - `LEAD_TEXT` (`src/core/lead.ts:24-27, 130-134`, byte-identical to `docs/prompts/lead-bot.md:64-67, 163-168`) carries the conflict rule (bot memory wins for how to work; later date wins for user facts across both lists) and the `Memory` paragraph (`user` vs `bot` scope).
  - `CARD_RULE` (`src/core/cards.ts:218`) carries the informal-Vietnamese `bot` scope rule and the same conflict rule for non-lead bots.
  - `MEMORY_TOOL_DESCRIPTION` (`src/core/memory.ts:240-252`) and the `renderMemory` header (`src/core/memory.ts:118-122`) carry the writing rules (grounding, one fact one place, no secrets/one-offs).
- **Other callers:**
  - `src/core/jobs.ts:949-966`: `beforeTool` blocks memory edits in routine/delegated jobs, restricts user jobs to `bot` scope, and already allows `args.action === "read" || args.action === "list"`.
  - `src/core/share.ts:139-146` and `src/core/bot-template.ts:34, 275-291`: export/import `BotMemoryDoc.notes` (up to 50) as `{ text }[]`, filtering secrets.
  - `src/web/api.ts:838-859`: `GET /api/memory` returns `{ user, bots }` (`{ id, text, at }`); `POST /api/memory` calls `importUserNotes`.
- **UI:**
  - `web/src/Panels.tsx:61-102`: `MemorySection` in bot Settings renders read-only flat lists (`What <bot> remembers`, `Shared by all bots`, and collapsible details for other bots).
  - `web/src/ImportMemory.tsx:14-141`: two-step `Import Memory` modal in General Settings.
  - `web/src/turns.ts:345-359, 558-564`: renders `memory` add/remove as `Remembered: ...` / `Forgot a note`, and already has a `memory_list` category (`Checking notes…` / `Checked notes`).
- **Tests:** `test/memory.test.ts` (rendering, 14 KiB budget, `add`/`remove`, replay safety, restart durability, secret guard, `importUserNotes`, tool description phrases), `test/lead.test.ts:231` (`LEAD_TEXT` byte-identical to `docs/prompts/lead-bot.md`), `test/cards.test.ts` (`CARD_RULE`).

---

## 2. User-visible problem (non-technical owner)

**Honest assessment:** On day one, when an owner has 10–20 saved facts ("call me anh", "reply in Vietnamese", "I live in Hanoi"), splitting memory into a profile and a journal adds **little value yet**.

It starts hurting after a few weeks of real use:
1. Bots save dated events, decisions, and routine outcomes ("on 20/11 user decided to pause supplier X", "18/11 morning brief failed because Gmail disconnected") into the same 50-note / 4,000-byte bucket as standing preferences.
2. Once the bucket fills up, `memory add` rejects new notes (`the bot list is full (50 notes)`), or old preferences get pushed out if the bot deletes the wrong note — so the bot forgets how the user likes to be addressed or wastes prompt tokens on stale events from weeks ago.

**Smallest useful slice:**
- Keep **Profile** as the small standing list always shown in the prompt (name, language, timezone, tone, how they like answers).
- Move dated events and decisions into a **Journal** that is **not** injected into every prompt, and let the bot look up old journal entries on demand via `memory` (`list` / `search`).
- **No UI changes** and no technical words like "Profile" or "Journal" in Settings. The owner just notices that bots stop hitting the 50-note wall for preferences and can still answer "what did we decide last week?".

---

## 3. Proposed design

### 3.1 Data shape and backward-compatible migration

Keep `BotMemoryDoc` (`pibot.memory`, `version: 1`) and `UserMemoryDoc` (`pibot.user`, `version: 1`) **unchanged**. All existing `b<n>` and `u<n>` notes remain Profile notes with **zero migration** and zero impact on `share.ts`, `bot-template.ts`, `importUserNotes`, or `GET /api/memory`.

Add two new `version: 1` documents in `src/core/memory.ts` using the same `MemoryNote` shape (`{ id, text, at, task?, by? }`) and `checkpointWhen` (every 20 deltas):
- `BotJournalDoc` (`kind: "pibot.journal"`, `scope: "conversation"`, `history: "latest"`, `fork: "current"`): per-bot dated events and decisions, ids `jb1`, `jb2`, ...
- `UserJournalDoc` (`kind: "pibot.user-journal"`, `scope: "session"`): shared dated events and decisions, ids `ju1`, `ju2`, ...

Bounds for journal docs:
- Same `MAX_NOTE_CHARS = 500`, `cleanText`, and `looksLikeSecret` guard.
- `MAX_JOURNAL_ENTRIES = 500` per doc (no `MAX_LIST_BYTES` prompt cap, since journal entries are not injected into the prompt). When adding an entry past 500, drop the oldest entry FIFO so a non-technical owner never hits a "journal full" error.

### 3.2 Tool API changes

Extend the existing `memory` tool (`src/core/memory.ts:254-272`) — **no new tool**:
- `action`: `"add" | "remove" | "list" | "search"`
- `kind`: optional `"profile" | "journal"` (for `add`, default `"profile"` so existing callers and tests behave identically).
- `scope`: `"bot" | "user"` (required for `add`; optional filter for `list`/`search`, default both).
- `text`: note text (for `add`).
- `id`: note id (for `remove` — routes by prefix: `jb*` → `BotJournalDoc`, `ju*` → `UserJournalDoc`, `b*`/`u*` → profile docs).
- `query`: substring/keyword query (for `search`).
- `from`, `to`: optional `YYYY-MM-DD` UTC date bounds (inclusive, for `list` and `search`).
- `limit`: optional max results (default `20`, max `50`, newest first).

Update `src/core/jobs.ts:953` to allow `args.action === "search"` alongside `"read"` and `"list"` so routine and delegated jobs can read journal history without being able to write memory.

### 3.3 Prompt section and 14 KiB budget

- `renderMemory` continues to render **only Profile notes** (`BotMemoryDoc` + `UserMemoryDoc`), preserving the exact `MAX_LIST_BYTES = 4000` per list, `MAX_NOTE_EXTRA_BYTES = 56`, and `MAX_SECTION_BYTES = 14 * 1024` (14 KiB) budget (`test/memory.test.ts:69-95` stays valid).
- Journal entries are **not** rendered into the `memory` section. Instead, the static `renderMemory` header adds one short line telling the bot that dated events/decisions live in the journal and can be recalled with `memory` `list` or `search`. Because that line is static, prompt caching is unaffected.

### 3.4 Recalling old journal entries

- `memory` `list` reads `BotJournalDoc` and/or `UserJournalDoc` via `api.snapshot` (read-only, no commit), filters by `from`/`to` UTC day (`new Date(note.at).toISOString().slice(0, 10)`), sorts newest first, and returns up to `limit` lines formatted identically to prompt lines: `- [jb12] (2026-11-20, saved by pi) ...`.
- `memory` `search` does the same, filtering by case-insensitive substring match on `note.text` (all whitespace-separated terms in `query` must appear). Returns `"No matching journal entries."` when empty.

### 3.5 UI changes

**None in this PR** (`PLAN.md:5`: "Memory profile/log UI stays deferred").
- `Settings → Memory` (`web/src/Panels.tsx`) continues to show standing Profile notes only, with no technical labels.
- `web/src/turns.ts` maps `memory` `list` and `search` to the existing `"memory_list"` step category (`Checking notes…` / `Checked notes`).

### 3.6 Prompt rules (`LEAD_TEXT`, `CARD_RULE`, `MEMORY_TOOL_DESCRIPTION`)

- **`MEMORY_TOOL_DESCRIPTION` and `renderMemory` header (`src/core/memory.ts`):** Document `kind: "profile"` (default: standing facts & preferences, always in prompt) vs `kind: "journal"` (dated events, decisions, failures; not in prompt, recalled via `list`/`search`).
- **`LEAD_TEXT` (`src/core/lead.ts:130-134`) and `docs/prompts/lead-bot.md:163-168`:** Update the `Memory` paragraph in **both** files (must remain byte-identical for `test/lead.test.ts:231`) to say: save standing preferences and facts as `profile` (always shown), save dated events and decisions as `journal`, and use `memory` `list`/`search` to check past events when needed. Keep the conflict rule in `Who you work for` unchanged.
- **`CARD_RULE` (`src/core/cards.ts:218`):** Add one sentence in `Addressing the user` (or right after it) giving non-lead bots the same `profile` vs `journal` rule and `list`/`search` recall hint.

---

## 4. Alternatives rejected

1. **Add a separate `journal` tool:** Rejected. `AGENTS.md` requires owner approval for new tools, and `memory` already owns `scope`, `replay: "safe"`, secret filtering, and `jobs.ts` read-only gating.
2. **Store `kind: "profile" | "journal"` inside `BotMemoryDoc` / `UserMemoryDoc`:** Rejected. Mixing them would leak journal events into `Settings → Memory` and bot template exports (`share.ts`), and would bloat snapshots read on every prompt render.
3. **Embeddings / vector search or LLM summarization for journal:** Rejected. Over-engineered for ≤500 short one-line notes; deterministic date-range + keyword filtering needs zero dependencies and works offline in `node:test`.
4. **Show a "Profile / Journal" split in Settings UI now:** Rejected. Violates `PLAN.md:5` and adds technical concepts to a non-technical UI.

---

## 5. Implementation steps (one PR) and test list

1. **`src/core/memory.ts`:** Add `BotJournalDoc`, `UserJournalDoc`, `MAX_JOURNAL_ENTRIES = 500`, `kind` on `addNote`, `jb*`/`ju*` handling in `removeNote`, read-only `listJournal`/`searchJournal` handlers, and updated `MEMORY_TOOL_DESCRIPTION` + `renderMemory` header.
2. **`src/core/jobs.ts`:** Update line 953 to allow `args.action === "search"` in read-only job calls.
3. **`src/core/lead.ts` & `docs/prompts/lead-bot.md`:** Update the `Memory` paragraph identically in both files.
4. **`src/core/cards.ts`:** Add the concise `profile` vs `journal` + `list`/`search` sentence to `CARD_RULE`.
5. **`web/src/turns.ts`:** Map `memory` with `action: "list" | "search"` to category `"memory_list"`.

**Tests:**
- `test/memory.test.ts`:
  - `add` with `kind: "journal"` (both `bot` and `user` scopes) writes `jb*`/`ju*` to journal docs, does not enter `renderMemory`, and stays within `MAX_SECTION_BYTES` (14 KiB).
  - `add` with omitted `kind` defaults to `"profile"` (backward compatibility).
  - Journal FIFO pruning at `MAX_JOURNAL_ENTRIES + 1`, replay safety (`task` dedupe), restart durability, and secret blocking.
  - `remove` deletes `jb*`/`ju*` by id.
  - `list` and `search` filter by `scope`, `from`/`to` UTC date, `query`, and `limit`, newest first.
- `test/jobs.test.ts`: Routine/delegated jobs can call `memory` `list` and `search`, and are still blocked from `add`/`remove` on both profile and journal.
- `test/lead.test.ts` & `test/cards.test.ts`: Existing `LEAD_TEXT === docs/prompts/lead-bot.md` byte-identity check passes; pin the new `profile`/`journal` phrases.
- `test/web/turns.test.ts`: `memory` `list`/`search` maps to `memory_list` (`Checked notes`).

---

## 6. Open questions

1. **Journal scope:** Should `journal` support both `bot` and `user` scopes (`BotJournalDoc` + `UserJournalDoc`), or `bot` scope only? (Design proposes both for symmetry with `scope: "bot" | "user"`.)
2. **Recent journal tail in prompt:** Should the prompt include 0 journal entries (relying on `list`/`search` as proposed) or a small tail (e.g. last 5 entries, which would require raising `MAX_SECTION_BYTES` from 14 KiB to 16 KiB)?
3. **FIFO pruning vs rejection:** When a journal reaches 500 entries, should `add` silently drop the oldest entry FIFO (proposed, zero-maintenance for non-technical owners) or reject like profile does?
