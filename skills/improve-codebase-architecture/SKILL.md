---
name: improve-codebase-architecture
description: "Find deepening opportunities, show an HTML report and explore a chosen refactor."
disable-model-invocation: true
---

# Improve Codebase Architecture

Find architectural friction and propose **deepening opportunities**: refactors that turn shallow modules into deep ones, for testability and AI-navigability.

Call the Skill tool with "codebase-design" for the vocabulary (**module**, **interface**, **depth**, **seam**, **adapter**, **leverage**, **locality**) and principles (deletion test, interface is the test surface, one adapter = hypothetical seam, two = real). Use those terms in every suggestion; never "component," "service," "API," or "boundary." `GLOSSARY.md` supplies domain names; ADRs in `docs/adr/` record decisions not to re-litigate.

## 1. Explore

Weight recently changed code, since deepening pays off in future changes.

- If the user named a direction (module, subsystem, pain point), use it.
- Otherwise read `git log --oneline` far back to find hot spots; widen the search if changes are scattered.

Read `GLOSSARY.md` and ADRs in the area. Then spawn a sub-agent to walk the codebase organically and note friction:

- Understanding one concept means bouncing between many small modules.
- **Shallow** modules: interface nearly as complex as the implementation.
- Pure functions extracted only for testability, with the real bugs in how they're called (no **locality**).
- Tightly coupled modules leaking across seams.
- Untested code, or code hard to test through its interface.

Run the **deletion test** on suspected shallow modules: deleting should concentrate complexity, not just move it.

## 2. Present an HTML report

Write one self-contained file to `<tmpdir>/architecture-review-<timestamp>.html` (`$TMPDIR`, else `/tmp`, or `%TEMP%` on Windows) so nothing lands in the repo. Open it (`xdg-open` on Linux, `open` on macOS, `start` on Windows) and tell the user the absolute path. Layout, diagrams, and styling: [HTML-REPORT.md](HTML-REPORT.md).

Each candidate card has: **Files**, **Problem**, **Solution** (plain English), **Benefits** (locality, leverage, test improvements), a side-by-side **Before / After diagram**, and a **Recommendation strength** badge: `Strong`, `Worth exploring`, or `Speculative`. End with a **Top recommendation**: the first candidate to tackle and why.

Use `GLOSSARY.md` terms for the domain and `/codebase-design` terms for the architecture ("the Order intake module," not "the FooBarHandler").

**ADR conflicts**: surface a contradicting candidate only when the friction justifies reopening the ADR, and mark it in the card (_"contradicts ADR-0007, but worth reopening because…"_).

Propose no interfaces yet. Ask the user: "Which of these would you like to explore?"

## 3. Grilling loop

When the user picks one, call the Skill tool with "grilling" to walk the decision tree: constraints, dependencies, the deepened module's shape, what sits behind the seam, which tests survive. Call the Skill tool with "domain-modeling" to keep the model current as decisions land:

- A deepened module named after a concept missing from `GLOSSARY.md`: add the term (create the file if absent). A fuzzy term sharpened in conversation: update it there.
- The user rejects a candidate for a load-bearing reason: offer _"Want me to record this as an ADR so future architecture reviews don't re-suggest it?"_ Offer only when a future explorer would need the reason; skip ephemeral ("not worth it right now") and self-evident reasons.
- The user wants alternative interfaces: call the Skill tool with "codebase-design" and use its design-it-twice pattern.
