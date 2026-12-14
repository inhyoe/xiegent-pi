# Skill mechanics
Apply [writing-for-agents](SKILL.md) to the body and pointers.

## Invocation
Keep a model-facing `description` and omit `disable-model-invocation` when automatic discovery or another skill needs this one. It remains callable by name; its description costs context every turn. Describe each distinct trigger once.

If only the user decides, set `disable-model-invocation: true`. Keep a one-line human summary instead of trigger lists. This removes the standing context cost but leaves discovery to the user. Shared reference for manual skills belongs in a plain file both can link to.

## Splitting by invocation
A new automatic skill earns its permanent description only when it needs an independent trigger the user actually says or another skill must reach it directly.

## Router skills
When manual commands are hard to remember, one manual router can list which to use when. It can suggest, not invoke, manual-only skills.
