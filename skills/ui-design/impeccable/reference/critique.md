### Purpose

Resolve one target, run two independent assessments, synthesize a critique, persist a snapshot, ask what to improve next. The chat report is the deliverable; the snapshot is its archive.

### Hard Invariants

- Assessment A (design review) and B (detector/browser evidence) are both required.
- Run A and B as two isolated sub-agents whenever a sub-agent/Task tool is exposed. Inline is allowed ONLY when none exists (or the user declined, on harnesses that ask) and is a degraded run.
- Any degraded run: the report's first line is `⚠️ DEGRADED: single-context (<reason>)`. A silent degraded critique is a failed critique.
- A finishes before detector output enters the parent context (it anchors judgment).
- A skipped detector fails the run unless `impeccable detect` is missing or crashes after a real attempt.
- Viewable targets get browser inspection when available.
- A local server started for visualization runs in the background, has a recorded stop method, and is stopped before the final report unless the user asks to keep it.
- Claim a user-visible overlay only if script injection succeeded and the detector ran in the page.
- The question is the LAST thing in the response: full report first, then ask, nothing after (prose after a structured question is withheld until answered).
- A run ending with neither targeted questions nor a literal `Questions skipped: <reason>` line is incomplete.

### Setup

1. Resolve the target to a file path or URL; prefer a source path over a dev-server URL (the homepage → `site/pages/index.astro` or `index.html`; the settings modal → its component file; this page → current URL or source file).
2. Confirm the slug (never hand-write one; later commands derive it from the target):
   ```bash
   sh "<skill-base-dir>/scripts/impeccable" critique-storage slug "<resolved-path-or-url>"
   ```
   Non-zero exit: skip persistence and trend, continue the critique.
3. Read `.impeccable/critique/ignore.md` if present; drop matching findings silently. It is the only prior-run input.

### Assessment Orchestration

- Spawn A and B as separate, parallel, mutually blind sub-agents whenever a sub-agent/Task tool is exposed (mandatory; speed is no excuse). "Unavailable" means only: no such tool in this session, or the user declined.
- Only if unavailable: run sequentially (finish and record A, then B, then synthesize) and emit the degraded banner.
- Show the user nothing until synthesis. Declare the path in the report header.
- With browser automation, each assessment opens its own new tab; never reuse one.

### Assessment A: Design Review

Read source and inspect the live page (if a browser exists) as a design director. Judge design specificity before seeing detector output.

Evaluate: design specificity (grounded in this product, or reusable by an unrelated one?); holistic design (hierarchy, IA, emotional fit, discoverability, composition, typography, color, accessibility, states, copy, edge cases); cognitive load ([Cognitive Load Assessment](#cognitive-load-assessment): checklist failures, decision points with >4 options); emotional journey (peak-end, valleys, reassurance at high stakes); Nielsen heuristics ([Heuristics Scoring Guide](#heuristics-scoring-guide): score all 10, 0-4, `n/a` where the mode rule allows).

Return: specificity verdict, heuristic scores, cognitive load, emotional journey, 2-3 strengths, 3-5 priority issues, persona red flags, minor observations, provocative questions.

### Assessment B: Detector + Browser Evidence

Mandatory; isolated from A until both finish.

```bash
sh "<skill-base-dir>/scripts/impeccable" detect --json [target]
```

- Target = markup files/directories, never CSS-only files. URLs: skip the CLI, use browser visualization. 500+ scannable files: narrow scope or ask.
- Exit 0 = clean, 2 = findings. Entrypoint missing or failing to load: report the scan unavailable, continue with browser/manual review.

Browser visualization is required for viewable targets when a browser exists. Use a localhost URL for local files (avoid `file://` unless supported):
1. Fresh tab, navigate. Prefer the harness's native screenshot path over a hand-rolled Playwright/Puppeteer script.
2. Preflight injection: set `document.title` and append a `<script>` tag (read-only evaluate does not count).
3. No mutation → skip live server, presentation, injection; report the fallback signal.
4. Otherwise: start `sh "<skill-base-dir>/scripts/impeccable" live-server --background`, present the browser if supported, label `[Human]`, scroll top, inject `http://localhost:PORT/detect.js`, wait 2-3 s, read `impeccable` console messages, stop the server.
5. Multi-view targets: inject on 3-5 representative pages.

Return: CLI findings JSON/counts, console findings, false positives, skipped/failed browser steps with reasons. Reuse usable CLI findings in the parent; rerun `impeccable detect` only if B failed, was truncated, or omitted count, rule names, or file locations.

### Generate Combined Critique Report

Synthesize, don't concatenate: where LLM and detector agree, where the detector caught what the LLM missed, which detector findings are false positives. Present the full report in chat, never a summary plus a link. Sections in order:

**Report header provenance** (first line):
- `Method: dual-agent (A: <agent-id> · B: <agent-id>)`
- or `⚠️ DEGRADED: single-context (<reason, e.g. no sub-agent tool exposed>)`

**Design Health Score** ([Heuristics Scoring Guide](#heuristics-scoring-guide)):

| # | Heuristic | Score | Key Issue |
|---|-----------|-------|-----------|
| 1 | Visibility of System Status | ? | [specific finding or "n/a" if solid] |
| 2 | Match System / Real World | ? | |
| 3 | User Control and Freedom | ? | |
| 4 | Consistency and Standards | ? | |
| 5 | Error Prevention | ? | |
| 6 | Recognition Rather Than Recall | ? | |
| 7 | Flexibility and Efficiency | ? | |
| 8 | Aesthetic and Minimalist Design | ? | |
| 9 | Error Recovery | ? | |
| 10 | Help and Documentation | ? | |
| **Total** | | **??/[applicable max]** | **[Rating band]** |

- Max = 4 × heuristics scored (/40 for all ten, /32 with two `n/a`); never print `/40` over a partial set.
- Scores are honest: 4 = genuinely excellent; most real interfaces land 20-32/40.
- Mode applicability: heuristics 7 and 10 may be `n/a` on Persuade and Experience surfaces (landing pages, campaigns, portfolios, bodies of work), as may any heuristic that genuinely cannot apply. Write `n/a` with a one-line reason and renormalize (e.g. **24/32**). The snapshot records the applicable maximum and which heuristics were `n/a`.

**Design Specificity Verdict** (start here): authored for this product, or category-interchangeable?
- LLM assessment (unanchored): coherence, structural sameness, interchangeable choices, missed product character.
- Deterministic scan: detector counts and file locations, what it caught that you missed, false positives.
- Visual overlays (if injection succeeded): overlays are visible in the **[Human]** tab; summarize console output. If injection failed, say no reliable overlay exists and give the fallback signal.

**Overall Impression**: gut reaction, what works, the single biggest opportunity.
**What's Working**: 2-3 specific strengths with why.
**Priority Issues**: 3-5, by importance, each tagged P0-P3 ([severity](#issue-severity-p0p3)):
- **[P?] What** · **Why it matters** · **Fix** (concrete) · **Suggested command**, one of: /impeccable adapt, /impeccable animate, /impeccable audit, /impeccable bolder, /impeccable clarify, /impeccable colorize, /impeccable critique, /impeccable delight, /impeccable distill, /impeccable document, /impeccable harden, /impeccable layout, /impeccable onboard, /impeccable optimize, /impeccable overdrive, /impeccable polish, /impeccable quieter, /impeccable shape, /impeccable typeset

**Persona Red Flags** ([Personas](#persona-based-design-testing)): pick 2-3 personas via the selection table; if `CLAUDE.md` has a `## Design Context` section from `impeccable init`, add 1-2 project-specific personas. Walk the primary action per persona and name what broke, with exact elements. Example style:
**Alex (Power User)**: No keyboard shortcuts detected. Form requires 8 clicks for primary action. Forced modal onboarding. High abandonment risk.
**Jordan (First-Timer)**: Icon-only nav in sidebar. Technical jargon in error messages ("404 Not Found"). No visible help. Will abandon at step 2.

**Minor Observations**: quick notes.
**Questions to Consider**: provocative ("What if the primary action were more prominent?", "Does this need to feel this complex?", "What would a confident version of this look like?").

Style: direct, specific ("the submit button"), say why it hurts users, concrete fixes (no "consider exploring"), prioritize ruthlessly, don't soften.

### Deliver the Report

Write the full report into the chat response before any persistence. A report composed only into the persistence file means the run produced nothing; persistence copies a report already delivered. After persistence, continue with the trend line and the close.

### Persist the Snapshot

Skip if the Setup slug was null. Otherwise:

1. Write the full report (heuristic table through questions; stop before "Ask the User") to a temp body file.
2. Write, passing metadata as JSON:
   ```bash
   IMPECCABLE_CRITIQUE_META='{"target":"<user phrasing>","total_score":<n>,"max_score":<n>,"na_heuristics":"<comma-separated numbers, or empty>","p0_count":<n>,"p1_count":<n>}' \
     sh "<skill-base-dir>/scripts/impeccable" critique-storage write "<resolved target>" <body-file>
   ```
   `max_score` is the applicable maximum (40 if all applied). For local files the helper also records a content fingerprint so polish can tell assessed bytes from later edits. It prints the written path. Leave that file; polish closes it.
3. Delete the temp body file whether the write succeeded or failed; on failure to delete, mention `temp-file cleanup failed: <reason>` and continue.
4. Read the trend:
   ```bash
   sh "<skill-base-dir>/scripts/impeccable" critique-storage trend "<resolved target>" 5
   ```
5. After the report and before the questions, print one line:
   > **Trend for `<slug>` (last 5 runs): 24 → 28 → 32 → 29 → 32 (out of 40)**
   > Wrote `.impeccable/critique/<filename>`.

   Same `max_score` across entries: state it once. Different: print each with its own denominator (`24/32 → 30/40`) and note the sets differ, so it is not like-for-like. Missing `max_score` on an old entry = 40. First run: "First run for this target, no trend yet."
6. Go to Ask the User; persistence is not an ending.

Don't show the helper's JSON. Failures here never block the flow: print the error, move on.

### Ask the User

In the same message as the report, report first and questions last (never split across turns), STOP and call AskUserQuestion with questions tied to actual findings (never generic "who is your audience?"). Pick from:
1. **Priority direction**: which category first, offering the top 2-3 found.
2. **Design intent**: if tone mismatched, was it intentional? Offer 2-3 tonal directions.
3. **Scope**: "Top 3 only", "All issues", "Critical issues only".
4. **Constraints** (optional): anything off-limits.

Ask 2-4 questions, each with 2-3 concrete options. Skipping is allowed only with **fewer than 3 Priority Issues** (count them); then print the literal line `Questions skipped: <reason>` naming the count. At 3+ the questions are required. Ending with only open-ended questions, or with neither questions nor the skip line, fails the run.

### Recommended Actions

After the user answers, give a prioritized action summary:

1. **`/command-name`**: what to fix (specific context from findings)
2. **`/command-name`**: ...

Rules:
- Only commands from the Suggested-command list above; order by the user's priorities, then impact.
- Each item carries enough context for the command to focus; map every Priority Issue to a command; skip commands that address nothing.
- Respect limited scope and off-limits areas.
- End with `/impeccable polish` if any fix was recommended.

Then tell the user:

> You can ask me to run these one at a time, all at once, or in any order you prefer.
>
> Re-run `/impeccable critique` after fixes to see your score improve.

---

## Reference Material

### Cognitive Load Assessment

Load types: **intrinsic** (the task; structure it with steps, defaults, progressive disclosure, grouping), **extraneous** (bad design: mental-map navigation, unclear labels, clutter, inconsistent patterns, needless steps; eliminate), **germane** (learning effort; support with consistent patterns, confirming feedback, onboarding through action).

**Checklist** (each failure counts):
- [ ] **Single focus**: primary task free of competing elements?
- [ ] **Chunking**: groups of ≤4 items?
- [ ] **Grouping**: related items visually grouped (proximity, borders, shared background)?
- [ ] **Visual hierarchy**: most important thing immediately clear?
- [ ] **One thing at a time**: one decision before the next?
- [ ] **Minimal choices**: ≤4 visible options at any decision point?
- [ ] **Working memory**: no need to remember a previous screen?
- [ ] **Progressive disclosure**: complexity revealed only when needed?

0–1 failures = low load; 2–3 = moderate (address soon); 4+ = high (critical).

**Working memory rule**: ≤4 items at once (Cowan, 2001). ≤4 manageable; 5–7 consider grouping or disclosure; 8+ overloaded (users skip, misclick, abandon). Applications: 1 primary + 1–2 secondary actions, rest in a menu; ≤5 top-level nav items; long articles get one reading path with related links gathered in one block at the end; documentation sidebars show ≤4 siblings per level; portfolio/gallery indexes ask one decision per screen, not filter+sort+tag at once.

**Violations and fixes**:
1. Wall of Options (10+ choices, no hierarchy): group, highlight recommended, disclose progressively.
2. Memory Bridge (step 1 info needed at step 3): keep context visible or repeat it.
3. Hidden Navigation: show current location (breadcrumbs, active states, progress).
4. Jargon Barrier: plain language; define unavoidable terms inline.
5. Visual Noise Floor (equal weight everywhere): one primary, 2–3 secondary, rest muted.
6. Inconsistent Pattern: same action, same UI.
7. Multi-Task Demand (reading+deciding+navigating at once): sequence the steps.
8. Context Switch (jumping screens/tabs/modals for one decision): co-locate what each decision needs.

### Heuristics Scoring Guide

Score Nielsen's 10 heuristics 0–4; a 4 is genuinely excellent. Common scale: 0 = absent/broken, 1 = mostly failing, 2 = partial with major gaps, 3 = good with minor gaps, 4 = excellent throughout. Specifics per heuristic:

1. **Visibility of System Status**: loading indicators; confirmation of save/submit/delete; progress for multi-step flows; current location (breadcrumbs, active states); inline form validation. 0 = user guessing; 4 = every action confirms, progress always visible.
2. **Match Between System and Real World**: familiar terms, logical order, recognizable icons/metaphors, audience-appropriate language, natural reading flow. 0 = pure jargon; 4 = fluent user language.
3. **User Control and Freedom**: undo/redo; cancel on forms and modals; clear way back (home, previous); easy clearing of filters, search, selections; escape from multi-step flows. 0 = trapped until refresh; 4 = undo, cancel, back everywhere.
4. **Consistency and Standards**: consistent terminology; same action, same result; platform conventions; visual consistency (colors, type, spacing, components); same gesture, same behavior. 0 = different products stitched together; 4 = cohesive, predictable.
5. **Error Prevention**: confirmation before destructive actions; constraints against invalid input (date pickers, dropdowns); smart defaults; clear labels; autosave and draft recovery. 0 = no guardrails; 4 = errors nearly impossible.
6. **Recognition Rather Than Recall**: visible options, contextual help (tooltips, hints), recent items, autocomplete, labeled icons (no icon-only navigation). 0 = memorize paths and commands; 4 = everything discoverable.
7. **Flexibility and Efficiency of Use**: keyboard shortcuts; customization; recents and favorites; bulk actions; power features that don't complicate basics. 0 = one rigid path; 4 = multiple paths and power features.
8. **Aesthetic and Minimalist Design**: only necessary information per step; clear hierarchy; purposeful color and emphasis; no decorative clutter. 0 = everything competes; 4 = every element earns its pixel.
9. **Help Users Recognize, Diagnose, and Recover from Errors**: plain-language messages (no codes); specific problem ("Email is missing @", not "Invalid input"); actionable recovery; errors near the source; non-blocking (don't wipe the form). 0 = cryptic; 1 = "Something went wrong"; 2 = names problem, not fix; 3 = problem plus next steps; 4 = pinpoints, suggests fix, preserves work.
10. **Help and Documentation**: searchable help, contextual help (tooltips, hints, tours), task-focused organization, concise content, access without leaving context. 0 = none; 2 = FAQ/docs but not contextual; 4 = right info at the right moment.

**Rating bands (of 40)**: 36–40 Excellent (minor polish, ship it); 28–35 Good (address weak areas); 20–27 Acceptable (significant improvements needed); 12–19 Poor (major overhaul, core broken); 0–11 Critical (redesign, unusable). With `n/a` heuristics, use the percentage: 90%+ Excellent, 70%+ Good, 50%+ Acceptable, 30%+ Poor, below Critical (24/32 = 75% = Good).

#### Issue Severity (P0–P3)

| Priority | Name | Description | Action |
|----------|------|-------------|--------|
| **P0** | Blocking | Prevents task completion entirely | Fix immediately; showstopper |
| **P1** | Major | Significant difficulty or confusion | Fix before release |
| **P2** | Minor | Annoyance, workaround exists | Fix in next pass |
| **P3** | Polish | No real user impact | Fix if time permits |

If torn between two levels, ask "Would a user contact support about this?" Yes means at least P1.

### Persona-Based Design Testing

Select 2–3 personas relevant to the interface, walk the primary action as each, report specific red flags, not generic concerns.

- **Alex (Impatient Power User)**: expert, expects efficiency, skips onboarding, hunts for shortcuts and bulk actions, abandons if slow or patronizing. Test: core task under 60 s? keyboard shortcuts? onboarding skippable? Esc dismisses modals? power-user path? Red flags: forced or unskippable tutorials; no keyboard path for primary actions; unskippable slow animations; one-at-a-time flows where batch fits; redundant confirmations on low-risk actions.
- **Jordan (Confused First-Timer)**: new to this product type, reads everything, hesitates, takes labels literally, abandons rather than figure it out. Test: first action clear within 5 s? icons labeled? contextual help at decisions? terminology assumes knowledge? back/undo at every step? Red flags: icon-only nav; unexplained jargon; no visible help; ambiguous next step after an action; no success confirmation.
- **Sam (Accessibility-Dependent)**: screen reader (VoiceOver/NVDA) and keyboard only; may have low vision, motor impairment, or cognitive differences; needs 4.5:1 contrast; zooms to 200%. Test: primary flow keyboard-only? visible focus indicators? meaningful alt text? WCAG AA contrast? state changes announced (loading, success, errors)? Red flags: click-only interactions; missing or invisible focus; meaning by color alone; unlabeled fields/buttons; time limits without extension; custom components breaking screen reader flow.
- **Riley (Deliberate Stress Tester)**: pushes past the happy path with empty states, long strings, emoji/RTL, back/refresh mid-flow, multiple tabs; notices promises the UI breaks. Test: 0, 1, 1000 items, very long text? error recovery? refresh mid-workflow keeps state? features that appear to work but produce broken results? unexpected input (emoji, special chars, paste from Excel)? Red flags: silent failure or wrong results; errors exposing technical details or leaving the UI broken; empty states with nothing useful ("No results" with no guidance); data lost on refresh or navigation; inconsistent behavior between similar interactions.
- **Casey (Distracted Mobile User)**: one-handed thumb, interrupted often, possibly slow connection, minimal typing. Test: primary actions in the thumb zone (bottom half)? state survives leaving and returning? works on 3G? forms use autocomplete and defaults? touch targets ≥44×44pt? Red flags: key actions at the top of the screen; progress lost on tab switch; large text inputs where selection works; heavy assets without lazy loading; tiny or crowded tap targets.

**Selecting personas**:

| Interface Type | Primary Personas | Why |
|---------------|-----------------|-----|
| Landing page / marketing | Jordan, Riley, Casey | First impressions, trust, mobile |
| Dashboard / admin | Alex, Sam | Power users, accessibility |
| E-commerce / checkout | Casey, Riley, Jordan | Mobile, edge cases, clarity |
| Onboarding flow | Jordan, Casey | Confusion, interruption |
| Data-heavy / analytics | Alex, Sam | Efficiency, keyboard nav |
| Form-heavy / wizard | Jordan, Sam, Casey | Clarity, accessibility, mobile |

**Project-specific personas**: only when `CLAUDE.md` contains a `## Design Context` section (from `impeccable init`); never invent audience details. Derive 1–2 from the audience and brand info for an archetype the five miss, using this template:

```
##### [Role]: "[Name]"

**Profile**: [2-3 key characteristics derived from Design Context]

**Behaviors**: [3-4 specific behaviors based on the described audience]

**Red Flags**: [3-4 things that would alienate this specific user type]
```

<!-- Condensed by Xiegent. -->
