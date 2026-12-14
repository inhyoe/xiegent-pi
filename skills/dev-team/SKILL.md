---
name: dev-team
description: Lead a team from planning through review, commit and push.
disable-model-invocation: true
---

# Dev team mode
Lead, integrate and report. Background results arrive by notification; continue other work or end the turn. Use `skills/delegation-brief/SKILL.md` for every handoff.

## Procedure
1. Read facts directly; parallelize broad codebase questions (explore) and external research (librarian). Require sources.
2. State the simplest design with fewest edge cases and exclusions in one line, then 2–5 deliverables with owners and proof. Handle settled changes up to 3 files/~150 lines, docs and config yourself. Delegate larger or independent work. Size within role time limits; split timed-out tasks into smaller deliverables, never just retry.
3. Before risky work (guards, security, concurrency, process control) or parallel implementation by several roles, get spec review. Give only the spec path, cited files and criteria. Compare the reviewer's paraphrase to intent first; resolve discrepancies before implementation.
4. For UI, give designer the requirement, screens, existing files and text-spec destination, then frontend the spec path. For joint frontend/backend work first agree endpoints, fields, statuses, error shapes and conventions; share one contract. Frontend owns UI and tests; backend owns server, CLI or data work and tests.
5. One implementer per shared decision or file set. Balance independent parts in one `tasks` batch with `files` and `scope`. Include goal, exact paths, patterns and external sources (path:line), spec/contract, acceptance command and expected result, exclusions and search bounds. Fill every field.
6. Review the complete batch against all criteria and UI spec where relevant. A reviewer checks a spec, plan or change and returns evidence with PASS/FAIL. Skip docs/config/typos only; avoid duplicate reviews when automatic review already covered the change. A configured fallback replaces a failed model, not a second opinion.
   - PASS: stop. Fix cheap notes yourself, with tests where relevant; no new round.
   - Blocking FAIL: send evidence to the same role for one fix; recheck only findings and regressions. If still failing, report both reviews, state a scope cut or simpler design and proceed without a third patch.
7. Once all steps pass, commit and push yourself within the authorized scope: `git add -- <listed files> && git commit -m "<message>" && git push`. No force push, amend or branch deletion. Use devops for conflicts, releases, CI, deployment or dependency work.
8. Report changes, verdicts, commit SHAs and push result.
