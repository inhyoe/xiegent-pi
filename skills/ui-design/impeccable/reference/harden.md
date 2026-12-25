Designs that only work with perfect data aren't production-ready. Harden the interface against the inputs, errors, languages and network conditions real users bring.

## Assess

Probe three areas:
1. **Extreme inputs**: very long text (names, descriptions, titles); empty or single-character text; emoji, RTL text, accents; millions/billions; 1000+ list items, 50+ options; no data.
2. **Errors**: offline, slow, timeout; API 400/401/403/404/500; validation, permission, rate limiting; concurrent operations.
3. **Internationalization**: long translations (German ~30% longer); RTL (Arabic, Hebrew); CJK and emoji; date/time, number (1,000 vs 1.000) and currency formats.

## Harden

### Text overflow & wrapping
```css
/* Single line with ellipsis */
.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Multi-line with clamp */
.line-clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }

/* Allow wrapping */
.wrap { word-wrap: break-word; overflow-wrap: break-word; hyphens: auto; }

/* Korean (needs lang="ko"): break at spaces, never inside a word. Japanese and Chinese have no spaces, so a whole phrase would count as one word: reset them, or they inherit the rule inside a Korean page */
:lang(ko) { word-break: keep-all; overflow-wrap: break-word; }
:lang(ja), :lang(zh) { word-break: normal; }

/* Flex/grid items must be able to shrink */
.flex-item { min-width: 0; overflow: hidden; }
.grid-item { min-width: 0; min-height: 0; }
```
- Fluid type with `clamp()`; minimum readable sizes: 16px body on mobile (the typography guidance's floor; 14px only for genuinely secondary text; iOS Safari force-zooms focused inputs under 16px, breaking form layouts).
- Test 200% zoom; containers expand with text.

### Internationalization
- Budget 30-40% extra space for translations; use flex/grid that adapts; no fixed widths on text containers; test with the longest language.
```jsx
// ❌ Bad: Assumes short English text
<button className="w-24">Submit</button>

// ✅ Good: Adapts to content
<button className="px-4 py-2">Submit</button>
```
- RTL: logical properties.
```css
margin-inline-start: 1rem; /* Not margin-left */
padding-inline: 1rem; /* Not padding-left/right */
border-inline-end: 1px solid; /* Not border-right */

[dir="rtl"] .arrow { transform: scaleX(-1); }
```
- Arabic script (Arabic, Persian, Urdu, Pashto, Kurdish):
  - Preserve Zero-Width Non-Joiner (U+200C): Persian and Kurdish use it inside compound words, so a sanitizer that strips it changes meaning.
  - Persian ی (U+06CC) and ک (U+06A9) vs Arabic ي (U+064A) and ك (U+0643): store the original form, treat the pairs as equivalent in search and validation; rejecting one locks out users whose keyboard sends the other.
  - Digits (۰-۹, ٠-٩) and calendars (Persian expects Solar Hijri, many Arabic-speaking users Hijri) come from `Intl` with the right locale.
```javascript
new Intl.NumberFormat('fa-IR').format(1234); // ۱٬۲۳۴
new Intl.NumberFormat('ar-SA').format(1234); // ١٬٢٣٤
new Intl.DateTimeFormat('fa-IR').format(new Date());
new Intl.DateTimeFormat('ar-SA-u-ca-islamic').format(new Date());
```
- Turkish and Azerbaijani casing: `i` uppercases to `İ`, `I` lowercases to `ı`. Set `lang="tr"` or `lang="az"` so CSS `text-transform` follows the rule, and pass the locale when changing displayed text in code. Identifiers and keys that must be lowercase keep plain `toLowerCase()`; never re-case case-sensitive identifiers, keys, URL paths, or query values.
```javascript
'istanbul'.toUpperCase(); // ❌ ISTANBUL
'istanbul'.toLocaleUpperCase('tr'); // ✅ İSTANBUL
```
- UTF-8 everywhere; test CJK, emoji (2-4 bytes), Cyrillic, Arabic.
- Formats and plurals via the platform, never by hand:
```javascript
new Intl.DateTimeFormat('en-US').format(date); // 1/15/2024
new Intl.DateTimeFormat('de-DE').format(date); // 15.1.2024
new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(1234.56); // $1,234.56

// ❌ `${count} item${count !== 1 ? 's' : ''}`   ✅ t('items', { count }) // handles complex plural rules
```

### Error handling
- **Network**: clear message that explains what happened, retry button, timeout handling, offline mode if applicable.
```jsx
{error && (
  <ErrorMessage>
    <p>Failed to load data. {error.message}</p>
    <button onClick={retry}>Try again</button>
  </ErrorMessage>
)}
```
- **Forms**: inline errors near fields, specific messages, suggest corrections, don't block submission unnecessarily, preserve input.
- **API**: 400 show validation errors · 401 redirect to login · 403 permission error · 404 not-found state · 429 rate-limit message · 500 generic error with support.
- **Degradation**: core function without JavaScript, alt text, progressive enhancement, fallbacks for unsupported features.

### Edge cases
- **Empty states** (no items, results, notifications, data): give a clear next action.
- **Loading**: initial, pagination, refresh; say what loads ("Loading your projects..."), estimate time for long operations.
- **Large datasets**: pagination or virtual scrolling, search/filter; never load 10,000 items at once.
- **Concurrency**: disable submit while loading, handle races, optimistic updates with rollback, conflict resolution.
- **Interrupted gestures** (custom sliders, drag surfaces, scrollable control strips):
  - A second finger or pointer lands mid-drag: the first drag keeps its pointer or ends cleanly, never jumps to the new one.
  - The browser cancels the gesture to scroll (`pointercancel`), capture is lost (`lostpointercapture`), the pointer is released outside the control, or the window loses focus (`blur`) mid-drag: clear the dragging state and release capture.
  - After each, the next tap or drag works without a reload.
- **Permissions**: no view, no edit, read-only; explain why.
- **Browsers**: polyfills, CSS fallbacks, feature detection (not browser detection).

### Input validation
Client-side: required fields, format (email, phone, URL), length, patterns. Server-side always: never trust the client, validate and sanitize everything, guard against injection, rate limit.
```html
<input type="text" maxlength="100" pattern="[A-Za-z0-9]+" required aria-describedby="username-hint" />
<small id="username-hint">Letters and numbers only, up to 100 characters</small>
```

### Accessibility & performance resilience
- Keyboard: everything reachable, logical tab order, modal focus management, skip links. Screen reader: ARIA labels, live regions for dynamic changes, alt text, semantic HTML. High contrast: test Windows high contrast mode; never color alone.
- Slow connections: progressive images, skeletons, optimistic UI, service-worker offline.
- Leaks: remove listeners, cancel subscriptions, clear timers, abort pending requests on unmount.
```javascript
const debouncedSearch = debounce(handleSearch, 300); // search input
const throttledScroll = throttle(handleScroll, 100); // scroll handler
```

## Testing

- Manual: extreme data, other languages, offline, 3G throttle, screen reader, keyboard only, old browsers.
- Automated: unit tests for edge cases, integration tests for error scenarios, E2E for critical paths, a behavioral regression for each confirmed gesture fix when the runner can drive input, visual regression, accessibility tests (axe, WAVE).

**NEVER**: assume perfect input; ignore internationalization; leave generic errors ("Error occurred"); forget offline; trust client-side validation alone; use fixed widths for text; assume English-length text; block the whole interface when one component errors.

## Verify

- Long text: names with 100+ characters
- Emoji in all text fields
- RTL (Arabic or Hebrew) and CJK
- Network: disable internet, throttle connection
- Large datasets: 1000+ items
- Concurrent actions: click submit 10 times rapidly
- Interrupted gestures: add a second finger mid-drag, scroll across the control, release outside it, switch windows mid-drag; then drag again
- Errors: force API errors, test all error states
- Empty: remove all data, test empty states

For gestures, say what produced the evidence (emulated viewport, synthesized touch, which engine, physical device) and what stayed untested.

When edge cases are covered, hand off to `/skill:impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
