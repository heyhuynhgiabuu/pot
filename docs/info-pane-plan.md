# Info pane (Grok Bot's right column): plan

Status: APPROVED by the user 2026-11-18 (scope table as proposed; Upload next). Reverses docs/settings-design.md "the right bot panel and its
open/close state are removed" (user request 2026-11-18: "y như grok bot"). Settings stays a dialog.

Sources: the user's Grok screenshots (2026-11-18), docs/research/grok-bot-screens.md:404-416, advisor task
mwkmmr9l-6229. Rule kept: "No dead buttons" (docs/grok-parity-plan.md:57).

## Scope (proposed)
| Grok element | Verdict | Why |
|---|---|---|
| Pill with chevron, ⌘⇧I (Mac) / Ctrl+Alt+I, pane column, × | adopt | client only |
| Big avatar + name | adopt | data exists |
| Avatar editor, tab "Bot" (shapes, colours, Reset), live | adopt | `parseAvatar` exists; PATCH lacks `avatar` |
| Avatar "Generate" (AI image) | drop now | no image model in the app; cloud cost |
| Avatar "Upload" | defer (first follow-up) | new avatar kind + storage + serving route |
| Activity: Suggested → Create a routine, Hide | adapt | no HTTP create: fills the composer, focuses it |
| Activity: Bot's computer Awake/Asleep | adapt, no thumbnail | headless VM; needs an honest `running` signal |
| Activity: Voice chat | drop (M8) | nothing exists |
| Share | drop in the pane; shipped in the chat header (M6 slice S6) | a bot-level action, not a pane section: the header's Share menu (Create a copy, then View template details / Update template / Delete template) — docs/share-plan.md, docs/design.md §4 |
| Library | adopt as slice 6 (user request 2026-11-18, reversing the M4 defer) | files API over the bot's workspace; strict serving: path containment, type from bytes, CSP sandbox, attachment for unsafe types |
| Room pane: Members | adopt (moves the Members dialog in) | one place for members |
| Room pane: Details (routines), Library | drop | routines never post into rooms |

## Information architecture
- Pane only: avatar editing. Settings only: role, websites, routines, memory, usage, danger zone, rename.
- Settings › About shows the avatar read-only.

## Model / data
- PATCH /api/bots/:slug `{ avatar: {shape,color} | null }` (null = reset to derived / PRIMARY_AVATAR).
- `SandboxEnv.running` + `BotEnvs.status(slug)` → `GET /api/bots/:slug/computer` `{ status: awake|asleep|none }`;
  polled ~10 s while the pane is open. No idle sleep exists: Awake lasts until restart (stated).
- Pane open state: localStorage boolean, global; not in the URL. Suggested "Hide": localStorage, global.

## Interaction
- Pill = `<h1><button aria-expanded aria-controls="info-pane">`; status text a sibling span.
- Grok's pill (user screenshot F8716465): small avatar + name + "›" chevron, one line, no status subline. Open
  Decision (user-approved): the pill is one line like Grok; idle shows no status; while busy a "Working…" (or the
  step's phrase) appears beside the pill, outside the button, as a polite live region.
- ⌘⇧I on a Mac, Ctrl+Alt+I elsewhere toggles (platform from `navigator`). Never Ctrl+Shift+I: it opens DevTools on Windows/Linux and
  pi-bot runs in a browser tab (review 2026-11-18). Off while Settings or an overlay is open, while a key is held, and when no chat
  or group chat is on screen (empty state, New group chat form).
- `<aside id="info-pane">` complementary, non-modal ≥1024 px (330 px column); 768–1023 overlay = dialog; <768 sheet.
- Open: focus the pane heading; close (× / shortcut / Esc): focus back to the pill. While the pane is a modal dialog (below
  1024px) Esc is heard on the document and the pane takes the focus when it becomes modal (restored open on a narrow window,
  or a resize), so the Tab trap applies; a menu or another dialog on top keeps its own Esc.
- Avatar picks are saved one at a time per bot (`web/src/avatar-changes.ts`): a refused newest pick goes back to the avatar the
  server last confirmed, and the 4 s bot-list poll never overwrites a bot whose change is pending. A refusal that arrives after
  the user left the bot or closed the pane shows as the app's notice. A bot on its derived look starts the editor from a circle
  in the palette colour nearest its disc.
- Switching chats keeps it open, content follows; the avatar editor closes.

## Slices (end states)
1. Avatar PATCH + pane shell + Bot-tab editor — PATCH 200/400/404/null-reset; pill and the shortcut toggle; open state survives
   reload; a pick updates sidebar + pill at once and survives reload. Amend settings.test.ts:810 and the pill-is-div
   assertions.
2. Suggested — Create a routine fills + focuses the composer; Hide survives reload; absent in rooms.
3. Computer card — Asleep before the first tool call, Awake after; hidden / "runs directly" with sandbox off.
4. Room pane: Members — the Members dialog content lives in the pane; old entry points open it.

5. Avatar Upload (5a server, 5b client).
   - 5a server: done (worker, not committed). `PUT /api/bots/:slug/avatar` (raw `image/png` | `image/webp`, ≤ 512 KiB, ≤ 512 px per side,
     header sniffed in `src/core/avatar-image.ts`, no decoding, animated WebP refused; 415/413/400/404, Origin and session checked) stores
     `<dataDir>/avatars/<slug>.img` (0700/0600, outside the VM's `workspace/<slug>`) and commits `BotRecord.avatarImage` (first 16 base64url
     characters of the SHA-256) under the slug lock. `GET …/avatar?v=` serves it only while the record has `avatarImage` and the file still hashes
     to it (type re-sniffed, CSP `default-src 'none'; sandbox`, ETag, `immutable` for a matching `v`). `GET /api/bots` entries carry
     `avatarImage?`. A PATCH `avatar` (pick or null) clears the picture and its file; delete clears `avatar` and `avatarImage` (it never cleared
     `avatar` before: a bot re-created under the slug inherited it) and moves the file to the trash as `avatar.img`.
   - 5b client: done (worker, not committed). The editor has an Upload button (a button that opens a hidden file input: PNG, JPEG, WebP, GIF;
     SVG and anything over 20 MB are refused before decoding). `prepareAvatarImage` (`web/src/avatar-image.ts`, browser pieces injected) decodes
     with the photo's turn applied, centre-crops to a square, draws 256×256 and encodes WebP 0.9 (PNG when the browser has no WebP encoder; over
     512 KiB is refused). The blob goes `PUT …/avatar` through the same per-bot queue as picks and Reset (`avatar-changes.ts`: a bot's look is
     the pair `{avatar, image}`; pick → upload → pick lands in order; a pick or Reset drops the image at once). An upload is not optimistic:
     the page's CSP (`img-src 'self' data:`) blocks `blob:` URLs, so the old look stays until the server confirms. A bot with a picture shows it
     as a circle (`object-fit: cover`, `.image-avatar`) in every `Avatar` (rail, rows, pill, pane, room chips) through `AvatarImagesContext`; no
     shape is checked in the editor while it shows, and Reset is on when either avatar or picture is stored.

6. Library tab (user request 2026-11-18, reversing the M4 defer; 6a server, 6b client).
   - What it shows: the bot's workspace tree `<dataDir>/workspace/<slug>` — the files the bot makes in `/workspace`. Regular files only
     (lstat), dot-files and symlinks skipped at every level, newest first, capped at 500 entries with `truncated`. A missing workspace
     is an empty library, not an error. Rooms get no tabs (no shared workspace exists).
   - 6a server: `GET /api/bots/:slug/library` → `{ files: [{ path, size, mtime }], truncated }` (path relative, "/"-separated).
     `GET /api/bots/:slug/library/file?path=…` serves the bytes: the path must stay inside the workspace after resolve + realpath
     (no absolute, no `..`, no NUL; a symlink → 404), ≤ 20 MiB (else 413). Type from the bytes, never the name: PNG/JPEG/GIF/WebP/PDF
     and UTF-8 text (no NUL) serve inline, everything else — and every HTML/SVG name — as `application/octet-stream` +
     `Content-Disposition: attachment`; inline needs ≤ 5 MiB. Every file response carries CSP `default-src 'none'; sandbox`, nosniff,
     CORP same-origin, `Cache-Control: no-store`, an ETag (304 on If-None-Match); the session gate already covers /api.
   - 6b client: tabs under the name in the bot pane — Activity (today's content, default) | Library, as small pills like Grok.
     Library lists icon + name (+ dir when nested), human size, relative mtime; empty state "Pages, files, and apps this bot makes
     show up here."; a truncated note; a row opens `/api/bots/:slug/library/file?path=…` in a new tab (noopener) — inline types render,
     the rest download. The list loads on tab activation and polls every 10 s while the pane is open, the Library tab is active and the
     page is visible.

7. Library row upgrade (user request 2026-11-19, Grok screenshots; 7a server pins, 7b client hover + menu).
   - Row: the display name (the save stamp stripped — `displayName`), the folder small when nested (as today); the right
     side keeps size + relative time and gains a "…" button that appears on hover/focus-within (aria-label "File actions");
     clicking the row still opens the file, a click on "…" must not.
   - Pin: `BotRecord.pins?: string[]` (workspace-relative, additive like `avatarImage`). `PUT /api/bots/:slug/pins`
     `{ path, pinned }` → 200 `{ pins }`: pin validates the file through `statLibraryFile` (it must exist), unpin does not
     (a bot may have deleted it); caps at 50; 400/404 as usual. The list marks each file `pinned: true`; pinned files sort
     first (client-side). A pin whose file is gone just does not show; if the file returns, the pin does.
   - Float card on row hover (decorative, `aria-hidden`): the image preview (an `<img>` of the file route — only the
     sniffed-inline image kinds, never svg: the server serves svg as an attachment), the kind word (Image/Text/PDF/File),
     the display name, and `bot name · full date` (Intl, like Grok's "Tue, Sep 29 11:11 AM"). Clamped inside the pane;
     gone on mouse leave. The row's own text already carries name/size/time for screen readers.
   - The "…" opens the menu primitive with Pin / Unpin (the only item for now); the toggle updates the list state at
     once and the 10 s poll reconciles. Teach-a-task-style extras (delete, download) come later — no dead items.
   - After a pin (user's Grok screenshot 2026-11-19): the list gains a filter row under the tabs — two pills,
     "Pinned" and "All" (All default; remembered per browser like the tab's other state). "Pinned" shows only the
     pinned files; "All" shows a "Pinned" group header above the pinned files when there are any, then an "Older"
     group header above the rest (user request 2026-11-19 — the original "no buckets" deviation was wrong: Grok labels
     the rest "Older"). The row's "…" menu also carries Download (an `<a download>` with the clean name; the only
     other item is Pin/Unpin).

8. Library row redesign + Pinned/All (user request 2026-11-19, after live-testing slice 7; client only) — done (worker mwkx1odf-d4ca, lead-verified: 772/765/0/7; thumbnails through the strict file route, svg never an img; the size and folder text dropped; age + "…" hover-only in CSS; Pinned | All pills remembered per browser, group header only when pins exist; in the Pinned view an empty library reads "No pinned files yet." instead of the general copy).
   - Rows: a thumbnail for previewable images (`<img>` of the file route, ~28px, object-fit cover; svg never), the
     display name; the folder text and the size are DROPPED; the relative time and the "…" button show only on
     hover/focus-within. Click still opens the file; the thumbnail is decorative (alt="", aria-hidden).
   - The filter pills "Pinned" | "All" under the tabs (All default; remembered), a "Pinned" group header above the
     pinned files when there are any, pinned first (then newest-first). From the user's Grok screenshot 2026-11-19.
   - Bot reads big photos now: the harness passes pi-durable's Photon image processor to `createCodingTools`, so the
     read tool turns a photo upright and shrinks it into the model's 2000×2000 limit instead of refusing it (verified:
     a 3024×1964 PNG prepared to a 2000×1299 JPEG through both the worker and the in-process path).

9. Image lightbox (user request 2026-11-19, Grok screenshot; client only) — done (worker mwlewov5-5dc5 over three rounds: base + chat-area scope + markup; lead-verified each round; the worker caught its own inverted natural/display scale before delivery).
   - Clicking a previewable image — a Library row OR a message's attachment chip — opens an in-app lightbox over a dark
     scrim instead of a new tab: the image centred, fit to the viewport, its natural aspect; the file's display name in a
     pill top-centre; Download (an `<a download>` to the file route) and × top-right; Esc / scrim / × close it, focus
     moves to × on open and back on close, Tab trapped (dialog.ts). NON-image files keep the new tab.
   - Filmstrip like Grok: when the library list holds several previewable images, thumbnails below (the current one
     ringed), ‹ › arrows, and "n / total"; ← → keys step. One lightbox per app (module state like info-pane.ts or App
     state — follow the app's overlay patterns), above the info pane, and its Esc must win over the pane's own Esc.
   - SCOPE (user request 2026-11-19, Grok screenshot 2): the lightbox covers only the CHAT AREA between the sidebar and
     the info pane — the sidebar, the info pane and the composer all stay visible and clickable. Not a full-viewport
     fixed overlay: it fills the chat column's box (absolute within the chat wrapper, above the transcript), and the
     filmstrip + counter sit just above the composer.
   - The chat's own composer stays as it is (it is outside the overlay), its placeholder becomes
     `Message about "<display name>"` while the lightbox is open, and sending from it sends the text WITH the open
     image as the message's attachment (the slice-7 attachments field — the bot reads the `[Attached …]` line and
     opens the file); the lightbox closes on send. Opened from a message chip, the same bot chat is the context.
   - Markup (slice 10, user request 2026-11-19 "triển khai hết"): the third top-right button enters markup mode — a canvas
     over the picture (pointer capture, strokes stored in the image's NATURAL pixels, dpr-aware), 4 pen colours, 3 widths,
     Undo (Ctrl/Cmd+Z), Clear, Cancel; Esc leaves markup with the lightbox open (the lightbox's Esc is suspended).
     Save composes original + strokes at natural resolution into a PNG named `<display name> annotated.png`, uploads it
     (api.upload), prepends it to the strip and selects it; a failure keeps the strokes and stays in markup.
   - Sending from the composer attaches the open image BY ITS OWN PATH: the uploads-only gate was relaxed
     (2026-11-19, user request) so any contained workspace file may ride along — no copy, the workspace keeps one file.

## Decisions
- Scope table accepted; Upload is slice 5 (after 1–4). Library was deferred to M4 with "no files API; serving bot files = XSS risk";
  the user asked for it 2026-11-18, and the risk is met by the serving rules above (containment, sniffed type, sandbox CSP, attachment
  for anything unsafe).

## Task map
- S1: done (worker mwkn8dva-6b31, lead-verified; › shows on hover only, user 2026-11-18)
- S3-server: done (worker mwkn8dvf-1c30, lead-verified; running = the launcher disk lock is held by a live pid)
- S2 Suggested: done (Create a routine fills the composer when it is empty, never replaces a draft; Hide = `pibot.infopane.suggested`, no "show again" yet)
- S3-UI Computer card: done (`computer.ts` poll: asks on open, every 10 s, only while the tab is visible; stops on close/switch; 401 → the app's sign-out, other errors hide the card)
- S4 Room pane: Members: done (the Members dialog and its state are removed; "Members" in the room menu / palette opens the pane on that room)
- S5 Avatar upload: done (5a server + 5b client, worker-verified, reviewer mwkqf5hl-9006: no blocker/major; its M3 fixed — a browser refusing the imageOrientation option retries without it; M1/M2 accepted: a crash between the file rename and the registry commit loses the old picture, shown as an empty disc, healed by the next upload)
- S6 Library: done (6a server + 6b client, worker-verified; reviewer mwkrynv2-df55 found the scan cap did not stop the walk — fixed before commit: every examined entry counts, the walk stops at 20 000; also adopted from the review: dot segments refused on serve like the list's omission, the file name comes from the last non-empty segment, the opened handle is re-checked dev/ino against the vetted lstat; accepted: sandboxed PDFs may download instead of rendering, node_modules junk can crowd the scanned window)
