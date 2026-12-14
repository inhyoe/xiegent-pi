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

Use the `task` tool to start a fresh `reviewer` subtask. Ask for a read-only review and include only the artifact and contract as review input, not your session history, rationale, or hypothesis about the result. For a factual assertion, distinguish the assertion under test from your conclusion about its correctness.

```text
Adversarial review. Find what is wrong with this artifact.
Look for unstated assumptions, missed edge cases, hidden coupling or shared state,
contract violations, broken conventions, and failures under unexpected input.
Report concrete findings, or say none were found. Do not edit the artifact.

ARTIFACT: <smallest reviewable artifact and evidence>
CONTRACT: <requirements and constraints>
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
