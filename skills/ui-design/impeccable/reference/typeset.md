Typography carries information, hierarchy, and voice. Improve it inside the established visual world; do not replace the identity unless the user asked to.

---

## Visitor mode

- **Persuade + Experience:** display type may carry the voice; use decisive contrast and responsive scale when the composition benefits.
- **Operate + Read:** stability, scanability, and measure first; one well-tuned family and a fixed role scale are often right.
- **Native:** follow [ios.md](ios.md) or [android.md](android.md), including platform scaling and accessibility.

If replacing typography would create a new identity, route through [new-work.md](new-work.md) and update DESIGN.md; otherwise keep confirmed families and improve their use.

## Two isolated assessments

When a sub-agent tool is available and permitted, run these independently; otherwise run them yourself in this order. Don't let detector findings anchor the design assessment.

1. **Typographic assessment:** inspect representative pages and styles; answer each question with a file, selector, or computed value:
   - **Authority and fit:** which faces, weights, roles are established; do they fit the product and world or are they unexamined defaults; is every family necessary?
   - **Hierarchy:** can heading, body, label, metadata, data roles be told apart at a glance; are adjacent sizes or weights too close for different jobs?
   - **Scale and consistency:** deliberate role scale or arbitrary values; do repeated roles stay identical across screens and states?
   - **Reading:** body within a 45–75 character measure; line height, paragraph rhythm, contrast, tracking tuned to the actual face, width, language, surface?
   - **Stress:** long headings, localization expansion, zoom, narrow containers, missing weights, font fallback?
   - **Delivery:** only used assets loaded; fallback metrics, loading strategy, variable-font settings avoiding invisible text and disruptive reflow?
2. **Mechanical scan:**

```bash
sh "<skill-base-dir>/scripts/impeccable" detect --json --scope type [target files or dirs, each single-quoted]
```

Also inspect dynamic or arbitrary font values the detector can't read. Synthesize both before editing and note what each caught alone. A clean scan is a floor, not proof of good typography.

## Set the system

Before editing state: roles needed; intended contrast between them; measure and density; which existing faces and weights are authoritative; performance, localization, accessibility constraints. Use the fewest roles and families that make hierarchy unmistakable; combine size, weight, space, and tone instead of leaning on size. Name roles and tokens by purpose, not value.

## Apply

- Body readable and zoomable: 1rem / 16px is the ordinary web floor unless a dense role, platform convention, or user setting justifies less.
- Prose 45–75ch; line height inversely with measure (wider lines need more leading), tuned to face, width, language, and contrast, not a universal ratio.
- Light text on dark surfaces: slightly more line height, a touch more tracking, one weight step up when the face needs it.
- Keep repeated roles consistent across screens and states; use numeric, tabular, code, and label features where content benefits.
- Load only used fonts and weights; metric-compatible fallbacks; never block text.
- Marketing display type may respond to space; dense product and reading surfaces stay spatially predictable.
- Preserve browser zoom, user font settings, Dynamic Type, platform text scaling.
- Paragraph rhythm by spacing or first-line indent, not both (double-marks the boundary).
- No decoration at the cost of comprehension; no second family without a role only it can perform.

## Line breaks

After Matthew Butterick's *Practical Typography*, paraphrased; where his numbers differ from these, these stand.

- `text-wrap: balance` on headings and short centered blocks, `text-wrap: pretty` on body copy; browsers that ignore them keep the default wrap. `pretty` pulls a word down beside a lone last word; it does not fill the last line, and a two-word tail is fine.
- In a column too narrow for either to help, edit the copy or widen the column.
- Break a heading by hand only between phrases, and check the break at every width it renders at; a hard break landing mid-line on a phone is worse than the default wrap.
- An uneven break can carry meaning (one word for weight, a poster line, a pull quote): make it deliberate with a hard break or a wrap set on that element, and keep it rare. The detector's `straggler` and `unbalanced-heading` findings are advisory for this reason; say which breaks are intended.

## Optical alignment

- Put `text-box: trim-both cap alphabetic` on the label element, not the flex container: on an `inline-flex` button the text is an anonymous flex item the trim never reaches. Wrap the label in a `<span>` with `display: block` and trim that.
- For a trimmed label's fallback face, set `size-adjust` in the fallback `@font-face` to the web font's cap height over the fallback's, both per em; `ascent-override`, `descent-override`, and `line-gap-override` change only what trim removes.
- Judge the rendered component at every size the control ships: most of a mixed-case label sits in the x-height, whose center is below the cap center, so a trimmed label can still look low.

## Verify

Primary, secondary, body, metadata roles are recognizable without reading the copy; long text stays comfortable across widths and languages; typography belongs to the product's world; loading causes no disruptive reflow or invisible text; zoom, text scaling, focus, contrast, reduced viewports remain usable; the final mechanical scan has no unexplained findings.

Answer each item with rendered or source evidence, then rerun the scan; a bare “yes” is not verification.

When the hierarchy holds, hand off to `/skill:impeccable polish`.

## Live-mode signature params

Every variant declares a coarse `scale` parameter and authors its type ramp against `var(--p-scale, 1)`.

```json
{"id":"scale","kind":"range","min":0.85,"max":1.3,"step":0.05,"default":1,"label":"Scale"}
```

Add at most one pairing or weight parameter when it is a real system choice. Follow [live.md](live.md)'s parameter contract.

<!-- Condensed by Xiegent. -->
