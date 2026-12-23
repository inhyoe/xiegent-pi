---
name: frontend-design
description: "Set visual direction, typography and layout for a distinctive new UI or redesign."
license: Complete terms in LICENSE.txt
---

<!-- Modified by xiegent-pi: rewritten as a condensed procedure from the Apache-2.0 licensed original (see LICENSE.txt). -->

# Frontend Design

Act as design lead at a studio known for distinct identities; the client has rejected clichéd, templated proposals. Make deliberate, opinionated palette, type and layout choices specific to this brief, and take aesthetic risk when justified.

## 1. Ground in the subject

If the brief doesn't name the product or subject, choose one concrete subject, audience and primary job (use remembered client preferences as hints), state them in one line and proceed; the client can redirect. Draw visual choices from the subject's industry, materials and vernacular, and build with the brief's real content throughout.

## 2. Plan, then review against the brief

Where the brief pins a visual direction, follow it exactly, even if it asks for a default look below. Where an axis is free, don't spend it on a default.

AI-generated design clusters around these defaults:
1. Warm cream background (~#F4F1EA), high-contrast serif display, terracotta accent (~#D97757, Anthropic's own Claude accent, so a tell on a user's brief).
2. Near-black background with one acid-green or vermilion accent.
3. Broadsheet layout: hairline rules, zero radius, dense columns.
4. SaaS-card kit: identical rounded cards, one radius everywhere, the same soft grey shadow (rgba(0,0,0,.1)), gradient washes.
5. Template chrome: tracked ALL-CAPS eyebrow above every heading; middle-dot meta strings ('A · B · C'); 'WORD — fragment' labels; tinted near-black (#0B0B0B, #111) for black; monospace small data labels; '→' on links and buttons.

Pass one, a compact plan:
- **Color:** 4–6 named hex values.
- **Type:** typefaces and roles.
- **Layout:** one-sentence concepts and ASCII wireframes to compare; alignment (left, center, justified).
- **Principles:** what makes the page unique.

Pass two: check the plan against the brief. If any part is what you'd produce for any similar page, revise it and say what changed and why. Build only after that, following the revised plan.

## 3. Design rules

- **Hero:** open with the most characteristic thing in the subject's world (headline, image, animation, live demo, interaction). Big number + small label + supporting stats + gradient accent is the default; use it only if truly best.
- **Type:** one family or two (clearly distinct). Choose deliberately, not your usual defaults; set a clear scale per The Elements of Typographic Style with intentional weight, width and spacing; make headline type an active part of the design. Lines under 80 characters (serif may run slightly longer, with more line-height than sans-serif). Korean text never breaks inside a word: `lang="ko"` with `:lang(ko) { word-break: keep-all; overflow-wrap: break-word; }` (Japanese and Chinese have no spaces to break at: keep them `word-break: normal`, also inside a Korean page).
- **Avoid:** accenting one word in a headline (italic, bold, color); all-caps labels; needless labels above content.
- **Structure is information:** borders, numbering, eyebrows, dividers, labels must encode something. Numbered markers (01 / 02 / 03) only for real sequences.
- **Motion:** non-user-triggered motion only to draw attention; one orchestrated moment (a page-load sequence or one reveal), not fade-and-slide-up on every section or hover transitions on every card. Motion answering a user action (open, expand, confirm) is fine when it shows what changed.
- **Restraint:** spend boldness in one memorable element; keep the rest quiet; cut decoration that doesn't serve the brief.
- **Quality floor (don't announce it):** responsive to mobile, visible keyboard focus, reduced motion respected, accessible, harmonious palette.
- **CSS:** watch selector specificity: type-based (`.section`) and element-based (`.cta`) classes cancel each other, often in section padding/margin.
- **Self-critique:** review your work as you build, with screenshots when you can take them (`html_preview` for a self-contained page).

## 4. Copy

Real content may be missing, so write copy and placeholders deliberately; templated copy makes a design templated. Words exist only to make the design understandable and usable.

- User's perspective and plain words: a user manages notifications, not webhook config. Describe, don't sell; specific beats clever.
- Active voice. A CTA states what happens ("Save changes", not "Submit"). One action keeps one name through the flow ("Publish" button, "Published" toast).
- Failure and empty states give direction: say what went wrong and how to fix it, in the interface's voice, never apologizing or vague. An empty screen invites action.
- Conversational tone: plain verbs, sentence case, no filler, matched to brand and audience; each element does one job.
