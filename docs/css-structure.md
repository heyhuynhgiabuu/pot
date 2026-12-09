# CSS structure

How the web UI's styles are laid out, and the steps that remain. Owner decision 2026-12-02: keep the Grok Bot look
(`docs/design.md`), organise the code the way earendil-works/pi `apps/p3`/`apps/p4` do; no StyleX, no Elanor.

## Problem

`web/app.css` was one 9,975-line file that grew by appending a block per milestone. Its section headers stopped saying
what was under them: "M7a · touch" held Settings › Models, Vault, Usage and the Needs you inbox. A reader could not
find an area's rules, and a new rule's place in the cascade was "the end of the file".

## What pi does, and what we take

| pi (`apps/p3`, `apps/p4`) | pi-bot |
|---|---|
| One page stylesheet with `@layer reset, elanor;`; the brand tokens are a separate file | Taken: `web/styles/tokens.css`; layers are step 3 |
| A view's styles sit in a file named after it (`top-bar.module.css`) | Taken: one file an area in `web/styles/` |
| CSS Modules (esbuild `local-css`, hashed class names), because twenty plugins' `.card` would collide | Not taken: one app has no plugins to collide, and about 950 places in the tests match class names (`class="job-card"`), which hashing would break |
| Elanor components and the Earendil brand | Not taken: the UI follows Grok Bot |
| `style-src 'self'`, no inline styles | Already ours |

## Layout (step 1, done)

- `web/app.css` is the entry: a header and one `@import "./styles/<area>.css";` line a file. Nothing else.
- `web/styles/<area>.css`: one area each (`sidebar.css`, `connect-apps.css`, `vault.css`, …), 43 files.
- `scripts/build-ui.ts` bundles the entry with esbuild into the one served `dist/ui/app.css` (minified in production).
  The server, the CSP and the URL are unchanged.
- The `@import` order is the cascade order. The split kept the old order exactly: the bundled output of the split
  files equals the bundled output of the old single file, byte for byte after comments are removed.
- Tests read the source through `test/helpers/ui-css.ts` (`uiCss()`); `test/web/css-structure.test.ts` checks the
  entry holds only imports, every file is imported once, and the build bundles them in order.

## Rules

- A new area gets a new file, imported at the end of the list. Putting it earlier needs the check in step 2.
- Colours and sizes come from the tokens in `tokens.css` only (`docs/design.md` §2; contrast pairs are tested).
- Biome's `noDescendingSpecificity` now sees one file at a time: an override across files is not flagged. Keep an
  area's overrides (hover, `@media`) in the area's own file.

## Step 2 (done): stray rules moved home

Every moved rule went through a cascade-pair audit (a script parsing the files in `@import` order, listing each pair
that shares a property on selectors one element can match, and flagging any pair whose winner the move would flip).
What moved:

- `settings-narrow.css` is gone: its phone block (`max-width: 767px`) ended `settings.css`, which it overrode.
  Nothing in `routines.css`, `switch.css` or `model-picker.css` — the files it jumped — styles `.settings`,
  `.settings-modal` or `.settings-page`.
- `touch.css` gave its area rules home, each in its own `@media (hover: none), (max-width: 767px)` block at the end of
  the area's file: the Connect apps dialog and Google setup controls to `connect-apps.css`, the composer's buttons and
  field lift to `composer.css`, the message actions to `chat.css`, the chat head's buttons to `header.css`, the
  permission controls to `permissions.css`, the connector error row to `bot-connectors.css`, the setting-control rows
  and secure-access controls to `settings.css`.
- `motion.css` gave `.text-shimmer` to `composer.css` (the busy hint is the composer's; it sits right after
  `.busy-hint` so its transparent colour still wins that tie) and `.icon.spin` to `base.css` beside `.icon`.
- `avatar-states.css` gave the picker's `.avatar-pick`/`.pick-group` to `new-bot.css`, where `.pick`/`.pick-face`/
  `@keyframes pick-pop` already lived; `blob-avatars.css` gave the pick-pop rule there too. What is left in
  `avatar-states.css` is one cohesive area: the blob's state machine (idle/thinking/tool/streaming/retrying/done/
  approval/error), its keyframes and its reduced-motion poses.

What intentionally stays, and why:

- `touch.css` keeps two order-bound blocks. The `.settings-modal` 44px phone rules tie in specificity with
  `.routine-settings select` and `.model-select select` (both 36px) whose files follow `settings.css` in the cascade —
  in settings.css they would lose, so the block stays after every Settings page's file, with a header saying so. The
  `:root :is(input, textarea, select)` font-size rule overrides every area's per-field size, so it stays late too.
- `motion.css` keeps the shared `@keyframes` (global names wherever they sit) and the OS-level reduced-motion block.
  That block is one half of a pair — reduce-motion.css is the `[data-motion="reduced"]` half — and the two mirror
  each other rule for rule, a parity `test/web/design.test.ts` pins; scattering one fallback per area would break the
  mirror, so both stay centralised.

The audit's winner-flip report was empty for the final layout, apart from pairs no element can ever match (a universal
or classless subject is a conservative match in the script; e.g. `.connector-icon.big > *` only ever holds an SVG, and
`.md` never contains `.connect-head`) and pairs both sides of which declare the same value (the 44px touch minimums).

## Step 3 (done): cascade layers

- `web/app.css` declares `@layer tokens, base, components;` and imports `tokens.css` in `layer(tokens)`, `base.css` in
  `layer(base)`, and every area stylesheet in `layer(components)`.
- Before turning layers on, `base.css` was audited for selectors above one class (`button.primary`, `button.ghost:hover:not(:disabled)`,
  `button:disabled`, `input:focus`, `input[type="radio"]`, `a:hover`, `.sr-only`, `.hint`, `.icon.spin`). Keeping those
  interactive state rules in `@layer base` would cause single-class component rules (e.g. `.running-toggle`,
  `.sidebar-jobs`, component input borders) to override hover/disabled/focus states.
- `base.css` now holds pure element resets only (`*`, `html, body, #root`, `body`, `h1..p`, `h4`, `pre`, `button`,
  `input`, `textarea`, `::placeholder`, `a`, `code`), while the shared button variants, focus/disabled/hover states, and
  utilities live in `web/styles/controls.css` (imported first in `layer(components)`). Element resets cleanly lose to
  any component rule, and interactive states keep their exact cascade behavior.
