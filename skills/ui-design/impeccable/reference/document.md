Generate a `DESIGN.md` at the project root that captures the current visual design system, so AI agents generating new screens stay on-brand.

DESIGN.md follows the [official DESIGN.md format spec](https://raw.githubusercontent.com/google-labs-code/design.md/main/docs/spec.md): optional YAML frontmatter with machine-readable design tokens, then up to eight markdown sections in fixed order. **Tokens are normative; prose says how to apply them.** Omit irrelevant sections, keep present ones in order, and use the canonical headings so the file stays portable across DESIGN.md-aware tools.

## The frontmatter: token schema

The YAML frontmatter is what Stitch's linter validates and what the live panel renders tiles from. Every entry must be a token the project actually uses.

```yaml
---
name: <project title>
description: <one-line tagline>
colors:
  primary: "#b8422e"
  neutral-bg: "#faf7f2"
  # ...one entry per extracted color; key = descriptive slug
typography:
  display:
    fontFamily: "Cormorant Garamond, Georgia, serif"
    fontSize: "clamp(2.5rem, 7vw, 4.5rem)"
    fontWeight: 300
    lineHeight: 1
    letterSpacing: "normal"
  body:
    # ...
rounded:
  sm: "4px"
  md: "8px"
spacing:
  sm: "8px"
  md: "16px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.neutral-bg}"
    rounded: "{rounded.sm}"
    padding: "16px 48px"
  button-primary-hover:
    backgroundColor: "{colors.primary-deep}"
---
```

- **Token refs** use `{path.to.token}` (`{colors.primary}`, `{rounded.md}`). Components may reference primitives; primitives may not reference each other.
- **Colors** accept any valid CSS color string. Hex is the portable default, but keep an incumbent `rgb()`, `hsl()`, `oklch()`, wide-gamut, or mixed value when it is the project's normative source; never split the source of truth without explicit reason.
- **Component sub-tokens** are limited to 8 props: `backgroundColor`, `textColor`, `typography`, `rounded`, `padding`, `size`, `height`, `width`. Shadows, motion, focus rings, backdrop-filter belong in the sidecar (Step 4b).
- **Scale keys** are open-ended: use the project's own names (`oxblood-deep`, `surface-container-low`); do not rename to Material defaults.
- **Variants** are naming convention: sibling keys `button-primary` / `button-primary-hover` / `button-primary-active`.
- No top-level groups outside `colors`, `typography`, `rounded`, `spacing`, `components` (Stitch's schema rejects `motion:`, `breakpoints:`, `shadows:`); those go in the sidecar's `extensions`.

## The markdown body: eight sections (canonical order)

1. `## Overview`
2. `## Colors`
3. `## Typography`
4. `## Layout`
5. `## Elevation & Depth`
6. `## Shapes`
7. `## Components`
8. `## Do's and Don'ts`

Responsive layout goes in Layout, depth in Elevation & Depth, radius and form language in Shapes, per-component behavior in Components, motion with the world or component it affects. Never rename a section ("Colors", not "Color Palette & Roles"): tooling parses exact headers. Unknown sections are preserved, but new guidance uses the canonical structure when it fits.

## When to run

- New-work found a coherent incumbent visual system but no `DESIGN.md`.
- The first implementation of a new world is complete and its provisional decisions need carbonizing.
- An existing `DESIGN.md` is stale (the design drifted).
- Before a large redesign, to capture the current state.

If a `DESIGN.md` exists, never silently overwrite it: show it first, then STOP and call the AskUserQuestion tool. The choice is refresh, overwrite, or merge.

## Two paths

- **Scan mode** (default): the project has design tokens, components, or rendered output. Extract, then confirm descriptive language.
- **Seed mode**: pre-implementation. Ensure PRODUCT.md exists, reuse new-work's visual-world workshop, write its directional DESIGN.md seed; re-run in scan mode once there is code.

Decide by scanning first (Scan Step 1). If it finds no tokens, no component files, and no rendered site, offer seed mode; do not switch silently. `/impeccable document --seed` requests new-work's world workshop but does not authorize replacing coherent code: with an incumbent system, offer scan mode or route an explicit identity-replacement request through new-work.

## Scan mode (auto-extract, then confirm descriptive language)

### Step 1: Find the design assets

Search in priority order:

1. **CSS custom properties**: grep for `--color-`, `--font-`, `--spacing-`, `--radius-`, `--shadow-`, `--ease-`, `--duration-` in CSS (usually `src/styles/`, `public/css/`, `app/globals.css`). Record name, value, file.
2. **Tailwind config**: `tailwind.config.{js,ts,mjs}`, read `theme.extend` for colors, fontFamily, spacing, borderRadius, boxShadow.
3. **CSS-in-JS themes**: styled-components, emotion, vanilla-extract, stitches (`theme.ts`, `tokens.ts`).
4. **Token files**: `tokens.json`, `design-tokens.json`, Style Dictionary output, W3C token community group format.
5. **Component library**: main button, card, input, navigation, dialog; variant APIs and default styles.
6. **Global stylesheet**: base typography and color assignments.
7. **Rendered output**: if browser automation is available, load the live site and sample computed styles (body, h1, a, button, .card) to catch what tokens miss.

### Step 2: Auto-extract

Build a structured draft per token class:

- **Colors**: group Primary / Secondary / Tertiary / Neutral (Material-derived roles Stitch uses). One accent means Primary + Neutral; omit Secondary and Tertiary rather than inventing them.
- **Typography**: map observed sizes and weights to display / headline / title / body / label; note font stacks and scale ratio.
- **Elevation**: catalogue the shadow vocabulary. A flat, tonal-layering project is a valid answer; state it explicitly.
- **Components**: for each common component (button, card, input, chip, list item, tooltip, nav) extract radius, color assignment, hover/focus treatment, internal padding.
- **Layout + spacing**: grid, container, breakpoint, rhythm, density.
- **Shapes**: radius, corner, border, clipping, recurring form behavior.

### Step 2b: Stage the frontmatter

Draft the YAML frontmatter now (written at the top of DESIGN.md in Step 4).

- **Colors**: one entry per extracted color; key = descriptive slug (`oxblood-deep`, `editorial-magenta`, not `blue-800`); value in the project's canonical format (OKLCH or hex). One format only; do not redefine a token in prose.
- **Typography**: one entry per role (`display`, `headline`, `title`, `body`, `label`) with only real props (`fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, `letterSpacing`, `fontFeature`, `fontVariation`).
- **Rounded / Spacing**: only the steps the project uses, under its own scale names.
- **Components**: one entry per variant (`button-primary`, `button-primary-hover`, `button-ghost`), referencing primitives via `{colors.X}`, `{rounded.Y}`. Properties outside the 8-prop set go in the sidecar.

Skip what the project lacks; empty keys and fabricated tokens pollute the spec.

### Step 3: Ask the user for qualitative language

Ask in two structured rounds of at most three questions each (or the harness's lower limit), waiting between rounds:

- **Creative North Star**: one named metaphor for the system ("The Editorial Sanctuary", "The Golden State Curator", "The Lab Notebook"); offer 2-3 options honoring PRODUCT.md's brand personality.
- **Overview voice**: mood adjectives, aesthetic philosophy in 2-3 sentences, any confirmed visual anti-reference.
- **Color character**: descriptive names ("Deep Muted Teal-Navy", not "blue-800"); 2-3 options per key color from hue/saturation.
- **Elevation philosophy**: flat / layered / lifted; if shadows exist, ambient or structural.
- **Component philosophy**: the feel of buttons, cards, inputs in one phrase ("tactile and confident" vs. "refined and restrained").

Carry a PRODUCT.md line only when it is a durable brand commitment that constrains the visual system; page strategy and surface concepts do not belong.

### Step 4: Write DESIGN.md

Open with the frontmatter staged in Step 2b, then the body in this structure:

```markdown
---
name: [Project Title]
description: [one-line tagline]
colors:
  # ... staged frontmatter from Step 2b
---

# Design System: [Project Title]

## Overview

**Creative North Star: "[Named metaphor in quotes]"**

[2-3 paragraph holistic description: personality, density, and aesthetic philosophy. Start from the North Star and work outward. State only confirmed visual rejections. End with a short **Key Characteristics:** bullet list.]

## Colors

[Describe the palette character in one sentence.]

### Primary
- **[Descriptive Name]** (#HEX / oklch(...)): [Where and why this color is used. Be specific about context, not just role.]

### Secondary (optional; omit if the project has only one accent)
- **[Descriptive Name]** (#HEX): [Role.]

### Tertiary (optional)
- **[Descriptive Name]** (#HEX): [Role.]

### Neutral
- **[Descriptive Name]** (#HEX): [Text / background / border / divider role.]
- [...]

### Named Rules (optional, powerful)
**The [Rule Name] Rule.** [Short, forceful prohibition or doctrine, e.g. "The One Voice Rule. The primary accent is used on ≤10% of any given screen. Its rarity is the point."]

## Typography

**Display Font:** [Family] (with [fallback])
**Body Font:** [Family] (with [fallback])
**Label/Mono Font:** [Family, if distinct]

**Character:** [1-2 sentence personality description of the pairing.]

### Hierarchy
- **Display** ([weight], [size/clamp], [line-height]): [Purpose; where it appears.]
- **Headline** ([weight], [size], [line-height]): [Purpose.]
- **Title** ([weight], [size], [line-height]): [Purpose.]
- **Body** ([weight], [size], [line-height]): [Purpose. Include max line length like 65–75ch if relevant.]
- **Label** ([weight], [size], [letter-spacing], [case if uppercase]): [Purpose.]

### Named Rules (optional)
**The [Rule Name] Rule.** [Short doctrine about type use.]

## Layout

[Describe the grid or spatial model, container behavior, density, responsive changes, and the spacing rhythm. Include exact values only when observed.]

## Elevation & Depth

[One paragraph: does this system use shadows, tonal layering, or a hybrid? If "no shadows", say so explicitly and describe how depth is conveyed instead.]

### Shadow Vocabulary (if applicable)
- **[Role name]** (`box-shadow: [exact value]`): [When to use it.]
- [...]

### Named Rules (optional)
**The [Rule Name] Rule.** [e.g. "The Flat-By-Default Rule. Surfaces are flat at rest. Shadows appear only as a response to state (hover, elevation, focus)."]

## Shapes

[Describe the form language: corner/radius strategy, borders, clipping, and any recurring silhouette or geometry.]

## Components

For each component, lead with a short character line, then specify shape, color assignment, states, and any distinctive behavior.

### Buttons
- **Shape:** [radius described, exact value in parens]
- **Primary:** [color assignment + padding, in semantic + exact terms]
- **Hover / Focus:** [transitions, treatments]
- **Secondary / Ghost / Tertiary (if applicable):** [brief description]

### Chips (if used)
- **Style:** [background, text color, border treatment]
- **State:** [selected / unselected, filter / action variants]

### Cards / Containers
- **Corner Style:** [radius]
- **Background:** [colors used]
- **Shadow Strategy:** [reference Elevation section]
- **Border:** [if any]
- **Internal Padding:** [scale]

### Inputs / Fields
- **Style:** [stroke, background, radius]
- **Focus:** [treatment, e.g. glow, border shift, etc.]
- **Error / Disabled:** [if applicable]

### Navigation
- **Style, typography, default/hover/active states, mobile treatment.**

### [Signature Component] (optional; if the project has a distinctive custom component worth documenting)
[Description.]

## Do's and Don'ts

Concrete visual guardrails grounded in the incumbent implementation or the user's chosen world. Lead each with "Do" or "Don't"; exact values only when established. Do not turn a task-specific concept or surface strategy into a system-wide prohibition.

### Do:
- **Do** [specific prescription with exact values / named rule].
- **Do** [...]

### Don't:
- **Don't** [specific prohibition confirmed by the incumbent system or the user].
- **Don't** [...]
- **Don't** [...]
```

### Step 4b: Write .impeccable/design.json sidecar (extensions only)

The frontmatter owns token primitives. The sidecar at `.impeccable/design.json` carries what Stitch's schema cannot: tonal ramps, shadow/elevation tokens, motion tokens, breakpoints, full component HTML/CSS snippets (rendered by the panel into a shadow DOM), and narrative. It extends the frontmatter and never duplicates it. Regenerate it whenever you regenerate root `DESIGN.md`; if the user only asks to refresh the sidecar (e.g. from the live panel's stale-hint), preserve `DESIGN.md` and write only `.impeccable/design.json`.

#### Schema

```json
{
  "schemaVersion": 2,
  "generatedAt": "ISO-8601 string",
  "title": "Design System: [Project Title]",
  "extensions": {
    "colorMeta": {
      "primary":        { "role": "primary",  "displayName": "Editorial Magenta", "canonical": "oklch(60% 0.25 350)", "tonalRamp": ["...", "...", "..."] },
      "cool-paper": { "role": "neutral",  "displayName": "Cool Paper",    "canonical": "oklch(96% 0.005 230)", "tonalRamp": ["...", "...", "..."] }
    },
    "typographyMeta": {
      "display": { "displayName": "Display", "purpose": "Hero headlines only." }
    },
    "shadows": [
      { "name": "ambient-low", "value": "0 4px 24px rgba(0,0,0,0.12)", "purpose": "Diffuse hover glow under accent elements." }
    ],
    "motion": [
      { "name": "ease-standard", "value": "cubic-bezier(0.4, 0, 0.2, 1)", "purpose": "Default easing for state transitions." }
    ],
    "breakpoints": [
      { "name": "sm", "value": "640px" }
    ]
  },
  "components": [
    {
      "name": "Primary Button",
      "kind": "button | input | nav | chip | card | custom",
      "refersTo": "button-primary",
      "description": "One-line what and when.",
      "html": "<button class=\"ds-btn-primary\">SAVE CHANGES</button>",
      "css": ".ds-btn-primary { background: #191c1d; color: #fff; padding: 16px 48px; letter-spacing: 0.05em; text-transform: uppercase; font-weight: 500; border: none; border-radius: 0; transition: background 0.2s, transform 0.2s; } .ds-btn-primary:hover { background: oklch(60% 0.25 350); transform: translateY(-2px); }"
    }
  ],
  "narrative": {
    "northStar": "The Editorial Sanctuary",
    "overview": "2-3 paragraphs of the philosophy, pulled from DESIGN.md Overview section.",
    "keyCharacteristics": ["...", "..."],
    "rules": [{ "name": "The One Voice Rule", "body": "...", "section": "colors|typography|elevation" }],
    "dos":   ["Do use ..."],
    "donts": ["Don't use ..."]
  }
}
```

Unlike schemaVersion 1, keep primitive values (`tokens.colors[]`, `tokens.typography[]`) in frontmatter, not the sidecar. `colorMeta` / `typographyMeta` are keyed by the frontmatter token name and hold only what the frontmatter cannot (tonal ramps, canonical OKLCH when the hex approximates, display names, role hints). Components carry full HTML/CSS because the 8-prop set cannot hold them.

#### Component translation rules

`html` and `css` must be self-contained, drop-in snippets that render in a shadow DOM with no post-processing and no framework runtime.

1. **Tailwind**: expand every utility to literal CSS in `css`; never reference Tailwind classes or assume a bundle is loaded.
2. **Tokens**: if tokens are CSS custom properties on `:root` (`--color-primary`, `--radius-md`), use `var(--color-primary)` (inherits through the shadow DOM, stays live-bound). If they live only in JS theme objects, resolve to literal values at generation time.
3. **Icons**: inline SVG (16-24px, copy the path data); no icon packages (Lucide/Heroicons), icon fonts, or `<img src="...">`.
4. **States**: include `:hover`, `:focus-visible`, and `:active` when meaningful; a default-only snapshot makes the panel feel dead.
5. **Resets**: only the component's distinctive CSS (background, color, padding, border-radius, typography, transition); skip universal resets (`box-sizing: border-box`, `line-height: inherit`, `-webkit-font-smoothing`).
6. **Class names**: prefix every class `ds-` (`ds-btn-primary`, `ds-input-search`) to avoid collisions in the shared shadow DOM.

#### What to include

A tight set of **5-10 components** that best represent the system:

- **Canonical primitives (always, if present):** button (each variant its own entry), input/text field, navigation, chip/tag, card.
- **Signature components (if distinctive):** recurring custom patterns that define the implemented system.
- Skip utility components, form building blocks, wrapper layouts unless visually distinctive.

With **no component library yet** (bare landing page, new project), synthesize canonical primitives from the tokens with best-practice defaults consistent with DESIGN.md's rules, so the sidecar always has something to render.

#### Tonal ramps

For each color token, generate an 8-step `tonalRamp`, dark to light, same hue and chroma, lightness ~15% to ~95% (rendered as a strip under the swatch). Use the project's own scale if it has one (Material `surface-container-low` family, Tailwind `blue-50..blue-900`); otherwise synthesize in OKLCH.

#### Narrative mapping

Pull directly from the DESIGN.md just written, without rewording:

- `narrative.northStar` → the `**Creative North Star: "..."**` line from Overview
- `narrative.overview` → the philosophy paragraphs from Overview
- `narrative.keyCharacteristics` → the `**Key Characteristics:**` bullets
- `narrative.rules` → every `**The [Name] Rule.** [body]` across all sections, tagged with `section`
- `narrative.dos` / `narrative.donts` → the Do's and Don'ts bullets verbatim

### Step 5: Confirm and refine

1. Show the user the full DESIGN.md; highlight the non-obvious creative choices (descriptive color names, atmosphere language, named rules).
2. Mention that `.impeccable/design.json` was written alongside; the live panel now renders the project's actual button/input/nav primitives instead of generic approximations.
3. Offer to refine: "Want me to revise a section, add component patterns I missed, or adjust the atmosphere language?"

Your own write is the freshest source; later commands this session need no reload.

## Seed mode

For projects with no visual system to extract yet: a user-chosen visual-world scaffold, not a fabricated token spec.

### Step 1: Route through new-work's workshop

PRODUCT.md is the prerequisite. If missing, load [init.md](init.md) and complete its product interview first; never create a visual identity without durable product context.

With PRODUCT.md, load [new-work.md](new-work.md) and resolve visual authority. Seed mode needs a concrete first surface: the user's named target, or ask what they want to make first. Run new-work's **Create or replace the visual world** flow, then **Commit the world**, so the world and its first expression are chosen together. Stop after the directional DESIGN.md seed and surface brief; do not implement. A structured simulated user counts as the user and gets the same choice. If new-work already completed the workshop this session, use its chosen direction without asking again.

### Step 2: Write seed DESIGN.md

Use the canonical section order from Scan mode, populate it from the selected direction, and leave unresolved implementation facts as honest placeholders: the seed commits a world and its invariants, not tokens that do not exist yet. Lead the file with:

```markdown
<!-- SEED: established with the user before implementation; re-run /impeccable document once there's code to capture the actual tokens and components. -->
```

Per section:

- **Overview**: design thesis, layout behavior, material character, imagery stance, motion grammar, reusable signature. The first-surface expression stays in its surface brief.
- **Colors**: selected palette strategy and roles. Values only when the user, an existing asset, or new-work's exploration established them; otherwise `[to be resolved during implementation]`.
- **Typography**: selected type character and role relationship. Font names only when established; otherwise mark the pairing `[to be resolved during implementation]`.
- **Layout**: selected spatial grammar and responsive behavior, no pretend measurements.
- **Elevation & Depth**: selected material and depth behavior as an invariant, not a generic preset.
- **Shapes**: selected form and corner language.
- **Components**: omit entirely; none exist yet.
- **Do's and Don'ts**: durable guardrails confirmed during the world choice, not task-local refusals.

Frontmatter is `name` and `description` only (no colors, typography, rounded, spacing, components); real tokens land on the next Scan-mode run. Skip the `.impeccable/design.json` sidecar: nothing to render.

### Step 3: Confirm

1. Show the seed DESIGN.md and call out that it is a seed (the marker is the literal commitment).
2. Tell the user: "Re-run `/impeccable document` once you have some code. That pass will extract real tokens and generate the sidecar."

## Style guidelines

- **Frontmatter first, prose second.** Tokens in the YAML; prose contextualizes. Never reassert a frontmatter value in prose with a different value (the prose may name a color and describe its role).
- **Carry only durable product constraints** (binding logo, identity asset, accessibility need, brand commitment from PRODUCT.md). Surface strategy stays in its brief; DESIGN.md is strictly visual and does not duplicate PRODUCT.md.
- **Descriptive > technical**: "Gently curved edges (8px radius)" > "rounded-lg". Lead with the description, put the exact number in parens (hex codes, px/rem values, font weights). Explain WHERE and WHY each token is used, not just what it is.
- **Named Rules**: `**The [Name] Rule.** [short doctrine]`, 1-3 per section; memorable, citable, and much stickier for AI consumers than bullets (Stitch uses "The No-Line Rule", "The Ghost Border Fallback").
- **Be decisive where evidence is decisive**: hard language for invariants, softer for provisional guidance. Add concrete audit tests only when grounded in the observed system or a confirmed user decision; one sentence beats a paragraph of principle.
- **Group colors by role** (Primary / Secondary / Tertiary / Neutral), not hex or hue order.

## Pitfalls

- Translate raw CSS class names into descriptive language.
- Stop at what is actually reused; one-offs pollute the system.
- Document only components that exist.

<!-- Condensed by Xiegent. -->
