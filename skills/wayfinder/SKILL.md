---
name: wayfinder
description: "Use to plan work too large for one session with a map of decision tickets. Skip when the route is clear or the work fits one session."
disable-model-invocation: true
---

# Wayfinder

A loose idea is too big for one session, and the way to the **destination** is unclear. Chart a shared map of **decision tickets**, then resolve them one at a time. A ticket answers a question; it is not a slice of the build. The map is done when someone can act without another planning decision. Plan rather than execute unless the user puts execution in the map's Notes.

## The map and its tickets

Keep the map and its child tickets in the repo's local Markdown tracker. If there is no convention, keep one map file and one Markdown file per child next to it. Use relative links and keep the artifacts local.

Refer to maps and tickets by their **titles**, wrapping the title in a link where useful. The map is an index, not a second store for decisions: the answer lives in its ticket.

```markdown
## Destination
<one or two lines describing the spec, decision, or change the map leads to>
## Notes
<domain, skills to consult, and standing preferences>
## Decisions so far
- [<closed ticket title>](link): <one-line gist>
## Not yet specified
<in-scope questions that aren't yet sharp enough for a ticket>
## Out of scope
<work ruled beyond the destination, with reasons>
```

Each ticket states one precise question sized to a session, its type, status, assignee, and links to any blockers. Link supporting artifacts instead of pasting them. Claim it by recording the assignee before doing work. The **frontier** is all open, unclaimed tickets whose blockers are closed. Check the current status before claiming one; other sessions may be working from the same map.

### Ticket types

- **Research** (agent): uncover a fact a decision waits on. For isolated research, use a fresh `librarian` or `explore` task and save the evidence locally. It always blocks a clarification ticket where the findings are discussed.
- **Prototype** (human): use [prototype](../prototype/SKILL.md) when a design decision depends on seeing how something looks or behaves. Link the prototype from the answer.
- **Clarification** (human): the default. Use [clarify](../clarify/SKILL.md) to resolve the open question and [domain-modeling](../domain-modeling/SKILL.md) when it changes vocabulary or domain decisions.
- **Task** (human or agent): do the manual work that blocks a decision but isn't itself research, clarification, or a prototype. Hand the human a checklist if needed. Record what was done and facts the next ticket needs.

Human tickets require a live exchange; don't answer on the user's behalf.

## Chart the map

1. **Name the destination.** Use [clarify](../clarify/SKILL.md) to pin down the destination before drawing the scope. Use [domain-modeling](../domain-modeling/SKILL.md) when the destination changes the domain model.
2. **Map the frontier breadth-first.** Surface open decisions across the whole effort. If there is no fog and the route fits one session, stop and ask how to proceed.
3. **Write the map.** Fill Destination and Notes; start with no decisions. Put in-scope uncertainty in **Not yet specified**. Make a ticket only if its question can be stated precisely now, even if blocked. Don't pre-slice the fog.
4. **Create tickets, then wire blockers.** Write all tickets before linking them, so every link names a real target.
5. Delegate independent unblocked research tickets in fresh contexts; have the lead record the answers in the local tracker. Stop charting without resolving non-research tickets.

## Work through the map

1. Read the named map, not all the ticket bodies. Choose the user-named ticket or the first frontier ticket; claim it before working. If none is free, see why: tickets claimed or blocked elsewhere, name them to the user and stop; only **Not yet specified** left, ask the user how to turn it into tickets; nothing left, hand off the map.
2. Resolve it according to its type. Read related tickets only when needed and consult the skills named in Notes.
3. Record the answer in the ticket, close it, and add its titled link and gist under **Decisions so far**.
4. Move any newly precise open questions from **Not yet specified** into tickets and wire their blockers. If a live ticket turns out to be outside the destination, close it and link it under **Out of scope** with the reason, not under **Decisions so far**. Reconcile other tickets the answer invalidates.
5. Resolve no more than one ticket per session, except independent research. The map isn't done until **Not yet specified** is empty; when no in-scope decision remains either, hand off the map instead of doing the work.
