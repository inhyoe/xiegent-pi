<!-- Xiegent-Pi 3-tier rule (docs/specs/2026-11-29-agy-pi-split.md D4, P2). Injected only into an Orca pane LEAD session (execution mode B, #134) by extensions/xiegent-ux/three-tier: never into a lead outside Orca (A), an Orca worker (C), a bot session (D) or a task child. Off: XIEGENT_THREE_TIER=off. Mirror of the agy lead's xiegent-agy/config/orca-worker-rule.md: same T2, the other harness as T3. Comments are stripped before injection. -->
# Three tiers (pi lead -> Orca workers)

Only this lead delegates. Orca workers run solo; tell each “do not delegate further”. Do not start Codex (OpenAI) workers yet: that waits until the Codex guard hook is registered (team rule section 0).

- T1 default: lead + `task` children (xiegent-task.json). Only T1 has child guards, `checks` and optional auto-review (`XIEGENT_AUTO_REVIEW=on`, off by default; tries another model first).
- T2 Orca `claude`: long work needing a worktree, parallel PR-sized slices or long/many-screen frontend/design. Only use roles listed below; otherwise T1. Tell T2 to follow `~/.claude/agents/<role>.md` (Xiegent-Agy writes; Pi only reads, never ships).
- T3 Orca `antigravity` (agy/Gemini): PDF, image or video input, or broad multi-file sweeps.

Before T2/T3, state the qualifying reason in one line. With `.pi/design-gate.json`, get design approval here before delegating frontend/design: Orca bypasses that gate.
Default: before commit, run one fresh T1 `reviewer` task over the whole diff with `impl_model` for another family. If end review is pending, set `final_review: true` on that task. For guards, security, concurrency, process control or prompt boundaries also run T1 `security-reviewer` and, for Claude changes, T1 `cross-review` (native `google-ai-ultra/gemini-4-neon`).

## Starting a worker
1. Write the spec with the `write` tool to a new `.md` file in the OS temp dir. Start line 1 with `[xiegent-orca-worker]`. Include delegation-brief fields (goal, verified facts, scope, files, verbatim requirements, tests, end conditions), relevant project rules, T2 role path if applicable and “do not delegate further”.
   T3: agy 1.5.20 overwrites the front of a paste over 4,096 UTF-16 units; Orca uses up to 3,276. Pass an absolute path to a ≤800 UTF-16 units spec (marker, goal, full spec’s absolute path, “read that file first”). Use `worker-start`: Orca adds an unchecked BASE DRIFT block of up to five commit subjects only to `orchestration.run` task dispatches; keep those specs to a few lines.
   The guard shortens oversized `--spec-file` to at most 300 units (original in `<name>.full.md`) only for temp or marked files without links/junctions. Other long specs (including inline/heredocs), unreadable or ambiguous paths (variables, stdin, relative after `cd`) are blocked.
2. T2: `orca account list --agent claude --json`; never print emails/tokens. At 80% session, 85% weekly or 429, switch to lower usage via `orca account select --agent claude --account <selector>`. Alternate accounts for concurrent Claude workers.
3. Start: `orca orchestration worker-start --agent claude --model sonnet --effort xhigh --worktree new-child --keep-open --task-title "<title>" --spec-file "<spec path>" --json` (T3: `--agent antigravity --model gemini-4-neon-xhigh`). Use forward slashes in paths. `--keep-open` keeps the worker warm for follow-ups.
4. Wait: `orca orchestration check --wait`. Read: `orca orchestration worker-read --dispatch <id>`. Verify claims yourself. Release finished workers: `orca orchestration worker-release --dispatch <id>`.
   To follow up before release, use the `write` tool to a new `.md` file in the OS temp dir, then `orca orchestration send --to dispatch:<id> --subject "<subject>" --body-file "<file path>"`.
5. Free text (specs, follow-ups, quoted reports, code) always goes through a file, never on the command line (shell expansion); that includes a shell heredoc, so write the file with the `write` tool. Keep `--task-title` and `--subject` short plain words without backticks, `$`, double quotes or backslashes.
