/**
 * Shared wake state: xiegent-task and xiegent-ux/bg publish how many jobs will
 * wake the lead when they finish, and xiegent-review/continue reads the sum.
 * Both also count the messages they queue into a running turn, so a run without
 * a UI knows when to stop waiting (./headless-hold.ts).
 * Each extension loads through its own jiti loader (moduleCache: false), so the
 * state lives on globalThis under a Symbol.for key and is updated in place.
 * No pi imports: tests import this module directly.
 */
export const WAKE_STATE_KEY = Symbol.for("xiegent.wake.v1");

export type WakeSourceName = "task" | "bg";

interface SharedWakeState {
	sources: { task?: () => number; bg?: () => number };
	/** Messages queued into the lead's running turn so far. */
	queued?: number;
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function registerWakeSource(name: WakeSourceName, count: () => number): void {
	ensureState().sources[name] = count;
}

function ensureState(): SharedWakeState {
	const g = slot();
	const current = g[WAKE_STATE_KEY];
	if (isPlainObject(current)) {
		if (!isPlainObject(current.sources)) current.sources = {};
		return current as unknown as SharedWakeState;
	}
	const fresh: SharedWakeState = { sources: {} };
	g[WAKE_STATE_KEY] = fresh;
	return fresh;
}

/** Call right after queueing a message (completion, question, stall notice) into the lead's running turn. */
export function noteWakeQueued(): void {
	const state = ensureState();
	state.queued = wakesQueued() + 1;
}

export function wakesQueued(): number {
	const current = slot()[WAKE_STATE_KEY];
	return isPlainObject(current) && isValidCount(current.queued) ? current.queued : 0;
}

/** Work that will wake the lead, per source. A source that is missing or broken counts as 0. */
export function pendingBySource(): Record<WakeSourceName, number> {
	const current = slot()[WAKE_STATE_KEY];
	const sources = isPlainObject(current) && isPlainObject(current.sources) ? current.sources : {};
	const read = (name: WakeSourceName): number => {
		const count = sources[name];
		if (typeof count !== "function") return 0;
		try {
			const value: unknown = (count as () => unknown)();
			return isValidCount(value) ? value : 0;
		} catch {
			return 0;
		}
	};
	return { task: read("task"), bg: read("bg") };
}

export function pendingWakeups(): number | undefined {
	const current = slot()[WAKE_STATE_KEY];
	if (!isPlainObject(current)) return undefined;
	const sources = (current as { sources?: unknown }).sources;
	if (!isPlainObject(sources)) return undefined;
	const rec = sources as Record<string, unknown>;
	const task = rec.task;
	const bg = rec.bg;
	if (typeof task !== "function" || typeof bg !== "function") return undefined;
	let a: unknown;
	let b: unknown;
	try {
		a = (task as () => unknown)();
	} catch {
		return undefined;
	}
	try {
		b = (bg as () => unknown)();
	} catch {
		return undefined;
	}
	if (!isValidCount(a) || !isValidCount(b)) return undefined;
	return a + b;
}

function isValidCount(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0;
}
