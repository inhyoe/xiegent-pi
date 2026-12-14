# UI Prototype

Generate **several radically different UI variations** on one route, switchable from a floating bottom bar; the user picks one (or mixes bits) and the rest is thrown away. Use it for "what should this page look like?", "show me options for this dashboard", "try a different layout". For logic or state questions, use [LOGIC.md](LOGIC.md).

## Sub-shapes: prefer A

Variants are easiest to judge among the real header, sidebar, data, and density. An isolated route is a vacuum where everything looks fine.

- **A: adjust an existing page (default).** Variants render on the same route, gated by `?variant=`. Data fetching, params, and auth stay; only rendering swaps. A new section, card, or flow step that would live inside an existing page is still A: mount the variants in the host page.
- **B: new page (last resort).** Only when nothing could host it (an entirely new top-level surface). First ask whether an existing page could embed it; an empty route hides problems. Create a throwaway route following the project's routing convention, named to read as a prototype (`prototype` in the path or filename), with the same `?variant=` pattern.

The floating bar is identical in both.

## Steps

1. **Question and N.** Default 3 variants, at most 5 (more stop being radically different). Write a one-line plan in the prototype or a top-of-file comment: "Three variants of the settings page, switchable via `?variant=`, on the existing `/settings` route."
2. **Variants.** Give each the page's purpose, its data, the project's component library or styling system, and an exported name (`VariantA`, `VariantB`, `VariantC`). They must differ in structure (layout, information hierarchy, primary affordance), not colour; if two drafts are too alike, redo one with "do not use a card grid".
3. **Wire.** One switcher on the route; keep existing data fetching above it (A), or mount it from `/prototype/<name>` (B):

```tsx
// pseudo-code, adapt to the project's framework
const variant = searchParams.get('variant') ?? 'A';
return (
  <>
    {variant === 'A' && <VariantA {...data} />}
    {variant === 'B' && <VariantB {...data} />}
    {variant === 'C' && <VariantC {...data} />}
    <PrototypeSwitcher variants={['A','B','C']} current={variant} />
  </>
);
```

4. **Switcher.** One shared component, placed where shared UI lives. Fixed bar at the bottom centre: left arrow (previous, wraps), label (variant key plus exported name, e.g. `B (Sidebar layout)`), right arrow (next, wraps).
   - Arrows update the URL param through the framework router (`router.replace` on Next, `navigate` on React Router), so variants are shareable and reload-stable.
   - `←` / `→` keys also cycle, except while an `<input>`, `<textarea>`, or `[contenteditable]` has focus.
   - Visually distinct from the page (high-contrast pill, subtle shadow).
   - Hidden in production: gate on `process.env.NODE_ENV !== 'production'` or equivalent.
5. **Hand over.** Give the URL and the `?variant=` keys. The best feedback is usually "the header from B with the sidebar from C".
6. **Capture and clean up** as in [SKILL](SKILL.md): record which variant won and why. A: fold the winner into the existing page. B: promote it to a real route. In both, drop the switcher and the losing variants from main; the full variant set goes to the throwaway branch as the primary source, since leftovers in main rot.

## Anti-patterns

- Variants differing only in colour or copy.
- A shared `<Layout>` across variants (a shared `<Header>` is fine).
- Real mutations: use read-only or stubs; the question is looks, not the backend.
- Promoting prototype code straight to production; rewrite it with tests and error handling when folding in.
