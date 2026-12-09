# Tool Model & Schema Redesign — design

Status: **done (2026-12-05, Slices 1–4 implemented and verified).** Completed **before** App Packs Tier 1 + Tier 2 (`docs/app-packs-and-extensions-design.md`) so the core harness contract (`pi-schema` bounds, `structuredOutputSchema`, contextual gating, and `routine.trigger.app`) is clean before new integrations land on top.

## 1. Core harness principle (`pi-*` foundation)

`pi-bot` is built on `@earendil-works/*` packages (`package.json:21-26`). Good tool design means letting each `pi-*` package own its exact responsibility so tools complement each other without depending on each other's internals:

| Package | Role in the harness | How it enables zero-coupling tools |
|---|---|---|
| `@earendil-works/pi-schema` | Input (`parameters`) and output (`structuredOutputSchema`) JSON Schema contracts | Tools communicate through strict typed JSON contracts (`int`, `pattern`, `enum`, bounds, coercion) rather than cross-module imports or ad-hoc prose parsing. |
| `@earendil-works/pi-durable` | Orchestration, isolation, and lifecycle (`Extension`, `Registry`, `configure()`, `beforeTool`, `ToolTask`, `park`/`signal`) | Every capability is an independent `Extension` toggled per conversation without busting prompt cache. Security gates, crash replay, and async waits live at the harness layer, not mixed into tool logic. |
| `@earendil-works/pi-codemode` | Zero-coupling glue layer (QuickJS WASM worker) | Bots compose `structuredOutput` from built-in tools and App Packs in a single script turn (`tools.web_search` -> filter -> `tools.app__*`) while every nested call still passes through `pi-durable`'s `beforeTool` gate. |
| `@earendil-works/pi-env` + `@earendil-works/gondolin` | Execution boundary (sandbox VM) | Local workspace work stays inside the VM (`read`, `write`, `edit`, `bash`). Server-side tools exist only to cross the sandbox into `pi-bot`-owned state or Vault secrets. |
| `@earendil-works/pi-mcp` | External protocol driver | One transport driver inside App Packs alongside `http-declarative` and `http-script`, rather than the sole integration path. |

Harness architecture is necessary but not sufficient for accurate model tool selection. Real accuracy comes from three practical disciplines: keeping the visible tool set small and orthogonal (7–12 tools), writing explicit negative boundaries ("when NOT to use") in tool descriptions, and iterating on schemas using real `run-trace` evidence (`src/core/run-trace.ts`).

## 2. Audit of the current 17 tools (verified evidence)

An audit of all 13 `pi-bot`-specific `defineTool(...)` definitions alongside the 4 built-in `@earendil-works/pi-durable/tools` (`read`, `write`, `edit`, `bash`) surfaced five structural defects:

1. **Unconditional injection of forbidden or rare tools:** `src/core/harness.ts:306-360` installs every extension into `baseline`, and `test/tools.test.ts:105-129` asserts that every bot (`pi` and created bot `scout`) receives all 17 tools unconditionally:
   - `propose_bot` (`src/core/bot-designer.ts:141-164`) rejects non-lead bots, routines, jobs, and rooms at runtime, yet is offered to all of them — wasting turns on `rejected: only your lead bot can propose a new bot`.
   - `vault_login` (`src/core/vault-login.ts:211-243`) is offered on every turn even when Vault has zero logins, and currently fails on JS-rendered forms/captcha (`PLAN.md` Open problems).
   - `stage_template` (`src/core/share.ts:170-197`) is a ~0.1%-frequency meta action permanently occupying prompt tokens on every turn of every bot.
   - `ask_bot` (`src/core/team.ts:122-141`) is offered even on single-bot installs with no teammates.
2. **Inconsistent granularity across domains:**
   - `job` is split into 3 top-level tools (`start_job`, `follow_up_job`, `read_job` in `src/core/jobs.ts:914-959`) and still lacks `cancel`.
   - `routine` (`src/core/routines.ts:1841-1898`) packs 7 actions (`create | update | pause | resume | delete | list | test`), 6 schedule kinds, and 15 flat optional fields into one tool — including two different names for the same interval concept (`minutes` at L1876 vs `everyMinutes` at L1895) and a one-off `weeklyReview: opt(bool())` product flag (L1864).
3. **Missing parameter descriptions and weak schema bounds:** `start_job` (`quiet: opt(bool())` undocumented at `src/core/jobs.ts:917`), `follow_up_job`, `read_job`, `skill` (`src/core/skills.ts:437-446`), `propose_bot` (`src/core/bot-designer.ts:144`), `web_search`, and `web_fetch` (`src/core/web.ts:1149-1212`) omit parameter descriptions and use loose `num()`/`str()` instead of `int({ minimum, maximum })` and length/pattern bounds.
4. **Overlapping mental models:** `start_job` vs `ask_bot` vs direct reply; `web_fetch` vs `bash curl` vs `vault_login`; `memory` vs `skill` vs `/workspace` `write`.
5. **Missing core operations and unstructured outputs:** `memory` lacks atomic `update` (`src/core/memory.ts:563-586`); `search_chat` only accepts word-OR `query: str()` (`src/core/chat-recall.ts:226-239`), which is noisy for multi-word Vietnamese queries; `skill` keeps a redundant `list` action even though `<skills>` is already rendered in the system prompt; and server-side tools omit `structuredOutputSchema` (`node_modules/@earendil-works/pi-durable/README.md:341-358`).

## 3. Target tool model (remove, merge, context-gate)

Keeping `@earendil-works/pi-durable`'s 4 built-in coding tools as the VM layer, the 13 `pi-bot` server tools reduce to **7 core tools + 2 context-gated tools**:

| Current tool(s) | Decision | Target | Notes |
|---|---|---|---|
| `stage_template` | **Remove from defaults** | UI-triggered Share flow | Attached only to an ephemeral Share drafting turn (or replaced by direct UI editor). |
| `vault_login` | **Remove standalone tool** | Fold into `web_fetch.login` | Conditional `login` field only when Vault has >= 1 login; long-term superseded by `browser`. |
| `start_job`, `follow_up_job`, `read_job` | **Merge (3 -> 1)** | `job` | Actions: `start`, `follow_up`, `read`, `cancel`; replaces cryptic `quiet` with `notify`. |
| `web_search`, `web_fetch` | **Keep (2)** | `web_search`, `web_fetch` | High-frequency, distinct input/provenance semantics; add param bounds/descriptions + conditional `login`. |
| `memory` | **Keep + upgrade** | `memory` | Actions: `add`, `update`, `remove` (atomic edits by `id`). |
| `search_chat` | **Keep + upgrade** | `search_chat` | Add `match` (`all`/`any`), `from`/`to` dates, `limit`. Do not merge with `memory`. |
| `routine` | **Keep + redesign** | `routine` | Rename `schedule` -> `trigger`, drop `weeklyReview`, merge `pause`/`resume` -> `enabled`, unify `everyMinutes`, `server` -> `app`, add `notify`. |
| `skill` | **Keep + tighten** | `skill` | Drop redundant `list`; keep `read`, `propose` with full descriptions and bounds. |
| `ask_bot` | **Context-gate** | `ask_bot` | Offered only when the install has >= 2 bots. |
| `propose_bot` | **Context-gate** | `propose_bot` | Offered only to the lead bot in direct 1:1 owner chat (or moved to UI `+ New bot`). |
| `read`, `write`, `edit`, `bash` | **Partial context-gate** | Built-in VM tools | When `Permissions.computer === "never"`, hide `bash`, `write`, `edit` while keeping `read` (`src/core/permissions-store.ts:8-12`). |
| `codemode` | **Keep gated** | `codemode` | Already offered only when a bot has >= 1 connector / App Pack enabled. |

**Resulting visible tool count per conversation:**

- Single everyday bot (`computer: never`): **8 tools** (`read` + 7 core) — down from 17.
- Single bot (`computer: allow/ask`): **11 tools** (4 coding + 7 core) — down from 17.
- Lead bot with multi-bot team + App Packs: **13–14 tools** — cleanly inside LLM accuracy limits with room for future `browser` and `app_pack`.

## 4. Six cross-provider schema rules and output/error contract

Every tool added or modified in `pi-bot` follows six rules verified against `@earendil-works/pi-schema` (`node_modules/@earendil-works/pi-schema/README.md:53-160`) and OpenAI/Anthropic/Gemini function-calling constraints:

1. **Closed root `obj(...)`:** Root `parameters` is always a closed `obj(...)` (`additionalProperties: false`). Never put `union(...)` (`anyOf`) at the root, avoid deep nested `anyOf` branches, and avoid open `map(unknown())` (OpenAI strict mode and Gemini reject or degrade on open maps).
2. **Schema-level bounds:** Use `int({ minimum, maximum })`, `str({ minLength, maxLength, pattern })`, `uniqueItems`, and concise `examples` in `@earendil-works/pi-schema` instead of clamping loose `num()`/`str()` values only inside `execute()`.
3. **One concept, one canonical name:** Never use two names for the same concept across or inside tools (e.g. always `everyMinutes`, always `app` for connected App Packs/servers).
4. **Named enums over cryptic booleans:** Prefer `notify: oneOf(["on_done", "silent"])` over `quiet: bool()`, and `enabled: bool()` inside `update` over separate `pause`/`resume` actions.
5. **Extensible shapes without speculative dead values:** Design field names and nesting so future features slot in backward-compatibly (`trigger.kind` ready for `"event"`, `memory` ready for optional `category`), but **never** expose an enum value or field whose backend behavior is not implemented yet.
6. **Structured outputs and standardized error prefixes:**
   - Read/query tools (`web_search`, `search_chat`, `job(read)`, `routine(list)`) declare `structuredOutputSchema` (`node_modules/@earendil-works/pi-durable/README.md:341-358`) so `codemode` scripts can compose them without regex-parsing prose.
   - All `isError: true` returns use four consistent prefixes so models recover predictably:
     - `invalid_input (<path>): <what to fix>`
     - `needs_approval (card <id>): <wait for owner, do not retry variations>`
     - `not_allowed: <policy or scope reason>`
     - `unavailable: <transient provider/network failure>`

## 5. Redesigned tool schemas (`@earendil-works/pi-schema`)

### `job` (replaces `start_job`, `follow_up_job`, `read_job`)

Negative boundary in tool description: *"Use only for multi-step work taking minutes that should run asynchronously while the user keeps chatting (max 60 min, 3 concurrent). Do NOT use for quick answers (reply directly) or recurring schedules (use `routine`)."*

```ts
const JobParams = obj({
	action: oneOf(["start", "follow_up", "read", "cancel"] as const, {
		description:
			"start: launch an async background job; follow_up: steer a running job; read: inspect one job or list recent jobs; cancel: stop a running job.",
	}),
	id: opt(str({ minLength: 1, description: "follow_up, cancel (required); read (omit to list recent jobs)." })),
	title: opt(str({ minLength: 1, maxLength: 80, description: "start only: short plain title shown in Running now." })),
	input: opt(str({ minLength: 1, description: "start: full task instructions; follow_up: additional instructions." })),
	notify: opt(
		oneOf(["on_done", "silent"] as const, {
			description: 'start only: "on_done" (default) posts result to chat; "silent" logs quietly without pinging.',
		}),
	),
});
```

### `routine` (centered on `trigger`, replacing `schedule`)

Negative boundary: *"Use for scheduled or recurring runs and connector polls. Do NOT use for one-off long work right now (use `job`)."*

```ts
const RoutineParams = obj({
	action: oneOf(["list", "create", "update", "delete", "run"] as const, {
		description: "list all routines, create/update/delete one, or run one immediately to test.",
	}),
	id: opt(str({ minLength: 1, description: "update, delete, run: routine id (e.g. r1) or exact name." })),
	name: opt(str({ minLength: 1, maxLength: 80, description: "create, update: short display name." })),
	prompt: opt(str({ minLength: 1, description: "create, update: instructions executed on each firing." })),
	skill: opt(str({ description: 'create, update: optional skill name resolved at run time ("" clears it).' })),
	enabled: opt(bool({ description: "update only: false pauses the routine, true resumes it." })),
	notify: opt(
		oneOf(["on_change", "always", "silent"] as const, {
			description: 'create, update: when to alert the user ("on_change" default; "silent" never pings).',
		}),
	),
	trigger: opt(
		obj({
			kind: oneOf(["once", "interval", "daily", "weekdays", "weekly", "monthly", "poll"] as const, {
				description: "What starts a run.",
			}),
			at: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$", description: "once: local YYYY-MM-DDTHH:MM." })),
			time: opt(str({ pattern: "^\\d{1,2}:\\d{2}$", description: "daily, weekdays, weekly, monthly: 24h HH:MM." })),
			days: opt(arr(oneOf(WEEKDAYS), { minItems: 1, uniqueItems: true, description: "weekly: days of week." })),
			dayOfMonth: opt(int({ minimum: 1, maximum: 31, description: "monthly: day 1-31." })),
			everyMinutes: opt(int({ minimum: 5, maximum: 10080, description: "interval and poll: minutes between runs (5-10080)." })),
			app: opt(str({ description: "poll: connected app or server name." })),
			tool: opt(str({ description: "poll: read-only tool name on that app." })),
			argsJson: opt(str({ description: "poll: optional JSON-encoded object of tool arguments." })),
			cursorPath: opt(str({ description: "poll: dot/index path to deduplicate items (e.g. items[0].id)." })),
		}),
	),
});
```

*Notes:* `weeklyReview` is removed from the tool schema (lives in bundled skills/templates). `argsJson` replaces open `map(unknown())` for strict-mode compatibility across providers. `app` aligns directly with App Packs (`docs/app-packs-and-extensions-design.md`).

### `memory`

Negative boundary: *"Save concise durable facts (<= 500 chars) shown in every turn. Do NOT save multi-step procedures (use `skill`), large documents (use `write`), or secrets (tell the user to use Vault)."*

```ts
const MemoryParams = obj({
	action: oneOf(["add", "update", "remove"] as const, {
		description: "add a durable fact, update an existing note by id, or remove an outdated one.",
	}),
	id: opt(str({ minLength: 1, description: 'update, remove: note id shown in <memory>, e.g. "b3" or "u7".' })),
	scope: opt(oneOf(["bot", "user"] as const, { description: 'add only: "bot" (private) or "user" (shared across all bots).' })),
	text: opt(str({ minLength: 1, maxLength: 500, description: "add, update: concise fact (<= 500 chars). Never store secrets." })),
	until: opt(
		str({
			pattern: "^\\d{4}-\\d{2}-\\d{2}$",
			description: 'add, update: optional expiry date YYYY-MM-DD ("" in update clears expiry).',
		}),
	),
});
```

### `search_chat`

```ts
const SearchChatParams = obj({
	query: str({ minLength: 1, maxLength: 200, description: "Words or phrase to find in earlier messages." }),
	match: opt(oneOf(["all", "any"] as const, { description: '"all" (default) requires every word; "any" matches any word.' })),
	from: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional start date (YYYY-MM-DD, owner time zone)." })),
	to: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional end date (YYYY-MM-DD, owner time zone)." })),
	limit: opt(int({ minimum: 1, maximum: 20, description: "Max matching excerpts to return (default 8)." })),
});
```

### `web_search` and `web_fetch` (absorbing `vault_login`)

Negative boundary on `web_fetch`: *"Always prefer `web_fetch` over `bash curl` for reading public web pages."*

```ts
const WebSearchParams = obj({
	query: str({ minLength: 1, maxLength: 300, description: "Search query." }),
	count: opt(int({ minimum: 1, maximum: 10, description: "Number of results (1-10, default 5)." })),
});

// `login` is included in the schema only when Vault holds >= 1 saved login.
const WebFetchParams = obj({
	url: str({ minLength: 1, maxLength: 2048, description: "Public https URL (from the user or verbatim from web_search)." }),
	login: opt(str({ description: 'Optional Vault login id (or "auto") if this page requires a saved sign-in.' })),
});
```

### `skill`

Negative boundary: *"Reusable markdown workflow guides only. Never use `skill` to define external HTTP integrations (App Packs)."*

```ts
const SkillParams = obj({
	action: oneOf(["read", "propose"] as const, {
		description: "read a skill's full guide listed in <skills>; propose a new/updated reusable workflow for owner approval.",
	}),
	name: str({ pattern: "^[a-z0-9][a-z0-9_-]{0,63}$", description: "Slug name of the skill." }),
	description: opt(str({ minLength: 1, maxLength: 300, description: "propose only: one-line summary shown in <skills>." })),
	body: opt(str({ minLength: 1, maxLength: 32768, description: "propose only: full markdown workflow instructions." })),
	scope: opt(oneOf(["bot", "shared"] as const, { description: 'propose only: "bot" (this bot) or "shared" (all bots).' })),
});
```

## 6. Contextual gating and prompt-cache safety (implementation pitfalls)

Verified against `src/core/harness.ts:305-380` and `src/core/permissions-store.ts:8-12`:

1. **Never drop task-bearing extensions when hiding a tool:** `team.extension` (`src/core/harness.ts:323-334`) owns both the `ask_bot` tool AND the `pibot.ask-reply-deliver` durable task + `afterRun` hook. Either split `team` into a permanently installed runtime extension (tasks + hooks) plus a separate `ask-bot` tool extension, or hide the tool per conversation via `pi-durable`'s `configure({ tools: { remove } })` (`node_modules/@earendil-works/pi-durable/README.md:494`).
2. **Preserve `read` when `Permissions.computer === "never"`:** `src/core/permissions-store.ts:12` guarantees `read` is never gated by the Computer rule (bots need `read` for user-attached files and Library images). Hide only `bash`, `write`, and `edit` when `computer === "never"`.
3. **Prompt-cache stability:** Contextual tool visibility must stay fixed across turns inside an active conversation. Tool sets change only on rare structural events — creating bot #2 (`ask_bot`), switching primary bot (`propose_bot`), adding the first Vault login (`web_fetch.login`), toggling Computer in Settings (`bash`/`write`/`edit`), or opening an ephemeral Share flow (`stage_template`). Never toggle tools turn-by-turn based on message content.

## 7. Migration safety and 4-slice implementation plan

### Backward compatibility

- **Historical transcripts:** Existing SQLite databases containing past `start_job`, `follow_up_job`, `read_job`, `vault_login`, or `stage_template` tool calls must continue to open, resume, and run without error (following the M2.3 migration guarantee in `test/tools.test.ts:163-200`).
- **In-flight jobs and routines:** Keep underlying durable task kinds (`pibot.job-*`, `pibot.routine-*`) and document schemas (`JobMetaDoc`, `RoutineDoc`) backward-compatible so upgrading the LLM-facing tool layer never faults running jobs or sleeping routines.
- **Invariant tests & docs:** Update `AGENTS.md`, `README.md`, and `test/tools.test.ts` to pin the core + context-gated tool matrix (e.g. primary 1:1 vs secondary bot vs routine vs `computer: never`) instead of a single flat 17-tool array.

### Four incremental slices

1. **Slice 1 — Schema discipline & existing tool polish:** apply the 6 schema rules and standardized error prefixes to `memory` (+ `update`), `search_chat` (+ `match`/`from`/`to`/`limit`), `skill` (drop `list`, add descriptions/bounds), `web_search`, and `web_fetch`.
2. **Slice 2 — Consolidate `job` & redesign `routine`:** merge `start_job`/`follow_up_job`/`read_job` into `job` (+ `cancel`, `notify`); reshape `routine` (`schedule` -> `trigger`, drop `weeklyReview`, merge `pause`/`resume` -> `enabled`, unify `everyMinutes`, `server` -> `app`, `argsJson`, `notify`). Include SQLite reopen/resume tests for existing jobs and routines.
3. **Slice 3 — Remove rare/leaky defaults & wire contextual gating:** move `stage_template` out of default baseline into a UI-triggered Share flow; fold `vault_login` into conditional `web_fetch.login`; gate `propose_bot` (lead 1:1 only), `ask_bot` (team >= 2), and `bash`/`write`/`edit` (`computer !== "never"`). Update `AGENTS.md`, `README.md`, and `test/tools.test.ts`.
4. **Slice 4 — `structuredOutputSchema` for `codemode` composition:** add typed `structuredOutputSchema` to `web_search`, `search_chat`, `job(read)`, and `routine(list)` with end-to-end `codemode` composition tests, preparing the clean foundation for App Packs Tier 1 + Tier 2.

## 8. Explicit anti-patterns and open decisions

### Rejected anti-patterns

- **Polymorphic god-tools:** do not merge unrelated proposals (`propose_bot`, `skill.propose`, future `propose_app`) into one `propose(kind, payload)` tool.
- **Over-merging distinct risk/input domains:** keep `web_search` separate from `web_fetch`, and keep `memory` (state mutation) separate from `search_chat` (untrusted transcript search).
- **Speculative dead enums:** do not add `trigger.kind: "event"` or `memory.category` to tool schemas until their backing features are implemented.

### Locked owner decisions (2026-12-05)

1. **`propose_bot`:** keep context-gated strictly on the lead bot's 1:1 owner chat (preserves chat-first and Telegram non-tech UX).
2. **`stage_template`:** remove completely as a chat tool; replace with a UI-initiated one-shot Share flow (Slice 3).
3. **Invariant pinning (`test/tools.test.ts` / `AGENTS.md` / `README.md`):** shift from a single flat count ("17 tools") to the core (7) + context-gated (2) + coding (1–4) matrix (Slice 3).
