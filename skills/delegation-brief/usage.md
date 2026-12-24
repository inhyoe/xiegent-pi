# Using delegation briefs

Copy the [form](SKILL.md) for a task, a batch item, a scheduled task or a follow-up. Auto-review uses the same form.

- A missing or empty field never stops a task. The result carries one `note:` line, so fill the field in the next brief if the child needed it.
- A line-leading `[Field]` starts a field that runs until the next recognized label. Indentation, bullet or heading prefixes, and a trailing colon are allowed. Legacy Korean labels remain valid. Inline labels, full-width brackets and unknown labels such as `[1]` are content, not fields.
- Turn the notes off with `XIEGENT_BRIEF_GUARD=off` or `briefGuard: false`. tests/hermetic-env.mjs uses the former.
- Document new fields in research.md and update extensions/xiegent-task/pre-guards.ts and SKILL.md together.
