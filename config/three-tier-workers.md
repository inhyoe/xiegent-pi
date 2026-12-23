# Orca workers: starting, messaging, releasing

Read on demand by an Orca pane lead (see three-tier.md). Do not start Codex (OpenAI) workers yet: that waits until the Codex guard hook is registered (team rule section 0).

## Scheduled automations
- Start `--disabled`. Test the precheck separately: no work and a busy run skip; a problem continues; a connection error or timeout is not a clean skip. “Run now” and `orca automations run` bypass prechecks. Rehearse the action separately without sending or changing anything. Enable only after both pass and scheduling is authorized.
- For GitHub PR monitoring use absolute script paths from this package: `node scripts/orca-automation.mjs pr-check OWNER/REPO AUTOMATION_ID` as the scheduled precheck (0 actionable, 1 idle/busy, 2 error). Use `node scripts/orca-automation.mjs pr-report OWNER/REPO` for the actual read-only query. It lists non-draft PR numbers with failing checks or requested changes; an incomplete list (>100 PRs, or a PR with 100+ checks and no visible problem) is an error. Inspect history with `orca automations runs --id ID --json | node scripts/orca-automation.mjs history`; unknown skips need inspection.
- For bots use `--runs-in chat` for ongoing monitoring, `--runs-in new` for separate reports. Post status without waking another bot; wake it only for assigned work.

## Which worker
- T2 `claude`: tell it to follow `~/.claude/agents/<role>.md` (Xiegent-Agy writes these files; Pi only reads them). A role without a file runs as a T1 `task`.
- T3 `antigravity`: state the reason in one line first.

## Steps
1. Write the spec with the `write` tool to a new `.md` file in the OS temp dir. Start line 1 with `[xiegent-orca-worker]`. Include the goal, verified facts, scope, files, verbatim requirements, tests, end conditions, the relevant project rules, the T2 role path if applicable and “do not delegate further”.
   Require the last line of the final assistant message to be exactly `Verification: PASS 3/3`, `Verification: FAIL 2/3` (actual passed/total), or `Verification: UNVERIFIED` for missing checks. List evidence and gaps above it.
   T3: agy 1.5.20 overwrites the front of a paste over 4,096 UTF-16 units; Orca uses up to 3,276. Pass an absolute path to a ≤800 UTF-16 units spec (marker, goal, full spec’s absolute path, “read that file first”). Use `worker-start`: Orca adds an unchecked BASE DRIFT block of up to five commit subjects only to `orchestration.run` task dispatches; keep those specs to a few lines.
   The guard shortens oversized `--spec-file` to at most 300 units (original in `<name>.full.md`) only for temp or marked files without links/junctions. Other long specs (including inline/heredocs), unreadable or ambiguous paths (variables, stdin, relative after `cd`) are blocked.
2. T2: `orca account list --agent claude --json`; never print emails/tokens. At 80% session, 85% weekly or 429, switch to lower usage via `orca account select --agent claude --account <selector>`. Alternate accounts for concurrent Claude workers.
3. Start: `orca orchestration worker-start --agent claude --model sonnet --effort xhigh --worktree new-child --keep-open --task-title "<title>" --spec-file "<spec path>" --json` (T3: `--agent antigravity --model gemini-4-neon-xhigh`). Use forward slashes in paths. `--keep-open` keeps the worker warm for follow-ups.
4. Wait: `orca orchestration check --wait`. Read: `orca orchestration worker-read --dispatch <id>`. From this file’s package root, classify with `orca orchestration worker-read --dispatch ID --json --full --limit 1 | node scripts/orca-verify.mjs worker ID`. Exit 1: fix; 2: wait or obtain missing evidence; 0: independently verify the reported checks and actual behavior. Never chain dependent work to `succeeded` or a self-report. Start it only after independent verification passes. Release finished workers: `orca orchestration worker-release --dispatch <id>`.
   To follow up before release, use the `write` tool to a new `.md` file in the OS temp dir, then `orca orchestration send --to dispatch:<id> --subject "<subject>" --body-file "<file path>"`.
5. Free text (specs, follow-ups, quoted reports, code) always goes through a file, never on the command line (shell expansion); that includes a shell heredoc, so write the file with the `write` tool. Keep `--task-title` and `--subject` short plain words without backticks, `$`, double quotes or backslashes.
