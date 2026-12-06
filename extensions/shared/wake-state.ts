/**
 * Shared wake state: xiegent-task and xiegent-ux/bg publish how many jobs will
 * wake the lead when they finish, and xiegent-review/continue reads the sum.
 * Each extension loads through its own jiti loader (moduleCache: false), so the
 * state lives on globalThis under a Symbol.for key and is updated in place.
 * No pi imports: tests import this module directly.
 */
export const WAKE_STATE_KEY = Symbol.for("xiegent.wake.v1");

export type WakeSourceName = "task" | "bg";

interface SharedWakeState {
	sources: { task?: () => number; bg?: () => number };
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function registerWakeSource(name: WakeSourceName, count: () => number): void {
	const g = slot();
	const current = g[WAKE_STATE_KEY];
	if (isPlainObject(current)) {
		const state = current as { sources?: unknown };
		if (!isPlainObject(state.sources)) state.sources = {};
		(state.sources as Record<string, unknown>)[name] = count;
		return;
	}
	const fresh: SharedWakeState = { sources: { [name]: count } };
	g[WAKE_STATE_KEY] = fresh;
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
