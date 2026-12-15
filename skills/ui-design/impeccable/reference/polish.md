> **Additional context needed**: quality bar and shipping constraints.

Polish is refinement, never concealed redesign. Preserve the incumbent visual world, content, behavior and everything outside scope. If the concept itself is wrong, say so and recommend redesign or `bolder`; don't smuggle in a replacement.

A detector result is defect evidence, not proof of quality. Inspect the rendered experience and real interaction path.

## 1. Establish the system

Read DESIGN.md and representative tokens, shared components, patterns and neighboring flows; with no formal system, use coherent project conventions. Classify each drift, then fix the cause at the narrowest correct level:
- **missing token**: the system needs a reusable value;
- **one-off implementation**: an existing shared component or pattern should replace it;
- **conceptual mismatch**: flow, IA or hierarchy differs from comparable product areas;
- **local defect**: simply incomplete or inconsistent.

Ask when a binding system principle can't be inferred.

## 2. Gather the evidence

Use the feature yourself at representative sizes: desktop and mobile on web; on native (`ios` / `android` / `adaptive`), the shipped device classes on simulator, emulator or hardware, captured per the platform reference's Verifying the build section. Establish: whether the path is functionally complete; the quality bar and time available; known constraints or deliberately unfinished work; the states, content lengths, roles and input methods users will meet.

If a prior critique exists, use it as one input:

```bash
sh "<skill-base-dir>/scripts/impeccable" critique-storage latest "<resolved target>" --json
```

- Exit 0: JSON with the latest snapshot's `body` and exact `snapshot_file`. Retain `snapshot_file` until the end of the pass; incorporate relevant P0/P1 findings and name the snapshot read.
- Exit 2: none exists or the target changed.
- Currency: a local file target is compared by exact content fingerprint with the one critique captured. Unchanged staged, unstaged or untracked content stays current; any byte change, deletion, or replacement with a non-file closes the backlog it identified (trend history kept) and exits 2. A URL target has no fingerprint and stays current until explicitly closed.
- Run an independent pass either way.

## 3. Triage

Functional before cosmetic, in this order:
1. broken or blocked tasks, data loss, misleading state, inaccessible paths;
2. missing loading, empty, error, success, disabled, permission states;
3. flow, hierarchy, responsive and design-system drift;
4. visual and motion inconsistencies;
5. code and asset cleanup.

Don't perfect one corner while the rest sits below the same bar.

## 4. Polish the whole path

- **Flow and hierarchy**: match neighboring mental models, terminology, disclosure, routing, save behavior, optimistic/pessimistic patterns; make the primary task and current state obvious without flattening weight; connect arrival, transition, empty and recovery paths.
- **Layout and type**: align to the project grid and spacing scale (optical as well as mathematical alignment); group related content tightly, separate groups generously; keep same-role typography consistent; test measure, wrapping, localization expansion, zoom, font loading; verify every supported viewport, not just the current screenshot.
- **Color, imagery, icons**: semantic tokens and stable color meanings across themes; text, control and focus contrast in every state; coherent icon family, stroke/weight, size and optical alignment; no image layout shift, correct aspect ratios, responsive sources, useful alt text.
- **Interaction and state**: every control has default, hover, focus, active, disabled, loading, error and success behavior; visible keyboard focus, logical tab order, labels, platform-appropriate touch targets; motion coherent, interruptible, performant (no animation just to make polish visible); validate long, missing, localized, offline, slow and permission-limited content where the product meets it.
- **Content and code**: consistent terminology, capitalization, punctuation and factual copy (ask before changing claims); remove debug output, dead code, unused imports, obsolete styles, polish-created duplication; use shared components where the system owns the pattern; promote genuinely reusable values to tokens, but no system abstraction for one local exception.

## 5. Verify and finish

Walk the whole path again with mouse, keyboard and touch where applicable. Check:
- layouts: mobile, intermediate, wide on web; phone and tablet size classes in both supported orientations on native;
- loading, empty, error, success, disabled, long-content and missing-content states;
- zoom, contrast, focus, semantics, screen-reader names;
- console errors, layout shift, interaction latency, image loading everywhere; supported browsers on web; supported OS versions, runtime warnings and dropped frames on native;
- agreement with DESIGN.md, neighboring features and the user's scope.

Follow the quality guidance from `impeccable context` and hooks, then run other relevant QA commands. Context requests a manual scan only when no automatic detector is active; never add another detector pass. Fix real defects; document only narrow intentional exceptions. A clean scan doesn't replace visual judgment.

Finish with a source diff: remove accidental churn, orphaned code, redundant values, temporary artifacts. Ship only when the feature is functionally complete and consistently finished across the path.

When this pass clears every Priority Issue it took from a snapshot, close that snapshot:

```bash
sh "<skill-base-dir>/scripts/impeccable" critique-storage close "<resolved target>" "<snapshot_file returned by latest>"
```

This closes only the snapshot this pass processed; a newer critique's backlog stays live. Don't close when no snapshot was read, `snapshot_file` wasn't retained, or Priority Issues remain.

<!-- Condensed by Xiegent. -->
