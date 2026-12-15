---
name: worklog
description: Summarize this repository’s work by date or period, using project sessions for gaps. Not for adding entries.
---

# Worklog
1. Use local dates (`date +%Y-%m-%d`): default today, N days ago = today minus N, this week = Monday through today, last week = Monday through Sunday.
2. For each month read `memory` with `action: read`, `scope: project`, `target: worklog/<YYYY-MM>.md`. Keep only in-range `## YYYY-MM-DD HH:MM (…)` entries. `(no entries)` means an empty month.
3. For each missing day use the first request from `session_search` (`scope: project`, that date, empty query, `limit: 20`). Mark it “from session history, inferred”. List remaining gaps together at the end as “Days without records: …”.
4. Group this repository's work by date, one line per entry even for paragraphs: request → result (PR #n). End with one line of outstanding work. Localize the summary and descriptive labels.

Only to correct an existing entry on request, use `action: replace` with the same scope and target. `old` must match exactly once in that file.
