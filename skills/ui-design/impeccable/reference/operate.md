# Operate mode depth (and Read notes)

For design that SERVES the product: app UIs, dashboards, settings, data tables, tools, authenticated surfaces. Mode is per surface, not per project: a tool's landing page is Persuade; a fashion house's documentation is Read; a docs index is Read, not Persuade. Essentials live in SKILL.md's modes and [craft-floor.md](craft-floor.md); this file adds depth. Read surfaces (docs, guides, long-form) take SKILL.md's Read mode plus the typography and consistency rules here; prose measure and navigation matter more than density.

## Slop test

Familiarity is a feature: can a category-fluent user trust the interface at once, or pause at every subtly-off component? Product UI fails through purposeless strangeness (over-decorated buttons, mismatched controls, gratuitous motion, display fonts in labels, invented affordances for standard tasks). The bar is earned familiarity; the tool disappears into the task.

## Typography

- One family is often right: a well-tuned sans for headings, buttons, labels, body, data.
- Fixed rem scale, never fluid (a fluid h1 shrinking in a sidebar looks worse).
- Ratio 1.125–1.2 between steps; more type elements than brand surfaces, so no exaggerated contrast.
- Prose measure 65–75ch; data and compact UI can run denser (tables at 120ch+ are fine).

## Color

Restrained is the floor; a single surface may earn Committed (a dashboard where one category color carries a report, an onboarding flow with a drenched welcome screen).
- Standardize a semantic state vocabulary: hover, focus, active, disabled, selected, loading, error, warning, success, info.
- Accent only for primary actions, current selection, and state, not decoration.
- A second neutral layer (slightly cooler or warmer) for sidebars, toolbars, panels.

## Layout and components

- Responsive behavior is structural (collapse sidebar, responsive table, breakpoint columns), not fluid type.
- Every interactive component has default, hover, focus, active, disabled, loading, error.
- Skeletons for loading, not mid-content spinners; empty states that teach the interface.
- Same affordances across the surface: button shape, form-control vocabulary, icon style.
- Overlays escape their container: a dropdown inside an `overflow: hidden`/`auto` ancestor gets clipped; use `<dialog>`, the popover API, `position: fixed`, or a portal.

## Motion

150–250 ms for most transitions; motion conveys state, feedback, loading, or reveal only; no orchestrated page-load sequences.

## Constraints

- Decorative motion; inconsistent component vocabulary across screens (two different "save" buttons means one is wrong); display fonts in labels, buttons, data.
- Reinvented standard affordances (custom scrollbars, odd form controls, non-standard modals); heavy or full-saturation accents on inactive states.
- Modal as first thought: exhaust inline and progressive alternatives first.

## Permissions

System fonts and familiar sans; standard navigation (top bar + side nav, breadcrumbs, tabs, command palettes); density where users need it; consistency over surprise (delight belongs to moments, not pages).

<!-- Condensed by Xiegent. -->
