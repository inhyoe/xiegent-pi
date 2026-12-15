---
name: delegation-brief
description: Before task, Agent, resume, task_send or steer_subagent, fill the matching brief. Empty fields block delegation. Not for replies to the user.
---

# Delegation briefs
Copy the role template. Start each label on its own line; fill every field on that line or below. Use `none - reason` only if inapplicable. Workers lack conversation history; keep briefs short. Long context (logs, specs, previous reports) belongs in a file passed via `mustRead`. See `research.md` for rationale, `usage.md` for refusals, and `extensions/xiegent-task/{pre-guards,checks}.ts` for limits.

## Common (debugger, devops, qa)

```text
[Purpose]
[Verified facts]
[Scope]
[Budget]
[Stop conditions]
[Output contract]
```

## Implementation (backend, frontend)

```text
[Purpose]
[Requirements]
[Verified facts]
[Scope]
[Edge cases]
[Tests]
[Environment]
[Budget]
[Stop conditions]
[Output contract]
```
Give 1–5 `checks` (≤200 characters and ≤12 words each) covering the changed module and shared entry points only. Where CI runs all tests, never run the full suite in checks or during the task (except devops).

## Research (explore, librarian)

```text
[Purpose]
[Verified facts]
[Scope]
[Evidence criteria]
[Budget]
[Stop conditions]
[Output contract]
```

## Documents (planner, designer)

```text
[Purpose]
[Requirements]
[Fixed structure]
[Verified facts]
[Scope]
[Budget]
[Stop conditions]
[Output contract]
```

## Review (reviewer, security-reviewer)

```text
[Purpose]
[Verified facts]
[Scope]
[Acceptance criteria]
[Budget]
[Stop conditions]
[Output contract]
```
Omit rationale, chat history and lead opinion (docs/prompt-standards.md §7). For design/code rechecks, start `[Scope]` with previous findings and fixes (path:line), then: “Recheck only the fixes above and inconsistencies they could cause. Outside these, FAIL only for new blockers; put the rest in Notes.”

## Field guidance
- `[Purpose]`: one sentence on what to decide or build, plus the user's original request.
- `[Verified facts]`: only path:line checked against the source this turn. Mark unverified prior notes and child reports as assumptions. For login/browser tasks (including QA, any form), copy the auth profile and browser rules (type, profile, permitted automation); never rely on worker memory. Append: “The lead verified these facts. Use as given. Report apparent discrepancies with code instead of correcting them.”
- `[Scope]`: cwd, worktree status, verified absolute paths matching `files`, off-limits areas.
- `[Budget]`: minutes, exploration/edit limits, stop and report gaps if exceeded. Stay within the harness cap (`config/xiegent-task.json` → `timeoutMinutes`, currently 20 minutes) × 70% = 14 minutes. Stage large jobs. The lead times repeated external calls with `bg_run`.
- For implementation, first time and list each test file via `bg_run`. If >3 tests or 3× total test time + implementation exceeds the 45-minute auto-review cap (`XIEGENT_AUTO_REVIEW=on`, off by default), split by requirement with 1–2 tests each. Split shared test infrastructure into the first task.
- `[Stop conditions]`: completion criteria and what not to do afterward (polish, wait for CI/files, sleep). For document roles, include reference line ranges and “write the skeleton first, then edit by section (≤60 lines per edit).”
- `[Output contract]`: first line, sections, size, evidence (output tail, path:line, screenshots). Reports to the lead are in English. State the target language for any user-facing artifact.
- `[Requirements]`: verbatim user text or spec path and all relevant SHALLs and Scenarios, even when split. For document roles include original clarify Q/A (`- Q: … → A: …`), applicable rules and draft format.
- `[Fixed structure]`: layers, files, contracts, precedence and exceptions. “Do not change them; put alternatives only under open decisions.”
- `[Edge cases]`: allowlist, locking and ownership design; 3–5 rejection cases (empty, corrupt; where relevant links, races, secrets, untrusted input). Risky cases belong in test files, not shell commands.
- `[Tests]`: for each original criterion, actual entry point/file → assertion that would fail on reversal → evidence and expected risk. If unrun, `NOT RUN` (command and reason). Full suite once only if allowed. Prove rendering of the edited source and export derivatives with the original tool.
- `[Environment]`: local and CI (including Windows where relevant) paths, case sensitivity, shell, runtime and PATH constraints (Pi-Bolt process.execPath ≠ Node). For ports compare `git diff --no-index --text` and control character counts. Windows → WSL/Linux: git checkout (LF). Copy only commands the lead ran.
- `[Evidence criteria]`: “Cite only files opened this run. Use only line numbers shown by tools. Mark unopened items unverified. Empty filtered results do not prove absence. End with files read.”
- `[Acceptance criteria]`: requirement IDs or list, definition of blocker, CI-equivalent checks, additional targets such as generated files.

## Repair (fix)

```text
[Finding]
[Reproduction]
[Fix scope]
[Completion criteria]
```
After failed review/checks, send the same implementer the verbatim finding and reproduction command. Limit edits to the cited files/functions. Require the expected result and passing checks. This includes auto-review.

## Continue (follow-up)

```text
[Purpose]
[Scope]
[Stop conditions]
[Output contract]
```
For extensions and course changes. Complete a repair or continuation form for resume, task_send and steer_subagent. Start a new task outside the initial `files`. Only task-question answers are exempt.

## Agent tool
Use research for Explore, documents for Plan, common for others. Resume follows the rules above. Use `tasks` batches instead of SubagentWorkflow, whose internal prompts cannot be checked.

## Before sending (manual checks)
1. Re-register plan and owners for new messages/sessions. Use English instructions and labels, ≤60 lines, 1–2 tasks per call. Preserve identifiers, commands, paths and quotes. Older Korean labels remain accepted; resolve conflicting values before sending. Give a one-line update between calls. Fix only rejected items in a batch.
2. Remove guard-mode changes and redundant searches. Assign debugger device commands to QA. For rule changes, search all files, descriptions and tests for the new concept and old wording; align them and report matched and changed lines.
3. For changed call paths, find callers, fakes and list/count assertions; include in tests, checks and files. Test synchronous behavior on paths adding synchronous IO, git or spawn.
4. Workers cannot see the skill list. Pass core skills as absolute paths via `mustRead`: tdd (automatic for implementation), verify-and-stop, diagnosing-bugs, writing-for-agents, pr, device-qa (iPhone flow.md), designated UI skill as applicable. Put implementation test locations in `[Tests]`.
5. Markdown paths on lines containing “read” or “읽기” become required reads. Refer to secret files only by category. Prepare research.md and usage.md before skills/<name>/SKILL.md.

## On receipt
Check tool counts and paths read against the claimed scope. Judge completion by comparing actual states (diff, output, screen), not the report. If way over budget, fill the missed field in the next brief.
