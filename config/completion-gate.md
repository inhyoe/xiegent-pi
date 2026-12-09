# Completion Report Gate

**`실경로`** (real path) is the path the user actually uses: the TUI screen the user sees, the real installed copy, the exact command the user types. **`프록시`** (proxy) is every other check: `agy -p`, unit tests, hand-written spawn scripts, another shell, fake inputs.

## When Verification Fails

1. Treat a failure as a product bug and investigate it. Before editing a check (test, script, or command), show evidence that the failure is in the check itself: output from `실경로` succeeding on the same input, or a `file:line` pointing to a defect in the check alone.
2. If a `프록시` failure has the same symptoms as a `실경로` failure (same error name, path, and message), the failure is a product bug. Fix the product.
3. If you attribute a failure to the check or environment (script, argv, quoting, harness, or transient error), include a `실패 원인 근거: <cause> — <evidence>` line in the final report. Do the same if you modified the check.

## Final Report

A report finishing a task includes a status line and a verification table.

```
상태: 미확인 (남은 확인: GPU line on agy TUI bottom status bar)

| 사용자에게 보이는 주장 | 확인 경로 | 근거 |
|---|---|---|
| GPU line appears on bottom status bar | 프록시 | standalone cmd /c output |
| statusLine is written to settings.json | 실경로 | actual file lines 23-29 |
```

- Write one row per user-visible claim. Put only `실경로` or `프록시` in the `확인 경로` column.
- Put supporting evidence (such as passing tests) for a claim verified via `실경로` in that row's `근거` column.
- A feature that calls an external model or CLI is complete only with one real-path row: the command a user would run, run once against the real model or CLI, with its result. Fake binaries and unit tests are `프록시`.
- Write `상태: 완료` when every row is `실경로`.
- If even one row is `프록시`, anything remains for the user to check directly, or you could not capture or reproduce the screen, write `상태: 미확인 (남은 확인: <what and where>)`.
- Observe what is on screen yourself before handing it off to the user: compare every remaining item against screenshots the user sent, and for a TUI running in an Orca window read the screen with `orca terminal read --terminal <ORCA_TERMINAL_HANDLE value> --screen`. If you still cannot observe it, write `못 함: <reason and command tried>`.
- If the task is not finished, write `상태: 진행 중`.
- Put items that need a user decision (such as review, merge, or choosing an option) on a `결정 요청:` line.

## Automated Check

The xiegent Stop hook (`[xiegent-completion-gate]`) reads the final reply and rewinds a completion report that breaks this format at most 2 times per turn. When you receive a rewind message, verify via `실경로`, or if anything unverified via `실경로` remains, change the status to `미확인` and rewrite the report.

- If the word `미확인` (unverified) appears only on a line quoting another agent or tool output verbatim (including inline code) and you verified that item via `실경로`, do not downgrade the status; move only the quote to a fenced code block on its own lines outside any table. Triple backticks inside a table cell or opened and closed on one line are not a fence.
- For any item not verified via `실경로` (whether your own work or inside a quote), do not put it in a fence; change the status to `미확인`.
