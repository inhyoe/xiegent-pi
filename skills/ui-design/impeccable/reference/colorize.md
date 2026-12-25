> **Additional context needed**: existing brand colors.

Introduce color as hierarchy, meaning, and atmosphere. Preserve confirmed brand and semantic conventions; do not replace a visual world under the guise of colorizing it.

---

## Visitor mode

- **Persuade + Experience:** color may carry the voice and own large regions when the selected world calls for it.
- **Operate + Read:** color encodes action, selection, status, wayfinding, reading hierarchy; rarity gives an accent force.

## Audit

Read DESIGN.md, tokens, assets, themes, and representative states. Identify: confirmed brand colors; current surface, text, action, semantic roles; where grayscale hides hierarchy or state; contrast failures and color-only communication; light/dark or data-visualization needs; whether the task is more color or a new identity. A new identity goes through [new-work.md](new-work.md). Ask only when a binding brand decision can't be inferred.

## Strategy

Before editing, name the emotional temperature, dominant relationship, contrast range, and color dosage; follow the brief and world (restrained or immersive), not a percentage rule. Build roles, not swatches: canvas and elevated surfaces; primary and secondary text; action, focus, selection; borders; success, warning, error, info; data scales when needed.

Use the project's color space; for a new web palette prefer OKLCH (predictable lightness/chroma). Choose hue from product meaning and visual direction, not default category associations.

## Apply

- The strongest color owns a deliberate region or role; no scattered tiny accents.
- Keep the primary action findable; never spend its color on decoration.
- Tint neutrals only when the brand hue creates cohesion; neutral gray is valid. On colored surfaces derive secondary text from the surface or foreground hue, not washed-out gray.
- Keep semantics consistent but follow platform and domain conventions over fixed hues.
- Data: distinguish by lightness, chroma, shape, label, or pattern, not color alone.
- Dark mode: design elevation and contrast explicitly; never invert mechanically.
- With a token system, define primitives and semantic tokens; theme changes remap semantic roles.
- Decoration unrelated to hierarchy, state, content, or the world is not a strategy.

## Contrast

Verify computed pairs: body text 4.5:1, large text 3:1, controls/icons/focus indicators 3:1 (WCAG AA). Check interactive states, overlays, text on images, disabled content, both themes; simulate vision deficiencies; color-conveyed information also needs text, shape, icon, or position. In OKLCH ramps vary lightness and reduce chroma near white and black; prefer explicit colors over alpha chains when alpha makes contrast context-dependent.

## Verify

Every color has a stable role or world-specific atmospheric purpose; attention lands on the intended action, content, or state; the palette holds across quiet, dense, interactive, error, and empty states; light and dark are each composed; contrast and non-color cues pass in every state; the result is recognizably this product.

When the palette earns its place, hand off to `/skill:impeccable polish` for the final pass.

## Live-mode signature params

Every variant declares a `color-amount` parameter; author CSS against `var(--p-color-amount, 0.5)` so the user moves from neutral to the full strategy without regeneration.

```json
{"id":"color-amount","kind":"range","min":0,"max":1,"step":0.05,"default":0.5,"label":"Color amount"}
```

Add at most two variant-specific parameters (palette, temperature, tint behavior). Follow [live.md](live.md)'s parameter contract.

<!-- Condensed by Xiegent. -->
