---
name: writing-for-agents
description: "Write or edit skills, AGENTS.md, CLAUDE.md and other agent instructions."
---

Only when you write or change a skill's frontmatter, or split or merge skills, first read [SKILL-MECHANICS.md](SKILL-MECHANICS.md) for invocation and discovery.

- **Pointers.** Lead descriptions and links with a familiar concept, benefit and one trigger per branch. Drop synonyms and self-description. Sharpen missed pointers before inlining. Always-loaded text costs context every turn; linked details cost only the pointer until needed. Leave material unlinked only when a human must decide.
- **Order.** Follow execution order. Keep common actions inline, rules by their steps, definitions with exceptions. Use flat lists for peers and explicit conditional links for branch details.
- **Completion.** Say what to do and give each step an observable, exhaustive end condition (e.g. every changed model accounted for). Review every rule. If work ends early, sharpen the stopping condition; if later steps still distract, reveal them after a real context boundary (handoff or subagent, not inline). Merging can reintroduce the rush.
- **Terms.** Repeat anchors like “red”, not definitions. Define coined terms. Prefer positive targets; pair hard prohibitions with safe actions.
- **Prune.** Keep one source per meaning. Point to stable lookups (config, files, `--help`); retain non-obvious conventions, reasons and traps. Cut stale, irrelevant or default behavior. If unsure, compare with and without the rule on the target model.
