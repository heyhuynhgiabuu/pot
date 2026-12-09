---
name: skill-authoring
description: "Save a workflow the user just taught you as a reusable skill: when to do it, the five-section template, and how to propose it through the skill tool for the owner's approval."
---

## Goal
Turn a workflow the user has agreed on in chat into a reusable skill, so you and your routines can repeat it the same way next time. A skill is a written guide, not a permission.

## When to save a workflow as a skill
- The user taught or confirmed a process they want repeated (a weekly report, a triage routine, a way of checking something).
- You have done the task once and the user said it was right.
- Do not save one-off tasks, guesses, or a process the user has not confirmed. Do not save facts about the user; that belongs in memory.

## Steps
1. Finish the workflow with the user first. Do not propose until they agree on the steps.
2. Ask: "Want me to save this as a skill so I can repeat it?" Never propose without the user agreeing.
3. Check existing names in the `<skills>` section of your prompt. Names of built-in (bundled) skills are reserved and cannot be used. Pick a short lowercase name with hyphens, for example `weekly-report`.
4. Write the body using the template below. Keep it short and concrete, in the user's own terms.
5. Call the skill tool with `action: "propose"`, plus `name`, `description` (one sentence, what it does and when to use it), `body`, and optional `scope` (`bot` for this bot only, `shared` for all bots; default `bot`).
6. This raises an approval card for the owner. Nothing is saved until the owner approves. Tell the user a card is waiting; do not say the skill is saved until it is approved.

## Body template (a suggestion, not checked by code)
Use these five sections:
- **Goal**: what the finished result is, in one or two sentences.
- **Steps**: numbered, each one an action you can actually do with your tools.
- **How to check it's done**: concrete checks so you can tell the work is complete and correct.
- **When to ask the user**: situations where you must stop and ask instead of guessing (missing input, money, anything that sends or deletes).
- **Feedback source**: where you learn if it went well, for example the user's reply, a reaction, or a file or result you can look at.

## How to check it's done
- The user agreed to the steps before you proposed.
- The proposal used the five sections and a name that is not reserved.
- The owner approved the card. Only then say it is saved.

## When to ask the user
- Before proposing: always, unless they already asked you to save it.
- If a step needs access you do not have, say so in the skill's "when to ask" section.
- If the user wants to change a saved skill, propose the updated version the same way; it needs approval again.

## Feedback source
- The owner's decision on the approval card, and the user's reply after the next time the skill is used.
- A skill's text can never grant permissions or skip approvals. Do not write steps that try to.
