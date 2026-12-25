# Craft floor

Load after the direction is settled; build without announcing the checklist. A pinned brief or the committed visual world overrides anything here except a ban; your habit does not. When the design hook is active it enforces the mechanical checks as you edit: act on its findings instead of re-auditing. <!-- rule:skill-craft-floor -->

## Verify

Checks on the built result, run together in each batched look at the render (web: `sh "<skill-base-dir>/scripts/impeccable" shot <page or url>`). When the app cannot run, start with committed visual-regression goldens or screenshot fixtures: verify target and freshness against current tokens, CSS, components, or assets, resolve conflicts, and compare theme/variant captures.

- **Contrast:** body and placeholder text ≥4.5:1, large text ≥3:1. On colored surfaces tint secondary text from that hue or the foreground; never gray. <!-- rule:skill-color-verify-contrast -->
- **Depth:** shadows carry an offset and soft blur; a zero-offset colored halo is decoration. <!-- rule:skill-color-no-glow-halo -->
- **Spacing:** tight groups, generous separation, more space above a heading than below. Read computed values. <!-- rule:skill-layout-spacing-rhythm -->
- **Type:** body measure 65–75ch, display max 6rem, tracking floor -0.04em, balanced headings, obvious scale and weight steps. Run real copy at every breakpoint and fix overflow; Korean copy never breaks inside a word (`word-break: keep-all`, [harden](harden.md)). <!-- rule:skill-typo-floor --> <!-- rule:skill-ban-text-overflow -->
- **Motion:** one authored moment, not scattered effects or one identical entrance per section. Exponential ease-out from an already-visible default. Beyond transform and opacity, blur, backdrop-filter, clip-path, mask and shadow belong to the palette when smooth. <!-- rule:skill-motion-floor --> <!-- rule:skill-motion-materials-palette --> <!-- rule:skill-motion-no-section-fade -->
- **States:** hover, disabled, loading, error, empty; plus real content, working controls, responsive composition, keyboard focus. <!-- rule:skill-floor-shipping -->
- **Browser surfaces:** theme text selection, caret, custom scrollbars, focus rings, underline offset and tabular numerals from the palette; defaults belong to no design system. The cheapest signal a page was built, not assembled. <!-- rule:skill-craft-browser-surfaces -->
- **Copy:** the product's own language; controls name their action; errors name the problem and the recovery. Ask before replacing factual copy or adding claims. <!-- rule:skill-copy-design-material -->
- **Coverage:** every brief requirement present and findable within seconds. <!-- rule:skill-floor-brief-coverage -->

## Refuse

Category defaults, not bans: the brief's own words can earn any of them, except the entries marked as a ban. Reaching for one when the axis is free means you weren't deciding; rewrite the element.

Page scaffolds:

- Same-size icon+heading+text cards as page structure; nested cards are always wrong. <!-- rule:skill-ban-identical-card-grids --> <!-- rule:skill-layout-cards-lazy -->
- Hero-metric template: big number, small label, supporting stats, accent. <!-- rule:skill-ban-hero-metric -->
- A kicker or eyebrow above a heading. A ban, not a default; no brief earns it back. Delete the label. <!-- rule:skill-ban-eyebrow-on-every-section -->
- Section numbers (01 / 02 / 03) unless the sequence carries information. <!-- rule:skill-ban-numbered-section-markers -->
- A modal for a task needing neither interruption nor protected focus. <!-- rule:skill-reflex-modal-by-reflex -->

Surface habits:

- Gradient text; emphasize with weight or size. <!-- rule:skill-ban-gradient-text -->
- Glass and blur as decoration rather than a specific effect. <!-- rule:skill-ban-glassmorphism-default -->
- A bar down one side of a rounded box (one-sided border, inset shadow, or pseudo-element), any color or state; use a full border, tint, or leading icon/label. <!-- rule:skill-ban-side-stripe-borders -->
- Hard offset shadows (`box-shadow: 4px 4px 0`) outside an actually neobrutalist world; the zero-blur block shadow is a costume, never a default. <!-- rule:skill-ban-hard-offset-shadow -->
- Sparklines, progress rings, soft-shadowed rounded rectangles standing in for content. <!-- rule:skill-reflex-decorative-chrome -->
- Monospace as a costume for "technical" rather than for code, data, measurement. <!-- rule:skill-reflex-mono-as-technical -->
- A system display face (Impact, Arial Black, the platform sans) as an own-world page's display voice. Source and self-host a face matching the approved lettering (Google: `sh "<skill-base-dir>/scripts/impeccable" font-fetch <Family>`); the closest installed font is a failure. <!-- rule:skill-ban-system-display-face -->
- Unicode glyphs or emoji standing in for icons; draw them from a real library or authored SVG, one stroke and weight. <!-- rule:skill-ban-glyph-icons -->
- Geometric masks (circle, polygon, radial-gradient cutout) approximating an organic subject's edge; derive an alpha matte from the image or produce a cut-out asset. <!-- rule:skill-ban-geometric-occlusion-mask -->
- Loaded symbols as ornament. A ban: emblems tied to militarism, supremacy, or hate movements (e.g. Rising Sun rays, Confederate battle flag, Nazi-era insignia or stylised variants); use neutral forms. Factual documentation stays as is.
- Light or dark picked by category; pick from the use scene: who, where, under what ambient light. <!-- rule:skill-reflex-theme-by-habit -->

<codex>
- Tracking stops at -0.04em; -0.02 to -0.03em usually reads better. <!-- rule:skill-typo-codex-tracking-repeat -->
- Declare elevation once, border or shadow; a 1px border under a wide soft shadow is the ghost card. Card radii 12–16px; pills for small controls only. <!-- rule:skill-codex-elevation-radius --> <!-- rule:skill-ban-codex-ghost-card --> <!-- rule:skill-ban-codex-over-round -->
- Real illustration or none. Sketch-style SVG scenes, `loose-sketch` / `doodle` class names and `feTurbulence` grain read as amateur. This bans SVG imitating pictures, never SVG doing geometry (crisp shapes, diagrams, animated linework, shader effects stay first-class). A shaded, perspectived or figure-bearing illustration is a picture even as line art; geometry means shapes a session can specify exactly. <!-- rule:skill-ban-codex-sketchy-svg -->
- Backgrounds are surfaces, textured only from the subject's world; `repeating-linear-gradient` stripes and two-axis grid overlays need an actual canvas, map, blueprint or measuring tool beneath. <!-- rule:skill-ban-codex-stripes --> <!-- rule:skill-ban-codex-grid-backgrounds -->
- Claims and configuration come from supplied truth; label illustrative values honestly. Naming a concept and then ironizing it is not a claim. <!-- rule:skill-codex-material-honesty --> <!-- rule:skill-ban-codex-x-theater -->
</codex>

The floor holds mechanics, never direction. With every check green, spend the page on the committed world; when torn between refined and committed, commit. <!-- rule:skill-floor-not-ceiling -->

<!-- Condensed by Xiegent. -->
