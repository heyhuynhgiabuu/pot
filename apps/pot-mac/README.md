# Pot for macOS

A lightweight native macOS shell (`Pot.app`, macOS 14+, zero external dependencies) that wraps Pot's web UI in
`WKWebView`, keeps a `π` Menu Bar item to start/restart/stop the local Pot daemon, syncs appearance and Dock badge
over `host-bridge` v1, and signs in automatically via `scripts/login-cli.ts --token-only` (no token pasting).

## Architecture (modeled on upstream `earendil-works/pi`)

- **`Sources/PotCore/`** — pure `Foundation` + `Darwin` (no AppKit, WebKit, or SwiftUI; Swift 6 `Sendable` types,
  reusable for the future Phase 2 iOS Companion):
  - `PotConfig.swift` — resolves `PI_BOT_HOME` / `~/.local/share/pi-bot` / enclosing checkout and `com.pot.pibot` plist.
  - `PotServerInfo.swift` — strict `<stateDir>/server.json` parser, loopback check, POSIX PID liveness check.
  - `LoginEnvironment.swift` — merges login-shell `PATH` so Finder launches find Homebrew, Node, and `~/.local/bin`.
  - `DaemonController.swift` — pure `launchctl`, `login-cli.ts --token-only`, and `/signin?token=` URL builders.
  - `WindowState.swift` — deterministic state machine (`.stopped`, `.starting`, `.stopping`, `.connecting`, `.signingIn`,
    `.loading`, `.ready`, `.failed`) with single crash-recovery & auth-retry budgets.
  - `HostBridgeWire.swift` — strict closed v1 codec matching `web/src/host-bridge.ts`.
- **`Sources/PotKit/`** — AppKit + WebKit + UserNotifications shell:
  - `Pot/LocalPotDaemon.swift` — monitors `server.json`, manages LaunchAgent (`com.pot.pibot`) or managed Node child.
  - `Pot/LocalNotifications.swift` — Dock badge sync and bundle-guarded `UNUserNotificationCenter`.
  - `Page/HostBridge.swift` — weak-proxy `WKScriptMessageHandler` (`potHost`) avoiding retain cycles.
  - `Page/PageNavigation.swift` — origin pinning, external link routing, HTTP 401 `/` auto-sign-in trigger.
  - `Page/PotWebView.swift` — file picker, same-origin mic/camera grant, JS dialogs, downloads into `~/Downloads`.
  - `Window/` — `MainMenu`, `MenuBarItem`, `WindowCoverView`, `PotWindowController`.
- **`Sources/PotMac/`** — thin `main.swift` entry point.
- **`Tests/PotCoreTests/`** — Swift Testing (`import Testing`) coverage for `PotCore`.
- **`Tests/PotKitTests/`** — headless Swift Testing coverage for `LocalPotDaemon` and download destination sanitization.

## Build, test, and run

```sh
cd apps/pot-mac
make test                  # unit tests for PotCore + PotKit (auto-handles CLT-only vs full Xcode)
./scripts/build-app.sh     # builds and ad-hoc signs build/Pot.app (CONFIG=release for optimized build)
open build/Pot.app
```

On CommandLineTools-only Macs without Xcode, `make test` automatically passes the CLT `Testing.framework` and
`lib_TestingInterop.dylib` paths to `swift test`.

To sign with an Apple Developer ID certificate later:

```sh
CODE_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" CONFIG=release ./scripts/build-app.sh
```
