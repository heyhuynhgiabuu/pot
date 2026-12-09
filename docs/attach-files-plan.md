# Attach files (Grok's composer "+"): plan

Status: designed with advisor mwksmvfa-8081, 2026-11-18. User request: the composer's "+" expands a menu —
"Attach files" (now) and "Teach a task" (later; no dead buttons, so the menu has one item until then). Priority: the
upload working end to end.

Sources: the user's Grok screenshot (2026-11-18, "+" left of the field, menu above with Attach files / Teach a task),
docs/grok-parity-plan.md:21 (S10), web/src/Composer.tsx, the Library serving route (slice 6).

## Model
- **Storage:** the file is written INTO the bot's workspace at `<dataDir>/workspace/<slug>/uploads/<utcstamp>-<rand4>-<name>` —
  the VM mounts that folder live at /workspace (sandbox off: it is the cwd), so the bot reads it with its existing tools in
  both modes, and it shows up in the Library tab for free. The handler creates `uploads/` itself (the workspace may not
  exist yet).
- **Untrusted workspace (the blocker):** the bot can turn `uploads/` into a symlink. Before writing: lstat `uploads/` is a
  real directory and its realpath is inside the workspace's realpath (create it if missing); open with
  `O_CREAT|O_EXCL|O_NOFOLLOW`; after writing, dev/ino must still match the lstat, else delete and fail. Reuse the
  containment helpers of src/core/library.ts.
- **Name sanitize (server-side):** basename → NFC → drop control chars and `/ \ :` → strip leading dots (the Library
  skips them) → cap ~120 UTF-8 bytes keeping the extension → "file" when nothing is left. Unicode (Vietnamese) kept.
- **Transport:** `POST /api/bots/:slug/uploads?name=<encoded>` — raw body ≤ 20 MiB (Route.raw pattern of the avatar PUT:
  Origin + session checked, JSON checks skipped, 413 from Content-Length and the running total). The server picks the
  final name (a retried POST makes a new file — that is why POST, not PUT). Returns `{ path, name, size }`.
- **Message shape:** POST /messages (and steer) accept `attachments: string[]` (≤ 5, workspace-relative, each must pass
  `statLibraryFile` — any contained regular file of the workspace; the uploads-only prefix was relaxed 2026-11-19 so
  the lightbox's Message-about attaches a Library image by its own path, no copy); the record stores `data.attachments = [{ path, name, size }]` — name and
  size from the server's own stat, never the client. Additive to the stored format (the `answers` precedent); old readers
  ignore it. Empty text is allowed when attachments is non-empty.
- **What the bot reads:** `userInput` adds one line after the `[Now: …]` stamp per attachment:
  `[Attached (in your workspace): uploads/…-report.pdf (1.2 MB)]`.
- **Limits:** ≤ 5 files per message, ≤ 20 MiB per file (above it the Library route would 413 anyway), no type
  restriction (the sandbox is the execution boundary; serving back goes through the strict Library route).

## Client
- The "+" shows in a bot's chat only (rooms have no shared workspace — same reasoning as slice 6; a stated deviation
  from Grok). `aria-haspopup="menu"`, opens the existing menu component with the single item "Attach files", which opens
  a hidden `<input type=file multiple>`. Disabled while sending.
- Chips above the field (the reply-chip row): name, human size, × to remove. Over 20 MiB is refused at pick time (the
  chip shows "Over 20 MB" and is never sent); past 5 files the extras are refused with a note.
- **Submit order:** the slash guard first (a blocked /command never uploads) → upload the chips without a path, one by
  one → the single existing send call. A failed chip shows "!" + the reason and stays; Send again uploads only the
  unfinished ones; × removes it; the message never sends while an unfinished chip remains.
- **Request-id retry:** the `same` check also compares the sorted attachment paths — a resend with a different file set
  is a new request id; a true retry (same text, same files) reuses it.
- Send is enabled when the text is non-empty OR a chip exists. Steer (busy) accepts attachments like a normal message.
- **Bubble:** the typed text plus a chip per attachment (name, size); a chip opens
  `/api/bots/:slug/library/file?path=…` (the strict serving route).

## Optimize images on pick (clop parity; user request 2026-11-19)
The picker no longer refuses a big picture outright — the browser shrinks it first, like the clop clipboard optimiser:
- Applies to image picks in the composer except animated GIFs (a canvas re-encode would drop the animation — GIFs keep
  their bytes) and anything the browser cannot decode (kept as-is; the existing refusal rules then apply).
- A picture over **20 MiB** MUST optimise: decode with the photo's EXIF turn, scale the long edge to **≤1568 px**
  (clop's cap; also what the model sees), encode **WebP q0.85**; still over the cap afterwards → refused as today
  ("Over 20 MB"). A picture over **2 MiB** optimises opportunistically: the result is kept only when it is a real win
  (≤80% of the original); anything smaller (or a conversion that grows) keeps its own bytes.
- The chip shows the bytes that will actually go up, with what happened in its tooltip ("Optimized from 24.1 MB"); the
  saved file keeps the user's name (the server adds the stamp as always). The avatar flow and markup saves are untouched.
- Implementation follows the avatar/markup pattern: a pure module with injected decode/encode (node-testable) plus a
  small browser-deps file (`createImageBitmap`, canvas `toBlob`).

## Residual (accepted)
- A swap-and-restore inside the open window (between the pre-write checks and the post-write checks) can slip one file
  with the owner's bytes outside the workspace: the checks run before and after, never during (Node has no openat). The
  name is `stamp-rand-name` there, nothing is overwritten, and the bot that planted it cannot choose the name.
- Orphan uploads: a chip removed after its upload, or a send that never lands, leaves the file in `uploads/` (it shows
  in the Library; no delete route in v1).

## Slices
7. 7a server: the uploads route (sanitized name, symlink-safe write, 20 MiB), the `attachments` field on
   POST /messages + steer (validation, storage, DTO), the userInput line, empty-text-with-attachments.
   7b client: the "+" menu, chips, upload-on-send flow with retry, the same-check, bubble chips, rooms without "+".

## Checks that would prove it wrong
1. A file written on the host mid-session is readable at /workspace/uploads/… from the bot's bash (live mount).
2. `uploads/` swapped for a symlink out → the upload is refused; nothing lands outside the workspace.
3. A retry after a lost POST /messages response creates one message; a changed file set creates a new id.
4. Uploads appear in the Library tab; a leading-dot name still shows (stripped at save).
5. The bot reads an uploaded PDF and PNG in sandbox mode (PDF text extraction is a known gap — noted, not blocking).
