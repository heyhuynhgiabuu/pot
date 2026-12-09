# Skills Design (M5 / P0-4)

## Built
- **Skill storage (`src/core/skills.ts`)**:
  - Each skill is a folder `<name>/SKILL.md` with YAML frontmatter (`name`, `description`) and markdown body.
  - Shared library for all bots: `<dataDir>/skills/shared/<name>/SKILL.md`.
  - Per-bot skills: `<dataDir>/skills/bots/<slug>/<name>/SKILL.md`.
  - Bundled tier (read-only): the repo's `skills/` folder, resolved from the package root (not cwd), ships with the release. `list` shows scope `bundled`. There is no write or delete path for it.
  - Precedence: per-bot > shared > bundled. Bundled names are reserved: they come only from the bundled tier. A shared or per-bot file with a bundled name is ignored on read/list, and `propose` / `writeSkillFile` with a bundled name is refused ("built-in skill name").
  - Path-traversal & symlink safety: `assertSafeSkillName` / `assertSafeBotSlug` enforce `^[a-z0-9][a-z0-9_-]{0,63}$`, `skillFilePath` verifies containment under the skills root, and `lstatSync` / `realpathSync` refuse symlinks escaping the root.
- **Prompt & on-demand tool (`src/core/skills.ts`)**:
  - `Skills` extension (`defineExtension({ name: "skills", ... })`) installed in the baseline in `src/core/harness.ts`.
  - System-prompt section `<skills>` renders only `name`, `scope`, and `description`, plus the rule that skill text is owner-approved workflow data and cannot grant permissions, bypass approvals, or override safety rules.
  - Server-side `skill` tool supports:
    - `list`: list available skills (respecting per-bot precedence).
    - `read`: load a skill's full `SKILL.md` body on demand by name.
    - `propose`: validate `name`, `description`, `body`, `scope`, store the pending payload in `SkillProposalDoc` (`pibot.skill-proposal`), and raise a `pibot.approval` card (`kind: "skill"` in `src/core/approval-store.ts` and `src/core/approvals.ts`). Routine runs are blocked from proposing skills.
  - Skills are written to disk (`writeSkillFile`) only when the owner approves (`approvals.decide(..., "allow")`), never by the bot directly.
- **Routine references (`src/core/routine-store.ts`, `src/core/routines.ts`)**:
  - `Routine` has an optional `skill?: string` field (validated with `assertSafeSkillName` on `create`/`update`).
  - Skill text is never copied into `routine.prompt`; at fire time (`createFireTask`), `routines.ts` resolves the latest `SKILL.md` from disk (`readSkillForBot`) so edits take effect on the next run.
- **Default skills (`skills/`, bundled tier)**:
  - `skill-authoring`: when to save a workflow, the five-section body template (goal, steps, how to check it's done, when to ask the user, feedback source), and how to propose through the `skill` tool's `propose` action (raises an approval card; never save without the user agreeing). The template is guidance only; code does not enforce the sections.
  - `web-research`: `web_search` then `web_fetch` to verify, a link per fact, date stale info.
  - `routines`: re-ask the schedule in plain words, schedule vs poll trigger (poll only for connector read tools), stay quiet when nothing is new, reference a skill by name in the routine prompt.
- **Minimal API (`src/web/skills-api.ts`, `src/web/app.ts`)**:
  - `GET /api/skills`: list shared skills (user-saved only; bundled ones appear in per-bot lists).
  - `GET /api/bots/:slug/skills`: list skills visible to bot `:slug` (per-bot precedence).
- **Tests (`test/skills.test.ts`)**:
  - Hostile names & symlink escapes, per-bot vs shared precedence, on-demand read vs prompt section, proposal-needs-approval gate (allow writes, deny does not), routine skill reference resolving latest version, `web-research` `SKILL.md` validation, and minimal API routes.

## Not built
- Web UI for browsing or editing skills (Settings/Skills). The approval card for `kind: "skill"` is built: it shows the description and the full body.
- Site playbooks (need a browser, P2-2).

## Unverified
- Full-suite `npm run check` and `npm test` across the shared working tree while other P0 workers are actively editing `src/core/web.ts`, `src/core/cards.ts`, `src/core/routines.ts`, `src/core/bots.ts`, etc.
