Run systematic **technical** quality checks and report them. Don't fix; document for other commands.

Code-level audit, not a design critique: check what is measurable in the implementation.

**Web only.** Native (`ios` / `android` / `adaptive`) routes to [audit.native.md](audit.native.md); if the project is native, switch now.

## Diagnostic Scan

Score each of 5 dimensions 0-4. When the app cannot run and committed visual-regression goldens or screenshot fixtures exist, inspect them and verify their freshness against current tokens, CSS, components, or assets.

### 1. Accessibility
Check: text contrast <4.5:1, or <3:1 for large text (7:1 AAA); `prefers-reduced-motion` needs an intentional alternative that preserves state change and hierarchy (flag a global `0.01ms` kill that destroys useful feedback, flashing above threshold, motion that blocks focus, reading, or task completion); missing ARIA roles/labels/states; missing focus indicators, illogical tab order, keyboard traps; heading hierarchy, missing landmarks, divs instead of buttons; missing/poor alt text; unlabeled inputs, poor error messaging, missing required indicators.
**Score**: 0 fails WCAG A · 1 major gaps · 2 partial, significant gaps · 3 WCAG AA mostly met · 4 AA fully met, approaches AAA.

### 2. Performance
Check: layout thrashing (read/write layout properties in loops); casual layout-property animation, unbounded blur/filter/shadow, visibly dropped frames; images without lazy loading, unoptimized assets; broad or resting `will-change` (a targeted hint for known expensive animations, not a baseline); unnecessary imports/dependencies; unnecessary re-renders, missing memoization.
**Score**: 0 severe · 1 major (no lazy loading, expensive animations) · 2 partial · 3 mostly optimized · 4 fast, lean.

### 3. Theming
Check: hard-coded colors outside tokens; missing dark variants or poor dark contrast; wrong or mixed tokens; values that don't update on theme change.
**Score**: 0 hard-coded everything · 1 minimal tokens · 2 tokens used inconsistently · 3 minor hard-coded values · 4 full token system, dark mode works.

### 4. Responsive Design
Check: fixed widths breaking mobile; touch targets <44x44px (WCAG AA SC 2.5.8 requires at least 24x24 CSS px unless an exception applies: spacing, an equivalent control, inline text, user-agent styling, or an essential size; spacing passes when a 24 CSS px circle centered on the target's bounding box overlaps no other target and no other undersized target's circle); **broken touch interaction**: custom sliders, drag surfaces, scrollable control strips whose primary gesture fails under touch, swallows page scroll or loses the drag to it, or stays stuck after an interrupted gesture. Code tells: mouse-only handlers, no `touch-action` on a pointer-event drag surface, drag state nothing clears on cancel, lost capture, or blur. Exercise the gesture when a browser tool can synthesize touch (a rendered viewport proves layout, not the gesture), then say what produced the evidence (emulated viewport, synthesized touch, which engine, physical device) and what stayed untested. Also: horizontal overflow on narrow viewports; layouts breaking with larger text; missing mobile/tablet breakpoints.

**RTL**: check physical directional properties only on pages that declare `dir="rtl"` on `<html>` or `<body>`. `lang` never sets direction, but an RTL-script `lang` (`ar`, `fa`, `ur`, `ps`, `ckb`, `he`, `yi`, `ug`, `sd`, `dv`) without an explicit `dir` is a signal worth noting. Each item is a signal to verify in the rendered result; flag it only where the rendering is actually wrong:
- **Physical properties**: left/right `margin`, `padding`, `text-align`, `float`, `border` where logical equivalents (`margin-inline-start/end`, `text-align: start/end`, and so on) are expected. An override like `[dir="rtl"] .x { margin-right:1rem }` is correct only when it also clears the conflicting base property (`margin-left: 0`); otherwise both apply.
- **Physical positioning**: `left:` / `right:` instead of `inset-inline-start` / `inset-inline-end`. `left:50%; transform:translateX(-50%)` centers correctly in both directions; swapping in `inset-inline-start` there breaks it because `translateX` does not mirror.
- **Directional icons**: arrows and chevrons pointing the wrong way for the reading order. An RTL-only page may ship assets already drawn correctly, so judge the rendered icon, not a missing `scaleX(-1)`.

**Score**: 0 desktop-only · 1 major failures · 2 mobile works, rough edges · 3 minor touch/overflow issues · 4 fluid, all viewports, proper targets, gestures work under touch. On RTL-declared pages, reduce by 1 for pervasive rendered RTL failures.

### 5. Implementation Integrity (CRITICAL)
Run the bundled detector and verify each finding in context. Look for repeated shortcuts, design-system drift, misleading or decorative content, structure interchangeable with an unrelated product. Keep deterministic findings apart from visual judgment; call out false positives.

**Desktop apps** (Electron, NW.js, CEF, WebView2): launch the app with a local DevTools port (`--remote-debugging-port=9222`, or `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` for WebView2; keep it on 127.0.0.1, never exposed), seed the state to audit, keep the window on screen (a hidden one skips the pixel contrast reads), then run `sh "<skill-base-dir>/scripts/impeccable" detect --cdp 9222 --target '<part of the page URL or title>' --json`. It returns the same JSON as a URL scan. Take screenshots over CDP when you have tooling for it, and leave the window as you found it. Tauri on macOS (WKWebView) and Linux (WebKitGTK) expose no CDP: scan the source and say the rendered check did not run.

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
1. **[P?] `/skill:impeccable <command>`**: what to fix (specific context)
2. **[P?] `/skill:impeccable <command>`**: ...

**Rules**: Only recommend from: /skill:impeccable adapt, /skill:impeccable animate, /skill:impeccable audit, /skill:impeccable bolder, /skill:impeccable clarify, /skill:impeccable colorize, /skill:impeccable critique, /skill:impeccable delight, /skill:impeccable distill, /skill:impeccable document, /skill:impeccable harden, /skill:impeccable layout, /skill:impeccable onboard, /skill:impeccable optimize, /skill:impeccable overdrive, /skill:impeccable polish, /skill:impeccable quieter, /skill:impeccable shape, /skill:impeccable typeset. Map findings to the best fit. End with `/skill:impeccable polish` if any fix was recommended.

Then tell the user:

> You can ask me to run these one at a time, all at once, or in any order you prefer.
>
> Re-run `/skill:impeccable audit` after fixes to see your score improve.

Keep P3s few: a long tail of minor issues buries the ones that matter.

**NEVER**: report issues without impact; give generic recommendations; skip positive findings; skip prioritization (not everything is P0); report unverified false positives.

## Save the Report

After delivering the report in chat (saving never replaces that), save a copy from the score table through Recommended Actions to a temp file, and write the scores JSON to a second temp file with your file-writing tool. Never put page text such as the title inside a shell command; with only a shell, use a quoted heredoc (`<<'IMPECCABLE_META'`). Run the write command, then delete both temp files:

```json
{"target":"<user phrasing, or .>","title":"<page title, or empty>","total_score":<n>,"max_score":20,"p0_count":<n>,"p1_count":<n>,"p2_count":<n>,"p3_count":<n>}
```

```bash
sh "<skill-base-dir>/scripts/impeccable" audit-storage write '<resolved target, or . for the whole project>' <temp-file> --meta <meta-file>
```

`title` is the observed `<title>` or first h1, or empty when unknown. Mention the written path in one line and pass any `Saved to Impeccable: <url>` or `Not saved to Impeccable: <reason>` line on word for word; on `REPORTS OFF:` (the project opted out) say nothing.

<!-- Condensed by Xiegent. -->
