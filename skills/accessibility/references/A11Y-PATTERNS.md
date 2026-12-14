# Accessibility Code Patterns

Patterns linked from [SKILL.md](../SKILL.md).

## Modal focus trap

Tab/Shift+Tab cycle inside the modal; Escape closes. Prefer native `<dialog>`, which traps focus itself.

```javascript
function openModal(modal) {
  const f = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
  const first = f[0], last = f[f.length - 1];
  modal.addEventListener('keydown', (e) => {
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
<div class="field" aria-live="polite">
  <label for="email">Email</label>
  <input type="email" id="email" aria-invalid="true" aria-describedby="email-error">
  <p id="email-error" class="error" role="alert">Please enter a valid email address (e.g., name@example.com)</p>
</div>
```

```javascript
form.addEventListener('submit', (e) => {
  const firstError = form.querySelector('[aria-invalid="true"]');
  if (firstError) {
    e.preventDefault();
    firstError.focus();
    const summary = document.getElementById('error-summary');
    summary.textContent = `${errors.length} errors found. Please fix them and try again.`;
    summary.focus();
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
<div aria-live="polite" aria-atomic="true" class="status"></div>
<div role="alert" aria-live="assertive"></div>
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
