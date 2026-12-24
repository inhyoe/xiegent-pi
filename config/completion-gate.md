# Completion Report Gate

`Real path` = what the user actually sees or uses (TUI screen, installed copy, exact command). `Proxy` = everything else, including unit tests, fake inputs, custom spawn scripts and `pi -p`.

End finished work with a status line and this table, one row per user-visible claim:

| User-visible claim | Verification path | Evidence |
|---|---|---|
| <claim> | Real path or Proxy | <observed result> |

- `Status: Done`: every row is `Real path` and nothing is left to check. A feature that calls an external model or CLI needs one real call.
- `Status: Unverified (Remaining: <what and where>)`: a proxy row or a pending check remains. If you could not check it yourself, add `Could not verify: <reason and command tried>`.
- `Status: In progress`: unfinished work. A decision only the user can make goes on a `Decision request:` line.

Investigate as a product bug when a check fails. Change the check, or blame it or the environment, only with `Failure cause evidence: <cause> — <evidence>`.

The `[xiegent-completion-gate]` hook returns a malformed report at most twice.
