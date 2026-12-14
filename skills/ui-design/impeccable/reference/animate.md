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

## Implement

- CSS transitions and keyframes for declarative state and bounded sequences; Web Animations API or the project's motion library for interruption, sequencing, dynamic values; View Transitions or shared-element techniques when continuity is the point; scroll-driven motion only when the scroll relationship carries meaning, with a robust fallback; no dependency for what the stack already expresses.
- Content visible by default so failed scripts don't hide the page.
- Avoid animating layout-driving properties (`width`, `height`, `top`, `left`, margins); use FLIP, transforms, or grid techniques. Bound blur, filter, shadow, canvas, shader work to isolated regions; `will-change` only during known animation; measure on target viewports and devices.

## Accessibility and control

Respect autoplay and sound preferences; stop nonessential loops when offscreen or hidden. Every web animation needs a `prefers-reduced-motion` path with an intentional alternative: remove or reduce spatial movement but keep opacity, color, and state transitions that carry meaning. Reduced motion means fewer and gentler animations, not none; confirming feedback stays legible.

## Verify

The focal motion is specific to the world and surface; each supporting animation explains feedback, state, or relationship; interruption and repeated use behave; desktop, mobile, keyboard paths work; the `prefers-reduced-motion` path reduces movement without erasing meaningful feedback; expensive effects stay smooth on the target device; removing an animation would lose meaning or authored character, not just decoration.

When motion earns its place, hand off to `/impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
