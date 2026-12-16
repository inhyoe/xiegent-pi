# Completion Report Gate

**`Real path`** is the path the user actually uses: the TUI screen the user sees, the real installed copy, the exact command the user types. **`Proxy`** is every other check: `pi -p`, unit tests, hand-written spawn scripts, another shell, fake inputs.

## When Verification Fails

1. Treat a failure as a product bug and investigate it. Before editing a check (test, script, or command), show evidence that the failure is in the check itself: output from `Real path` succeeding on the same input, or a `file:line` pointing to a defect in the check alone.
2. If a `Proxy` failure has the same symptoms as a `Real path` failure (same error name, path, and message), the failure is a product bug. Fix the product.
3. If you attribute a failure to the check or environment (script, argv, quoting, harness, or transient error), include a `Failure cause evidence: <cause> — <evidence>` line in the final report. Do the same if you modified the check.

## Final Report

A report finishing a task includes a status line and a verification table.

```
Status: Unverified (Remaining: GPU line on pi TUI bottom status bar)

| User-visible claim | Verification path | Evidence |
|---|---|---|
| GPU line appears on bottom status bar | Proxy | standalone cmd /c output |
| statusLine is written to settings.json | Real path | actual file lines 23-29 |
```

- Write one row per user-visible claim. Put only `Real path` or `Proxy` in the `Verification path` column.
- Put supporting evidence (such as passing tests) for a claim verified via `Real path` in that row's `Evidence` column.
- A feature that calls an external model or CLI is complete only with one real-path row: the command a user would run, run once against the real model or CLI, with its result. Fake binaries and unit tests are `Proxy`.
- Write `Status: Done` when every row is `Real path`.
- If even one row is `Proxy`, anything remains for the user to check directly, or you could not capture or reproduce the screen, write `Status: Unverified (Remaining: <what and where>)`.
- Observe what is on screen yourself before handing it off to the user: compare every remaining item against screenshots the user sent. If you still cannot observe it, write `Could not verify: <reason and command tried>`.
- If the task is not finished, write `Status: In progress`.
- Put items that need a user decision (such as review, merge, or choosing an option) on a `Decision request:` line.

## Automated Check

The xiegent Stop hook (`[xiegent-completion-gate]`) reads the final reply and rewinds a completion report that breaks this format at most 2 times per turn. When you receive a rewind message, verify via `Real path`, or if anything unverified via `Real path` remains, change the status to `Unverified` and rewrite the report.

- If the word `Unverified` appears only on a line quoting another agent or tool output verbatim (including inline code) and you verified that item via `Real path`, do not downgrade the status; move only the quote to a fenced code block on its own lines outside any table. Triple backticks inside a table cell or opened and closed on one line are not a fence.
- For any item not verified via `Real path` (whether your own work or inside a quote), do not put it in a fence; change the status to `Unverified`.
