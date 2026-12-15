---
name: diagnosing-bugs
description: "Reproduce and diagnose bugs, failures, exceptions and performance regressions."
---

# Diagnosing Bugs
Check local ADRs and `GLOSSARY.md`; justify skips. Keep credentials in environment variables. Before sharing commands, artifacts or results, replace secrets with `<REDACTED>`. Quote only relevant sanitized lines; ask if insufficient.

1. **Loop before hypotheses.** Run and show one redacted command and output. Detect the exact symptom unattended in seconds with a stable verdict or high measured repro rate. Try in order: boundary test, dev HTTP request, CLI vs good snapshot, browser assertion, isolated trace replay, minimal service with fake dependencies, property loop, bisection, identical-input old/new diff. Manual last resort: `scripts/hitl-loop.template.sh`. Pin time, RNG, files and network. Repeat flakes under timing or parallel stress; record rate. No loop? Stop, list attempts and request access, redacted capture or permission for temporary production instrumentation.
2. **Minimise.** Repeat and record the exact error, output or timing; reject unrelated failures. Remove one input, caller, setting, datum or step per run until all are necessary.
3. **Predict.** Show 3–5 ranked falsifiable hypotheses (change Y to remove or worsen symptom X); proceed without waiting.
4. **Instrument.** Test one variable and prediction at a time. Prefer debugger/REPL, then targeted boundary logs with a unique prefix. Baseline slowdowns and bisect before fixing.
5. **Regress.** Test the minimal repro through actual call patterns, including multiple callers. Document a missing boundary rather than fake it. For induced failures, first diff the mutation against a pristine copy. See red before fixing, then green.
6. **Clean up.** Re-run the unminimized scenario; require symptom gone and regression green or gap documented. Remove probes (grep prefix), discard or isolate prototypes. State confirmed cause in commit/PR.
