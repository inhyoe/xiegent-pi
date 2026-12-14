# HTML Report Format

One self-contained HTML file in the OS temp directory. Tailwind and Mermaid come from CDNs. Use Mermaid for graph-shaped diagrams and hand-built divs/inline SVG for editorial ones (mass diagrams, cross-sections); mixing avoids a generic look.

## Scaffold

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Architecture review for {{repo name}}</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script type="module">
      import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
      mermaid.initialize({ startOnLoad: true, theme: "neutral", securityLevel: "loose" });
    </script>
    <style>
      .seam { stroke-dasharray: 4 4; }
      .leak { stroke: #dc2626; }
      .deep { background: linear-gradient(135deg, #0f172a, #1e293b); }
    </style>
  </head>
  <body class="bg-stone-50 text-slate-900 font-sans">
    <main class="max-w-5xl mx-auto px-6 py-12 space-y-12">
      <header>...</header>
      <section id="candidates" class="space-y-10">...</section>
      <section id="top-recommendation">...</section>
    </main>
  </body>
</html>
```

## Header

Repo name, date, legend (solid box = module, dashed line = seam, red arrow = leakage, thick dark box = deep module). No intro paragraph.

## Candidate card

One `<article>` per candidate; the diagram carries the weight and prose stays sparse:

- **Title**: names the deepening ("Collapse the Order intake pipeline").
- **Badges**: strength (`Strong` emerald, `Worth exploring` amber, `Speculative` slate) and dependency category (`in-process`, `local-substitutable`, `ports & adapters`, `mock`).
- **Files**: `font-mono text-sm` list.
- **Before / After diagram**: two columns, side by side.
- **Problem** and **Solution**: one sentence each.
- **Wins**: bullets of ≤6 words ("Tests hit one interface", "Delete 4 shallow wrappers").
- **ADR callout** (if any): one line in an amber box.

If a diagram needs a paragraph, redraw it.

## Diagram patterns

Pick per candidate and vary them.

- **Mermaid graph** (dependencies, call flow, sequences such as "6 round-trips → 1"): wrap in a card; classDef colours leaks red and the deep module dark.

```html
<div class="rounded-lg border border-slate-200 bg-white p-4">
  <pre class="mermaid">
    flowchart LR
      A[OrderHandler] --> B[OrderValidator]
      B --> C[OrderRepo]
      C -.leak.-> D[PricingClient]
      classDef leak stroke:#dc2626,stroke-width:2px;
      class C,D leak
  </pre>
</div>
```

- **Boxes and arrows** (when Mermaid's layout fights you, e.g. one thick-bordered deep module with greyed internals): bordered `<div>` modules, inline SVG `<line>`/`<path>` arrows over a relative container.
- **Cross-section**: horizontal bands (`h-12 border-l-4`) per layer; before 6 thin layers, after 1 thick band.
- **Mass diagram**: interface and implementation rectangles per module; shallow = interface nearly as tall as implementation, deep = short interface, tall implementation.
- **Call-graph collapse**: a tree of nested boxes becomes one box with faded internal calls.

## Style

- Editorial, not dashboard: generous whitespace; `font-serif` headings optional.
- One accent (emerald or indigo), red for leakage, amber for warnings.
- Diagrams ~320px tall; module labels `text-xs uppercase tracking-wider`.
- Scripts: only the Tailwind CDN and the Mermaid import. No app code or interactivity beyond Mermaid.

## Top recommendation

One larger card: candidate name, one sentence why, anchor link to its card.

## Tone

Plain, concise. **Use exactly:** module, interface, implementation, depth, deep, shallow, seam, adapter, leverage, locality. **Never substitute:** component, service, unit (module); API, signature (interface); boundary (seam); layer, wrapper (module).

Fitting phrasings: "Order intake module is shallow: interface nearly matches the implementation." / "Pricing leaks across the seam." / "Deepen: one interface, one place to test." / "Two adapters justify the seam: HTTP in prod, in-memory in tests."

Wins use glossary terms (*"locality: bugs concentrate in one module"*, *"leverage: one interface, N call sites"*, *"interface shrinks; implementation absorbs the wrappers"*), not "easier to maintain" or "cleaner code". Turn sentences into bullets where possible and cut bullets that add nothing. Prefer a `/codebase-design` term to a new one.
