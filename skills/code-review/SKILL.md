---
name: code-review
description: "Review code comprehensively."
---

# Code review

Use for a requested review, a major feature or a pre-merge quality check.

## Default: Xiegent task

1. Establish the exact range with `git status` and `git diff` (for a PR use its base and head). Check the task and acceptance criteria. For a report only, confirm read-only mode first: a writable reviewer can fix blockers. Never change permissions for a review.
2. Send a fresh `task` with `subagent_type: "reviewer"`. Set `review_mode` to `change`, `spec` or `plan` for a known scope; omit it for mixed or unknown scope. Replace this example's facts, scope, paths, criteria and `impl_model` with verified values; omit the model if unknown. Do not tell the reviewer your verdict or design rationale.

```json
{
  "description": "Review empty-input handling",
  "subagent_type": "reviewer",
  "review_mode": "change",
  "impl_model": "anthropic/claude-opus-5-5",
  "single_reason": "One behavior change and its regression test need one independent verdict.",
  "prompt": "[Purpose] User request: review the empty-input change.\n[Verified facts] /repo/src/a.ts:1 handles input. The lead verified these facts. Use as given. Report apparent discrepancies with code instead of correcting them.\n[Scope] cwd /repo, no separate worktree. Only uncommitted /repo/src/a.ts and /repo/tests/a.test.ts changes.\n[Acceptance criteria] Empty input returns 0; normal input retains its behavior. Verify both.\n[Budget] 10 minutes, 5 searches. Stop and report gaps if exceeded.\n[Stop conditions] Stop after judging both criteria. No polish or waiting for CI.\n[Output contract] PASS or FAIL first. Evidence per criterion; path:line and reproducing input or failure output per blocker; suggested fixes, checks and results. Non-blockers in Notes."
}
```

3. Read the returned report or, in the background, wait for the task notification and use `task_output` with its `task_id`. Verify reviewer independence from the actual route. A missing reviewer, an unverified or same-company route, a self-check or an invalid verdict is **not independent approval**. Report the gap and request independent review; never substitute an approval.
4. Preserve the first-line **PASS** (no remaining blockers) or **FAIL** (unresolved blocker). Check the cited evidence, fixes and reruns. A FAIL goes back for resolution and narrow re-review. PASS is not permission to merge or deploy.

## Checklist and report

Check correctness and regressions, input validation, secret handling, authorization, error handling, complexity, duplication, unnecessary work, maintainability and test coverage. Check intent: choices or assumptions the author made for the user, behavior claims against current code rather than memory or notes, and one path the tests do not reach; report the choices and the untested path under their own headings even when they are not defects. For each finding give severity, path:line, evidence, impact and a concrete fix. Distinguish fixes applied from suggestions. Report files reviewed and checks run, including anything blocked.

A human-facing recommendation never replaces the native verdict. Unresolved blockers (CRITICAL security/data loss or HIGH behavioral defects) mean REQUEST CHANGES. With a verified independent PASS, use COMMENT for only MEDIUM or LOW non-blocking notes and APPROVE for no findings.

## Optional external adapter

Only if installed and authorized, use a separate reviewer adapter for extra verification of high-risk or unfamiliar changes. Follow that adapter's documented interface and share only authorized material. Check its findings independently against the diff. If absent, use the default workflow alone.
