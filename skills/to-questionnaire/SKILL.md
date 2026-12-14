---
name: to-questionnaire
description: "Write a questionnaire for decisions requiring someone else’s knowledge."
disable-model-invocation: true
---

Ask about the handoff, not the subject. The recipient supplies the missing knowledge.

1. In one exchange identify the recipient, role, expertise, relationship and what they know that the user doesn't. Match tone and context.
2. In one exchange list specific facts or decisions the user needs to act.
3. Write `to-questionnaire-<slug>.md` in the current folder using the topic slug. Verify the file exists and every need has a question. Report the path.

## Document structure
Design for a meeting or a single async reply. Put the most important questions first, grouped by theme for longer lists. One idea per question with a response stub. Include a one-line reason only to prevent misreading or throwaway answers.

<questionnaire-template>

# <Questionnaire title>

**Purpose:** <decision at stake>

**From:** <user>, **To:** <recipient>, **How your answers will be used:** <use>

## Context

<One paragraph for a newcomer.>

## How to answer

<Deadline and rough effort.> Partial answers and “I don't know” help; flag uncertainty.

## <Theme heading>

<question-example>
### What load is expected at launch?

_Why this matters: it determines when to provision for bursts._

>
</question-example>

## Anything else?

What have we missed?

</questionnaire-template>
