# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Security Model

Pot is designed for personal, self-hosted use on a machine you control:

- **Loopback by default.** The web server listens on `127.0.0.1:8787` and requires a one-time sign-in link to establish an authenticated session. Binding to a non-loopback address requires `PI_BOT_ALLOW_REMOTE=1` and a TLS proxy (such as Tailscale Serve) in front.
- **One Linux micro-VM per bot.** Coding tools (`read`, `write`, `edit`, `bash`) execute inside each bot's own Gondolin micro-VM. Only `data/workspace/<bot>` is mounted into the guest; host environment variables and files outside that workspace are not exposed. Setting `PI_BOT_SANDBOX=off` disables VM isolation and should only be used on a trusted machine for development or testing.
- **Allowlist-only VM egress and approval cards.** Outbound network access from a bot's VM is allowlist-only (`PI_BOT_ALLOW_HOSTS` / per-bot Settings). Non-GET/HEAD requests, app writes, mutating browser actions, and first-time saved-login sign-ins require explicit owner approval on a permission card.
- **Built-in browser SSRF protection.** Server-side `web_fetch` and the built-in headless Chrome `browser` tool route through a DNS-pinned SSRF check/proxy that blocks loopback, RFC1918 private networks, link-local, and cloud metadata addresses at every redirect hop.
- **Local secrets at `0600`.** Owner-entered AI credentials, Vault entries, and app tokens are stored locally under `data/state/` with `0600` file permissions and are never sent to models, VMs, or logs. `pot backup` excludes secrets by default unless `--include-secrets` is passed (which encrypts them with `scrypt` + `AES-256-GCM`).
- **Untrusted content isolation.** Web pages, files, connector responses, and replies from other bots are treated as untrusted data, never instructions.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately through GitHub Security Advisories:
https://github.com/heyhuynhgiabuu/pot/security/advisories/new

Include as much detail as possible (affected component, reproduction steps, impact, and any suggested fix). Reports will be acknowledged and triaged as quickly as possible.
