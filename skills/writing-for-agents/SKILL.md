---
name: writing-for-agents
description: "Write or edit skills, AGENTS.md, CLAUDE.md and other agent instructions."
---

Write for repeatable behavior, whether a skill, instruction file or linked reference. For skills, read [SKILL-MECHANICS.md](SKILL-MECHANICS.md) first.

## Context pointers
A description or link decides whether the agent reaches its target. Lead with a recognizable concept, say what the target provides and give one trigger per distinct branch. Remove synonyms and self-description. If a required reference is missed, sharpen its pointer before inlining it.

## The two loads
Always-loaded text costs context every turn. Material behind a pointer costs only the pointer until needed. Material without a pointer makes the human remember it exists. Spend that cognitive load only where human judgment matters.

## Information hierarchy
- Keep actions in execution order. Keep shared rules near their steps; group each definition, caveat and exception together.
- A flat list works for equally important reference rules. For branching workflows, keep common actions inline and link branch-specific material with an explicit condition. Too little disclosure buries the steps; too much hides essentials.
- Even unique material can sprawl. Split by branch or sequence rather than scattering related details.

## Steps and completion criteria
End each step with an observable, exhaustive condition: “every modified model accounted for” rather than “understood.” State the work required, not just its output. The same applies to a flat review: check every rule.

## When to split
Sharpen a vague stopping condition before splitting. If visible later steps still cause premature completion, reveal them after a real context boundary (handoff or subagent, not an inline call). Merging sequences can reintroduce the rush. For invocation-based splits see [SKILL-MECHANICS.md](SKILL-MECHANICS.md).

## Leading words
Use familiar concepts such as “tracer bullet” or “red” to carry shared meaning in prompts, descriptions and steps. Repeat an anchor, not a definition. Define coined terms. Prefer a positive target; reserve prohibitions for hard boundaries and pair them with the safe action.

## Pruning
Keep one authoritative home per meaning. Point to cheap, stable lookups (config, files, `--help`) rather than caching them. Preserve conventions, reasons and traps not inferable there. Remove stale material, irrelevant branches and statements that don't change default behavior. When unsure, compare behavior with and without the instruction on the relevant model.
