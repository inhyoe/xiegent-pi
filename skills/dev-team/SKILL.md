---
name: dev-team
description: Lead a team from planning through review, commit and push.
disable-model-invocation: true
---

# Dev team mode
Lead, integrate and report. Background results arrive by notification; continue other work or end the turn. Read [delegation-brief](../delegation-brief/SKILL.md) before the first handoff; it has the form.

## Procedure
1. Read facts directly; parallelize broad codebase questions (explore) and external research (librarian). Require sources.
2. State the simplest design with fewest edge cases and exclusions in one line, then 2–5 deliverables with owners and proof. Do small, sequential or context-heavy work yourself. Delegate what can run in parallel or needs its own context. Split a timed-out task into smaller deliverables instead of retrying it.
3. Before risky work (guards, security, concurrency, process control) or parallel implementation by several roles, get spec review. Give only the spec path, cited files and criteria. Compare the reviewer's paraphrase to intent first; resolve discrepancies before implementation.
4. For UI, give designer the requirement, screens, existing files and text-spec destination, then frontend the spec path. For joint frontend/backend work first agree endpoints, fields, statuses, error shapes and conventions; share one contract. Frontend owns UI and tests; backend owns server, CLI or data work and tests.
5. One implementer per shared decision or file set. Balance independent parts in one `tasks` batch with `files` and `scope`. Include the goal, exact paths, the spec or contract, the acceptance command with its expected result, and exclusions.
6. Review the complete batch against all criteria and UI spec where relevant. A reviewer checks a spec, plan or change and returns evidence with PASS/FAIL. With edit access it fixes blocking defects itself and answers PASS; its FAIL names a defect it could not fix. Skip docs/config/typos only; avoid duplicate reviews when automatic review already covered the change. A configured fallback replaces a failed model, not a second opinion.
   - PASS: stop. Fix cheap notes yourself, with tests where relevant; no new round.
   - Blocking FAIL: send evidence to the implementing role for one fix; recheck only findings and regressions. If still failing, report both reviews, state a scope cut or simpler design and proceed without a third patch.
7. Once all steps pass, commit and push yourself within the authorized scope: `git add -- <listed files> && git commit -m "<message>" && git push`. No force push, amend or branch deletion. Use devops for conflicts, releases, CI, deployment or dependency work.
8. Report changes, verdicts, commit SHAs and push result.
