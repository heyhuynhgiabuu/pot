# Voice (M8) — research & design

Status: **approved 2026-12-06 — Slices 1–3 complete (Antigravity one-click inline UX); Slice 4 (Live Two-Way Voice via Gemini Live) approved 2026-12-06 and scheduled next before M6 Vietnamese UI.**

## 1. Problem

`PLAN.md` M8 calls for voice input in Pot: dictation in the composer, voice memos with transcripts, and strong
**Vietnamese** + English accuracy, with realtime two-way voice chat later. Today a user on desktop or mobile must type
every message by hand.

Constraints from `AGENTS.md` and `PLAN.md`:
- **Not a bot tool.** Voice capture and transcription are server/UI work (same as file uploads, notifications, and
  Telegram), never a sandboxed or server tool in the 15-tool budget.
- **No silent cloud uploads & no new mandatory dependencies.** Audio must only leave the machine when the owner picks a
  cloud provider they already connected (`state/model-auth.json`), and zero new npm packages or third-party voice SaaS
  gateways are required.
- **Plain words, non-technical users, Vietnamese first-class.** Everyday Vietnamese users mix Vietnamese with English
  terms (e.g. "check Gmail", "tạo task trên Todoist"); diacritics and code-switching matter more than raw English
  benchmark speed.
- **Durable & compact storage.** Conversation entries hold text transcripts (searchable by `search_chat`, compactable,
  small SQLite footprint); raw audio stays bounded and optional.

## 2. Research: Antigravity Voice vs `anomalyco/hex`

### 2.1 Google Antigravity Voice
- **Two distinct UX modes:**
  1. **Dictation (`/voice dictate` / mic button):** streams speech-to-text into the composer **without auto-submitting**,
     so the user can review and edit before pressing Enter.
  2. **Live Voice Mode (`/voice live` / Gemini Live):** continuous two-way spoken conversation where the user steers
     work and answers approvals vocally while hearing spoken responses.
- **Takeaway for Pot:** Separate **Dictation / Voice Memo (v1)** from **Live Two-Way Voice (v2)**. Never auto-submit
  dictated text — especially for Vietnamese diacritics and mixed Vietnamese/English prompts.

### 2.2 `anomalyco/hex` (`github.com/anomalyco/hex`)
- **Architecture:** Cross-platform (macOS, Linux, Windows) local-first dictation app with a Rust/native inference daemon
  (Metal on macOS, Vulkan on Linux/Windows), an authenticated local HTTP API, and a TypeScript SDK (`@kitlangton/hex`)
  where the host app owns microphone permissions, recording, and UI while the local engine handles model loading and
  transcription (`transcribe(wav) -> { transcript, durationMs }`).
- **Models used in Hex & local STT ecosystem:**
  - **Parakeet (`parakeet_unified_en`, `parakeet_v3`):** ultra-fast streaming English and European languages. NVIDIA
    also publishes **`parakeet-ctc-0.6b-Vietnamese`** (600M params, trained on 2,000+ hours of Vietnamese with
    punctuation and diacritics), though it is single-language Vietnamese rather than Vi+En code-switching.
  - **Whisper (`large-v3-turbo`, `small`, `medium`)** via `whisper.cpp` (`whisper-cli`) or Hex: 99+ languages with
    strong Vietnamese (`-l vi`) and Vietnamese + English code-switching, running 100% offline on Apple Silicon Metal or
    CPU/GPU.
  - **Post-processing pipeline:** Hex separates capture -> transcription -> optional cleanup/replacements -> insert at
    cursor, and keeps a searchable text history.
- **Takeaway for Pot:** Keep mic capture and UI in the browser (`MediaRecorder` / Web Audio), and route audio bytes to
  a **pluggable server-side `SpeechEngine`** interface. Auto-detect optional local engines (`hex-service` or
  `whisper-cli`) on the host the exact same way Pot already auto-detects `tailscale` and `chrome` — zero mandatory
  1 GB model download at install time, 100% offline privacy for users who want it.

## 3. Speech-to-Text Engine & Model Comparison (Vietnamese + English)

| Tier / Engine | Recommended Model | Vi Accuracy | Mixed Vi+En | Offline / Private | Setup Friction | Cost |
|---|---|---|---|---|---|---|
| **Tier 1: Browser Web Speech API** (`SpeechRecognition`) | OS / browser built-in (`vi-VN`, `en-US`) | Good | Fair | No (uses browser vendor service) | **Zero** (works immediately in Chrome/Safari) | Free |
| **Tier 2: Cloud STT via existing `model-auth.json`** | **Groq** `whisper-large-v3-turbo` · **OpenAI** `gpt-4o-mini-transcribe` · **Gemini** `gemini-2.5-flash` | **Very high** | **Best** | No (uses owner's own AI account) | **Zero** if AI account already connected | Low (~$0.04/hr Groq; logged in `usage`) |
| **Tier 3: Local host STT** (`whisper.cpp` `whisper-cli` or `anomalyco/hex`) | **`whisper-large-v3-turbo` (Q5/Q8)** on Apple Silicon/GPU, or `whisper-small` on CPU | **Very high** | **Very high** | **100% local** (audio never leaves host) | Install `whisper-cpp` or `hex` once | Free |
| **v2: Realtime Two-Way Voice** | Gemini Live / OpenAI Realtime | High | High | No | Needs WebRTC/WS audio + TTS | Higher (audio tokens/min) |

*Note on `pi-ai` (`1.8.0`):* `node_modules/@earendil-works/pi-ai/dist/types.d.ts` has no built-in speech transcription
API today, so Tier 2 cloud adapters call the provider's official transcription/audio endpoint directly from the server
using credentials already managed by `fileCredentialStore` (`state/model-auth.json`), with costs recorded via
`usage.record(...)`.

## 4. Proposed Decisions (D1–D5, owner to approve)

- **D1 — Scope of M8 v1: Composer Dictation + Voice Memos; defer Live Two-Way Voice to v2.**
  v1 gives everyday users immediate value (talk instead of type in Vietnamese or English, or record a voice note on phone
  or desktop) without the complexity of bidirectional WebRTC audio, TTS, echo cancellation, and barge-in. Live Voice
  Mode + `docs/tech-layer-design.md` Voice Telemetry wait for v2.
- **D2 — Pluggable `SpeechEngine` with 3 tiers, zero new npm dependencies.**
  1. **Browser Dictation (Tier 1):** `SpeechRecognition` / `webkitSpeechRecognition` directly in the browser for instant
     zero-setup dictation (`vi-VN` / `en-US`).
  2. **Server `POST /api/voice/transcribe` — Cloud via existing AI account (Tier 2):** reuses keys already in
     `state/model-auth.json` (priority/selectable: OpenAI `gpt-4o-mini-transcribe`, Groq `whisper-large-v3-turbo`,
     Google Gemini `gemini-2.5-flash`). Every call respects the monthly/weekly spend limits and records cost in
     `state/usage.sqlite`.
  3. **Server `POST /api/voice/transcribe` — Local host engine (Tier 3, Hex-inspired):** optional local `whisper-cli`
     (`whisper.cpp`) or `anomalyco/hex` (`hex-service --embedded` / local daemon) configured in **Settings › Voice**
     (auto-detected on `PATH` or explicit path env/setting, exact pattern as `PI_BOT_TAILSCALE_PATH`).
- **D3 — Never auto-submit dictation; store transcript text durably, keep audio bounded.**
  Dictation inserts text at the composer cursor so the user can fix names or diacritics before pressing Enter
  (Antigravity UX). Voice memos upload recorded audio (`audio/webm` / `audio/mp4` / `audio/wav`, max 25 MiB / 5 min) to
  `POST /api/voice/transcribe`, and either fill the composer or send a compact message (`"Voice note · 0:18"` collapsible
  header + plain text transcript). Audio blobs are never stored in SQLite; optional saved audio uses workspace
  `uploads/` with existing containment rules.
- **D4 — Language hint selector (`Auto`, `Tiếng Việt`, `English`).**
  Stored per browser (`pibot.voiceLang`, default `auto`, matching `pibot.lang` in `docs/i18n-design.md`). Passed to
  Web Speech API (`vi-VN` / `en-US`) and to `POST /api/voice/transcribe` (`language?: "auto" | "vi" | "en"`).
- **D5 — Privacy, security, and UI bundle budget.**
  - Microphone permission is requested ONLY when the user explicitly clicks or holds the mic button.
  - All voice UI (`VoiceRecorder.tsx`, waveform/timer) lives in a **lazy-loaded chunk** (like `QueuedMessages.tsx` and
    `BrowserPane.tsx`) so first-load JS stays well under the `213,858 B` gzip ceiling.
  - Server validates CSRF/auth, audio byte cap (25 MiB), and magic-byte sniffing (`OggS`, `RIFF`/`WAVE`, EBML WebM,
    MP4 `ftyp`); raw audio is processed in memory or a `0600` temp file unlinked in `finally` and never exposed to any
    bot VM.

## 5. Implementation Slices (after D1–D5 approval)

| Slice | Scope | Done when |
|---|---|---|
| **1. Composer Dictation (Tier 1)** | Lazy mic button in `Composer.tsx` (hold or click toggle), Web Speech API (`vi-VN` / `en-US`), live interim preview without auto-submit, keyboard shortcut, graceful hide/disable when unsupported, `test/web/voice-ui.test.ts`. | Dictation works in Chrome/Safari with zero server config; first-load JS budget passes. |
| **2. Server Transcription & Voice Memos (Tier 2)** | `src/core/voice.ts` (`SpeechEngine` + OpenAI / Groq / Gemini adapters reusing `model-auth.json` + spend-limit/usage integration), `POST /api/voice/transcribe`, MediaRecorder capture UI + `"Voice note · mm:ss"` entry/display, `test/voice.test.ts` + `test/web/voice-api.test.ts`. | Voice memo records, transcribes via fake/real provider, respects spend limits, and survives restart. |
| **3. Local-First STT (Tier 3 — `whisper.cpp` / `anomalyco/hex`)** | Local binary adapter (`whisper-cli` and `hex` local service) with auto-detection + Settings › Voice selector & test button, `test/voice-local.test.ts`. | Local audio transcribes offline with zero cloud calls; missing binary shows clear install hint. |
| **4. Live Two-Way Voice (OpenAI Realtime + Gemini Live)** | OpenAI Realtime WebRTC via same-origin SDP proxy (`/api/voice/live/openai/sdp`, `/bridge`, `/transcript`) + Gemini Live same-origin WS bridge (`/api/voice/live/ws`), Voice Picker orb modal with provider switcher, non-intrusive Live Dock (`Listening` / `Thinking…` / `Working…` / `Speaking` / `Ending…`) with barge-in, `ask_bot_harness` + `end_live_voice`, and durable SQLite transcript persistence. | Two-way live voice works over strict CSP (`connect-src 'self'`) with zero secret exposure and zero voice-only approvals. |

## 6. Slice 4: Live Two-Way Voice (OpenAI Realtime + Gemini Live — approved 2026-12-06)

### 6.1 UX flow (Antigravity-inspired, adapted for pi-bot)
- **Two distinct buttons in `Composer.tsx`:** keep the existing one-click mic button (`^M`) for inline dictation, and add a separate **Live Voice** circular waveform button beside it for continuous two-way spoken conversation. When neither an OpenAI nor a Google Gemini API key is saved in **Settings › AI accounts**, clicking Live Voice shows a clear inline hint pointing to Settings › AI accounts.
- **Provider selection (`openai` / `google`):** stored in `VoiceSettingsDoc` (`liveProvider`, default `google` — Google Gemini Live). Switchable in **Settings › General › Appearance** (`Live voice provider`: `OpenAI Realtime` or `Google Gemini Live`) and directly inside the Voice Picker modal when both keys are connected.
- **First-time "Choose voice" modal:** orb carousel over 8 curated voices per provider — OpenAI Realtime (`Marin`, `Cedar`, `Alloy`, `Ash`, `Ballad`, `Coral`, `Sage`, `Verse`) or Gemini Live (`Zephyr`, `Puck`, `Charon`, `Kore`, `Fenrir`, `Leda`, `Orus`, `Aoede`) — with 2–3 word traits, short sample preview (`gpt-4o-mini-tts` or Gemini TTS), and `Use <Name>`. Persists default and per-bot voice overrides durably in `VoiceSettingsDoc`.
- **Non-intrusive Live Dock:** compact dock over the composer with an animated orb + states (`Connecting…` / `Listening` / `Thinking…` / `Working…` / `Speaking` / `Ending…`), elapsed timer (`mm:ss`), voice switch chip, **Mute mic**, and **End** (red). Speaking while the bot is talking triggers immediate **barge-in**. Saying "tắt voice live" / "end call" triggers `end_live_voice` so the bot says a brief goodbye and hangs up cleanly once playback finishes.
- **Durable transcripts & safety invariants:**
  - Both user speech and bot speech are saved as plain `pi.user` / `pi.assistant` text entries in SQLite (never raw audio blobs) so `search_chat` and follow-up text turns keep full context.
  - **Never voice-approve actions:** when delegated work raises an Approval Card (`bash`, writes, logins, skills), the card renders normally in the chat timeline and the voice assistant tells the user to click **Allow** / **Deny** on screen.
  - **Cost & session bounds:** enforce `usage.blocksProvider("openai" | "google")` before opening a session, auto-disconnect after 3 minutes of inactivity, and cap sessions at 30 minutes.

### 6.2 Zero-dependency, strict-CSP architecture
- **OpenAI Realtime WebRTC (`POST /api/voice/live/openai/sdp`, `/bridge`, `/transcript`):** browser creates a standard `RTCPeerConnection` + `oai-events` DataChannel and POSTs its SDP offer same-origin to `/api/voice/live/openai/sdp`. The server forwards `multipart/form-data` (`sdp` + GA `session` JSON with `gpt-realtime-mini`, `semantic_vad`, `gpt-4o-mini-transcribe`, `ask_bot_harness`, and `end_live_voice`) to `https://api.openai.com/v1/realtime/calls` using the saved OpenAI key server-side and returns the SDP answer. Because WebRTC UDP media is not gated by CSP `connect-src`, `HTML_CSP` stays `connect-src 'self'` unchanged and the API key never leaves the server.
- **Gemini Live same-origin WebSocket bridge (`GET /api/voice/live/ws`):** pure-Node RFC 6455 module (`src/web/ws-frame.ts`, with `TCP_NODELAY`) bridges browser 16 kHz / 24 kHz PCM over same-origin WS to upstream `BidiGenerateContent` (`x-goog-api-key` header server-side, `thinkingBudget: 0`, `START_SENSITIVITY_LOW` + `END_SENSITIVITY_HIGH` + `silenceDurationMs: 350`, auto-discovering `bidiGenerateContent` models via `/v1beta/models` with 10-min cache, falling back to `models/gemini-2.5-flash-native-audio-preview-12-2025` or `PI_BOT_GEMINI_LIVE_MODEL`).
- **Server-side durable harness tool bridge:** both providers expose `ask_bot_harness` (delegating real work across all 15 tools, sandbox VM, connected apps, memory, routines, and approval cards to the bot's durable `BotHarness`) and `end_live_voice` (graceful voice-initiated hangup).
