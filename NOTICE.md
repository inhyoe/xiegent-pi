# Third-party material

| File | Source | License |
|---|---|---|
| `extensions/xiegent-task/index.ts` (design), `extensions/xiegent-task/agents/explore.md`, `extensions/xiegent-task/agents/librarian.md` | [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent), rewritten | SUL-1.0 |
| `skills/visualize/SKILL.md`, `extensions/xiegent-ux/visual/` (tool design: no network, theme variables, preview before show) | [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) `packages/omo-senpi/skills/visualize/SKILL.md` @ 5ec6592, adapted; senpi `html-render` read for the design only, no code copied | SUL-1.0 |
| `extensions/xiegent-task/index.ts`, `extensions/xiegent-task/render.ts` (`formatToolCall`) | pi `examples/extensions/subagent` | MIT |
| `extensions/xiegent-task/worktree.ts` | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) `delegation.worktree_isolation`, ported | MIT (the upstream repository's license; its copyright line is not copied here) |
| `extensions/xiegent-task/agents/designer.md`, `extensions/xiegent-task/agents/frontend.md` (restraint and quality-floor rules) | [anthropics/skills](https://github.com/anthropics/skills) `skills/frontend-design/SKILL.md` @ 41bbe19, adapted | Apache-2.0 |
| `extensions/shared/redact.ts` (patterns; `extensions/xiegent-review/redact/index.ts` re-exports them) | pi-warden `src/redact.ts`, Copyright (c) 2026 Ryan Gapac | MIT |
| `config/APPEND_SYSTEM.md` | [ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd) `skills/i-have-adhd/SKILL.md` @ 723af7d, adapted: condensed output guidance | MIT |
| `skills/clarify/SKILL.md` (brainstorming, HARD-GATE ideas) | [obra/superpowers](https://github.com/obra/superpowers), adapted | MIT |
| `skills/clarify/SKILL.md` (specify→plan→tasks flow) | [github/spec-kit](https://github.com/github/spec-kit), adapted | MIT |
| `skills/clarify/SKILL.md` (explore→propose→apply→archive, SHALL/WHEN-THEN spec format) | [Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec), adapted | MIT |
| `extensions/xiegent-task/agents/reviewer.md` (`<spec_review>`: paraphrase first, open decisions; plan check 6), `docs/prompt-standards.md` §7, spec-review steps in `skills/dev-team/SKILL.md` and `skills/clarify/SKILL.md` | [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model) `agents/comprehension.md`, `agents/implementation_readiness.md`, `skills/egm-review/SKILL.md` @ e9e1f06, adapted (rewritten; the two paraphrase headings are kept verbatim) | Apache-2.0 |
| `extensions/xiegent-task/agents/backend.md`, `extensions/xiegent-task/agents/frontend.md` (`## Smallest complete change`), `extensions/xiegent-task/agents/devops.md` (`<smallest_complete_change>`), `extensions/xiegent-task/agents/reviewer.md` (`<change_review>` boundary rule) | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) `AGENTS.md` @ `7801d061243d7b753bad0e0b3c057cd250b11755` (v5.3.3), adapted; `skills/ponytail-review/SKILL.md` @ `4b36f09c2754e7663f93afe1ee8b79b684e59356` (v5.4.0), one rule; Copyright (c) 2026 DietrichGebert | MIT (full text below) |
| `skills/caveman-explore/SKILL.md` | [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman) `skills/caveman-explore` @ `95227c7c981aa64e97c2398cb3d704e2612fe4b7`, adapted: condensed guidance; Caveman, Copyright 2026 Julius Brussee | Apache-2.0 (`skills/caveman-explore/LICENSE.md`) |
| `skills/source-driven-development/SKILL.md` | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) @ `702dac3bb2282d8c88c003acb15070e21331cd08`, adapted: condensed guidance; Copyright (c) 2025 Addy Osmani | MIT (`skills/source-driven-development/LICENSE.md`) |
| `skills/doubt-driven-development/` | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) `skills/doubt-driven-development` @ `57d90c8b288b6d87787e6451f24af6e095ef4488`, adapted: condensed guidance, orchestration reference merged into SKILL.md; Copyright (c) 2025 Addy Osmani | MIT (`skills/doubt-driven-development/LICENSE.md`) |
| `skills/accessibility/` | [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills) `skills/accessibility` @ `afa8da942115f2961fdbfa80807ea0b232ff6c00`, adapted: condensed guidance; Copyright (c) 2026 Addy Osmani | MIT (`skills/accessibility/LICENSE.md`) |
| `skills/tdd/`, `skills/diagnosing-bugs/`, `skills/writing-for-agents/`, `skills/pr/`, `skills/prototype/` | [mattpocock/skills](https://github.com/mattpocock/skills) @ `688f28b1fffc493a91d0d92f4a41ec1a8a853194`, adapted: condensed guidance (`agents/openai.yaml` omitted; each folder has `research.md` with the source); `skills/pr/CREDITS.md` credits Dex Horthy's [humanlayer](https://github.com/humanlayer/humanlayer) `show-me` skill for part of the Summary section; Copyright (c) 2026 Matt Pocock | MIT (full text below) |
| `skills/domain-modeling/`, `skills/wayfinder/` | [mattpocock/skills](https://github.com/mattpocock/skills) `skills/engineering/domain-modeling` and `skills/engineering/wayfinder` @ `688f28b1fffc493a91d0d92f4a41ec1a8a853194`, adapted (unreferenced `agents/openai.yaml` omitted); Copyright (c) 2026 Matt Pocock | MIT (full text below) |
| `skills/codebase-design/` | [mattpocock/skills](https://github.com/mattpocock/skills) `skills/engineering/codebase-design` @ `688f28b1fffc493a91d0d92f4a41ec1a8a853194`, adapted: condensed guidance; Copyright (c) 2026 Matt Pocock | MIT (`skills/codebase-design/LICENSE`) |
| `skills/improve-codebase-architecture/` | [mattpocock/skills](https://github.com/mattpocock/skills) `skills/engineering/improve-codebase-architecture` @ `688f28b1fffc493a91d0d92f4a41ec1a8a853194`, adapted: condensed guidance; Copyright (c) 2026 Matt Pocock | MIT (`skills/improve-codebase-architecture/LICENSE`) |
| `skills/ui-design/better-interface/` | [jakubkrehel/skills](https://github.com/jakubkrehel/skills) `skills/better-interface` @ `2c72762dbc0c87b787ee4ec3e8c9de2579e57c5a`, adapted: condensed guidance; Copyright (c) 2026 Jakub Krehel | MIT (`skills/ui-design/better-interface/LICENSE`) |
| `skills/ui-design/emil-design-eng/` | [emilkowalski/skills](https://github.com/emilkowalski/skills) `skills/emil-design-eng` @ `82d613b20ae1ef6e8c1951232d8f8edabf784f95`, adapted: split and condensed SKILL.md and reference.md; Copyright (c) 2026 Emil Kowalski | MIT (`skills/ui-design/emil-design-eng/LICENSE`) |
| `skills/ui-design/frontend-design/` | [anthropics/skills](https://github.com/anthropics/skills) `skills/frontend-design` @ `41bbe19d1a1a7eaab5e7bb9050a417e5c6cffc8f`, adapted: condensed guidance | Apache-2.0 (`skills/ui-design/frontend-design/LICENSE.txt`) |
| `skills/ui-design/impeccable/` | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) tag `skill-v4.13.20` @ `d2467a4db581015a38ace64c73ed188ce4e1fd00` (`version: 4.13.20`, `scripts/VERSION`: `0.1.55`), adapted: condensed guidance and normalized line breaks in `scripts/data/font-index.json` (data unchanged); Copyright 2025 Paul Bakaus | Apache-2.0 (`skills/ui-design/impeccable/LICENSE`) |

SUL-1.0 limits redistribution to free, non-commercial use. SUL-1.0 parts stay under SUL-1.0; the Apache License 2.0 in LICENSE does not relicense them.

## DietrichGebert/ponytail

Source: https://github.com/DietrichGebert/ponytail

```text
MIT License

Copyright (c) 2026 DietrichGebert

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## mattpocock/skills

Source: https://github.com/mattpocock/skills

```text
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
