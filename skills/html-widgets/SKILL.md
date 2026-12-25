---
name: html-widgets
description: "Build self-contained interactive HTML widgets in /workspace that persist state through window.pi to a sibling .json file and stay safe inside Pot's isolated sandbox."
---

## Goal
Create polished, single-file `.html` interactive tools (checklists, trackers, calculators, mini-dashboards) in `/workspace` that open directly in Pot's Library preview modal with durable state via `window.pi` and zero broken browser APIs.

## Sandbox constraints
Pot renders `.html`/`.htm` files inside an opaque-origin `sandbox="allow-scripts"` iframe (`connect-src 'none'`, `referrerPolicy="no-referrer"`).
- Always start the file with `<!doctype html>` (UTF-8, single file, inline `<style>` and `<script>`, **under 1 MiB**).
- **Never** use `localStorage`, `sessionStorage`, `IndexedDB`, or `document.cookie` — they throw or fail inside the opaque origin.
- **Never** call `fetch()`, `XMLHttpRequest`, `WebSocket`, or load external CDNs, Google Fonts, or remote images/scripts — all network calls are blocked by CSP. Use inline SVG, `data:` URLs, or system fonts only.
- Put reusable widget files under a clear folder such as `widgets/<name>.html` (never under `runs/` or dot-prefixed paths).

## State persistence & chat handoff (`window.pi`)
Pot injects a frozen `window.pi` bridge (`version: 1`) when previewing a widget in the Library. Always guard access (`if (window.pi)`) so the file still renders cleanly if downloaded and opened standalone.

- **`await window.pi.load()`** — reads the sibling `<dir>/<stem>.json` sidecar file (`null` if it does not exist yet).
- **`await window.pi.save(data)`** — writes compact JSON (`<= 1 MiB`) to `<dir>/<stem>.json` (mode `0644`, readable by both the widget and the bot inside `/workspace`).
  - Rate-limited to **10 saves per 10 seconds**. Debounce rapid typing/slider edits (~400–600 ms) instead of saving on every keystroke.
  - Rejections are `Error` objects whose `err.message` equals one of these codes (never compare `err === "..."` directly):
    - `"conflict"`: the sidecar changed on disk (for example, edited by the bot or another tab). Call `await window.pi.load()`, merge or refresh UI state, and notify the user before retrying.
    - `"rate-limited"`: wait briefly and retry the latest state.
    - `"too-large"` / `"invalid-json"` / `"invalid"`: show a short inline warning and avoid infinite retry loops.
    - Also handle `"unauthorized"`, `"load-failed"`, `"save-failed"`, `"timeout"`, and `"bridge unavailable"`.
- **`await window.pi.send(text)`** — opens a **confirmation banner** so the owner can choose to send `text` (`<= 4,000` characters) to the bot's chat. It never sends automatically.
  - Resolves `true` if the owner clicks **Send to {bot}**.
  - Rejects with an `Error` whose `err.message` is `"dismissed"`, `"busy"`, `"unavailable"`, `"invalid"`, or `"cancelled"` — catch these cleanly and show calm inline feedback instead of an unhandled rejection.

## Styling & reliability
- Support both Light and Dark themes using `@media (prefers-color-scheme: dark)` and CSS custom properties.
- Make layouts responsive down to `390px` width (no horizontal overflow) with `>= 44px` tap targets on buttons and controls.
- Keep JavaScript defensive (wrap `JSON`/bridge calls in `try`/`catch`, render untrusted text with `textContent`, never `innerHTML`).
- Never embed API keys, passwords, tokens, or personal secrets in the HTML or sidecar JSON.

## How to check it's done
- The file starts with `<!doctype html>`, uses inline CSS/JS only, is valid UTF-8, and stays under 1 MiB.
- Zero references to `localStorage`, `sessionStorage`, `IndexedDB`, `fetch(`, or external `https://` script/font/CSS URLs.
- Initial load calls `window.pi?.load()`, saves are debounced via `window.pi?.save(...)`, and `"conflict"` / `"rate-limited"` / `"dismissed"` rejections are handled cleanly.
- If the widget tracks data the user wants you to inspect later, tell the user the HTML path (e.g. `widgets/tracker.html`) and its sibling JSON path (`widgets/tracker.json`).

## When to ask the user
- Before overwriting an existing widget's `.json` data schema or deleting saved entries.
- When requested behavior requires live network data inside the widget (explain that widgets are offline and offer to fetch/update the sibling `.json` from chat instead).

## Feedback source
- Runtime error banners forwarded via **Ask {bot} to fix** (`<widget-error>`), owner edits to the sibling `.json` file, and layout/theme tweaks requested after opening the preview in the Library.
