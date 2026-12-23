---
name: prototype
disable-model-invocation: true
description: "Prototype a UI, state model or logic to answer a design question with throwaway code."
---

# Prototype

A prototype is **throwaway code that answers a question**; the question decides the shape.

## Pick a branch

Read the question from the prompt, the surrounding code, or ask the user if present:

- **"Does this logic / state model feel right?"** → [LOGIC.md](LOGIC.md): one shareable HTML file (free-play buttons plus tabbed guided walkthroughs) that a non-developer can drive through cases hard to reason about on paper.
- **"What should this look like?"** → [UI.md](UI.md): several radically different UI variations on one route, switched by a URL search param and a floating bottom bar.

If the question is ambiguous and the user is unreachable, follow the surrounding code (backend module → logic; page or component → UI) and state the assumption at the top of the prototype.

## Rules for both

1. **Throwaway and marked.** Put it next to the module or page it prototypes, named so it reads as a prototype. UI routes follow the project's existing routing convention.
2. **Trivial to run.** UI: one task-runner command (`pnpm <name>`, `python <path>`, `bun <path>`). Logic: one HTML file opened by double-click.
3. **No persistence.** State lives in memory. If the question involves a database, use a scratch DB or local file named "PROTOTYPE, wipe me".
4. **No polish.** No tests, no abstractions, only the error handling needed to run.
5. **Show state.** Render the full relevant state after every action (logic) or variant switch (UI).
6. **Capture when done.** Fold the validated decision into the real code. The lead commits the prototype to a throwaway branch, out of main, as a **primary source**, with a context pointer to that branch on the implementation issue. Record the verdict and the question it settled in the issue or a commit.
