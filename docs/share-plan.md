# Share (M6): bot-curated template + published link

Status: planned. Decisions D1–D14 approved by the user 2026-11-19 ("go ahead with what you recommend"). This **reverses**
the earlier "Share = file export, never a public link" (grok-parity-plan S11): the user wants Grok Bot's flow — Share →
the bot curates a template → a card → Publish becomes Copy link → opening the link imports it into the recipient's bot.

## What Grok does (user screenshots, 2026-11-19)
Share › "Create a copy / Share a template link" sends the chat message "Create a public template of yourself that I can
share with somebody else". The bot reads its memories (≈20), keeps ≈10, says what it left out (handle, channel, file
paths, anything personal), stages a card (title, avatar, description, status, [Publish → Copy link], [View Details]);
nothing is public until the owner confirms on the card. View Details: avatar, name, "By <author> · Last updated <date>",
description, a Context row → Instructions + Memories (+ Skills). After publishing, the Share menu is View template
details / Update template ("Sync your latest changes") / Delete template ("Turn off the public link"). The recipient's
link is an x.ai page ("by a third-party user… may act on your behalf", [Add to Grok Bot] → grokbot:// deep link); in the
app the same details dialog shows with [Add Bot].

## Decisions (all approved as recommended)
- **D1 Hosting.** The owner's own pi-bot serves links from a **second, public-only listener** (`PI_BOT_PUBLIC_PORT`,
  loopback by default; `PI_BOT_PUBLIC_URL` is the address put into links): its own origin, two GET routes, no cookies,
  no API. No `PI_BOT_PUBLIC_URL` → Publish is disabled with an explanation; the template file download still works.
  Failure modes the card and README state: the owner's machine asleep/offline → the link is dead; the address changes →
  old links break.
- **D2 No third party.** No hosted registry. Tunnels (Cloudflare, ngrok, Tailscale Funnel) carry the template through a
  third party → not documented or used without the user's explicit approval. Own domain with a TLS proxy only.
- **D3 Public routes** (GET/HEAD only, else 405): `/t/<id>` landing page (no script; CSP `default-src 'none'; img-src
  data:; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`; every template string
  HTML-escaped; noindex) and `/t/<id>.json` (`application/json`, `Content-Disposition: attachment`, no CORS). Ids =
  `randomBytes(18)` base64url (144 bit), strict pattern `^[A-Za-z0-9_-]{24}$` before any lookup. Unknown id, deleted id
  and any other path → one byte-identical 404. No listing, no cookies read or set. In-memory per-IP token bucket
  (~30/min, burst 10) + global cap → 429 (`X-Forwarded-For` only with `PI_BOT_PUBLIC_TRUST_PROXY=1`). Headers:
  `no-store`, `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`. Host checked against the public host.
- **D4 Snapshots.** Immutable per publish; Update replaces the snapshot under the same id (new `updatedAt`); Delete →
  404; publishing again after a Delete makes a NEW id (the old link stays dead); deleting the bot revokes its link in
  the same commit.
- **D5 Recipient flow (no custom URI scheme).** The landing page links to the recipient's own pi-bot import page
  (default: the local loopback address, port 8787, path `/import`) with the snapshot in the URL **fragment**
  (`#t=<base64url snapshot>`, which never reaches a server), plus a download link and "Pi Bot on another address?
  Download the file and use New bot → Import." `/import` is a new allowlisted shell page served WITHOUT the session
  cookie (a cross-site top-level navigation drops SameSite=Strict cookies). The app strips the hash (`replaceState`),
  runs `parseTemplate` in the browser, shows the Add Bot dialog (same component as View Details + the warning "made by
  someone else; it may act on your behalf" + Cancel focused first), and only on Add Bot sends
  `POST /api/templates/import` (cookie, Origin, JSON checks; the server re-parses and calls `createBot`). Opening a link
  never imports by itself. Rejected: browser fetch of a pasted link (needs `connect-src https:`), server-side fetch
  (SSRF), `registerProtocolHandler`.
- **D6 `stage_template` tool** (needs the user's approval — given): input `{name ≤120, description ≤300, instructions
  ≤4000, keepMemoryIds: string[] (bot ids b<n> only)}`; text cleaned (control/invisible chars out); unknown or duplicate
  ids, user-fact ids (u<n>), over-cap or over-64 KiB refused. The server copies note TEXT from the bot memory doc at
  staging time — the model never supplies memory text. Writes `draft {draftId, callId, at, name, description,
  instructions, memories:[{id,text}], leftOut}` in one commit, `replay: "safe"`. The result is fixed text written by the
  tool ("Staged draft d3: N kept, M left out. The user must press Publish."). Only in the bot's own 1:1 chat; blocked in
  routine runs and room turns. AGENTS.md's tool list and its pinning test are amended with it (slice S2).
- **D7 Card.** A `stage_template` tool entry renders a card that loads `GET /api/bots/:slug/share` and matches `callId`;
  statuses Staged / Published / "Replaced by a newer draft" (only the latest draft can be published); every card field
  comes from server state, never from model text.
- **D8 Publishing is user-only.** `POST /api/bots/:slug/share/publish {draftId, removedMemoryIds, contentHash}` behind
  cookie + Origin; the server recomputes the hash and refuses a mismatch (409 `stale-draft`). The tool has no publish
  action. `PUT …/share` (Update) and `DELETE …/share`. README note: with `PI_BOT_SANDBOX=off` bash on the host could read
  the owner key. *Refined in S3:* the hash covers the **draft** as `GET …/share` reported it (every memory, no author),
  not draft − removals, because the browser never builds the resulting file and so cannot recompute that hash; the
  removals and the author are checked on their own (each removed id must be a memory of that very draft).
- **D10 Prompt injection.** Notes may hold web text that pushes the model to plant instructions. Main defence: the full
  instructions are shown before Publish and to the recipient. Plus a server-side "might be personal" lint (warns, never
  blocks): emails, phone numbers, URLs, `/workspace`/`/Users` paths, `@handles`, long digit runs, any substring of a user fact.
- **D11 Store.** Session doc family `pibot.share` keyed by slug `{draft?, published?: {linkId, snapshot, publishedAt,
  updatedAt}}` + an index doc `pibot.share-links` `{[linkId]: slug}` (a family cannot be listed). The public listener
  reads the snapshot only, never the live bot.
- **D12 Format** `{format:"pibot.template", version:1, name, description, instructions, avatar?:{shape,color},
  memories:[{text}], author?, updatedAt}`; 64 KiB cap; unknown keys refused at every level; NFC + invisible
  characters stripped (bidi/zero-width, except U+200D) so the preview is what the model gets; version > 1 → "made by a
  newer version". `instructions` is the plain role (CARD_RULE/lead text are added by code on import). **Excluded:**
  chat history, user facts, workspace/VM files, pins, `allowHosts`, routines, rooms, model, credentials, slug,
  uploads, the uploaded avatar picture.
- **D13 Imported bots** start with `allowHosts: []`, no routines, a new slug (`freeSlug`), seeded notes with `task: 0`.
- **D14 Author** is left out unless the owner types a name in the publish dialog; never filled from memory.
- **K** ⌘↵ send is an independent slice; **language** is its own milestone (no string catalog yet).

## Slices (end states)
- **S0** this doc + the amended "no public link" lines (grok-parity-plan, PLAN).
- **K ⌘↵ send** (client only): Settings › General switch "Send with ⌘↵" (per browser, `localStorage`); with it on a plain
  Enter adds a newline and ⌘/Ctrl+Enter sends; IME composition (Vietnamese) never sends; the mention picker's Enter still
  picks; Chat, RoomChat, NewRoom share `Composer`.
- **S1 Format + import from a file:** `src/core/bot-template.ts` (parse/serialize/caps/cleaning), `POST
  /api/templates/import`, New bot › "Create from a file…" with the shared details dialog. Hostile/oversized input → 400
  never 500; an import creates a bot with `allowHosts: []` and exactly the given memories; survives a restart.
- **S2 Store + tool:** `pibot.share`, `stage_template`, `GET /api/bots/:slug/share`, routine/room blocks, AGENTS.md list.
  Staged memory text equals the stored note byte for byte; u-ids/unknown/over-cap refused; replay after a crash → one draft.
- **S3 Card, View Details, publish APIs:** removing a memory changes the hash; stale hash → 409; no cookie/Origin →
  401/403; the tool alone never makes `published` non-empty; Publish disabled without `PI_BOT_PUBLIC_URL`.
- **S4 Public listener:** only the two routes answer; unknown/deleted 404 identical; `<script>` in a name shows as text;
  headers present, no Set-Cookie; 31st request in a minute → 429; the main server has no `/t`; Update keeps the id;
  Delete then Publish → new id.
- **S5 Recipient `/import`** (verified in headless Chrome): a cross-site link while signed in shows the dialog; the hash
  leaves history; nothing is created without Add Bot; signed out shows the sign-in text.
- **S6 Share menu (shipped):** before publish "Create a copy / Share a template link" (sends the chat message); after
  publish View template details / Update template / Delete template + Copy link. Implemented as `web/src/ShareMenu.tsx` +
  `share-menu.ts` (the items per state), `ShareDelete.tsx` (the confirmation), and a card that offers **Update link**
  (`PUT …/share`) when a draft is newer than the live link; docs/design.md §4 states the deviation (owner's own server
  hosts the link, the file is the fallback). S4's public listener and S5's `/import` page are merged.

## To verify before relying on it
1. (Chrome headless: verified — the shell's `app.js` and `/api` calls carry the cookie, the hop works; Safari and Firefox not run.) Cookie on `/import`: do `app.js` and `/api` calls from a page reached cross-site send the Strict cookie in Chrome,
   Safari, Firefox? If not, add a same-site hop that keeps the fragment.
2. Do browsers accept an `<a href>` of ~90 KB? If not, cap link-import near 32 KiB and keep the download path for big ones.
3. Whether any older template file exists (decides version 1 vs 2) — none has shipped; this doc calls it version 1.

## Risks (accepted)
- No public address on most installs → Publish unavailable (stated on the card).
- A malicious template's role can nudge the recipient's bot; sending is not gated until M3b → the full text is reviewed
  by both sides, no websites come from a file, the dialog warns. README says so.
- Role/name invisible-character stripping on the existing create/patch routes is outside M6 (follow-up).
