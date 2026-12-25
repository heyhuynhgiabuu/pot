# Pot

**A self-hosted team of personal AI bots, each running in its own Linux micro-VM.**

Every bot has its own role, memory, conversation, workspace, and isolated Gondolin Linux VM. You run Pot on your own machine and talk to your bots in the browser — on desktop or on your phone.

Built on [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi) (durable conversations that survive crashes), `pi-env` + [`gondolin`](https://github.com/earendil-works/gondolin) (one micro-VM per bot), and React.

**Release:** `v0.1.7` (Public Preview, MIT License). The UI supports **English** and **Tiếng Việt** in Settings › General › Appearance. *Pot* is the product name and CLI launcher (`~/.local/bin/pot`); the internal package name and environment variables remain `pi-bot` (`PI_BOT_*`).

<p align="center">
  <img src="docs/assets/pot-light.png" alt="Pot in Light mode showing sidebar, chat, and Library pane" width="100%" />
</p>

<details>
<summary>Dark mode preview</summary>
<p align="center">
  <img src="docs/assets/pot-dark.png" alt="Pot in Dark mode showing sidebar, chat, and Library pane" width="100%" />
</p>
</details>

## Supported Platforms

Pot requires **Node.js `>=24.24.0 <25` or `>=26.15.1`** and one of:

- **macOS Apple Silicon (`arm64`)** — uses `krun` micro-VMs out of the box
- **Linux `x64`** — with read-write `/dev/kvm` + glibc 2.36+ (`krun`), or QEMU 7.2+
- **Linux `arm64`** — with QEMU 7.2+

> **Windows is not supported yet.** To try Pot on Windows, run it inside WSL2 (Linux) or on a macOS/Linux host.

## Quick Start

### Clone and install (recommended)

```sh
git clone https://github.com/heyhuynhgiabuu/pot.git
cd pot
sh scripts/bootstrap.sh            # installs into ~/.local/share/pi-bot and adds `pot` to ~/.local/bin
pot start                          # starts Pot and opens the one-time sign-in link in your browser
```

Or run the one-command installer directly (inspect [`scripts/bootstrap.sh`](scripts/bootstrap.sh) first if you prefer):

```sh
curl -fsSL https://raw.githubusercontent.com/heyhuynhgiabuu/pot/main/scripts/bootstrap.sh | sh
pot start
```

Or run straight from a cloned checkout without installing the `~/.local/bin/pot` launcher:

```sh
sh scripts/install.sh              # checks host, installs npm deps, builds UI, fetches VM image (~330 MB)
npm run serve                      # prints a one-time sign-in link; then connect an AI account in Settings › AI accounts
```

Neither `bootstrap.sh` nor `install.sh` ever runs `sudo` or installs system packages; when a prerequisite is missing, it prints the exact command to run.

### Everyday CLI commands

```sh
pot start                          # start Pot and open the one-time sign-in link
pot login [--open] [--token-only]  # mint a fresh one-time sign-in link without restarting Pot
pot update [--no-restart]          # fast-forward pull, reinstall, rebuild UI, and restart daemon if running
pot doctor                         # check Node, VM/sandbox preflight, UI build, and service status
pot service start | stop | restart | logs -f
                                   # run in the background (launchd on macOS, systemd --user on Linux)
pot backup <dest-dir>              # online-safe SQLite & workspace snapshot (secrets excluded by default)
pot restore <backup-dir>           # restore a snapshot while Pot is stopped (--force rotates existing data)
pot vm status | reset <slug>|--all # check VM base-image version or reset a bot's Linux disk (keeps workspace & chat)
```

`npm start` opens a terminal REPL for the same bots (the web server and the REPL cannot run at the same time).

Data lives in `./data` (`PI_BOT_DATA`). Secrets live in `data/state/` as `0600` plain JSON (AI logins, Vault, app tokens); `pot backup` excludes them by default unless `--include-secrets` is passed (passphrase-encrypted with `scrypt` + `AES-256-GCM`).

## What Pot Does

- **Bots & team.** Create bots from scratch, from a template file, or from **5 starter presets**; rename, pin, hide, and delete bots; move the main-bot role to any bot. Bots delegate to each other (`ask_bot`), use reusable **Skills** (view, create, duplicate, edit, delete in Settings), and collaborate in **group chats** (`@mentions` and an open floor).
- **Memory.** Add, edit, and delete per-bot notes and shared facts about you in Settings; import memory from another assistant. After a 1:1 turn reads untrusted external data, memory writes are quarantined behind an approval card; a weekly dreaming pass deduplicates and cleans stored notes deterministically.
- **Custom AI providers.** Add OpenAI- or Anthropic-compatible endpoints in Settings › AI accounts with model discovery and per-model context window / max output token overrides.
- **Routines & background jobs.** Natural-language schedules ("every morning at 7") in your time zone, **Quiet Hours** to hold notifications until morning, and isolated background jobs (up to 60 minutes, three concurrent, with Markdown result cards).
- **Approvals.** A bot asks before sending data to a website, writing to a connected app, signing in with a saved login for the first time, or using its Computer when set to *Ask*. Cards appear inline in chat and in **Needs you**; Settings › Permissions controls the rules.
- **Files & Library.** Attach or drag-and-drop files and paste clipboard images/videos in the composer; preview images, playable audio/video, and `.md`/`.csv`/`.tsv` files in each bot's Library; edit Markdown in place with `If-Match` conflict protection and inline `<document-comments>` review; preview `.html`/`.htm` widgets in a strict opaque-origin sandbox (`Preview` / `Source`); attach Library files back into chat, annotate images, download, or delete.
- **Connect apps.** Todoist, Notion, Linear, Gmail, Google Calendar, Google Drive, Google Sheets, and custom MCP servers. Read access by default; write tools start off and require per-write approval once enabled. Google requires a one-time personal OAuth client setup ([`docs/google-design.md`](docs/google-design.md)).
- **Vault.** Store site logins and secrets locally at `0600`; the server fills sign-in forms directly so credentials never reach the model or any VM.
- **Built-in Browser.** Headless Chrome over Raw CDP (`--remote-debugging-pipe`) through an in-process DNS-pinned SSRF proxy, per-bot `0600` session persistence, Vault `fill_login`, a live **Browser Side Pane** (Take control, Expand full-screen, durable human `handoff` for 2FA/CAPTCHA), and the bundled `site-playbooks` skill.
- **Voice.** One-click composer dictation (`^M`, `vi-VN` / `en-US`), server-side voice memo transcription (local `whisper-cli` / `hex`, or Groq / OpenAI / Gemini), and **Live Two-Way Voice** via **OpenAI Realtime (WebRTC)** or **Gemini Live (WebSocket)** with barge-in and durable text transcripts.
- **Share.** Export a bot as a clean template file or publish a shareable link from your own server.
- **Search & Remote Access.** `Cmd+K` / `Ctrl+K` searches bots, actions, settings, and full-text Vietnamese-folded chat history (`GET /api/search`). Installable web app (PWA) with SQLite-backed Web Push notifications (retry/backoff outbox), zero-dependency WebAuthn **passkeys** (included in encrypted `pot backup --include-secrets`), guided **Tailscale Serve** HTTPS setup, and a VPS + `frp` + Caddy reverse-proxy guide ([`docs/remote-access-vps.md`](docs/remote-access-vps.md)). On macOS, [`apps/pot-mac`](apps/pot-mac/README.md) provides a lightweight Swift 6 desktop shell (`WKWebView`, Menu Bar, auto-sign-in, `host-bridge` v1).
- **Usage & Limits.** Track spend by day, bot, and model; set monthly and per-bot weekly spend limits for API keys.

## Tools

A bot has at most sixteen tools: four sandboxed coding tools (`read`, `write`, `edit`, `bash` — inside the bot's VM; `write`, `edit`, and `bash` are hidden when Computer is *Never*), eight core server tools (`memory`, `search_chat`, `routine`, `job`, `skill`, `web_search`, `web_fetch` with conditional `login`, and `browser`), and four context-gated server tools (`ask_bot` when the install has >= 2 bots; `propose_bot` in the lead bot's 1:1 chat; `propose_app` in 1:1 owner chat; `generate_image` in 1:1 owner chat when an image provider is connected and Computer is not *Never*). Details: [`docs/reference.md`](docs/reference.md).

## Security

- **One micro-VM per bot.** Only `data/workspace/<bot>` is mounted into the guest; host env vars and files outside it are unreachable.
- **Allowlist-only VM egress.** Outbound network access is empty by default (`PI_BOT_ALLOW_HOSTS` / per-bot Settings). Non-GET/HEAD sends always require approval.
- **Loopback by default.** Listens on `127.0.0.1:8787`. Non-loopback binding requires `PI_BOT_ALLOW_REMOTE=1` and a TLS proxy in front.
- **Untrusted content isolation.** Web pages, files, app results, and other bots' replies are treated as data, never instructions.
- `PI_BOT_SANDBOX=off` runs tools on the host without a VM — use it only on a trusted machine for development/testing.

See [`SECURITY.md`](SECURITY.md) for the full threat model and vulnerability reporting instructions.

## Key Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_BOT_DATA` | `./data` | Data directory |
| `PI_BOT_HOST`, `PI_BOT_PORT` | `127.0.0.1`, `8787` | Web server bind address |
| `PI_BOT_ALLOW_HOSTS` | empty (no egress) | Global VM egress allowlist (comma-separated, `*.example.com` allowed) |
| `PI_BOT_PUBLIC_URL` | unset | Public URL for shared template links (second listener on `8788`) |
| `PI_BOT_SANDBOX_VMM` | `krun` where available | `krun` or `qemu` |
| `PI_BOT_SANDBOX` | on | `off` runs coding tools on the host |

Full list: [`docs/reference.md`](docs/reference.md).

## Develop & Contribute

```sh
npm ci --ignore-scripts
npm run dev -- --faux              # dev server on :8789 with a fake model (no credentials, no paid calls)
npm run check                      # Biome, import-layer rules, TypeScript (server, test, web)
npm test                           # full test suite; VM tests skip unless PI_BOT_VM_TESTS=1
PI_BOT_VM_TESTS=1 npm run test:vm  # real Gondolin micro-VM tests
```

Code layout: `src/core/` runtime, tools, and state · `src/shared/` pure server+browser modules · `src/sandbox/` Gondolin VM · `src/web/` HTTP API and streams · `web/src/` React UI · `src/cli.ts` REPL.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`AGENTS.md`](AGENTS.md) for contribution guidelines.

## Documentation

- [`PLAN.md`](PLAN.md) — current status, open problems, and recorded decisions.
- [`docs/reference.md`](docs/reference.md) — detailed feature reference (commands, routes, limits, files).
- [`docs/design.md`](docs/design.md) and [`docs/pot-ui-redesign.md`](docs/pot-ui-redesign.md) — UI tokens, layout, and Pot UI v5 spec.
- [`SECURITY.md`](SECURITY.md) — threat model and vulnerability reporting.

## License

MIT — see [`LICENSE`](LICENSE).
