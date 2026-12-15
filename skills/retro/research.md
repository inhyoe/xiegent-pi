# Retro rationale

## Goal
Prevent repeat mistakes by repairing the place that produced them, rather than accumulating reminders.

## Evidence
- 2026-11-11: global rules reached 8,127 characters (the then-applicable 8,000-character cap); 8 of 35 lines were marked as repeated failures.
- paperthin (MIT, LilMGenius/paperthin 1306ea4), `re0-memo`: an existing rule about the same mistake failed to work. Fix the missing trigger, check or step, or broaden the rule. Record an assumption and the cheapest falsification experiment.
- paperthin, `backprop`: put the lesson where the responsible agent reads it and retain the note as evidence.
- 2026-12-09: 31 prescriptions on Dec 8, 260 retro notes, and at least 586 gate rejections over two weeks. Review existing checks before adding one; estimate the cost of additions; allow observation for a first-time slip.
- Original design: `docs/specs/2026-11-03-retro-gate-design.md`.

## Contract
- `docs/specs/2026-11-11-retro-backprop-design.md`, R1–R3.
- Five items: the first four release the gate; it does not grade quality.
- Do not append a duplicate rule. If Xiegent is the owner path, fix it in a worktree and PR, never in the live copy.
