# Routine feedback (P1-2, issue 33)

## Run checks

Ask the routine for a final one-line self-check after the answer. Record it separately from the result and from system notes like missed-run catch-up. Strip the check before evaluating `NOTHING_NEW` or publishing the result to chat. If a run did not reach a model answer, or no valid check was returned, record a short status-based explanation. Keep the line bounded, remove control characters, and hide apparent credentials. Last runs and Work receipt display it as plain text. The child transcript keeps the original answer for the owner. Follow-up model requests in that child omit its previous checks. The job read and list tool exposes checks only inside the same escaped evidence block as the weekly review.

## Weekly review and owner handoff

The owner can say “Review my routines weekly” and confirm the schedule in chat. No review is installed by default. A review looks at the past seven days of retained run records for this bot's routines with editable saved skills. It skips the model when there are no eligible records. Otherwise it compares their goals and current skills with the checks and may recommend one change. The schedule and record collection use the existing routine scheduler. The worker has no tools, including provider-native web search, and receives bounded JSON marked as untrusted data. Angle brackets and ampersands are encoded inside the JSON so a record cannot close the data section.

Regular choice cards are parsed from assistant answers in the owner's chat. A scheduled routine answers in a child job. On completing a weekly review with a valid recommendation, the scheduler writes one display-only suggestion entry in the owner's chat alongside the run record in the same durable commit. It consumes the internal nomination in that commit. Job reads omit the nomination. If an unopened card already cites the same latest run for the same routine and skill, the scheduler keeps that card. The app builds its card from a validated routine target, actual run dates and checks, and the recommendation as plain text. Nothing in the entry is an assistant instruction or an approval grant.

The card's **Review suggested changes** button submits an ordinary owner message referencing that entry. The existing messages handler verifies that it is a suggestion in the addressed bot's chat and adds its evidence to the model input as bounded, escaped data. The owner message asks for a draft, and the bot still needs the usual skill approval card. Allow saves the proposal through the existing approval path, and Deny leaves the skill untouched. The routine skill-proposal gate stays in place.

Reuse the chat card and action styles. The suggestion stays in the bot's chat because the next step is a conversation with that bot.
