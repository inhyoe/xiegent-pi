# Orchestration Patterns

The lead (or the user), not a subagent, coordinates review. Give each reviewer the smallest complete artifact and contract; a previous reviewer's summary is not a substitute for either.

- **Direct review:** Use one fresh `reviewer` task for one artifact and perspective. This is the default.
- **Parallel review:** Use separate tasks for genuinely independent perspectives on the same unchanged artifact, with no shared edits. The lead reconciles the findings. If the second check depends on the first answer, run them in order instead.
- **User-driven pipeline:** When phases depend on user judgment or earlier decisions, hand off each phase with its results and wait for the decision. Don't automate away that checkpoint.
- **Research isolation:** When supporting a decision requires reading far more than the review needs, give the source search to an `explore` or `librarian` task and pass only relevant evidence to the reviewer.

Avoid router subagents, reviewer-to-reviewer delegation, chains of paraphrases, and nested review trees. Add a reviewer for a distinct check, not as a layer between the lead and the artifact.
