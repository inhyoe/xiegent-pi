---
name: clarify
disable-model-invocation: true
description: Settle the choices that change the result before acting on a request (/clarify).
---

# Clarify
Runs when the user types `/skill:clarify <request>`. `/clarify <request>` sends only a short form of steps 1, 2 and 4, not this file. Nothing is injected into other requests.

## 1. Look first
Read the repository, GLOSSARY.md and ADRs. Decide names, locations, formats and defaults yourself. A request with a means but no goal: agree on the goal through [focus-lens](../focus-lens/SKILL.md).

## 2. Ask only about boundaries
A boundary is a choice that changes the result or is hard to reverse. With none, say what you will do and start.
- Use `ask_user`, 1–4 independent questions per round, at most two rounds. Prerequisites come first.
- Start the context with what the answer changes. Put the supported choices first with the recommended one on top and its reason, then “Skip” with the default it applies.
- On Skip, silence or the round limit, use defaults only for reversible choices, and say so in one line.
- A skip or a missing reply is not approval to publish, deploy, delete, pay or send externally.

## 3. Say what you will do
List each task with the check that proves it, what you will not do, and the assumptions you filled in, marked (assumption).

## 4. Project-size work
For work with multiple stages or people, write one `YYYY-MM-DD-<slug>-design.md` in designDir from `xiegent-clarify.json` in the Pi agent directory (default `docs/specs`). Record answers under `## Clarifications` as `- Q: … → A: …`. Give each requirement a SHALL and a scenario (WHEN/THEN). Wait for approval before product code, scaffolding or dependency installs. For guards, security, concurrency or processes, have a reviewer read the design first.
