# Using clarify

Auto-injection handles clear requests directly. Explicit command: `/clarify <request>`. See [scoring and exceptions](SKILL.md).

Output: verdict block at top (Clear: yes/no - N/10, To do, Not doing, Missing, Filled in, Boundaries, Questions)

Ask only about hard-to-reverse decisions via `ask_user`, 1–4 per round for at most two rounds. On Skip, silence or round limit, use defaults only for reversible choices such as report format. Hold required approvals (publish, deploy, delete, pay, send externally) until explicit consent. Summarize small work in one line. For project work, record answers in Clarifications and secure approval before implementation.
