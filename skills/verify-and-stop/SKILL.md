---
name: verify-and-stop
disable-model-invocation: true
description: "Verify existing work against acceptance criteria, including focused gates and completion checks. No scope expansion."
---

# Verify and stop
Map each condition to the least sufficient proof. Reuse current evidence for the same state. Before a non-trivial check, write the result you expect in one line; a mismatch is a finding. Run focused checks before wider gates; distinguish pass, fail, unavailable and blocked. Fix only if requested. Stop once proven, without extra tests or polish. Report only commands, results, unresolved risks, the choices or assumptions you made for the user, and one blind spot the passing checks do not reach.
