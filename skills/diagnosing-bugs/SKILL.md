---
name: diagnosing-bugs
disable-model-invocation: true
description: "Reproduce and diagnose bugs, failures, exceptions and performance regressions."
---

# Diagnosing bugs

Check local ADRs and `GLOSSARY.md`; justify skips. Before reproducing, check the record (`git log`/`git blame` of the failing code, earlier sessions and notes) for a prior fix or decision, then confirm current behavior in the code rather than from memory or notes. Keep credentials in environment variables. Before sharing commands, artifacts or results, replace secrets with `<REDACTED>`. Quote only relevant sanitized lines; ask if insufficient.

## Read-only debugger

Use only permitted commands and existing fixtures. Show a redacted repro attempt and result, then rank 2–4 falsifiable hypotheses with evidence for and against. Follow the role's CAUSE rule even if reproduction failed. Stop and hand off proposed fix and regression case to the implementer. No file changes, instrumentation or fixes.

## Implementer only

1. **Loop before hypotheses.** Run and show a redacted command and output for the exact symptom. Aim for seconds, unattended, stable verdict or high measured repro rate. Try in order: boundary test, dev HTTP request, CLI vs snapshot, browser assertion, isolated trace, fake service, property loop, bisection, old/new diff on identical input. Manual last resort: copy and edit `scripts/hitl-loop.template.sh`; the user runs it in their terminal (bash here has no interactive stdin) and pastes back its KEY=VALUE lines. Pin time, RNG, files and network. Stress flakes and record rate. No loop? Stop, list attempts and request access, redacted capture or permission to instrument.
2. **Minimise.** Repeat; record exact error, output or timing. Reject unrelated failures. Remove one input, caller, setting, datum or step per run.
3. **Predict.** Show 3–5 ranked falsifiable hypotheses; proceed without waiting.
4. **Test** one prediction and variable at a time. Prefer debugger/REPL, then uniquely prefixed boundary logs. Baseline slowdowns and bisect.
5. **Regress.** Test the minimal repro via real call patterns including multiple callers; document missing seams. Diff induced failures against pristine code. See red before fixing, then green. If this would be the second patch on the same spot, stop and propose a clean redesign instead.
6. Re-run unminimized case; require symptom gone and test green or gap documented. Remove probes (grep prefix), isolate or discard prototypes. State cause in commit/PR.
