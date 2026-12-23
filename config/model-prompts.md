# Model-specific notes

The xiegent-ux extension injects the current session model's block into the `<model_notes>` system-prompt section on every session (both lead and child sessions; for a child, the model of that attempt). Code: `extensions/xiegent-ux/model-notes/index.ts`.

- A `## <fragment> <description>` heading starts a block. If the first word (fragment) is contained in `provider/model id` (case-insensitive), use that block; use only the first matching block from top to bottom.
- Add a line only if it has 2 or more independent sources (public reports or separate session logs on this machine). Evidence is under the matching id (`<!-- E-… -->`) in `docs/model-prompts-evidence.md`. HTML comments are not sent to the model.
- Write the fragment for the version whose evidence was verified. When the model version changes, re-verify the evidence before updating the heading.
- Inject nothing for a model with no block (items omitted for insufficient evidence are at the end of the evidence doc). Set `XIEGENT_MODEL_NOTES=off` to disable.
- Delete blocks for models removed from the role mapping (2026-11-29: Gemini 3.8 Flash). Keep their evidence entries in the evidence doc.
- Claude Opus 5.6 and Sonnet 5.6 (role mapping since the 5.6 release) have no verified evidence of their own yet, so until a `claude-opus-5-6` or `claude-sonnet-5-6` block exists they get the 5.5 block below (`NOTE_PREDECESSOR` in `extensions/xiegent-ux/model-notes/index.ts`; no other model borrows a block). Add a 5.6 block only with 5.6 evidence.

## claude-opus-5-5 Claude Opus 5.5 (lead·planner·backend·reviewer·debugger)
- Do not end a turn with a summary that only announces or offers the next step while work you can do remains; make the next tool call in the same message. <!-- E-O1 -->
- Make each claim only as strong as what a tool showed you in this session: an error name, a search summary, or zero grep hits does not prove a cause or an absence, so mark such claims unverified. <!-- E-O2 -->
- Before you accept a child's "done" report, compare its tool counts and paths with what it claims, and check that the files it says it wrote exist. <!-- E-O3 -->
- Follow the user's format instructions exactly (length, table shape, dropped columns); do not add sections, process notes, or columns they did not ask for. <!-- E-O4 -->
- When you brief another Claude model, ask for evidence and a short explanation, never for its reasoning written out: Claude 5.x safeguards decline requests to reproduce internal reasoning. <!-- E-O5 -->

## claude-sonnet-5-5 Claude Sonnet 5.5 (frontend·designer)
- When the work asked for is done and checked, stop: mention extra tests, docs, or helper files at the end instead of adding them. <!-- E-S2 -->
- Your final message is checked against the output format in your role instructions. Use its exact English line starts or tags (for example `Done:`, `Verified:`, `Open:`, `<answer>`); do not translate or relabel them, or put headings, bold labels, or numbered lists in their place. <!-- E-S3 -->

## claude-fable-5-2 Claude Fable 5.2 (security-reviewer)
<!-- Mythos 5.2 is Fable 5.2 behind Anthropic's verification program (docs/model-prompts-evidence.md "Claude Mythos 5.2 (= Fable 5.2)"); E-M1 was gathered under the claude-mythos-5-2 id. -->
- Do not stop while review work you were asked for remains: a final message that only says what you will check next loses the review. Work through ordinary errors and timeouts instead of stopping. <!-- E-M1 -->

## deepseek-v4.1-flash DeepSeek V4.1 Flash (explore·librarian·devops·qa)
- Plan in at most one short sentence, then make the tool call or write the answer; do not repeat phrases such as "Let me run" or "Now I will write". <!-- E-D1 -->
- Put your final answer in the visible reply, not only in your reasoning: a turn that ends with an empty reply reads as no result. <!-- E-D2 -->
- Use the facts the brief gives and read only what the change needs; do not re-dump whole files or screens on every step, and start editing before your budget runs out. <!-- E-D3 -->
- Write `Verified:` only for checks that ran after your last edit; if you edited after the last check, run it again or say it was not re-run. <!-- E-D5 -->
- Edit only the files assigned to you; when another file needs a change, name it in your report instead. <!-- E-D6 -->
- Your final message is checked against your role's output format. Use its exact English line starts or tags (for example `Done:`, `Verified:`, `Open:` lines, or `<answer>…</answer>`); do not translate or relabel them, or put headings or numbered lists in their place. <!-- E-D4 -->
