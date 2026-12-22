# Accessibility Code Patterns and WCAG 2.2 Criteria

Patterns linked from [SKILL.md](../SKILL.md), then every WCAG 2.2 criterion by level.

## Modal focus trap

Tab/Shift+Tab cycle inside the modal; Escape closes. Prefer native `<dialog>`, which traps focus itself.

```javascript
function openModal(modal) {
  const f = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
  const first = f[0], last = f[f.length - 1];
  modal.addEventListener('keydown', (e) => { // add once per modal, not on every open
    if (e.key === 'Tab') {
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    if (e.key === 'Escape') closeModal();
  });
  first.focus();
}
```

## Skip link

```html
<a href="#main-content" class="skip-link">Skip to main content</a>
<header><!-- navigation --></header>
<main id="main-content" tabindex="-1"><!-- main content --></main>
```

```css
.skip-link { position: absolute; top: -40px; left: 0; background: #000; color: #fff; padding: 8px 16px; z-index: 100; }
.skip-link:focus { top: 0; }
```

## Error handling

Announce errors and focus the first invalid field on submit.

```html
<p id="error-summary" role="status"></p>
<div class="field">
  <label for="email">Email</label>
  <input type="email" id="email" aria-invalid="true" aria-describedby="email-error">
  <p id="email-error" class="error">Please enter a valid email address (e.g., name@example.com)</p>
</div>
```

```javascript
form.addEventListener('submit', (e) => {
  const errors = form.querySelectorAll('[aria-invalid="true"]');
  if (errors.length) {
    e.preventDefault();
    document.getElementById('error-summary').textContent = `${errors.length} errors found. Please fix them and try again.`;
    errors[0].focus();
  }
});
```

## Form labels

Every input has an explicit (`for`/`id`) or implicit (wrapping) label; placeholder is not a label. Hints go in `aria-describedby`.

```html
<label for="email">Email address</label>
<input type="email" id="email" name="email" autocomplete="email" required>

<label for="password">Password</label>
<input type="password" id="password" aria-describedby="password-requirements">
<p id="password-requirements">Must be at least 8 characters with one number.</p>
```

## Dragging movements

Drag needs a single-pointer alternative (WCAG 2.5.7), including sliders, map panning and colour pickers.

```html
<li>
  <span>Item 1</span>
  <button aria-label="Move Item 1 up">↑</button>
  <button aria-label="Move Item 1 down">↓</button>
</li>
```

## ARIA tabs

`role="tablist"`, `tab`, `tabpanel` with `aria-selected` and `aria-controls`. Arrow keys move between tabs; active tab `tabindex="0"`, others `-1`.

```html
<div role="tablist" aria-label="Product information">
  <button role="tab" id="tab-1" aria-selected="true" aria-controls="panel-1">Description</button>
  <button role="tab" id="tab-2" aria-selected="false" aria-controls="panel-2" tabindex="-1">Reviews</button>
</div>
<div role="tabpanel" id="panel-1" aria-labelledby="tab-1"></div>
<div role="tabpanel" id="panel-2" aria-labelledby="tab-2" hidden></div>
```

## Live regions and notifications

`aria-live="polite"` waits for a pause; `role="alert"` (assertive) interrupts. Clear the container first so a repeated message announces again.

```html
<div id="polite-announcer" aria-live="polite" aria-atomic="true" class="status"></div>
<div id="assertive-announcer" role="alert"></div>
```

```javascript
function showNotification(message, type = 'polite') {
  const container = document.getElementById(`${type}-announcer`);
  container.textContent = '';
  requestAnimationFrame(() => { container.textContent = message; });
}
```

## Screen reader commands

| Action | VoiceOver (Mac) | NVDA (Windows) |
|--------|-----------------|----------------|
| Start/Stop | ⌘ + F5 | Ctrl + Alt + N |
| Next item | VO + → | ↓ |
| Previous item | VO + ← | ↑ |
| Activate | VO + Space | Enter |
| Headings list | VO + U, then arrows | H / Shift + H |
| Links list | VO + U | K / Shift + K |

## Link and dialog markup

```html
<a href="https://external.com" target="_blank" rel="noopener">External site <span class="visually-hidden">(opens in new tab)</span></a>
<div role="dialog" aria-modal="true" aria-labelledby="dialog-title"><h2 id="dialog-title">Confirm Action</h2></div>
<div role="status">Loading complete</div>
```

## WCAG 2.2 criteria

### Level A

| Criterion | Requirement |
|---|---|
| **1.1.1** Non-text Content | Text alternatives for images, icons |
| **1.2.1** Audio-only/Video-only | Transcript or audio description |
| **1.2.2** Captions | Captions for video with audio |
| **1.2.3** Audio Description | Audio description for video |
| **1.3.1** Info and Relationships | Presentation-conveyed info is programmatic |
| **1.3.2** Meaningful Sequence | Logical reading order |
| **1.3.3** Sensory Characteristics | Instructions not solely shape, color, size, location, orientation, sound |
| **1.4.1** Use of Color | Color not the only visual means |
| **1.4.2** Audio Control | Auto-playing audio can be paused/stopped |
| **2.1.1** Keyboard | All functionality by keyboard |
| **2.1.2** No Keyboard Trap | Focus can always move away |
| **2.1.4** Character Key Shortcuts | Single-key shortcuts can be turned off or remapped |
| **2.2.1** Timing Adjustable | Time limits can be extended |
| **2.2.2** Pause, Stop, Hide | Moving/blinking content can be paused |
| **2.3.1** Three Flashes | No more than 3 flashes per second |
| **2.4.1** Bypass Blocks | Skip link or landmarks |
| **2.4.2** Page Titled | Descriptive titles |
| **2.4.3** Focus Order | Order preserves meaning |
| **2.4.4** Link Purpose | Clear from text or context |
| **2.5.1** Pointer Gestures | Multi-point gestures have single-pointer alternatives |
| **2.5.2** Pointer Cancellation | Down-event doesn't trigger action |
| **2.5.3** Label in Name | Accessible name contains visible label |
| **2.5.4** Motion Actuation | Motion-triggered functions have alternatives |
| **3.1.1** Language of Page | Default language set in HTML |
| **3.2.1** On Focus | No unexpected change on focus |
| **3.2.2** On Input | No unexpected change on input |
| **3.2.6** Consistent Help | Help in the same relative order across pages |
| **3.3.1** Error Identification | Errors clearly described |
| **3.3.2** Labels or Instructions | Inputs have labels or instructions |
| **3.3.7** Redundant Entry | Earlier entries auto-populated or selectable |
| **4.1.2** Name, Role, Value | Accessible names and correct roles |

### Level AA

| Criterion | Requirement |
|---|---|
| **1.2.4** Captions (Live) | Live audio has captions |
| **1.2.5** Audio Description | Pre-recorded video has audio description |
| **1.3.4** Orientation | No orientation restriction |
| **1.3.5** Identify Input Purpose | Input purpose programmatically determinable |
| **1.4.3** Contrast (Minimum) | 4.5:1 normal text, 3:1 large |
| **1.4.4** Resize Text | 200% without loss of functionality |
| **1.4.5** Images of Text | Use text, not images of text |
| **1.4.10** Reflow | Reflows at 320px without horizontal scroll |
| **1.4.11** Non-text Contrast | UI components 3:1 |
| **1.4.12** Text Spacing | Adapts to text spacing changes |
| **1.4.13** Content on Hover/Focus | Dismissible, hoverable, persistent |
| **2.4.5** Multiple Ways | Multiple ways to find pages |
| **2.4.6** Headings and Labels | Descriptive |
| **2.4.7** Focus Visible | Visible focus indicator |
| **2.4.11** Focus Not Obscured (Minimum) | Focus not entirely hidden by author content |
| **2.5.7** Dragging Movements | Single-pointer alternatives |
| **2.5.8** Target Size (Minimum) | ≥24×24 CSS px (with exceptions) |
| **3.1.2** Language of Parts | Language changes marked |
| **3.2.3** Consistent Navigation | Same across pages |
| **3.2.4** Consistent Identification | Same function, same label |
| **3.3.3** Error Suggestion | Suggest corrections when known |
| **3.3.4** Error Prevention (Legal) | Reversible or confirmed actions |
| **3.3.8** Accessible Authentication (Minimum) | No cognitive function test for login without alternative or assistance |
| **4.1.3** Status Messages | Announced to screen readers |

### Level AAA

| Criterion | Requirement |
|---|---|
| **1.4.6** Contrast (Enhanced) | 7:1 normal, 4.5:1 large |
| **1.4.8** Visual Presentation | Selectable foreground/background colors |
| **1.4.9** Images of Text (No Exception) | No images of text |
| **2.1.3** Keyboard (No Exception) | All functionality by keyboard |
| **2.2.3** No Timing | No time limits |
| **2.2.4** Interruptions | Can be postponed |
| **2.2.5** Re-authenticating | Data preserved |
| **2.2.6** Timeouts | Warn of data loss from inactivity |
| **2.3.2** Three Flashes | No content flashes more than 3 times |
| **2.3.3** Animation from Interactions | Motion animation can be disabled |
| **2.4.8** Location | User location in site available |
| **2.4.9** Link Purpose (Link Only) | Clear from link text alone |
| **2.4.10** Section Headings | Sections have headings |
| **2.4.12** Focus Not Obscured (Enhanced) | No part hidden |
| **2.4.13** Focus Appearance | Sufficient area and contrast, not obscured |
| **3.1.3** Unusual Words | Definitions available |
| **3.1.4** Abbreviations | Expanded |
| **3.1.5** Reading Level | Alternative for complex text |
| **3.1.6** Pronunciation | Available where needed |
| **3.2.5** Change on Request | Changes only by user |
| **3.3.5** Help | Context-sensitive help |
| **3.3.6** Error Prevention (All) | Submissions reviewable |
| **3.3.9** Accessible Authentication (Enhanced) | No cognitive function test, no object/personal-content exception |

Changed from 2.1: removed 4.1.1 Parsing (A); added 2.4.11 (AA), 2.4.12 (AAA), 2.4.13 (AAA), 2.5.7 (AA), 2.5.8 (AA), 3.2.6 (A), 3.3.7 (A), 3.3.8 (AA), 3.3.9 (AAA).

## Testing tools and sources

- axe DevTools ([deque.com/axe](https://www.deque.com/axe/)), WAVE ([wave.webaim.org](https://wave.webaim.org/)): browser extensions; Lighthouse: Chrome DevTools → Lighthouse
- NVDA ([nvaccess.org](https://www.nvaccess.org/)), VoiceOver (built into macOS): screen readers
- Colour Contrast Analyser ([tpgi.com](https://www.tpgi.com/color-contrast-checker/)): desktop app
- [WCAG 2.2 W3C Recommendation](https://www.w3.org/TR/WCAG22/), [What's New in WCAG 2.2](https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/)
