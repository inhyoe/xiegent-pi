Start your response with:

```
──────────── ⚡ OVERDRIVE ─────────────
》》》 Entering overdrive mode...
```

Push an interface past conventional limits using the full power of the browser: a table that handles a million rows, a dialog that morphs from its trigger, a form that validates with streaming feedback, a cinematic page transition. Context defines "extraordinary": a particle system is impressive on a creative portfolio and embarrassing on a settings page, where instant optimistic saves and animated state transitions are the extraordinary move. Learn the project's personality and goals first.

### Propose before building (highest misfire risk; no code first)

1. Think through 2–3 directions (techniques, ambition levels, aesthetics) and describe how each would look and feel.
2. **STOP and call the `ask_user` tool.** Put each direction's description and trade-offs (browser support, performance cost, complexity) inside the option itself: a structured question blocks the message it rides in, so directions written beside it stay invisible while the user chooses.
3. Proceed only with the confirmed direction.

### Verify in the browser

Ambitious effects rarely work on the first try, so verify them rendered, not from code (without browser tools, `sh "<skill-base-dir>/scripts/impeccable" shot '<page or url>'` for stills and `motion-capture` for motion, see [animate.md](animate.md)): an effect that technically runs can still stutter, ease wrong, or land on the wrong frame. Check timing, easing, and smoothness, batch the fixes between looks, and keep refining until the effect is extraordinary.

## What "extraordinary" means here

Ask what would make a user of THIS interface say "wow, that's nice". The technique serves the experience.
- **Visual/marketing surfaces:** sensory: scroll-driven reveal, shader background, cinematic page transition, cursor-reactive generative art.
- **Functional UI:** feel: dialog morphing from its trigger (View Transitions), 100k rows at 60fps (virtual scrolling), instant-feeling streaming validation, drag-and-drop with spring physics.
- **Performance-critical UI:** invisible but felt: filtering 50k items without flicker, forms that never block the main thread, near-real-time image editing.
- **Data-heavy interfaces:** fluidity: Canvas/WebGL for massive datasets, animated transitions between data states, force-directed layouts that settle.

## Toolkit

- **Cinematic transitions:** View Transitions API (same-document: all browsers; cross-document: no Firefox): shared-element morphing, the closest thing to native FLIP. `@starting-style` (all browsers): animate from `display: none` with CSS only. Spring physics (mass, tension, damping instead of cubic-bezier): motion (formerly Framer Motion), GSAP, or your own solver.
- **Scroll:** scroll-driven animations (`animation-timeline: scroll()`): CSS-only parallax, progress, reveals (Chrome/Edge/Safari; Firefox flag only; always a static fallback).
- **Beyond CSS:** WebGL (all browsers; Three.js, OGL, regl) for shaders, post-processing, particles; WebGPU (Chrome/Edge; Safari 26+; Firefox on Windows/macOS; flag only on Firefox Linux/Android), gated behind API detection plus a `navigator.gpu.requestAdapter()` null check so a blocklisted or headless GPU still reaches the WebGL2 fallback; Canvas 2D / OffscreenCanvas (move heavy rendering to Workers); SVG filter chains (displacement, turbulence, morphology; CSS-animatable).
- **Data:** virtual scrolling (no library for simple cases; TanStack Virtual for complex), Canvas/WebGL charts (deck.gl, regl) for data too big for SVG/DOM, animated chart state transitions (D3 `transition()` or View Transitions).
- **Complex properties:** `@property` (all browsers) for animating gradients, colors, typed values; Web Animations API (all browsers): composable, cancellable, reversible choreography.
- **Performance:** Web Workers for heavy processing, OffscreenCanvas rendering in a Worker, WASM for image processing, physics, codecs.
- **Device:** Web Audio API (needs a user gesture); device APIs (orientation, ambient light, geolocation) sparingly and with permission.

This command changes how an interface FEELS, not what the product DOES: collaboration, offline support, and backend capabilities are product decisions.

## Discipline

Progressive enhancement is non-negotiable: every technique degrades gracefully and the fallback must still look good.

```css
@supports (animation-timeline: scroll()) {
  .hero { animation-timeline: scroll(); }
}
```

```javascript
if ('gpu' in navigator && await navigator.gpu.requestAdapter()) { /* WebGPU */ }
else if (canvas.getContext('webgl2')) { /* WebGL2 fallback */ }
/* CSS-only fallback must still look good */
```

- Target 60fps (below 50, simplify); lazy-initialize heavy resources (WebGL contexts, WASM) near the viewport; pause off-screen rendering; test on real mid-range devices.
- Polish decides it: easing curve of a spring, timing offset of a stagger, subtle secondary motion. Ship the version that feels inevitable.

**NEVER**:
- Ship effects that jank on mid-range devices
- Use bleeding-edge APIs without a functional fallback
- Add sound without explicit opt-in
- Mask weak design fundamentals with technical ambition (fix them first with other commands)
- Layer competing extraordinary moments (focus creates impact, excess noise)

## Verify

- **Wow test:** someone who hasn't seen it: do they react?
- **Removal test:** does the experience feel diminished, or does nobody notice?
- **Device test:** phone, tablet, Chromebook: still smooth?
- **Context test:** right for THIS brand and audience?

<!-- Condensed by Xiegent. -->
