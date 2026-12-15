---
name: better-interface
description: "Review UI accessibility, layout, writing, typography, color and polish together."
---

# Cross-discipline review

Orchestrate only: route the interface to each `better-*` skill, collect their evidence, return one ranked verdict. Rules belong to the owners: `better-accessibility`, `better-layout` (structure), `better-writing` (copy), `better-typography`, `better-colors`, `better-ui` (polish, motion). Never duplicate or override them. Change-scoped review (uncommitted work, branches, pull requests) belongs to `interface-review`.

## Check prerequisites before review

This Xiegent option installs only the orchestrator, not the six owning skills or `interface-review`. Check which are available in the current session before starting. Do not install missing skills on the user's behalf. If no owning skill is available, stop with `Incomplete` and list the unavailable domains; offer a separately scoped review, not a stand-in for the missing owners.

Report on evidence, not taste. Escalation triggers fail whatever the style guide says; a density, radius or voice you merely dislike is not a finding. `Approve` requires that you inspected what you claim.

## Steps

### 1. Resolve the scope

Infer screen, flow, feature or repository from the request and workspace; state it. Cover every domain fully, including empty, loading, error and narrow-width states. If too large to inspect credibly, narrow to one complete flow (the one the request centers on, else the entry path every user passes), state the boundary and what it excluded, and never imply uninspected surfaces were reviewed.

### 2. Send a change to `interface-review`

A request naming a branch, pull request, commit range or uncommitted changes is a change review. If `interface-review` is available, ask the user to invoke it. If it is missing, say change-scoped review cannot run with this bundle; offer ordinary scoped UI review separately and do not claim a change verdict. Never resolve a change scope yourself. When `interface-review` hands a review back, apply everything below; the cap and verdict count `Introduced` and `Regression` findings only, so only `Pre-existing` findings means `Approve`.

### 3. Recon before judgment

Identify framework, styling system, component library, tokens, viewports, preview/test commands. Write every fix in the project's own idiom. Read `CONTRIBUTING.md`, `CODING_STANDARDS.md`, `AGENTS.md`, `CLAUDE.md`, design-system docs, Storybook docs, interface ADRs; name which exist, or that none do. A documented convention settles taste but never excuses a trigger or domain-rule violation; it only changes **where** you report: a guideline or shared token cause is one finding against that source, components as locations.

### 4. Review by domain

Load every owning skill and finish each domain before consolidating, in this order: `better-accessibility`, `better-layout`, `better-writing`, `better-typography`, `better-colors`, `better-ui`. Take each skill's principles, references and verification checks; this file's severity ladder and format replace theirs. If a skill is unavailable, mark the domain `Not reviewed`, name it, continue; never recreate its rules from memory, substitute a neighbour or claim holistic coverage. An issue two skills cover goes to the owner of the underlying rule, with secondary effects in **Why**.

### 5. Require evidence

Every finding cites `path/to/file:line` and shows the current implementation. Runtime-dependent results need both: source alone can't support a visual finding, a screenshot alone can't support a code finding.

### 6. Rank by user impact

- `HIGH`: blocks a task, misleads, hides content or controls, risks data loss, or is a repeated systemic failure.
- `MEDIUM`: meaningfully harms comprehension, efficiency, adaptability or consistency.
- `LOW`: isolated polish, limited task impact.

Within a severity, rank by reach, then by what one fix buys (token or shared-component fix beats one leaf).

**Escalation triggers** (once the owning skill confirms one, it is `HIGH` on sight, even on a minor surface):

- Interactive control with no accessible name.
- Keyboard-reachable control with no visible focus indicator.
- Control or path reachable by pointer but not keyboard.
- Motion or auto-playing content ignoring `prefers-reduced-motion`.
- Content or control clipped, overlapped or unreachable at 320px width or 200% zoom.
- Body or control text whose rendered contrast pair fails its required ratio.
- State or meaning carried by color alone.
- Destructive action with no confirmation, undo or distinct treatment.
- Truncated content with no way to reach the full value.
- Content or control reachable only past a scroll edge or behind a disclosure with no visible cue.
- Error that names no way to recover.
- Semantic color against its meaning (danger hue on a non-destructive action).
- State change carried by motion alone, with nothing left when the animation does not run.

Triggers rank above all else. If more fire than the cap allows, list them first and state how many the cap excluded; a cap never hides a blocker. Triggers set severity, not rules: the owning skill decides if the symptom exists.

### 7. Prefer the cheaper fix

Propose the earliest that works: (1) **Delete** (separator, animation on a high-frequency interaction, ARIA a native element makes redundant, unused ramp); (2) **Use the platform** (native element, control, focus ring); (3) **Reuse** an existing token, spacing step or curve; (4) **Correct the value** using the owning skill's exact value; (5) **Add** token, wrapper, media query, or ARIA only if the platform can't. Code that adds what **Delete** would fix is a finding whose **After** is the deletion.

### 8. Consolidate

One root cause, one finding, all confirmed locations in one row. At most 15 findings; never pad; no findings is valid.

### 9. Verify

Run safe, relevant project checks; inspect the rendered interface when runtime or visual judgment matters; report exact command or interaction and result. A check you can't run is **Not verified**, not a finding.

### 10. Stay read-only

Edit source only when the user also asks you to implement the findings; then keep the report as the change scope and re-run the relevant verification.

## Before you finish

| Mistake | Fix |
| --- | --- |
| Findings section per domain | One table, by severity then reach |
| Rendering claim backed only by source | Inspect rendered state or mark **Not verified** |
| Missing name or focus ring rated `MEDIUM` | Triggers are `HIGH` on sight |
| Coverage row with no file, component or check | Inspect, or `Not reviewed` with reason |
| Domain `Clear` though its skill never loaded | `Not reviewed`, name the skill |
| Same symptom in one row per component | One row against the shared token or component |
| **After** adds wrapper, token or ARIA | Check deletion or the native element first |
| Fix in a library the project doesn't use | Rewrite in the project's idiom |

## Review output format

The format lives in [review-format.md](review-format.md): scope and coverage, the findings table, verification and the verdict. A review is not finished until its findings are reported there.
