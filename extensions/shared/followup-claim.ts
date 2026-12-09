/**
 * One follow-up per settle: replycheck and continue claim the right to send a
 * follow-up user message for a settle (identified by the session leaf id).
 * Shared on globalThis (separate jiti loaders) and updated in place.
 * No pi imports: tests import this module directly.
 */
export const FOLLOWUP_CLAIM_KEY = Symbol.for("xiegent.followup.v1");

export type FollowupOwner = "replycheck" | "continue" | "handoff" | "lead429";

interface SharedFollowupClaim {
	key: string;
	owner: FollowupOwner;
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function settleKey(ctx: unknown): string | undefined {
	try {
		if (!isPlainObject(ctx)) return undefined;
		const sm = (ctx as { sessionManager?: unknown }).sessionManager;
		if (!isPlainObject(sm)) return undefined;
		const fn = (sm as { getLeafId?: unknown }).getLeafId;
		if (typeof fn !== "function") return undefined;
		const v: unknown = (fn as () => unknown).call(sm);
		return typeof v === "string" && v.length > 0 ? v : undefined;
	} catch {
		return undefined;
	}
}

export function claimFollowup(key: unknown, owner: FollowupOwner): boolean {
	if (owner !== "replycheck" && owner !== "continue" && owner !== "handoff" && owner !== "lead429") return false;
	if (typeof key !== "string" || key.length === 0) {
		return owner === "replycheck";
	}
	const g = slot();
	const current = g[FOLLOWUP_CLAIM_KEY];
	if (isPlainObject(current)) {
		const state = current as { key?: unknown; owner?: unknown };
		if (state.key === key) return false;
		state.key = key;
		state.owner = owner;
		return true;
	}
	const fresh: SharedFollowupClaim = { key, owner };
	g[FOLLOWUP_CLAIM_KEY] = fresh;
	return true;
}
