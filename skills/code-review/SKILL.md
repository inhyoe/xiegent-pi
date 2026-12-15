---
name: code-review
description: "Review code comprehensively."
---

# Code review

Use for a requested review, a major feature or a pre-merge quality check.

## Default: Xiegent task

1. Establish the exact range with `git status` and `git diff` (for a PR use its base and head). Check the task and acceptance criteria. For a report only, confirm read-only mode first: a writable reviewer can fix blockers. Never change permissions for a review.
2. Send a fresh `task` with `subagent_type: "reviewer"`. Replace this example's facts, scope, paths, criteria and `impl_model` with verified values; omit the model if unknown. Do not tell the reviewer your verdict or design rationale.

```json
{
  "description": "Review empty-input handling",
  "subagent_type": "reviewer",
  "impl_model": "anthropic/claude-opus-5-5",
  "single_reason": "One behavior change and its regression test need one independent verdict.",
  "prompt": "[목적] 사용자 요청: 빈 입력 처리 변경을 검토해 줘.\n[확인된 사실] /repo/src/a.ts:1에 입력 처리 함수가 있다. 아래 사실은 리드가 확인했다. 다시 찾지 말고 그대로 쓴다. 코드와 달라 보이면 고치지 말고 보고에 적는다.\n[범위] 현재 cwd /repo, 별도 worktree 없음. 미커밋 변경 /repo/src/a.ts와 /repo/tests/a.test.ts만 검토.\n[승인 기준] 빈 입력은 0을 반환하고 기존 정상 입력 결과는 바뀌지 않는다. 두 경우를 검증한다.\n[예산] 10분, 탐색 5회, 초과 시 중지하고 미확인 사항 보고.\n[종료 조건] 두 기준을 판정한 뒤 종료. 추가 개선과 CI 대기 금지.\n[출력 계약] 첫 줄 PASS 또는 FAIL. 기준별 증거, 차단 결함별 path:line과 재현 입력 또는 실패 출력, 수정 제안, 실행한 검사와 결과, 비차단 사항은 Notes."
}
```

3. Read the returned report or, in the background, wait for the task notification and use `task_output` with its `task_id`. Verify reviewer independence from the actual route. A missing reviewer, an unverified or same-company route, a self-check or an invalid verdict is **not independent approval**. Report the gap and request independent review; never substitute an approval.
4. Preserve the first-line **PASS** (no remaining blockers) or **FAIL** (unresolved blocker). Check the cited evidence, fixes and reruns. A FAIL goes back for resolution and narrow re-review. PASS is not permission to merge or deploy.

## Checklist and report

Check correctness and regressions, input validation, secret handling, authorization, error handling, complexity, duplication, unnecessary work, maintainability and test coverage. Check intent: choices or assumptions the author made for the user, behavior claims against current code rather than memory or notes, and one path the tests do not reach; report the choices and the untested path under their own headings even when they are not defects. For each finding give severity, path:line, evidence, impact and a concrete fix. Distinguish fixes applied from suggestions. Report files reviewed and checks run, including anything blocked.

A human-facing recommendation never replaces the native verdict. Unresolved blockers (CRITICAL security/data loss or HIGH behavioral defects) mean REQUEST CHANGES. With a verified independent PASS, use COMMENT for only MEDIUM or LOW non-blocking notes and APPROVE for no findings.

## Optional external adapter

Only if installed and authorized, use a separate reviewer adapter for extra verification of high-risk or unfamiliar changes. Follow that adapter's documented interface and share only authorized material. Check its findings independently against the diff. If absent, use the default workflow alone.
