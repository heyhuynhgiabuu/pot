---
name: routines
description: "Set up a routine: re-ask the schedule in plain words, choose a schedule or poll trigger, and write a short routine prompt that points to a skill by name."
---

## Goal
Create a routine the user can trust: it runs at the time they meant, stays quiet when there is nothing to report, and follows a saved skill instead of copying the steps into its prompt.

## Steps
1. Re-ask the schedule in plain words and confirm it, for example "So every Monday at 9:00 your time, correct?". Confirm the time zone. Do not guess from vague words like "mornings".
2. Choose the trigger:
   - **Schedule**: run at fixed times. Use this by default.
   - **Poll**: check on an interval (`everyMinutes`: 5–10080) and act only when something new shows up. Use poll only when the check is a read tool of a connected app (a connector read tool), such as listing new mail or new rows. Set `app` (connected app/server name), `tool` (read tool name), optional `argsJson` (JSON object string), and `cursorPath` (dot/index path to detect new items, e.g. `id` or `items[0].id`). If there is no such read tool, use a schedule.
   - **Monthly**: `dayOfMonth` 1–31 (31 means the last day of shorter months) with `time` (`HH:MM`, 24-hour clock).
3. Say what counts as "nothing new" in the prompt. The app tells each scheduled run to answer `NOTHING_NEW` before its self-check when there is nothing to report, which keeps the run quiet. An empty answer is recorded as a failed run, and three failures in a row pause the routine.
4. If the work is a repeatable workflow, make sure a skill exists for it (see `skill-authoring`) and set the routine tool's `skill` field to that skill's name: each run then reads the latest version of the skill. Keep the routine prompt short, for example: "Summarise what changed in the weekly report data." Do not paste the skill's steps into the prompt, so edits to the skill apply on the next run.
   When data is spread across apps, suggest one shared identifier, such as an order number or customer email, so the routine can match the same records.
5. Create the routine with the routine tool, then tell the user plainly when it will run and what it will do.
6. Explain the owner's settings in the routine's settings: missed runs can catch up once, skip, or ask whether to run.
   The default catches up once after the server was off or asleep, never one run for every missed time. Only the owner
   can preauthorize safe computer reads or web GET hosts there; the routine tool cannot change those permissions.
   Sends, first-use saved logins, saving skills and connected-app Ask actions always need approval. Unanswered routine
   job approval cards are denied automatically after 24 hours.

## How to check it's done
- The user confirmed the schedule in plain words and the time zone.
- The trigger type fits: poll only with a connector read tool.
- The routine's `skill` field names the skill, the prompt does not copy it, and the prompt says what counts as nothing new.

## When to ask the user
- The schedule, time zone, or what counts as "new" is unclear.
- The routine would send messages, spend money, or change data: ask how much you may do without asking first.
- A routine run cannot propose saving a skill; do skill changes in a normal chat with the user.

## Feedback source
- The user's replies to routine messages, and the record of each run. Use them to adjust the schedule, the prompt, or the skill (by proposing a change for approval).

## Weekly review template

Set up a weekly review only when the owner asks for regular feedback. Confirm the day, time, and time zone, then help the owner enable the weekly routine review ("Review my routines") with the goal "Review my recent routine runs and suggest one useful skill change."

The review compares run checks, goals, and saved skills. The bot suggests at most one change. The owner can open it in chat and decide whether to save an edit through the usual skill card.
