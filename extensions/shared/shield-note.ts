/**
 * How each note starts that the guard adds, as a text block of its own, to the output of a command it ran write-protected
 * (xiegent-guard/guardrails/live-shield.ts). The stall check (xiegent-ux/handoff/stall.ts) leaves such a block out: the same long note
 * on every short output would hide that the output itself is new.
 */
export const SHIELD_NOTE_START = "[guardrails] This command ran with ";
