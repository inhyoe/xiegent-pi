# Using delegation briefs

Copy a [form](SKILL.md) before task (including batches and scheduled tasks), Agent or follow-ups. Auto-review uses the same forms. Only task_send replies to a worker question are exempt. Use tasks instead of SubagentWorkflow.

- When rejected, fill every missing field and retry once. Use `none - reason` if truly inapplicable; TODO, - and … are empty.
- A line-leading `[Field]` starts a field that runs until the next recognized label. Indentation, bullet or heading prefixes, and a trailing colon are allowed. Use exact English labels. Legacy Korean labels remain valid; resolve any conflicting bilingual values before retrying. Inline labels, full-width brackets and unknown labels such as `[1]` are content, not fields. Complete one repair or continuation form; never mix incomplete forms.
- For emergencies only: `XIEGENT_BRIEF_GUARD=off` or `briefGuard: false`. tests/hermetic-env.mjs uses the former.
- Document new fields in research.md and update extensions/xiegent-task/pre-guards.ts and SKILL.md together.
