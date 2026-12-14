# Logic Prototype

A single self-contained HTML file (a **shareable demo**) where anyone drives a state model by clicking buttons. Use it for **business logic, state transitions, or data shape** that looks fine on paper but may feel wrong under real cases ("does this state machine handle X then Y?", "can this data model represent…?", "what should the API feel like?"). For "what should this look like," use [UI.md](UI.md).

A non-developer (designer, PM, domain expert) should be able to run it, so it speaks their language.

## Steps

1. **State the question.** One paragraph in a visible intro at the top of the demo: the state model and the question, so it can be checked later.
2. **Isolate the logic** in one `<script>` block as a small pure module that could be lifted into the real codebase. Pick the shape the question needs, not the easiest to wire:
   - pure reducer `(state, action) => state` for discrete events;
   - state machine, when "which actions are legal now" is part of the question;
   - pure functions over plain data, when there is no current state;
   - class/module with a clear method surface, when the logic owns ongoing state.

   No DOM, `document`, or button handlers inside it. The page calls it; nothing flows back.
3. **Build the file.** Plain HTML/CSS/JS inline: no framework, bundler, or server, so it opens by double-click and survives email. Labels use domain language, not code terms. Top to bottom:
   1. Title and one line on what the demo explores (the question).
   2. **Current state**: full relevant state as labelled fields (not raw JSON), re-rendered after every click, with what just changed called out.
   3. **Free-play buttons**: one per action, always available, any order.
   4. **Guided walkthroughs**: one **scenario** per tab with a plain-language description (situation, what to watch for) and the ordered buttons to press. Each step is a real button that performs the action and advances. Starting a walkthrough resets to a known initial state.

   Scenarios cover the awkward cases: the happy path, a tricky edge case, something that should be illegal. Style: clean typography, generous spacing, one accent colour, no animation.
4. **Hand it over.** Send or open the file. "Wait, that shouldn't be possible" and "I assumed X would differ" are bugs in the _idea_, the point of the exercise. Add actions or scenarios on request.
5. **Capture** as in [SKILL](SKILL.md): the validated reducer/machine/functions lift into the real module (the decision); the HTML shell goes to the throwaway branch as the primary source, re-runnable as one file.

## Anti-patterns

- No tests, no real database (in-memory unless the question is persistence), no generalising beyond the one question.
- No DOM references in the logic module; the page stays a thin shell, or the module is no longer liftable.
- No framework, bundler, or server; they defeat "shareable".
- Never ship the HTML shell to production; the logic module behind it is what's worth keeping.
