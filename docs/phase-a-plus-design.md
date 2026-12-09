# Phase A+ — Deepening Everyday Personal Value

**Status:** Approved (2026-12-07 via `/grill-me` Q1–Q7: `"ok chốt triển khai đi"`) — **Shipped (2026-12-07)** (`#211` docs, `#212` Slice 1, `#213` Slice 2, `#214` Slice 3, `#215` Slice 4).

## Problem

Pot already has strong personal-assistant plumbing (15 tools, routines, durable jobs, memory with `until`, skills, group chats, Library, Web Push, Telegram, Pot UI v5), but everyday personal users hit sharp rough edges in daily use:

1. **Noisy & unformatted routines.** A routine configured with `notify: "silent"` still leaks into chat, Desk, Push, and Telegram because `resultEntry()` in `src/core/jobs.ts` omits `model` without stamping `silent`/`routineNotify` on `pibot.job-result` `entry.data`. Routine `JobCard` summaries render as raw plain text hard-sliced at 1,500 chars (`web/src/Jobs.tsx`). Notifications fire 24/7 with no Quiet Hours. Routine rows hide `notify`, `skill`, and `prompt`, and have no Delete button in the UI.
2. **Read-only Memory & invisible Skills.** `Settings › <Bot> › Memory` (`MemorySection` in `web/src/Panels.tsx`, rendered inside `BotPage`) is read-only and hides `by`/`until`. Skills (`src/core/skills.ts`, `src/web/skills-api.ts`) have no web UI at all—users cannot browse, create, edit, delete, or customize bundled skills without editing files on disk.
3. **Frozen Group Chats.** Group chats (`src/core/rooms.ts`, `src/web/rooms-api.ts`) cannot be renamed and cannot add or remove members after creation, even though Pot UI v5 already specifies a 1-member Group Badge Frame (`docs/pot-ui-redesign.md`).
4. **Raw Library Files.** Clicking `.md` or `.csv`/`.tsv` files in `LibraryPanel` opens raw `text/plain` tabs, and users cannot delete old workspace files from the UI.

## Settled Decisions (2026-12-07, Q1–Q7)

- **Q1 — Scope & Brutal Cuts (0 new tools, staying at 15/15):** Ship only the 4 slices below. Explicitly **CUT** from Phase A+:
  - Autonomous commitment extraction into approval cards
  - ML interrupt-budget
  - JSON Declarative Report/Tracker DSL
  - Memory Profile/Journal split (`BotJournalDoc`)
  - Parallel group replies
  - `@name` in 1:1 chats
- **Q2 — Slice 1 Quiet Hours:** **OFF by default.** Owner enables it in `Settings › General › On your phone` (suggested preset `22:00–07:00` in owner timezone). When enabled, Quiet Hours defers **all** Web Push and Telegram notifications (including approval cards) until quiet-hours end; approval cards remain immediately visible in `Needs you`.
- **Q3 — Slice 1 Routine Markdown & Cap:** Render routine `JobCard` summaries (`web/src/Jobs.tsx`) with the existing CSP-safe `<Markdown>` component. Raise the display summary cap from `1,500` → **`4,000` chars** cut cleanly at a line/paragraph boundary (so Markdown tables, lists, and code fences do not tear mid-line). Keep the `<untrusted-job-result>` model context cap at **`1,500` chars** (`src/core/jobs.ts`), and keep `Desk` short 1-line previews unchanged.
- **Q4 — Slice 2a Memory CRUD:** Full CRUD directly in `Settings › <Bot> › Memory` (`MemorySection`) (`Add` / `Edit` text + optional `until` expiry / `Delete`) for both bot-scoped and shared notes, preserving `cleanText`, `looksLikeSecret`, `MAX_NOTES`, `MAX_LIST_BYTES`, and `ensureSweep`.
- **Q5 — Slice 2b Skills UI:** Dedicated **`Settings › Skills`** page (`Shared` / per-bot / `Bundled (read-only)`), supporting View / Create / Edit / Delete / Duplicate-from-bundled + a direct jump link from `RoutineRow` when `routine.skill` is set. Keep `BotPage` clean; **no** enable/disable toggle (preserves `bot > shared > bundled` precedence).
- **Q6 — Slice 3 Group Chat Lifecycle:** `PATCH /api/rooms/:id` for rename + add/remove members (UI in sidebar `⋯` menu + `RoomInfoPane`). On add: set `room.seen[newSlug] = latestLogEntryId` (join-forward only; new member does not replay old history) and append `"<Name> joined this chat"`. On remove: enforce **minimum 1 active member** (matching Pot UI v5 `1`-member Group Badge Frame; deleting a bot globally still transitions a room to `readOnly`), preserve `room.convs[slug]` for historical approval cards, delete `room.seen[slug]`, cancel pending cards + drop grants, and append `"<Name> left this chat"`.
- **Q7 — Slice 4 Library Viewer + Delete:** Lazy `LibraryDocModal` (`React.lazy`, 0 B first-load JS) for `.md`/`.markdown` (`<Markdown>`) and `.csv`/`.tsv` (pure RFC-4180 parser + sortable/searchable React table + Download, ≤ 512 KB preview cap; strictly keep `.html`/`.svg` blocked via `ALWAYS_ATTACHMENT`). Add `DELETE /api/bots/:slug/library/file?path=...` + confirm dialog in `LibraryPanel` (regular files inside `/workspace/<slug>` only; refuse symlinks, path traversal, and directories).

## Architecture by Slice

### Slice 1 — Routines, Quiet Hours & Silent Fix (`feat/phase-a-plus-s1-routines`)
- **Silent routine fix:** Stamp `silent: true` / `routineNotify` onto `pibot.job-result` `entry.data` in `src/core/jobs.ts`. Skip silent routine entries in `src/web/dto.ts` and `src/core/notify.ts` (`routineEntryArrived`), and exclude `job.routineNotify === "silent"` jobs in `src/web/desk-api.ts`.
- **Markdown routine `JobCard` & line-boundary cap:** Add `clipAtLineBoundary(text, 4000)` in `src/core/jobs.ts` for display `summary`, keeping `<untrusted-job-result>` model injection capped at `1,500` chars. Render `shown` in `web/src/Jobs.tsx` via existing safe `<Markdown>` (no `innerHTML` or inline `style={}`).
- **Quiet Hours:** Add optional `quietHours?: { enabled: boolean; start: string; end: string }` to `OwnerDoc` (`src/core/routine-store.ts`), validate `HH:MM` in owner settings API (`src/web/api.ts`), and expose toggle + start/end inputs in `Settings › General › On your phone` (`web/src/SettingsPages.tsx`, EN + VI). Wire into `src/core/notify-policy.ts` using `src/core/schedule.ts` wall-clock timezone helpers (handling midnight wrap e.g. `22:00–07:00` and DST transitions) so both `"reply"` and `"approval"` external pings defer until quiet-hours end.
- **Routine card upgrades:** Extend `routineDto` (`src/web/api.ts`) with `skill`, `notify`, and `prompt`; add `DELETE /api/bots/:slug/routines/:id`; update `web/src/Routines.tsx` with `notify`/`skill` badges, collapsible `Instructions` fold, and confirmed `Delete` button (EN + VI).

### Slice 2 — Memory CRUD & Skills UI (`feat/phase-a-plus-s2-memory-skills`)
- **Memory CRUD:** Expose `by` and `until` on `GET /api/memory`; add `POST /api/memory/notes`, `PATCH /api/memory/notes/:scope/:id`, and `DELETE /api/memory/notes/:scope/:id` reusing `Memory` validation (`cleanText`, `looksLikeSecret`, `MAX_NOTES`, `MAX_LIST_BYTES`, `parseUntil`, `ensureSweep`). Upgrade `MemorySection` (`web/src/Panels.tsx`) with Add/Edit/Delete controls and `until`/`by` metadata (EN + VI).
- **Skills UI:** Add `GET /api/skills/:scope/:name`, `PUT /api/skills/:scope/:name`, and `DELETE /api/skills/:scope/:name` in `src/web/skills-api.ts` and `src/web/app.ts`, enforcing `assertSafeSkillName`, `assertNotBundledName`, symlink containment, atomic writes, and refusing writes/deletes on bundled skills. Add lazy `SkillsPage.tsx` under `Settings › Skills` (`web/src/Settings.tsx`, `web/src/settings.ts`) with Shared / per-bot / Bundled (read-only) views, View/Create/Edit/Delete/Duplicate-from-bundled, and a jump link from `RoutineRow` (`web/src/Routines.tsx`) when `routine.skill` is set (EN + VI).

### Slice 3 — Group Chat Lifecycle (`feat/phase-a-plus-s3-groups`)
- **Backend:** Add `Rooms.update(roomId, { title?, addMembers?, removeMembers? })` in `src/core/rooms.ts` and `PATCH /api/rooms/:id` in `src/web/rooms-api.ts` / `src/web/app.ts`. Enforce `title <= ROOM_TITLE_MAX`, total active members `<= MAX_MEMBERS (6)`, and minimum `1` active member on removal. On add: `room.seen[newSlug] = latestLogEntryId`, append `"<Name> joined this chat"`. On remove: retain `room.convs[slug]`, delete `room.seen[slug]`, cancel pending approval cards + drop grants, append `"<Name> left this chat"`.
- **UI:** Wire Rename (sidebar `⋯` menu + `RoomInfoPane`) and Add/Remove members (Remove disabled/hidden when 1 active member remains) in `web/src/InfoPane.tsx` and `web/src/Sidebar.tsx` (EN + VI).

### Slice 4 — Library Viewer & File Delete (`feat/phase-a-plus-s4-library`)
- **Backend:** Add `DELETE /api/bots/:slug/library/file?path=<rel>` in `src/web/library-api.ts` and `src/web/app.ts`, enforcing `/workspace/<slug>` containment, `lstatSync`/`realpathSync` symlink checks, regular-file-only deletion, and cleaning any matching pin on `BotDoc` (`pins` via `setBotPin(..., false)`). Preserve `ALWAYS_ATTACHMENT` on `.html`/`.svg`.
- **UI:** Add lazy `web/src/LibraryDocModal.tsx` (`React.lazy`, 0 B first-load JS) for `.md`/`.markdown` (`<Markdown>`) and `.csv`/`.tsv` (pure RFC-4180 parser + sortable/searchable React `<table>` + Download), capped at 512 KB preview size. Add confirmed Delete action in `LibraryPanel` (`web/src/InfoPane.tsx`, EN + VI).

## Security, Durability & Budget Invariants

- **Tools:** 0 new tools (stays at 15/15, pinned by `test/tools.test.ts`).
- **Durability:** Every new mutation (`quietHours`, memory CRUD, room updates, routine delete) persists in durable docs/files and includes restart tests.
- **Trust boundaries:** Skill names, paths, memory text (`looksLikeSecret`), `HH:MM` strings, room titles/members, and library delete paths are validated server-side; symlinks out of skill/workspace roots are refused; `.html`/`.svg` remain attachment-only; `<Markdown>` never injects raw HTML or inline styles.
- **UI budget & CSP:** First-load JS gzip stays `<= 213,858 B` (current build `~199,292 B`; `scripts/ui-budget.ts` baseline `194,416 B`), `app.css` stays `<= 43,823 B`; all new heavy views live in lazy chunks (`Settings`, `InfoPane`, `LibraryDocModal`). Zero `style={}` or `innerHTML`.
- **i18n:** 100% EN + VI coverage across all new UI strings.

## Verification & Rollout

- Each code slice ships as an independent PR verified by: `npm run check`, `npm run build:ui`, `node scripts/ui-budget.ts`, bounded full `npm test` (including unit, security, restart, and an automated headless Chrome DOM/API test in `test/web/`), independent reviewer audit on the exact head, green CI, and non-destructive real-browser E2E QA in Light 1280px, Dark 1280px, and Mobile 390px.
