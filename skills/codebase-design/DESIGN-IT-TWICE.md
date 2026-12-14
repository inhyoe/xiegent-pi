# Design It Twice

For alternative interfaces to a chosen deepening candidate (Ousterhout: the first idea is rarely the best). Vocabulary: [SKILL.md](SKILL.md).

## Process

1. **Frame.** Write the user a problem-space note: the constraints a new interface must meet, its dependencies and their category ([DEEPENING.md](DEEPENING.md)), and a rough code sketch that makes the constraints concrete (not a proposal). Show it, then go straight to step 2 so the user reads while sub-agents work.
2. **Spawn 3+ sub-agents in parallel**, each designing a **radically different** interface. Give each its own technical brief (file paths, coupling, dependency category, what sits behind the seam) with the [SKILL.md](SKILL.md) and GLOSSARY.md vocabulary, plus one constraint:
   - Agent 1: "Minimize the interface: aim for 1–3 entry points max. Maximise leverage per entry point."
   - Agent 2: "Maximise flexibility: support many use cases and extension."
   - Agent 3: "Optimise for the most common caller: make the default case trivial."
   - Agent 4 (if applicable): "Design around ports & adapters for cross-seam dependencies."

   Each returns: (1) interface (types, methods, params, invariants, ordering, error modes), (2) caller usage example, (3) what the implementation hides behind the seam, (4) dependency strategy and adapters, (5) trade-offs: where leverage is high and where thin.
3. **Compare.** Present the designs one at a time, then contrast them in prose on **depth**, **locality**, and **seam placement**. Finish with your own recommendation, or a hybrid when parts combine well. Be opinionated.
