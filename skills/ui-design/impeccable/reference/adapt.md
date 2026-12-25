> **Additional context needed**: target platforms/devices and usage contexts.

Adapt an existing design to another screen size, device, platform, or use case by rethinking the experience for the new context, not scaling pixels.

**Web only** (mobile web included). Native platforms (`ios` / `android` / `adaptive`) route to [adapt.native.md](adapt.native.md); if the project is native, switch to it now.

---

## Assess

1. **Source context**: what it was designed for, its assumptions (screen, input, connection), what already works.
2. **Target context**: device (mobile, tablet, desktop, TV, watch, print), input (touch, mouse, keyboard, voice, gamepad), screen size/resolution/orientation, connection (wifi, slow 3G, offline), usage (on-the-go vs desk, glance vs focus), platform expectations.
3. **Challenges**: what won't fit (content, navigation, features), won't work (hover on touch, tiny targets), or is inappropriate (desktop patterns on mobile and vice versa).

## Strategy by target

- **Mobile (from desktop):** single column, vertical stacking, full-width components; bottom navigation or hamburger, fewer nav levels, sticky headers for context, back button in flows; touch targets ≥44x44px with spacing, no hover dependence, swipe where natural (lists, carousels), bottom sheets over dropdowns, thumb-reach controls; progressive disclosure, primary content first (secondary in tabs/accordions), shorter text, 16px minimum.
- **Tablet:** two-column, side panels, master-detail, adapt to orientation; support touch and pointer; 44x44px targets but denser than phone; side drawers; multi-column forms where fitting.
- **Desktop (from mobile):** multi-column, always-visible side nav, several panels at once, fixed widths with max-width (don't stretch to 4K); hover info, keyboard shortcuts, right-click menus, drag and drop, Shift/Cmd multi-select; more up front (less disclosure), wide data tables, richer visualizations.
- **Print:** page breaks at logical points; drop navigation, footer, interactive elements; black and white or limited color; binding margins; expand shortened content (full URLs, hidden sections); page numbers, headers, footers, print date and title; print-friendly charts.
- **Email:** 600px max, single column, inline CSS, table layouts; large obvious CTAs (buttons, not text links), no hover, deep links to the web app for complex interaction.

## Implement

- **Breakpoints:** mobile 320–767px, tablet 768–1023px, desktop 1024px+, or content-driven (where the design breaks; three usually suffice: 640, 768, 1024px). Write mobile-first: base styles for mobile, `min-width` queries layer complexity (desktop-first `max-width` loads unneeded styles on mobile).
- **Techniques:** Grid/Flexbox reflow, container queries (adapt to container, not viewport), `clamp()` for fluid sizing, media queries, show/hide per context (`display: none` sparingly: it still downloads), progressive enhancement, lazy loading, responsive images.
- **Navigation:** hamburger/drawer on mobile → compact horizontal on tablet → full labeled on desktop; bottom nav for mobile web; persistent side nav on desktop; breadcrumbs on small screens.
- **Touch:** touch feedback (ripples, highlights), thumb zones (bottom easier than top), no hover-dependent function.
- **Tables:** become cards on mobile via `display: block` and `data-label`. **Disclosure:** `<details>/<summary>` for content that collapses on mobile.
- **Input method, not screen size:** a laptop can have touch, a tablet a keyboard. Never rely on hover for function.

```css
/* Fine pointer (mouse, trackpad) */
@media (pointer: fine) {
  .button { padding: 8px 16px; }
}

/* Coarse pointer (touch, stylus) */
@media (pointer: coarse) {
  .button { padding: 12px 20px; }  /* Larger touch target */
}

/* Device supports hover */
@media (hover: hover) {
  .card:hover .card-surface { transform: translateY(-2px); }  /* Lift a child; the card stays the hit area */
}

/* Device doesn't support hover (touch) */
@media (hover: none) {
  .card { /* No hover state - use active instead */ }
}
```

- **Safe areas** (notch, rounded corners, home indicator): use `env()` and enable `viewport-fit`.

```css
body {
  padding-top: env(safe-area-inset-top);
  padding-bottom: env(safe-area-inset-bottom);
  padding-left: env(safe-area-inset-left);
  padding-right: env(safe-area-inset-right);
}

/* With fallback */
.footer {
  padding-bottom: max(1rem, env(safe-area-inset-bottom));
}
```

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
```

- **Responsive images:** `srcset` with `w` descriptors plus `sizes` (the browser picks by viewport width and pixel ratio); `<picture>` for art direction (different crops, not just resolutions).

```html
<img
  src="hero-800.jpg"
  srcset="
    hero-400.jpg 400w,
    hero-800.jpg 800w,
    hero-1200.jpg 1200w
  "
  sizes="(max-width: 768px) 100vw, 50vw"
  alt="Hero image"
>
```

```html
<picture>
  <source media="(min-width: 768px)" srcset="wide.jpg">
  <source media="(max-width: 767px)" srcset="tall.jpg">
  <img src="fallback.jpg" alt="...">
</picture>
```

**NEVER**:
- Hide core functionality on mobile (if it matters, make it work)
- Assume desktop = powerful device (accessibility, older machines)
- Use different information architecture across contexts
- Break platform expectations (mobile users expect mobile patterns)
- Forget landscape on mobile/tablet
- Use generic breakpoints blindly; use content-driven ones
- Ignore touch on desktop (many desktops have it)
- Design desktop-first, detect devices instead of features, or fork mobile/desktop codebases

## Verify

Test on real devices (at least one real iPhone, one real Android, a tablet if relevant; cheap Android phones expose performance problems; DevTools emulation misses real touch, CPU/memory limits, network latency, font rendering, browser chrome/keyboard). Cover portrait and landscape; Safari, Chrome, Firefox, Edge; iOS, Android, Windows, macOS; touch, mouse, keyboard; 320px and 4K; throttled network.

**Custom controls** (sliders, drag surfaces, scrollable control strips): a before/after slider can pass every width check and still refuse to drag on iOS, so exercise each one in scope in the same batched round:
- **Primary gesture**: tap and confirm it responds as designed, then drag with the target input method; the drag must complete, not just start.
- **Scroll across it**: a swipe along the page's scroll axis across the control scrolls the page or container without activating it; a drag that starts on the control along its axis moves the control, not the page. Neither failure throws an error, so try both.
- **Evidence**: say what produced it: emulated viewport, synthesized touch through a browser tool, which engine ran it (Chromium is not Safari), or a physical device. Screenshots and resized viewports verify layout, never a gesture. Name what stayed untested and move on; unreachable hardware is a reported gap, not a blocker.

When the adaptation feels native to each context, hand off to `/skill:impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
