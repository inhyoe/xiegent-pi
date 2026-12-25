Run systematic **technical** quality checks on a native app (`ios` / `android` / `adaptive`) and report them. Don't fix; document for other commands.

Code-level audit, not a design critique. Audit from source (SwiftUI / UIKit / Compose / React Native / Flutter); no browser tooling or `impeccable detect` applies. Score against the platform reference(s): [ios.md](ios.md) / [android.md](android.md), both for `adaptive`; read them first if Setup hasn't. The report skeleton mirrors [audit.md](audit.md); keep the two in sync when changing it.

## Diagnostic Scan

Score each of 5 dimensions 0-4.

### 1. Accessibility (VoiceOver / TalkBack)
Check: controls missing labels, traits/roles, or state announcements; illogical reading/focus order, unreachable controls, focus lost on navigation; fixed point sizes defeating Dynamic Type (iOS) or px instead of sp (Android), clipping at large sizes; touch targets <44 pt (iOS) / 48 dp (Android) or crammed; Reduce Motion ignored (parallax, large slides without crossfade); contrast failures in light or dark.
**Score**: 0 screen reader unusable · 1 major gaps · 2 labels exist, order/scaling breaks · 3 minor gaps · 4 labeled, ordered, scales, Reduce Motion honored.

### 2. Performance
Check: heavy launch work before first frame; long content without FlatList / LazyColumn / List recycling; synchronous work in scroll/gesture paths, dropped frames at 60/120 Hz; needless re-renders (React Native) or recompositions (Compose), missing memoization/keys; full-size images decoded for thumbnails, no caching; bloated JS bundle/binary, unused dependencies.
**Score**: 0 janky everywhere · 1 major (unvirtualized lists, slow launch) · 2 partial · 3 minor improvements possible · 4 fast launch, smooth scroll, lean.

### 3. Appearance & Theming
Check: raw hex instead of semantic system colors (iOS) / Material color roles (Android) / tokens; missing dark variants, poor dark contrast, quick inverts; Dynamic Color (Android 12+) lacking a static fallback or ignored where it fits; hand-rolled materials where system materials or tonal elevation are expected.
**Score**: 0 hard-coded everything · 1 minimal tokens · 2 inconsistent tokens · 3 minor hard-coded values · 4 semantic throughout, both appearances first-class.

### 4. Platform Conformance (CRITICAL)
Score against the loaded platform reference(s), including their slop tests. Check: broken system gestures (edge-swipe back disabled on iOS, predictive Back hijacked on Android); content under notch, Dynamic Island, home indicator, status bar, or keyboard; custom global nav, overloaded tab bars, iOS patterns on Android or vice versa; web-shaped controls (HTML-style buttons, custom toggles, hover-dependent affordances); mixed icon sets instead of SF Symbols / Material Symbols; repeated shortcuts or decorative patterns conflicting with the product, platform, or design system.
**Score**: 0 web port · 1 heavy violations (3-4 kinds) · 2 some (1-2 noticeable) · 3 subtle issues · 4 fully native.

### 5. Adaptivity
Check: tablet/iPad showing a scaled-up phone UI instead of size classes / window size classes; landscape clipping, ignored, or locked without reason; inputs hidden behind the keyboard, no inset adjustment; iPad Split View / Android multi-window breaking layout; hinge-unaware layouts on foldables (Android).
**Score**: 0 one size only · 1 landscape or tablet broken · 2 partial · 3 minor edge cases · 4 adapts across sizes, orientations, windowing.

## Generate Report

### Audit Health Score

| # | Dimension | Score | Key Finding |
|---|-----------|-------|-------------|
| 1 | Accessibility | ? | [most critical issue or "--"] |
| 2 | Performance | ? | |
| 3 | Appearance & Theming | ? | |
| 4 | Platform Conformance | ? | |
| 5 | Adaptivity | ? | |
| **Total** | | **??/20** | **[Rating band]** |

**Bands**: 18-20 Excellent (minor polish), 14-17 Good (address weak dimensions), 10-13 Acceptable (significant work), 6-9 Poor (major overhaul), 0-5 Critical (fundamental issues).

### Platform Conformance Verdict
**Start here.** Pass/fail: native app or ported website? List specific violations; be brutally honest.

### Executive Summary
Score and band; issue counts by P0/P1/P2/P3; top 3-5 issues; next steps.

### Detailed Findings by Severity
Tag every issue:
- **P0 Blocking**: prevents task completion; fix immediately
- **P1 Major**: significant difficulty or platform-guideline violation; fix before release
- **P2 Minor**: workaround exists; next pass
- **P3 Polish**: no real user impact; if time permits

Per issue: **[P?] name** · **Location** (screen, file, line) · **Category** (Accessibility / Performance / Theming / Conformance / Adaptivity) · **Impact** · **Guideline** (HIG / Material rule, if any) · **Recommendation** · **Suggested command** (from Rules below).

### Patterns & Systemic Issues
Recurring problems, e.g. "Hard-coded colors appear in 15+ screens, should use semantic colors"; "Touch targets consistently below 44 pt throughout the tab bar and list rows".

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

After delivering the report in chat (saving never replaces that), save a copy from the score table through Recommended Actions to a temp file, and write the scores JSON to a second temp file with your file-writing tool. With only a shell, use a quoted heredoc (`<<'IMPECCABLE_META'`). Run the write command, then delete both temp files:

```json
{"target":"<user phrasing, or .>","total_score":<n>,"max_score":20,"p0_count":<n>,"p1_count":<n>,"p2_count":<n>,"p3_count":<n>}
```

```bash
sh "<skill-base-dir>/scripts/impeccable" audit-storage write '<resolved target, or . for the whole project>' <temp-file> --meta <meta-file>
```

Mention the written path in one line; on `REPORTS OFF:` (the project opted out) say nothing.

<!-- Condensed by Xiegent. -->
