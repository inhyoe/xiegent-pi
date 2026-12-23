---
name: doubt-driven-development
disable-model-invocation: true
description: "Use for uncertain or high-stakes decisions that need fresh-context review before proceeding. Skip mechanical changes, obvious fixes, or speed-first requests."
---

# Doubt-Driven Development

Review non-trivial decisions while changing course is still cheap, not just at the final review. A decision is non-trivial if it changes branching logic, crosses a module or service boundary, asserts an invariant the compiler cannot check, depends on context a future reader won't see, or has an irreversible effect. Do not use it for mechanical edits, clear instructions, summarization, or routine tool runs.

Run this cycle in the lead session. If you are already a subagent, report the uncertainty to the lead for a fresh review rather than spawning another reviewer. If only self-review is possible, label the result as self-review, not independent evidence.

## 1. Claim

Write the claim and why it matters in two or three lines. For example: "The cache is thread-safe under the read-heavy workload in the spec. A race here can corrupt user data and is hard to detect in QA."

## 2. Extract

Isolate the smallest artifact and its contract: a diff or function, a proposal and its constraints, or an assertion and its supporting evidence. Include callers, guards, or tests that bear on the claim, but strip your reasoning. Split an artifact too large to review in one read.

## 3. Doubt

Use the native `task` tool with a fresh `reviewer` and the [review brief](../delegation-brief/SKILL.md#review-reviewer-security-reviewer). Request a read-only review. Send the artifact, observed evidence and contract, not session history, rationale, or a suggested verdict. Send independent claims as separate tasks. Choose the setup:

- **Direct review** (default): one fresh `reviewer` task for one artifact and perspective.
- **Parallel review**: separate tasks for genuinely independent perspectives on the same unchanged artifact, with no shared edits; you reconcile the findings. If the second check depends on the first answer, run them in order.
- **User-driven pipeline**: when phases depend on user judgment, hand off each phase with its results and wait for the decision.
- **Research isolation**: when supporting the claim needs far more reading than the review, give the source search to an `explore` or `librarian` task and pass only the relevant evidence to the reviewer.

Give each reviewer the artifact and contract itself, never an earlier reviewer's summary. No router subagents, reviewer-to-reviewer delegation, paraphrase chains or nested review trees.

Example (replace paths, facts and criterion with your own):

```text
[Purpose]
Independently verify the order of summation and rounding against the order spec.

[Verified facts]
docs/order.md:18-23 specifies rounding once after summing. The lead verified these facts. Use as given. Report apparent discrepancies with code instead of correcting them.

[Scope]
Read-only review of src/order-total.ts and tests/order-total.test.ts in the current directory. No edits.

[Acceptance criteria]
Check rounding after summation, tie handling and existing caller contracts. Cite evidence for hidden assumptions and missing cases.

[Budget]
8 minutes, listed artifacts and direct callers needed to verify their contract only.

[Stop conditions]
Report supported findings or none and stop. No changes or deployment.

[Output contract]
PASS or FAIL first. Cite path:line for the verdict and findings. Put unverified points under Notes.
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

Use `code-review` for the finished change, `source-driven-development` for framework facts, a failing `tdd` test for a behavioral claim, and `diagnosing-bugs` when a finding needs a reproducer.
