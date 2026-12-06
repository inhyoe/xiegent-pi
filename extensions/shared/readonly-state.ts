/**
 * 공유 RO 상태 (shared RO state): guardrails publishes whether RO mode (gateReadOnlyToolCall) is on,
 * and xiegent-task reads it when it builds or continues a child that may edit files
 * (docs/specs/2026-11-09-reviewer-small-fix-design.md R1).
 *
 * Each extension loads through its own jiti loader (moduleCache: false), so a module variable is not
 * shared: the state lives on globalThis under a Symbol.for key and is updated in place, never replaced.
 *
 * No pi imports: tests import this module directly.
 */

export const READONLY_STATE_KEY = Symbol.for("xiegent.guardrails.readonly.v1");

interface SharedReadOnlyState {
	readOnly: boolean;
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

/** Publishes the current RO mode flag: creates the shared object once, then updates the same object. */
export function publishReadOnly(readOnly: boolean): void {
	const g = slot();
	const current = g[READONLY_STATE_KEY];
	if (current !== null && typeof current === "object" && !Array.isArray(current)) {
		(current as SharedReadOnlyState).readOnly = readOnly === true;
		return;
	}
	const fresh: SharedReadOnlyState = { readOnly: readOnly === true };
	g[READONLY_STATE_KEY] = fresh;
}

/**
 * True only when the shared object exists and says RO mode is off. A missing object, a value of
 * another type, or any readOnly other than the boolean false counts as on (fail closed).
 */
export function readOnlyIsOff(): boolean {
	const current = slot()[READONLY_STATE_KEY];
	if (current === null || typeof current !== "object" || Array.isArray(current)) return false;
	return (current as { readOnly?: unknown }).readOnly === false;
}
