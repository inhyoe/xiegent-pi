> **Additional context needed**: the "aha moment" you want users to reach, and users' experience level.

Get users to first value fast. Onboarding's job is not to teach the product but to reach the moment that proves it is worth their time. Teach the minimum, not everything.

## Assess

1. **Challenge:** what users are trying to do, what confuses them, where they stall or drop off, the "aha moment".
2. **Users:** experience level (beginner, power, mixed), motivation (exploring vs required by work), time budget (5 vs 30 minutes), alternatives they know.
3. **Success:** the minimum to learn, the key action (first project? first invite?), how we'll know (completion rate, time to value).

## Principles

- **Show, don't tell:** working examples and real functionality, not a separate tutorial mode; one thing at a time.
- **Optional:** experienced users can skip ("Skip", "I'll explore on my own"); never block the product.
- **Time to value:** front-load the 20% that gives 80% of value; save advanced features for contextual discovery.
- **Context over ceremony:** teach at point of use; empty states and tooltips are the venues.
- **Respect intelligence:** be concise; assume standard patterns are understood.

## Patterns

**Initial onboarding**
- Welcome: value proposition, what they'll accomplish, honest time estimate, skip option.
- Account setup: minimum required info (collect more later), say why you ask, smart defaults, social login when apt.
- Core concepts: 1–3, simple language, interactive when possible, progress ("step 1 of 3").
- First success: guide a real accomplishment with pre-populated examples or templates, celebrate modestly, show next steps.

**Empty states** (a first-use state carries all five: what will be here, why it matters, how to start, visual interest, contextual help such as "Need help getting started? [Watch 2-min tutorial]"; the other types need fewer: user-cleared stays light, no-results mostly needs a way out):

```
No projects yet
Projects help you organize your work and collaborate with your team.
[Create your first project] or [Start from template]
```

Types: *first use* (emphasize value, offer a template); *user cleared* (light touch, easy to recreate); *no results* (suggest another query, clear filters); *no permissions* (explain why and how to get access); *error* (what happened, retry).

**Contextual tooltips:** at the first encounter, pointing at the element, brief explanation + benefit, dismissable with "Don't show again", optional "Learn more".
**Feature announcements:** show what's new and why it matters, let users try it, dismissable. **Progressive onboarding:** badges on new/unused features, unlock complexity gradually.
**Guided tours** (complex interfaces, big product changes, domain-heavy tools): spotlight elements (dim the rest), 3–7 steps, free click-through, "Skip tour", replayable from help; interactive over passive; teach workflows ("Create a project", not "This is the project button"); provide sample data so actions work.
**Interactive tutorials** (hands-on practice, complex or high-stakes concepts): sandbox with sample data, clear objectives ("Create a chart showing sales by region"), step guidance, validation, graduation moment.
**Help:** contextual links, keyboard shortcut reference, searchable help center, videos for complex workflows, `?` icons near complex features, "Learn more" in tooltips, shortcut hints (`⌘K` on search).

## Implementation

Tooltips: Floating UI, Tippy.js. Tours: Driver.js, React Joyride (both MIT). Modals: focus trap, backdrop, ESC closes. Track "seen" state in LocalStorage and completion/drop-off in analytics.

```javascript
// Namespace keys by account id + onboarding version, so a shared browser
// doesn't let one account's progress hide onboarding for another.
localStorage.setItem('onboarding-completed:v1:' + userId, 'true');
localStorage.setItem('feature-tooltip-seen-reports:v1:' + userId, 'true');
```

**IMPORTANT**: never repeat onboarding; track completion and respect dismissals.

**NEVER**:
- Force a long onboarding before use, or hide/obscure "Skip"
- Patronize with obvious explanations or flood with upfront information
- Repeat a dismissed tooltip, or show initial onboarding to returning users
- Block all UI during a tour
- Build a tutorial mode disconnected from the real product

## Verify with real users

Time to completion, comprehension, next action taken, skip rate (high = too long or low value), completion rate (low = simplify), time to value.

When users hit the aha moment fast and don't drop off, hand off to `/skill:impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
