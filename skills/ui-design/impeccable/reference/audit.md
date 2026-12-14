Run systematic **technical** quality checks and report them. Don't fix; document for other commands.

Code-level audit, not a design critique: check what is measurable in the implementation.

**Web only.** Native (`ios` / `android` / `adaptive`) routes to [audit.native.md](audit.native.md); if the project is native, switch now.

## Diagnostic Scan

Score each of 5 dimensions 0-4.

### 1. Accessibility
Check: text contrast <4.5:1 (7:1 AAA); `prefers-reduced-motion` needs an intentional alternative that preserves state change and hierarchy (flag a global `0.01ms` kill that destroys useful feedback, flashing above threshold, motion that blocks focus, reading, or task completion); missing ARIA roles/labels/states; missing focus indicators, illogical tab order, keyboard traps; heading hierarchy, missing landmarks, divs instead of buttons; missing/poor alt text; unlabeled inputs, poor error messaging, missing required indicators.
**Score**: 0 fails WCAG A · 1 major gaps · 2 partial, significant gaps · 3 WCAG AA mostly met · 4 AA fully met, approaches AAA.

### 2. Performance
Check: layout thrashing (read/write layout properties in loops); casual layout-property animation, unbounded blur/filter/shadow, visibly dropped frames; images without lazy loading, unoptimized assets; broad or resting `will-change` (a targeted hint for known expensive animations, not a baseline); unnecessary imports/dependencies; unnecessary re-renders, missing memoization.
**Score**: 0 severe · 1 major (no lazy loading, expensive animations) · 2 partial · 3 mostly optimized · 4 fast, lean.

### 3. Theming
Check: hard-coded colors outside tokens; missing dark variants or poor dark contrast; wrong or mixed tokens; values that don't update on theme change.
**Score**: 0 hard-coded everything · 1 minimal tokens · 2 tokens used inconsistently · 3 minor hard-coded values · 4 full token system, dark mode works.

### 4. Responsive Design
Check: fixed widths breaking mobile; touch targets <44x44px; **broken touch interaction**: custom sliders, drag surfaces, scrollable control strips whose primary gesture fails under touch, swallows page scroll or loses the drag to it, or stays stuck after an interrupted gesture. Code tells: mouse-only handlers, no `touch-action` on a pointer-event drag surface, drag state nothing clears on cancel, lost capture, or blur. Exercise the gesture when a browser tool can synthesize touch (a rendered viewport proves layout, not the gesture), then say what produced the evidence (emulated viewport, synthesized touch, which engine, physical device) and what stayed untested. Also: horizontal overflow on narrow viewports; layouts breaking with larger text; missing mobile/tablet breakpoints.
**Score**: 0 desktop-only · 1 major failures · 2 mobile works, rough edges · 3 minor touch/overflow issues · 4 fluid, all viewports, proper targets, gestures work under touch.

### 5. Implementation Integrity (CRITICAL)
Run the bundled detector and verify each finding in context. Look for repeated shortcuts, design-system drift, misleading or decorative content, structure interchangeable with an unrelated product. Keep deterministic findings apart from visual judgment; call out false positives.
**Score**: 0 systemic drift · 1 major repeated failures · 2 several verified issues · 3 minor isolated issues · 4 coherent and intentional.

## Generate Report

### Audit Health Score

| # | Dimension | Score | Key Finding |
|---|-----------|-------|-------------|
| 1 | Accessibility | ? | [most critical a11y issue or "--"] |
| 2 | Performance | ? | |
| 3 | Theming | ? | |
| 4 | Responsive Design | ? | |
| 5 | Implementation Integrity | ? | |
| **Total** | | **??/20** | **[Rating band]** |

**Bands**: 18-20 Excellent (minor polish), 14-17 Good (address weak dimensions), 10-13 Acceptable (significant work), 6-9 Poor (major overhaul), 0-5 Critical (fundamental issues).

### Implementation Integrity Verdict
**Start here.** Pass/fail: does the implementation express a coherent product-specific system? Cite verified evidence and detector findings.

### Executive Summary
Score and band; issue counts by P0/P1/P2/P3; top 3-5 issues; next steps.

### Detailed Findings by Severity
Tag every issue:
- **P0 Blocking**: prevents task completion; fix immediately
- **P1 Major**: significant difficulty or WCAG AA violation; fix before release
- **P2 Minor**: workaround exists; next pass
- **P3 Polish**: no real user impact; if time permits

Per issue: **[P?] name** · **Location** (component, file, line) · **Category** (Accessibility / Performance / Theming / Responsive / Implementation Integrity) · **Impact** · **WCAG/Standard** (if any) · **Recommendation** · **Suggested command** (from Rules below).

### Patterns & Systemic Issues
Recurring problems, e.g. "Hard-coded colors appear in 15+ components, should use design tokens"; "Touch targets consistently too small (<44px) throughout mobile experience".

### Positive Findings
Practices to keep and replicate.

## Recommended Actions

List commands in priority order (P0, P1, P2):
1. **[P?] `/command-name`**: what to fix (specific context)
2. **[P?] `/command-name`**: ...

**Rules**: Only recommend from: /impeccable adapt, /impeccable animate, /impeccable audit, /impeccable bolder, /impeccable clarify, /impeccable colorize, /impeccable critique, /impeccable delight, /impeccable distill, /impeccable document, /impeccable harden, /impeccable layout, /impeccable onboard, /impeccable optimize, /impeccable overdrive, /impeccable polish, /impeccable quieter, /impeccable shape, /impeccable typeset. Map findings to the best fit. End with `/impeccable polish` if any fix was recommended.

Then tell the user:

> You can ask me to run these one at a time, all at once, or in any order you prefer.
>
> Re-run `/impeccable audit` after fixes to see your score improve.

**IMPORTANT**: Thorough but actionable; many P3 issues are noise.

**NEVER**: report issues without impact; give generic recommendations; skip positive findings; skip prioritization (not everything is P0); report unverified false positives.

<!-- Condensed by Xiegent. -->
