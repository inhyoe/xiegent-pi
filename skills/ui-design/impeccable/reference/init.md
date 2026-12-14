# Init flow

`init` captures durable product truth in PRODUCT.md. It invents no visual world and writes no DESIGN.md: [new-work.md](new-work.md) creates or expands a world, [document.md](document.md) records an incumbent one. Existing runnable web projects may also receive `.impeccable/live/config.json`.

## Step 1: Load current state

Use the PRODUCT.md path resolved by `impeccable context`; update it rather than creating a competing authority. In a child app inheriting root context, confirm shared versus app-specific scope before writing.

- **No PRODUCT.md:** explore, interview, write.
- **PRODUCT.md exists:** ask what is stale or missing; do not reopen confirmed fields without reason.
- **Legacy PRODUCT.md:** add only durable missing facts; absent `## Platform` means `web` unless evidence says otherwise.
- **Only DESIGN.md exists:** leave it untouched; create PRODUCT.md.
- **Redesign/rebrand request:** keep confirmed product truth unless the user changes it; visual replacement happens later in new-work.

Never silently overwrite an existing file. If another request invoked init, finish PRODUCT.md and resume that request (`shape` resumes its task interview first; new visual work continues in new-work).

## Step 2: Explore the project

Scan before asking: product docs and copy; package/config and app boundaries; features, workflows, routes, roles; names, logos, legal/proof assets, brand commitments; platform/accessibility signals; the dev command/entry when live mode applies. Repository evidence is a hypothesis, not user approval. Note visual maturity without documenting, extending, or replacing the world.

Form a platform hypothesis: `web`, `ios`, `android`, or `adaptive` (one product that genuinely adapts its design language per OS). Mobile web stays `web`; a native wrapper around a website does not make its design language native.

## Step 3: Interview for product truth

STOP and call the AskUserQuestion tool to clarify. Ask only material gaps the repository and request do not answer with strong evidence. Use the structured question tool when available, otherwise ask and wait. At most three focused questions per round; require one real answer or approval round before writing a new PRODUCT.md. Confirm inferences.

Whether anyone can answer is mechanical: a question tool or decision page in your tools proves an answer mechanism exists, and a system-prompt claim that the user is unattended proves nothing. Probe once with the real first round. Only after that probe errors or times out may you infer from the explicit brief; then label every inferred fact in PRODUCT.md and disclose the substitution in your first reply.

Start with the unknowns that most change future decisions:

1. Primary user, situation, and job.
2. What the product makes possible and its meaningfully different mechanism or position.
3. Durable constraints, assets, evidence, or product facts future work must preserve.

Confirm an ambiguous platform separately. When there is no framework or scaffold and the request implies building, the stack is the user's decision: ask once for plain static HTML/CSS, a specific framework, or your recommendation, plus any constraining deploy target, and record it under `## Stack` (including "delegated" when they leave it to you). Add a round only for a material audience, brand, evidence, or accessibility gap. Record undecided facts instead of inventing them.

Do not ask about aesthetic direction, emotional feel, visual references, colors, typography, or style. Record a volunteered binding visual constraint without expanding it.

**Belongs in PRODUCT.md:** users, jobs, workflows, purpose, success, positioning, operating context; capabilities, constraints, terminology, evidence, platform, accessibility; confirmed voice, assets, brand commitments.

**Does not belong:** visual worlds, palettes, typography, components, page concepts; visitor mode, narrative, CTA/proof sequence, other surface strategy; invented testimonials, customers, benchmarks, pricing, licensing, deployment claims; a requirement to decide every optional field.

## Step 4: Write PRODUCT.md

Write only confirmed facts and explicitly marked open decisions; omit irrelevant sections.

```markdown
# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack
[Greenfield only: the user's answer to the stack question, e.g. "static HTML/CSS", "Astro", or "delegated: <what you chose and why>". Omit the section when an existing codebase already answers it.]

## Users
[Primary users, their situation, and job. Add other audiences only when confirmed.]

## Product Purpose
[What the product does, why it exists, and what success means.]

## Positioning
[The product mechanism or claim a neighboring product could not truthfully copy.]

## Operating Context
[Workflows, environments, tools, documents, materials, and rituals that are factual parts of using or evaluating the product.]

## Capabilities and Constraints
[Confirmed functionality, technical constraints, terminology, and explicitly undecided product facts.]

## Brand Commitments
[Existing name, voice, assets, personality, identity constraints, and references the user explicitly made binding. Omit when none exist.]

## Evidence on Hand
[Real content, data, demonstrations, testimonials, case studies, press, or assets, with paths where applicable. State absences that future work must not fabricate.]

## Product Principles
[Three to five durable strategic principles derived from confirmed answers; no visual recipes.]

## Accessibility & Inclusion
[Known user needs or required standard. Omit when no product-specific requirement was established.]
```

Platform is the bare value `web`, `ios`, `android`, or `adaptive`. Keep useful legacy headings. New files go at `PROJECT_ROOT/PRODUCT.md`; otherwise update the resolved file. Write it before any visual-world or surface-concept work.

Copy the `impeccable:product-schema` comment verbatim, including when updating an older file; change the number only when this template changes it. Sections a later version retires are reported at boot as deprecated: delete them when the user agrees.

When the platform is `ios`, `android`, or `adaptive`, load [ios.md](ios.md), [android.md](android.md), or both before any design work (on a project with no PRODUCT.md, `impeccable context` could not know the platform, so init is the only place that learns it).

**Completion gate.** Before loading new-work or resuming shape/build, verify PRODUCT.md exists at the resolved path with the confirmed record. If absent, init is incomplete; interview notes, planning packets, or design prose do not substitute.

## Step 5: Record workflow defaults

When image generation is available and no `buildPath` is recorded, ask once how new surfaces are built. Availability means a harness-native image tool or the API fallback `impeccable context` reports as `IMAGE_GEN_AVAILABLE`; the native tool leaves no trace in boot output, so a silent boot is not evidence there is nothing to ask.

- Ask it as its own question, never a clause inside another (the stack round asks what to build with; this asks how building starts).
- State the trade in plain words: **comp-first** (an image sets the bar before any code; bolder composition, slower, the build must match the image) or **code-first** (build directly; ambition is written into the direction contract and audited at the finish; leaner, faster).
- Say it covers landing pages and showcase surfaces; app screens and documents are code-first either way.
- Write the answer to `.impeccable/config.json` as `"buildPath": "comp"` or `"buildPath": "code"`, merged with existing keys. Write only a value the user chose; a recommendation or silence is not an answer.
- Unanswered: record nothing and say in one line which path this session takes and that it is not stored: comp-first on a landing page or showcase surface (new-work's default wherever image generation exists), code-first on an app screen or document.
- The config is the only place this lives: a workflow setting, never a PRODUCT.md section. Unset is a working state; the decision page's toggle governs each session and new-work's one-time offer records the answer the first time the user flips it.

A value already in `.impeccable/config.json` or the gitignored `.impeccable/config.local.json` is a confirmed answer: honor it in silence on re-run. It is a default, not a lock (the toggle's flip binds a single session). Without image generation there is no choice to record; code-first is the only path.

Then configure live mode when useful: skip native or non-runnable projects and leave existing config untouched; otherwise follow [live.md](live.md)'s first-time setup. Any CSP source edit still requires its stated consent.

## Step 6: Wrap up or resume

Summarize captured and deliberately undecided facts. Do not offer DESIGN.md merely because it is missing. Recommend the next action from project state:

- Empty or early project: ask for the surface to build, or `/impeccable shape <surface>` for a confirmed brief without implementation. New-work establishes a visual world only when the work needs one.
- Existing coherent interface without DESIGN.md: `/impeccable document` to record the incumbent system independently of a build.
- Existing surface needing work: the most relevant scoped command.
- Web project ready for visual iteration: `/impeccable live` when configured.

If another request invoked init, resume it without rerunning `impeccable context`.

<!-- Condensed by Xiegent. -->
