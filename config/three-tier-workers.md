# Orca workers: starting, messaging, releasing

Read on demand by an Orca pane lead (see three-tier.md). Do not start Codex (OpenAI) workers yet: that waits until the Codex guard hook is registered (team rule section 0).

## Which worker
- T2 `claude`: tell it to follow `~/.claude/agents/<role>.md` (Xiegent-Agy writes these files; Pi only reads them). A role without a file runs as a T1 `task`.
- T3 `antigravity`: state the reason in one line first.

## Steps
1. Write the spec with the `write` tool to a new `.md` file in the OS temp dir. Start line 1 with `[xiegent-orca-worker]`. Include the goal, verified facts, scope, files, verbatim requirements, tests, end conditions, the relevant project rules, the T2 role path if applicable and “do not delegate further”.
   T3: agy 1.5.20 overwrites the front of a paste over 4,096 UTF-16 units; Orca uses up to 3,276. Pass an absolute path to a ≤800 UTF-16 units spec (marker, goal, full spec’s absolute path, “read that file first”). Use `worker-start`: Orca adds an unchecked BASE DRIFT block of up to five commit subjects only to `orchestration.run` task dispatches; keep those specs to a few lines.
   The guard shortens oversized `--spec-file` to at most 300 units (original in `<name>.full.md`) only for temp or marked files without links/junctions. Other long specs (including inline/heredocs), unreadable or ambiguous paths (variables, stdin, relative after `cd`) are blocked.
2. T2: `orca account list --agent claude --json`; never print emails/tokens. At 80% session, 85% weekly or 429, switch to lower usage via `orca account select --agent claude --account <selector>`. Alternate accounts for concurrent Claude workers.
3. Start: `orca orchestration worker-start --agent claude --model sonnet --effort xhigh --worktree new-child --keep-open --task-title "<title>" --spec-file "<spec path>" --json` (T3: `--agent antigravity --model gemini-4-neon-xhigh`). Use forward slashes in paths. `--keep-open` keeps the worker warm for follow-ups.
4. Wait: `orca orchestration check --wait`. Read: `orca orchestration worker-read --dispatch <id>`. Verify claims yourself. Release finished workers: `orca orchestration worker-release --dispatch <id>`.
   To follow up before release, use the `write` tool to a new `.md` file in the OS temp dir, then `orca orchestration send --to dispatch:<id> --subject "<subject>" --body-file "<file path>"`.
5. Free text (specs, follow-ups, quoted reports, code) always goes through a file, never on the command line (shell expansion); that includes a shell heredoc, so write the file with the `write` tool. Keep `--task-title` and `--subject` short plain words without backticks, `$`, double quotes or backslashes.
