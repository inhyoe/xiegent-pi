# Completion Report Gate

`Real path` = what the user actually sees or uses (TUI screen, installed copy, exact command). Everything else is `Proxy`, including `pi -p`, custom spawn scripts, another shell and fake inputs.

## When Verification Fails

Investigate as a product bug. Matching error name, path and message on both paths means a product bug: fix it. Before changing a check, show the same input succeeding on the real path or cite a `file:line` defect confined to the check. If you changed a check or attribute failure to it or the environment, report `Failure cause evidence: <cause> — <evidence>`.

## Final Report

Give a status line and this table, one row per user-visible claim. Use only `Real path` or `Proxy` in column two. Put supporting tests in the same evidence cell as the real observation.

| User-visible claim | Verification path | Evidence |
|---|---|---|
| <claim> | <path> | <observed result> |

- `Status: Done` only if all rows are `Real path` and nothing remains to verify.
- A feature that calls an external model or CLI is complete only with one real-path row: the command a user would run, run once against the real model or CLI, with its result. Fake binaries and unit tests are `Proxy`.
- `Status: Unverified (Remaining: <what and where>)` for any proxy, pending direct check or screen you couldn't capture or reproduce. Inspect screens yourself before handoff; compare every remaining item with user screenshots. If still unseen add `Could not verify: <reason and command tried>`.
- Unfinished work: `Status: In progress`. Put user decisions on a `Decision request:` line.

## Automated Check

The `[xiegent-completion-gate]` Stop hook rewinds malformed reports up to twice per turn. On rewind verify directly or rewrite with `Unverified` and the remaining checks. If `Unverified` occurs only in a verbatim agent/tool quote about a directly verified item, keep the earned status and fence just the quote on separate lines outside tables. Inline or table backticks don't count. Never fence a pending check to hide it.
