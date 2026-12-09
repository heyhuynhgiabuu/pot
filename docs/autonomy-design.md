# Autonomy dial (Settings › Permissions)

Status: built (PR #193). Idea from the Tavrix "Autonomy Dial" sample (ideas only). The owner approved building it on
2026-12-04 ("ok duyệt rồi … triển khai đi"), including the Grok deviation below.

## Problem

Permissions has two owner-wide controls that a non-technical person must combine in their head: **Approvals**
(`mode`: Ask every time / Auto-review / Allow everything) and **Computer** (`computer`: Always allow / Ask every time /
Never allow), plus a paragraph explaining how they interact (`COMPUTER_INTERPLAY` in `web/src/permission-words.ts`).

Example: with Approvals on Auto-review and Computer on Ask every time, commands ask but app tools set to Always allow
run. The owner has to read three sentences to learn that. A dial with one question ("how much do your bots do on their
own?") and a live preview of what runs and what asks removes that reading.

## What the dial is, and is not

The dial is a front over the two existing owner-wide fields. It writes `mode` and `computer` together in one
`PUT /api/settings/permissions` (`src/web/permissions-api.ts` accepts both; `setPermissions` commits them as one
change). No new field, no new endpoint, no migration; `PermissionsDoc` stays version 1.

It is **not** per bot (permissions are owner-wide; only `BotRecord.computer` is per bot, and the stricter of the two
rules applies, `computerGate` in `src/core/approvals.ts`), it never classifies how risky an action is (the code has no
such check: a command runs at the loosest stop with no card), and it never changes per-app tool levels, per-bot
Computer rules or the Always ask / Allow lists.

## The three stops

Why not map one-to-one to the three Approvals modes: in the code, Allow everything differs from Auto-review only by
overriding a Computer rule of "ask" (`baselineRun` in `computerGate`, `src/core/approvals.ts`). App tools treat both
alike: only `mode === "ask"` makes them ask (`src/core/connectors.ts`, the `permissions.mode` checks in the tool
gate). With the default Computer rule (Always allow) the two modes do the same thing, so a third stop would look more
autonomous and change nothing.

| Stop | Writes | Commands and file changes | App tools set to Always allow |
|---|---|---|---|
| Ask me first | `mode: "ask"` (leaves `computer`, except over a stored Never: then `computer: "ask"` too, so the confirm is true and the dial lands on this stop) | ask | ask |
| Ask before changes | `mode: "auto"`, `computer: "ask"` | ask | run |
| Work on their own (today's default) | `mode: "auto"`, `computer: "allow"` | run | run |

The "ask" in the first two stops is the baseline, not a guarantee: an **Allow without asking** rule that the owner
wrote and the model check matches lets a command, a file change or an Always-allow app tool run with no card, at any
stop (`relevant`/judge path in `computerGate` and the connector gate; probed: `mode: "ask"`, one matching Allow rule,
`write` ran, 0 cards). Allow rules lift only commands, file changes and Always-allow app tools. They cannot lift the
per-bot "Ask every time" floor, Needs approval app tools, Computer Never, Blocked tools, a matching Always ask rule,
or an Auto-review app tool while `mode` is `ask` (that path cards before any rule is checked).

Not changed by the dial, and asked at every stop (no `mode` read on these paths): first use of a saved login, saving
a skill, making a new bot, app tools set to Needs approval, a per-bot "Ask every time" (templates; a floor no rule or
mode lifts). Website sends ask at every stop **while the sandbox is on**; with `PI_BOT_SANDBOX=off` (install-wide,
`BotInfo.sandboxed`) the egress gate is not enforced. Opening a web address that did not come from you or a search
asks at every stop (a routine turn is refused with no card), except a short path with no query on a website you or
a search already named, and except that a routine's pre-approved `web-get` skips that card at every stop
(`src/core/web.ts` untrusted-address check reads no permissions). Always ask rules are checked by the owner's default model; if the check fails it asks,
but they are a judged rule, not a hard lock, so they are listed apart from the locked rows. Blocked app tools and
Computer Never block at every stop.

Reading a stored state onto the dial (nine `mode` × `computer` combinations):

- `mode: "ask"`, any computer except never → **Ask me first**.
- `auto` + `ask` → **Ask before changes**.
- `auto` + `allow`, and `allow-all` + `allow` or `ask` → **Work on their own** (same behaviour; the dial writes
  `auto` + `allow`, never `allow-all`).
- Any mode with `computer: "never"` → **Custom**: no stop is checked, with "Commands and file changes are turned off.
  Change this under More options." Choosing a stop from Custom asks first: "This turns commands and file changes
  back on."

The default stays Work on their own; the dial does not change what a new install does.

## Preview (the two live lists)

One pure function, `(permissions, bots, pending stop) → lists`, in `web/src/permission-words.ts`'s sibling, built from
data the page already loads (`api.permissions`, `bots`). Lists:

- **Does on its own** — only what the chosen stop really lets run: commands and file changes (stop 3), app actions set
  to Always allow (stops 2 and 3), reading files and the web pages you or a search gave.
- **Asks you first** — commands and file changes (stops 1 and 2), app tools set to Needs approval, app actions at
  stop 1, apps set to Auto-review (at stops 2 and 3 add "unless one of your rules allows it"; at stop 1 they always ask), and
  per-bot "Ask every time".
- **Always asks (can't be changed here)** — first login use, saving a skill, making a bot, app actions set to Needs
  approval, website sends (when the sandbox is on), with a lock. Always ask rules are not in that locked list (a judged rule, not a hard lock); they get the caveat line only.
- **Turned off** — Blocked app tools and Computer Never.

App actions are grouped by app across bots ("Todoist: 5 actions · 2 bots") with a link to Apps, not listed per bot.

Caveats printed only when they apply, because the code makes them true:

- Allow without asking rules exist: "Your Allow without asking rules can let some of these run without asking."
  (printed at stops 1 and 2 when `allowRules` is not empty; it names only commands, file changes and Always-allow apps.)
- Always ask rules exist: "Your Always ask rules can still make a bot ask." (a failed rule check fails closed.)
- The sandbox is off (`BotInfo.sandboxed === false`, install-wide): "Bots work directly on this computer. At the last
  stop their commands run on your own machine without asking, and website sends are not checked." Never write "on its
  own computer" then.
- Routine pre-approvals: commands from a routine that the owner pre-approved run at stops 2 and 3 (not at stop 1; the
  per-bot floor and Always ask rules still apply); a pre-approved web read skips the untrusted-address card at every
  stop (`routinePreauths`, `src/core/routine-preauth.ts`).
- At Ask me first, apps do not check for updates in the background (`callReadTool` refuses at `mode: "ask"`): one fixed line.

## Wording (English; for the owner to review, since it describes security behaviour)

- Title: "How much your bots do on their own". Line: "This applies to all your bots. Some things always ask you first."
- **Ask me first**: "Your bots ask before they run commands, change files or use your apps."
- **Ask before changes**: "Your bots use the app actions you allowed. They ask before running commands or changing files."
- **Work on their own**: "Your bots run commands and change files without asking. Some things still ask."
- Fixed line under the lists: "Reading files never asks. Reading a web page you or a search gave never asks."
- Never the words "review", "risky", "full" or "destructive" in the dial's own labels and lines: nothing here judges
  risk, and "Auto-review" already means two things in the app. The Preview may name an app tool's own level
  "Auto-review" only where it lists those apps, because that is the label the owner sees on the app page.

## Behaviour and accessibility

- A `<fieldset>` with a `<legend>` and three native radios; each has its description tied with `aria-describedby`.
  Not a slider: the stops are named kinds, not numbers.
- Choosing a stop changes only the preview; a **Save** button writes it; Cancel and Esc return to the saved stop
  (arrow keys check a native radio as they move, so choosing must not save).
- While saving the controls are disabled; afterwards the page shows what the server saved. One polite status line says
  "Saved: Ask before changes. 3 things ask you first." The lists are not live regions.
- The existing **Approvals** and **Computer** menus, the rule lists and App permissions move under a **More options**
  fold, for technical users. They read the same stored state, so after Save they show the matching values. Changing
  either there moves the dial too.
- Phone (390px): the three choices stack as full-width rows of at least 44px, descriptions underneath; the lists are
  one column with the lock in front.

## Deviation from Grok Bot (stated)

Grok's Settings › Permissions is one menu (screen 17 of `docs/research/grok-bot-screens.md`). The dial is a UX
addition for plain wording, not a security or architecture reason, so it needs the owner's explicit OK here: **owner:
approve or reject the dial as a deviation.** The Grok menus stay reachable under More options. When built, the
deviation and its reason are recorded in `docs/design.md` §5 as well.

## Risks

- Looser than it sounds: the default is already the loosest stop. Saying so honestly is correct. The dial never
  writes `allow-all`, and never loosens a per-bot floor, a rule or a tool level (tests read the stored doc).
- Saving stop 3 over a stored `allow-all` writes `auto`. Template imports never read `mode` for enforcement (only
  for a note line, `src/web/template-api.ts`; `tightenMode` and `tightenComputer` have no caller). Every imported bot
  gets the per-bot Ask floor, so this write does not change what an import can do.
- Undoing an advanced Never: a save from Custom asks first (above).
- Preview drifting from enforcement: a test sets each stop through the API and checks the real gate (a faux `bash`
  call and a connector call at each tool level) against what the preview function says.

## Tests

- Pure: the nine combinations onto a stop or Custom; the save patch (Never kept, `computer` untouched at stop 1);
  list content per stop, including the caveats.
- Server: stored doc after saving each stop; rules, per-bot `computer` and tool modes unchanged; restart (close and
  reopen the harness over the same SQLite file), then GET and the gates agree.
- Gate: for each stop, a faux `bash` and `write` call, and connector calls at Always allow / Auto-review / Needs
  approval / Blocked: card versus run equals the preview. Run each with no rules, with one matching Allow rule (stops
  1 and 2 must run with no card, as the caveat says), with an Always ask rule, with a per-bot floor, and a routine
  pre-approved `web-get` and `bash`.
- Browser: arrow keys do not save; Save does; Custom confirm; 390px layout; light and dark. Devin E2E before merge.

## Docs to fix in the same change

- `docs/design.md` §5 and `docs/settings-design.md` describe three-level tool menus; the code has four
  (`review` in `web/src/permission-modes.ts`). The header table of `src/core/permissions-store.ts` has no `review` row.
- `ComputerRow` ("Run on its own" per bot) cannot be looser than the owner-wide rule: say so in its hint.
- `README.md` and `docs/reference.md` after the slice lands.

## Size

Settings is a lazy screen, so the first-load JS budget (about 3 KB headroom) is touched only if something loaded at
startup imports the new module: keep the dial and its words in the Permissions chunk. CSS goes into `app.css`
(budget checked with `scripts/ui-budget.ts` after the build).

## Out of scope

A per-bot dial (new behaviour: a per-bot mode), "for an hour" and "Always" grants (conflict with single-use Allow and
no Always allow for shell), keyboard shortcuts that approve, a risk classifier.
