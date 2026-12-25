Layout turns product priority into reading order, grouping, rhythm, and usable space. Diagnose the structural problem before moving boxes.

---

## Visitor mode

- **Persuade + Experience:** composition may be asymmetric, fluid, or disruptive when the selected world earns it.
- **Operate + Read:** predictable structure, stable density, and navigable linearity are affordances.
- **Native:** follow [ios.md](ios.md) or [android.md](android.md) for navigation, insets, adaptation, and touch targets.

Preserve the visual world: layout changes structure inside it; identity replacement belongs to [new-work.md](new-work.md).

## Two isolated assessments

When a sub-agent tool is available and permitted, run these independently; otherwise run them yourself in this order.

1. **Layout assessment:** inspect representative states and viewports; answer each question with rendered or source evidence:
   - **Reading order:** squint test: with detail blurred, can you identify the primary element, the secondary, and the major groups in order?
   - **Grouping:** related items close and groups separated, or containers compensating for weak proximity?
   - **Rhythm:** deliberate tight/generous cadence, or one spacing value repeated until everything weighs the same?
   - **Structure:** does the topology fit content and task; are repeated cards, columns, sections truly equivalent or a framework default?
   - **Density:** does information per region fit use frequency, decision complexity, and visitor mode?
   - **Adaptation:** at narrow, intermediate, wide, zoomed, localized states, what reorders, collapses, wraps, scrolls, stays fixed; do DOM and focus order still match visual order?
   - **Extremes:** do long content, empty states, overlays, sticky elements, safe areas, small touch targets expose failures?
2. **Mechanical scan:**

```bash
sh "<skill-base-dir>/scripts/impeccable" detect --json --scope layout [target files or dirs, each single-quoted]
```

Also inspect arbitrary spacing, overflow, stacking, and container behavior the detector can't resolve. Keep mechanical evidence out of the first assessment; synthesize both before editing. A clean scan can't prove hierarchy or rhythm.

## Spatial thesis

Before editing name: the primary reading/task path; what groups and what separates; what leads and what supports; target density and rhythm; how structure changes across containers, viewports, input modes, content extremes. Choose the simplest structure expressing those; use layout primitives by the relationship they control; name spacing and container roles semantically.

## Apply

- Group by meaning; use proximity before containers or decoration.
- Build rhythm from deliberate contrast of tight and generous intervals, on a documented spacing scale (a 4-unit base gives middle steps an 8-only scale misses), not one-off values.
- Hierarchy follows product priority, not framework defaults; keep distinct content distinct without isolating every group.
- Responsive behavior is structural (reorder, collapse, reflow, reveal by importance); prefer container-aware components; use `gap` for sibling rhythm.
- Keep touch targets usable when their visible marks are small; use depth only to clarify state or hierarchy; make optical corrections only after inspecting the render.
- Repetition supports recognition; break it only when content or priority changes.

## Verify

Squint test still shows primary, secondary, groups in order; reading/task path clear at every supported size; related content groups, unrelated doesn't blur; spacing rhythm is intentional; density fits use and complexity; long text, empty states, localization, zoom, dynamic content don't break structure; keyboard, touch, and assistive order match visual order; the final mechanical scan has no unexplained findings.

Answer each item with rendered or source evidence, then rerun the scan; a bare “yes” is not verification.

When the structure holds, hand off to `/skill:impeccable polish`.

## Live-mode signature params

Every variant declares a coarse `density` parameter and authors spacing against `var(--p-density, 1)`.

```json
{"id":"density","kind":"range","min":0.6,"max":1.4,"step":0.05,"default":1,"label":"Density"}
```

Add one structural parameter only when the topology genuinely branches. Follow [live.md](live.md)'s parameter contract.

<!-- Condensed by Xiegent. -->
