---
name: delegation-brief
disable-model-invocation: true
description: Short form for task briefs, reviews and follow-ups.
---

# Delegation briefs
A child sees only its prompt. Give it the goal, the facts it cannot find cheaply, the boundary and the finish line, and leave the method to the child. Long context (logs, specs, previous reports): send a file via `mustRead`. Start each label on its own line. A missing field is noted.

## New task (every role)

```text
[Purpose]
[Scope]
[Stop conditions]
[Output contract]
```
- `[Purpose]`: one sentence, plus the user's own words.
- `[Scope]`: cwd and worktree state, absolute paths the child may change (the same as `files`), what is off limits, and facts you verified this turn with path:line.
- `[Stop conditions]`: what proves the work is done, and what to leave out (commit, push, CI). Runs end after 20 min unless `timeout_minutes` is set.
- `[Output contract]`: first line, length, evidence (output tail, path:line, screenshots). Children report to the lead in English.

## Implementation (backend, frontend) and documents (planner, designer)
Add `[Requirements]`: what must be true at the end, verbatim from the user or as a spec path, with the edge cases and inputs that must be rejected. Put 1–5 commands for the changed module in `checks`; the harness runs them. CI runs the full suite.

## Research (explore, librarian)
Say how thorough to be and what counts as evidence. Ask for the files or URLs actually opened, and for unopened items to be marked unverified.

## Review (reviewer, security-reviewer)
Add `[Acceptance criteria]`: the requirements, what counts as a blocker, and the checks to run. Leave out your own opinion of the change. A `reviewer` fixes blocking defects itself: do not write “read-only” or “do not edit”. Without edit access (e.g. RO mode or `final_review` of pending changes), it only reports, as does a `security-reviewer`. For a recheck, start `[Scope]` with the earlier findings and fixes, then: “Recheck only the fixes above and inconsistencies they could cause. Outside these, FAIL only for new blockers; put the rest in Notes.”

## Fix and follow-up (`task_send`, `resume`)

```text
[Purpose]
[Scope]
[Stop conditions]
```
For a failed review or check, quote the finding and the command that reproduces it. An answer to a child's question needs no form.

## On receipt
Look at the diff, the output or the screen before you rely on a report.
