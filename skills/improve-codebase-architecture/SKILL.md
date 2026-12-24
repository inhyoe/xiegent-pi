---
name: improve-codebase-architecture
description: "Find deepening opportunities, show an HTML report and explore a chosen refactor."
disable-model-invocation: true
---

# Improve Codebase Architecture

Find architectural friction and propose **deepening opportunities**: refactors that turn shallow modules into deep ones, for testability and AI-navigability.

Read in one batch now: the bundled [codebase-design skill](../codebase-design/SKILL.md), the [HTML scaffold](HTML-REPORT.md) and [visualize](../visualize/SKILL.md); add the [explore brief](../delegation-brief/SKILL.md#research-explore-librarian) when you will delegate step 1. codebase-design gives the vocabulary (**module**, **interface**, **depth**, **seam**, **adapter**, **leverage**, **locality**) and principles (deletion test, interface is the test surface, one adapter = hypothetical seam, two = real). Use those terms in every suggestion; never "component," "service," "API," or "boundary." `GLOSSARY.md` supplies domain names; ADRs in `docs/adr/` record decisions not to re-litigate.

## 1. Explore

Weight recently changed code, since deepening pays off in future changes.

- If the user named a direction (module, subsystem, pain point), use it.
- Otherwise read `git log --oneline` far back to find hot spots; widen the search if changes are scattered.

Read `GLOSSARY.md` and relevant ADRs if present. From the lead session, use a read-only `explore` with the native `task` tool if available, with the explore brief. If delegation is unavailable, inspect the scoped files yourself and say so. Look for:

- Understanding one concept means bouncing between many small modules.
- **Shallow** modules: interface nearly as complex as the implementation.
- Pure functions extracted only for testability, with the real bugs in how they're called (no **locality**).
- Tightly coupled modules leaking across seams.
- Untested code, or code hard to test through its interface.

Run the **deletion test** on suspected shallow modules: deleting should concentrate complexity, not just move it.

## 2. Present an HTML report

Use the self-contained HTML scaffold, with no external requests, and follow visualize: if available, inspect the `html_preview` result before opening with `show_html_page` and report the returned path. If preview or display is unavailable, provide the same findings as a Markdown table and say the HTML was not previewed. Do not change the project in this review.

Each candidate card has: **Files**, **Problem**, **Solution** (plain English), **Benefits** (locality, leverage, test improvements), a side-by-side **Before / After diagram**, and a **Recommendation strength** badge: `Strong`, `Worth exploring`, or `Speculative`. End with a **Top recommendation**: the first candidate to tackle and why.

Name modules by `GLOSSARY.md` domain terms ("the Order intake module," not "the FooBarHandler").

**ADR conflicts**: surface a contradicting candidate only when the friction justifies reopening the ADR, and mark it in the card (_"contradicts ADR-0007, but worth reopening because…"_).

Propose no interfaces yet. Ask the user: "Which of these would you like to explore?"

## 3. Walk through the decision

When the user picks a candidate, work through the constraints, dependencies, module interface, what stays behind the seam, and which tests survive. Resolve what the source already answers; ask one decision at a time with your recommendation when the answer changes the design. Before you change `GLOSSARY.md` or offer an ADR, read the [domain-modeling skill](../domain-modeling/SKILL.md). Propose any repo edits and make them only when requested:

- A deepened module named after a concept missing from `GLOSSARY.md`: add the term (create the file if absent). A fuzzy term sharpened in conversation: update it there.
- The user rejects a candidate for a load-bearing reason: offer _"Want me to record this as an ADR so future architecture reviews don't re-suggest it?"_ Offer only when a future explorer would need the reason; skip ephemeral ("not worth it right now") and self-evident reasons.
- The user wants alternative interfaces: read [DESIGN-IT-TWICE.md](../codebase-design/DESIGN-IT-TWICE.md) and follow it.
