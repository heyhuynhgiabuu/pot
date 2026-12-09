---
name: web-research
description: "Research a topic with web_search, then web_fetch to verify facts on the source page, cite a link for every fact, and date anything that may be stale."
---

## Goal
Find accurate, verifiable information from the web and report it with direct source links and dates.

## Steps
1. Use `web_search` to find candidate sources for the question.
2. Use `web_fetch` on the best candidate URLs to verify the exact facts on the actual page. Never rely on a search snippet alone.
3. For every fact you report, include the direct link to the source page you fetched.
4. For anything that changes over time (prices, versions, laws, schedules, stats), state the date of the source or when you fetched it, and say if it may be out of date.
5. If a page does not load or needs JavaScript to show its content, say so; do not fill the gap from memory.

## How to check it's done
- Every factual claim has a link to a page you actually fetched and read.
- No link, quote, or number is invented or guessed from memory.
- Potentially stale information is clearly dated.

## When to ask the user
- If sources conflict and it matters which one to trust.
- If `web_search` or `web_fetch` fails or is blocked and you cannot answer without them.

## Feedback source
- The user's reaction to the answer: corrections, or links they say are wrong. Report the answer first with inline source links, then note any gaps or unverified points.
