# Changelog fragments

One small file per change that an owner should notice. `scripts/update.sh` prints the fragments **added** between the
old and the new commit after every update, so someone who runs `sh scripts/update.sh` reads what changed in plain
words, without opening the git log. There is no `CHANGELOG.md`: the files are the record, and a fragment is printed
exactly once, in the update that brings it in.

## How to add one

- File name: `<short-topic>.md`, lowercase with dashes, e.g. `slower-restart.md`. No date and no number: two changes
  on the same day must not collide.
- Write to the person who runs pi-bot on their own computer, not to a developer. One to three sentences, no jargon,
  no file paths, no raw tool names. Say what they will see or can now do.
- Include it in the same pull request as the change. It is committed with the change, so the update that delivers the
  change also prints the note.
- Skip it for a change with nothing to see: a test, a refactor, a doc fix, a CI tweak.

Example (a real one, from the change that added this folder):

```text
Connecting an AI account is simpler: pi-bot now notices
which accounts you already have set up.
```

## What not to do

- Do not edit or delete an existing fragment: it has already been printed to whoever updated past it.
- Do not add a `CHANGELOG.md`, a date prefix or a version number. pi-bot's version is the commit it runs from.
