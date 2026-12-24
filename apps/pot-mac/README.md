# Pot for macOS

A lightweight native macOS shell (`Pot.app`, macOS 14+, zero external dependencies) that wraps Pot's web UI in
`WKWebView`, keeps a `π` Menu Bar item, syncs appearance and Dock badge over `host-bridge` v1, and supports both:
- **This Mac (Local):** manages the local Pot daemon and signs in automatically via `scripts/login-cli.ts --token-only`.
- **Remote Server (HTTPS):** connects directly to a headless 24/7 Pot server (Mac mini or VPS via `PI_BOT_EXTERNAL_URL`
  or Tailscale Serve) without starting a local daemon or spawning a login shell.

## Architecture (modeled on upstream `earendil-works/pi`)

- **`Sources/PotCore/`** — pure `Foundation` (macOS-only `Darwin`/`Process` helpers gated behind `#if os(macOS)`; Swift 6
  `Sendable` types, reusable for the future iOS companion):
  - `PotConfig.swift` — resolves `PI_BOT_HOME` / `~/.local/share/pi-bot` / enclosing checkout and `com.pot.pibot` plist.
  - `PotServerInfo.swift` — strict `<stateDir>/server.json` parser, canonical origin & loopback checks (`#if os(macOS)` PID liveness).
  - `RemoteServer.swift` — `WindowMode`, `ServerTarget`, strict `parseHttpsOrigin` / `parseConnectionInput`, `safeDisplayURL`, and `ServerTargetStore` (`POT_REMOTE_URL` + canonical-origin-only persistence; never stores tokens).
  - `LoginEnvironment.swift` — merges login-shell `PATH` (`#if os(macOS)`) so Finder launches find Homebrew, Node, and `~/.local/bin`.
  - `DaemonController.swift` — pure `launchctl`, `login-cli.ts --token-only`, cross-platform `parseLoginToken`, and `/signin?token=` URL builders.
  - `WindowState.swift` — deterministic state machine (`.stopped`, `.starting`, `.stopping`, `.connecting`, `.signingIn`,
    `.awaitingSignIn`, `.loading`, `.ready`, `.failed`) keeping canonical `serverURL` separate from one-time sign-in URLs.
  - `GlobalHotKeyConfig.swift` — curated global shortcut presets, status labels, and `GlobalHotKeyStore` persistence.
  - `HostBridgeWire.swift` — strict closed v1 codec matching `web/src/host-bridge.ts`.
- **`Sources/PotKit/`** — AppKit + WebKit + UserNotifications shell:
  - `Pot/LocalPotDaemon.swift` — lazily created only in Local mode; monitors `server.json`, manages LaunchAgent (`com.pot.pibot`) or managed Node child.
  - `Pot/LocalNotifications.swift` — Dock badge sync and bundle-guarded `UNUserNotificationCenter`.
  - `Pot/GlobalHotKey.swift` — Carbon `RegisterEventHotKey` backend (`kEventHotKeyExclusive`, no Accessibility permission) and `GlobalHotKeyController`.
  - `Page/HostBridge.swift` — weak-proxy `WKScriptMessageHandler` (`potHost`) avoiding retain cycles.
  - `Page/PageNavigation.swift` — origin pinning, external link routing, HTTP 401 handling (Local auto-sign-in vs Remote sign-in form).
  - `Page/PotWebView.swift` — file picker, same-origin mic/camera grant, JS dialogs, downloads into `~/Downloads`.
  - `Window/` — `MainMenu`, `MenuBarItem`, `HotKeyMenu`, `WindowCoverView`, `ConnectServerSheetController`, `PotWindowController`.
- **`Sources/PotMac/`** — thin `main.swift` entry point.
- **`Tests/PotCoreTests/`** — Swift Testing (`import Testing`) coverage for `PotCore`.
- **`Tests/PotKitTests/`** — headless Swift Testing coverage for `LocalPotDaemon`, `PageNavigation`, and download destination sanitization.

## Build, test, and run

```sh
cd apps/pot-mac
make test                  # unit tests for PotCore + PotKit (auto-handles CLT-only vs full Xcode)
./scripts/build-app.sh     # builds and ad-hoc signs build/Pot.app (CONFIG=release for optimized build)
open build/Pot.app
```

To connect to a headless 24/7 Pot server, open **Pot › Connect to Server…** (`⌘,`) or the `π` Menu Bar item, choose
**Remote Server (HTTPS)**, and enter either a bare `https://` origin (e.g. `https://pot.example.com`) or a one-time link
minted on the server with `pot login --url https://pot.example.com`. You can also override the startup target via
`POT_REMOTE_URL=https://pot.example.com`. Only the canonical `https://` origin is persisted (never one-time tokens).

Press `⌥⌘P` from any app to summon Pot's window (uses Carbon `RegisterEventHotKey` with no Accessibility permission
required). Change or disable the shortcut from **Pot › Global Shortcut** or the `π` Menu Bar item.

On CommandLineTools-only Macs without Xcode, `make test` automatically passes the CLT `Testing.framework` and
`lib_TestingInterop.dylib` paths to `swift test`.

To sign with an Apple Developer ID certificate later:

```sh
CODE_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" CONFIG=release ./scripts/build-app.sh
```
