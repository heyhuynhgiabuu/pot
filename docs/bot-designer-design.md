# P1-3: Bot Designer Design

Design for plan item P1-3 (`pi-bot-build-plan.md:394-400`): letting the primary bot interview the user (P0-1 loop), draft a new specialist bot (name, role, connectors, skills, routines), and create it only after the user approves an approval card.


## v1 scope (this is what shipped; where it differs from the sections below, this wins)

The advisor's review cut the first version down. `propose_bot` takes only `name` and `role`.

**In v1**
- One tool, `propose_bot { name, role }`, on the lead bot only, only in its own 1:1 chat, only while it answers a message the user typed. A routine run, a job child, a room, a teammate's `ask_bot` message and a job wake are all refused (a refusal is an error the model sees; no card is raised). The check is in `src/core/bot-designer.ts` and reads the conversation's own inputs, not the model's words.
- One pending bot card at a time. It never expires in the 1:1 chat. A user message cancels it, like any card.
- The card (`kind: "bot"`) shows "Make a new bot: <name>?", the full role (scrollable), one plain line on what the bot can do on its own, and what it can see. Buttons "Make bot" / "Not now". It shows no slug, hash or JSON.
- On Allow: `createBot(..., { allowHosts: [], computer: "ask" })`, so no website of its own and Computer asks every time, as for a template import. No egress grant is written for this card kind.

**Out of v1**: skills, routines, connectors, a first message to the new bot (the lead bot tells the user to open the new bot, which offers to save the skill and set up the routine there), and hiding the tool per conversation.

**Corrections from the review**
- The check "name is free and fewer than `MAX_BOTS` (20) bots" runs again inside the decide commit, before the card changes state. If it fails the card stays pending and the API answers a plain 409.
- Bot decides are serialized with a promise chain. Two decides at once make one bot, and both answer 200.
- `createdSlug` is written on the proposal doc in the commit that makes the bot. At startup, an allowed Make bot card is recovered if `grantWritten` is already set or its proposal records a `createdSlug` that still resolves to an existing bot. Startup admits the confirmation with request ID `approve:<id>` and sets `grantWritten` in the same commit, without making another bot or adding a duplicate confirmation. A crash after the Allow decision commits but before the bot is created still leaves an allowed card with no bot; startup does not make it, and only replaying Allow through the API recovers that case.
- The slug is derived at Allow time. A leftover workspace or disk file at that slug (`LeftoverFilesError`) moves on to the next suffix.
- The `argsHash` is the sha256 of `{name, role}`. A stored proposal that no longer matches is refused.
- A swap of the lead bot while the card waits does not matter: Allow still makes the bot.
- `propose_bot` is added to `BLOCKED_IN_ROUTINE_RUN` and is not in the routine floor list in `jobs.ts`.
- The old line "(you cannot create bots)" in the lead prompt is replaced (see `docs/prompts/lead-bot.md`, v5).

---

## 1. Current State

### Bot creation
- **UI**: The sidebar "+" button (`web/src/Sidebar.tsx:954-962`) opens `NewBotDialog` (`web/src/NewBot.tsx:22`), which submits `POST /api/bots` (`src/web/app.ts:285`). There is also a "Create from a file..." link (`web/src/NewBot.tsx:10`) that opens `TemplateImport` (`web/src/TemplateDetails.tsx:339`) and submits `POST /api/templates/import` (`src/web/app.ts:535`).
- **API & core**:
  - `createBotApi` (`src/web/api.ts:261-311`) validates `slug`, `name`, `role`, `avatar` and calls `createBot` (`src/core/bots.ts:751-893`).
  - `createBot` derives a free slug via `freeSlug(harness, slugFromName(name))` (`src/core/bots.ts:724,738,793`), enforces unique shown names via `BotNameTakenError` (`src/core/bots.ts:511-519,1467`), creates the conversation in one SQLite commit, registers `BotDoc`, inherits the owner's default model or primary bot's model, and runs an optional `seed(tx, conversationId)` callback (`src/core/bots.ts:771,861`) inside the creating commit.
  - There is **no bot-count limit** in `createBot` or `createBotApi` today.
- **Templates**:
  - `src/core/bot-template.ts:66` defines `BotTemplate` (`name`, `description`, `instructions`, `avatar`, `memories`, `permissions`), and `src/core/share-template.ts` builds a template from a bot. Neither carries `skills` or `routines` yet (deferred to P1-10).
  - `importTemplateApi` (`src/web/template-api.ts:148`) clamps permissions via `tightenTemplate` (`src/core/template-tighten.ts`), calls `createBot` with `allowHosts: []`, `computer: "ask"`, and `seed`, then installs connectors via `applyBotConnectors` (`src/web/connectors-api.ts:350`, which wraps `setBotConnectors` at `src/core/bots.ts:1107`).
  - **No templates gallery** exists in `web/src/` or `src/web/app.ts`.

### Approval cards (precedent: `skill`)
- `ApprovalKind` (`src/core/approval-store.ts:38`) is `"egress" | "tool" | "computer" | "skill" | "web" | "login"`.
- `createApprovals` (`src/core/approvals.ts:349`) manages `ApprovalDoc` + `APPROVAL_ENTRY_KIND` (`src/core/approval-store.ts:19`).
- Closest precedent is `skill` (`src/core/skills.ts` + `src/core/approvals.ts`):
  1. The `skill` tool with `action: "propose"` (`src/core/skills.ts:491-565`) checks `!isRoutineRun`, validates the skill name/markdown, calls `approvals.raiseSkill` (`src/core/approvals.ts:857`), and writes `SkillProposalDoc` (`src/core/skills.ts:107`).
  2. `POST /api/bots/:slug/approvals/:id` (`src/web/app.ts:787`, `src/web/approvals-api.ts:165`) calls `bot.approvals.decide` (`src/core/approvals.ts:1052`).
  3. `decide` transitions `pending`/`expired` to `allowed`/`denied` in one commit, appends `APPROVAL_DECISION_ENTRY_KIND`, and is idempotent on replay via `decidable(doc.status)` (`src/core/approvals.ts:112`) and `grantWritten` (`src/core/approvals.ts:1103`).
  4. For `kind: "skill"`, `decide` invokes `skillAllowedHandler` (`src/core/approvals.ts:1115`, registered via `onAllowSkill` at `src/core/approvals.ts:1049` and `src/core/skills.ts:582`), verifies `argsHash`, calls `writeSkillFile` (`src/core/skills.ts:351`), and commits `grantWritten = true` (`src/core/approvals.ts:1127`).
  5. UI renders `kind === "skill"` in `web/src/ApprovalCard.tsx:232-241`, `web/src/approvals.ts:50-51`, and `web/src/NeedsYouCard.tsx:199`.

### Tool scoping & cross-bot creation
- All extensions install tools globally into `registry` (`src/core/harness.ts:294`). `test/tools.test.ts:34-50,118-136` asserts both primary and non-primary bots receive the same 15 `EXPECTED_TOOLS`.
- Per-conversation hiding uses `tools: { remove: [...] }` via `configure(tx, conversationId, ...)` (e.g., `hideStageTemplate` in `src/core/share-store.ts:97-99`, `blocked` in `src/core/jobs.ts:1141`, and `setBotConnectors` in `src/core/bots.ts:1096`).
- Routine runs block tools via `BLOCKED_IN_ROUTINE_RUN` (`src/core/routines.ts:1748`).
- Cross-bot creation primitives already exist:
  - `writeSkillFile(dataDir, "bot", slug, ...)` (`src/core/skills.ts:351`) writes a skill for any bot `slug`.
  - `routines.ops.create(tx, targetConversationId, params, now, createdBy)` (`src/core/routines.ts:1419`) creates a routine on any `conversationId` inside `tx` (usable inside `createBot`'s `seed` callback).
  - `setBotConnectors(bot, slug, records)` (`src/core/bots.ts:1107`) installs connectors for any bot `slug`.
- `LEAD_TEXT` (`src/core/lead.ts:53-54`) and `docs/prompts/lead-bot.md:94-95` currently state `"(you cannot create bots)"`, kept byte-identical by `test/lead.test.ts:230-235`.

---

## 2. User Flow (Plain Words)

1. The owner talks to their main bot (Pi Bot) about an ongoing job or helper they want — for example, "I want a bot that watches my support inbox every morning and summarizes urgent tickets."
2. Pi Bot runs the P0-1 interview loop: asks what good looks like, walks through the steps, restates the plan in plain words, and asks one clarifying question at a time (using choice buttons where helpful).
3. Once they agree, Pi Bot prepares a draft bot and submits it. An approval card appears in the chat (and in **Needs you**) titled **"Create bot Support Triage?"**, showing in plain words:
   - What the bot will do (its role),
   - Which apps it will have access to (always starting in ask-first mode),
   - Any starter skills or scheduled routines included.
4. The owner clicks **Allow** (or **Deny**).
5. On **Allow**, the new bot is created immediately, appears in the sidebar, and Pi Bot confirms it is ready (offering a connect card if any chosen app still needs to be signed into). No slugs, JSON, permissions flags, or technical terms are shown.

---

## 3. Design

### 3.1 Primary bot capability vs. template
**Decision: Capability of the primary bot.**

- **Why not a template?** No templates gallery exists today, so a "Bot Designer" template would require the owner to manually find/import a file and switch to a separate bot. It would also duplicate the P0-1 interview loop that `LEAD_TEXT` (`src/core/lead.ts`) already runs.
- **Why primary bot capability?** The primary bot is already the owner's front door (`LEAD_TEXT`), already knows the team (`team` section) and available apps (`[Connectors: ...]`), and already runs the goal/process/restate/interview loop. Adding `propose_bot` to the primary bot requires zero new UI navigation and lets the owner go straight from describing a problem to approving a new specialist bot.
- **Prompt update**: In `src/core/lead.ts` and `docs/prompts/lead-bot.md`, replace `"(you cannot create bots)"` with guidance that when no existing bot fits and a dedicated specialist makes sense, the primary bot can interview the user and call `propose_bot` — which only creates the bot after the user approves the card. Keep `"you cannot create bots"` out of non-primary bots (they do not receive `LEAD_TEXT` or `propose_bot`).

### 3.2 Tool: `propose_bot`
- **Name**: `propose_bot` (signals proposal-only; never creates directly).
- **Arguments**:
  - `name`: string (trimmed, 1–120 chars; must not match an existing bot's shown name).
  - `role`: string (trimmed, 1–`BOT_ROLE_MAX` chars; plain-language instructions for the new bot).
  - `connectors`: optional array (max 20) of `{ server: string }` (catalog server IDs from `[Connectors: ...]`; all tools on each server are clamped to `"write"` = ask each time).
  - `skills`: optional array (max 3) of `{ name: string, description: string, body: string }`.
  - `routines`: optional array (max 3) of `{ name: string, schedule: ScheduleInput, prompt: string, skill?: string }`.
- **Validation** (at tool boundary, returning `isError: true` on failure):
  - Caller guard: must be the primary bot (`bot.slug === primarySlug`), in its 1:1 chat (`conversationId === bot.conversationId`), not a routine run (`!isRoutineRun`), and not a job child (`!JobMetaDoc`).
  - Bot-count limit: reject if registered bot count `>= MAX_BOTS` (20).
  - Name/role: non-empty, within `BOT_NAME_MAX` / `BOT_ROLE_MAX`, and not colliding with any existing bot's shown name (`shownName` case-insensitive check).
  - Connectors: every `server` must exist in `bot.connectors.servers()`.
  - Skills: validated with `assertSafeSkillName`, `assertNotBundledName`, and `formatSkillMarkdown` (`src/core/skills.ts`). Duplicate skill names in the same draft are rejected.
  - Routines: validated with `cleanName`, `cleanPrompt`, `parseSchedule` (`src/core/routines.ts`), and `MAX_ROUTINES`. If `skill` is set, it must match a skill in the draft's `skills` array or an existing shared/bundled skill.
  - Card caps: max `MAX_CARDS_PER_CALL` (5) pending `"bot"` cards; a pending `"bot"` card with the same normalized `name` and `argsHash` returns `duplicate`.

### 3.3 Approval card (`kind: "bot"`)
- Add `"bot"` to `ApprovalKind` in `src/core/approval-store.ts:38`.
- Store the full validated draft in `BotProposalDoc` (`defineDocFamily` keyed by approval id, parallel to `SkillProposalDoc` in `src/core/skills.ts:107`), with `argsHash` = SHA-256 of the canonical JSON of the validated draft.
- `Approval` fields:
  - `kind: "bot"`
  - `host: "new-bot"`
  - `method`: proposed `name`
  - `pathPreview`: short summary of `role`
  - `argsHash`: SHA-256 of canonical proposal
  - `body`: plain-text summary of role, connectors, skills, and routines for display/DTO.
- **DTO & UI** (`src/web/approvals-api.ts`, `web/src/approvals.ts`, `web/src/ApprovalCard.tsx`, `web/src/NeedsYouCard.tsx`):
  - Extend `ApprovalDto` with structured `botProposal?: { name, role, connectors, skills, routines }` (derived from `BotProposalDoc` or `Approval` fields, never from unvalidated model prose).
  - Card title: `Create bot <name>?`
  - Card rows (plain words): **Role**, **Apps** (names + "asks before each action", or "None"), **Skills** (names + descriptions, if any), **Schedules** (names + schedule summary, if any).
  - Actions: **Allow** / **Deny**.

### 3.4 What happens on approve
Inside `approvals.decide` (`src/core/approvals.ts:1052`), following the `kind: "skill"` pattern:
1. **Idempotent transition**: `decide` commits `status = "allowed"`, `decidedBy = "user"`, `decidedAt = now`, and `APPROVAL_DECISION_ENTRY_KIND`. Replays see `!decidable(doc.status)` and return unchanged.
2. **Integrity & pre-flight check** (when `after.status === "allowed" && !after.grantWritten`):
   - Load `BotProposalDoc` and verify its canonical SHA-256 equals `after.argsHash`.
   - Re-check `listBots(harness).length < MAX_BOTS` and name uniqueness (a bot may have been created or renamed while the card waited). If violated, throw a clear conflict error (409 in `approvals-api.ts`) without setting `grantWritten`.
   - Compute `slug = await freeSlug(harness, slugFromName(proposal.name))` at approval time so slug collisions are resolved automatically.
3. **Atomic core creation**:
   - Call `createBot(harness, { slug, name: proposal.name, role: proposal.role, dataDir, allowHosts: [], computer: "ask", seed })`.
   - Inside `seed(tx, conversationId)`, call `routines.ops.create(tx, conversationId, ...)` for each starter routine so the bot and its routines commit atomically in the same SQLite transaction.
4. **Post-commit side effects**:
   - Write each starter skill via `writeSkillFile(dataDir, "bot", created.slug, ...)` (`src/core/skills.ts:351`).
   - Install connectors via `setBotConnectors(bot, created.slug, records)` (`src/core/bots.ts:1107`) inside `bot.connectors.exclusive(...)`, with every tool on each server set to `"write"` (ask each time). A connector needing credentials keeps its record (reporting "needs credential"); a server removed while pending is skipped with a note rather than failing the already-committed bot.
5. **Mark complete**:
   - Commit `grantWritten = true` on `ApprovalDoc` (and `createdSlug` on `BotProposalDoc`). Any replay of `decide` sees `grantWritten === true` and returns immediately without creating a duplicate bot.
   - Submit a short confirmation message (`requestId: approve:${after.id}`) to the primary bot's conversation so it can tell the user the bot is ready (and show `connect:` cards if any connector needs credentials).

### 3.5 v1 scope
Include **bot + role + connectors (clamped to `"write"`) + starter skills + starter routines** in v1:
- All five are explicitly part of P1-3 (`pi-bot-build-plan.md:395`), and the existing `createBot(..., { seed })`, `writeSkillFile`, `routines.ops.create`, and `setBotConnectors` primitives already support them cleanly.
- Safe defaults in v1: `allowHosts: []` (no websites) and `computer: "ask"` (matching `importTemplateApi`), never widened by `propose_bot`.

---

## 4. Safety

- **Prompt injection from web content / untrusted data**:
  - `propose_bot` can never create a bot, skill, routine, or connector grant directly — it only raises a `pending` approval card.
  - Nothing is created until the owner reads the card (which shows the exact `role`, connectors, skills, and routines verified by `argsHash`) and clicks **Allow**.
  - New bots start with `allowHosts: []`, `computer: "ask"`, and all connector tools set to `"write"` (ask each time), so even an approved bot cannot exfiltrate data or run unapproved actions silently.
- **Bot-count limit**:
  - Introduce `MAX_BOTS = 20` in `src/core/bots.ts`, enforced in `propose_bot` and re-checked in `decide` on Allow, preventing runaway bot/VM creation.
  - `MAX_CARDS_PER_CALL` (5) caps pending `"bot"` cards at once.
- **Jobs, routines, and teammates cannot call it**:
  - **Tool visibility**: Remove `propose_bot` via `tools: { remove: [...] }` on all non-primary bot conversations (in `createBot` and updated in `setPrimaryBot` at `src/core/bots.ts:1676`), room conversations (`src/core/bots.ts:986`), and job child conversations (`src/core/jobs.ts:1141`).
  - **Runtime floor**: Add `"propose_bot"` to `BLOCKED_IN_ROUTINE_RUN` (`src/core/routines.ts:1748`) and `jobs.ts:1141`, and enforce `bot.slug === primarySlug && conversationId === bot.conversationId && !isRoutineRun && !JobMetaDoc` inside `propose_bot.execute()`.

---

## 5. Alternatives Rejected

1. **Dedicated "Bot Designer" template**: Rejected because there is no templates gallery, it forces extra steps (import template, switch bots), and it duplicates the P0-1 loop already in `LEAD_TEXT`.
2. **Using `?-card` blocks (like `apply-role:`)**: Rejected because `?-card` blocks (`src/core/cards.ts`) are parsed from free-form model prose and apply immediately on send without an approval gate or structured validation/hash verification.
3. **Reusing `BotTemplate` (`src/core/bot-template.ts`) as the tool schema**: Rejected for v1 because `BotTemplate` lacks `skills` and `routines` (P1-10) and includes `permissions` (`mode`, `allowHosts`, `computer`) that a bot-designer draft must not control.

---

## 6. One-PR Implementation Steps & Test List

### Implementation steps
1. **`src/core/approval-store.ts`**: Add `"bot"` to `ApprovalKind`.
2. **`src/core/approvals.ts`**: Add `raiseBot`, `onAllowBot`, and `after.kind === "bot"` handling in `decide` (with `grantWritten` idempotency and confirmation submission).
3. **`src/core/bots.ts`**: Export `MAX_BOTS = 20`; hide `propose_bot` on non-primary conversations in `createBot` and swap visibility in `setPrimaryBot`.
4. **`src/core/bot-designer.ts`**: New module defining `BotProposalDoc`, `propose_bot` tool, validation, `raiseBot` integration, and the `onAllowBot` handler (`createBot` + `seed` routines + `writeSkillFile` + `setBotConnectors`).
5. **`src/core/harness.ts`, `src/core/routines.ts`, `src/core/jobs.ts`**: Install `botDesigner` extension, add `"propose_bot"` to `BLOCKED_IN_ROUTINE_RUN` and job child `blocked` list.
6. **`src/core/lead.ts` & `docs/prompts/lead-bot.md`**: Update `"(you cannot create bots)"` to describe `propose_bot` + approval card (keeping both files byte-identical).
7. **`src/web/approvals-api.ts`, `web/src/approvals.ts`, `web/src/ApprovalCard.tsx`, `web/src/NeedsYouCard.tsx`**: Expose `botProposal` in `ApprovalDto` and render the plain-language `"bot"` approval card.
8. **`AGENTS.md`, `README.md`, `test/tools.test.ts`**: Update tool list documentation and primary-vs-non-primary tool assertions.

### Test list
- `test/bot-designer.test.ts`:
  - Primary bot 1:1 chat can call `propose_bot` -> creates `"bot"` approval card + `BotProposalDoc`.
  - Non-primary bot, routine run, job child, and room conversation cannot see or call `propose_bot`.
  - Allow creates bot (`allowHosts: []`, `computer: "ask"`), starter skills on disk, starter routines in SQLite, and connectors clamped to `"write"`.
  - Deny creates nothing.
  - Replay of `decide` is idempotent (`grantWritten = true` creates no duplicate bot).
  - Restart test: close and reopen harness over same SQLite file between `propose_bot` and `decide`.
  - Name collision, slug collision (`freeSlug` suffixing), `MAX_BOTS` limit, and `argsHash` mismatch refusal.
- `test/tools.test.ts`: Primary bot has `propose_bot`; non-primary bot does not.
- `test/lead.test.ts`: `LEAD_TEXT` remains byte-identical to `docs/prompts/lead-bot.md`.
- `test/web/` (approvals UI/API): `"bot"` card DTO and rendering.

---

## 7. Open Questions

1. **Bot-count limit scope**: Should `MAX_BOTS = 20` apply only to `propose_bot` / `decide`, or also to manual `createBotApi` and `importTemplateApi`?
2. **Name collision while pending**: If the user manually creates or renames a bot to the proposed name while a `"bot"` card is pending, should Allow fail with 409 (current proposal) or auto-append `" 2"`?
3. **Approval card connector UX**: When a proposed connector is not yet signed into in Vault, should the `"bot"` approval card still allow creating the bot (with a follow-up `connect:` card), or warn on the card itself?

