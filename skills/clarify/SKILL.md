---
name: clarify
description: Resolve ambiguous requests before acting; auto-injected or explicit /clarify.
---

# Clarify
Auto-injection requires no submission: ask with `ask_user` if unclear; otherwise proceed without a verdict line or `clarify_verdict` call. Use the verdict block only when asking about ambiguity or on explicit `/clarify`. Slash and system messages, short replies and worker requests are not auto-injected. Disable with `XIEGENT_CLARIFY=off`.
**On explicit `/clarify` with the gate tool, submit the verdict line to `clarify_verdict` before any other tool and repeat it at the top of the reply.** With `XIEGENT_CLARIFY_GATE=off`, use text only.
For a question-form proposal, answer on the first visible line and put the verdict below it (still submit `clarify_verdict` first). Answer yes or no and describe what changes. Ask whether to start only for large or hard-to-reverse changes; otherwise proceed and report.
For means without a goal, agree on the goal through `focus-lens` first.

## Step 1: Score clarity (five axes)
Inspect the repository and context. Score goal (what and why), scope and non-goals, I/O examples (one example and output format), constraints and prohibitions, and verification (done criteria). Each gets Clear 2 if specified by the request, Partial 1 for a direction or inferred detail, Missing 0 if absent. Unspecified format is not Clear.
The verdict and score must match: yes only for 10/10, no for 0–9/10. Missing or inconsistent scores do not pass. Emit English protocol lines even for localized replies. Preserve legacy Korean verdicts in saved data; resolve conflicts before submission.
Proceed directly for clear requests and unambiguous factual questions. With no boundaries, even on 'no - N/10' proceed as recommended this turn without asking; write `Questions: none - proceed as recommended` when showing a verdict.

## Step 2: Clarify boundaries
After inspecting the repository, re-score and lead with the verdict block (after the answer for a question-form proposal). Do not show grade names. Localize user-facing prose and options, not protocol lines.
```
Clear: no - 7/10
To do:
1. <task> → done when: <verification>
Not doing: <exclusions or none>
Missing: <request evidence and reason for each non-Clear axis>
Filled in: <inferred choice or narrowed research scope> (assumption)
Boundaries: <decision points or none>
Questions: <boundaries only or none - proceed as recommended>
```
- Put the numbered 'To do:' list immediately below the verdict. Describe each task and how to verify it on one line, not copied from the request. Mark repository/context inferences (assumption). Follow with one 'Not doing:' line. Users can correct an item by number. The gate does not check this list.
- On explicit all-Clear, write `Clear: yes - 10/10`, the `To do:` list and `Questions: none - proceed as recommended`, then proceed.
- After feedback on format, check columns and sections against the request and remove extras.

### What is a boundary?
The answer changes product direction or a hard-to-reverse action. Check files, GLOSSARY.md and ADRs yourself. Decide names, locations, formats and defaults. If product names or amounts affect research scope only, mark the recommended interpretation (assumption) and investigate.
1. **1–4 per round.** Ask prerequisites first using `ask_user`: `question` for one or `questions` for 2–4 independent items. Use chat only if unavailable. List leftovers as “Next round: …”.
2. Start context with what the answer changes, followed by the verdict summary. Ask about a concrete edge case only when I/O examples pose a boundary. Say how to accept the recommendation. Offer only supported choices: recommended first with a reason and a “ (recommended)” suffix, 1–2 alternatives, “Skip” last with its default. Allow freeform answers.
3. Recount open boundaries after each answer; go to step 3 if none. At most two rounds. On Skip, silence or round limit, use defaults only for reversible choices such as report format and say so in one line.
4. Hold required approvals (publish, deploy, delete, pay, send externally) until explicit consent. A skip or missing reply is not approval. Continue independent work only.

## Step 3: Size the deliverable
quick (request is the spec): finish in chat. small: one-line agreement. project (multiple files, stages or people): one `YYYY-MM-DD-<slug>-design.md` in designDir from `xiegent-clarify.json` (default `docs/specs`).
- Record agreements immediately under `## Clarifications` with `### Session YYYY-MM-DD`, `- Q: … → A: …`. For each Requirement include SHALL and Scenario (WHEN/THEN). Check exclusions against the goal; cover all needs and disclose any impossibility and reason up front.
- Include a table of targets, immediate behavior, user action and unverified assumptions in the design and approval summary. Ask via `ask_user` about unsupported targets before starting.
- For guards, security, concurrency, processes or multiple roles, send only the design path and cited files to a reviewer before approval. Correct the document if the paraphrase differs.
- HARD-GATE applies only to project work requiring a design. Before approval: exploration and design only, no product code, scaffolding or dependency installs. quick and small skip only design approval; mandatory approvals still apply.

## Step 4: builder-check
Give evidence and a verdict for each numbered item. Answered meets the request. Minor is a small difference; proceed. Theirs is a hard-to-reverse decision outside your authority. Ask if rounds remain; after two rounds, leave it under `Decision request:` and hold that work.

## Red flags
If proceeding past a hard-to-reverse boundary without asking or seeking approval for minor choices, reapply step 2.
