/**
 * The xiegent-task.json contract: shapes, validation, and defaults in one place.
 *
 * `parseTaskConfig` takes the raw JSON value and returns a normalised config plus warnings.
 * It never throws: an unknown key is a warning naming the key, a field of the wrong type is a
 * warning and the field falls back to its default, so a typo in the config file surfaces once
 * (the session_start notification in index.ts) instead of silently changing behaviour, and a
 * broken value can never crash the extension. No pi imports, so tests import this directly.
 */
import { THINKING_LEVELS } from "./pre-guards.ts";

export interface ModelRef {
	model?: string;
	thinking?: string;
	/** Models to try, in order, when an attempt fails and is retried. */
	fallback?: string[];
}
export interface RoleConfig extends ModelRef {
	/** Hard time limit for this role's children, in minutes. Overrides the global timeoutMinutes and maxEffortTimeoutMinutes. */
	timeoutMinutes?: number;
	/** Command prefixes this role may run with bash (e.g. "gh", "git diff"). */
	bashAllow?: string[];
	/** Run the role once per listed model, in parallel, without retries (e.g. a two-model review). */
	panel?: ModelRef[];
	/** Difficulty routing: Jev reads the prompt; "simple" with probability >= threshold (default 0.7) runs this chain instead of model + fallback. */
	route?: { simple: string[]; threshold: number };
}
export interface CategoryConfig extends RoleConfig {
	description: string;
	prompt_append?: string;
	tools?: string[];
}
/**
 * One entry of `modelRules`: children whose model id contains `match` (case-insensitive) run at most
 * `maxConcurrent` at a time, and with thinking `thinking` when one is set (overriding role, task and Jev).
 */
export interface ModelRuleConfig {
	match: string;
	maxConcurrent: number;
	thinking?: string;
}
/** The normalised config: every field present and valid. */
export interface TaskConfig {
	agents: Record<string, RoleConfig>;
	categories: Record<string, CategoryConfig>;
	maxConcurrent: number;
	/** Per-model limits and thinking floors; empty means none. */
	modelRules: ModelRuleConfig[];
	timeoutMinutes: number;
	/** Time limit for children running at thinking level "max" (default 30). */
	maxEffortTimeoutMinutes: number;
	/** Automatic retries of a failed child (default 2). */
	retries: number;
	/** Notes a delegation prompt with a missing or empty required field (see briefGuardViolations). false turns it off. */
	briefGuard: Record<string, never> | false;
}

const TOP_KEYS = new Set(["_comment", "agents", "categories", "maxConcurrent", "modelRules", "timeoutMinutes", "maxEffortTimeoutMinutes", "retries", "briefGuard", "roleSkills", "providerPackages"]);
const ROLE_KEYS = new Set(["model", "thinking", "fallback", "bashAllow", "panel", "route", "timeoutMinutes"]);
const CATEGORY_KEYS = new Set([...ROLE_KEYS, "description", "prompt_append", "tools"]);
const PANEL_KEYS = new Set(["model", "thinking"]);
const ROUTE_KEYS = new Set(["simple", "threshold"]);
const MODEL_RULE_KEYS = new Set(["match", "maxConcurrent", "thinking"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Models are written provider/id (the id may itself contain further slashes); no whitespace, no empty side. */
function isModelString(v: unknown): v is string {
	if (typeof v !== "string" || /\s/.test(v)) return false;
	const i = v.indexOf("/");
	return i > 0 && i < v.length - 1;
}

export function parseTaskConfig(raw: unknown): { config: TaskConfig; warnings: string[] } {
	const warnings: string[] = [];
	const warn = (where: string, msg: string) => warnings.push(`${where}: ${msg}`);
	if (!isRecord(raw)) {
		if (raw !== undefined) warn("config", "expected a JSON object (using defaults)");
		raw = {};
	}
	const src = raw as Record<string, unknown>;
	for (const key of Object.keys(src)) {
		if ((key === "splitGuard" || key === "parallelGuard") && src[key] === false) continue;
		if (!TOP_KEYS.has(key)) warn("config", `unknown key "${key}" (ignored)`);
	}

	const num = (key: string, dflt: number, min: number): number => {
		const v = src[key];
		if (v === undefined) return dflt;
		if (typeof v !== "number" || !Number.isFinite(v)) {
			warn(`config.${key}`, `expected a number, got ${JSON.stringify(v)} (using ${dflt})`);
			return dflt;
		}
		return Math.max(min, v);
	};

	// An empty string means "inherit the parent session's model" and is not a typo.
	const model = (where: string, v: unknown): string | undefined => {
		if (v === undefined || v === "") return undefined;
		if (!isModelString(v)) {
			warn(where, `model ${JSON.stringify(v)} is not shaped provider/id (ignored)`);
			return undefined;
		}
		return v;
	};
	const thinking = (where: string, v: unknown): string | undefined => {
		if (v === undefined || v === "") return undefined;
		if (typeof v !== "string" || !THINKING_LEVELS.includes(v)) {
			warn(where, `unknown thinking level ${JSON.stringify(v)} (use one of: ${THINKING_LEVELS.join(", ")}; ignored)`);
			return undefined;
		}
		return v;
	};
	const strings = (where: string, v: unknown): string[] | undefined => {
		if (v === undefined) return undefined;
		if (!Array.isArray(v)) {
			warn(where, `expected an array of strings (ignored)`);
			return undefined;
		}
		const out: string[] = [];
		for (const e of v) {
			if (typeof e === "string") out.push(e);
			else warn(where, `entry ${JSON.stringify(e)} is not a string (dropped)`);
		}
		return out;
	};
	const models = (where: string, v: unknown): string[] | undefined => {
		if (v === undefined) return undefined;
		if (!Array.isArray(v)) {
			warn(where, `expected an array of provider/id models (ignored)`);
			return undefined;
		}
		const out: string[] = [];
		for (const e of v) {
			if (e === "" || e === undefined) continue; // blank entries were always dropped silently
			if (isModelString(e)) out.push(e);
			else warn(where, `model ${JSON.stringify(e)} is not shaped provider/id (dropped)`);
		}
		return out;
	};

	const role = (where: string, v: unknown, keys: Set<string>): RoleConfig | undefined => {
		if (!isRecord(v)) {
			warn(where, `expected an object (ignored)`);
			return undefined;
		}
		for (const key of Object.keys(v)) {
			if (!keys.has(key)) warn(where, `unknown key "${key}" (ignored)`);
		}
		const out: RoleConfig = {};
		if (v.timeoutMinutes !== undefined) {
			if (typeof v.timeoutMinutes === "number" && Number.isFinite(v.timeoutMinutes) && v.timeoutMinutes > 0) out.timeoutMinutes = v.timeoutMinutes;
			else warn(`${where}.timeoutMinutes`, `expected a positive number, got ${JSON.stringify(v.timeoutMinutes)} (ignored)`);
		}
		const m = model(`${where}.model`, v.model);
		if (m !== undefined) out.model = m;
		const t = thinking(`${where}.thinking`, v.thinking);
		if (t !== undefined) out.thinking = t;
		const fb = models(`${where}.fallback`, v.fallback);
		if (fb !== undefined) out.fallback = fb;
		const bashAllow = strings(`${where}.bashAllow`, v.bashAllow);
		if (bashAllow !== undefined) out.bashAllow = bashAllow;
		if (v.panel !== undefined) {
			if (!Array.isArray(v.panel)) warn(`${where}.panel`, `expected an array of {model, thinking?} (ignored)`);
			else {
				const panel: ModelRef[] = [];
				v.panel.forEach((p, i) => {
					const at = `${where}.panel[${i}]`;
					if (!isRecord(p)) return warn(at, `expected an object {model, thinking?} (dropped)`);
					for (const key of Object.keys(p)) {
						if (!PANEL_KEYS.has(key)) warn(at, `unknown key "${key}" (ignored)`);
					}
					const pm = model(`${at}.model`, p.model);
					if (pm === undefined) {
						if (p.model !== undefined && p.model !== "") return; // already warned as misshapen
						return warn(at, `panel entry needs a model (dropped)`);
					}
					const entry: ModelRef = { model: pm };
					const pt = thinking(`${at}.thinking`, p.thinking);
					if (pt !== undefined) entry.thinking = pt;
					panel.push(entry);
				});
				if (panel.length) out.panel = panel;
			}
		}
		if (v.route !== undefined) {
			if (!isRecord(v.route)) warn(`${where}.route`, `expected an object {simple, threshold?} (ignored)`);
			else {
				for (const key of Object.keys(v.route)) {
					if (!ROUTE_KEYS.has(key)) warn(`${where}.route`, `unknown key "${key}" (ignored)`);
				}
				const simple = models(`${where}.route.simple`, v.route.simple);
				if (simple === undefined) {
					if (v.route.simple === undefined) warn(`${where}.route`, `route needs a "simple" model list (ignored)`);
				} else if (simple.length === 0) warn(`${where}.route`, `route.simple has no usable model (ignored)`);
				else {
					let threshold = 0.7;
					if (v.route.threshold !== undefined) {
						if (typeof v.route.threshold === "number" && Number.isFinite(v.route.threshold)) threshold = v.route.threshold;
						else warn(`${where}.route.threshold`, `expected a number, got ${JSON.stringify(v.route.threshold)} (using ${threshold})`);
					}
					out.route = { simple, threshold };
				}
			}
		}
		return out;
	};

	const rolesFrom = (key: "agents" | "categories"): Record<string, RoleConfig> => {
		const v = src[key];
		if (v === undefined) return {};
		if (!isRecord(v)) {
			warn(`config.${key}`, `expected an object mapping names to roles (ignored)`);
			return {};
		}
		const out: Record<string, RoleConfig> = {};
		for (const [name, rv] of Object.entries(v)) {
			const r = role(`${key}.${name}`, rv, key === "categories" ? CATEGORY_KEYS : ROLE_KEYS);
			if (r) out[name] = r;
		}
		return out;
	};

	const agents = rolesFrom("agents");
	const categories: Record<string, CategoryConfig> = {};
	for (const [name, r] of Object.entries(rolesFrom("categories"))) {
		const v = (src.categories as Record<string, unknown>)[name] as Record<string, unknown>;
		const cat: CategoryConfig = { ...r, description: "" };
		if (typeof v.description === "string") cat.description = v.description;
		else warn(`categories.${name}.description`, `expected a string, got ${JSON.stringify(v.description)} (using "")`);
		if (v.prompt_append !== undefined) {
			if (typeof v.prompt_append === "string") cat.prompt_append = v.prompt_append;
			else warn(`categories.${name}.prompt_append`, `expected a string (ignored)`);
		}
		const tools = strings(`categories.${name}.tools`, v.tools);
		if (tools !== undefined) cat.tools = tools;
		categories[name] = cat;
	}

	/** A rule's match is a model-id fragment: non-empty, no whitespace. An invalid entry goes through the usual warning path. */
	const modelRules = ((): ModelRuleConfig[] => {
		const v = src.modelRules;
		if (v === undefined) return [];
		if (!Array.isArray(v)) {
			warn("config.modelRules", `expected an array of {match, maxConcurrent, thinking?} (ignored)`);
			return [];
		}
		const out: ModelRuleConfig[] = [];
		v.forEach((r, i) => {
			const at = `config.modelRules[${i}]`;
			if (!isRecord(r)) return warn(at, `expected an object {match, maxConcurrent, thinking?} (dropped)`);
			for (const key of Object.keys(r)) {
				if (!MODEL_RULE_KEYS.has(key)) warn(at, `unknown key "${key}" (ignored)`);
			}
			if (typeof r.match !== "string" || !r.match.trim() || /\s/.test(r.match)) {
				return warn(`${at}.match`, `expected a non-empty model id fragment, got ${JSON.stringify(r.match)} (dropped)`);
			}
			if (typeof r.maxConcurrent !== "number" || !Number.isInteger(r.maxConcurrent) || r.maxConcurrent < 1) {
				return warn(`${at}.maxConcurrent`, `expected a positive whole number, got ${JSON.stringify(r.maxConcurrent)} (dropped)`);
			}
			const rule: ModelRuleConfig = { match: r.match, maxConcurrent: r.maxConcurrent };
			const t = thinking(`${at}.thinking`, r.thinking);
			if (t !== undefined) rule.thinking = t;
			out.push(rule);
		});
		return out;
	})();

	const briefGuard = ((): Record<string, never> | false => {
		const v = src.briefGuard;
		if (v === false) return false;
		if (v === undefined) return {};
		if (!isRecord(v)) { warn("config.briefGuard", "expected an object or false (using defaults)"); return {}; }
		for (const key of Object.keys(v)) warn("config.briefGuard", `unknown key "${key}" (ignored)`);
		return {};
	})();

	return {
		config: {
			agents,
			categories,
			maxConcurrent: num("maxConcurrent", 4, 1),
			modelRules,
			timeoutMinutes: num("timeoutMinutes", 20, 1),
			maxEffortTimeoutMinutes: num("maxEffortTimeoutMinutes", 30, 1),
			retries: num("retries", 2, 0),
			briefGuard,
		},
		warnings,
	};
}

/** The normalised role config for a named agent, or undefined when the file maps none. */
export function roleConfig(config: TaskConfig, name: string): RoleConfig | undefined {
	return config.agents[name];
}

/** The brief-guard config, or undefined when the guard is turned off. */
export function briefGuardConfig(config: TaskConfig): Record<string, never> | undefined {
	return config.briefGuard === false ? undefined : config.briefGuard;
}
