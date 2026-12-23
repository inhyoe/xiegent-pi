---
name: visualize
disable-model-invocation: true
description: Show comparisons, trends, distributions, flows or architecture as one HTML page when clearer than prose. Not for app UI or brief answers.
---

<!-- Adapted from oh-my-openagent packages/omo-senpi/skills/visualize/SKILL.md (SUL-1.0); see NOTICE.md. -->

# Visualize
Run steps 1 to 5 yourself; never delegate or show an uninspected page.

1. Compute at the reader's granularity. Keep the script or SQL behind every number. Compare with bars, trends with lines, distributions with histograms, few-part totals with stacked bars.
2. Build one standalone page. For screen reconstructions, first tabulate control type, width, height and alignment per button/input; match classes to it.
3. Inspect all four `html_preview` screenshots (dark/light × 800/390 px). Fix clipping, label overlap, empty charts, contrast, indistinct series and `a11y:` findings (headings, alt text, input names, keyboard focus); preview fixes again.
4. Open in the browser with `show_html_page`.
5. Reply only with what the page omits, typically the conclusion and returned path.

## Page requirements
- No network. Inline scripts, styles, fonts and images (data URIs). Draw SVG by hand; keep figures readable without scripts. Scripts only for interaction.
- Use injected theme variables only: `--background`, `--foreground`, `--muted`, `--muted-foreground`, `--card`, `--border`, `--primary`, `--accent`, `--destructive`, `--warning`, `--success`, `--chart-1` through `--chart-6`, `--font-sans`, `--font-mono`, `--radius`.
- Fixed pixel chart heights, fluid widths; put labels outside stretched SVG in HTML. Title states the finding. Label units; use sensible precision and `font-variant-numeric: tabular-nums`.
- Add a muted “How this was computed” query/aggregation. Put caveats beside affected figures. Style empty and failure states explicitly.
