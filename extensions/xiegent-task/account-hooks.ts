/**
 * Optional account hooks: a private extension may register an object at globalThis[ACCOUNT_HOOKS_KEY] to move a child's
 * model onto other accounts of the same company (rotation, following the lead's account). Without one, or when a hook
 * is not a function, returns a wrong shape or throws, every function here is the identity: the child runs the model
 * its role is configured with. The key lives on globalThis so every module copy and a /reload see the same hooks.
 */

export const ACCOUNT_HOOKS_KEY = Symbol.for("xiegent.task.accountHooks.v1");

/** `off` turns every hook off (the child keeps its configured model). */
export const FOLLOW_SUBS_ENV = "XIEGENT_TASK_FOLLOW_SUBS";

/** Account provider name -> the provider whose account it is. */
export type Accounts = ReadonlyMap<string, string>;

export interface FollowLeadOpts {
	leadProvider: string | undefined;
	accounts: Accounts | undefined;
	isKnown?: (model: string) => boolean;
}

export interface SpreadOpts {
	accounts: Accounts | undefined;
	/** True for an `<account>/<id>` a child may run on. */
	usable: (ref: string) => boolean;
	/** Session file of a continued session, whose last account it starts on. */
	resumed?: string;
	/** Rule for refs that are not spread; identity when absent. */
	move?: (ref: string) => string;
	note?: (line: string) => void;
}

type ChainSpec = { model?: string; fallback?: string[]; limitRoute?: { candidates: { model: string }[]; fallback?: { model: string }[] } };

/** The hook object a private extension registers; every member is optional. */
export interface AccountHooks {
	readAccounts?(): Accounts | undefined;
	accountsOf?(base: string, accounts: Accounts | undefined): string[];
	accountGroupOf?(ref: string, accounts: Accounts | undefined): string | undefined;
	followLeadAccount?(model: string, opts: FollowLeadOpts): string | undefined;
	spreadChain?<S extends ChainSpec>(spec: S, opts: SpreadOpts): S;
	pinSession?(key: string, model: string): void;
	subscriptionOnly?(provider: string): boolean;
	managesRetry?(model: string): boolean;
}

function call<T>(name: keyof AccountHooks, fallback: T, valid: (v: unknown) => boolean, args: unknown[]): T {
	const hooks = (globalThis as unknown as Record<symbol, unknown>)[ACCOUNT_HOOKS_KEY];
	if (!hooks || typeof hooks !== "object") return fallback;
	try {
		// Read inside try: a getter or a proxy on the hook object may throw too.
		const fn = (hooks as Record<string, unknown>)[name];
		if (typeof fn !== "function") return fallback;
		const v: unknown = fn.apply(hooks, args);
		return valid(v) ? (v as T) : fallback;
	} catch {
		return fallback;
	}
}

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
// Index loops, not every(): every() skips the empty slots of a sparse array.
const allOf = (v: unknown, ok: (c: unknown) => boolean): boolean => {
	if (!Array.isArray(v)) return false;
	for (let i = 0; i < v.length; i++) if (!ok(v[i])) return false;
	return true;
};
const isRefList = (v: unknown): v is string[] => allOf(v, isString);
const isModelList = (v: unknown): boolean => allOf(v, (c) => !!c && typeof c === "object" && isString((c as { model?: unknown }).model));
const isLimitRoute = (v: unknown): boolean => {
	if (!v || typeof v !== "object") return false;
	const r = v as { candidates?: unknown; fallback?: unknown };
	return isModelList(r.candidates) && (r.fallback === undefined || isModelList(r.fallback));
};

export function readAccounts(): Accounts | undefined {
	return call<Accounts | undefined>("readAccounts", undefined, (v) => v instanceof Map, []);
}

export function accountsOf(base: string, accounts: Accounts | undefined): string[] {
	return call("accountsOf", [base], (v) => Array.isArray(v) && v.length > 0 && v.every(isString), [base, accounts]);
}

export function accountGroupOf(ref: string, accounts: Accounts | undefined): string | undefined {
	return call<string | undefined>("accountGroupOf", undefined, isString, [ref, accounts]);
}

export function followLeadAccount(model: string, opts: FollowLeadOpts): string {
	return call("followLeadAccount", model, isString, [model, opts]);
}

/** The spec with its model chain in first-seen order without repeats, as before account hooks existed; the spec itself when nothing repeats. */
function dedupeChain<S extends ChainSpec>(spec: S): S {
	const chainIn = [spec.model, ...(spec.fallback ?? [])].filter((m): m is string => typeof m === "string" && m !== "");
	const chain = [...new Set(chainIn)];
	const dedupe = <C extends { model: string }>(list: C[]): C[] => list.filter((c, i) => list.findIndex((o) => o.model === c.model) === i);
	let limitRoute = spec.limitRoute;
	if (limitRoute) {
		const candidates = dedupe(limitRoute.candidates);
		const fb = limitRoute.fallback ? dedupe(limitRoute.fallback) : undefined;
		if (candidates.length !== limitRoute.candidates.length || (fb !== undefined && fb.length !== limitRoute.fallback?.length)) {
			limitRoute = { ...limitRoute, candidates, ...(fb !== undefined ? { fallback: fb } : {}) };
		}
	}
	if (chain.length === chainIn.length && limitRoute === spec.limitRoute) return spec;
	const out = { ...spec } as S;
	if (spec.model !== undefined || chain.length > 0) out.model = chain[0];
	if (spec.fallback !== undefined || chain.length > 1) out.fallback = chain.slice(1);
	if (limitRoute !== spec.limitRoute) out.limitRoute = limitRoute;
	return out;
}

/**
 * The spec with the hook's model chain: the hook gets a deep copy of `model`, `fallback` and `limitRoute` (it cannot change the
 * spec by editing them), and only those three fields of a well-formed result are taken onto a copy of the spec (prompt,
 * session and the rest stay). Without a hook, or with a failing or malformed one, the spec's own chain is returned with
 * repeats removed in first-seen order.
 */
export function spreadChain<S extends ChainSpec>(spec: S, opts: SpreadOpts): S {
	let out: object | undefined;
	try {
		const copy: ChainSpec = structuredClone({
			...(spec.model !== undefined ? { model: spec.model } : {}),
			...(spec.fallback !== undefined ? { fallback: spec.fallback } : {}),
			...(spec.limitRoute !== undefined ? { limitRoute: spec.limitRoute } : {}),
		});
		out = call<object | undefined>("spreadChain", undefined, (v) => !!v && typeof v === "object", [copy, opts]);
	} catch {
		return dedupeChain(spec);
	}
	if (out === undefined) return dedupeChain(spec);
	try {
		// Each field is read once, inside the guard: a getter on the result may throw.
		const o = out as { model?: unknown; fallback?: unknown; limitRoute?: unknown };
		const hookModel = o.model;
		const fallback = o.fallback;
		const limitRoute = o.limitRoute;
		const model = hookModel === undefined ? spec.model : hookModel;
		if (model !== undefined && !isString(model)) return dedupeChain(spec);
		if (fallback !== undefined && !isRefList(fallback)) return dedupeChain(spec);
		if (limitRoute !== undefined && !isLimitRoute(limitRoute)) return dedupeChain(spec);
		return dedupeChain({
			...spec,
			...(model !== undefined ? { model } : {}),
			...(fallback !== undefined ? { fallback } : {}),
			...(limitRoute !== undefined ? { limitRoute } : {}),
		} as S);
	} catch {
		return dedupeChain(spec);
	}
}

export function pinSession(key: string, model: string): void {
	call("pinSession", undefined, () => true, [key, model]);
}

export function subscriptionOnly(provider: string): boolean {
	return call("subscriptionOnly", false, (v) => typeof v === "boolean", [provider]);
}

export function managesRetry(model: string | undefined): boolean {
	if (!model) return false;
	return call("managesRetry", false, (v) => typeof v === "boolean", [model]);
}
