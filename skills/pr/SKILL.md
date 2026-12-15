---
name: pr
description: "Write a PR body."
metadata:
  credits:
    skill: show-me
    author: Dex Horthy
    organisation: Humanlayer
    url: "https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md"
---

Use the user's terms from `GLOSSARY.md`. Start directly with this template:

```markdown
## Summary

<the one reason a maintainer needs to accept this change>

<smallest useful sketch>

## Evidence

- **Before:** <screenshot/output/failing test>
  **After:** <screenshot/output/passing test>
- **Decided for you:** <choices or assumptions made without the user, or none>
- **Not covered:** <one path the checks above do not reach>

## Merge Danger

**Door:** <one-way or two-way>
<why, if needed>

**Blast Radius:** <one word>
<affected users or systems, if needed>
```

### Summary
Place each sketch beside its claim. Show just the relevant boundaries: pseudocode for logic, call tree for control flow, component tree with state for UI, shallow file tree for ownership, Mermaid for interactions. Use a diff for familiar structure:

```diff
 on(save)
-  write content
+  if unchanged: return cached result
+  write content
+  invalidate cache
```

Show the whole block instead when mostly new, when context determines order or ownership, or for copyable output.

### Evidence
Show the actual change: screenshots for visual work where available, otherwise execution output or the specific failing then passing test in pseudocode. For a feature that calls an external model or CLI, Before/After includes one run of the real command against the real model or CLI before merge. Before opening, grill the change as a hostile reviewer would: the decisions and edge cases you find go in the last two lines, not into silence.

### Merge Danger
Classify rollback cost: destructive or irreversible changes are one-way. Consider scope, including affected consumers, layout shifts and mobile regressions.
