Performance is a feature. Identify the actual bottleneck for THIS interface, fix it, then measure. Don't optimize what isn't slow.

## Assess

1. **Measure**: Core Web Vitals (LCP, INP, CLS); load (time to interactive, FCP); bundle sizes (JS, CSS, images); runtime (frame rate, memory, CPU); network (request count, payloads, waterfall).
2. **Locate the bottleneck**: what is slow (load, interactions, animations)? what causes it (images, JavaScript, layout thrashing)? how bad (perceivable, annoying, blocking)? who is affected (all, mobile, slow connections)?

**CRITICAL**: Measure before and after; optimize what matters.

## Strategy

### Loading
- **Images**: WebP/AVIF; sized to display (no 3000px for 300px); lazy-load below the fold; `srcset`/`picture`; 80-85% quality; CDN.
```html
<img src="hero.webp"
  srcset="hero-400.webp 400w, hero-800.webp 800w, hero-1200.webp 1200w"
  sizes="(max-width: 400px) 400px, (max-width: 800px) 800px, 1200px"
  loading="lazy" alt="Hero image" />
```
- **JavaScript**: route/component code splitting, tree shaking, drop unused dependencies, lazy-load non-critical code.
```javascript
const HeavyChart = lazy(() => import('./HeavyChart'));
```
- **CSS**: remove unused, minimize, critical CSS inline with the rest async, CSS containment for independent regions.
- **Fonts**: `font-display: swap` or `optional`, subset, preload critical, system fonts where fitting, limit weights.
```css
@font-face {
  font-family: 'CustomFont';
  src: url('/fonts/custom.woff2') format('woff2');
  font-display: swap; /* Show fallback immediately */
  unicode-range: U+0020-007F; /* Basic Latin only */
}
```
- **Strategy**: critical resources first (async/defer the rest), preload critical assets, prefetch likely next pages, service worker for caching, HTTP/2 or HTTP/3.

### Rendering
- **No layout thrashing**: batch reads, then batch writes.
```javascript
// ❌ Bad: Alternating reads and writes (causes reflows)
elements.forEach(el => { const height = el.offsetHeight; el.style.height = height * 2; });

// ✅ Good: Batch reads, then batch writes
const heights = elements.map(el => el.offsetHeight);
elements.forEach((el, i) => { el.style.height = heights[i] * 2; });
```
- CSS `contain`, flatter and smaller DOM, `content-visibility: auto` for long lists, virtual scrolling for very long ones (react-window, TanStack Virtual).
- Paint/composite: `transform` and `opacity` are reliable for movement, but blur, filters, masks, clip paths, shadows and color shifts are fine when they create meaningful polish. Avoid casual animation of layout-driving properties (`width`, `height`, `top`, `left`, margins). `will-change` sparingly, for known expensive operations. Bound expensive blur/filter/shadow areas (smaller and isolated is faster).

### Animation
```css
/* ✅ fast */ .animated { transform: translateX(100px); opacity: 0.5; }
/* ❌ slow */ .animated { left: 100px; width: 300px; }
```
- Target 16ms per frame; `requestAnimationFrame` for JS animation; CSS animations when possible; debounce/throttle scroll handlers; no long-running JavaScript during animation.
- Detect viewport entry with `IntersectionObserver` (to lazy-load or animate).

### Framework
`memo()`, `useMemo()`, `useCallback()` for expensive work; virtualize long lists; code split routes; no inline function creation in render; React DevTools Profiler. Everywhere: minimize re-renders, debounce, memoize, lazy-load routes and components.

### Network
Combine small files, SVG sprites, inline small critical assets, remove unused third-party scripts; paginate, GraphQL for needed fields only, gzip/brotli, caching headers, CDN; adapt to connection (`navigator.connection`), optimistic UI, request prioritization, progressive enhancement.

## Core Web Vitals
- **LCP < 2.5s**: optimize hero images, inline critical CSS, preload key resources, CDN, server-side rendering.
- **INP < 200ms**: break up long tasks, defer non-critical JavaScript, web workers for heavy work.
- **CLS < 0.1**: set image/video dimensions, never inject content above existing content, `aspect-ratio`, reserve space for ads/embeds, avoid layout-shifting animation.
```css
.image-container { aspect-ratio: 16 / 9; } /* Reserve space for image */
```

## Monitoring
Tools: Chrome DevTools (Lighthouse, Performance panel), WebPageTest, Chrome UX Report, bundle analyzers (webpack-bundle-analyzer), Sentry/DataDog/New Relic. Metrics: LCP, INP, CLS (INP replaced FID in March 2024), TTI, FCP, TBT, bundle size, request count.

**IMPORTANT**: Measure on real devices and real networks; fast desktop Chrome isn't representative.

**NEVER**: optimize without measuring; sacrifice accessibility; break functionality; use `will-change` everywhere (new layers, memory); lazy-load above-fold content; micro-optimize while major issues remain (biggest bottleneck first); forget mobile.

## Verify
- Before/after metrics (Lighthouse), real user monitoring
- Low-end Android as well as a flagship iPhone; 3G throttle
- No functional regressions
- Does it *feel* faster?

When the user-facing numbers move, hand off to `/impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
