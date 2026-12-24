---
name: accessibility
disable-model-invocation: true
description: "Audit and improve web accessibility to WCAG 2.2, including keyboard navigation and screen reader support."
license: MIT
metadata:
  author: web-quality-skills
  version: "2.0"
---

# Accessibility (a11y)

Target: WCAG 2.2 AA (all applicable A and AA criteria must pass; AAA is optional).

The rules below are enough for a design spec. Read [references/A11Y-PATTERNS.md](references/A11Y-PATTERNS.md) only when you write or fix markup or script for a linked pattern, or need the full criteria list by level (a conformance audit, or a spec that names every applicable criterion).

## Audit workflow

With a rendered page:

1. If Chrome DevTools MCP is available, run a Lighthouse Accessibility audit (`lighthouse_audit`). Use mobile navigation mode for public pages, snapshot mode when reloading would lose authenticated or user-created state.
2. Locate the component or template from the failed audit nodes; don't grep the repo for generic patterns.
3. Inspect the accessibility tree (`take_snapshot` when available) for names, roles, states, landmarks and headings. Walk the affected flow with the keyboard.
4. Fix the source, then re-run the same audit and interaction.

Without those browser tools, use an already installed Lighthouse or axe runner if available and do the manual checks below. With no audit runner, use the browser's computed styles and accessibility tree, observe keyboard and screen-reader behavior, and check contrast against the actual backgrounds. Report checks you could not run; source inspection alone does not establish AA conformance.

Automation finds only a subset of barriers: a score of 100 is not conformance, and a low score is no substitute for issue-level evidence.

## Rules by principle (POUR)

### Perceivable

- **Text alternatives (1.1):** informative images get descriptive `alt`; decorative ones `alt=""`; complex ones add `aria-describedby` to a `<figcaption>`. Icon-only buttons need `aria-label` or visually hidden text, with the icon `aria-hidden="true"`.
- **Media (1.2):** video gets `<track kind="captions">` (and `descriptions`); audio gets a transcript.
- **Contrast (1.4.3, 1.4.6, 1.4.11):**

| Element | AA | AAA |
|---|---|---|
| Normal text (not large-scale) | 4.5:1 | 7:1 |
| Large text (18pt or more; 14pt or more if bold; CJK equivalent) | 3:1 | 4.5:1 |
| Essential UI components and graphics (non-text contrast) | 3:1 | 3:1 (additional AAA focus criteria apply) |

[WCAG large-scale text](https://www.w3.org/TR/WCAG22/#dfn-large-scale) means at least 18pt (24 CSS px) regular or 14pt bold (18⅔ CSS px), or the equivalent size for Chinese, Japanese and Korean (CJK) fonts. Do not round down the threshold or the ratio. Regular text at 20 CSS px and 3.5:1 fails AA; it needs at least 4.5:1. Apply the text contrast exceptions only when the criterion permits them.

- **Color alone** never carries meaning: pair it with an icon and text (error: `aria-invalid="true"` + `aria-describedby` to a message).

```css
.visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
```

### Operable

- **Keyboard (2.1):** use native `<button>`, `<a href>`, form controls (Enter/Space, focus, semantics come free). Only for a non-native element (`div role="button"`) add `tabindex="0"` and a `keydown` handler for Enter/Space (`preventDefault`); never add it to a native button (double trigger).
- **No keyboard traps:** Tab must enter and leave every component. For dialogs use native `<dialog>` or the [modal focus trap pattern](references/A11Y-PATTERNS.md#modal-focus-trap).
- **Focus visible (2.4.7):** never `outline: none` alone. Use `:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }`; a custom color needs ≥3:1 against every background it lands on.
- **Focus not obscured (2.4.11, new in 2.2):** focus must not be entirely hidden by sticky headers, footers or panels (AAA 2.4.12: no part hidden). Use `scroll-padding-top`/`scroll-padding-bottom` on the scroll container (or `scroll-margin` on the targets).
- **Skip links (2.4.1):** see the [skip link pattern](references/A11Y-PATTERNS.md#skip-link).
- **Target size (2.5.8, new in 2.2):** ≥24×24 CSS px (AA); recommended 44×44. Exceptions: inline text links, browser-sized controls, targets whose 24px circle overlaps no other target.
- **Dragging (2.5.7, new in 2.2):** every drag needs a single-pointer alternative; see the [dragging movements pattern](references/A11Y-PATTERNS.md#dragging-movements).
- **Timing (2.2):** let users extend time limits (e.g. "Extend session" / "Log out" before expiry).
- **Motion (2.3):** honor reduced motion:

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important; scroll-behavior: auto !important; }
}
```

### Understandable

- **Language (3.1.1):** `<html lang="en">`; mark changes with `lang` on the span.
- **Consistent navigation (3.2.3):** same nav order on every page; `aria-current="page"` on the current link.
- **Consistent help (3.2.6, new in 2.2):** repeated help mechanisms keep the same relative order.
- **Form labels (3.3.2):** every input has an associated label; see [form labels](references/A11Y-PATTERNS.md#form-labels).
- **Errors (3.3.1, 3.3.3):** announce with `role="alert"` or `aria-live`, set `aria-invalid="true"`, focus the first error on submit; see [error handling](references/A11Y-PATTERNS.md#error-handling).
- **Redundant entry (3.3.7, new in 2.2):** auto-populate or offer earlier values (e.g. "Same as billing address"). Exceptions: security re-confirmation, expired content.
- **Accessible authentication (3.3.8, new in 2.2):** no cognitive function test (remembering a password, solving a puzzle) unless one holds: paste/autofill works (`autocomplete="current-password"`); an alternative exists (passkey, SSO, email link); or the test is object recognition or personal content (AA only; AAA drops this).

### Robust

- **ARIA (4.1.2):** native element first (`<button>`, `<input type="checkbox">`) over `div` with roles. When ARIA is needed, use correct roles and states; see [ARIA tabs](references/A11Y-PATTERNS.md#aria-tabs).
- **Live regions (4.1.3):** announce dynamic changes without moving focus; see [live regions](references/A11Y-PATTERNS.md#live-regions-and-notifications).

## Manual checklist

- [ ] Keyboard: Tab through the whole page, activate with Enter/Space
- [ ] Screen reader: VoiceOver (Mac), NVDA (Windows) or TalkBack (Android); shortcuts in [screen reader commands](references/A11Y-PATTERNS.md#screen-reader-commands)
- [ ] Usable at 200% zoom
- [ ] Windows High Contrast Mode
- [ ] `prefers-reduced-motion: reduce`
- [ ] Focus order logical and matches visual order
- [ ] Targets ≥24×24 CSS px

## Common issues by impact

- **Critical (fix immediately):** missing form labels; missing alt text; insufficient contrast; keyboard traps; no focus indicators.
- **Serious (fix before launch):** missing page language; missing heading structure; non-descriptive link text; auto-playing media; missing skip links.
- **Moderate (fix soon):** missing ARIA labels on icons; inconsistent navigation; missing error identification; timing without controls; missing landmarks.

## References

[WCAG 2.2 Quick Reference](https://www.w3.org/WAI/WCAG22/quickref/), [WAI-ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/), [Deque axe Rules](https://dequeuniversity.com/rules/axe/).
