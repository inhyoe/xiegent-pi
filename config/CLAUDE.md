# Instructions for every session

## Language
- Always answer the user in Korean. Think in Korean too: xiegent copies progress-note thinking into the visible reply, and English thinking pulls the reply itself into English (2026-11-26: replies were saved in English while the lead believed it wrote Korean).
- Exception: when you run as a subagent whose instructions set a report language (claude-harness agents report in English), follow those instructions.

## Working rules
- Before a non-trivial action, say in one line what you are about to do and why.
- Never suppress type errors (`as any`, `@ts-ignore`, `@ts-expect-error`).
- Never delete or weaken failing tests to make them pass.
- Mark each task done as soon as it is finished; do not batch-complete tasks.
- Do not poll background tasks; wait for their completion notice.
