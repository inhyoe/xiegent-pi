# Shape

Discover what should be made and how it should work, then return a confirmed design brief without code.

## Phase 1: Discovery interview

No code and no visual direction yet. When the app cannot run, inspect committed visual-regression goldens or screenshot fixtures against current code/tokens before planning.

**Cadence:** use `ask_user` when available, otherwise ask and stop. Two or three related questions per round, then wait; one round by default, a second only when answers expose a material gap. No questionnaire dumps, repeated settled facts, or menus for obvious facts: assert the likely reading and invite correction. A sparse prompt needs at least one answer round; a precise prompt may need only a compact confirmation.

**Round 1: purpose, people, outcome** (the two or three questions that most change the result):
- What is this surface or feature for, and what problem must it solve?
- Who reaches it, in what situation and state of mind?
- What must they understand or do; what is success?
- What is uniquely true here that a neighboring product or generic template couldn't claim?

**Round 2: material, behavior, boundaries** (only for material unresolved decisions):
- What real content, evidence, data, and assets must it carry; what are realistic minimum, typical, and maximum ranges?
- Which states and transitions matter: first-run, empty, loading, error, success, permissions, overflow, expert use?
- What fidelity, breadth, interactivity: exploration, production-ready screen, full flow, broader surface?
- What must stay untouched; what would feel wrong even if polished?
- Which platform, framework, performance, accessibility, localization, or delivery constraints bind?

Never ask for CSS values or canned aesthetic lanes; new-work owns visual-world and concept choices.

## Phase 2: Resolve the design direction

For new surfaces, brand expansion, or replacement, follow [new-work.md](new-work.md) through visual authority, any world workshop, and concept choice; reuse discovery and return before its contract, persistence, or implementation. Inside an established world, use its concept process only when composition or interaction is still materially open.

## Phase 3: Write the brief

The smallest useful brief:
1. **Job and audience:** who arrives, context, need, visitor mode.
2. **Outcome and proof:** primary task/action, success, real evidence, product-specific truth.
3. **Selected direction:** visual authority, structural/interaction thesis, sequence, focal moment, implementation consequence.
4. **Scope and boundaries:** fidelity, breadth, interactivity, named target, what stays untouched, anti-goals.
5. **States and ranges:** realistic content/data ranges and material states.
6. **Interaction and layout:** hierarchy, topology, responsiveness, affordances, feedback, transitions; intent, not CSS.
7. **Constraints and open decisions:** platform, delivery, accessibility, localization, reusable components, choices a builder must not invent.

Settled tasks: three to five bullets; full structure only for ambiguous, multi-screen, or standalone planning.

## Confirm and stop

Present the brief for explicit confirmation or one correction round, then stop: shape never writes code or a direction contract. With no human or structured answer mechanism, mark assumptions plainly, return the brief, and stop.

<!-- Condensed by Xiegent. -->
