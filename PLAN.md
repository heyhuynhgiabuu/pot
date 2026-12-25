# pi-bot — plan

A self-hosted team of personal AI bots, each running in its own Linux micro-VM, focused 100% on everyday personal use
(Phase B Vietnamese SMEs shelved 2026-12-08).

This file is short on purpose: what is done, what is next, what is open. Add new decisions here, dated, with the
owner's words.

## Now

**`v0.1.7` (`#55`–`#67`):** shipped Mobile UX/DX M1–M3 (`docs/mobile-ux-plan.md`: `visualViewport` safe areas, 2-tier Composer, Live Browser touch-drag + keyboard freeze, `Needs you` bottom sheet, 2-row voice dock, full-bleed sheets, menu viewport clamping, swipe drawer, `#55`, `#56`, `#57`, `#60`), Apple Continuity Phase 1–2 (`docs/apple-continuity-architecture.md`: unified `seen`/`unread` in `notify.sqlite` `#61`, ephemeral `/api/sync/stream` + `BroadcastChannel` leader `#62`, macOS Carbon global hotkey `#63`, scoped `devices.json` Bearer tokens `#64`, Hybrid Widgets v2 sidecar JSON + gated `pi.send` `#65`, Device tokens layout fix `#66`), plus bundled `html-widgets` skill, dead CSS token cleanup, in-memory live voice token expiry check, macOS widget write error preservation, and `v0.1.7` release docs (`#67`).

**Post-`v0.1.6` (`#52` + `generate_image`):** added live SSE transcript streaming and per-bot (`BotRecord.jobModel`) / per-job (`job.start` `model`) model selection for background jobs (`#52`, 0 new tools), plus the context-gated `generate_image` server tool (1 new tool, max 15 → 16) supporting `pi-ai` image providers (`openrouter`/`radius`) and direct Google Gemini (`gemini-3.1-flash-image`) / OpenAI (`gpt-image-2.6-flare`) API keys with symlink-safe `generated/` storage, 5 MiB cap, 4-image per-run cap, spend-limit checks, and inline chat rendering with Lightbox.

**`v0.1.6` (`#44`–`#51`):** added auth rate limiting, `PI_BOT_EXTERNAL_URL` device sign-in, and the VPS + `frp` + Caddy guide (`#44`, `#46`), zero-dependency WebAuthn passkeys (`#45`), encrypted backup of `passkeys.json` plus `Cmd+K` Vietnamese-aware full-text message search (`#47`), in-place Library Markdown editing with strong `If-Match` and inline `<document-comments>` review (`#48`), sandboxed opaque-origin HTML widget preview modal with `APP_CSP` (`#49`), lazy-loading of `JobCard`, routine cards, `ShareDeleteDialog`, and image optimizer with failure-gated `lazyScreen` resets and per-entry jump gating (`#50`), and final search/Library/widget polish plus `v0.1.6` release docs (`#51`).

**`v0.1.5` (`#40`–`#43`):** added iOS-reusable `PotCore` and Remote HTTPS server mode in `apps/pot-mac` (`#40`), upgraded to Gondolin `0.15.0` with HTTP `Range` `206` inline media players, `LibraryMediaModal`, `pot-alpine` custom VM image + `media-tools` skill, and ~35% prompt/tool-schema diet (`#41`), switched uploads to disk-streaming with a `100 MiB` playable-media / `20 MiB` general split cap plus narrow-viewport lightbox stacking and focus-restore fixes (`#42`), and pinned verified auto-download of prebuilt `pot-alpine` VM images (`vm-image-v0.15.0-1`) in `ensure-guest-assets.ts` with automatic offline fallback to stock Gondolin (`#43`).

**Hardening & `v0.1.3`–`v0.1.4` (`#33`–`#38`):** upgraded to `pi-images` (`createNodePiImages` + `createFitImagesExtension`), MCP `isMcpInputSchemaDeclarable` + `ToolNamespace.pending` + compact codemode catalogs (`#33`), custom AI providers with model discovery and context/output limit overrides (`#34`), SQLite-backed `notify.sqlite` / `push-outbox.sqlite` with retry backoff and signal-driven job/voice wakeups (`#35`), sticky 1:1 memory taint quarantine + compact index + lossless dreaming, native `pi-durable` parked approvals (`beforeTool` `sleep` + `ApprovalDecisionSignal`), file-locked atomic egress (`grants.lock`, `active-run.json`, `blocked.<runId>.jsonl` / `blocked.ambiguous.jsonl`), durable denial circuit breaker, focus-gated `useSeen`/`sw.js` (`#36`), edge-case hardening + `v0.1.3` (`#37`), and named revocable device sessions (`GET/DELETE /api/sessions`, `PotMac/1.0` macOS label) + `PI_BOT_EXTERNAL_URL` / `pot login --url` (`#38`).

**Phase A+ (`#211`–`#215`)**, clipboard image/video paste & inline image previews (`ace63f4`, `65bed51`), and
**Reliability, Lightbox & Starter Presets (`#216`–`#218`)** are shipped on `main` (silent routine fix, Markdown
`JobCard`, Quiet Hours, Memory CRUD & Skills UI, group chat rename/members, `.md`/`.csv`/`.tsv` Library viewer & file
delete, viewport-fit image lightbox, parallel connector restore with automatic/manual retry for unavailable
connectors, and 5 personal starter bot presets in New bot).

**Pot UI redesign (v5)** (`docs/pot-ui-redesign.md`, owner-approved 2026-12-07) is shipped across all four slices:
Slice 1 (`#206`: `Playful π Walker`, `π` Dock, hover edge pill), Slice 2 (`#207`: `Peeking Notch` navbar, rounded-square
Group Badge Frame), Slice 3 (`#208`: passive `onResponse` quota capture, inline Context & Quota ring, lazy popover),
and Slice 4 (visible `Pot` brand copy across HTML, manifest, auth, PWA, and i18n; remaining `stoa` CLI, launcher,
service, and SW identifiers were subsequently aligned to `pot` on 2026-12-08 while keeping `pi-bot` package/env vars).

App Packs Tier 1 + Tier 2 (`docs/app-packs-and-extensions-design.md`, Slices 1–4) and the Tool-Group / Permission Card
UI upgrades (`docs/ux-tool-groups.md`, Option A inline approval details, bounded scrollable steps drawer, P1/P2 audit
polish) are implemented on `main` (2026-12-05). **Browser Automation & Live Handoff** (`docs/browser-design.md`,
D1–D4 owner-approved 2026-12-05): Slices 1–4 implemented (zero-dep Raw CDP over `--remote-debugging-pipe`, in-process
DNS-pinned SSRF proxy, compact `@e1` AX-tree snapshots, `screenshot`, `tabs`, `viewport`, interactive `act` with
stale-`gen` & mutating-action Permission Cards, server-side Vault `fill_login`, workspace-contained `upload`,
persistent `0600` sessions + Bot Settings "Clear browser data", durable human `handoff`, CDP live screencast + Take
control SSE/HTTP API, lazy Live Browser Side Pane with adaptive full-bleed viewport & Expand mode, `web_fetch.login`
JS-form bridge, and bundled `site-playbooks` skill).

Settings layout revision 2026-12-02 (`docs/settings-design.md`) is done: all five slices merged, the last one
(`333d4c3`, #174) taking Usage, Vault and the phone layout, with Sign out everywhere asking first (#173).
CSS structure steps 1, 2, and 3 (cascade layers: `@layer tokens, base, components;`) are done (`c0e4b01` #167, `c1639d0` #191, 2026-12-06; `noDescendingSpecificity` is back on; `docs/css-structure.md`).

UI ideas taken from the Tavrix agent components (2026-12-04), after three advisor reviews and the screenshots: build
order (1) Autonomy Dial (merged `fb0d080` #193; `docs/autonomy-design.md`: three stops over the existing `mode` +
`computer` fields, no backend change), (2) Running Now (merged `77d99b7` #192; names, Open, Stop; list lazy-loaded; no
header pill, no Pause/Resume for jobs), (3) Away Summary (merged `23b7fee` #194) as a small Desk
upgrade (failed rows first before the cap, "1 didn't finish · 3 done" count line, a dot on the phone menu button); the
in-chat summary card, retry and clear-all are not built. The follow-up minors are merged (`630e51f` #195). Ideas only: no Tavrix code, own CSS and tokens, plain words.
The first idea, a Permission Request upgrade, was dropped after reading the code: the card already has a plain "nothing
runs until you answer" line, collapses to one quiet line after an answer, and every Allow is single-use except a Vault
login, the only lasting grant, which is removed in Vault (nothing else to revoke; the 5 s Undo in Needs you covers a
change of mind).

## Next (updated 2026-12-09)

1. **Owner checks (Phase A):** all complete (owner confirmed 2026-12-08).
2. **Personal Pot Đợt 1 (core polish):** complete (`#225`) — compaction calls recorded in the Usage ledger (`src/core/usage.ts`),
   Stop Slice 2 (`A → B → C` multi-hop cancel and pending cards left from finished asks), and Dependabot CI bumps (`#201`, `#202`).
3. **Personal Pot Slice 1 (security + personal workflows + push polish):** complete — MCP `<untrusted_app_data>` wrapping
   (`src/core/connectors.ts`), bundled `daily-brief` & `tracker-files` skills, and deterministic `"reply"` push cooldown +
   Quiet-Hours wakeup coalescing (`src/core/notify-policy.ts`).
4. **Conditional follow-ups (deferred until real usage asks for them):** T-15m dynamic-window meeting pre-briefs (`PollSchedule`),
   on-demand `Settings › Memory` "Suggest cleanup" modal. Permanently cut: commitment extraction into `Needs you`, ML interrupt
   budget, JSON declarative report DSL.
5. **Phase B (Vietnamese SMEs: M12–M17):** shelved (2026-12-08) to focus 100% on Personal Pot.

## Owner checks (Phase A complete — verified 2026-12-05 to 2026-12-08)

| What | How | Status |
|---|---|---|
| Google apps: OAuth, 1h refresh, `SERVICE_DISABLED`, Remove/Disconnect, write refusal on `gmail.readonly` | `docs/google-real-check.md` | done (2026-12-08) |
| Todoist, Notion, Linear through the shipped flow | `docs/app-catalog-design.md` checklist | done (2026-12-08) |
| Push on Chrome/device (`sw.js` `v5`, badge, Rex OSC 7501) | `docs/m7-design.md` | done (2026-12-08) |
| Secure access: Tailscale Serve, Funnel refusal, 2-min QR auto-hide | `docs/secure-access-design.md` | done (2026-12-08) |

## Status

| Milestone | State | Notes |
|---|---|---|
| M0 core loop, M0.5 sandbox, M1 team + memory, M2 web app | done | |
| M2.x UI, settings, Grok parity P1–P4 | done | |
| M3 routines + approvals, M3b egress approvals | done | |
| M4 files (attach, Library, image markup) | done | `docs/attach-files-plan.md`, `docs/info-pane-plan.md` |
| M5 skills + team work (`ask_bot` async, group chats G1–G4 with `@name`) | done | `docs/group-chat-design.md`; not built: `@name` in a 1:1 chat, report pages, Computer screen view |
| M6 share (S1–S6) | done | `docs/share-plan.md`; 5 personal starter presets in New bot (#218) |
| M6 Vietnamese UI | done | `docs/i18n-design.md` (v2): zero-dep lazy Vietnamese bundle (`web/src/i18n-vi.ts`), English / Tiếng Việt switcher in Settings › General › Appearance, static 100% coverage & jargon tests |
| M7 PWA + push | done | iPhone 15 Pro reply push + tap verified (2026-11-20); approval/room push & rotation checks open (`docs/m7-design.md`) |
| macOS shell (`apps/pot-mac`) | done (v1) | Swift 6 layered `PotCore` + `PotKit` (`WKWebView`, Menu Bar, `pot login` auto-sign-in, `host-bridge` v1); sliding 30-day sessions, 15 s approval push delay, immutable chunk cache, single-context `AudioWorklet` |
| M8 voice | done | `docs/m8-design.md`: Slices 1–4 complete (Antigravity inline dictation, server/local STT via Groq/OpenAI/Gemini/`whisper-cli`/`hex`, and two-way Live Voice via OpenAI Realtime WebRTC + Gemini Live WS) |
| M9 Telegram | removed (2026-12-08) | removed due to Vietnam ISP blocks, BotFather/SMS friction, and zero real-world usage; phone access uses PWA + Web Push + Tailscale Serve |
| M10 connectors, vault, app catalog, Google apps, App Packs (Tier 1 + Tier 2) | done | `docs/app-packs-and-extensions-design.md`; real-account checks open |
| M11 zero setup: model sign-in, install/update scripts, Linux x64/arm64 (krun or qemu), spend limits, secure access, one-command `bootstrap.sh` + `pot` launcher + user service | done | |
| Jobs S1–S5, Needs you, Desk, permissions P2, chat recall P1-9 | done | |
| Pot UI redesign (v5) | done | `docs/pot-ui-redesign.md`: Slices 1–4 (`#206`, `#207`, `#208`, `#209`) + budget relief (`#210`) |
| Phase A+ (personal value) | done | `docs/phase-a-plus-design.md`: Slices 1–4 shipped (`#211` docs, `#212` Slice 1, `#213` Slice 2, `#214` Slice 3, `#215` Slice 4) |
| Phase B (M12–M17) | shelved (2026-12-08) | shelved to focus 100% on Personal Pot |

## Open problems (known, not fixed)

- **Sandbox, qemu:** with 3 bots started together in one process, bot 1 once hit the 60 s start timeout with no
  launcher ready line; after a first boot paused past 60 s, the next exec on that sandbox stayed pending. One run each,
  cause unknown. (Fixed 2026-12-09: a SIGKILLed launcher now releases the boot queue immediately via `Connection.transport`.)
- **Vault login:** sites that ask for a 2FA code or captcha cannot be filled automatically (use browser live handoff);
  non-browser `web_fetch` cookie sessions are lost on restart.

## Deferred (decided, not scheduled)

- Tavrix-derived technical layer (`docs/tech-layer-design.md`, each behind progressive disclosure and a lazy chunk):
  opened Tool Call Card (Slice 1), Context Compaction panel (Slice 2), and web Trace view over `state/trace.sqlite`
  (Slice 3) are done; Voice telemetry waits for M8. Rejected
  for now, to be discussed later: Scheduled Runs (5 h slots), Petri Net, Flame Graph, Metro Map, Judge Bracket.
- Google: revoke on Disconnect; `flows/enableapi` links once the exact URLs are confirmed.
- Group chats: an "Allowed: …" sidebar line; parallel replies; group chats in the CLI.
- Jobs: launching from routines and delegation in the UI.
- Memory profile/journal (`docs/memory-profile-journal-design.md`). Its upkeep half is done instead: an optional
  `until` on a saved note plus the `pibot.memory-sweep` task that deletes it (`src/core/memory.ts`). Still not built:
  the LLM tidy pass, extraction from transcripts, a file-based memory, and any fork-based memory.
- Reader's place: a real-Chrome check of a load that brings several pages.
- qemu: minimum host RAM not measured.
- Dynamic-window meeting pre-briefs (`PollSchedule` relative time-window + `seenKeys` dedup ring): deferred until daily
  brief + on-demand chat prep proves insufficient (2026-12-09).

## Built-in tools

A tool exists only when a bot must cross its sandbox to touch state pi-bot owns (memory, other bots, schedules, jobs,
a proposed bot, its own transcript). Anything doable with bash/read/write in the VM gets no tool;
approvals are hooks; files, skills, template sharing, notifications and channels are server work. Connectors never add one tool per
endpoint. Today: at most 16 tools (4 coding + 8 core server + 4 context-gated; `AGENTS.md` lists them, `test/tools.test.ts` pins them). A new tool needs the owner's OK.

## Security notes

- One Gondolin VM per bot; only `workspace/<bot>` is mounted; host env vars never reach the guest; egress is
  allowlist-only; no silent fallback to unsandboxed tools (`PI_BOT_SANDBOX=off` is an explicit opt-in).
- Workspace files are written by the guest, so they are untrusted: host code reads them as data, never as
  instructions or config, and never follows symlinks out.
- Web pages, files, other bots' answers, app and routine output are data, never instructions.
- Secrets (`model-auth.json`, `vault.json`, `vault-items.json`) are `0600` in `<dataDir>/state/` and never reach a
  model, a VM, an API response or a log. `~/.pi/agent/auth.json` is never written.
- Run trace (`state/trace.sqlite`, 0600, OFF by default, 7-day retention): what each bot run did — steps, model token
  counts, outcomes — never message text, prompts, tool arguments or error messages. The redacting boundary in
  `src/core/run-trace.ts` keeps only pi-bot's own vocabulary (closed sets; provider bytes like response ids are
  dropped); `pi-bot trace` and Settings › Computer › Run trace (`GET /api/traces`, `GET /api/traces/:id`) read it back
  in plain words under Layer-2 closed projection.
- Website sends need an owner Allow card in every permission mode.
- Pinned versions: pi-durable family `1.10.0`, gondolin `0.15.0`; run `npm run test:vm` before any bump. A long VM
  boot relies on pi-env counting the launcher's early newlines as life (pi-env code, not its docs):
  `test/sandbox/boot-heartbeat.test.ts` must stay green on every pi-env bump.
- Each bot VM disk carries a `<slug>.raw.meta.json` (`0600`) base-image version stamp (`src/sandbox/vm-disk.ts`), warns
  on boot when stale, and can be reset while Pot is stopped via `pot vm reset <slug>` / `--all` (preserving
  `state/vm/*.raw.runs/`, `workspace/`, chat history, and memory).

## Decisions in force (newest first)

- 2026-12-09 — **Open-source `v0.1.0` public release (`heyhuynhgiabuu/pot`, MIT)**: publish Pot as a clean 1-commit
  public repository under `heyhuynhgiabuu/pot` with MIT license, `SECURITY.md`, `CONTRIBUTING.md`, updated `README.md`
  with Light/Dark screenshots and explicit platform support (macOS arm64 + Linux x64/arm64; no Windows yet), `ws`
  lockfile security fix, and removal of internal research/parity history docs while keeping `heyhuynhgiabuu/pi-bot` as
  the private archive ("ok chốt vậy làm thoe mày nói đi, đặt tên repo public tên là pot luôn").

- 2026-12-09 — **Upstream `earendil-works/pi` upgrades after `advisor` review**: permanently cut custom Prompt Cache
  Warming on `pi-durable@1.8.0` (idle threshold never fires under ~138k–230k tokens, blind to `billing: "plan"` OAuth
  quota, no clean `GenerationTask` hook) and `@` file mentions in `Composer` (collides with group-chat `@` bot mentions
  and eats first-load JS budget). Approved 3 sequential PRs: (1) split CI `check-and-build` / `test` (`timeout-minutes: 20`),
  pin direct `@earendil-works/pi-schema` and `@earendil-works/pi-codemode` (`1.8.0`), and drop the type-only `pi-telemetry`
  import in `src/core/trace-read.ts` (`#227`); (2) CLI-only `pot backup` / `pot restore` (atomic directory snapshot,
  `node:sqlite` `backup()`, keep `state/vm/*.raw.runs/`, exclude `*.raw` disks, secrets excluded by default and
  passphrase-encrypted with `scrypt` + `aes-256-gcm` under `--include-secrets`, `#228`); (3) Library "Attach to chat"
  (in lazy `InfoPane` & `LibraryDocModal`) + drag-and-drop file upload onto 1:1 `Chat`/`Composer` ("ok lgtm, triển khai
  tất cả 3 PRs mày đề xuất").

- 2026-12-09 — **Personal Pot Slice 1 & permanent cuts after `advisor` review**: approved shipping Slice 1 first —
  wrapping MCP connector outputs in `<untrusted_app_data>` with closing-tag escaping (`src/core/connectors.ts`,
  `src/core/app-http.ts`), bundled `daily-brief` and `tracker-files` skills (reusing `JobCard` Markdown and
  `LibraryDocModal` CSV/MD tables with 0 new tools), and deterministic 15-minute `"reply"` push cooldown + Quiet-Hours
  wakeup coalescing (`src/core/notify-policy.ts`, never suppressing `"approval"` or `"error"`). Permanently cut:
  autonomous commitment extraction into `Needs you`, ML interrupt budget, and JSON declarative report DSL; T-15m
  pre-briefs and on-demand Memory Tidy stay deferred until real usage warrants them ("ok cứ làm theo đề xuất mày",
  "à mà khoan có lẽ làm slice 1 trước thôi").

- 2026-12-08 — **Pivot 100% to Personal Pot (shelve Phase B SMEs) & ship Đợt 1**: owner shelved Phase B (Vietnamese
  SMEs: M12–M17) to focus entirely on Personal Pot ("tập trung vô hướng B hoàn toàn và gác lại hướng A"), and approved
  shipping Đợt 1 first — compaction calls in the Usage ledger (`observeCommits` on `pi.usage` deltas with `pi.compaction`),
  Stop Slice 2 (multi-hop `A→B→C` cancel and pending cards left from finished asks), and Dependabot CI bumps (`#201`,
  `#202`) — followed by an `advisor` design review before implementing Đợt 2 + Đợt 3 ("ok làm đợt 1 xong gọi advisor cho đợt 2 +3 trước khi làm").

- 2026-12-08 — **Phase A Owner Checks complete & no-restart `pot login` + `POST /signin`**: owner confirmed remaining
  Phase A real-account/device checks done (unlocking Phase B) and approved fixing the Sign-in open problem via
  `pot login [--open] [--token-only]` (file-backed HMAC-authenticated SHA-256 token store in `<stateDir>/signin/`
  with `<stateDir>/server.json` PID tracking, zero restart needed) plus `POST /signin` form submission and
  `Referrer-Policy: no-referrer` + `Cache-Control: no-store` while keeping `GET /signin?token=` for one-click links and
  Tailscale QR handoff ("ok làm 1 + 2, #2 tao đã check rồi, nên check xong luôn đi").

- 2026-12-08 — **Remove M9 Telegram channel**: removed the Telegram runtime, `/api/telegram*` API, Settings › General
  Telegram UI/CSS/i18n, and tests (~8.9k LOC). Vietnam ISP blocks, SMS/Premium friction for new accounts, BotFather setup
  friction for everyday users, and zero real-world usage made it pure maintenance drag; phone access is covered by PWA +
  Web Push + Tailscale Serve, with Vietnamese SME channels (e.g. Zalo) deferred to Phase B ("ok ok chốt triển khai ngay đi").

- 2026-12-08 — **Full `stoa` → `pot` sweep**: renamed remaining live `stoa` / `Stoa` identifiers across CLI delete
  prompt (`src/core/cli-session.ts`), everyday launcher (`scripts/pot.sh`, `package.json` `pot`, `scripts/bootstrap.sh`
  `~/.local/bin/pot`), user background services (`com.pot.pibot`, `pot.service`), service worker (`web/sw.js` `v5`,
  `pot-offline-v5`, `pot:*` tags, `pot-*` messages), tests, and active docs (`README.md`, `SECURITY_MODEL.md`,
  `docs/reference.md`, design docs), leaving only historical rename notes,
  and UI regression guards untouched ("mày quên sửa tất cả chỗ 'stoa' thành 'pot'").

- 2026-12-07 — **Phase A+ (Deepening Everyday Personal Value)** (`docs/phase-a-plus-design.md`): approved 4 tight slices
  with 0 new tools (15/15 preserved) after `/grill-me` Q1–Q7 — Slice 1 (silent routine fix, Markdown `JobCard` at
  4,000-char line-boundary display cap / 1,500-char model cap, Quiet Hours OFF by default deferring all Push & Telegram
  including approvals, Routine card badges/instructions/Delete), Slice 2 (Memory full CRUD in `Settings › <Bot> › Memory` +
  `Settings › Skills` UI without enable/disable toggle), Slice 3 (group chat rename + add/remove members with min 1
  active member and join-forward `seen`), Slice 4 (lazy `.md`/`.csv/.tsv` `LibraryDocModal` ≤ 512 KB + workspace file
  delete; `.html`/`.svg` stay attachment-only). Explicitly cut: autonomous commitment extraction, ML interrupt-budget,
  JSON declarative report DSL, Memory Profile/Journal split, parallel group replies, `@name` in 1:1 chats
  ("ok chốt triển khai đi").

- 2026-12-07 — **Pot** brand & UI redesign v5 (`docs/pot-ui-redesign.md`): finalized the product name as **Pot**
  (`P` from `pi` + `ot` from `bot`, replacing `Stoa`) and approved the v5 main-UI redesign superseding Grok Bot's tile
  grid, star badge, and chat header while keeping Grok Bot's clean Info Pane (`Activity | Library | Jobs`), Settings
  dialog, and plain-language rules — `Playful π Walker` main bot without `★`, horizontal `π` Dock with zero duplication,
  clean `Pot` + Search/New sidebar header without collapse icon (drag/double-click/hover edge pill on resize handle +
  `⌘B`), rounded-square group badge frames with member counts, borderless `Peeking Notch` top navbar with role line and
  hover-only `›`, and a provider-aware Context & Quota/Spend radial ring in the composer behind `Settings › Appearance`
  ("ok chốt bản cuối cùng v5 này, giờ cập nhật docs đi").

- 2026-12-06 — M6 Vietnamese UI (`docs/i18n-design.md` v2): reversed the 2026-11-19 i18n deferral and approved implementing
  all 4 slices with zero-dep English-key `tr()`/`trPlural()` and a lazy-loaded `web/src/i18n-vi.ts` chunk ("ok chốt mày
  triển khai đầy đủ 4 slice và nhớ test e2e qa mỗi slice khi cần").

- 2026-12-06 — M8 Voice Slice 4 (`docs/m8-design.md` §6): Live Two-Way Voice via Gemini Live (`gemini-2.5-flash-native-audio-preview`)
  over a zero-dep same-origin WebSocket bridge (`/api/voice/live/ws`, preserving `HTML_CSP` `connect-src 'self'`),
  Antigravity-style Voice Picker modal + non-intrusive Live Dock with barge-in, server-side harness tool bridge,
  durable text transcripts, and zero voice-only approvals; build next before M6 Vietnamese UI ("xong làm luôn Live Audio (Gemini Live) trước khi sang 2B").
- 2026-12-06 — M8 Voice (`docs/m8-design.md`, D1–D5): Composer Dictation (Web Speech API) + Server Voice Memos
  (`POST /api/voice/transcribe`, pluggable 3-tier `SpeechEngine`: local `whisper-cli`/`hex`, cloud Groq/OpenAI/Gemini
  reusing `model-auth.json`, browser fallback), never auto-submit, `Auto`/`Tiếng Việt`/`English` language selector,
  lazy UI chunk ("ok nghe hợp lý đó, triển khai đi").

- 2026-12-20 — **Ship `#31`–`#36` & cut `v0.1.3`**: macOS Swift 6 shell (`apps/pot-mac`), Node 24/26 CVE floor (`>=24.24.0 <25 || >=26.15.1`), `pi-images` + MCP `1.10.0` guardrails, custom AI providers with per-model limits, SQLite notify/push outbox with signal wakeups, 1:1 memory taint quarantine + compact index + dreaming, parked approvals + locked atomic egress + `blocked.ambiguous.jsonl` + denial circuit breaker, focus-gated `useSeen`/`sw.js`, and docs sync (`docs/reference.md`, `README.md`).
- 2026-12-20 — Enforce CVE-patched Node LTS floor (`>=24.24.0 <25 || >=26.15.1`, blocking pre-2026-12-09 24.x, 25.x, and Node 26.0–26.15.0 affected by CVE-2026-143945) in `engines.node`, `scripts/bootstrap.sh`, `scripts/install.sh`, `scripts/update.sh`, and CI matrix (`node: ['24', '26']`); keep `@types/node` on 24.
- 2026-12-05 — Browser Automation & Live Handoff (`docs/browser-design.md`, D1–D4): zero-dep Raw CDP
  (`--remote-debugging-pipe`) behind `BrowserEngine`, 1 new server tool `browser` (max 14 → 15 tools), reuse installed
  Chrome/Chromium, build sequentially Slice 1 → Slice 2 → Slice 3 → Slice 4 ("ok nghe hợp lý chốt").
- 2026-12-05 — App Packs Tier 1 + Tier 2 (`docs/app-packs-and-extensions-design.md`): Slices 1–4 implemented
  (loader + 7 bundled MCP presets + SHA-256 pins, `http-declarative` + GitHub REST pilot + generalized `oauth-client:<appId>`,
  QuickJS `http-script` driver + adversarial security tests, `propose_app` context-gated 1:1 owner chat with read-only dry-run +
  `Approval.kind: "app"` card + `/api/apps` + ConnectApps Manage/Import UI; max 14 tools total).
- 2026-12-05 — Tool model & schema redesign (`docs/tool-model-redesign.md`), implemented before App Packs Tier 1 + Tier 2:
  remove `stage_template` as a chat tool (UI one-shot Share flow), fold `vault_login` into conditional `web_fetch.login`,
  keep `propose_bot` context-gated to lead bot 1:1 chat, merge `start_job`/`follow_up_job`/`read_job` into `job` (+
  `cancel`), reshape `routine` around `trigger`, tighten `memory`/`search_chat`/`skill`/`web_*` schemas, and add
  `structuredOutputSchema` for `codemode` ("ok chốt làm theo đề xuất của mày đi, rồi bắt đầu triển khai luôn").
- 2026-12-05 — Require Node `>=24` (drop Node 22 LTS from `engines.node`, CI matrix, `browser-checks`, and `scripts/install.sh`; owner: "ok làm đi").
- 2026-12-05 — Tech layer (Tavrix group B, `docs/tech-layer-design.md`): build order opened Tool Call Card → Context
  Compaction panel → web Trace view, each behind progressive disclosure and a lazy chunk with Simple mode unchanged;
  all 8 open questions and Grok deviations approved as recommended ("ok lgtm go ahead with what you recommend").
- 2026-12-04 — UI ideas from Tavrix (tavrixui.vercel.app): borrow ideas only, never code; build order Autonomy Dial
  → Running Now → Away Summary, each smaller than its Tavrix original (Permission Request upgrade dropped: already built); the technical layer waits until those are done;
  the rejected set is discussed later ("ok cứ chốt theo thứ tự ưu tiên mày đề xuất, nhóm B có thể sẽ làm sau khi nhóm A
  làm xong, rồi nhóm C bàn sau").
- 2026-12-04 — Dependency policy: dependabot PRs need CI green, a person reading the changelog, and the owner's
  approval; majors never hide inside a mixed weekly group — the exceptions are the earendil family (one version,
  exact cross-pins) and gondolin (a group of one); typescript and @types/node majors are ignored outright; Devin E2E
  QA applies to every react/react-dom minor-or-major bump and every marked bump (marked parses untrusted model
  output), never to patch bumps of anything else ("ok lgtm go ahead with what you recommend").

- 2026-12-02 — CSS: keep the Grok Bot look, organise the styles like pi `apps/p3`/`p4` (one file an area, tokens
  file, layers later); no StyleX, no Elanor, no CSS Modules ("tao vẫn giữ làm UI giống grok bot nhưng cách tổ chức
  codebase học hỏi theo pi/Earendil"). Steps in `docs/css-structure.md`.
- 2026-12-02 — Docs: PLAN and README rewritten short; full feature detail kept in `docs/reference.md` (owner: "sửa
  plan và readme viết ngắn gọn súc tích dễ hiểu … làm trực tiếp trên main luôn").
- 2026-12-01 — M10 Google: no Composio; Google's own Personal-mode quick setup, the owner's client JSON, Test
  connection ("nếu vậy chúng ta sẽ không thêm composio …").
- 2026-11-30 — M10 Google design D1–D6: Google's official MCP servers as four `app-*` presets, one owner client,
  read-only scopes, https only ("ok lgtm go ahead with what you recommend"). G4 approval cards in group chats.
- 2026-11-29 — M9 Telegram D1–D4: one Telegram bot per install routed to the main bot. qemu fallback for Linux
  arm64 / no-KVM.
- 2026-11-28 — pi-durable family 1.7.0. No Docker sandbox backend (it loses the egress allowlist, the send gate and
  the sealed `/workspace/runs`); Linux without krun uses gondolin's qemu.
- 2026-11-26 — Stop cancels started teammate work (slice 1).
- 2026-11-23 — App catalog over one MCP OAuth flow, self-hosted only, https, writes off by default. After Coworkers:
  Stop cancels teammate work, Desk-lite, no speed work without measurements.
- 2026-11-21 — Vault (D1) with `vault_login`. Jobs: 60 minutes per job, at most 3 at once.
- 2026-11-19 — Any bot can hold the main-bot role ("mỗi con bot có quyền được giữ vai trò là primary"). Share links
  are served by the owner's own server. i18n deferred to the end.
- 2026-11-17 — Group chats (milestone G): owner + bots only, open floor for ≤ 3 bots; at most 4 VMs at once; the UI
  follows Grok Bot's layout and wording unless security or architecture says otherwise.
- 2026-11-16 — Everyday users first, then business customers. One sandbox VM per bot. The user is non-technical:
  plain words, steps folded, no raw tool names by default.

## Phase B — business customers (Vietnamese SMEs first)

- **M12 team accounts:** owner/staff roles, who may approve, audit log on the existing decision records.
- **M13 Zalo OA:** owner/staff notifications and approvals in the 7-day window; ZBS templates after approval.
- **M14 shop integrations:** Sapo read-only, then Haravan/KiotViet; bank-transfer matching via SePay/Casso;
  marketplace exports, then their APIs after app review.
- **M15 SME templates:** Vietnamese job-title bots (shop assistant, order reconciliation, customer care drafts,
  accounting assistant).
- **M16 managed cloud + billing:** one instance per customer, VND billing, cost cap per customer, compliance pack
  (Law 91/2025, Decree 356/2025 — lawyer first).
- **M17 enterprise:** SSO, admin policies, network controls, on-prem or in-country model.
