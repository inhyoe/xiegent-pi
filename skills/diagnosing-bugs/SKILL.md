---
name: diagnosing-bugs
description: "Diagnose bugs, failures, exceptions and performance regressions with a reproducible loop."
---

# Diagnosing Bugs
Justify skipped phases. Check local ADRs and `GLOSSARY.md` if present.
Before Phase 1, check the record (`git log`/`git blame` of the failing code, earlier sessions and notes) for a prior fix or decision, then confirm current behavior in the code rather than from memory or notes.

## Redact
Replace secrets with `<REDACTED>` before sharing commands, artifacts or results. Keep credentials in environment variables, and quote only relevant sanitized lines. If those are insufficient, ask the user.

## Phase 1: Build a feedback loop
Before hypothesizing, run and show one redacted command and its output. It must exercise the failing path, detect the user's exact symptom, run in seconds unattended and return a stable verdict (or a high, measured reproduction rate).

Try in order: failing test at a suitable boundary; HTTP request to dev server; CLI fixture vs good snapshot; browser DOM/console/network assertion; replay a captured trace in isolation; minimal service with fake dependencies; property loop (e.g. 1,000 inputs); automated bisection between known states; old/new differential with identical input. Last resort for manual action: `scripts/hitl-loop.template.sh`.

Narrow setup and assertions. Pin clock, RNG, filesystem and network. For flakes repeat the trigger (e.g. 100×), stress timing or parallelism and record the rate. If no loop is possible, stop, describe attempts and request access, a redacted capture or permission for temporary production instrumentation.

## Phase 2: Reproduce + minimise
Record the precise error, output or timing across repeated runs. Reject unrelated failures. Remove one input, caller, configuration item, datum or step per run until every remaining element is necessary to reproduce it.

## Phase 3: Hypothesise
Show 3–5 ranked, falsifiable hypotheses before testing. “If X causes this, changing Y will remove or worsen it.” Proceed without waiting for a reply.

## Phase 4: Instrument
Test one prediction and variable at a time. Prefer a debugger/REPL, then targeted boundary logs with a unique prefix like `[DEBUG-a4f2]`. For slowdowns measure a baseline (timings, profiler or query plan) and bisect before fixing.

## Phase 5: Fix + regression test
Use a boundary that exercises the actual call pattern, including multiple callers where necessary. If none exists, document that architectural gap rather than adding a misleading test. Otherwise turn the minimal repro into a test **before** the fix. Observe failure; if deliberately induced, diff the mutation against a pristine copy first. Apply the fix and check the test passes. If this would be the second patch layered on the same spot, stop and propose a clean redesign built on what you now know instead.

## Phase 6: Cleanup
Re-run the original, unminimized scenario. Require the symptom gone and regression green or missing boundary documented. Remove temporary instrumentation (grep the prefix) and discard or clearly isolate debug prototypes. State the confirmed cause in the commit/PR.
