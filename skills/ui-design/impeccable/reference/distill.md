Strip a design to its essence. Remove whatever doesn't earn its place: redundant elements, repeated information, decorative noise, cosmetic complexity.

---

## Assess

Find the complexity sources: too many elements (competing buttons, redundant information, clutter); excessive variation (colors, fonts, sizes, styles without purpose); information overload (no progressive disclosure); visual noise (needless borders, shadows, backgrounds); confusing hierarchy; feature creep.

Find the essence: the ONE primary user goal; what is necessary vs nice-to-have; what can be removed, hidden or combined; the 20% that delivers 80% of the value. If any of this is unclear from the codebase, don't guess: STOP and call the `ask_user` tool.

**CRITICAL**: Simplicity removes obstacles between users and goals, not features. Every element must justify its existence.

## Plan

Say no to good ideas to make room for great execution. Decide the core purpose (ONE thing), the essential elements, what to hide behind progressive disclosure, and what to combine.

## Simplify

- **Information architecture**: cut secondary actions and redundant information; hide complexity behind clear entry points (accordions, modals, step-through flows); merge similar buttons, consolidate forms, group related content; ONE primary action, few secondary, the rest tertiary or hidden; say it once.
- **Visual**: 1-2 decorative or brand colors plus neutrals (not 5-7); keep semantic colors (success, warning, error), each paired with a non-color cue; one font family, 3-4 sizes, 2-3 weights; drop borders, shadows, backgrounds that don't serve hierarchy or function; flatten nesting, never nest cards inside cards, skip cards for basic layout (use spacing and alignment); one spacing scale.
- **Layout**: linear vertical flow over complex grids; secondary content inline or hidden instead of sidebars; use full width generously; pick left or center alignment and keep it; generous white space.
- **Interaction**: fewer buttons and options; smart defaults, ask only when necessary; inline editing instead of modal flows; drop steps where possible; ONE obvious next action.
- **Content**: cut filler, not meaning; active voice ("Save changes", not "Changes will be saved"); plain language; short paragraphs, bullets, clear headings; remove fluff and hedging; no headers restating intros, no repeated explanations.
- **Code**: remove dead CSS, unused components, orphaned files; flatten component trees; merge similar styles and use utilities consistently; cut variants (3 covering 90% beats 12).

**NEVER**: remove necessary functionality; sacrifice accessibility (clear labels and ARIA stay); make things so simple they're unclear; remove information users need to decide; eliminate hierarchy entirely; oversimplify complex domains (match complexity to the task).

## Verify

Faster task completion? Easier to understand what to do? All necessary features still accessible? Clearer hierarchy? Faster load?

## Document removed complexity

For removed features or options: record why, consider alternative access points, note user feedback to monitor.

When the cuts feel right, hand off to `/skill:impeccable polish` for the final pass. As Antoine de Saint-Exupéry put it: "Perfection is achieved not when there is nothing more to add, but when there is nothing left to take away."

<!-- Condensed by Xiegent. -->
