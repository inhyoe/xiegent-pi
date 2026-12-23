/**
 * Optional account hooks: a private extension may register an object at globalThis[ACCOUNT_HOOKS_KEY] to move a child's
 * model onto other accounts of the same company (rotation, following the lead's account). Without one, or when a hook
 * is not a function, returns a wrong shape or throws, every function here is the identity: the child runs the model
 * its role is configured with. The key lives on globalThis so every module copy and a /reload see the same hooks.
 * Exception: with no hook object registered at all, providers `<base>-<N>` in pi's model registry (pi-multi-pass logins)
 * count as accounts of `<base>` and a chain takes `move`. Any registered hook object turns both off.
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

let accountRegistry: { getAll?: () => { provider?: unknown }[] } | undefined;

/** pi's model registry (index.ts session_start / task), read for `<base>-<N>` sibling accounts when no hook object is registered. */
export function setAccountRegistry(registry: typeof accountRegistry): void {
	accountRegistry = registry;
}

/** Registry providers `<base>-<N>` (N a positive integer without leading zeros), sorted by N; [] when the registry fails. */
function registrySiblings(base: string): string[] {
	try {
		const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-([1-9][0-9]*)$`);
		const found = new Map<string, string>();
		for (const m of accountRegistry?.getAll?.() ?? []) {
			const p = m?.provider;
			const hit = typeof p === "string" ? re.exec(p) : null;
			if (hit) found.set(p as string, hit[1]);
		}
		// Digit strings without leading zeros: shorter is smaller, same length compares as text (exact beyond 2^53).
		return [...found].sort((a, b) => a[1].length - b[1].length || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map(([p]) => p);
	} catch {
		return [];
	}
}

/** True while a hook object is registered: index.ts then keeps every pre-registry-fallback path. */
export function hasHookObject(): boolean {
	return hookObject() !== undefined;
}

/** The registered hook object, or undefined when none (a non-object value is none). */
function hookObject(): object | undefined {
	const hooks = (globalThis as unknown as Record<symbol, unknown>)[ACCOUNT_HOOKS_KEY];
	return hooks && typeof hooks === "object" ? hooks : undefined;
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
	if (!hookObject()) {
		// Without hooks: every registry provider `<base>-<N>` is an account of `<base>`, the map a private hook would give.
		const map = new Map<string, string>();
		try {
			for (const m of accountRegistry?.getAll?.() ?? []) {
				const p = m?.provider;
				const hit = typeof p === "string" ? /^(.+)-[1-9][0-9]*$/.exec(p) : null;
				if (hit && !map.has(p as string)) map.set(p as string, hit[1]);
			}
		} catch {
			return undefined;
		}
		return map.size > 0 ? map : undefined;
	}
	return call<Accounts | undefined>("readAccounts", undefined, (v) => v instanceof Map, []);
}

export function accountsOf(base: string, accounts: Accounts | undefined): string[] {
	if (!hookObject()) return [base, ...registrySiblings(base)];
	return call("accountsOf", [base], (v) => Array.isArray(v) && v.length > 0 && v.every(isString), [base, accounts]);
}

export function accountGroupOf(ref: string, accounts: Accounts | undefined): string | undefined {
	if (!hookObject()) {
		const hit = /^([^/]+)-([1-9][0-9]*)\/(.+)$/.exec(ref);
		return hit && registrySiblings(hit[1]).includes(`${hit[1]}-${hit[2]}`) ? `${hit[1]}/${hit[3]}` : undefined;
	}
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
 * The spec with `move` applied to its model, fallback and both limit-route lists (candidate metadata kept), used only when
 * no hook object is registered; the spec itself when nothing moves, `move` throws or returns a non-ref.
 */
function moveChain<S extends ChainSpec>(spec: S, move: SpreadOpts["move"]): S {
	if (!move) return spec;
	try {
		let moved = false;
		const to = (ref: string): string => {
			const r = move(ref);
			if (!isString(r)) throw new Error("move returned no ref");
			if (r !== ref) moved = true;
			return r;
		};
		const list = <C extends { model: string }>(l: C[] | undefined): C[] | undefined => l?.map((c) => ({ ...c, model: to(c.model) }));
		const model = spec.model === undefined ? undefined : to(spec.model);
		const fallback = spec.fallback?.map(to);
		const lr = spec.limitRoute;
		const limitRoute = lr ? { ...lr, candidates: list(lr.candidates) ?? [], ...(lr.fallback !== undefined ? { fallback: list(lr.fallback) } : {}) } : undefined;
		if (!moved) return spec;
		return { ...spec, ...(model !== undefined ? { model } : {}), ...(fallback !== undefined ? { fallback } : {}), ...(limitRoute ? { limitRoute } : {}) };
	} catch {
		return spec;
	}
}

/**
 * The spec with the hook's model chain: the hook gets a deep copy of `model`, `fallback` and `limitRoute` (it cannot change the
 * spec by editing them), and only those three fields of a well-formed result are taken onto a copy of the spec (prompt,
 * session and the rest stay). Without a hook, or with a failing or malformed one, the spec's own chain is returned with
 * repeats removed in first-seen order.
 */
export function spreadChain<S extends ChainSpec>(spec: S, opts: SpreadOpts): S {
	if (!hookObject()) return dedupeChain(moveChain(spec, opts.move));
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
