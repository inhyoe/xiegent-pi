# HTML Report Format

Use one self-contained page: local CSS, text and inline SVG only. Escape repository text before inserting it into HTML. No CDN, remote fonts or images, scripts or network requests. Use the project's language in the page and set `lang` accordingly.

## Scaffold

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Architecture review for {{repo name}}</title>
    <style>
      body { color: var(--foreground, #182234); background: var(--background, #fafafa);
             font: 1rem/1.5 system-ui, sans-serif; }
      main { max-width: 66rem; margin: auto; padding: 1rem; }
      article { margin-block: 1.5rem; padding: 1rem; border: 1px solid var(--border, #687385); }
      .comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
      .seam { border: 1px dashed var(--border, #687385); padding: .5rem; }
      .deep { border: 3px solid var(--primary, #325a9a); padding: .5rem; }
      code { overflow-wrap: anywhere; }
      a { color: var(--primary, #294f86); }
      @media (max-width: 36rem) { .comparison { grid-template-columns: 1fr; } }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>Architecture review for {{repo name}}</h1>
        <p>{{Date, scope and diagram legend}}</p>
      </header>
      <section aria-label="Candidates">
        <article id="candidate-1">
          <h2>{{Candidate name}}</h2>
          <p><strong>Strong</strong> · <code>{{files}}</code></p>
          <div class="comparison">
            <section><h3>Before</h3><p class="seam">{{Current seam and evidence}}</p></section>
            <section><h3>After</h3><p class="deep">{{Proposed module and interface}}</p></section>
          </div>
          <p>{{Problem, solution, evidence and ADR trade-off}}</p>
        </article>
      </section>
      <section>
        <h2>Top recommendation</h2>
        <p><a href="#candidate-1">{{Candidate name}}</a>: {{Why this candidate first}}</p>
      </section>
    </main>
  </body>
</html>
```

## Candidate cards

Use one `<article>` per candidate. Name its files and strength (`Strong`, `Worth exploring`, `Speculative`). Give the problem, proposed solution, an evidence location, a Before / After diagram, and wins for locality, leverage or tests. Mark any ADR conflict and the reason to revisit it.

For a diagram, use labeled boxes, stacked bands or a tree in HTML, or inline SVG with a title and a text equivalent. Label each seam and leakage in text, not color alone. Keep diagrams readable in one column. The top recommendation names one candidate and links to its card.

Use the codebase-design terms: module, interface, depth, seam, adapter, leverage, locality. Prefer concrete wins such as “one interface, four fewer call sites.”
