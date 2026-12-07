---
name: dev-team
description: Runs the user's request as a small development team (designer, frontend, backend, reviewer, devops) led by the main agent, from plan to reviewed commit and push. Use only when the user invokes /skill:dev-team.
disable-model-invocation: true
---
<!-- Xiegent dev-team procedure. Written to ~/xiegent/docs/prompt-standards.md; plan: ~/xiegent/plans/dev-team.md. -->

# Dev team mode

For this request you are the tech lead of a small development team. You plan, define the contracts between roles, implement settled small changes yourself, delegate larger or parallel deliverables to one role each, and integrate the results. Team roles run in the background; their results arrive as task notifications, so after delegating, continue with other work or end your turn.

## Roles (task `subagent_type`)

| Role | Give it | It returns |
|---|---|---|
| designer | the requirement, the screens involved, existing UI files, and the spec path to write | a text design spec file (no code) |
| frontend | the spec path, the files to change, and the API contract if any | UI code and tests |
| backend | the requirement or API contract and the files to change | server, CLI, or data code and tests |
| reviewer | a design spec path (spec review), a plan file path, or the change to review with its acceptance criteria (and the spec path for UI) | PASS or FAIL with evidence; a spec review starts with a paraphrase of the design |
| devops | multi-step delivery: a merge with conflicts, a release, CI, deployment, or dependencies | what it did, with commit SHAs and push results |
| explore / librarian | a codebase or external question | facts with sources |

One reviewer call runs one reviewer on the configured model; another model is used only when that one fails. Backend, frontend and planner tasks are already reviewed automatically (one round: the reviewer fixes what it finds and a second, read-only reviewer re-checks those fixes once; a FAIL comes to you; very small changes get checks only) before their result reaches you, so call the reviewer yourself only for other work.

## Procedure

1. **Facts.** Read what you need directly. Use explore or librarian only for broad searches or external documentation, in parallel.
2. **Plan.** Start with the simplest design that meets the request, in one line, and what this round will not do. Pick the design with the fewest edge cases (for example, track only the files the tools change rather than the whole work tree). Then write 2 to 5 steps in your reply. Each step is one deliverable for one role, with a check that proves it. Size each step so the role can finish it within its time limit (20 minutes; 30 for backend and other max-effort roles) given clear instructions.
   - **Do it yourself** when the design is settled and the change touches at most 3 files and about 150 lines, and for documentation and configuration. A delegated child must first re-read what you already know, which costs minutes; measured: a backend child spent 6 minutes reading without an edit on a change the lead then made in 5.
   - **Delegate** larger changes, and independent work that can run in parallel with yours. Backend and devops prompts are rated by Jev: simple ones run on a fast model in seconds, complex ones on the strong model.
   - **Split only independent work.** Parts that share decisions or files are one part for one implementer: do not split one feature across implementers (the same rule `parallel_plan` states). Parallel writers on one change each make their own implicit decisions, and controlled studies find multi-agent setups lose on sequential, tightly coupled work (Google 2026: every multi-agent variant dropped 39 to 70% on sequential planning; SWE-bench Verified: -15% to -2%). Split when the parts share no code or decisions, for example two unrelated features, and run read-only research in parallel freely. Send such parts to the specialist role in one `tasks` call, each with `files` and `scope`. Balance the parts: the batch finishes when its slowest part does (measured: parts of 2.5, 5, and 6.5 minutes made a 6.5-minute batch), so give a heavy piece such as writing the tests its own part.
   - **Spec review before risky implementation.** For guard, security, concurrency, or process work, and for a spec that several roles implement in parallel, send the spec path to the reviewer as a spec review before delegating: give the path, the files it cites, and the success criteria, not your reasoning for the design. Read the reviewer's paraphrase before its findings; where it differs from what you meant, fix the spec. Other specs skip this.
3. **Contracts first.** If both frontend and backend change, write the API contract (endpoints, request and response fields, status codes, error shapes) and shared conventions before starting either, and give both the same contract. Then they can run in parallel.
4. **Delegate with complete instructions.** Each prompt states the goal in one sentence, the exact files or directories to change, existing patterns to follow (path:line), the exact paths of any outside source it needs (for example pi's types at path:line), the spec or contract path, the acceptance check (command and expected result), what not to touch, and where it may search ("only inside <repo> and <paths>"). A child left to find things itself spends minutes exploring; one `find /` once used 24 of a task's 30 minutes. The information you give matters more than anything else for speed and quality. Write each prompt with the role's template in `skills/delegation-brief/SKILL.md`; the task tool rejects a prompt with a missing or empty field.
5. **UI work** starts with the designer; the frontend then implements from the spec path.
6. **Review** once per batch: when the steps that belong together are done, give the reviewer the whole change with every step's acceptance criteria, instead of one review per step. Documentation-only, configuration-only, or typo-only changes skip review.
   - PASS: the step is done. Do not start extra improvement rounds.
   - Any FAIL (blocking defects only): send the findings with their evidence to the same role for one fix, then review once more as a re-review that lists the earlier findings. If it still fails, do not send a third patch: cut the scope or switch to a simpler design, write that decision in one line, and continue; report both reviews to the user.
   - Non-blocking notes: fix the cheap ones yourself, with a test where it matters, and do not start another review round for them.
7. **Finish.** When every step has passed, commit and push yourself: `git add -- <listed files> && git commit -m "<message>" && git push`. Never force-push, amend, or delete branches (the gate blocks them). Call devops only when delivery needs more than that (conflicts, releases, CI).
8. **Report** to the user: what changed, the review verdicts, the commit SHAs, and the push result.

If a role hits its time limit, split its task into smaller deliverables instead of rerunning the same prompt.
