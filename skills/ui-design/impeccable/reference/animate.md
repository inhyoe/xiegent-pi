> **Additional context needed**: performance constraints.

Use motion to explain state, relationship, and hierarchy, or to create one authored moment the surface has earned. Decoration without purpose is animation debt.

---

## Visitor mode

- **Persuade + Experience:** motion may carry the voice; prefer one rehearsed focal sequence to repeated section reveals.
- **Operate + Read:** motion serves feedback, state, continuity; routine transitions fast; no page-load choreography.
- **Native (`ios` / `android` / `adaptive`):** follow the Motion section of [ios.md](ios.md) or [android.md](android.md), including Reduce Motion; skip the web tooling below.

## Find the job

Inspect the existing motion language, interaction states, target devices, and performance budget. Animate only where motion would: acknowledge an action; make a state change or spatial relationship legible; keep continuity through navigation or layout change; direct attention at a meaningful moment; embody the visual world. Ask only if a material constraint can't be inferred. Don't animate a static area just because it exists.

## Motion thesis (write before implementing)

- **Focal moment:** the one sequence deserving authorship, if any.
- **Continuity:** state, layout, or navigation changes needing explanation.
- **Feedback:** controls and outcomes needing acknowledgment.
- **Budget:** which effects are expensive and how often they run.

The focal moment comes from this product and surface; a generic fade-and-rise, hover lift, parallax layer, or scroll reveal is not a thesis.

## Material by meaning

Transform and opacity are foundations, not the whole palette:
- **Continuity/relationship:** shared-element motion, FLIP transforms, view transitions, spatial movement.
- **Focus/depth:** bounded blur, filter, backdrop, light, shadow changes.
- **Reveal/composition:** masks, clip paths, cropping, controlled occlusion.
- **Material/energy:** color, gradient position, texture, distortion, shaders where world and runtime support them.
- **State/feedback:** the smallest change that makes cause and result unmistakable.

One strong material idea carried through the focal sequence and quiet supporting states usually suffices. Sibling stagger fits when a list appears as a list; cap total delay; never treat every scrolled section as a staggered list.

## Timing and easing

| Duration | Typical use |
|---|---|
| 100–150 ms | immediate feedback |
| 150–300 ms | routine state change |
| 300–500 ms | layout, overlay, or view transition |
| 500–800 ms | a deliberately authored focal entrance |

Exit faster than entrance. Use natural deceleration such as `cubic-bezier(0.16, 1, 0.3, 1)` for confident arrivals; no bounce or elastic by reflex. Long feedback feels like latency.

## Hover

Hover motion never moves a neighbor or takes its pointer target. Keep the hovered element still and let a child carry the motion (`.card:hover .card-surface { transform: translateY(-2px) }`); an element that moves itself slides out from under a pointer near its edge and flickers. Optional previews wait for the pointer to settle: for a CSS reveal, set `transition-delay` on the hover state only, so leaving is not delayed.

## Implement

- CSS transitions and keyframes for declarative state and bounded sequences; Web Animations API or the project's motion library for interruption, sequencing, dynamic values; View Transitions or shared-element techniques when continuity is the point; scroll-driven motion only when the scroll relationship carries meaning, with a robust fallback; no dependency for what the stack already expresses.
- Content visible by default so failed scripts don't hide the page.
- Avoid animating layout-driving properties (`width`, `height`, `top`, `left`, margins); use FLIP, transforms, or grid techniques. Bound blur, filter, shadow, canvas, shader work to isolated regions; `will-change` only during known animation; measure on target viewports and devices.

## Accessibility and control

Respect autoplay and sound preferences; stop nonessential loops when offscreen or hidden. Every web animation needs a `prefers-reduced-motion` path with an intentional alternative: remove or reduce spatial movement but keep opacity, color, and state transitions that carry meaning. Reduced motion means fewer and gentler animations, not none; confirming feedback stays legible.

## Verify

The focal motion is specific to the world and surface; each supporting animation explains feedback, state, or relationship; interruption and repeated use behave; desktop, mobile, keyboard paths work; the `prefers-reduced-motion` path reduces movement without erasing meaningful feedback; expensive effects stay smooth on the target device; removing an animation would lose meaning or authored character, not just decoration.

On the web, capture implemented motion before calling it smooth: once normally and once with reduced motion, with the same URL, interaction, and region.

```sh
sh "<skill-base-dir>/scripts/impeccable" motion-capture '<url>' --click '<selector>' --region '<region-selector>' --out-dir .impeccable/review/motion/normal
sh "<skill-base-dir>/scripts/impeccable" motion-capture '<url>' --click '<selector>' --region '<region-selector>' --reduced-motion --out-dir .impeccable/review/motion/reduced
```

- Keyboard or multi-step interactions: pass `--steps <json-file>` instead of `--click`, such as `[{"click":"#toggle"},{"press":"Enter"}]`; steps are click, hover, press (navigation keys), and wait (milliseconds).
- Capture each entrance and exit separately. For an exit, `--setup <json-file>` runs the same kind of steps and lets them settle before the first frame, such as opening the panel whose close is under review.
- Frames cover before, first animated, evenly spaced middle, last animated, and settled. Inspect each directory's frame PNGs, `filmstrip.png`, and `report.json` before the review: blank, wrong-region, stale, or missing evidence requires recapture. The report's limitations are unmeasured checks, not a clean result. Never judge motion by a single element or a single screenshot.

Then review the evidence in a separate fresh pass from [degraded/motion-reviewer.md](degraded/motion-reviewer.md) (the shipped `impeccable-motion-reviewer` agent is not installed in pi) and disclose the substitution at finish. Its inputs: the original request, the motion thesis above, both capture directories (plus entrance and exit captures where applicable), DESIGN.md's motion rules if any, and the craft-floor path. The pass uses only that evidence and returns a disposition first, then `continuity`, `craft`, `reduced_motion`, `material_fixes`, and `keep`.

Act on the disposition:
- **recapture:** repair the named evidence and run a full review again; invalid evidence binds no verdict.
- **fix:** apply the ordered material fixes in one batch, recapture normal and reduced motion over the same files, and run the file's Verdict Pass, scoring each fix resolved, partial, or unresolved.
- **ship:** report that word at the scope actually checked.

Two rounds maximum (initial review, then post-fix verdict); stop if a round resolves nothing. At the ceiling, report remaining fixes or missing evidence; never turn a partial or unresolved verdict into a claim of smoothness.

When motion earns its place, hand off to `/skill:impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
