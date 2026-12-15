---
name: doubt-driven-development
description: "Use for uncertain or high-stakes decisions that need fresh-context review before proceeding. Skip mechanical changes, obvious fixes, or speed-first requests."
---

# Doubt-Driven Development

Review non-trivial decisions while changing course is still cheap, not just at the final review. A decision is non-trivial if it changes branching logic, crosses a module or service boundary, asserts an invariant the compiler cannot check, depends on context a future reader won't see, or has an irreversible effect. Do not use it for mechanical edits, clear instructions, summarization, or routine tool runs.

Run this cycle in the lead session. If you are already a subagent, report the uncertainty to the lead for a fresh review rather than spawning another reviewer. If only self-review is possible, label the result as self-review, not independent evidence. See [Orchestration patterns](references/shared/orchestration-patterns.md) for choosing the review setup.

## 1. Claim

Write the claim and why it matters in two or three lines. For example: "The cache is thread-safe under the read-heavy workload in the spec. A race here can corrupt user data and is hard to detect in QA."

## 2. Extract

Isolate the smallest artifact and its contract: a diff or function, a proposal and its constraints, or an assertion and its supporting evidence. Include callers, guards, or tests that bear on the claim, but strip your reasoning. Split an artifact too large to review in one read.

## 3. Doubt

Use the native `task` tool with a fresh `reviewer` and the [review brief](../delegation-brief/SKILL.md#리뷰-양식-reviewer-security-reviewer). Request a read-only review. Send the artifact, observed evidence and contract, not session history, rationale, or a suggested verdict. For one inseparable claim, set `single_reason: "이 결정은 구현과 검증 기준을 분리하면 같은 결론을 검증할 수 없습니다."`; split independent claims instead. Example (replace paths, facts and criterion with your own):

```text
[목적]
금액 합산과 반올림 순서가 주문 명세를 충족하는지 독립 검토한다.

[확인된 사실]
docs/order.md:18-23에 합산 후 한 번 반올림한다는 기준이 있다. 아래 사실은 리드가 확인했다. 다시 찾지 말고 그대로 쓴다. 코드와 달라 보이면 고치지 말고 보고에 적는다.

[범위]
현재 작업 폴더의 src/order-total.ts 및 tests/order-total.test.ts를 읽기 전용 검토한다. 파일 수정 없음.

[승인 기준]
명세의 합산 후 반올림, 동점 처리, 기존 호출자 계약을 확인한다. 숨은 전제와 누락 사례가 있으면 관찰 근거를 적는다.

[예산]
8분, 지정된 산출물과 그 계약에 필요한 직접 호출자까지만.

[종료 조건]
근거가 있는 지적이나 없음을 보고한 뒤 멈춘다. 변경이나 배포는 하지 않는다.

[출력 계약]
첫 줄 PASS 또는 FAIL. 판단 근거와 findings에 path:line을 주고, 확인하지 못한 점은 Notes에 구분한다.
```

In an interactive session, offer a second fresh reviewer on a different configured model when available; let the user choose and report whether it ran or why it was skipped. In non-interactive sessions, skip the second opinion and say so. Use the same task tool and the same review input for a second opinion.

## 4. Reconcile

Check each finding against the artifact and contract, in this order:

1. **Contract misread**: clarify the contract and re-review.
2. **Valid and actionable**: fix the artifact and re-review the change.
3. **Valid trade-off**: document why accepting it costs less than fixing it.
4. **Noise**: point to the evidence that disproves the finding.

The lead makes the decision; the review is evidence, not authority.

## 5. Stop

Stop when only trivial or previously considered findings remain, after three cycles, or when the user says to proceed. Report substantive findings left after three cycles; split an oversized artifact rather than adding cycles. Don't re-review an unchanged artifact and contract without a new reason.

## Related skills

- `code-review` reviews the finished change; this cycle challenges decisions in flight.
- `source-driven-development` verifies framework facts; this cycle checks reasoning about the artifact.
- A failing `tdd` RED test demonstrates doubt for the behavioral claim it exercises.
- Use `diagnosing-bugs` when a finding needs a reproducer.
