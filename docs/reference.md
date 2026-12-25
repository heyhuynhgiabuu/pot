# pi-bot reference

The full behaviour of each feature: commands, routes, limits, files. Start with the short `README.md`; this file is
the detail behind it. It states only what the code does today.

## Install and update

One-command install (works outside a checkout; installs into `~/.local/share/pi-bot` and places a `pot` launcher in `~/.local/bin`, without `sudo`):

```sh
sh scripts/bootstrap.sh [--start] [--no-bin]
pot start [--no-open]              # builds UI if missing, runs src/server.ts, opens one-time link in browser
pot login [--open] [--token-only]  # mint a fresh one-time sign-in link without restarting Pot
pot update [--no-restart]          # runs scripts/update.sh against the installed checkout (restarts daemon if running here)
pot doctor                         # prints version, Node, sandbox preflight, UI build, and service status
pot service start | stop | restart | status | logs [-f] [-n <lines>]
pot service install [--dry-run] | uninstall
                                   # manages user-level LaunchAgent (macOS) or systemd --user unit (Linux), 0600 log
```

Environment overrides for `scripts/bootstrap.sh`: `PI_BOT_HOME` (default `~/.local/share/pi-bot`), `PI_BOT_BIN_DIR` (default `~/.local/bin`), `PI_BOT_DATA`, `PI_BOT_REPO`, `PI_BOT_REF`. Re-running `bootstrap.sh` on a clean checkout fast-forwards it; dirty checkouts and non-empty non-git directories are refused safely.

Or run inside a checkout of this repository:

```sh
sh scripts/install.sh   # check prerequisites, install npm deps, build UI
sh scripts/update.sh    # pull fast-forward updates, reinstall deps, rebuild UI
```

What `scripts/install.sh` does:

- Checks that `node` (matching `package.json` `engines.node`, `>=24.24.0 <25 || >=26.15.1`) and `npm` are available.
- Runs `node src/sandbox/preflight-cli.ts`, using the same host/sandbox checks the server uses (`src/sandbox/preflight.ts`): supported OS/arch (`darwin-arm64`, `linux-x64`, `linux-arm64`), `PI_BOT_SANDBOX_VMM` (`krun` or `qemu`; unset, Linux x64 without read-write `/dev/kvm` picks `qemu`), Linux `glibc >= 2.36` and read-write `/dev/kvm` for `krun`, or `QEMU >= 7.2` (`qemu-system-x86_64` / `qemu-system-aarch64`) for `qemu` (skipped with a warning when `PI_BOT_SANDBOX=off`).
- Runs `npm ci --ignore-scripts` and `npm run build:ui`.
- Ensures a verified guest VM image is present via `node src/sandbox/ensure-guest-assets.ts` (skipped when `PI_BOT_SANDBOX=off`). Precedence: `GONDOLIN_GUEST_DIR` (fail-closed, never downloads there) → `POT_VM_IMAGE_DIR` (fail-closed) → `~/.cache/pot/vm-images/current` (local `build-vm-image.ts --install`) → `~/.cache/pot/vm-images/<buildId>` (pinned prebuilt `pot-alpine` release downloaded with SHA-256 verification, safe tar extraction, and manifest verification) → stock Gondolin (~330 MB in `~/.cache/gondolin/images/`, also used as automatic fallback with a warning if the custom image download fails). The server requires a valid guest image at startup (`assertSandboxSupported()`).
- Prints the start commands (`npm run serve`, `npm start`) and data directory (`./data`, override `PI_BOT_DATA`).

What `scripts/install.sh` does **not** do:

- Does not install system packages, Node.js, or QEMU, and never runs `sudo` (on failure it prints the exact `brew`, `apt-get`, `dnf`, or `usermod` command for you to run).
- Does not start the server or configure model credentials (after `npm run serve`, open Settings › AI accounts).

What `scripts/update.sh` does and does **not** do:

- Refuses to run if the git working tree is dirty (never stashes, resets, or discards local files).
- Runs `git pull --ff-only`, `npm ci --ignore-scripts`, `npm run build:ui` and the same guest image check as install, prints the old -> new commit, and restarts the background service automatically if it is installed for this checkout and currently running (pass `--no-restart` to skip).
- Does **not** restart a manually started foreground terminal server or auto-apply updates from the server.

## Language (M6)

- **Switcher:** **Settings › General › Appearance › Language** (`English` / `Tiếng Việt`, `web/src/AppearanceRows.tsx`).
- **Storage & detection** (`web/src/i18n.ts`, `web/src/main.tsx`): stored per browser in `localStorage` under `pibot.locale` (`"en"` | `"vi"`). When unset, first visit auto-detects from `navigator.languages` (Vietnamese if any preferred tag starts with `vi`, otherwise English). Changing the language saves the choice and reloads so the active locale bundle mounts cleanly.
- **Lazy Vietnamese bundle** (`web/src/i18n-vi.ts`): English strings stay inline in components (`tr(...)` / `trPlural(...)`), keeping English first-load JS free of Vietnamese text. When `vi` is active, `bootLocale()` dynamically imports `web/src/i18n-vi.ts` before `createRoot`, sets `document.documentElement.lang = "vi"`, and switches date/time formatting via `dateLocale()` (`vi-VN` vs `en-US`).
- **Coverage & jargon checks** (`test/web/i18n.test.ts`): static recursive check over `web/src/**/*.{ts,tsx}` ensures every `tr()`/`trPlural()` call has a Vietnamese translation with matching `{placeholders}` and zero banned technical jargon.

## Voice (M8)

- **Composer mic button** (`web/src/Composer.tsx` + lazy headless `web/src/voice-session.ts`): Antigravity-style
  one-click recording (or `^M` shortcut) — the mic turns into a red waveform button while recording and streams live
  dictation directly into the input box (zero extra panel), or records a voice memo to `POST /api/voice/transcribe`
  when a server STT engine is chosen in Settings › General › Appearance (`Auto` / `Tiếng Việt` / `English`, saved in
  `pibot.voiceLang`). Never auto-submits.
- **Server `SpeechEngine`** (`src/core/voice.ts`, `GET/PUT /api/voice`, `POST /api/voice/transcribe`):
  - Validates magic bytes (WebM, Ogg, WAV, M4A, MP3, FLAC) and caps uploads at 25 MiB (`413` above).
  - Auto-detection order: local `whisper-cli` (`PI_BOT_WHISPER_PATH` + `PI_BOT_WHISPER_MODEL` or `~/.cache/whisper/ggml-*.bin`),
    local `hex` (`PI_BOT_HEX_PATH`), local `handy` (`PI_BOT_HANDY_PATH`, `PI_BOT_HANDY_MODEL`, `handy` on `PATH` or
    `/Applications/Handy.app/Contents/MacOS/handy` when a model is configured; the browser encodes recorded memos to
    16 kHz mono WAV client-side for `handy`/`whisper-cli`, with server fallback via `ffmpeg` or macOS `afconvert`, and
    Handy uses its own app language setting),
    then cloud API keys already saved in `state/model-auth.json` (Groq `whisper-large-v3-turbo`,
    OpenAI `gpt-4o-mini-transcribe`, Google Gemini `gemini-2.5-flash`). Local temp files are `0600` and removed in `finally`.
  - Cloud STT respects monthly API-key spend limits (`409` when reached). Engine preference persists in `VoiceSettingsDoc`
    (Settings › General › Appearance).
- **Live Two-Way Voice (Slice 4 — Gemini Live & OpenAI Realtime)** (`src/core/voice-live.ts`, `src/web/ws-frame.ts`, `web/src/VoiceLive.tsx`, `web/src/voice-live-openai.ts`):
  - Separate **Live voice** button beside the mic in 1:1 bot chats opens a lazy-loaded Antigravity-style **Choose Voice**
    orb picker (8 voices per provider: Gemini `Zephyr`, `Puck`, `Charon`, `Kore`, `Fenrir`, `Leda`, `Orus`, `Aoede` and
    OpenAI `Marin`, `Cedar`, `Alloy`, `Ash`, `Ballad`, `Coral`, `Sage`, `Verse`; previewable via
    `POST /api/voice/live/preview`) and a non-intrusive **Live Dock** (`Listening` / `Thinking…` / `Working…` /
    `Speaking` / `Ending…`, instant barge-in flush, Mute, End, elapsed timer).
  - Provider is selectable in **Settings › General › Appearance › Live voice provider** (`OpenAI Realtime` or
    `Google Gemini Live`, default `Google Gemini Live`) and inside the Voice Picker when both keys are connected.
  - **Google Gemini Live (default):** connects over a zero-dep same-origin RFC 6455 WebSocket bridge
    (`GET /api/voice/live/ws`, preserving strict `HTML_CSP` `connect-src 'self'`) to Gemini Live (auto-discovered
    `bidiGenerateContent` model from `/v1beta/models`, default `gemini-2.5-flash-native-audio-preview-12-2025`,
    overridable via `PI_BOT_GEMINI_LIVE_MODEL`) using the Google API key from `state/model-auth.json` server-side.
  - **OpenAI Realtime (WebRTC):** browser `RTCPeerConnection` + `oai-events` DataChannel exchanges SDP through
    same-origin `POST /api/voice/live/openai/sdp` (`gpt-realtime-mini`, overridable via `PI_BOT_OPENAI_REALTIME_MODEL`,
    `semantic_vad`, `gpt-4o-mini-transcribe`) using the OpenAI API key from `state/model-auth.json` server-side, with
    `POST /api/voice/live/bridge` and `POST /api/voice/live/transcript` for harness tools and SQLite persistence.
  - For both providers, real bot work delegates through `ask_bot_harness`, voice-triggered hangup (`end_live_voice`)
    ends the call smoothly after a brief goodbye, spoken transcripts persist as `pi.user` / `pi.assistant` entries in
    SQLite, Approval Cards always require UI Allow/Deny, spend limits apply, and sessions auto-disconnect after 3
    minutes idle (30-minute hard cap).

## Run

```sh
npm run serve        # web app + API; open Settings › AI accounts to connect an AI account on first run
npm start            # REPL; plain lines go to the current bot, /quit exits
```

State lives in `./data` (override `PI_BOT_DATA`): `state/pibot.sqlite` (0700), `state/model-auth.json` (0600,
override `PI_BOT_AUTH`; `~/.pi/agent/auth.json` is untouched), `state/vault.json` (0600, stores connector credentials and OAuth tokens in plain JSON with no extra encryption at rest — exclude it from unencrypted backups of `state/`), `state/passkeys.json` (0600, included in encrypted `pot backup --include-secrets`), `state/devices.json` (0600, SHA-256 device Bearer tokens, included in encrypted `pot backup --include-secrets`), `state/device.id` (0600), and `workspace/<bot>/`,
which is where that bot's coding tools run.

## Bots

A bot is one durable conversation with a role (its `instructions`), its own workspace and its own sandbox VM.
The primary bot `pi` (shown as "Pi Bot") always exists (role from `PI_BOT_PRIMARY_ROLE`, stored when first created). Slugs are
`[a-z][a-z0-9-]{0,31}`. The prompt shows the current bot (`pi> `).

- `/bots` — list slug, name, state (`busy`/`idle`) and role; `*` marks the current bot.
- `/bot new <slug> <role…>` — create a bot (it starts with the primary bot's model); stays on the current bot.
- `/bot hosts <slug> [host,host|-|inherit]` — the bot's network allowlist (see "Sandbox"): no argument shows the
  effective hosts and where they come from; `a.com,*.b.org` sets the bot's own list, `-` = no egress, `inherit` =
  back to `PI_BOT_ALLOW_HOSTS`. Refused while the bot is busy. `hosts` is a reserved slug (like `new`, `rename` and `delete`).
- `/bot <slug>` — switch: following plain lines, `/steer`, `/abort`, `/reset` and `/model` act on that bot, and its
  output streams from now on (history is not reprinted).
- `/bot rename <slug> <new name>` — change a bot's name (spaces allowed; see "Bot menu").
- `/bot delete <slug>` — delete a bot (asks `y/N`); see "Deleting a bot".
- `/routines` — list the current bot's routines in plain words (read-only; see "Routines").
- **Identity:** every bot's system prompt starts with a static `identity` section — "You are <name> (bot `<slug>`), one
  of the bots on the user's pi-bot team. Introduce yourself by that name." — so a model logged in through an OAuth client does not introduce itself with that client's name. It depends
  only on slug and name, so the prompt cache stays valid.
- Data from before M1a lived in `workspace/` itself and
  in `state/vm/root.raw`; it is not migrated (the primary bot now uses `workspace/pi/` and `state/vm/pi.raw`).

### Bot menu

In the web sidebar, right-click a bot (or use its **⋯** button, shown on hover and focus and always on touch screens, or press
the ContextMenu key / Shift+F10 on a focused row) for **Rename**, **Settings…**, **Mark as unread** (the unread dot shows until you open its chat; kept in this browser only), **Pin** / **Unpin**, **Move up** / **Move down** (**Move left** / **Move right** on a pinned tile: one place within its own group, the keyboard way to reorder; with a mouse you can also drag a row or tile to a new place, or into / out of Pinned; the order is yours and kept on the server, so a working or failed bot does not jump), **Hide from sidebar** and **Delete**
(the same confirm dialog as About). The main bot is always on top and is never pinned or hidden (Rename, Settings and the
avatar stay allowed), and the role can be handed to another bot (the main bot's menu has **Replace with a different bot**, a "Choose a primary Bot" dialog with search, Cancel and Confirm; the open chat stays open; `POST /api/primary`).
Renaming changes the name only (the address, colour and data stay; names are 1–120 characters and unique — a new bot, from the web or `/bot new`, is refused a name another bot already shows, any case); the bot's
identity section and the other bots' team section use the new name from the next turn. Pinned bots form a **Pinned** group
under `pi`, in the order they were pinned; **Hidden** bots move to a collapsed **Hidden** group at the bottom (their menu has
**Show in sidebar**; the group opens by itself while the open bot is in it, and its heading says when a hidden bot is working or did not finish). Hiding is only cosmetic: the bot still works and stays in the team section and `ask_bot`. A bot is
either pinned or hidden (hiding unpins; pinning shows). Both choices are stored in the bot registry (`pinnedAt`, `hidden`;
old registries without them load unchanged), so they survive a reload and show in other tabs.

### Deleting a bot

The web UI has a quiet **Delete bot** button in the **Danger zone** at the end of a bot's Settings page, and **Delete** in the bot's sidebar menu (the CLI has `/bot delete <slug>`);
over the API it is `DELETE /api/bots/:slug` (404 unknown, 403 for the bot that is the main bot, 409 while the bot is working — stop
it first). The bot that holds the role of main bot cannot be deleted: hand the role to another bot first. `pi`, the first bot,
is an ordinary bot and can be deleted once the role has moved on (it never comes back; the reserved address stays reserved for
new bots). The bot disappears from the list, from the team section of the other
bots' prompts and from `ask_bot`; its notes and its own website list go with it, and a new bot with the same slug starts clean, with no avatar either (a new bot is refused
while files of the old one are still in the way). The deleted bot's spend still counts in the session total
(`total` of `GET /api/usage`). Shared notes about the user are kept. Its files are **moved, not deleted**: the workspace and the VM
disk (and an uploaded avatar picture) go to `<data dir>/trash/<slug>-<timestamp>/` (`workspace/`, `<slug>.raw` and `avatar.img`), so a mistake is fixed by moving
them back by hand. A file that cannot go to the trash is renamed in place to `<slug>.deleted-<timestamp>`; if even that
fails the error names the paths still in the way. pi-durable cannot delete a conversation, so the chat itself stays in `state/pibot.sqlite` as an
orphan that nothing points at.

## Tools

A bot has at most fifteen tools: four sandboxed coding tools (`read`, `write`, `edit`, `bash` — inside the bot's VM; `write`, `edit`, and `bash` are hidden when Computer is *Never*), eight core server tools (`memory`, `search_chat`, `routine`, `job`, `skill`, `web_search`, `web_fetch` with conditional `login` when Vault has saved logins, and `browser`), and three context-gated server tools (`ask_bot` when the install has >= 2 bots; `propose_bot` in the lead bot's 1:1 owner chat; `propose_app` in 1:1 owner chat). A tool exists only when the bot must cross its sandbox to reach state pi-bot owns (memory, other bots, schedules, jobs, proposed bots/apps, its own transcript). Template sharing is a UI-initiated server flow (`POST /api/bots/:slug/share/stage`), not a chat tool.

- `memory { action, scope?, text?, until?, id?, query? }` — `add` saves a note (`scope` `bot` = this bot only, `user` = shared
  by all bots; one line, max 500 characters, 50 per scope; returns the id `b<N>`/`u<N>`); `update` edits an existing note;
  `remove` deletes by id; `read` searches/retrieves archived notes on demand (`query` optional). The `memory` prompt section
  renders a deterministic compact curated index (`MAX_INDEX_INLINE_NOTES=8`, `MAX_INDEX_LIST_BYTES=1_200`,
  `MAX_INDEX_SECTION_BYTES=3_200`) with compact pointers for older/oversized notes retrievable via `action: "read"`, opening
  each list with a stored-count line (`Your notes (this bot only): 12 of 50, 1.9 of 4 KB.`) so the prompt cache holds.
  `until` (optional, `YYYY-MM-DD` in the owner's time zone, a real day after today) marks a fact that stops being true: a
  durable background task (`pibot.memory-sweep`) deletes the note at the owner's next local midnight after that day,
  rescheduling itself for the next-earliest `until`. After a 1:1 turn ingests untrusted external input (e.g. web search/fetch,
  browser, MCP/app results, `read`/`bash`/`search_chat`/`codemode`, `ask_bot`/`job`/`pibot.job-result`, room messages, or `native-search`), `MemoryTaintDoc` sticks until a plain reset and inherits into
  model-authored `user` jobs (`parentTaintSources`); writes during a tainted turn are quarantined as `MemoryQuarantineDoc`
  behind a `kind: "memory"` approval card (`Allow once` / `Deny`). The `weeklyReview` routine runs a deterministic,
  lossless Memory Dreaming pass (`runMemoryDreaming` in `src/core/memory.ts`) that deduplicates and normalizes stored notes.
- The `memory` tool text carries the writing rules (ground every note in what the user said or a confirmed fact; one fact in one place; never one-off requests, secrets, file contents or other bots' output), and `ask_bot` refuses a question handed on 3 hops deep or repeated to the same bot in one request.
- `ask_bot` — see "Team". (Was `team_ask`; `team_list` and `subagent` are gone.)
- `routine { action, id?, name?, prompt?, trigger?, ... }` — see "Routines".
- `job { action: "start" | "follow_up" | "read" | "cancel", ... }` — isolated background work with display-only progress and passive results the bot can read on its next turn. Jobs last up to 60 minutes; one runs per bot and three run across the default four-VM installation. Follow-ups wait for the previous step to succeed; a failure discards later follow-ups. Stop everything cancels jobs, the monthly spend limit applies, and active jobs prevent deletion, website-policy or responsibility changes, and primary-bot handovers. Job slot wakeups are signal-driven via `pi-durable` (`JobSlotFreedSignal`). Routine/delegated jobs cannot change memory; user jobs may change only their bot's notes (quarantined if `parentTaintSources` is set). Job approval cards mirror into the parent chat (`approval-ref`) and park cleanly until answered (routine jobs auto-deny when expired).
- `propose_bot { name, role }` — only the lead bot can use it, only in the user's own chat while answering a message the user typed (a routine run, job, room or teammate message is refused). It raises a card showing the name and the full role; the bot is made (no websites of its own, Computer asks first, no apps) only when the user presses "Make bot". A reply instead withdraws the card.
- `propose_app` — context-gated to 1:1 owner chat (`src/core/app-designer.ts`); performs a read-only dry-run and raises an `Approval.kind: "app"` card before installing or updating an App Pack.

Besides these, a bot is offered server-side tools that never run in its VM: `skill`, `search_chat`, `web_search`, `web_fetch` (with conditional `login` when Vault has saved logins), and `browser`.

- `search_chat { query }` — searches this chat's own past messages (the user's messages and the bot's answers),
  including ones a compaction summary or a "Start over" pushed out of the working context. Any one word of the query
  matching is enough (case, accents and width do not matter); at most 10 results, best match first, each as
  `[date time] who: snippet`. Read-only; the result is framed as untrusted reference data, not instructions.

- `web_fetch` (conditional `login` when Vault has saved logins) — fetches HTTPS pages through DNS-pinned SSRF checks and URL-provenance approval gates; when `login` is specified, fills the saved Vault sign-in form server-side so credentials never reach the model or any VM (session cookies stay in server memory only; gone after a restart). The page, every redirect and the form's address must share the registrable domain of one of the login's websites. The first use of a login by a bot needs the owner's Allow on a card; the answer is remembered for that bot and login until the login is changed or removed. A page that draws its form with script returns a hint to use `browser(action: "open")` + `browser(action: "fill_login")`.

- `browser { action: "open" | "snapshot" | "screenshot" | "act" | "fill_login" | "upload" | "handoff" | "tabs" | "viewport" | "close", … }` — server-side headless Chrome over Raw CDP (`--remote-debugging-pipe`, zero TCP debug port) routed through an in-process DNS-pinned SSRF CONNECT proxy (`src/core/browser-proxy.ts`, `src/core/browser-cdp.ts`, `src/core/browser.ts`). Enforces the same URL-provenance approval gate as `web_fetch`, generation-scoped `@e1` accessibility snapshots, mutating-action approval cards (`method: "ACT"`), workspace-contained `upload` (`method: "UPLOAD"`), server-side Vault `fill_login`, per-bot `0600` cookie persistence under `data/state/browser-sessions/<slug>.json` (with **Clear browser data** in Bot Settings), and durable human `handoff` (`BrowserHandoffDoc`). The lazy **Live Browser Side Pane** (`web/src/BrowserPane.tsx`) streams JPEG frames via `GET /api/bots/:slug/browser/stream` + `GET /api/bots/:slug/browser/frame/:seq`, adapts Chrome's viewport via `POST /api/bots/:slug/browser/viewport`, and relays human input via `POST /api/bots/:slug/browser/input` strictly while **Take control** or an active `handoff` is on. Bundled workflow guidance ships in `skills/site-playbooks/SKILL.md`.

The primary bot has built-in lead guidance (a static `lead` prompt section, `src/core/lead.ts`, text in `docs/prompts/lead-bot.md`); the role text you give it (`PI_BOT_PRIMARY_ROLE`) still applies last.

Data dirs from before M2.3 open as before: pi-durable skips a stored extension name it no longer has (`subagent`), and
old transcripts keep their old tool names, which the web UI still words in plain language.

## Routines

A routine is a prompt that a bot runs by itself on a schedule, in its own chat — "every weekday at 7, bring me the
news". You set routines up by talking to the bot (the `routine` tool); the terminal's `/routines` and the web app's
a bot's Settings page show them: the page turns them on and off and tests them, and **Settings › General** sets the time zone.

- **The tool.** `routine { action: create|update|pause|resume|delete|list|test, id?, name?, prompt?, schedule? }`.
  `schedule` is structured, never cron text: `{kind: daily|weekdays|weekly|monthly|every|once, time: "HH:MM" (24-hour),
  days: ["mon", …] (weekly), dayOfMonth: 1–31 (monthly), minutes: ≥ 5 (every), at: "YYYY-MM-DDTHH:MM" (once)}`. The
  result reads the schedule back in plain words ("Every weekday at 7:00", "Every 30 minutes", "Once, Tue 17 Nov at
  15:00") and the next run. `id` is the routine's id (`r1`) or its name. `test` runs the routine once now through the
  same path (it waits for the current reply to end, then shows in the chat); it is recorded as `test` and never changes
  the schedule. One test at a time per routine, whoever asks (the tool or the page): while one is queued or running the
  next is refused with "A test of this routine is already running." (HTTP 409; the page treats it as "already testing": the row reloads, shows "Testing…" and polls until it ends).
- **Time zone.** One owner time zone: "Auto-detect" (nothing stored; routines follow this server's zone, e.g.
  `Asia/Ho_Chi_Minh`) until the owner picks a place; `bot.setOwnerTimezone(zone)` (`PUT /api/settings/timezone`, Settings › General › Bots › Timezone; `{ auto: true }` goes back to auto-detect)
  changes it and moves every enabled routine (the zone it already is changes nothing). Only place names are accepted,
  in any letter case (`asia/ho_chi_minh` is stored as `Asia/Ho_Chi_Minh`); abbreviations (`EST`) and offsets
  (`+05:00`) are refused. Times are computed with `Intl` only. In a zone with daylight saving a time that does not exist (the
  clock jumps forward over it) fires one gap-length later (the clock skips an hour, so 02:30 fires at 03:30), and a time that happens twice
  (the clock goes back) fires once, at its first occurrence. "Monthly on the 29th–31st" fires on the **last day** of a
  shorter month (31st → 30 April, 28/29 February) instead of skipping it.
- **Where it lives.** Definitions are on the bot's conversation (`pibot.routine` doc family + `pibot.routine-index`;
  the zone in the session doc `pibot.owner`): name, prompt, schedule, on/off, the last 20 runs (`done`, `quiet`,
  `skipped`, `failed`, `test` + a note) and the number of failures in a row. One pi-durable task per firing sleeps
  until its time (`sleepUntil`), delivers, records the run and creates the next task (self-rescheduling). The tasks are
  background tasks of the bot's conversation: a sleeping routine does not make the bot busy and Stop does not cancel it.
  They survive a restart (including one in the middle of a run: it is finished once, never delivered twice).
  Pause, update (new schedule), delete and deleting the bot cancel the pending task.
- **Missed runs.** If the computer was asleep or the server down, a routine that wakes late by at most
  `min(1 hour, half the gap to its next run)` runs once. Later than that it is recorded `skipped` ("computer was
  asleep") and the next time is counted from now. Missed runs are never made up.
- **One-shot reminders.** `schedule: {kind: "once", at: "YYYY-MM-DDTHH:MM"}` runs once and is then done — "remind me
  tomorrow at 3". The bot works the date out itself from the time stamp at the start of your message ("[Now: …]" in the
  user's time zone); `at` is a local time in the owner's zone, must be in the future and at most a year ahead, and a past
  or impossible one is refused in plain words. After the fire the routine is off and shows **Done** (or **Skipped**),
  with no next run and nothing scheduled again; it survives a restart between create and fire and never fires twice. A
  fire more than an hour late is recorded `skipped` ("missed (server was off)") and never made up. A finished one-shot
  cannot be turned back on or given a new time — set up a new one; Test and Delete work as for the other kinds.
- **A run.** The prompt is submitted to the bot's own conversation with `whenBusy: "reject"`: a busy bot records
  `skipped` ("bot was busy"); nothing queues behind your chat. The request id is `routine:<id>:<fire time>`. The input is
  a `pibot.routine` entry (`data {routineId, name, at}`, `test: true` for a test) so a UI can show
  "From routine 'Morning news' · 7:00"; the model sees a short framing (it is automatic, nobody waits, write anything to
  be sent as a draft, answer exactly `NOTHING_NEW` when there is nothing new). A run longer than the cap (10 minutes,
  `openBotHarness({ routineRunCapMs })`) is stopped and counts as failed.
- **Quiet runs.** An answer that is exactly `NOTHING_NEW` is recorded `quiet`. pi-durable transcripts are append-only, so
  the input and that answer stay in the stored thread (and in the model's context, so the next run knows the last one
  found nothing); the web chat, the terminal and the sidebar (last activity, preview, unread dot) hide a
  **scheduled** run's pair: a `pibot.routine` entry together with the assistant answer after it when
  `isQuietAnswer(text)` (`src/core/routines.ts`; the browser copy is `web/src/turns.ts`, kept in step by a test). A
  quiet run leaves no visible trace — it shows in the page's last runs as "Nothing new". A **test** run is never
  hidden (its answer is why you asked). A streamed answer that could still become `NOTHING_NEW` is held back until it
  is known. If you steer the bot in the middle of a scheduled run, the steps stay under their "From routine" line and a
  `NOTHING_NEW` ending is dropped, never shown raw.
- **Failures.** A run that ends without an answer (model error, no model) or exceeds the cap is `failed`; three in a row
  pause the routine with a note ("paused itself after 3 failed runs in a row; last problem: …") and a quiet line in the
  chat ("Routine "Morning news" paused after 3 failed runs in a row…"), a display-only entry the model never sees. A busy
  bot, a missed run and a run you stopped are `skipped`, not failures.
- **Limits.** At most 10 routines per bot, at least 5 minutes apart (`every` is 5 minutes to a week), unique names per bot.
- **In the web app.** A bot's Settings page has a **Routines** section (after Model) that lists each routine with its schedule in
  plain words and its next run ("Next run tomorrow at 7:00"), a switch (on/off, the same pause/resume the tool uses; a
  finished one-shot has none), a **Test** button (the run's answer appears in the chat; a busy bot answers it after the
  current reply), the last 5 runs ("Reported: …", "Nothing new", "Skipped: computer was asleep", "Didn't work: …") and,
  when the app paused it, why. The owner's time zone is not in this section any more: it says "Times are in Asia/Ho_Chi_Minh time" and links to
  **Settings › General** ("Routines run on Asia/Ho_Chi_Minh time", with this device's zone offered in one click). Creating, changing and
  deleting routines is done by talking to the bot — the page does not edit them. The sidebar's second line shows the
  next run when the bot is idle and its last run went fine (working and "Didn't finish" win; a finished one-shot has no
  next run, so the line goes back to the last answer). Routes:
  `GET /api/bots/:slug/routines`, `PATCH /api/bots/:slug/routines/:id {enabled}`,
  `POST /api/bots/:slug/routines/:id/test`, `GET|PUT /api/settings/timezone`.
- **Safety floor (code, not prompt).** While a routine's input is part of the running turn, the `routine`, `ask_bot`
  and `stage_template` tools are blocked by a `beforeTool` hook with a plain message ("This is an automatic routine run,
  so it cannot change routines, ask other bots or stage a template to share…"): a routine cannot create or edit routines,
  put questions to other bots or stage a template under the user's name. In a normal
  chat all three work. **Sending data out is gated by the sandbox, not by a routine rule** (M3b, below): a routine's bot
  has the same websites (`allowHosts`) and tools as in chat, and every send waits for the user's approval like any other.

## Team

Bots can talk to each other through the `ask_bot` tool every bot has. Who is on the team is not a tool: the `team`
prompt section lists every bot (slug, name, first line of the role; your own is marked `[you]`; no busy/idle).

- `ask_bot { bot, question, wait? }` — put a question to another bot. By default the call returns at once ("Asked
  <bot>. The answer will arrive as a message.") and the answer comes back later as a `pibot.ask-reply` entry in the
  asking bot's chat, which is framed as another bot's output (data, not instructions; cut at 8000 characters) and
  starts that bot's next turn (or waits behind its current one). `wait: true` waits for the answer instead, but at most
  60 s: "No answer in time." then, and the late answer still arrives as a reply. The other bot sees
  `[from bot <slug>] <question>`, stored as a `pibot.ask` entry (`data.from` = asking bot, plus the hand-off hop and
  chain id), and a `team` prompt section tells every bot that such requests do not carry the user's authority.
  You cannot ask yourself or an unknown bot. When the target bot is busy, the question queues for up to 30 minutes and
  returns immediately (even with `wait: true`), so two bots asking each other cannot deadlock. A rerun after a
  crash reuses the same request (`ask:<tool task id>`), so the question is never asked twice, and the reply reuses
  `ask-reply:<ask entry id>`, so the answer is delivered once. Pressing Stop on the asking bot cancels both queued asks
  and any single-hop `ask_bot` run the target bot has already started (cancelling ask-tagged approval cards, dropping
  their one-shot grants, withdrawing queued retries, and recording a quiet notice in the asking bot's chat — unless the
  target's run is shared with an owner message, in which case the target finishes for the owner and Stop reports it).

## Share (M6)

The bot curates itself into a template the user can share (`docs/share-plan.md`). Slices S1–S6 are in: the
`stage_template` tool, its storage, `GET /api/bots/:slug/share`, publishing (`POST …/share/publish`, `PUT …/share`,
`DELETE …/share`, `GET …/share/draft.json`), the public listener that serves a published link (`PI_BOT_PUBLIC_URL`,
see "Serving a published link" below), the recipient's `/import` page (S5) and the Share menu in the bot header (S6).

- **What a stage does.** The bot writes a draft into the `pibot.share` session document of its own address: a name, a
  one-line description, the role as `instructions`, and the notes it kept. The server copies each kept note's text from the
  bot's memory document at staging time, so the model supplies note ids (`b1`, `b2`…) only and can never put its own words
  into a memory: an extra field is refused by the schema, and the text still comes from the note. Unknown, duplicate and
  `u…` (user fact) ids are refused with a plain reason, as is a draft over a cap (name 120, description 300, instructions
  4000 characters) or one whose template file would be over 64 KiB. `leftOut` counts the notes it did not keep.
- **One commit, replay-safe.** The "already staged by this task?" check and the write are one commit keyed by the tool
  task id, so a rerun after a crash finds its own draft and reports it instead of staging a second one. A later stage
  replaces the draft under a new id (`d1`, `d2`…).
- **The result is the tool's own sentence** — `Staged draft d3: 8 memories kept, 12 left out. The user must press Publish
  on the card.` — so the model cannot word the staged state. The tool has no publish, update or delete action, and
  `published` is only ever written by the user's own call (S3).
- **Where it works.** Only in the bot's own 1:1 chat: a room turn runs in another conversation (which is never offered the
  tool) and a routine run is blocked by the same code floor as `routine` and `ask_bot` ("This is an automatic routine run,
  so it cannot change routines, ask other bots or stage a template to share").
- **The guidance is in the tool text only.** Curate (keep reusable workflow conventions, leave out anything personal,
  handles, channel names, file paths), then say in chat what was kept and left out and that nothing is public yet. No
  prompt section changes, so `LEAD_TEXT` and the `identity`/`lead`/`memory`/`team` sections stay byte-identical and the
  prompt cache holds.
- **The "might be personal" lint** runs on the server over every field a recipient reads — the name, the description, the
  instructions and each memory: e-mails, phone numbers, URLs, `/workspace` and `/Users` paths, `@handles`, runs of 9 or
  more digits, and any 12-character piece of a `pibot.user` fact. Every one is a warning that names the field or the note
  and quotes a sample; none of them blocks.
- **Deleting a bot** drops its share document and every published link that points at it in the same commit, so a later
  bot with the same address starts clean.
- **Publishing is the user's own call** (D8). `POST /api/bots/:slug/share/publish {draftId, removedMemoryIds, contentHash,
  author?}` builds the final template (the draft minus the memories the owner unticked, the author only when they typed
  one — D14 — and `updatedAt` = now), stores its bytes as an immutable snapshot under a new link id
  (`randomBytes(18)` base64url) and adds `linkId → slug` to the `pibot.share-links` doc, all in ONE commit. `contentHash`
  is the draft's own lowercase hex SHA-256 as `GET …/share` reported it, so a re-stage between reviewing the draft and
  pressing Publish is refused with 409 `stale-draft` (see the D8 refinement in the plan). Update (`PUT`) replaces the
  snapshot under the same link id with a new `updatedAt`; Delete (`DELETE`) drops the link and its index entry and keeps
  the draft, and publishing again afterwards makes a NEW id (D4). Refusals: 409 `no-public-url` (no `PI_BOT_PUBLIC_URL`),
  `already-published`, `stale-draft`, `not-published`; 400 for a removed id the draft does not carry, an author that is
  not one line of at most 120 characters, or a template `parseTemplate` refuses. The tool cannot publish: these routes
  need the session cookie, a matching `Origin` and a JSON body, and nothing the model can run reaches them.
- **Without a public address** the file download is the way out: `GET /api/bots/:slug/share/draft.json[?removed=b1,b3]`
  is the staged draft as a template file (`serializeTemplate`, `attachment; filename="<slug>.bot.json"`, `no-store`).

### Serving a published link (S4)

With `PI_BOT_PUBLIC_URL` set, `npm run serve` also starts a **second, public-only HTTP listener** (`src/web/public-app.ts`)
on its **own port** — `PI_BOT_PUBLIC_PORT`, default **8788** (never the app's `8787`) — bound to `PI_BOT_PUBLIC_HOST`
(default: the app's `PI_BOT_HOST`, so loopback). A non-loopback public host needs `PI_BOT_ALLOW_REMOTE=1` exactly as the
main listener does, and only makes sense behind a TLS reverse proxy on your own domain (see below). A configured address
is also what makes Publish possible: without it, Publish stays disabled (`409 no-public-url`) and the file download is
the only way out.

- **Two routes, nothing else.** `GET|HEAD /t/<id>` is the landing page — the template's title, "By <author> · Last updated
  <date>" (the author only when one was typed), the description, "N memories" and the instructions' length, the line
  "This bot was made by someone else, not by Pi Bot. It may act on your behalf. Review everything before you add it.",
  "Add to my Pi Bot" → `http://127.0.0.1:8787/import#t=<base64url snapshot>` (only when the snapshot is ≤ 32 KiB), and
  "Download the template file" → `/t/<id>.json`. `GET|HEAD /t/<id>.json` is the stored snapshot byte for byte, as
  `application/json; charset=utf-8` + `Content-Disposition: attachment; filename="<name>.bot.json"`.
- **The page has no script.** It is HTML with one fixed inline `<style>` whose sha256 sits in the CSP
  (`default-src 'none'; img-src data:; style-src 'sha256-…'; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'`), every template string is HTML-escaped, and it carries `X-Robots-Tag: noindex` plus a robots
  meta. The instructions and the memories are NOT on the page: the recipient reads them in their own app's dialog, from the
  file the page hands over.
- **Nothing else is here.** No cookies are read or set, no session, no API, no static files: a visitor who is signed in to
  their own pi-bot gets exactly the same bytes as a stranger. Every response (200, 404, 405, 429) carries `Cache-Control:
  no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and no CORS
  headers. An unknown id, a deleted id, a malformed id, any other path and a foreign `Host` all get ONE byte-identical 404
  — so a link that never existed looks exactly like one that was turned off. Ids are `randomBytes(18)` base64url and are
  checked against `^[A-Za-z0-9_-]{24}$` before any lookup; the lookup goes through the `pibot.share-links` index and then
  the share document, never the live bot.
- **Rate limit.** An in-memory per-client-IP token bucket (burst 10, 30 a minute) plus a global cap, answering 429 with a
  `Retry-After`; the bucket map is swept so its memory stays bounded. The client is the socket address unless you set
  `PI_BOT_PUBLIC_TRUST_PROXY=1`, which takes the LAST `X-Forwarded-For` hop — set it only when a proxy you control is in
  front and overwrites/appends that header.
- **Update and Delete are immediate.** Update replaces the snapshot under the same id (the link keeps working with the new
  content); Delete turns the link off at once and the old id answers the same 404 forever, because publishing again makes a
  NEW id.
- **The owner's machine is the server.** There is no hosted registry and no third party: while the machine is asleep or
  offline, every link is dead; if the public address changes, old links break. Tunnels (Cloudflare, ngrok, Tailscale
  Funnel) carry the template through a third party and are NOT supported without your explicit approval (D2).
- **Setup with your own domain.** Point `bots.example.com` at the machine, terminate TLS in a reverse proxy (Caddy,
  nginx), forward only to the public port on loopback, and expose only that port:

  ```sh
  PI_BOT_PUBLIC_URL=https://bots.example.com PI_BOT_PUBLIC_PORT=8788 npm run serve
  ```

  ```nginx
  server {
    server_name bots.example.com;
    location / {
      proxy_pass http://127.0.0.1:8788;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
  }
  ```

  The app's own port (`8787`) must stay private: it is the UI and the API, and it has the owner's session.

## Web server (M2a)

`npm run serve` starts an HTTP server over the same durable bots (JSON API + SSE live stream; the browser UI on top of it
is described under "Web UI (M2b)"). It is the **single writer** of the storage: it takes
`data/state/pibot.sqlite.lock` (pid + start time; a crashed server's stale lock is taken over) and refuses to start when
another live server or CLI holds it (the CLI takes the same lock: CLI and server on the same data exclude each other).
An over-limit (256 KB) chunked upload is cut off with a connection reset rather than a 413 response. It uses the same data dir, credentials, model and sandbox settings as the CLI (`PI_BOT_DATA`,
`PI_BOT_SANDBOX`, `PI_BOT_ALLOW_HOSTS`, `PI_PROVIDER`/`PI_MODEL`); without a model it warns and still serves.
SIGINT/SIGTERM end every stream, close the harness and VMs, and exit 0.

- `PI_BOT_HOST` (default `127.0.0.1`), `PI_BOT_PORT` (default `8787`). A non-loopback host needs
  `PI_BOT_ALLOW_REMOTE=1` — and a TLS reverse proxy in front (the session cookie is then `Secure`). Behind a proxy, prefer binding `127.0.0.1`
  and let the proxy set HSTS; the cookie is `Secure` whenever the request's `Host` is not a loopback name, so a proxy
  that serves plain http on a public name no longer gets a working cookie.
  `PI_BOT_ALLOWED_HOSTS=bots.example.com,…` lists the extra `Host` names accepted behind a proxy; any other `Host`
  gets 403 (DNS-rebinding guard). `PI_BOT_TAILSCALE_PATH` names the Tailscale program when it is not in its usual place
  (an absolute path to an executable file, checked when the server starts)
  (Secure access, `docs/secure-access-design.md`: while Tailscale Serve is on, the device's Tailscale name is an accepted
  `Host` too and the session cookie is `Secure` on it; only with pi-bot bound on `127.0.0.1`, the default). `PI_BOT_PUBLIC_URL` (e.g. `https://bots.example.com`) is the address a shared template's
  link is built on (M6 share, `docs/share-plan.md` D1) and is what starts the public listener (see "Serving a published
  link" above); unset or not a usable http(s) URL, a template cannot be published (`409 no-public-url`) and the draft file
  download is the only way out. The public listener has its own bind: `PI_BOT_PUBLIC_PORT` (default `8788`),
  `PI_BOT_PUBLIC_HOST` (default `PI_BOT_HOST`, so loopback; a non-loopback host needs `PI_BOT_ALLOW_REMOTE=1`) and
  `PI_BOT_PUBLIC_TRUST_PROXY=1` (take the last `X-Forwarded-For` hop as the client address).
- **Sign in:** on start the server prints `Sign in (one-time link, valid 10 minutes): http://127.0.0.1:8787/signin?token=…`.
  Opening it (once) sets an HttpOnly, SameSite=Lax, HMAC-signed `pibot_session` cookie (30 days, sliding renewal past
  half lifetime while keeping the same nonce). Missed or used the link? Run `pot login` (or `npm run login`, with
  optional `--qr` / `--token-only` / `--url <https-origin>`) for a fresh link without restarting; when
  `PI_BOT_EXTERNAL_URL` is configured (auto-added to `allowedHosts`, kept separate from `PI_BOT_PUBLIC_URL` so it never
  starts port `8788`) or Tailscale Serve is on, `pot login` prints that `https:` sign-in link too.
  **Auth rate limiting & remote device handoff:** `GET`/`POST /signin` are rate-limited per client IP (burst `10`,
  `15/min`; global burst `100`, `300/min`, returning `429` with `Retry-After`). Set `PI_BOT_TRUST_PROXY=1` only when Pot
  sits behind a loopback reverse proxy that sets `X-Forwarded-For` (rightmost hop used only for loopback TCP peers,
  including `::ffff:127.0.0.1`). With `PI_BOT_EXTERNAL_URL` configured, signed-in owners can issue a one-time QR code,
  link, or bare token from **Settings › General › Account › Sign in another device** (`POST /api/sessions/handoff`)
  without Tailscale; see `docs/remote-access-vps.md` for a hardened Oracle VPS + Caddy + `frp` raw-TCP TLS/mTLS setup.
  `data/state/owner.key` (0600, random) signs the cookies;
  delete it and restart to sign every browser out. A cookie only works while its record is in `data/state/sessions.json`
  (0600; SHA-256 of each cookie's random part, never the cookie, plus optional plain-language device label and throttled
  `lastSeenAt`; at most 50, oldest dropped); a missing or unreadable
  file signs everyone out. Cookies from before this file existed (format v1) are refused: sign in once again.
  `GET /api/sessions` lists active devices (`{sessions:[{id,label,createdAt,lastSeenAt,expiresAt,current}]}`);
  `DELETE /api/sessions/:id` revokes a single device session (clearing the cookie with `signedOut: true` when revoking
  the caller's own session); `POST /api/sessions/revoke-all` signs out everywhere.
  **Passkeys (WebAuthn):** zero-dependency `node:crypto` passkey authentication (ES256 and RS256 >= 2048-bit) stored at
  `data/state/passkeys.json` (`0600`, max `16`; missing means none, corrupt fails closed and is never overwritten).
  Passkeys are accepted only on `http://localhost:<bound-port>`, configured `PI_BOT_EXTERNAL_URL` (domain, never IP
  literal), or active Tailscale Serve `https:` origin — never `127.0.0.1`, `[::1]`, generic `PI_BOT_ALLOWED_HOSTS`, or
  `X-Forwarded-Proto`. Registration omits `authenticatorAttachment` so cross-device QR sign-in works from any browser.
  `GET /api/passkeys`, `POST /api/passkeys/register/options`, `POST /api/passkeys/register/verify`, and
  `DELETE /api/passkeys/:id` manage credentials for the signed-in owner; unauthenticated sign-in uses rate-limited
  `POST /api/auth/passkey/options` (`409` if none registered for that domain) and `POST /api/auth/passkey/verify`,
  surfaced on both the 401 sign-in page (`/signin.js` + `/signin.css`) and the React signed-out screen while keeping
  the no-JS `<form method="post" action="/signin">` fallback. `revokeAll()` clears pending passkey challenges while
  keeping saved passkeys registered.
  **Device tokens (`devices.json`):** scoped non-browser Bearer tokens (`pot_dev_…`, stored as SHA-256 hashes at
  `data/state/devices.json`, mode `0600`, max `32`; corrupt files fail closed and never overwrite) kept strictly
  separate from browser `sessions.json`. Available scopes: `sync:read` (`GET /api/bots`, `/api/jobs`, `/api/rooms`,
  `/api/needs-you`, `/api/desk`, `/api/sync/stream`), `share:send` (`GET /api/bots`, `POST /api/bots/:slug/messages`,
  `POST /api/bots/:slug/uploads`), `approval:decide` (`GET /api/approvals`, `/api/needs-you`,
  `POST /api/bots/:slug/approvals/:id`), and `voice:live` (`GET /api/bots`, `/api/voice`, `GET /api/voice/live/ws`
  upgrade, closing on revoke or expiry). Management routes (`GET /api/devices`, `POST /api/devices`,
  `DELETE /api/devices/:id`) are cookie-only
  and surfaced in Settings › General › Device tokens; `POST /api/sessions/revoke-all` revokes all device tokens too.
  Requests carrying `Authorization` use strict Bearer-only auth with no cookie fallback and a dedicated failed-auth
  rate limiter. **Apple Shortcut recipe:** create a token with scope `share:send`, then add a Shortcut action
  sending `POST https://<your-host>/api/bots/<slug>/messages` with header `Authorization: Bearer <token>`,
  `Content-Type: application/json`, and JSON body `{"text": "<Shortcut Input>", "requestId": "shortcut-<uuid>"}`.
  **Ephemeral sync stream (`GET /api/sync/stream`):** control-plane SSE emitting `{ bootId, seq, topics }` topic
  invalidations (`event: reset` on `bootId` change or gap, 15 s heartbeat, `skipSessionRefresh`), replacing periodic
  polling across bots, rooms, inbox, job count, and browser status with `BroadcastChannel` leader election across
  same-origin windows.
- **Requests:** every `/api` call needs the cookie (401 otherwise). Non-GET requests also need an `Origin` equal to
  `Host` and `Content-Type: application/json` (403 / 415), bodies are limited to 64 KB (413), bad JSON is 400
  (the one exception is the avatar upload below: an image body, 512 KiB).
  There are no CORS headers. With curl add `-H "Origin: http://127.0.0.1:8787" -H "Content-Type: application/json"`.
- **API** (`:slug` = bot slug; unknown bot → 404, invalid input → 400 `{error}`):
  - `GET /api/bots` → `{bots:[{slug,name,role,busy,failed,lastActivityAt,preview,hosts,hostsSource,sandboxed,pinned,pinnedAt,hidden,primary}]}` (`primary` = this bot holds the role of main bot; exactly one entry has it; `hosts` = the
    egress allowlist the bot's VM gets, `hostsSource` = `"bot"` (its own) or `"global"` (inherited); `sandboxed: false` =
    stored but not enforced). The sidebar fields are derived from the bot's own `pi.live` doc and its newest 12 transcript
    entries (one bounded read per bot, whatever the transcript length): `busy` = a run is active; `failed` = the newest run
    ended without an answer for a real reason (not a Stop, not a reset) and none is running; `lastActivityAt` = epoch ms of
    its newest user/ask/assistant message (its creation time when it has none); `preview` = plain-text start (≤ 80
    characters, Markdown/links/fences stripped, `""` if none) of its newest answer — model output, clients must escape it;
    `POST /api/bots {slug, role, name?}` → 201 (409 if taken or if files of an earlier bot with that slug are still on disk; `new`, `hosts`, `delete` and `rename` are reserved)
  - `POST /api/templates/import {template, name?}` → 201 `{bot}`: make a bot from a Pi Bot template file
    (docs/share-plan.md; the file is `{format:"pibot.template", version:1, name, description, instructions,
    avatar?{shape,color}, memories:[{text}], author?, updatedAt?}`, 64 KB at most, unknown fields refused at every
    level). The bot gets that role, that look, exactly those memories as its notes and **no websites**
    (`allowHosts: []`, never the inherited list), no routines and a free address; `name` renames it. Body 64 KB → 413;
    400 `{error, reason}` with `reason` = `"not-template"`, `"newer-version"` or `"invalid"`; 409 for a name in use
  - `PATCH /api/bots/:slug {name?, role?, pinned?, hidden?, avatar?, before?}` → `{bot}`: rename, pin/unpin, hide/show (see "Bot menu"),
    `before: <slug>|null` places the bot in the sidebar order (before that bot, `null` = end of its group; the group is `pinned`'s, else its current one; each bot in `GET /api/bots` has a `position`; `before` naming the primary, a hidden bot, itself or the other group → 400),
    `avatar: {shape, color}` (the New bot picker's values; `null` = back to the derived look); 400 empty / too
    long (>120) name, invalid avatar, unknown field or nothing to change, 409 name already used, 403 pin or hide the primary bot;
    any `avatar` value (a pick or `null`) also removes an uploaded picture
  - `PUT /api/bots/:slug/avatar` — raw body, `Content-Type: image/png` or `image/webp` (same Origin rule as every mutation) →
    `{bot}` with `avatarImage`, a version string (first 16 base64url characters of the SHA-256 of the stored bytes). The
    header is read, nothing is decoded: 415 for another type, for bytes that are not a PNG (signature + IHDR) or a still WebP
    (`RIFF…WEBP` + `VP8 `/`VP8L`/`VP8X`, an animated one is refused), or when the bytes are not the declared type; 413 over
    512 KiB; 400 for a width or height outside 1…512 or a damaged header; 404 unknown bot. The file is
    `<data dir>/avatars/<slug>.img` (folder 0700, file 0600), outside `workspace/<slug>` (which the bot's VM mounts)
  - `GET /api/bots/:slug/avatar?v=<version>` (also HEAD) — the stored picture, 404 unless the bot's entry has `avatarImage`
    (a leftover file is never served). `Content-Type` is read again from the bytes, `Content-Security-Policy: default-src 'none'; sandbox`,
    `ETag: "<version>"` (`If-None-Match` → 304), `Cache-Control: private, max-age=31536000, immutable` when `v` is the
    stored version, else `private, no-cache`. `GET /api/bots` entries carry `avatarImage` only for a bot that has a picture
  - `GET /api/bots/:slug/library` → `{files:[{path, size, mtime}], truncated}`: the regular files in the bot's workspace
    `workspace/<slug>` (what it writes in `/workspace`), recursively, paths relative and `/`-separated, newest `mtime`
    first (ties by path), at most 500 (`truncated: true`). Symlinks, non-files and every path segment starting with `.`
    are skipped, as are entries that cannot be read; a bot without a workspace is an empty list, not an error
  - `GET /api/bots/:slug/library/file?path=<relative path>` (also HEAD) — the raw bytes of one workspace file, written
    by the bot and so untrusted: 400 for a missing, empty, absolute path or one with `..`, a NUL or a backslash; 404 for
    a missing file, a symlink, or anything that resolves outside the workspace (resolve + realpath, opened `O_NOFOLLOW`);
    413 over 20 MiB. The type comes from the bytes, never the name: PNG/JPEG/GIF/WebP/PDF and UTF-8 text without NUL are
    `inline` with their sniffed type (`text/plain; charset=utf-8` for text), everything else — and every `.html`, `.htm`,
    `.svg` or `.xhtml` name — is `application/octet-stream` with `Content-Disposition: attachment`; only files up to
    5 MiB are inline. Every response carries `Content-Security-Policy: default-src 'none'; sandbox`, nosniff, CORP
    same-origin, `Cache-Control: no-store`, a `Content-Disposition` (RFC 5987 `filename*` for a non-ASCII name) and an
    `ETag` from size + mtime (`If-None-Match` → 304)
  - `PUT /api/bots/:slug/library/file?path=<relative path> {content, force?}` → `{ok, path, size, mtime, etag}` — save an
    existing UTF-8 Markdown file (`.md`/`.markdown`, capped at 512 KiB, NUL rejected with 400, opened `O_NOFOLLOW` with
    parent containment checks). Requires a strong `If-Match` matching the current `ETag` (400 if missing, 409 on stale,
    `*`, or weak `W/`; `force: true` overwrites). JSON body limit is 3 MiB; same cookie/Origin/JSON CSRF rules apply
  - `GET /api/bots/:slug/library/widget?path=<relative path>` (also HEAD) — serve an `.html`/`.htm` workspace file
    (capped at 1 MiB, UTF-8 text sniffed, `Sec-Fetch-Site: cross-site` → 403, path/extension validated before open) as
    `text/html; charset=utf-8` `inline` with strict opaque-origin `WIDGET_CSP` (`connect-src 'none'`,
    `sandbox allow-scripts`, `frame-ancestors 'self'`, no `allow-same-origin`), `X-Frame-Options: SAMEORIGIN`,
    `nosniff`, `CORP: same-origin`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `Permissions-Policy`,
    and `ETag`/`304`. Bare requests stay byte-identical; passing `?bridge=1` (used by `LibraryWidgetModal`, ETag
    suffixed `-b1`) injects a self-contained frozen `window.pi` (`version: 1`, `load()`, `save(data)`, `send(text)`)
    after optional UTF-8 BOM, leading comments, and `<!doctype>`. The host modal enforces `event.source` +
    `event.origin === "null"`, serializes bridge I/O, rate-limits `save` to 10/10 s, gates `send` behind a confirmation
    banner (never auto-sends), and offers **Ask {bot} to fix** for captured runtime errors. Bundled author guidance
    ships in `skills/html-widgets/SKILL.md`. Authenticated `GET /` uses `APP_CSP` (identical to `HTML_CSP` except
    adding `frame-src 'self'`); `/signin`, 401/429 pages, `/offline.html`, `/import`, and OAuth callbacks keep
    `HTML_CSP` unchanged. `/library/file` continues to serve `.html`/`.htm` as `application/octet-stream` attachments
  - `GET /api/bots/:slug/library/widget/data?path=<html path>` (also HEAD) and `PUT …/library/widget/data {data}` —
    cookie-only read/write for the sibling `<dir>/<stem>.json` sidecar of an existing `.html`/`.htm` widget (compact
    JSON capped at 1 MiB, mode `0644`, `runs/`/dot/traversal/symlink/FIFO refused, Linux `/proc/self/fd` dirfd
    chaining on create). Uses strong SHA-256 ETags (`If-None-Match: *` → `201` create, strong `If-Match` → `200`
    update via `O_RDWR` write-before-truncate, structured `409` on conflict, `422` on invalid UTF-8/JSON, `413` over
    1 MiB)
  - `GET /api/search?q=<query>&scope=<all|bot:slug|room:id>&limit=<1..50>` → `{query, results, indexing?}` — full-text
    Vietnamese-folded search across 1:1 bot chats and group chats (skips empty/quiet/`error`/`aborted`/`toolUse`
    assistant entries and internal room worker logs)
  - `PUT /api/bots/:slug/hosts {hosts: string[] | null}` → `{bot}`: set the bot's own allowlist (`[]` = no egress, `null` =
    inherit); 400 for junk entries, 409 while the bot is busy; same Origin/JSON rules as every mutation
  - `DELETE /api/bots/:slug` → `{ok, trash}` (`trash` = the folder the files were moved to, `null` if none): 404 unknown,
    403 the bot that is the main bot (any other bot, `pi` included, can be deleted), 409 while the bot is working, 500 with
    the paths when the bot was removed but its files could not be moved; see "Deleting a bot"
  - `POST /api/primary {slug}` → 200 `{primary: "<slug>"}`: hand the role of main bot to another bot (the main bot's context
    menu, "Replace with a different bot" in the web); the instructions of both bots and their group-chat conversations are rewritten in
    one commit and the bot that gave the role up stays shown and pinned first. 400 invalid slug, 404 unknown bot, 409 while
    either bot is working (stop it first); the same slug again is 200 and writes nothing. Swapping back is the undo (the role
    comes back, the pin does not)"
  - `GET /api/bots/:slug/messages?before=<entryId>&limit=<1..100>` → `{entries, busy, nextBefore?}`, oldest first;
    pass `nextBefore` as `before` for older entries
  - `POST /api/bots/:slug/messages {text, requestId}` → 202 `{submissionId, requestId, status}`. `requestId`
    (client-generated, 1–100 chars of `A-Za-z0-9._:-`) makes retries idempotent: the same id never creates a second
    input. A busy bot queues a plain message as a follow-up for its next run (as the CLI does).
  - `POST /api/bots/:slug/steer {text, requestId}` — steers the running turn; `POST /api/bots/:slug/abort` — stops the
    current turn, active jobs, running routines, queued incoming asks, and started outgoing `ask_bot` work on other bots
    (reporting `{ok, stopped, notStopped}`; a shared teammate run with an owner message continues and is listed in
    `notStopped`); `…/reset {note?}`
  - `GET /api/bots/:slug/share` → `{draft?, published?, publicUrlConfigured, warnings}` (M6 share, slices S2/S3): what the
    bot staged with `stage_template`, read from pi-bot's own state — never from model text — plus the "might be personal"
    warnings (an e-mail, a phone number, a URL, a `/workspace` or `/Users` path, an `@handle`, a run of 9+ digits, or a
    telling piece of a `pibot.user` fact; each `{kind, memoryId?|field, sample}`). They warn and never block. The draft
    carries `contentHash` (lowercase hex SHA-256 of the draft as a template, every memory, no author) for Publish;
    `published` carries `{linkId, url?, publishedAt, updatedAt, name, description, memoryCount}` from the snapshot — `url`
    only when `PI_BOT_PUBLIC_URL` is a usable http(s) address, which is also what `publicUrlConfigured` says. 404 unknown
    bot, 401 without a session. Reads only: publishing lives in the routes below.
  - `POST /api/bots/:slug/share/publish {draftId, removedMemoryIds, contentHash, author?}` → 201 with the GET shape;
    `PUT /api/bots/:slug/share` (same body) → 200, same link id; `DELETE /api/bots/:slug/share` → 200, the link and its
    index entry gone and the draft kept. 409 with `{reason}`: `no-public-url`, `already-published`, `stale-draft`,
    `not-published`. Same cookie/Origin/JSON rules as every mutation (401 / 403 / 415).
  - `GET /api/bots/:slug/share/draft.json?removed=b1,b3` → the staged draft as a downloadable template file
    (`application/json; charset=utf-8`, `attachment`, `no-store`); 404 when nothing is staged, 400 for a `removed` id the
    draft does not carry. The way to hand a template over without a public address.
  - `GET /api/memory` → `{user:[notes], bots:{slug:[notes]}}`; `GET /api/usage` → `{total, bots:{slug}}`
    (`total` = `harness.usage()`, all conversations; `bots` = each bot's own ledger)
  - `GET /api/usage/report?from=YYYY-MM-DD` → one week (Monday–Sunday, owner's time zone) of the usage ledger
    (`<dataDir>/state/usage/`): `total`, `apiCost`, `days`, `byBot`, `byModel`, `bySource`, `plans`, `limit`, `names`.
    Every totals group (`total`, `byBot`, `byModel`, `bySource`, `plans`) also carries `cacheShare` (`cacheRead /
    (input + cacheRead + cacheWrite)`) and `cacheMisses`: the calls that got **no cache benefit** — prompt of at least
    2048 tokens (`CACHE_MISS_MIN_PROMPT_TOKENS`, a heuristic: Anthropic and OpenAI cache from about 1024, and 2048 is
    where the arithmetic starts to matter) with less than half of it read from the cache. That is a measure of benefit,
    not of provider health: a provider that never reports `cacheRead` (groq, mistral, xai and others without prompt
    caching) reports every large call as a miss, and is meant to — excluding it would hide the truth that it gets no
    cache benefit at all. A folded past month counts its group once. `node scripts/cache-misses.ts <dataDir> [bot]`
    reads those numbers back from the stored entries and names the prompt section or tool change before each miss.
    `GET /api/settings/spend-limit` → `{monthlyUsd, spent, month, resetsOn, reached}`; `PUT` with `{monthlyUsd: number | null}`
    (more than 0, at most 1,000,000; `null` = Off). A message while the limit is reached is a 409.
  - `GET /api/bots/:slug/stream` — Server-Sent Events: `snapshot` first (`{entries, live, gap, nextBefore?}`), then
    `update` (`{entries, live}`), `end` (`{reason}`); `id:` = newest entry id; heartbeat comment every 15 s.
    Reconnect with `Last-Event-ID` (or `?lastEventId=`) to get only newer entries; `gap: true` means more happened than
    the stream window (500 entries) holds: refetch through `…/messages`. At most 64 streams; each closes its
    `conversation.watch()` when the client leaves.
  - **Runtime durability & media (`#33`–`#36`):**
    - Images use `createNodePiImages` + `createFitImagesExtension` (`@earendil-works/pi-durable/images/*`) to resize tool images before commit and drop idle buffers.
    - MCP connectors guard direct declarations with `isMcpInputSchemaDeclarable` (routing undeclarable schemas to codemode), expose `ToolNamespace.pending` during reconnects so unrelated tools run immediately, and use compact codemode API catalogs.
    - Custom AI providers in Settings › AI accounts support OpenAI- and Anthropic-compatible endpoints, model discovery, and per-model `contextWindow` / `maxTokens` overrides.
    - Background jobs stream live transcript updates via `GET /api/bots/:slug/jobs/:id/stream` (SSE reusing `serveStream`, no session cookie refresh) and support optional per-bot defaults (`PUT /api/bots/:slug/job-model`, stored on `BotRecord.jobModel`) and per-job overrides (`job.start` `model`, snapshotted on `JobDoc.model`).
    - Image generation (`generate_image`, `replay: "unsafe"`) is offered only in 1:1 owner chats when Computer is not *Never* and an image provider is connected (`openrouter`/`radius` via `pi-ai`, or `api_key`-only `google` `gemini-3.1-flash-image` / `openai` `gpt-image-2.6-flare`). Images are validated with `sniffFile` (PNG/JPEG/WebP only), capped at 5 MiB (`LIBRARY_INLINE_MAX_BYTES`) and 4 images per run (including parallel calls), written symlink-safely to `<workspace>/<slug>/generated/`, recorded via `usage.recordImage`, and rendered inline in chat with Lightbox support.
    - Notification cooldowns, dedupe keys, pending notifies, and `seen` markers live in `data/state/notify.sqlite` (`0600`); Web Push deliveries enqueue into `data/state/push-outbox.sqlite` (`0600`) with exponential backoff retry and dead-letter handling (`PI_BOT_PUSH_SUBJECT` forwarded by `pot service install`).
    - Focus-gated seen reporting: `web/src/useSeen.ts` and `web/sw.js` require both visibility and focus (`document.hasFocus()` / `client.focused !== false`) so unfocused desktop windows do not swallow phone push or clear badges.
  - Entry DTOs: `user`, `ask` (`from` = asking bot), `ask-reply` (`from`, `text`, `askId?`), `ask-cancelled` (`from`,
    `outcome`), `stopped`, `assistant` (`text`, `toolCalls`, `error?`), `tool` (result shortened to 500 chars), `reset`.
    `live`: `{busy, partial?, tools, failure?, retry?}`. All text is model/tool/bot output: clients must escape it.

## Web UI (M2b)

A small React app (TypeScript/TSX in `web/`; `marked` + `lowlight` for Markdown, no UI framework) served by the same server at `GET /`.

```sh
npm run serve        # = npm run build:ui && node src/server.ts; prints the one-time sign-in link
npm run build:ui     # only the bundle: esbuild → dist/ui/{index.html,app.js,app.js.map,app.css} (gitignored)
```

- **Build:** `npm run serve` always builds first (a few hundred ms), so the UI is never stale; the server itself does
  not build. Started directly with `node src/server.ts` and no `dist/ui/`, `GET /` answers 503
  "run `npm run build:ui`" (the API keeps working). Files are read per request: `npm run build:ui` while the server runs
  takes effect on reload, no restart.
- **Sign in:** open the link the server prints (once, 10 minutes), or run `pot login [--open] [--token-only]` on the
  host to mint a fresh link/token without restarting. The landing page sets the cookie and goes to `/`. Without a valid
  cookie `GET /` is a plain **401** page with a no-JS `POST /signin` token form (keeping pasted tokens out of URL query
  logs; `/signin` sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer`); `/app.js`, `/app.css` and the API
  are 401 too. If the cookie expires while the page is open, the UI shows "open the sign-in link printed by the server".
- **Log out:** **Log out** in the account menu (the avatar button at the bottom of the sidebar) calls `POST /api/logout` (same Origin/JSON rules as every POST), which sends
  `Set-Cookie … Max-Age=0` and deletes that session from `data/state/sessions.json`, so a copied cookie stays dead after a
  restart. **Settings › General › Account › Sign out everywhere** asks first in a confirm dialog, then calls `POST /api/sessions/revoke-all` (same rules, needs a
  session) and ends every session — this browser and every other phone or computer — and every unused sign-in link, then
  shows the signed-out screen. A live chat stream that is already open ends at its next heartbeat (15 s).
  Rotating `data/state/owner.key` also signs everyone out.
- **What it shows (M2.2b, M2.7; the rules are `docs/design.md`, enforced where mechanical by `test/web/design.test.ts`):** two
  places. **Sidebar** (272 px by default — drag its right edge or use ←/→, Home/End, double-click to reset, 220–420 px,
  remembered per browser; ⌘B folds it into a 64 px rail of avatars, and dragging the edge back out unfolds it; a drawer
  below 768 px): no title and no New bot button (P1a of `docs/grok-parity-plan.md`; the tab title is still Pot), the main
  bot as the first, centred tile, the **pinned bots as tiles** (a 40 px avatar with the name below; hover or focus shows a
  small card with the start of their last answer), then one flat list of the other bots in the order the server derives
  (did not finish → working → the rest; no section headings), then a collapsed **Hidden** group. Two round buttons at the
  top right: **Search** opens the **⌘K palette** (also Ctrl+K, from anywhere including the composer) — a field
  "Search bots, messages, settings…" over **Bots** (every bot, a hidden one tagged, with its latest sentence),
  **Messages** (full-text Vietnamese-folded search via `GET /api/search`, jumping to the matching entry in chat), and
  **Actions**
  (New bot, Settings, General, Permissions, Usage, Keyboard shortcuts, each bot's settings); **⌘/** (Ctrl+/) opens the keyboard shortcuts, **⌘1–9** (Ctrl+1–9) open the n-th bot of the sidebar; the filter ignores case and accents, ↑/↓/Home/End
  move, Enter opens, Esc closes, and nothing matching says "No results" — and **"+"** opens the New bot dialog. A row is an
  avatar (initial on one of 8 fixed colours picked by a hash of the address; a pulsing green dot = working, a red ring =
  didn't finish; the main bot's avatar also carries a small star, named "Main bot"), the name, one plain sentence (what it is
  doing, the start of its last answer, or "Say hello" — never the role or the address), and the time ("now", "12m", "3h",
  "Mon") or, when it finished something while you looked at another bot, a blue dot (last-seen per bot in `localStorage`
  `pibot.seen`). Directly under **Needs you** and above the bot tiles in the wide sidebar (not in the compact rail),
  **Done while you were away** lists finished or failed background jobs and scheduled routines from the last 7 days that
  finished after the last entry recorded as seen for that bot (`GET /api/desk`, a line under the heading counts them, e.g. "1 didn't finish · 3 done"; rows that did not finish come first so the 5-row cap never hides one, then "Show N more" up to 20;
  cancelled jobs, test runs, weekly reviews, skipped runs, "nothing new" runs, hidden bots, and bots never opened are left
  out); clicking a row jumps to that task in the bot's chat, and viewing the chat clears its rows once the seen report
  is acknowledged. On a phone the menu button that opens the drawer carries a dot while Needs you or this list has anything. The list is polled every 4 s; the open bot is live. **Group chats** (milestone G1, `docs/design.md` §13) are rows
  above the bots' list, newest first: a stacked avatar of up to 3 of their bots (+N beyond), the title, one sentence and the
  time or a blue dot; their menu is **Members** and **Delete** (the bots stay). The header pill says "Scout is working · 12s",
  "Ready" or "Scout didn't finish"; type `@` in the composer to pick who answers (with no `@`, the main bot does; in a group of up to 3 bots the others may then add a message or stay silent, and a bot that `@`-mentions a teammate asks it, at most 6 replies per message); **New group chat** is in the ⌘K palette. At the bottom, one row: the account avatar, whose menu
  has **Usage**, **Settings**, a line, **Log out**, then the **Connect apps** pill (a dialog of the owner's MCP connectors and the
  app catalog — Todoist, Notion, Linear, Gmail, Google Calendar, Google Drive and Google Sheets; see "Google apps (M10)"). The 64 px rail keeps its own stack: **Add new
  bot** (+), Connect apps, the account avatar. **Chat** (one 760 px column): a 56 px header holding one centred bot pill — the avatar, the name and the status
  in words ("Working · 12s", "Ready", "Didn't finish"); there is no About button (P1a), the bot's page is reached from its row
  menu's **Settings…**, the account menu and ⌘,. **Settings** is a centred dialog over the dimmed chat (the chat stays mounted and on
  screen behind it, so its draft, scroll and live stream are kept, but it is inert while the dialog is open) — see the next bullet. **New bot** is a dialog (focus-trapped, Esc closes): Name, What should it do?, Websites it may open (Default /
  None / These); the address is derived from the name and editable. **Naming suggestions (M2.2c):** under What should it do?,
  up to 4 starter chips (Iris the researcher, Daedalus the coder, Kalliope the writer, Themis the reviewer, …) fill both the name
  and the role when tapped; names already in use are not offered; the name is capped at 120 characters and a name another bot
  already uses is refused ("Another bot already uses this name."). Light and dark follow the system
  (`prefers-color-scheme`); no divider lines, tokens in `web/styles/tokens.css`. "Load older messages" pages `/messages?before=`
  and keeps paging through short or empty pages while `nextBefore` is set.
- **Settings (M2.7; spec `docs/settings-design.md`, code `web/src/Settings.tsx`, `SettingsPages.tsx`, `BotPage.tsx`, routing in
  `web/src/settings.ts`).** Every setting lives here; the right-hand bot panel is gone. Ways in: the **Account** button →
  Settings, **⌘,** (Ctrl+, elsewhere), and **Settings…** in a bot's sidebar menu.
  It is a **dialog** (a native `<dialog>` opened with `showModal()` through `web/src/Modal.tsx`, so the browser makes the page inert and keeps the focus inside; named by the page's heading; Esc is App's own rule, which stands down for a field, a menu or another dialog): the chat behind it is dimmed and
  inert, the close **×** and **Esc** return to the chat that was open and give the focus back to what opened it. The address bar
  follows the page (`#/settings/general`, `#/settings/bots/<address>`, `#/settings/permissions`, `#/settings/usage`), so reload and
  the browser's Back work. Pages:
  **General** — labelled groups of rows (label left, control right): **Appearance**; **Bots** with **Timezone** (and Import Memory), a button "Auto-detect
  (Asia/Saigon) ▾" that opens a popover with a **Search timezone** field and every time zone A–Z ("Auto-detect" first), each row
  showing the time there now and a ✓ on the chosen one (↑/↓ and Enter, Esc closes the popover only; saved with
  `PUT /api/settings/timezone`, so every routine moves with it); **On your phone** (Notifications and Quiet hours); **About** ("Your data stays on this computer." and the version); **Account** (Sign out everywhere); **Bots** (one entry per bot:
  main bot, pinned ones, the rest) — each bot's page has **About** (avatar, name, address; **What it does** and **Tools** fold), **Notifications**, **Model**,
  **Routines**, **Memory** (`/api/memory`), **Connected apps**, **Safety** (**Computer access** menu; **Websites it may open**:
  removable chips + an add field, `PUT /api/bots/:slug/hosts`, "Use the default list" / "Use its own list", locked while the
  bot works, `*` reads "Any website"; **Responsibility**), **Usage**
  (this bot's weekly ledger totals and source split, including group chats, from `/api/usage/report`), a closed **Chat length** fold (`GET /api/bots/:slug/context` and `POST /api/bots/:slug/compact`, `docs/tech-layer-design.md` Slice 2 — honest context measurement, inline SVG bar when measured, and idempotent durable **Compact now**), and a **Danger zone** (**Start over**, the old reset with a confirmation; **Delete bot**, not for the main bot);
  **Computer** (this server's state, address and version, Secure access, and a closed **Run trace** fold — `GET|PUT /api/settings/trace`, `GET /api/traces`, `GET /api/traces/:id`, `docs/tech-layer-design.md` Slice 3: the "Record runs" switch, bot/error filters, 20/page paginated run list, in-place step timeline with inline SVG timing bars, and cross-bot handoff chips under Layer-2 closed projection); **Permissions** (the requests waiting for your Allow once / Deny first and only when any wait, the Autonomy dial — three stops that set the Approvals mode and the Computer rule together, with a preview of what runs and what asks — then under More options the Approvals mode and the "Run commands and change files" rule, the rules in plain words, and one bot's decision
  history folded, from `GET /api/approvals` and `GET /api/bots/:slug/approvals`); **Usage** (the connected subscriptions, then a monthly spend limit for API keys — Off or a dollar amount; when it is reached new chat messages and routine runs do not start, a running turn stops after its current step, and the chat shows a card linking here; it starts again on the 1st in the owner's time zone), then this week by day, bot, provider/model and source, whose chart and By source / By bot toggle are not drawn while the week has no calls, and the By bot and By provider and model tables folded under **Details by bot and model**). Below 768 px the
  dialog fills the screen, the nav is the first screen and a page opens full width with a back arrow. Focus moves to the page's
  heading when a page opens and stays inside the dialog until it closes.
- **Chat timeline (M2.2a; spec `docs/ux-tool-groups.md`, model in `web/src/turns.ts`):** written for non-technical readers.
  A **turn** is one message of yours (or one question from another bot, labelled "From <bot>") plus everything the bot did
  until the next one. Your messages are bubbles; the bot's **answer** (the text after its last tool call) is plain prose in
  one 760 px column, rendered as Markdown. What the bot did is a list of **steps** in plain words ("Looked at 3 files",
  "Ran a command", "Opened example.com", "Asked scout"; consecutive reads/edits/notes merge into one row; text before a
  tool call is muted "commentary" inside the steps). A finished turn is **folded** to one summary line ("Edited 2 files and
  ran 3 commands") with a footer "Worked for 32s · Show steps" and a "Copy answer" icon button (label for screen readers and
  a tooltip on hover/focus). The running turn shows its
  steps live as quiet one-liners, a status line with a shimmer and the elapsed time, the streamed answer text, and — while
  an `ask_bot` (or, in old transcripts, `team_ask`/`subagent`) runs — a pill above the composer ("Waiting for scout…", "1 helper working"). Step errors stay
  muted inside the steps; known causes are explained: a blocked network request says "This bot isn't allowed to open
  <site>. Add it under Websites it may open." with an **Edit websites** button that opens the bot's Settings page at that section with
  the add field focused; a busy teammate says "<bot> is busy right
  now — try again in a moment." A turn with no answer says a plain sentence with **Try again** (re-sends your
  message), and older failed turns say only "Couldn't answer this one." — technical failure details go to the server's
  stderr log instead of the chat UI. There is one plain-language view (no Simple/Detailed switch); clicking an individual
  step row after **Show steps** opens a lazy detail panel showing the tool name, server-redacted arguments, and duration
  when recorded (`docs/tech-layer-design.md` Slice 1).
- **Choices (`docs/cards-design.md`):** a bot can end its answer with clickable options (one pick, several with **Done**, or **Something else**) or propose what it should do with **Apply** / **Discard**; a new bot created without a role greets first and offers roles that way (`src/core/cards.ts`).
- **Question card and Retry:** when an answer ends with a lettered list (`A. …` to `E. …`, 2–5 short options) the chat adds a button per option and **Something else** under it; the text itself stays as written. A pick is sent as your own message. ⋯ on the bot's last answer offers **Retry**, which asks your last message again (`web/src/question-card.ts`). The lead bot's prompt tells it to write such lists.
- **Composer (§7):** one raised pill with an auto-growing field and a round **Send** button, which is a round **Stop** button
  while the bot works and nothing is typed (typing while it works shows Send: Enter or Send **adds the message to the
  current task**, with a visible hint; there is no "Queue" button — the API still accepts `mode: "messages"`). The
  placeholder follows the state ("Message Pi Bot" / "Add to what Pi Bot is doing"). No Reset here: it is **Start over** in the bot's
  Settings page (Danger zone). **Slash guard:** a message that starts with `/` is never sent to the model (the terminal app's commands do not exist
  in the web chat): `/bot hosts …` shows "That's a terminal command. To change which websites Pi Bot may open, use Settings → Pi Bot →
  Websites." with a button that opens that section of its Settings page; any other `/…` shows "Commands only work in the terminal app." with
  Dismiss; the text stays in the field. Logic: `web/src/composer.ts` (`guardSlash`, unit-tested).
- **Reliability:** each send carries a client-generated `requestId` (reused if the same text is retried after an error), so a
  retry never posts twice. The stream reconnects with backoff and `?lastEventId=<newest entry id>`; on `gap: true` the
  chat refetches the newest page. All server text is rendered as React text children or attribute values (no raw-HTML API; a
  test greps `web/src`). **CSP** on every HTML page: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self';
  img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` (no inline script/style). Only four
  fixed paths are served (`/`, `/app.js`, `/app.js.map`, `/app.css`; `Cache-Control: private, no-cache` + `ETag`).
- **Limits:** one chat stream per open tab (server cap 64); tool output is shown shortened to 500 characters (server
  side); no attachments, approvals (M3), routines or bot editing (the role is shown, not editable; avatar colours are
  derived, not stored); the memory section is read-only; `Log out`
  does not close other tabs' open streams until their next request. Not tested in a real browser by the automated
  tests: they cover the server, the build, the state module and a server-side render of the components
  (`test/web/render.test.ts`: every entry kind and live state, hostile text escaped, the folded/running timeline,
  the websites section; `test/web/design.test.ts`: token contrast, vocabulary, sidebar/new-bot/empty-chat markup, slash
  guard, sidebar and form logic; `test/web/settings.test.ts`: hash routing, the Settings dialog and every page, the account menu,
  the ⌘, / Esc rules, per-bot usage rows, the time zone picker's markup; `test/web/timezone.test.ts`: the zone list, the search,
  the time in a zone and the picker's keys; `test/web/palette.test.ts`: the ⌘K palette's filter, its groups and rows, its keys
  and the shortcut; `test/web/rooms-ui.test.ts`: group chats — sidebar row and stacked avatar, rail words, header pill, messages and
  `@` chips (browser rule vs the server's parser), palette rows, New group chat dialog and the room pane's Members, vocabulary) and the pure turn model (`test/web/turns.test.ts`). Clicking (fold, Copy, Try again, the Settings page and its focus moves, ⌘, and Esc, the browser's Back, the narrow layout, the dialog's focus trap), the
  shimmer/spinner, the composer's auto-grow, scroll-following, the stream client, reconnect and paging run only in a browser
  and are covered by typecheck alone (screenshots were not possible: real-browser behaviour is unverified).

### Markdown in assistant text

Assistant answers, commentary and the live partial text render through `web/src/markdown.tsx`: `marked`'s Lexer → React
elements (never HTML), code highlighted by `lowlight` (common languages; `web/src/Code.tsx`; token colours are CSS classes
in `app.css`, light and dark). The approach is copied from earendil-works/pi `apps/p2/src/web/Markdown.tsx` / `Code.tsx` (see
the attribution comments). Supported: paragraphs (a newline is a line break), headings (`#` renders as a third-level heading
so the answer stays page text), bold/italic/strikethrough, inline code, fenced code with a language label and a Copy button,
lists (nested, numbered with a start, task lists), quotes, rules, **tables**, links. Links get an `href` only for `http`,
`https` and `mailto` (anything else — `javascript:`, `data:`, relative — shows its label as plain text) and open with
`target="_blank" rel="noopener noreferrer"`. **Images are never loaded**: they become a link named by the alt text. **Raw HTML
is shown as text** (no tag whitelist). Unclosed markers (`**x`, an unterminated fence or link — typical while text is still
streaming) stay literal until they close; an unclosed fence is already a code block. A streaming message re-parses only its last
block. **Your own messages and `pibot.ask` questions are not rendered as Markdown** (shown as written). Tests:
`test/web/markdown.test.ts` (renders through esbuild + `react-dom/server`; includes a seeded fuzz and 200 KB adversarial inputs,
each well under 1 s).

## Google apps (M10)

Gmail, Google Calendar, Google Drive and Google Sheets connect to Google's hosted MCP servers (`/mcp/v1`) through one
Google Cloud OAuth client that you create once (`docs/google-design.md`).

- **Public https address required (D5):** Google sign-in and **Google setup** require an `https://` address with a
  public hostname (plain HTTP, raw IP addresses, and `.local`/`.lan`/`.home`/`.internal` names are refused by the
  pre-check before setup starts).
- **Owner setup:** open **Connect apps › Google setup** (from the sidebar's **Connect apps** pill, or Settings ›
  Permissions › Open apps). Use **Open Google setup** to open Google's Personal-mode quick-setup link (Personal mode avoids
  External / Testing's 7-day token expiry), add the four redirect addresses shown with Copy buttons
  (`https://<your-address>/api/connectors/oauth/callback/{gmail,google-calendar,google-drive,google-sheets}`), then
  drop the downloaded `web` JSON file (missing redirect addresses and Desktop `installed` files are refused) or paste
  the Client ID and Client secret into the two fields. The secret is stored in `<data>/state/vault.json` (`0600`) and
  never returned again (only the Client ID and the secret's last 4 characters are shown). **Test connection** checks
  your address, the saved client and whether each app's last sign-in worked; it sends nothing to Google.
- **Read access by default:** each app asks Google only for its read-only scope (`gmail.readonly`, `calendar.readonly`,
  `drive.readonly`, `spreadsheets.readonly`). When you enable a Google app for a bot, only its preset read tools start
  on; write tools start **Blocked**. You can set each one per bot to **Needs approval** (a one-shot approval card),
  **Auto-review** or **Always allow**, subject to your Approvals settings.
- **Not verified yet:** whether Google's hosted MCP servers refuse write calls made with a read-only sign-in (and
  which status or text they return), as well as the full shipped UI flow against a live personal Google account, are
  not yet verified (`docs/google-design.md` §8; live checklist in `docs/google-real-check.md`).
- **Doctor:** `node scripts/google-doctor.ts [https://your-pi-bot-address]` (defaults to `PI_BOT_PUBLIC_URL`) runs
  the same setup check as **Test connection** from the terminal without printing secrets or tokens.
- **Disconnect doesn't revoke:** pressing **Disconnect** on an app—or **Remove Google setup**, which disconnects all
  four—forgets the saved tokens locally, but does not revoke pi-bot's access at Google. Remove access manually at
  `myaccount.google.com`.

## Sandbox (default)

By default the coding tools (bash, read/write/edit) run inside a per-bot **Gondolin Linux
micro-VM** (`@earendil-works/gondolin`, krun backend on macOS arm64, or on Linux x64 with read-write `/dev/kvm`
and glibc 2.36 or newer, e.g. Debian 12 or Ubuntu 24.04 — the packaged Linux runner does not start on Ubuntu 22.04),
or QEMU 7.2 or newer on Linux arm64, on Linux x64 without usable KVM, and with `PI_BOT_SANDBOX_VMM=qemu` (slower without KVM; the VM boot took
about 23 s on a no-KVM Ubuntu 24.04 arm64 host and about 9 s in a Debian 12 x64 container without `/dev/kvm`
(8 vCPUs), later commands
0.1 s or less), reached through a pi-env
daemon in the guest. Tool results match the local environment, so tools need no changes; the VM
boots lazily on the first tool call (~0.6 s warm). Properties:

- Files written to the guest's disk (e.g. `/opt`, `/usr/local`) survive a restart; `/root`, `/tmp`, `/var/tmp`,
  `/var/cache` and `/var/log` are scratch space (gondolin mounts them as tmpfs) and are emptied on each VM start.
- `/workspace` in the guest is the bot's own `data/workspace/<bot>` — guest writes are visible on the host, and a
  bot cannot see another bot's workspace.
- The guest gets a fixed environment (including the CA-bundle variables, so Python `requests` in a venv trusts the sandbox's certificate and its sends reach the approval gate); host env vars (secrets, `PI_BOT_*`) never reach it.
- The guest cannot see host files (`~/.pi/agent/auth.json`, `data/state/model-auth.json`, `/Users`, …) — only `/workspace`.
- HTTP(S) egress is restricted to the allowlist (per bot, see below); internal/LAN ranges are blocked.
- **Sending is asked first (M3b) & durable approvals.** Any request that is not GET or HEAD to an allowed host is refused by the launcher's
  request policy with a plain 403 ("sending data to <host> needs the user's approval…"), logged to
  `data/state/egress/<bot>/` (`0700`/`0600`): uniquely active bash runs stamped via `active-run.json` (`active-run.json.lock`,
  dead-PID pruning) write to `blocked.<runId>.jsonl`, legacy unattributed attempts go to `blocked.jsonl`, and overlapping
  concurrent runs (`runId: ""`) write to `blocked.ambiguous.jsonl` so scoped `takeBlocked(dir, { runId })` never steals or
  rewrites ambiguous lines (overlapping ambiguous sends return 403 and stay uncarded, fail-safe against cross-run hijack,
  until `takeBlocked` sweeps orphaned per-run, ambiguous, and stale `.taken-*` files older than 1 hour).
  Each attributed refused attempt becomes one approval card per distinct method/host/path in the bot's chat (`src/core/approvals.ts`, `pibot.approval`).
  `Allow once` writes a one-shot grant to `data/state/egress/<bot>/grants.json` (serialized cross-process via `grants.lock`,
  atomic temp rename + `flushDir`) for exactly that method, host and path-and-query (30 minutes, consumed by the first matching request;
  another path on the same host asks again); `Deny` writes nothing. Computer (`bash`/`write`/`edit`) and MCP connector approval gates
  use native `pi-durable@1.10.0` parked calls (`beforeTool` returning `{ sleep: { signals: [...] } }` keyed by `ApprovalDecisionSignal`)
  so pending calls hold zero active invocation, survive restarts, and wake in-place via `tx.signal(...)` (before `appendDecision`).
  A durable denial circuit breaker (`src/core/approval-breaker.ts`, `DenialBreakerDoc`, threshold `3`) stops repeated retries per
  scope across computer, egress, connectors, memory, `web_fetch`, Vault logins, and all `browser` approval gates; parked scopes
  reset when `runFirst` changes or on idle denial, while non-parked scopes persist until the next user message or explicit Allow.
  At most 5 cards per command; further blocked sends are one "N more" note. A new message in a 1:1 chat cancels that chat's
  pending cards and revokes the unused grants of all its cards, allowed ones too. A grant belongs to the chat that raised its card (card ids restart in every chat), so a cancel, expiry, denial or Allow in one chat never touches the bot's grant in another; a grant file written before that is matched by card id alone and lapses within its 30 minutes. In a group chat a message does this only
  for the bots it addresses (its mentions, else the default bot; a mention inside the quoted part of a reply does not address a bot), deleting the group chat cancels every member's cards, and Stop in a group chat cancels the cards raised in turns you did not address (one bot handing to another, or a bot speaking up) (a card from your own message stays)
  (`docs/group-chat-design.md` §19). Reads pass. A GET query string can still carry data, and so can a WebSocket upgrade (it is
  a GET): the allowlist stays the control for both. The gate lives in the launcher, so `PI_BOT_SANDBOX=off`
  (tools on this computer) has no gate at all. `docs/m3b-spike.md` has the measurements. A crash inside the Allow's side
  effects is repaired at startup (`recoverAllowedCards`, `src/core/approvals.ts`): a card left `allowed` without
  `grantWritten` gets its grant written and its retry submitted (or re-signaled if parked); a card that is flagged but whose `approve:<id>` retry
  never landed gets only the retry, never a second grant (its one-shot grant may already have been spent by the gate).
  Either way the work resumes instead of the card sitting `allowed` with no button. For the one-shot kinds the flagged
  repair is bounded to the grant's own 30-minute window, so an old history wakes nothing; a login card is not bounded,
  because its vault grant is remembered rather than one-shot (decision D1) and its retry still works however long the
  server was down. A Stop mark that landed in that window still leaves no grant.
- **Answering a card (M3b; the chat shows it, the sidebar says "Waiting for your OK").** Over HTTP: `POST /api/bots/:slug/approvals/:id` with `{ conversation, decision:
  "allow" | "deny" }` answers a card and returns it (`conversation` = where it was raised); a replay, or a card already
  decided, cancelled or expired, returns its current state (a late Allow on an expired one still grants and retries); 404
  unknown bot, card or conversation, 400 bad body. `GET /api/approvals` lists every pending card of every bot and room
  conversation (cards past their TTL are expired on read and left out), which is also how a client knows a bot is
  waiting for an OK. `GET /api/bots/:slug/approvals` is that bot's decision log, newest first, at most 200. In the chat a
  card is an entry `{ kind: "approval", approval }` carrying its current status, and a decision reaches an open stream as
  `{ kind: "approval-update", approval }` (written in the decision's own commit, once per card). "Start over" cancels the
  chat's pending cards like a new message does, and the two list routes store nothing when no card is due.
- One VM and one raw root disk per bot at `data/state/vm/<bot>.raw`, in a 0700 directory, guarded by a
  launcher lock (a launcher still closing its VM is waited for up to 10 s; after that a second launcher on the same disk fails loudly). The VM runs in its own process group, so a terminal Ctrl-C reaches the CLI but not the VM; the CLI aborts the in-flight tool and then closes the VM.

Environment:

- `PI_BOT_SANDBOX_VMM=krun|qemu` — pick the VM backend. Default: krun on macOS arm64 and on Linux x64 with read-write
  `/dev/kvm`; qemu on Linux arm64 and on Linux x64 without usable KVM (picked by itself; run once in a Debian 12 x64 container without `/dev/kvm`, see PLAN.md M11).
  `qemu` can also be selected on Linux x64 with glibc older than 2.36 (QEMU 7.2 or newer is required; Ubuntu 22.04
  ships 6.2, too old). Setting `krun` keeps krun even without KVM, and preflight then refuses with the KVM fix.
- `PI_BOT_SANDBOX=off` — run the tools **unsandboxed on the host** instead (prints a warning).
  The bash tool still does not inherit the host env (fixed allow-list only).
- `PI_BOT_ALLOW_HOSTS=a.com,b.org` — comma-separated HTTP(S) allowlist for the sandbox
  (patterns with `*` allowed; `*` alone = open egress, internal/LAN ranges still blocked).
  Default is empty: **no egress at all**. This is the **global** list; a bot without its own list uses it.
- **Per-bot allowlist:** `/bot hosts <slug> …` (CLI) or `PUT /api/bots/:slug/hosts` (API / the UI's hosts line) gives one
  bot its own list, stored in the bot registry (`pibot.bot` v2; older state migrates to "inherit"). The effective list is
  the bot's own if set (even `[]` = no egress), else the global one. Entries are host names or patterns (`example.com`,
  `*.github.com`; lowercased, ≤ 64 entries, no scheme/port/path); `*` (open egress) must be given explicitly, `**`/`*.*` are
  refused. A `*` anywhere matches any characters, dots included: `example.*` also allows `example.evil.com`, `*.com`
  allows every .com host — prefer exact names or `*.domain.tld`. Matching is linear-time (no regex), so no pattern can
  stall the VM's request filter. A change is refused while the bot is busy; on success the bot's VM is closed (the old launcher must exit
  first, it holds the disk) and the **next tool call boots a VM with the new policy**. The team roster in the prompt does not show hosts.
  With `PI_BOT_SANDBOX=off` the list is stored but nothing enforces it.

Preflight failures (unsupported platform, missing krun runner, glibc older than 2.36 or no usable `/dev/kvm` on
Linux for krun, a missing or older-than-7.2 QEMU for qemu, or missing guest image) refuse to start
with a clear message; a VM boot failure surfaces as an error on the first tool call, and so does a boot that takes
longer than 60 s (the next tool call boots again). Either
way there is no silent fallback to unsandboxed tools — use `PI_BOT_SANDBOX=off` to opt out
explicitly.

## Bot responsibility

In Settings, choose a bot and fill in Responsibility under What it does: its goal, how to check the result,
what it may do on its own and when it must ask first. Save explicitly, or Clear to remove it. Wait until the bot
has finished working before saving. These standing instructions apply to its next turn, survive restarts and never
bypass website or app approval rules. They do not start jobs automatically. For ongoing goals, the lead can draft
these fields for you to confirm and save in settings; it cannot save them itself.

## Develop

Use Node.js `>=24.24.0 <25` or `>=26.15.1` (the LTS lines tested in CI).

```sh
npm ci --ignore-scripts
npm run dev -- --faux
```

Open the one-time sign-in link in your terminal. Dev runs the server at
`http://127.0.0.1:8789` (`PI_BOT_PORT` overrides the port) and watches the web
sources and static assets. Refresh the browser after an edit. The dev build
skips service worker registration so the app can pick up each rebuild. Restart
the command after a backend edit.

The faux model returns a local reply without provider credentials or model calls.
Use `npm run dev` to work with real models and configure them in Settings › AI accounts, or set
`PI_BOT_AUTH` to a separate development auth file (by default pi-bot stores credentials in
`<dataDir>/state/model-auth.json` at `0600` and never touches `~/.pi/agent/auth.json`). Each run creates temporary
data, an auth file by default, and UI output, then removes them on shutdown.
Dev uses the [sandbox](#sandbox-default) by default. On a host without the VM
runner, use `PI_BOT_SANDBOX=off npm run dev -- --faux` to opt into running tools
on the host for local development.

```sh
npm run check                      # Biome, the import-direction rules (scripts/check-imports.ts) and TypeScript
npm run build:ui                   # production UI bundle in dist/ui/
npm test                           # full suite, with real VM tests skipped by default
npm test -- test/web/api.test.ts    # one or more test files or quoted globs
PI_BOT_VM_TESTS=1 npm run test:vm   # sandbox tests (boot a real VM; macOS arm64, Linux x64 + KVM, or Linux arm64 or x64 + QEMU 7.2+, + network)
```

The default runner uses up to four isolated file processes and a two-minute
timeout for each file and each test without its own deadline. The VM suite runs
serially with longer deadlines for boots and egress.

- `src/core/` contains the durable bot runtime, tools and stored state.
- `src/shared/` holds the pure modules the server and the browser bundle both import (vault input validation, the app
  catalog's presets, Google's error words and issuer). `npm run check` enforces the directions: `src/shared/` imports
  nothing outside itself and no `node:*`, `src/sandbox/` never imports `src/core/` or `src/web/`, `src/core/` never
  imports `src/web/`, and `web/src/` takes values from `src/shared/` only (a type import from server code is fine).
- `src/sandbox/` manages the per-bot VM. `src/cli.ts` is the REPL entry point.
- `src/server.ts` starts the server. `src/web/` serves the HTTP API, SSE streams and browser assets.
- `web/src/` contains the React app. `web/app.css` imports the styles in `web/styles/` (bundled into one served
  `app.css`, `docs/css-structure.md`); `web/` holds the static assets.

See `PLAN.md` for the roadmap and milestone status.
