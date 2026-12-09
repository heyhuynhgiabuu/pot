# Vietnamese UI (M6) — i18n Design v2

**Status: approved and in progress (2026-12-06).** Replaces the 2026-11-19 single-bundle draft, which predated
code-splitting (14 lazy chunks), the `213,858 B` gzip First-load JS ceiling, and ~170 newer UI files (M8 Voice,
Browser Side Pane, Needs You / Desk, Jobs, Vault, Usage Charts, Autonomy Dial, Telegram, Secure Access).

## 1. Architecture: zero-duplication English keys + lazy Vietnamese chunk

- **Zero new dependencies:** hand-rolled `web/src/i18n.ts` (~80 lines) + lazy-loaded `web/src/i18n-vi.ts`.
- **Why English strings are the lookup keys (`tr("New bot")`, `tr("Message {name}", { name })`):**
  - First-load JS sits ~900 B below its `213,858 B` gzip ceiling. Shipping a separate `en.ts` dictionary or long
    dotted keys in `app.js` would pull lazy chunks' copy back into `firstLoad` and blow the budget.
  - Using the English string inline adds ~1–2 compressed bytes per call, preserves all 14 lazy chunk boundaries,
    and keeps existing English SSR & `design.test.ts` pins working without mass churn.
- **Lazy Vietnamese boot (`web/src/main.tsx`):**
  - Stored per browser in `localStorage["pibot.lang"]` (`"vi"` -> Vietnamese, anything else -> `"en"`).
  - `await bootLocale()` runs in `main.tsx` **before** `createRoot().render(<App />)`:
    - Sets `document.documentElement.lang = lang`.
    - When `lang === "en"`: loads **0 bytes** of Vietnamese.
    - When `lang === "vi"`: dynamically imports `./i18n-vi.ts` (emitted as `chunks/i18n-vi-*.js`, excluded from
      `firstLoad`), so there is **zero flash of English** and **zero First-load JS penalty**.
- **Plurals (`trPlural(n, one, other, vars?)`):** English chooses `one` / `other`; Vietnamese looks up `VI_MESSAGES[other]`
  (Vietnamese has no plural inflection) and substitutes `{n}` plus any extra `vars`.
- **Dates (`dateLocale()`):** returns `undefined` for English (preserving existing pins) and `"vi-VN"` for Vietnamese.
- **No frozen module-level constants:** always call `tr(...)` inside render/functions, never at top-level import time.

## 2. Vietnamese Glossary (everyday plain words, zero technical jargon)

| English | Vietnamese |
|---|---|
| Settings | Cài đặt |
| General | Chung |
| Appearance | Giao diện |
| Language | Ngôn ngữ |
| Bots / Main bot / New bot | Trợ lý / Trợ lý chính / Tạo trợ lý mới |
| Group chat | Nhóm trò chuyện |
| Computer | Máy tính |
| Permissions | Quyền |
| Vault | Két bảo mật |
| Usage | Sử dụng |
| AI accounts | Tài khoản AI |
| Connect apps | Kết nối ứng dụng |
| Needs you | Cần bạn duyệt |
| Done while you were away | Xong lúc bạn vắng mặt |
| Running now | Đang chạy |
| Allow / Allow once / Deny | Cho phép / Cho phép lần này / Từ chối |
| Routines / Library / Memory / Share | Lịch tự động / Thư viện / Bộ nhớ / Chia sẻ |
| Voice language / Voice transcription | Ngôn ngữ giọng nói / Chuyển giọng thành chữ |
| Live voice / Live voice provider | Giọng nói trực tiếp / Nhà cung cấp giọng trực tiếp |
| Listening / Thinking… / Working… / Speaking / Ending… / Muted | Đang nghe / Đang suy nghĩ… / Đang xử lý… / Đang nói / Đang kết thúc… / Đã tắt mic |

## 3. Automated Guard (`test/web/i18n.test.ts`)

Every test run statically scans all `tr("...")` and `trPlural(..., "...", "...")` calls across `web/src/**/*.{ts,tsx}` and fails if:
1. Any English string used in `tr(...)` / `trPlural(...)` is missing from `VI_MESSAGES`.
2. Any key in `VI_MESSAGES` is unused (dead key).
3. Any `{placeholder}` set differs between an English key and its Vietnamese value.
4. Any banned technical word (`slug`, `allowlist`, `SSE`, `SQLite`, `CDP`, `daemon`, `localhost`) appears in `VI_MESSAGES`.

## 4. Implementation Slices

| Slice | Scope |
|---|---|
| **0** | `web/src/i18n.ts`, `web/src/i18n-vi.ts`, `main.tsx` boot loader, Language switch in Settings › General › Appearance (`AppearanceRows.tsx`), `test/web/i18n.test.ts`. |
| **1** | Core daily surfaces: Sidebar, Rail, AccountMenu, App header, Chat, Timeline, Turns, Composer, Voice & Live Voice, Bot/Message menus, Command Palette, Shortcuts, basic dialogs. |
| **2** | Approvals, Needs You, Inbox, Undo Toasts, Desk (Away Summary), Jobs, Running Now, Autonomy Dial. |
| **3** | Settings, BotPage, Computer, Sites, Routines, Connect Apps, AI accounts / Models, Memory import, Vault, Usage Charts, Spend Limit, Telegram, Secure Access, Web Search, Push. |
| **4** | Info Pane, Library, Avatars, Markup, Browser Pane, Share & Templates, Group Rooms, Context & Trace panels, docs, full `npm test`, and real-browser E2E QA (light & dark). |
