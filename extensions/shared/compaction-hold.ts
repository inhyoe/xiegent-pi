/**
 * Whether xiegent-ux/handoff is about to cancel Pi's threshold compaction. Handlers of `session_before_compact` that load
 * before it (xiegent-memory's reflection and wiki, which call a model) ask here, or they would run on every held turn.
 * On globalThis because each extension has its own module cache.
 */
const KEY = Symbol.for("xiegent.compaction-hold.v2");
const slot = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
// Extension contexts are fresh for every event, but share the same session manager.
const held = (slot[KEY] ??= new WeakSet<object>());

export function holdCompaction(manager: object, hold: boolean): void {
	if (hold) held.add(manager);
	else held.delete(manager);
}

export function compactionHeld(manager: object, reason: unknown): boolean {
	return reason === "threshold" && held.has(manager);
}
