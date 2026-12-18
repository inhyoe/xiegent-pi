---
name: delegation-brief
description: Before task, Agent, resume, task_send or steer_subagent, fill the matching brief. Empty fields block delegation. Not for replies to the user.
---

# Delegation briefs
Copy the matching form. Start each label on its own line; fill it there or below. Use `none - reason` only if inapplicable. Keep briefs short: children lack chat history. Long context (logs, specs, previous reports): send a file via `mustRead`. See research.md (why), usage.md (refusals), extensions/xiegent-task/{pre-guards,checks}.ts (limits).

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
Set 1–5 `checks` (≤200 characters, ≤12 words each) for the changed module and shared entry points only. If CI runs the full suite, don't include or run it (except devops).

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
Exclude rationale, chat history and lead opinion (docs/prompt-standards.md §7). Design/code rechecks: start `[Scope]` with prior findings and fixes (path:line), then: “Recheck only the fixes above and inconsistencies they could cause. Outside these, FAIL only for new blockers; put the rest in Notes.”

## Field guidance
- `[Purpose]`: one-sentence goal plus original request.
- `[Verified facts]`: cite path:line checked this turn. Unchecked notes/reports are assumptions. Login/browser/forms, including QA: copy auth profile, browser type/profile and allowed automation. Append: “The lead verified these facts. Use as given. Report apparent discrepancies with code instead of correcting them.”
- `[Scope]`: cwd, worktree status, verified absolute paths matching `files`, off-limits areas.
- `[Budget]`: minutes and exploration/edit limits. Stop and report gaps on overrun. Max: (`config/xiegent-task.json` → `timeoutMinutes`, currently 20 minutes) × 70% = 14 minutes. Stage larger jobs; lead times repeated external calls with `bg_run`.
- Implementation: first list/time each test file via `bg_run`. If >3 tests or 3× total test time + implementation >45 min (auto-review cap; `XIEGENT_AUTO_REVIEW=on`, default off), split by requirement, 1–2 tests each. Shared test setup goes first.
- `[Stop conditions]`: define done; no polishing, waiting for CI/files or sleeping afterward. Document roles: reference line ranges and “write the skeleton first, then edit by section (≤60 lines per edit).”
- `[Output contract]`: first line, sections, size, evidence (output tail, path:line, screenshots). Name the artifact language; report to the lead in English.
- `[Requirements]`: verbatim user text or spec path, all relevant SHALLs and Scenarios even if split. Documents: original clarify Q/A (`- Q: … → A: …`), rules, draft format.
- `[Fixed structure]`: layers, files, contracts, precedence, exceptions. Keep fixed; list alternatives only under open decisions.
- `[Edge cases]`: allowlist, locks, ownership; 3–5 rejections (empty, corrupt; relevant links, races, secrets, untrusted input). Risky cases: test files, not shell commands.
- `[Tests]`: each original criterion → actual entry point/file → assertion that fails if reverted → evidence and expected risk. `NOT RUN`: command and reason. Full suite once only if allowed. Use the original tool to verify rendering and export derivatives of edited source.
- `[Environment]`: local/CI (including Windows) paths, case sensitivity, shell, runtime, PATH (Pi-Bolt process.execPath ≠ Node). Ports: compare `git diff --no-index --text` and control character counts. Windows → WSL/Linux: git checkout (LF). Copy only lead-tested commands.
- `[Evidence criteria]`: “Cite only files opened this run. Use only line numbers shown by tools. Mark unopened items unverified. Empty filtered results do not prove absence. End with files read.”
- `[Acceptance criteria]`: requirements/IDs, blocker definition, CI-equivalent checks, other targets (e.g. generated files).

## Repair (fix)

```text
[Finding]
[Reproduction]
[Fix scope]
[Completion criteria]
```
Failed review/checks, including auto-review: give the same implementer the verbatim finding and repro command. Edit cited files/functions only; require expected result and passing checks.

## Continue (follow-up)

```text
[Purpose]
[Scope]
[Stop conditions]
[Output contract]
```
Use for extensions/course changes. For resume, task_send or steer_subagent, fill repair or follow-up unless answering a task question. Outside the original `files`, start a new task.

## Agent tool
Explore → research; Plan → documents; others → common. Resume as above. Use `tasks` batches, not SubagentWorkflow (internal prompts unchecked).

## Before sending (manual checks)
1. New message/session: re-register plan and owners. English labels/instructions, ≤60 lines, 1–2 tasks/call. Preserve identifiers, commands, paths and quotes. Legacy Korean labels work; resolve conflicts first. Update in one line between calls; retry only rejected items.
2. Remove guard-mode changes and redundant searches; send debugger device commands to QA. Rule changes: search files, descriptions and tests for the new concept and old wording; align and report matched/changed lines.
3. Changed call paths: include callers, fakes and list/count assertions in tests, checks and files. Test synchronous behavior for new synchronous IO, git or spawn.
4. Children lack the skill list. Give absolute `mustRead` paths as applicable: tdd (automatic for implementation), verify-and-stop, diagnosing-bugs, writing-for-agents, pr, device-qa (iPhone flow.md), designated UI skill. List test locations in `[Tests]` for implementation.
5. Markdown paths on lines with “read” or “읽기” become required reads. Name secret files by category only. Prepare research.md and usage.md before skills/<name>/SKILL.md.

## On receipt
Compare tool counts and paths read to claimed scope; verify completion by diff, output or screen, not the report. If far over budget, fill the missed field in the next brief.
