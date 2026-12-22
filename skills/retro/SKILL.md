---
name: retro
disable-model-invocation: true
description: After a correction flagged by xiegent-retro or /skill:retro, save a five-part retrospective before fixing.
---

# Retro

The correction gate is off by default. With `XIEGENT_RETRO=on` or `"enabled": true` in `xiegent-retro.json` it blocks edits and implementation delegation until the note is saved; the user can skip once with “skip retro”.

## Five items

Items 1–4 release the gate. Include item 5 as well.

1. **Problem**: Name the incorrect action in one line, not a copy of the criticism.
2. **Why missed**: Name the omitted step or check.
3. **Next**: State what you will do differently.
4. **Owner**: Give one path where the failure happened or could have been prevented. If a note or rule already covers it, quote it and name why it failed: the trigger did not fire; the wording missed this case; or the responsible agent did not read it. For a rules line add `Related rule: "<12+ chars copied verbatim>"`.
5. **Prescription & falsification**: Review editing or removing an existing rule or check first. A first slip may use `Prescription: none (first occurrence; observe)`. If prescribing, record one assumption, the cheapest experiment that could disprove it, and the result or `NOT RUN`. For a proposed rule, gate or check, include `Time cost: <added calls, rejections or waiting>`. Only if changing code, name a regression test that fails beforehand and cover up to three related cases in that test.

## Search before saving

Use memory search and read to find previous instances. If a rule already exists, do not add one. Observe a first occurrence; on recurrence, replace or remove the rule, or fix the owner path. Add one line only when there is no existing rule and the lesson cannot be enforced by a check. Keep each rules scope within 16,000 UTF-8 bytes and trim redundancy.

## Save

Use memory add at `notes/retro-YYYY-MM-DD-<slug>.md`. Project-specific mistakes use project scope; workflow mistakes use global. Start the user reply with a three-line summary in the selected response language.

## Follow the owner path

For this repository, use the normal team workflow in the same task. For Xiegent itself, add `Xiegent follow-up: <path> - <change>` to the note and use a worktree and PR, not the live copy.

## Good example: existing rule, improve the check

```
Problem: Waited for permission after a recommendation.
Why missed: Missed a conditional sentence without a question mark.
Next: Start the first reversible step.
Owner: extensions/xiegent-review/replycheck/replycheck.ts. The wording missed this case.
Related rule: "Do not end by asking the user to choose whether to start"
Prescription & falsification: Teach R2 to spot conditional starts. Regression: tests/replycheck.test.mjs. Assumption: wording is enough to detect it; measure false positives and misses on recent final lines (NOT RUN).
```

## Good example: product bug with no existing rule

```
Problem: Reported a failed save as success.
Why missed: Did not read back the saved data.
Next: Read back and report mismatch explicitly.
Owner: lib/scan/save.ts (no rule).
Prescription & falsification: Verify after saving. Regression: tests/scan-save.test.mjs. Use a fake filesystem to check for an empty file after reported success (NOT RUN).
Time cost: One read per save; reject only on mismatch.
```

## Bad example

```
Problem: Something went wrong.
Why missed: The user was upset.
Next: Try harder.
Owner: none.
Prescription & falsification: Add a "be careful" rule.
```
