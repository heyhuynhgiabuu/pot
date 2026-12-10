# Secure access (Tailscale Serve turned on from Settings) — design

Status: **S0 (this document), S1 (`src/core/tailscale.ts`, `test/tailscale.test.ts`), S2 (`src/core/secure-access.ts`,
`src/web/secure-access-api.ts`, the server wiring and routes, §3), and S4 (`web/src/SecureAccessCard.tsx`,
`web/src/secure-access.ts`, `ConnectApps.tsx` pointer) built (2026-11-24).** S5 on real machines has started: one
macOS run with the Tailscale app (see "Observed in S5" at the end of §7); everything else in "Unverified" still stands.

## 0. Why

Connect apps sign in over OAuth, and the apps only accept an `https` address for the sign-in return (owner decision,
docs/app-catalog-design.md §0). Over plain http the Connect apps page says so and offers nothing (§5, §7 there). Tailscale Serve
gives this computer a real https address on the owner's own Tailscale network (a Let's Encrypt certificate, no port
forwarding, reachable only from the owner's devices that are signed in to that network). pi-bot adds one switch in Settings:
on or off. The owner does everything else (install Tailscale, sign in, enable HTTPS) in Tailscale itself.

## 1. States and what the owner sees

Plain words for non-technical users. **The UI never shows a URL or a variable name except pi-bot's own address** (the same
rule as docs/app-catalog-design.md §5 and §7). Copy is a draft here; S4 fixes the final words.

| State | What is true | Draft copy | Action |
|---|---|---|---|
| `not-installed` | No Tailscale program on this computer | "Tailscale isn't installed on this computer. Install it and sign in, then come back." | none |
| `not-running` | Tailscale is installed but not answering (closed, still starting, its service is down, or only the command-line tool was installed without a background service) | "Tailscale isn't running. Open the Tailscale app and sign in, then try again. If you only installed the command-line tool, install the Tailscale app from Tailscale's website instead." | none |
| `signed-out` | Not signed in (`NeedsLogin`, `NoState`) | "Sign in to Tailscale, then come back." | none |
| `needs-approval` | Signed in, the device waits for approval (`NeedsMachineAuth`) | "Tailscale is waiting for this device to be approved. Approve it in the Tailscale admin console." | none |
| `paused` | Tailscale is paused (`Stopped`) | "Tailscale is paused. Resume it, then try again." | none |
| `too-old` | Tailscale older than 1.52 | "pi-bot needs a newer Tailscale (1.52 or later). Update Tailscale, then try again." | none |
| `https-off` | HTTPS or MagicDNS is off for the owner's Tailscale network | "HTTPS is off for your Tailscale network. Turn on HTTPS and MagicDNS in the Tailscale admin console, then try again." | none |
| `needs-permission` | Linux: Tailscale refuses to let this user change Serve (no "operator" set; 1.80.0 answers the write with `serve config denied`). Learned from a refused turn-on or turn-off, kept until one works | "Tailscale doesn't let pi-bot change this on this computer. The person who set up pi-bot can allow it (see the pi-bot README), then try again." | none |
| `address-in-use` | Something else already holds this computer's secure address and it is not pi-bot: another app's mount, a foreground Tailscale Serve session on port 443, or pi-bot's own handler left from another port | "Something else already uses this computer's secure address. Turn that off in Tailscale first." | none |
| `ready-off` | Everything is ready, Serve is off | "Ready. Turn on to reach pi-bot at a secure address on your Tailscale network." | **Turn on** |
| `on` | pi-bot's own handler is served at the root (`/`) of `https://<device name>` and Funnel is off | "On. Open pi-bot at `https://…`" (pi-bot's own address) | **Turn off** |
| `exposed` | Funnel is on for this computer's secure address (`<device name>:443`), whatever is mounted there: pi-bot's own `/`, only a leftover `/api`, another app's mount, or nothing (Funnel is set for the whole address, not per path). pi-bot never turns Funnel on; this reports what something else did | "**This computer's secure address is open to the whole internet.** pi-bot didn't do that; turn Funnel off in Tailscale." | **Turn off**, offered only while `canTurnOff` is true (removes pi-bot's own `/` mount when it is there; never Funnel) |
| `error` | Tailscale answered something pi-bot could not read (including a device name that is not a plain name), a run failed, timed out (10 s) or printed too much (1 MiB) | "Something went wrong talking to Tailscale. Try again." | none |

**Turn off from `exposed` (S1 review).** The state alone does not say whether Turn off will do anything. Funnel is set for the
whole address, so `exposed` covers four different situations: pi-bot's own `/` mount is served (Turn off removes it), only a
leftover `/api` points at pi-bot, another app's mount is there, or nothing is mounted (in the last three there is nothing of
pi-bot's to remove). Every reply therefore carries **`canTurnOff`**: `true` in `on`; in `exposed` only while the `/` mount is
pi-bot's own proxy for this port. It says what **pi-bot** would run (`serve … off`, or nothing), not what Tailscale will do
afterwards. Three things to keep in mind:

- **Tailscale may clear Funnel as a side effect.** Writing the Serve configuration makes Tailscale switch Funnel off for the
  whole address (Tailscale 1.80.0, from the PR #76 review; never observed). That is why Turn on never runs under Funnel: it
  would be pi-bot deciding to close the owner's public address. Turn off itself only removes `/`; whether Funnel stays on
  afterwards is unverified (§7).
- **The `API_EXPOSED` fixture may not match real Tailscale.** It encodes "Funnel on, only `/api` pointing at pi-bot" in the
  shape of `serve status --json`, not from a real answer: whether Tailscale accepts that combination at all, and what it
  prints for it, is unverified (§7). If it never occurs, that case is simply never reached.
- **`exposed` stays until the owner turns Funnel off.** Turn off removes `/` and leaves Funnel alone; the state then remains
  `exposed` (nothing of pi-bot's mounted, or only `/api`), still with the loud copy and no Turn on.

The state is decided in this order, first match wins: binary missing → `not-installed`; `status` did not answer →
`not-running`; unreadable → `error`; `BackendState` (`NoState`/`NeedsLogin` → signed-out, `NeedsMachineAuth` → needs-approval,
`Stopped` → paused, `Starting` → not-running, unknown → error); version below 1.52 → `too-old`; `CertDomains` empty or
`CurrentTailnet.MagicDNSEnabled` false → `https-off`; `serve status` unreadable → `error`; a device name that is not a
plain name (letters, digits, dots, hyphens; never empty) → `error`; **Funnel on `<device name>:443` → `exposed`, before
anything about mounts** (it wins over `address-in-use`: the public exposure is the more urgent message, and Turn on is
refused either way); a foreground Serve session holding port 443 → `address-in-use`; any handler on `<device
name>:443` whose `Proxy` is not exactly `http://127.0.0.1:<pi-bot port>` → `address-in-use`; the `/` mount
absent or not ours (a leftover mount such as `/api` does not count), or present without `TCP["443"].HTTPS` (nothing is
listening) → `ready-off`; else `on` with the address.

## 2. Mechanism (`src/core/tailscale.ts`)

pi-bot drives Tailscale only through its command-line program, with four fixed commands and nothing else:

| Purpose | argv |
|---|---|
| read the state | `status --json` |
| read Serve | `serve status --json` |
| turn on | `serve --bg --yes --https=443 --set-path=/ http://127.0.0.1:<port>` |
| turn off | `serve --https=443 --set-path=/ --yes off` |

`<port>` is the port pi-bot's own server bound (passed by the caller, checked to be a port number before anything runs).

- **Binary:** found once: a configured path (the `binaryPath` option: a server setting, never a request value), then fixed
  places (macOS: `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/usr/local/bin/tailscale`,
  `/opt/homebrew/bin/tailscale`; Linux: `/usr/bin/tailscale`, `/usr/sbin/tailscale`; Windows:
  `C:\Program Files\Tailscale\tailscale.exe`; a test passes its own list, so the machine it runs on cannot matter), then a
  `PATH` lookup. The configured path must be absolute, and so must every `PATH` entry (a relative one would run whatever sits
  at that spot in the working directory); a candidate must be a regular executable file. The configured path must be one too
  (the server checks it when it starts, `loadWebConfig`; S1 itself takes it as given). When a binary that was **found**
  can no longer be started (it moved, or lost its permission), pi-bot looks once more and retries the run on the new one, so
  a moved install needs no restart. A **configured** path is trusted as configured: that search never replaces it, so when
  the program moves behind a configured path the setting has to change.
- **Each run:** `execFile(binary, fixedArgv, { shell: false, timeout: 10 s, maxBuffer: 1 MiB })`, one run at a time (a
  turn-on holds the turn from its first read to its last), with `PATH` and `HOME` as the whole environment. On the deadline
  or the output cap the child is killed with SIGKILL, which no program can ignore, and the run is reported even if its end
  were never confirmed. The server leaves the deadline at 10 s; a test shortens it for one run through an injected runner.
  A run never rejects: a program that cannot start (missing, not executable, an executable file that is no program), and a
  call Node throws for instead of reporting, are failed runs (`not-found`, `not-executable`).
  For the Mac app's binary (or a link to it, which is what `/usr/local/bin/tailscale` usually is) `TAILSCALE_BE_CLI=1` is
  added, because that binary is also the Mac app and only acts as a command-line program with it. macOS itself adds `__CF_USER_TEXT_ENCODING` to
  every program it starts; that is the OS, not pi-bot.
- **Reads are reused for about 2 s** (the Settings page polls). A turn-on or turn-off always reads fresh.
- **Output never leaves the module.** `status --json` holds sign-in names, the device list and a sign-in URL. The module
  reads the few fields it needs and returns `{ state, address?, canTurnOff? }` only; raw output is never returned, logged or thrown.
- **Turn on (hard rules):** read the state first; **refuse unless it is `ready-off`** (the answer is the state found, and
  `serve` is not run at all). Reason: when HTTPS is not enabled for the network, `serve` stops to ask for it, and that
  prompt can hang or exit 0 without writing anything. After the run the Serve state is **read again**, and the answer is `on`
  only if pi-bot's own handler is there. The exit code is never trusted. The same gate is what keeps Turn on from ever
  running while Funnel is on (the state is `exposed`, not `ready-off`): writing the Serve configuration makes Tailscale switch
  Funnel off for the whole address, and that is the owner's decision, never pi-bot's.
- **Turn off:** runs only when pi-bot's own `/` mount is the one served: always in `on`; in `exposed` only when `/` is
  pi-bot's (with Funnel on and only a leftover or another app's mount there, there is nothing to turn off and nothing
  runs). That decision is `canTurnOff`, made once in `classify` and read by `turnOff`. Another app's handler is never removed,
  and Funnel itself is never touched. Verified by reading back, like the turn-on.
- **A failed `serve` run** (non-zero exit, timeout, too much output, binary gone) is reported as `error` (or `not-installed`),
  except Linux's operator refusal, which is `needs-permission`.

The tests use a fake binary (`test/helpers/fake-tailscale.mjs`, copied into a temp directory and run through the real
runner): it logs every argv and answers from a queue of fixtures (`test/helpers/tailscale-fixtures.ts`). The test file checks
every logged run against the four commands, so a `funnel`, `reset` or any other argv fails the suite.

## 3. Security model

**Who can reach pi-bot while on.** Only devices signed in to the owner's Tailscale network, through Tailscale's own encrypted
tunnel, on port 443, which `tailscaled` on this computer forwards to pi-bot at `127.0.0.1:<port>`. pi-bot keeps binding
loopback only; nothing is opened on the local network or the internet. Funnel (public internet) is the one thing that
changes this, pi-bot never turns it on, and the state `exposed` reports it loudly when something else did.

**What pi-bot controls.** The command line is the only door, and it is fixed: four argv, a binary path from a setting, no
shell, a minimal environment, a deadline and an output cap, one run at a time. No HTTP input ever reaches argv (the port
is a number; the device name from Tailscale's answer is only ever compared and shown, never passed back). Nothing Tailscale
prints is shown, stored or logged.

**What S2 does (built 2026-11-24, server only; the Settings page is S4).**

- **One control, one port.** `src/core/secure-access.ts` wraps one `Tailscale` (S1) bound to the port pi-bot *actually* bound
  (`PI_BOT_PORT=0` meant any free port until the server listened) and holds the last state read. `has(name)` is true for
  exactly one name, the device name of the address S1 validated, and **only while the held state is `on`**: every other
  state, `exposed` included, and "not read yet" clear it.
- **Host allow-list.** `src/web/app.ts` keeps its static names (loopback, the bound address, `PI_BOT_ALLOWED_HOSTS`) and adds
  the Tailscale name as a lookup on every request: exact match, no wildcard, nothing stored, so the name follows the last
  read (below). Until the first read completes the Tailscale name gets 403 like any stranger. The `Origin` check already
  compares with `Host`, so it keeps working unchanged.
- **Session cookie.** `Secure` when the request's `Host` is the Tailscale name, whatever `X-Forwarded-Proto` says (Serve
  forwards the original `Host`; the header is undocumented, §4). The rule for an owner-run proxy stays (`X-Forwarded-Proto:
  https`, or a non-loopback bind).
- **Funnel.** Any request carrying `Tailscale-Funnel-Request` gets 403 on every route, whatever its Host: belt and braces on
  top of the Host rule (pi-bot is on only while Funnel is off, and pi-bot never turns Funnel on).
- **Lifecycle** (`src/server.ts`). The state is read at start and every five minutes (a timer that never keeps the process up,
  cleared on stop); after Turn on or Turn off the held state is the one S1 read back. The first read is never awaited, so a
  slow or failing one cannot hold up the start; `GET` reads again when nothing is held yet. A read or a change that throws
  (only a bug can make S1 throw: a failed CLI, a program that cannot start included, is a state) holds `error` instead, so
  the name goes, and the caller still sees the failure.
- **Only from 127.0.0.1.** Serve forwards to `http://127.0.0.1:<port>` (the target S1 writes and reads back), so the feature
  exists only when pi-bot's socket is bound on exactly that address (the default). Anywhere else, `::1`, another loopback
  address such as `127.0.0.2`, `localhost` when it resolves to `::1`, a wildcard bind behind a proxy: no Secure access is
  built and no Tailscale program is ever run; `GET /api/secure-access` answers `unavailable` and the three POSTs answer 404,
  like routes that do not exist.
- **Binary path.** `PI_BOT_TAILSCALE_PATH` names the Tailscale program when the owner knows where it is: an absolute path to a
  regular file this user may execute, checked when the server starts (or it refuses to start); a configured path ends the
  search of §2. Unset: the fixed places, then `PATH`.

**Routes** (all owner session only, behind the router's existing CSRF rules, `Origin` = `Host` and `Sec-Fetch-Site`, and
`Content-Type: application/json`; a body with any field is 400 `unknown field`; nothing Tailscale printed is ever in an answer
or an error; no bot tool reaches any of it; S3's sketch said `/api/settings/secure-access`, the built path is
`/api/secure-access`):

| Route | Body | Answer | Extra rule |
|---|---|---|---|
| `GET /api/secure-access` | — | `{ state, address?, canTurnOff }`; `state: "unavailable"` off loopback | — |
| `POST /api/secure-access/on` | `{}` | `{ state, address?, canTurnOff }`, the state read back after the turn-on | the request's `Host` must be a loopback name: not through Serve, not through a proxy |
| `POST /api/secure-access/off` | `{}` | the same, after the turn-off | allowed from any address the owner is signed in on, so Serve can always be switched off |
| `POST /api/secure-access/handoff` | `{}` | `{ url }`: `https://<device name>/signin?token=<one-time token>`, the ordinary sign-in link on the secure address | loopback or the verified Tailscale Serve name (`access.has(name)`); the state is **read again** first, and 409 `secure access is not on` unless that read says `on` |

Turn on and the hand-off are refused from any other `Host` with one fixed sentence (403), because they are done at the
computer: the owner signs in on `http://127.0.0.1:…`, asks for the hand-off, and the browser opens the link, which signs it
in on the secure address with a `Secure` cookie. The token lives in that one reply only (never logged; the router's one log
line drops query strings). Connect apps' "is this https" needed no change: on the secure address the request's own `Origin` is
`https://…`, which `connector-oauth-api.ts` already requires.

**When the Tailscale name goes** (review of S2). It follows the last read, and a read happens after every Turn on or Turn off
(S1 reads the state back), before every hand-off, and every five minutes. So:

- A change made **outside** pi-bot (Serve switched off, Funnel switched on, in Tailscale itself) is not seen until the next
  read: up to five minutes during which the Tailscale name is still accepted on the strength of the held state. Nothing a
  signed-in owner could not already get is served in that window (the session, Origin and every other rule still apply),
  and it ends at the next read. A hand-off never leans on it: it reads first, and a public (Funnel) or switched-off address
  gets no sign-in link. The server could poll faster; five minutes was chosen to keep the CLI quiet.
- **During an in-flight Turn off** the name is still accepted until the turn-off has answered: well under a second
  normally. A hung run holds it for about its deadline, **10 s** (S1 kills the program at the deadline, and that kill cannot
  be ignored, so the run is reported right there); a failed run is not re-read, and the `error` state takes the name with
  it. A CLI that hangs on every call is seen failing after Turn off's two reads, about **20 s**: it reads the state, then
  Serve, before it would run anything, and the first failed read already ends it in `not-running`. A clean run followed
  by a hung read-back: about 10 s. In practice Tailscale stops forwarding when Serve goes off, so few requests can arrive
  through it in that window anyway; and a hand-off made during the turn-off waits for it (S1 runs one command at a time)
  and then reads.
- **During an in-flight Turn on** nothing changes until the read-back says `on` (a hung run ends in `error`, the name stays
  refused). Two Turn on at once run `serve` once: the second reads `on` and writes nothing.

**Known limits, accepted.** The device name becomes public (Certificate Transparency, §4); the content does not. A handler
pi-bot itself left behind from a run on another port is reported as `address-in-use`, with the copy above (the owner removes
it in Tailscale); pi-bot does not remove a handler it cannot prove is its own for this port.

## 3a. QR sign-in for another device (`web/src/qr.ts`, `web/src/secure-access.ts`, `web/src/SecureAccessCard.tsx`)

To sign in on a phone or tablet without typing or copying a token, the Secure access card renders a one-time `/signin?token=…` link (from the existing loopback-only `POST /api/secure-access/handoff`) as an inline SVG QR code using the in-repo ISO/IEC 18004 level-M encoder (`web/src/qr.ts`). No server route was added or changed.

**Flow.**

- **Start on loopback:** when **Start** succeeds (`state` becomes `on`) from a loopback address (`localhost`, `127.0.0.1`, `[::1]`, or `::1`) while the tab is visible (`document.visibilityState !== "hidden"`), the controller immediately calls `POST /api/secure-access/handoff` once and renders the QR panel inline (`"Sign in on your phone"`). No `handoff` request is sent while the tab is hidden; if a `handoff` reply arrives after the tab hid, the reply is discarded and never drawn, and any unshown code the server already minted for that request expires after 10 minutes or is evicted by the 8-code cap.
- **Opening Settings with `on` already active:** does **not** auto-mint a token. Shows **Show QR code** alongside **Copy** and **Open on this computer**.
- **Off loopback (e.g. via the `ts.net` address):** **Open on this computer** is hidden, while **Show QR code**, **Copy**, **Copy token** (inside the QR panel), and **Stop** remain available so a signed-in owner on `ts.net` can pair another device or iOS Home Screen PWA without bouncing back to `127.0.0.1`.
- **Inside the QR panel:** **Copy token** copies only the bare one-time token synchronously from a private controller closure (never React state/DOM) so Safari keeps user activation; **New code** requests a fresh handoff URL and resets the 120 s auto-hide timer; **Hide** clears the QR and closure token immediately. If minting fails (or returns a URL rejected by `safeHandoffUrl`), the card clears any shown QR and shows `"Couldn't create a sign-in code. Try again."` with retry via **Show QR code**. Activating **Show QR code** moves focus to **Hide** once the panel renders (auto-mint after **Start** does not move focus); whenever the QR clears while focus is inside the QR panel (including **Hide** or a failed **New code**), focus returns to **Show QR code**.
- **Rendering:** `<svg role="img" aria-label="One-time sign-in QR code" shape-rendering="crispEdges" viewBox="0 0 N N">` with quiet zone 4, one `<rect>` (`--qr-bg: #ffffff`) and one `<path>` (`--qr-fg: #000000`) — black on white in both light and dark themes — sized to whole CSS pixels per module (`clamp(floor(196 / N), min 3)`) via `width`/`height` attributes so 1× DPR readers decode crisply without sub-pixel scaling.
- **Announcements:** the card's single `data-secure-access-status` polite live region announces `"Sign-in QR code shown"` and `"Sign-in QR code hidden"` without adding extra `role="status"` elements or mutating the live region when no QR was shown.

**Clearing rules.**

- The controller validates and encodes the handoff URL once into derived SVG path geometry (`QrSvgData`); only that derived `QrSvgData` is stored in React component state — never the raw handoff URL or plaintext token, never persisted to storage, and never placed in `aria-label`, `title`, `data-*` attributes, URLs, or logs.
- Cleared immediately on **Hide**, after **120 s**, on `document` `visibilitychange` to `hidden`, on unmount / Settings close, and whenever state leaves `on` (via **Stop** or polling) or the `on` address changes.
- A monotonic sequence counter (`qrSeq`) discards any late `handoff` response arriving after **Hide**, **Stop**, visibility hide, or unmount; an in-flight lock prevents double clicks on **Show QR code** / **New code**; and `safeHandoffUrl` validates the URL (`https:`, matching origin, `/signin`, no userinfo/fragment, single non-empty `token`) before encoding.

**Security reasoning.**

- **One-time 10-minute token:** `POST /api/secure-access/handoff` mints an in-memory 32-byte random token (stored as SHA-256 on the server, `SIGNIN_TTL_MS = 10` minutes, consumed once by `Auth.signIn`). Auto-hiding the QR after 120 s narrows the window for shoulder-surfing on the computer screen while leaving plenty of time to scan.
- **Tailnet-only reach:** the encoded link targets `https://<device name>/signin?token=…`, reachable only over Tailscale's encrypted tunnel by devices signed in to the owner's Tailscale network; `handoff` re-reads Tailscale state first and refuses (`409`) if Serve is off or Funnel is active, and `Tailscale-Funnel-Request` is refused (`403`) on every route.
- **Loopback or Tailnet minting:** `POST /api/secure-access/handoff` accepts loopback hosts or the verified Tailscale Serve name (`access.has(name)`) and refuses unrelated reverse proxies (`403`). `POST /api/secure-access/on` remains loopback-only.
- **Copy is address only:** card-level **Copy** copies only the plain `https://<device name>` address, never the `?token=` handoff link. Inside the QR panel, **Copy token** copies only the bare one-time token (valid 10 minutes, single use) for installed apps such as iOS Home Screen PWAs whose cookie store is isolated from Safari.
- **Headers already set:** `setSecurityHeaders` (`src/web/http.ts`) already sends `Referrer-Policy: no-referrer` and `Cache-Control: no-store` on every response, preventing token leakage via `Referer` headers or caches.

## 4. Tailscale facts this design relies on

Read from the Tailscale source and documentation (tailscale/tailscale on GitHub; tailscale.com/kb). **None was run on a
real Tailscale in this slice**; §7 lists what a real run must confirm.

| Fact | Source |
|---|---|
| The browser's `Host` header reaches pi-bot unchanged: the reverse proxy sets `r.Out.Host = r.In.Host` | `ipn/ipnlocal/serve.go` (the `ReverseProxy` `Rewrite`) |
| A request's client-supplied `Tailscale-User-*` headers are removed before proxying (so pi-bot never sees forged ones) | `ipn/ipnlocal/serve.go` |
| A request that came through Funnel is marked with the header `Tailscale-Funnel-Request` (pi-bot looks at its presence only, and refuses it: §3) | `ipn/ipnlocal/serve.go`; not observed |
| `X-Forwarded-Proto` is set only on TLS connections and is not documented: **do not depend on it** | `ipn/ipnlocal/serve.go`; absent from the Serve documentation |
| With `--bg` the Serve configuration lives in tailscaled and persists across its restarts and the CLI exiting | `cmd/tailscale/cli/serve_v2.go`; Serve documentation |
| With HTTPS on, the device names get public certificates and appear in Certificate Transparency logs | tailscale.com/kb "Enable HTTPS" |
| On Linux, only root or the user set with `tailscale set --operator=$USER` may change Serve | `ipn/ipnserver/server.go` `checkServePermission`; Serve documentation |
| The App Store and Standalone Mac builds both support Serve to localhost ports | Serve documentation (macOS) |
| `status --json`: `BackendState` is one of `NoState`, `NeedsLogin`, `NeedsMachineAuth`, `Stopped`, `Starting`, `Running`; `Self.DNSName` ends with a dot; `CurrentTailnet.MagicDNSEnabled`; `CertDomains`; `Version` | `ipn/ipnstate/api.go` (`ipn.Status`) |
| `serve status --json` is the Serve configuration: `TCP:{"443":{HTTPS:true}}`, `Web:{"<name>:443":{Handlers:{"/":{Proxy:"http://127.0.0.1:8787"}}}}`, `AllowFunnel:{"<name>:443":bool}`; the key is the device name without its final dot | `ipn/serve.go` (`ipn.ServeConfig`); `cmd/tailscale/cli/serve_v2.go` |
| Foreground sessions (`tailscale serve` without `--bg`) are in the same answer under `Foreground`, each a whole configuration of its own; Tailscale 1.80.0 refuses a background listener on a port one of them holds | `ipn/serve.go` (`ServeConfig.Foreground`); PR #76 review. Not observed |

**Flag spelling** (`--bg --yes --https=443 --set-path=/ <target>` and `off`, `status --json`, `serve status --json`):
verified from the Tailscale documentation and source, **not run on a real Tailscale**. The tests prove pi-bot sends exactly
these and nothing else, against the fake only. (Since then, S5 on macOS 1.104.7 ran the read and the turn-on with these
flags; `off` has not been run on a real Tailscale yet.)

## 5. What pi-bot will not do

- Install, update, start or quit Tailscale.
- Sign in, approve a device, or enable HTTPS or MagicDNS: those are the owner's actions in Tailscale and its admin console.
  pi-bot only reports the state and says where the owner has to act.
- Turn Funnel on, or run `tailscale funnel` in any form.
- Run `serve reset`, `tailscale up` or `down`, `set --operator`, or edit any Tailscale file or setting.
- Run any Tailscale program while pi-bot is not bound on loopback: the feature is unavailable there.
- Talk to Tailscale's local socket or API directly; only the command-line program, with the four argv of §2.
- Show or store anything Tailscale printed.

## 6. Slices

| # | Scope | End state |
|---|---|---|
| **S0** | This document | **Done (2026-11-23).** |
| **S1** | `src/core/tailscale.ts`, the fake binary, the fixtures, `test/tailscale.test.ts` | **Done (2026-11-23).** Every state from its fixture; the exact argv of a read, a turn-on and a turn-off, and no other argv on any path; a hung run → `error` once the deadline passes with the child killed (10 s by default; the test shortens it; also with a child that ignores SIGTERM); an oversized answer → `error`; a device name with shell metacharacters is refused and stays out of argv; a turn-on refused outside `ready-off` without running `serve`; exit 0 without a written handler → not `on`; another app's handler never turned off; PATH+HOME only (and the Mac switch); Linux `needs-permission` kept until a change works; the 2 s reuse; one run at a time. No route, UI or server wiring. |
| **S2** | Server wiring and routes | **Done (2026-11-24).** `src/core/secure-access.ts` (one `Tailscale` bound to the port pi-bot actually bound, the held state, `has(name)` true only while `on`), the Host allow-list and the secure cookie of §3, the Funnel header refusal, `src/web/secure-access-api.ts` (the four routes of §3), `src/server.ts` (read at start and every five minutes, cleared on stop; `PI_BOT_TAILSCALE_PATH`, checked at start), `unavailable` unless the socket is bound on exactly 127.0.0.1. Review fixes: the hand-off reads the state again before it mints a link, and the name's windows are written down (§3 "When the Tailscale name goes"). Tests over real HTTP against the fake binary (`test/web/secure-access-api.test.ts`, `test/secure-access.test.ts`). Connect apps' https check needed no change (it reads the request's `Origin`). |
| **S3** | Routes | **Built inside S2** (the four routes above, under `/api/secure-access`); no separate slice. |
| **S4** | Settings UI | **Done (2026-11-24).** `web/src/secure-access.ts`, `web/src/SecureAccessCard.tsx`, and `GeneralPage` (`SettingsPages.tsx`): the §1 copy and single primary action per state (`Start` in `ready-off` and `needs-permission`; `on` shows the address with `Copy`, `Open on this computer` via handoff, and `Stop`; `exposed` shows the plain warning and `Stop` only when `canTurnOff` is true, never `Start`; hidden when `unavailable`), light polling while open and visible, sequence-numbered ordering guard, one-in-flight write lock, and plain error sentences. Connect apps' "App sign-in isn't available here..." copy (`ConnectApps.tsx`) offers **Open Secure access**, which closes Connect apps and opens Settings › General. Tested in `test/web/secure-access-ui.test.ts` and `scripts/secure-access-browser.ts` (against the fake binary). |
| **S5** | Real Tailscale checklist, README, `docs/design.md` deviations | Run on a real Tailscale (Mac app, Homebrew/standalone, Linux, Windows): confirm every item below, record results (no secrets), fix flags or copy if needed. |

## 7. Unverified

None of these had been run against a real Tailscale before S5. S5 confirms each; the notes in brackets say what the
macOS run ("Observed in S5") settled.

- The exact flag spelling and that `--yes` never reaches the interactive "enable HTTPS" prompt (the `ready-off` gate keeps
  pi-bot away from it in any case). (macOS 1.104.7: the read and the turn-on worked with these flags; the turn-off and
  the HTTPS-off prompt were not run.)
- What `serve status --json` prints when nothing is configured (`{}`, `null` or nothing: all three are read as off).
- Linux refusal wording. pi-bot matches two ("operator"…, and Tailscale 1.80.0's `sending serve config: Access denied:
  serve config denied`, which comes from the PR #76 review): neither was observed on a real Tailscale, and a third wording
  would read as `error`. Tailscale older than 1.80 might also refuse the read to a non-operator (the page would then say
  "not running").
- Turn off removes `/` only. A mount such as `/api` that points at pi-bot stays in Tailscale until the owner removes it;
  pi-bot reports `ready-off` meanwhile and Turn on does not touch it (both from the Serve documentation, not run).
- The stored form of a handler set by hand as a bare port (`8787` vs `http://127.0.0.1:8787`); only the full form is
  recognised as ours.
- The Windows binary path, and whether `PATH` and `HOME` are enough there (`HOME` is usually unset on Windows).
- Whether `serve … off` also clears `TCP:443` (harmless either way: the next turn-on writes it again).
- The admin console page for HTTPS and MagicDNS (no URL is shown; S4 decides whether to link it).
- The Mac link case (`/usr/local/bin/tailscale` pointing at the app) is tested only where the app is installed.
- The documentation links in §4 were not fetched again in this slice.
- A TCP forward on 443 with no Web entry (`TCP: {"443": {"TCP": ...}}`) classifies `ready-off`: does
  `serve --https=443 …` then fail, or replace the forward?
- A proxy written with a trailing slash (`http://127.0.0.1:8787/`) is treated as another app's handler (`address-in-use`).
- Windows: `PATH` and `HOME` alone are likely not enough (Windows programs usually need `Path` and `SystemRoot`).
- `needs-permission` is sticky on purpose (kept until a turn-on works), so the S2 UI must keep its Turn on button enabled
  in that state: a retry is the only thing that clears it.
- That writing the Serve configuration switches Funnel off for the whole address (Tailscale 1.80.0, per the PR #76 review:
  a Serve write applies Funnel `false`), which is why `exposed` refuses Turn on: not observed on a real Tailscale.
- Funnel set inside a foreground session is not read (only that session's TCP ports are).
- Whether `serve … off` under Funnel leaves Funnel on (pi-bot only removes `/` and expects so), and whether Tailscale clears
  Funnel as a side effect of a Serve write (1.80.0, per the PR #76 review): never observed.
- The `API_EXPOSED` fixture (Funnel on, only `/api` pointing at pi-bot) follows the shape of `serve status --json`, not a
  real answer: whether Tailscale accepts that combination, and what it prints for it, is unverified.
- `canTurnOff` says what **pi-bot** would run (its own `/` is the one served); what the public internet sees afterwards is
  Tailscale's doing.
- `Tailscale-Funnel-Request`: that tailscaled marks a request which came through Funnel with it is read from the Serve source
  (`ipn/ipnlocal/serve.go`), never observed; pi-bot relies on the header's presence only, never its value.
- That a request through Serve reaches pi-bot with the original `Host` and no `X-Forwarded-Proto` pi-bot could lean on, on a
  real install: the tests send exactly that shape by hand. (macOS 1.104.7: the original `Host` is inferred from a phone's
  message `POST` passing the `Origin` check; `X-Forwarded-Proto` was not inspected.)

**Observed in S5 (real machines):**

- **macOS with Homebrew `tailscale` CLI only (observed 1.104.7):** `brew services` shows no running service (`none`),
  `/Applications/Tailscale.app` and `/var/run/tailscaled.socket` are absent, and `tailscale status --json` exits 1 with
  `failed to connect to local Tailscale service; is Tailscale running?`. pi-bot classifies this as `not-running` (the CLI
  cannot tell an unopened app apart from a CLI-only install without a running service), so the `not-running` copy in §1
  covers both opening the Tailscale app and installing it from "Tailscale's website" (no address is shown, as in `not-installed`).
- **macOS with the Tailscale app (observed 1.104.7, 2026-11-24):**
  - Installed but switched off, `status --json` reports `BackendState: Stopped`. Once the owner switched it on:
    `Running`, MagicDNS on, one certificate domain.
  - **Start** from Settings › General wrote exactly one handler. `serve status --json` then showed `TCP 443` with
    `HTTPS: true` and one `Web` entry, `<device name>:443`, path `/` proxying to `http://127.0.0.1:8787`, which is the
    full form pi-bot recognises as its own. There was no Funnel entry. The card showed `on` with the address.
  - Requests from the same Mac to the `ts.net` address without a session got 401 for `GET /`,
    `GET /api/secure-access`, and `POST /api/secure-access/handoff` with no `Origin`: they reached pi-bot through Serve
    and stopped at the session check (which runs before the `Origin` and loopback checks of the hand-off). This does
    not show which `Host` arrived: `127.0.0.1` is on the allow-list too.
  - `GET /` with a hand-set `Tailscale-Funnel-Request` header also got 401 through the `ts.net` address, but
    403 when sent straight to `127.0.0.1:8787`. So through Serve, a client cannot fake that header. Most likely Serve
    removes it from requests that did not come through Funnel; this was not confirmed against a real Funnel request.
  - **QR sign-in (#82), reported by the owner:** they scanned the card's QR code with an iPhone that had Tailscale on
    and was signed in to the same network. The phone's browser opened pi-bot on the `ts.net` address already signed in,
    and a message sent from the phone went through. Scanning a fresh code from **New code** signed in again.
    Inferred, not inspected: sending a message is a `POST` that pi-bot refuses with 403 unless `Origin` matches `Host`,
    so Serve passed the device name through as `Host`.
  - **Observed on macOS (2026-12-05 E2E QA on `http://127.0.0.1:8787/` and `https://<device>.ts.net`):**
    - **Loopback Settings › Computer (`on`):** QR was not auto-shown on open; **Show QR code** rendered crisp
      `196×196` SVG (`1` `<rect>`, `1` `<path>`), **New code** refreshed the path, **Hide** cleared it cleanly, and
      zero `?token=` strings appeared in visible DOM text or attributes.
    - **Handoff & consumed-token refusal:** **Open on this computer** (`POST /api/secure-access/handoff` `200`) signed
      into `https://<device>.ts.net/` automatically; revisiting the exact same `/signin?token=…` URL a second time
      was refused with HTTP `401` (`invalid, expired or already used sign-in token`).
    - **Off-loopback `https://<device>.ts.net/`:** Settings › Computer hid **Show QR code** and **Open on this
      computer**, displayed `"Open pi-bot on this computer to sign in another device."`, and kept **Copy** + **Stop**;
      Connect apps recognized HTTPS (no plain-HTTP warning).
    - **Stop & Start round-trip:** **Stop** (`POST /api/secure-access/off` `200`) transitioned cleanly to `ready-off`
      (`Start` shown), and **Start** (`POST /api/secure-access/on` `200`) returned to `on` and auto-showed the QR SVG.
  - Still not observed on this machine:
    - Funnel refusal against a real Funnel request;
    - the QR 2-minute auto-hide timer;
    - Linux Tailscale (`--operator`) and Windows paths.
