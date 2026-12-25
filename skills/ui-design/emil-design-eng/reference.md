# Design Engineering — Detailed Reference

`var(--ease-out)` below is the curve defined in [SKILL.md](SKILL.md#3-easing). Define it in the project first: without it the whole `transition` or `animation` declaration is invalid.

## CSS transforms

- `translate()` percentages are relative to the element's own size: `translateY(100%)` moves one full height whatever the size (Sonner toasts, Vaul drawer). Prefer percentages to pixels.
- `scale()` scales children too (text, icons): intended for press feedback.
- `rotateX()`/`rotateY()` with `transform-style: preserve-3d` give real 3D (orbits, coin flips) without JS.
- `transform-origin` defaults to center; set it where the trigger lives.

## clip-path animation

`clip-path: inset(top right bottom left)`: each value eats in from that side. `inset(0 100% 0 0)` hidden, `inset(0 0 0 0)` visible.

- **Hold-to-delete:** colored overlay at `inset(0 100% 0 0)`; `.button:active .overlay` → `inset(0 0 0 0)` with `transition: clip-path 2s linear`; release snaps back with `200ms var(--ease-out)`; add `scale(0.97)` on the button.
- **Tabs with perfect color transitions:** duplicate the tab list, style the copy "active", clip it to the active tab, animate the clip on change.
- **Scroll reveal:** `inset(0 0 100% 0)` → `inset(0 0 0 0)` on entering the viewport (`IntersectionObserver`, or `useInView` with `{ once: true, margin: "-100px" }`).
- **Comparison slider:** two images, clip the top one with `inset(0 50% 0 0)`, set the right inset from drag position. No extra DOM.

## Gestures and drag

- **Momentum dismissal:** velocity = `Math.abs(dragDistance) / elapsedTime`; above ~0.11 dismiss regardless of distance.

```js
const velocity = Math.abs(swipeAmount) / (Date.now() - dragStartTime.current.getTime());
if (Math.abs(swipeAmount) >= SWIPE_THRESHOLD || velocity > 0.11) dismiss();
```

- **Boundaries:** past a natural limit, allow movement with increasing friction instead of a hard stop.
- **Pointer capture** once dragging starts, so it continues outside the element.
- **Multi-touch:** ignore extra touch points after a drag begins (`if (isDragging) return;`), or the element jumps.

## Performance

- Animate only `transform` and `opacity` (GPU, skip layout and paint); `padding`, `margin`, `height`, `width` trigger all three steps.
- CSS variables inherit: changing `--swipe-amount` on a parent recalculates every child. Set `element.style.transform` directly.
- CSS animations of `transform` and `opacity` run on the compositor, off the main thread; animations on `requestAnimationFrame` drop frames while the page loads (Vercel's dashboard tabs, a Motion layout animation, did; CSS fixed it). Use CSS for predetermined motion, JS for dynamic, interruptible motion.
- Motion's `x`, `y`, `scale`, `rotate` are hardware-accelerated on HTML elements from `motion` 14.2. On older versions use `animate={{ transform: "translateX(100px)" }}`. On the main thread in every version: layout animations (`layout`, `layoutId`), `onUpdate` or `transformTemplate`, inertia, and values driven each frame by a motion value (drag, `useTransform`).
- WAAPI gives JS control with CSS performance (hardware-accelerated, interruptible, no library):

```js
element.animate([{ clipPath: 'inset(0 0 100% 0)' }, { clipPath: 'inset(0 0 0 0)' }],
  { duration: 1000, fill: 'forwards', easing: 'cubic-bezier(0.77, 0, 0.175, 1)' });
```

## Accessibility

- `prefers-reduced-motion`: fewer and gentler, not zero. Keep opacity and color transitions that aid comprehension; remove movement and position animation (`useReducedMotion()`: `closedX = shouldReduceMotion ? 0 : '-100%'`).
- Touch triggers hover on tap: wrap hover animation in `@media (hover: hover) and (pointer: fine)`.

## Sonner principles

From Sonner, applicable to any component:

1. Developer experience: no hooks, context or setup; `<Toaster />` once, `toast()` anywhere.
2. Good defaults over options: most users never customize.
3. Naming creates identity ("Sonner", French "to ring", over "react-toast"); trade discoverability for memorability when appropriate.
4. Handle edge cases invisibly: pause timers when the tab is hidden, fill gaps between stacked toasts with pseudo-elements to keep hover, capture pointer events during drag.
5. Transitions, not keyframes, for dynamic UI.
6. Great docs: interactive examples with copy-ready snippets.

Match motion to the component's personality: Sonner is slightly slower and uses `ease`, not `ease-out`, to feel elegant; playful components can bounce, dashboards stay crisp and fast. Opacity must work with height when items enter and leave a list (trial and error, no formula). Asymmetric timing: slow where the user decides (2s linear hold), fast where the system responds (200ms `var(--ease-out)` release). Review animations the next day, in slow motion or frame by frame.

## Stagger

One entrance per container. Delay each item slightly after the previous (30-80ms, not all equal; longer feels slow); never block interaction while it plays.

```css
.item { opacity: 0; transform: translateY(8px); animation: fadeIn 300ms var(--ease-out) forwards; }
.item:nth-child(2) { animation-delay: 50ms; }
.item:nth-child(3) { animation-delay: 90ms; }
.item:nth-child(4) { animation-delay: 120ms; }
@keyframes fadeIn { to { opacity: 1; transform: translateY(0); } }
```

## Debugging

- Slow motion: raise durations 2-5x or slow playback in the DevTools animation inspector. Check: two states overlapping in color transitions; abrupt easing start/stop; wrong `transform-origin`; opacity, transform and color out of sync.
- Frame by frame: Chrome DevTools Animations panel.
- Real devices for touch (drawers, swipes): phone over USB, local dev server by IP, Safari remote devtools; Xcode Simulator is an alternative, real hardware is better.
