---
name: visualize
description: Shows an answer to the user as one self-contained HTML page (chart, table, diagram, dashboard) opened in their browser. Use when an answer reads better as a page than as prose, such as comparing numbers, showing a trend or distribution, or laying out a flow or architecture. The lead computes the data and builds and previews the page itself. Not for building the user's own web app or UI code, and not for a short list or a single number that fits in a sentence.
---

<!-- Adapted from oh-my-openagent packages/omo-senpi/skills/visualize/SKILL.md (SUL-1.0); see NOTICE.md. -->

# Visualize

The page sits next to your reply and is read in a few seconds. It is worth making only when it is clearer than the paragraph it replaces.

## Who does what

Lead. Run steps 1 to 5 yourself; do not delegate the page to a child.

## Loop

Follow these steps in order. Do not show a page you have not looked at.

1. **Compute the data with code.** Use a script (node, python, or SQL) at the grain the reader needs, and keep it, because every number on the page must trace back to it. Pick the chart by the question it answers:
   - comparison: bars;
   - change over time: a line;
   - distribution: a histogram;
   - part of a whole: a stacked bar, used only when the parts are few.
2. **Build one self-contained page** under the constraints below. When redrawing a screen from code, first make a table per button and input (widget type, width, height, alignment) and fit the classes to the table.
3. **Preview and look.** Call `html_preview`. It returns screenshots in dark and light, at 800 px and at 390 px. Read all four and fix what you see:
   - clipped text;
   - unreadable colors;
   - overlapping labels;
   - an empty chart;
   - heading order, image alt text, input names, and a visible keyboard focus. A line starting `a11y:` in the result lists what to fix.

   Then preview again. Two or three rounds is normal.
4. **Show it** with `show_html_page`, which opens the page in the user's browser and returns its path.
5. **Reply with only what the page does not already say.** This is usually the conclusion and the file path.

## Constraints

- **No network.** Both tools refuse a page that loads a remote script, stylesheet, font, or image, and the page's security policy blocks any that slip through. Inline everything (`data:` URIs). Draw charts with hand-written SVG, because a CDN chart library would leave the chart blank.
- **Theme variables only.** Both tools inject these CSS custom properties for the dark and light themes:
  - `--background`, `--foreground`, `--muted`, `--muted-foreground`, `--card`, `--border`;
  - `--primary`, `--accent`, `--destructive`, `--warning`, `--success`;
  - `--chart-1` to `--chart-6`;
  - `--font-sans`, `--font-mono`, `--radius`.

  A literal color breaks in one of the two themes, so color through these variables only.
- **Fixed chart heights.** Give charts a fixed pixel height and a fluid width. An SVG stretched with `preserveAspectRatio="none"` also stretches its text, so put axis labels in HTML beside it.
- **Readable without scripts.** Put the figure itself in markup or SVG. Use scripts only for interaction such as tooltips or sorting.
- **Traceable.** Add a small, muted "How this was computed" block with the query or aggregation. State caveats next to the figure when they change how a number reads: dropped rows, a partial period, a small sample.
- **Designed empty and error states.** When there is no data or the computation failed, say so in the page's own style instead of leaving an empty frame.

## Before you show it

- The title states the finding, not the dataset name.
- Axis labels carry units, and numbers use `font-variant-numeric: tabular-nums` and a sensible precision.
- Nothing clips at 390 px.
- The series colors stay distinct in both themes.
