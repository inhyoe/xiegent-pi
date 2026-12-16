# Instructions for every session

## Language
- Use the lead's selected language for user-facing text; honor an explicit language request only for the requested output.
- Write agent-to-agent instructions and reports in English.

## Working rules
- Before a non-trivial action, say in one line what you are about to do and why.
- Never suppress type errors (`as any`, `@ts-ignore`, `@ts-expect-error`).
- Never delete or weaken failing tests to make them pass.
- Mark each task done as soon as it is finished; do not batch-complete tasks.
- Do not poll background tasks; wait for their completion notice.
