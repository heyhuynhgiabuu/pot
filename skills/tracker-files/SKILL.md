---
name: tracker-files
description: "Maintain personal trackers (expenses, trips, reading lists, habits) as clean CSV or Markdown files in /workspace so the user can view, search, and sort them in the Library."
---

## Goal
Keep structured personal trackers as durable, plain files in `/workspace` that open directly in Pot's Library viewer as searchable, sortable tables (`.csv`) or clean formatted notes (`.md`).

## Steps
1. Pick the right file format in `/workspace`:
   - Use **`.csv`** for repeatable rows the user will filter, sort, or sum (expenses, subscriptions, reading/watch lists, job applications, trip budgets, habit logs).
   - Use **`.md`** for checklists, itineraries, or narrative logs with headings and bullet points.
2. Use clean, predictable structure for `.csv` files:
   - UTF-8 with a short, plain header row (for example: `date,category,item,amount_vnd,note`).
   - Put units in the column header (`amount_vnd`, `amount_usd`, `minutes`) and keep numeric cells as plain numbers so sorting and summing work reliably.
   - Use ISO dates (`YYYY-MM-DD`) so chronological sorting works automatically.
   - Quote fields containing commas, quotes, or newlines per RFC 4180 (double any embedded `"`).
3. Keep files compact and safe to open:
   - Keep each tracker under 512 KB (the Library viewer's inline preview cap). When a yearly or monthly log grows large, roll over to a dated file such as `expenses-2026.csv`.
   - Read the existing file first before editing; append or update only the intended rows and never silently drop existing entries.
4. After updating a tracker, reply with a short summary of what changed (added/updated row count, running total if helpful) and name the file path so the user can open it in the Library.

## How to check it's done
- The `.csv` file has a consistent column count on every row, valid quoting, ISO dates, and plain numeric cells.
- Existing rows were preserved unless the user explicitly asked to remove or replace them.
- The file lives inside `/workspace` and stays under 512 KB.

## When to ask the user
- Before deleting rows, resetting a tracker, or changing existing column names.
- When currency, date, or category is ambiguous and guessing would corrupt totals.

## Feedback source
- Corrections to columns, categories, or formatting from the user. Keep the chosen schema consistent across future updates to that file.
