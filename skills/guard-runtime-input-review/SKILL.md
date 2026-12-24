---
name: "guard-runtime-input-review"
disable-model-invocation: true
description: Check shell guards against runtime arguments; plan entry-point regression tests.
---

# Review shell guard runtime inputs
Before changing this project's guard:

1. Find the decision function, callers, tool events, re-entry paths and source-inspection tests. Distinguish raw text, tokens, expanded arguments and stdin.
2. For each rule list allowed and denied cases and justify restrictions on ordinary input. Cover variable options, stdin-based xargs options, line continuations and command substitutions inside arithmetic. Require explicit allowlists for sensitive dynamic arguments, xargs targets and arithmetic execution. Reject values the parser cannot determine.
3. Observe string decisions by calling the decision function from a scratch `node --test` file outside the repository that writes and sends nothing (a reviewer cannot write there: it lists the cases for the lead to run). Observations alone do not prove implementation.
4. Obtain an independent design-review PASS using only the document path, cited files and criteria. No concurrent edits during review. Recheck previous findings and contradictions introduced by fixes only.
5. Show failing then passing tests through the public decision function. Test event handlers and bg_run. If source-inspection tests change, document how existing guarantees are maintained.
6. Run the full suite once. For timing-only failures rerun that file serially once and report. Separate observation, function and entry-point evidence. Finish only when no dynamic allowance is unexplained.
