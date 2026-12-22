/**
 * Mode A role routing (orca-xiegent spec 2026-12-04, section 4-A): when pi runs alone (no Orca around it), a role child
 * takes its model from config/role-model-table.json instead of config/xiegent-task.json `agents`.
 *
 * Pure and deterministic: no model is called and nothing is read from the network or the environment. The table text,
 * the login check and the user's config all come in as arguments, so tests inject them (docs/role-model-table.md,
 * "읽는 쪽이 지킬 것"). index.ts decides WHEN this runs (modes A and B, classifyExecutionMode) and what to do when it
 * says no (start the child from the xiegent-task.json mapping, exactly as before).
 */

import { mergeOverlay } from "../shared/config-overlay.ts";

/** Why a candidate was passed over, or why the whole role keeps its xiegent-task.json mapping. */
type SkipReason = "agy-read-only" | "agy-no-write-scope" | "agy-write-not-enabled" | "no-login" | "no-subscription" | "unknown-provider" | "unknown-model" | "not-in-table";

interface Skipped {
	id: string;
	reason: SkipReason | string;
}

/**
 * One model a role child may be handed over to when the running one hits a usage limit (429). `low`: it breaks the
 * company pairing of spec 2-1, so a handover to it is said out loud ("독립성 낮음").
 */
interface RouteCandidate {
	model: string;
	modelId: string;
	company: string;
	low?: boolean;
}

export interface ThinkingRange {
	min: string;
	max: string;
}

export type RoleRoute =
	| { ok: true; model: string; modelId: string; thinking?: string; thinkingRange?: ThinkingRange; skipped: Skipped[]; line: string; candidates: RouteCandidate[] }
	| {
			ok: false;
			reason: string;
			skipped: Skipped[];
			line: string;
			/** A verifier request whose every candidate was excluded or unusable: the caller refuses it (NO_REVIEWER) instead of keeping the mapping. */
			noCandidate?: true;
	  };

export type TableLoad = { ok: true; table: Record<string, unknown> } | { ok: false; warning: string };

const own = (o: unknown, k: string): boolean => typeof o === "object" && o !== null && Object.prototype.hasOwnProperty.call(o, k);
const isRecord = (o: unknown): o is Record<string, unknown> => typeof o === "object" && o !== null && !Array.isArray(o);

function safeLoadError(e: unknown): string {
	const err = e as { code?: unknown; message?: unknown } | undefined;
	if (typeof err?.code === "string" && err.code) {
		return err.code === "ENOENT" ? "ENOENT: file not found" : `${err.code}: cannot read config/role-model-table.json`;
	}
	const first = String(err?.message ?? e).split("\n")[0];
	return first.replace(/(?:[A-Za-z]:[\\/]|\/(?:Users|home)\/)[^\s'",)]+/g, "config/role-model-table.json");
}

/**
 * Parses the table text. Never throws: a missing file, bad JSON, a version other than 1 or a wrong top-level shape
 * returns a one-line warning, and the caller keeps the xiegent-task.json mapping.
 */
export function loadRoleModelTable(read: () => string): TableLoad {
	let parsed: unknown;
	try {
		parsed = JSON.parse(read());
	} catch (e) {
		return { ok: false, warning: `config/role-model-table.json not usable (${safeLoadError(e)}); role children keep the xiegent-task.json mapping` };
	}
	return tableOf(parsed);
}

export function tableOf(parsed: unknown): TableLoad {
	if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.models) || !isRecord(parsed.roles)) {
		return { ok: false, warning: "config/role-model-table.json has an unknown shape or version (need version 1 with models and roles objects); role children keep the xiegent-task.json mapping" };
	}
	return { ok: true, table: parsed };
}

/**
 * The table the owner's installed file adjusts (unit A of plans/2026-12-09-adversarial-fixes.md): `readUser` (the text of
 * ~/.pi/agent/role-model-table.json, absent when there is no such path) is merged over the shipped table (`readShipped`), so it
 * holds only its differences: an object merges key by key, an array or scalar of the owner's is taken as it is
 * (extensions/shared/config-overlay.ts). A missing, unreadable or broken owner file, and a merged table of the wrong shape or
 * version, give the shipped table exactly as before. With a shipped table that is not usable, a complete owner table is used on
 * its own, else the shipped table's own warning comes back.
 */
/**
 * `user` merged over `shipped` like every owner overlay (`mergeOverlay`), except that `roles.<role>.rotationOrder` of the owner's table is an
 * ordered array of [model id, weight] pairs that is the role's whole rotation: an empty array means no rotation (sequential), and a
 * malformed array also means none, so a removed member or a reordering never returns through the object merge of `rotation`.
 * Without the key the merge is the old one. The valid pairs stay on the merged entry as `rotationOrder` (the object `rotation` sorts integer-like
 * ids first), and `rotationPairsOf` reads them; an owner's `rotation` object without the key drops a kept `rotationOrder` again.
 */
export function mergeRoleTableOverlay(shipped: unknown, user: unknown): unknown {
	const { value } = mergeOverlay(shipped, user);
	const roles = isRecord(value) ? value.roles : undefined;
	const mine = isRecord(user) && isRecord(user.roles) ? user.roles : undefined;
	if (!isRecord(roles) || !mine) return value;
	for (const [role, entry] of Object.entries(mine)) {
		const target = roles[role];
		if (!isRecord(entry) || !isRecord(target)) continue;
		if (!own(entry, "rotationOrder")) {
			if (own(entry, "rotation")) delete target.rotationOrder;
			continue;
		}
		const pairs = entry.rotationOrder;
		delete target.rotationOrder;
		if (validPairs(pairs)) {
			if (pairs.length > 0) target.rotation = Object.fromEntries(pairs);
			else delete target.rotation;
			target.rotationOrder = pairs.map(([id, w]) => [id, w]);
		} else delete target.rotation;
	}
	return value;
}

/** The largest rotation weight (spec: integers 1 to 9); a bigger one makes no slots, whichever file it was read from. */
const MAX_WEIGHT = 9;
const validPairs = (pairs: unknown): pairs is [string, number][] =>
	Array.isArray(pairs) &&
	pairs.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && Number.isInteger(p[1]) && p[1] > 0 && p[1] <= MAX_WEIGHT) &&
	new Set(pairs.map((p) => p[0])).size === pairs.length;

/** A role entry's rotation as ordered [model id, weight] pairs: its kept `rotationOrder` when valid, else the `rotation` object in its own key order. */
export function rotationPairsOf(entry: unknown): [string, unknown][] {
	if (!isRecord(entry)) return [];
	if (own(entry, "rotationOrder") && validPairs(entry.rotationOrder)) return entry.rotationOrder;
	return isRecord(entry.rotation) ? Object.entries(entry.rotation) : [];
}

export function loadMergedRoleModelTable(readShipped: () => string, readUser?: () => string): TableLoad {
	const shipped = loadRoleModelTable(readShipped);
	if (!readUser) return shipped;
	let user: unknown;
	try {
		user = JSON.parse(readUser());
	} catch {
		return shipped;
	}
	const merged = tableOf(mergeRoleTableOverlay(shipped.ok ? shipped.table : {}, user));
	return merged.ok ? merged : shipped;
}

const skipText = (skipped: Skipped[]): string => (skipped.length ? `; skipped ${skipped.map((s) => `${s.id}: ${s.reason}`).join(", ")}` : "");

function fail(role: string, stage: string, reason: string, skipped: Skipped[]): Extract<RoleRoute, { ok: false }> {
	return { ok: false, reason, skipped, line: `role-model ${role} (${stage}): ${reason}${skipText(skipped)}; using the xiegent-task.json mapping` };
}

/**
 * The usable rotation slot or first usable model for `role`, walking its `hard` order when `hard === true` and its `other` order otherwise.
 * Skips, in this order for each candidate: an id the table does not define (own properties only), an agy model
 * (`pi.canEdit: false` or not admitted by the host write policy), then whatever `check(ref)`
 * reports (a provider pi does not know, or one with no login or key). `check` returns undefined when the ref is
 * usable, else the reason; a `check` that throws counts as unusable.
 *
 * A role that is not an own property of the table (`__proto__`, `constructor`), an entry with the wrong shape, an empty
 * order and a `selection: "company-pair"` role (reviewer, verifier: spec section 2 picks them by the implementation
 * model's company, which is not implemented here) come back `ok: false` so the caller keeps the current mapping.
 * `effort: { rule: "fixed", value }` sets `thinking`; `jev` leaves it to the caller (the role's configured default,
 * which difficulty routing may still replace); `effort.byModel[id]` of the picked model wins over the role's rule.
 */
export function pickRoleModel(input: {
	table: Record<string, unknown>;
	role: string;
	hard?: unknown;
	check: (ref: string) => string | undefined;
	/** A resume or validation-only pick previews the role's next turn. */
	advanceTurn?: boolean;
	/**
	 * The host write pass-list (balanced spec 2026-12-06, Requirement 2): agy model ids that may run as a write child.
	 * Empty or missing: policy did not grant writes. Null: no write scope, so policy was not checked.
	 */
	agyWriteAllow?: readonly string[] | null;
}): RoleRoute {
	const { table, role } = input;
	const agyAllow = input.agyWriteAllow ?? [];
	const denied = input.agyWriteAllow === null ? "agy-no-write-scope" : "agy-write-not-enabled";
	// An agy candidate is a write child: it runs only when the host pass-list admits it (R2), else it is skipped.
	const check = (ref: string, id: string): string | undefined => (ref.startsWith("agy/") && !agyAllow.includes(id) ? denied : input.check(ref));
	const stage = input.hard === true ? "hard" : "other";
	const skipped: Skipped[] = [];
	const roles = table.roles;
	const models = table.models;
	if (!isRecord(roles) || !isRecord(models) || !own(roles, role)) return fail(role, stage, "role not in the table", skipped);
	const entry = roles[role];
	if (!isRecord(entry)) return fail(role, stage, "role entry has the wrong shape", skipped);
	if (entry.selection === "company-pair") return fail(role, stage, "company-pair role (picked by company, not by order)", skipped);
	const listed = entry[stage];
	if (!Array.isArray(listed)) return fail(role, stage, "role entry has no order list", skipped);
	if (listed.length === 0) return fail(role, stage, "empty order", skipped);
	const order = withAgyTwins(models, listed);
	let lastLimited: string | undefined;
	for (const id of order) {
		// An agy twin is tried only right after its model is resting after a limit (429 handoff).
		const twinOf = AGY_TWIN.get(id as string);
		if (twinOf !== undefined && !(listed as unknown[]).includes(id) && lastLimited !== twinOf) continue;
		if (typeof id !== "string" || !own(models, id) || !isRecord(models[id])) {
			skipped.push({ id: String(id), reason: "not-in-table" });
			continue;
		}
		const m = models[id] as Record<string, unknown>;
		const pi = isRecord(m.pi) ? m.pi : undefined;
		const ref = typeof pi?.ref === "string" ? refFor(m, "write") : "";
		if (!ref) {
			skipped.push({ id, reason: "not-in-table" });
			continue;
		}
		if (pi?.canEdit !== true) {
			skipped.push({ id, reason: "agy-read-only" });
			continue;
		}
		let why: string | undefined;
		try {
			why = check(ref, id);
		} catch {
			why = "check-failed";
		}
		if (why !== undefined) {
			lastLimited = why === "limit-rest" ? id : undefined;
			skipped.push({ id, reason: why });
			continue;
		}
		const resting = (native: string): boolean => {
			try {
				return check(refFor(models[native] as Record<string, unknown>, "write"), native) === "limit-rest";
			} catch {
				return false;
			}
		};
		let candidates = usableCandidates(models, order, listed, check, resting, id);
		const twinIn = (native: string): RouteCandidate | undefined => (native === NEON ? candidates.find(c => c.modelId === NEON_TWIN) : undefined);
		// Neon's slot goes to its agy twin while Neon rests after a limit, so the turns keep their ratio.
		const slots = expandRotation(rotationPairsOf(entry), listed, true)
			.map(slot => (candidates.some(c => c.modelId === slot) || !resting(slot) ? slot : twinIn(slot)?.modelId ?? slot))
			.filter(slot => candidates.some(c => c.modelId === slot));
		let model = ref, modelId = id, turnText = "";
		if (slots.length) {
			const pos = roleTurn(role, input.advanceTurn !== false) % slots.length;
			const chosen = candidates.find(c => c.modelId === slots[pos])!;
			const twin = twinIn(chosen.modelId);
			candidates = [chosen, ...(twin ? [twin] : []), ...candidates.filter(c => c !== chosen && c !== twin)];
			({ model, modelId } = chosen);
			turnText = `; turn ${pos + 1}/${slots.length}`;
		}
		const resolved = resolveEffort(entry.effort, modelId, canonicalOf(models, modelId));
		return {
			ok: true,
			model,
			modelId,
			...(resolved.thinking ? { thinking: resolved.thinking } : {}),
			...(resolved.thinkingRange ? { thinkingRange: resolved.thinkingRange } : {}),
			skipped,
			line: `role-model ${role} (${stage}): ${model}${resolved.note ? ` ${resolved.note}` : ""}${turnText}${skipText(skipped)}`,
			candidates,
		};
	}
	return fail(role, stage, "no usable candidate", skipped);
}

/**
 * Every usable candidate of `order` in table order, from `firstId` (the chosen one) on: the models a usage limit (429)
 * may hand the child over to. Same filter as the pick (table models only, `pi.canEdit`, `check`); a candidate that
 * cannot be judged is left out. Neon's agy twin, when `listed` does not name it, follows Neon only when Neon can run or is
 * `resting` after a limit, as at pick time; the agy Claude twins have no such condition.
 */
function usableCandidates(models: Record<string, unknown>, order: unknown[], listed: unknown[], check: (ref: string, id: string) => string | undefined, resting: (id: string) => boolean, firstId: string): RouteCandidate[] {
	const out: RouteCandidate[] = [];
	const seen = new Set<string>();
	let started = false;
	for (const id of order) {
		if (typeof id !== "string") continue;
		if (id === firstId) started = true;
		if (!started || !own(models, id) || !isRecord(models[id])) continue;
		if (id === NEON_TWIN && id !== firstId && !listed.includes(id) && !out.some((c) => c.modelId === NEON) && !resting(NEON)) continue;
		const m = models[id] as Record<string, unknown>;
		const pi = isRecord(m.pi) ? m.pi : undefined;
		const ref = typeof pi?.ref === "string" ? refFor(m, "write") : "";
		if (!ref || pi?.canEdit !== true || seen.has(ref) || typeof m.company !== "string") continue;
		try {
			if (check(ref, id) !== undefined) continue;
		} catch {
			continue;
		}
		seen.add(ref);
		out.push({ model: ref, modelId: id, company: m.company });
	}
	return out;
}

/**
 * The agy path of a Max Claude model (balanced spec 2026-12-06, Requirement 1) and of native Neon (owner request 2026-12-22):
 * when every account of the model is at its limit (429), the same model through agy is the very next try, ahead of another
 * model. Keyed by the agy model id, valued by the model id it stands in for.
 */
const AGY_TWIN: ReadonlyMap<string, string> = new Map([
	["agy-claude-opus-5-5", "claude-opus-5-5"],
	["agy-claude-sonnet-5-5", "claude-sonnet-5-5"],
	["agy-gemini-4-neon", "gemini-4-neon"],
]);

/** `order` with the agy path of each AGY_TWIN model right after it, unless the order already lists that path. */
function withAgyTwins(models: Record<string, unknown>, order: unknown[]): unknown[] {
	const out: unknown[] = [];
	for (const id of order) {
		out.push(id);
		for (const [twin, max] of AGY_TWIN) if (id === max && own(models, twin) && !order.includes(twin)) out.push(twin);
	}
	return out;
}

/**
 * The ref a model runs as for `use`: an agy model's `pi.effortByUse[use]` suffix when the table gives one (write: R2,
 * review: R4), else the shipped AGY_EFFORT suffix, else the bare ref.
 */
function refFor(m: Record<string, unknown>, use: "write" | "review" | "default"): string {
	const pi = isRecord(m.pi) ? m.pi : undefined;
	const base = typeof pi?.ref === "string" ? pi.ref : "";
	if (!base) return "";
	const by = isRecord(pi?.effortByUse) ? pi.effortByUse[use] : undefined;
	if (typeof by === "string" && EFFORT_WORDS.has(by)) return `${base}-${by}`;
	return AGY_EFFORT[base] ? `${base}-${AGY_EFFORT[base]}` : base;
}

/** The maker's model of a table model (`canonicalModel`, else its key): Max Opus and agy Opus are one model. */
function canonicalOf(models: Record<string, unknown>, id: string): string {
	const m = own(models, id) ? models[id] : undefined;
	return isRecord(m) && typeof m.canonicalModel === "string" && m.canonicalModel ? m.canonicalModel : id;
}

const ROLE_TURN_KEY = Symbol.for("xiegent.roleTurn.v1");

/** Separate per-role turns, shared across module reloads. A dry pick never initializes or advances a counter. */
function roleTurn(role: string, advance: boolean): number {
	const g = globalThis as unknown as Record<symbol, Record<string, number> | undefined>;
	const current = g[ROLE_TURN_KEY]?.[role];
	const turn = typeof current === "number" && Number.isInteger(current) && current >= 0 ? current : advance ? Math.floor(Math.random() * 1024) : 0;
	if (advance) (g[ROLE_TURN_KEY] ??= Object.create(null))[role] = turn + 1;
	return turn;
}

const THINKING_ORDER: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Models that never run at max thinking (owner decision 2026-12-11): a max from the table becomes xhigh. */
const NO_MAX_MODELS: ReadonlySet<string> = new Set(["claude-opus-5-6", "claude-opus-5-5", "gpt-6.3-astra", "gpt-6.2-astra"]);

function rangeOf(min: unknown, max: unknown): ThinkingRange | undefined {
	if (typeof min !== "string" || typeof max !== "string") return undefined;
	const lo = THINKING_ORDER.indexOf(min);
	const hi = THINKING_ORDER.indexOf(max);
	if (lo < 0 || hi < 0 || lo > hi) return undefined;
	return { min, max };
}

function parseEffortRange(effort: unknown): ThinkingRange | undefined {
	if (!isRecord(effort) || effort.rule !== "range") return undefined;
	return rangeOf(effort.min, effort.max);
}

/**
 * The picked model's `effort.byModel[id]` as a role effort: `{ value }` is fixed, `{ min, max }` a range. An entry with an
 * unknown word or min above max is ignored (the role's own effort applies), like an invalid role range.
 */
function byModelEffort(effort: Record<string, unknown>, modelId: string | undefined): Record<string, unknown> | undefined {
	const by = modelId !== undefined && isRecord(effort.byModel) && own(effort.byModel, modelId) ? effort.byModel[modelId] : undefined;
	if (!isRecord(by)) return undefined;
	if (typeof by.value === "string") return THINKING_ORDER.includes(by.value) ? { rule: "fixed", value: by.value } : undefined;
	return rangeOf(by.min, by.max) ? { rule: "range", min: by.min, max: by.max } : undefined;
}

/** Clamps a thinking level into [range.min, range.max] along THINKING_ORDER; unknown values pass through unchanged. */
export function clampThinking(level: string, range: ThinkingRange): string {
	const i = THINKING_ORDER.indexOf(level);
	const lo = THINKING_ORDER.indexOf(range.min);
	const hi = THINKING_ORDER.indexOf(range.max);
	if (i < 0 || lo < 0 || hi < 0 || lo > hi) return level;
	return THINKING_ORDER[Math.min(Math.max(i, lo), hi)];
}

/** The role's effort for the picked model (`modelId`; `canon`: its maker's model, for the Opus/Astra max ban). */
function resolveEffort(effort: unknown, modelId?: string, canon?: string): { thinking?: string; thinkingRange?: ThinkingRange; note?: string } {
	if (!isRecord(effort)) return {};
	const spec = byModelEffort(effort, modelId) ?? effort;
	const cap = (level: string): string => (level === "max" && canon !== undefined && NO_MAX_MODELS.has(canon) ? "xhigh" : level);
	if (spec.rule === "fixed" && typeof spec.value === "string" && spec.value !== "") {
		const value = cap(spec.value);
		return { thinking: value, note: `thinking ${value}` };
	}
	const parsed = parseEffortRange(spec);
	if (!parsed) return {};
	const range = { min: cap(parsed.min), max: cap(parsed.max) };
	return { thinking: range.max, thinkingRange: range, note: `thinking ${range.min}..${range.max}` };
}

export const REVIEWER_TURN_KEY = Symbol.for("xiegent.reviewerTurn.v1");

/** The reviewer rotation state shared by every copy of this module (`next`: the value the next new reviewer child takes; tests preset it). */
export function reviewerTurnState(): { next?: number } {
	const g = globalThis as unknown as Record<symbol, { next?: number } | undefined>;
	const cur = g[REVIEWER_TURN_KEY];
	if (cur && typeof cur === "object") return cur;
	const fresh: { next?: number } = {};
	g[REVIEWER_TURN_KEY] = fresh;
	return fresh;
}

/** Takes the turn of one new reviewer child: starts at a random 0..1023 and increments by one per call. */
export function takeReviewerTurn(random: () => number = Math.random): number {
	const s = reviewerTurnState();
	const v = typeof s.next === "number" && Number.isInteger(s.next) && s.next >= 0 ? s.next : Math.floor(random() * 1024);
	s.next = v + 1;
	return v;
}

/** Expands positive integer weights in `rotation` (for ids present in `order`) into an interleaved slot cycle. */
function expandRotation(rotation: readonly (readonly [string, unknown])[], order: unknown[], rejectInvalid = false): string[] {
	const entries: { id: string; weight: number; idx: number }[] = [];
	let idx = 0;
	for (const [id, w] of rotation) {
		if (!order.includes(id) || typeof w !== "number" || !Number.isInteger(w) || w <= 0 || w > MAX_WEIGHT) {
			if (rejectInvalid) return [];
			continue;
		}
		entries.push({ id, weight: w, idx: idx++ });
	}
	if (entries.length === 0) return [];
	const slots: { id: string; k: number; weight: number; idx: number }[] = [];
	for (const e of entries) {
		for (let k = 0; k < e.weight; k++) slots.push({ id: e.id, k, weight: e.weight, idx: e.idx });
	}
	slots.sort((a, b) => (a.k + 1) * b.weight - (b.k + 1) * a.weight || a.idx - b.idx);
	return slots.map((s) => s.id);
}

const SHAPE_KEYS = ["model", "thinking", "fallback", "panel", "route"] as const;
const shapeOf = (rc: unknown): string => {
	if (!isRecord(rc)) return "";
	return JSON.stringify(SHAPE_KEYS.map((k) => (own(rc, k) ? rc[k] : null)));
};

/**
 * True when the user's own xiegent-task.json (an overlay: install.sh keeps a local copy that differs from the shipped
 * file) sets this role's model, thinking, fallback, panel or route differently from the shipped file. The owner's
 * explicit choice wins over the table, so the caller keeps the mapping. A role the user's config does not define is
 * not an overlay; a role only the user's config defines is. The caller passes the config's merged `agents` (the shipped roles
 * with the owner's entries replacing them as a whole, config-overlay.ts), where a role the owner's file leaves out is the
 * shipped entry itself and so no overlay: the answer is the same as for the owner's file alone.
 */
export function overlayDecidesRole(userAgents: unknown, shippedAgents: unknown, role: string): boolean {
	const u = isRecord(userAgents) && own(userAgents, role) ? userAgents[role] : undefined;
	if (u === undefined) return false;
	const s = isRecord(shippedAgents) && own(shippedAgents, role) ? shippedAgents[role] : undefined;
	return shapeOf(u) !== shapeOf(s);
}

/**
 * Editable (`pi.canEdit === true`) pi model refs listed under `hard` or `other` for `role`.
 * Used on resume so a mode A table-routed child keeps its initial model without admitting arbitrary
 * models or read-only agy models. Company-pair roles (`reviewer`, `verifier`) are excluded unless
 * `opts.includeCompanyPair` is true (used by resume so a paired reviewer keeps its company-pair model).
 */
export function tableRoleModels(table: Record<string, unknown>, role: string, opts?: { includeCompanyPair?: boolean }): string[] {
	const roles = table.roles;
	const models = table.models;
	if (!isRecord(roles) || !isRecord(models) || !own(roles, role)) return [];
	const entry = roles[role];
	if (!isRecord(entry) || (entry.selection === "company-pair" && opts?.includeCompanyPair !== true)) return [];
	const entries: Record<string, unknown>[] = [entry];
	if (opts?.includeCompanyPair === true && role === "reviewer" && own(roles, "verifier") && isRecord(roles.verifier)) {
		entries.push(roles.verifier);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const cur of entries) {
		for (const stage of ["hard", "other"] as const) {
			const order = cur[stage];
			if (!Array.isArray(order)) continue;
			for (const id of order) {
				// agy children are not resumed through pi (balanced spec 2026-12-06, Requirement 3 is a later step).
				if (typeof id !== "string" || !own(models, id) || !isRecord(models[id]) || (models[id] as Record<string, unknown>).cli === "agy") continue;
				const pi = isRecord((models[id] as Record<string, unknown>).pi) ? ((models[id] as Record<string, unknown>).pi as Record<string, unknown>) : undefined;
				const ref = typeof pi?.ref === "string" ? pi.ref : "";
				if (!ref || pi?.canEdit !== true || seen.has(ref)) continue;
				seen.add(ref);
				out.push(ref);
			}
		}
	}
	return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Usage limit (429) in a running child, and company pairs for reviewer and verifier (spec 2026-12-04, sections 1-3, 2-1).
// Both stay pure: the caller passes what a candidate's login, a model's rest after an earlier limit and a git commit look like.

const EFFORT_WORDS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

/** The table model whose id or pi ref names `ref`, an agy ref with an effort suffix (`agy/gemini-4-neon-xhigh`) included. */
function tableModelOf(table: Record<string, unknown>, ref: string): { id: string; company: string } | undefined {
	const models = table.models;
	if (!isRecord(models)) return undefined;
	for (const id of Object.keys(models)) {
		const m = models[id];
		if (!isRecord(m) || typeof m.company !== "string") continue;
		const piRef = isRecord(m.pi) && typeof m.pi.ref === "string" ? m.pi.ref : "";
		if (id === ref || (piRef && ref === piRef)) return { id, company: m.company };
		if (piRef && piRef.startsWith("agy/") && ref.startsWith(`${piRef}-`) && EFFORT_WORDS.has(ref.slice(piRef.length + 1))) return { id, company: m.company };
	}
	return undefined;
}

/**
 * The company of a model ref (`anthropic/claude-opus-5-5`, a table id, `agy/gemini-4-neon-xhigh`), or undefined when
 * the table does not know it. `accounts` maps an account provider (account hooks) to the provider it is an account of,
 * so an implementation that ran on the lead's second account still counts as its company.
 */
export function companyOfRef(table: Record<string, unknown>, ref: unknown, accounts?: ReadonlyMap<string, string>): string | undefined {
	return tableModelOfRef(table, ref, accounts)?.company;
}

/** The table model (id and company) of a ref, an account ref mapped to its base provider first. */
function tableModelOfRef(table: Record<string, unknown>, ref: unknown, accounts?: ReadonlyMap<string, string>): { id: string; company: string } | undefined {
	if (typeof ref !== "string") return undefined;
	let r = ref.trim();
	if (!r) return undefined;
	const slash = r.indexOf("/");
	if (slash > 0 && accounts) {
		const base = accounts.get(r.slice(0, slash));
		if (base) r = `${base}${r.slice(slash)}`;
	}
	return tableModelOf(table, r);
}

/**
 * True when two refs run the same maker model (`canonicalModel`) on any path, account or effort: Opus on a second
 * account (`<account>/claude-opus-5-5`) and agy Opus (`agy/claude-opus-5-5-high`) are one model. False when either is unknown.
 */
export function sameModel(table: Record<string, unknown>, a: unknown, b: unknown, accounts?: ReadonlyMap<string, string>): boolean {
	const models = table.models;
	const ma = tableModelOfRef(table, a, accounts);
	const mb = tableModelOfRef(table, b, accounts);
	return isRecord(models) && ma !== undefined && mb !== undefined && canonicalOf(models, ma.id) === canonicalOf(models, mb.id);
}

/** A handover target for a running child (model ref and company), `low` when it breaks the company pairing. */
export interface LimitCandidate {
	model: string;
	company?: string;
	low?: boolean;
}

export type LimitHandoff =
	| { ok: true; model: string; company: string | undefined; low: boolean; line: string }
	| { ok: false; reason: "all-limited" | "committed-no-same-company" | "no-candidates"; line: string };

/**
 * The model a child hands over to when the running one (`current`) hits a usage limit (429).
 *
 * - Only candidates after `current` in the role's order are offered; the earlier ones already hit a limit. A current
 *   model that is not in the list (nor in `fallback`) starts from the top.
 * - A candidate that is resting after a limit of its own (`resting`) is passed over.
 * - `committed` (the child made a commit): the company never changes (spec 1-3). Only the next candidate of the SAME
 *   company in the role table is taken (configured `fallback` is never used after a commit); with none, the answer is
 *   a stop (`committed-no-same-company` or `all-limited`) and the caller tells a human.
 * - Before any commit (`!committed`): if no role-table candidate remains, falls back to the configured `fallback` chain
 *   (in order, never looping back to role-table candidates), noting any company change and `독립성 낮음` when `low`.
 * - No candidate left at all: `all-limited`. The caller never starts a model that already hit its limit, so a run cannot loop.
 */
export function nextOnLimit(input: {
	candidates: readonly (LimitCandidate | null | undefined)[] | undefined;
	fallback?: readonly (LimitCandidate | null | undefined)[] | undefined;
	current: string | undefined;
	committed: boolean;
	resting: (model: string) => boolean;
	/** Lead words of every line (default "usage limit"); retry.ts passes quotaWording(error) so a bare 429 is not called a quota. */
	wording?: string;
}): LimitHandoff {
	const w = input.wording ?? "usage limit";
	const clean = (arr: readonly (LimitCandidate | null | undefined)[] | undefined): LimitCandidate[] =>
		(Array.isArray(arr) ? arr : []).filter((c): c is LimitCandidate => isRecord(c) && typeof c.model === "string" && c.model !== "");
	const list = clean(input.candidates);
	const fbList = clean(input.fallback);
	if (list.length === 0 && fbList.length === 0) return { ok: false, reason: "no-candidates", line: `${w} on ${input.current ?? "the model"}: no other candidate in the role table` };
	const at = input.current === undefined ? -1 : list.findIndex((c) => c.model === input.current);
	const fbAt = at >= 0 || input.current === undefined ? -1 : fbList.findIndex((c) => c.model === input.current);
	const currentCompany = at >= 0 ? list[at].company : fbAt >= 0 ? fbList[fbAt].company : undefined;
	const later = at >= 0 ? list.slice(at + 1) : fbAt >= 0 ? [] : list.filter((c) => c.model !== input.current);
	const triedTable = at >= 0 ? new Set(list.slice(0, at + 1).map((c) => c.model)) : new Set<string>();
	const fbLater = fbAt >= 0 ? fbList.slice(fbAt + 1) : fbList.filter((c) => c.model !== input.current && !triedTable.has(c.model));
	const isOpen = (c: LimitCandidate): boolean => {
		try {
			return !input.resting(c.model);
		} catch {
			return true;
		}
	};
	const open = later.filter(isOpen);
	if (input.committed) {
		const same = open.find((c) => c.company !== undefined && c.company === currentCompany);
		if (same) {
			return { ok: true, model: same.model, company: same.company, low: same.low === true, line: `${w} on ${input.current}: the child already made a commit, so the company stays ${same.company}; switching to ${same.model}${same.low ? " (low independence)" : ""}` };
		}
		if (open.length > 0) {
			return { ok: false, reason: "committed-no-same-company", line: `${w} on ${input.current}: the child already made a commit and no other ${currentCompany ?? "same-company"} candidate is left; the company is not changed after a commit, stopping so a human can decide (wait for the limit to reset or hand over)` };
		}
		return { ok: false, reason: "all-limited", line: `${w} on ${input.current}: the child already made a commit and no candidate is left in the role table; stopping so a human can decide` };
	}
	const next = open[0];
	if (next) {
		return { ok: true, model: next.model, company: next.company, low: next.low === true, line: `${w} on ${input.current} before any commit; switching to the next role-table candidate ${next.model}${next.company ? ` (${next.company})` : ""}${next.low ? " (low independence)" : ""}` };
	}
	const openFb = fbLater.filter(isOpen);
	const fb = openFb[0];
	if (fb) {
		const changed = currentCompany !== undefined && fb.company !== undefined && fb.company !== currentCompany;
		const companyInfo = fb.company
			? changed
				? ` (${fb.company}, company changed from ${currentCompany})`
				: ` (${fb.company})`
			: "";
		return {
			ok: true,
			model: fb.model,
			company: fb.company,
			low: fb.low === true,
			line: `${w} on ${input.current} before any commit (no more role-table candidates); switching to configured fallback ${fb.model}${companyInfo}${fb.low ? " (low independence)" : ""}`,
		};
	}
	return { ok: false, reason: "all-limited", line: `${w} on ${input.current}: every other candidate in the role table is at its limit or already tried; stopping` };
}

// ---- company pairs (spec 2-1)

/** Spec 2-1: the implementation company -> [reviewer company, verifier company]. The alternate (Claude near its limit) swaps the two. */
const REVIEW_PAIRS: Record<string, readonly [string, string]> = {
	google: ["anthropic", "openai"],
	openai: ["anthropic", "google"],
	anthropic: ["openai", "google"],
};
const REVIEW_COMPANIES = ["anthropic", "openai", "google"] as const;
/** Default suffixes for agy refs, including older tables that route Neon through agy. Native pi refs have no suffix. */
const AGY_EFFORT: Record<string, string> = { "agy/gemini-4-neon": "xhigh", "agy/gemini-4-hydrogen": "medium" };
/** Spec 2-1 verifier for a Google implementation: Astra for hard work, Sol otherwise. */
const VERIFIER_OTHER_FIRST = "gpt-6.2-sol";

// Requirement 4 (quality-first spec 2026-12-05): a reviewer is always an upper model (Opus, Fable, Astra, Neon).
/** Step 1, independent candidates by implementation company; any other company uses REVIEWER_ANY. */
// Balanced spec 2026-12-06, Requirement 1: the review pairs by implementation company; an Opus seat is Max Opus, then agy Opus.
// Only ids in the role's list participate; the shipped table rotates Opus, Astra and Neon, with Neon's agy path in the same slot.
const REVIEWER_INDEPENDENT: Record<string, readonly string[]> = {
	anthropic: ["gpt-6.3-astra", "gpt-6.2-astra", "gemini-4-neon"],
	openai: ["gemini-4-neon", "claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2", "agy-claude-opus-5-5"],
	google: ["gpt-6.3-astra", "gpt-6.2-astra", "claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2", "agy-claude-opus-5-5"],
};
export const REVIEWER_ANY = ["claude-opus-5-6", "claude-opus-5-5", "agy-claude-opus-5-5", "gpt-6.3-astra", "gpt-6.2-astra", "claude-fable-5-2", "gemini-4-neon"];
/** Step 2, another upper model of the implementation's company (독립성 낮음). */
const REVIEWER_SAME_COMPANY = ["claude-opus-5-6", "claude-opus-5-5", "agy-claude-opus-5-5", "claude-fable-5-2", "gpt-6.3-astra", "gpt-6.2-astra", "gemini-4-neon"];
/** Step 3, the last resort (독립성 낮음). */
export const REVIEWER_LAST = "deepseek-v4.1-flash-fast";
/** A reviewer whose implementation model is unknown (구현 모델 모름). */
const REVIEWER_IMPL_UNKNOWN = ["claude-opus-5-6", "claude-opus-5-5", "agy-claude-opus-5-5", "gpt-6.3-astra", "gpt-6.2-astra", "claude-fable-5-2"];

const NEON = "gemini-4-neon";
const NEON_TWIN = "agy-gemini-4-neon";
/**
 * Neon's agy twin as a review candidate (owner request 2026-12-22), for a list that holds `id` = Neon: undefined unless Neon can
 * run (`why` undefined) or rests after a limit, and when the twin itself cannot run (noted in `skipped`). The agy Claude
 * models get no such twin here: the review lists name them.
 */
function neonReviewTwin(models: Record<string, unknown>, id: string, why: string | undefined, check: (ref: string) => string | undefined, skipped: Skipped[]): { ref: string; id: string } | undefined {
	const m = id === NEON && (why === undefined || why === "limit-rest") && own(models, NEON_TWIN) ? models[NEON_TWIN] : undefined;
	const ref = isRecord(m) ? refFor(m, "review") : "";
	if (!ref) return undefined;
	let no: string | undefined;
	try {
		no = check(ref);
	} catch {
		no = "check-failed";
	}
	if (no === undefined) return { ref, id: NEON_TWIN };
	skipped.push({ id: NEON_TWIN, reason: no });
	return undefined;
}

/**
 * Requirement 4 reviewer: steps 1-3 in that order, each step in its own order; a model of the table's reviewer list only.
 * The implementation's own model is never a candidate, on any account. Every usable model becomes a candidate for a
 * later limit or error retry, so no configured fallback (Sonnet) is needed.
 */
function pickReviewer(
	input: { table: Record<string, unknown>; implModel: string | undefined; accounts?: ReadonlyMap<string, string>; lastResort?: boolean; advanceTurn?: boolean; check: (ref: string) => string | undefined },
	stage: string,
	order: unknown[],
	rotation: readonly (readonly [string, unknown])[] = [],
	ordered = false,
): RoleRoute {
	const { table, check } = input;
	const models = table.models as Record<string, unknown>;
	const skipped: Skipped[] = [];
	const impl = typeof input.implModel === "string" ? input.implModel.trim() : "";
	const implModel = impl ? tableModelOfRef(table, impl, input.accounts) : undefined;
	const keyOf = (ref: string): string => ref.slice(ref.lastIndexOf("/") + 1).toLowerCase();
	// The implementation's maker model: Max Opus and agy Opus (any account, any effort suffix) are the same model.
	const implCanon = implModel ? canonicalOf(models, implModel.id) : impl ? keyOf(impl).replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "") : undefined;
	const companyOfId = (id: string): string | undefined => {
		const m = own(models, id) ? models[id] : undefined;
		return isRecord(m) && typeof m.company === "string" ? m.company : undefined;
	};
	const candidates: RouteCandidate[] = [];
	let turnText = "";
	const rotationSlots = expandRotation(rotation, order);
	// Rotation members already checked here are not checked again as outside candidates below.
	const checkedByRotation = new Set<string>();
	if (rotationSlots.length > 0) {
		/** What takes a rotation member's slot, in order: the model, then Neon's agy twin. */
		const usableById = new Map<string, RouteCandidate[]>();
		const checkedIds = new Set<string>();
		const seenRefs = new Set<string>();
		for (const id of rotationSlots) {
			if (checkedIds.has(id)) continue;
			checkedIds.add(id);
			// Only upper models take rotation turns, whatever an edited table lists (a reviewer is always an upper model).
			if (!REVIEWER_ANY.includes(id)) continue;
			const m = own(models, id) ? models[id] : undefined;
			const pi = isRecord(m) && isRecord(m.pi) ? m.pi : undefined;
			const base = typeof pi?.ref === "string" ? pi.ref : "";
			const company = companyOfId(id);
			if (!base || !company || !isRecord(m)) continue;
			if (implModel && company === implModel.company) continue;
			const ref = refFor(m, "review");
			if (implModel?.id === id || (implCanon !== undefined && canonicalOf(models, id) === implCanon) || seenRefs.has(ref)) continue;
			checkedByRotation.add(id);
			let why: string | undefined;
			try {
				why = check(ref);
			} catch {
				why = "check-failed";
			}
			const group: RouteCandidate[] = [];
			if (why !== undefined) skipped.push({ id, reason: why });
			else {
				seenRefs.add(ref);
				group.push({ model: ref, modelId: id, company });
			}
			const twin = neonReviewTwin(models, id, why, check, skipped);
			if (twin) group.push({ model: twin.ref, modelId: twin.id, company });
			if (group.length > 0) usableById.set(id, group);
		}
		const filteredSlots = rotationSlots.filter((id) => usableById.has(id));
		if (filteredSlots.length > 0) {
			const turn =
				input.advanceTurn !== false
					? takeReviewerTurn()
					: (() => {
							const s = reviewerTurnState();
							return typeof s.next === "number" && Number.isInteger(s.next) && s.next >= 0 ? s.next : 0;
						})();
			const pos = turn % filteredSlots.length;
			turnText = `; turn ${pos + 1}/${filteredSlots.length}`;
			for (let i = 0; i < filteredSlots.length; i++) {
				for (const c of usableById.get(filteredSlots[(pos + i) % filteredSlots.length])!) {
					if (!candidates.some((x) => x.model === c.model)) candidates.push(c);
				}
			}
		}
	}
	// After the rotation (if any), the role's other candidates in the same order: independent ones first, then the same company, then the last resort.
	const steps: { ids: readonly string[]; low: boolean }[] = implModel
		? [
				{ ids: (REVIEWER_INDEPENDENT[implModel.company] ?? REVIEWER_ANY).filter((id) => companyOfId(id) !== implModel.company), low: false },
				{ ids: REVIEWER_SAME_COMPANY.filter((id) => companyOfId(id) === implModel.company), low: true },
				{ ids: [REVIEWER_LAST], low: true },
			]
		: [{ ids: ordered ? REVIEWER_ANY : REVIEWER_IMPL_UNKNOWN, low: false }];
	for (const step of steps) {
		// /mapping gives an explicit order even for sequential selection. Keep each independence tier intact.
		const ids = ordered ? step.ids.slice().sort((a, b) => order.indexOf(a) - order.indexOf(b)) : step.ids;
		for (const id of ids) {
			if (checkedByRotation.has(id)) continue;
			const m = own(models, id) ? models[id] : undefined;
			const pi = isRecord(m) && isRecord(m.pi) ? m.pi : undefined;
			const base = typeof pi?.ref === "string" ? pi.ref : "";
			const company = companyOfId(id);
			if (!order.includes(id) || !base || !company || !isRecord(m)) continue;
			const ref = refFor(m, "review");
			if (implModel?.id === id || (implCanon !== undefined && canonicalOf(models, id) === implCanon) || candidates.some((c) => c.model === ref)) continue;
			let why: string | undefined;
			try {
				why = check(ref);
			} catch {
				why = "check-failed";
			}
			if (why !== undefined) skipped.push({ id, reason: why });
			else candidates.push({ model: ref, modelId: id, company, ...(step.low ? { low: true } : {}) });
			const twin = neonReviewTwin(models, id, why, check, skipped);
			if (twin && !candidates.some((c) => c.model === twin.ref)) candidates.push({ model: twin.ref, modelId: twin.id, company, ...(step.low ? { low: true } : {}) });
		}
	}
	// Auto review only (`lastResort`): DeepSeek closes the chain whatever its own check said (login, rest), so an agy candidate
	// skipped when it runs (its /usage) does not leave the review with nothing to try. Never the implementation itself.
	if (input.lastResort && implModel && implModel.id !== REVIEWER_LAST && candidates.length > 0 && order.includes(REVIEWER_LAST)) {
		const m = own(models, REVIEWER_LAST) ? models[REVIEWER_LAST] : undefined;
		const ref = isRecord(m) && isRecord(m.pi) && typeof m.pi.ref === "string" ? m.pi.ref : "";
		const company = companyOfId(REVIEWER_LAST);
		if (ref && company && !candidates.some((c) => c.model === ref)) candidates.push({ model: ref, modelId: REVIEWER_LAST, company, low: true });
	}
	const unknown = implModel ? "" : `; implementation model unknown: implementation model ${impl ? `${impl} is not in the table` : "not given"}`;
	if (candidates.length === 0) {
		// Nothing passed its check: DeepSeek is still the last resort (Sonnet, Sol and Terra are never reviewers), unless it is the implementation.
		const m = own(models, REVIEWER_LAST) ? models[REVIEWER_LAST] : undefined;
		const ref = isRecord(m) && isRecord(m.pi) && typeof m.pi.ref === "string" ? m.pi.ref : "";
		const company = companyOfId(REVIEWER_LAST);
		if (!ref || !company || !order.includes(REVIEWER_LAST) || implModel?.id === REVIEWER_LAST) return fail("reviewer", stage, `no usable upper model${unknown}`, skipped);
		return {
			ok: true,
			model: ref,
			modelId: REVIEWER_LAST,
			skipped,
			line: `role-model reviewer (${stage}): ${ref}; low independence: no usable upper model, ${REVIEWER_LAST} as the last resort${unknown}${skipText(skipped)}`,
			candidates: [{ model: ref, modelId: REVIEWER_LAST, company, low: true }],
		};
	}
	const chosen = candidates[0];
	const pairText = implModel ? `implementation ${implModel.company} -> reviewer ${chosen.company}` : `reviewer ${chosen.company}`;
	const low = chosen.low ? `; low independence: no usable upper model of another company than ${implModel?.company}` : "";
	return { ok: true, model: chosen.model, modelId: chosen.modelId, skipped, line: `role-model reviewer (${stage}): ${chosen.model}; ${pairText}${turnText}${low}${unknown}${skipText(skipped)}`, candidates };
}

/**
 * The reviewer or verifier model for an implementation model: three different companies (spec 2-1, Requirement 2-A).
 *
 * - reviewer: the pair's reviewer company first, then the other independent one (Claude near its limit); the verifier
 *   takes the third company, the one that is neither the implementation's nor the reviewer's.
 * - Models come from the table's `reviewer`/`verifier` lists, filtered by company, in table order. A candidate is usable
 *   when `check(ref)` returns undefined (login, no rest after a limit; the caller also decides whether agy runs).
 *   agy refs get the effort suffix the shipped config uses.
 * - No usable model of an independent company, or the reviewer company unknown or equal to the implementation's: the
 *   pick falls to a company already used and its line says "독립성 낮음" and why. Nothing usable at all, or an unknown
 *   implementation model or role: `ok: false` (the caller keeps the xiegent-task.json mapping) and the line says why.
 * - A verifier never takes the implementation's model or the reviewer's (any path or account of the same maker's model). With
 *   no model left, or every one resting, `ok: false` carries `noCandidate`: the caller refuses the verifier (NO_REVIEWER), because
 *   the mapping would run the reviewer's own model. The other failures (unknown role or implementation model) are unmarked.
 * - `candidates` lists the usable models for a later 429: independent ones first, the low-independence ones last (`low`).
 */
export function pickReviewModel(input: {
	table: Record<string, unknown>;
	role: string;
	implModel: string | undefined;
	reviewerModel?: string;
	hard?: unknown;
	accounts?: ReadonlyMap<string, string>;
	/** Auto review: DeepSeek stays at the end of the chain whatever its own check said (see pickReviewer). */
	lastResort?: boolean;
	/** Set false for dry previews or resume so the shared reviewer rotation counter does not advance. */
	advanceTurn?: boolean;
	check: (ref: string) => string | undefined;
}): RoleRoute {
	const { table, role, check } = input;
	const stage = input.hard === true ? "hard" : "other";
	const skipped: Skipped[] = [];
	const roles = table.roles;
	const models = table.models;
	if ((role !== "reviewer" && role !== "verifier") || !isRecord(roles) || !isRecord(models) || !own(roles, role)) return fail(role, stage, "not a company-pair role in the table", skipped);
	const entry = roles[role];
	const order = isRecord(entry) ? entry[stage] : undefined;
	if (!Array.isArray(order) || order.length === 0) return fail(role, stage, "role entry has no order list", skipped);
	const withEffort = (route: RoleRoute): RoleRoute => {
		if (!route.ok) return route;
		const resolved = resolveEffort(isRecord(entry) ? entry.effort : undefined, route.modelId, route.modelId === undefined ? undefined : canonicalOf(models, route.modelId));
		return resolved.note
			? {
					...route,
					...(resolved.thinking ? { thinking: resolved.thinking } : {}),
					...(resolved.thinkingRange ? { thinkingRange: resolved.thinkingRange } : {}),
					line: `${route.line}; ${resolved.note}`,
				}
			: route;
	};
	if (role === "reviewer") return withEffort(pickReviewer(input, stage, order, rotationPairsOf(entry), isRecord(entry) && validPairs(entry.rotationOrder)));
	const implCompany = companyOfRef(table, input.implModel, input.accounts);
	if (!implCompany) return fail(role, stage, `implementation model ${input.implModel ? "is not in the table" : "not given"}, so no company pair can be picked (low independence)`, skipped);

	// A verifier is neither the implementation's model nor the reviewer's, on any path or account (the maker's model, canonicalOf).
	const excluded = new Set<string>();
	for (const ref of [input.implModel, input.reviewerModel]) {
		const known = tableModelOfRef(table, ref, input.accounts);
		if (known) excluded.add(canonicalOf(models, known.id));
	}

	// Candidates by company: [company] -> usable refs in table order.
	const byCompany = new Map<string, { ref: string; id: string }[]>();
	const ids = (order as unknown[]).filter((x): x is string => typeof x === "string");
	if (role === "verifier" && stage === "other") ids.sort((a, b) => Number(b === VERIFIER_OTHER_FIRST) - Number(a === VERIFIER_OTHER_FIRST));
	for (const id of ids) {
		if (!own(models, id) || !isRecord(models[id]) || excluded.has(canonicalOf(models, id))) continue;
		const m = models[id] as Record<string, unknown>;
		const pi = isRecord(m.pi) ? m.pi : undefined;
		const base = typeof pi?.ref === "string" ? pi.ref : "";
		if (!base || typeof m.company !== "string") continue;
		const ref = refFor(m, "review");
		const list = byCompany.get(m.company) ?? [];
		if (!list.some((x) => x.ref === ref)) list.push({ ref, id });
		byCompany.set(m.company, list);
	}
	const usable = (company: string): { ref: string; id: string }[] => {
		const out: { ref: string; id: string }[] = [];
		for (const c of byCompany.get(company) ?? []) {
			let why: string | undefined;
			try {
				why = check(c.ref);
			} catch {
				why = "check-failed";
			}
			if (why !== undefined) skipped.push({ id: c.id, reason: why });
			else out.push(c);
			const twin = ids.includes(NEON_TWIN) ? undefined : neonReviewTwin(models, c.id, why, check, skipped);
			if (twin && !out.some((x) => x.ref === twin.ref)) out.push(twin);
		}
		return out;
	};

	const pair = own(REVIEW_PAIRS, implCompany) ? REVIEW_PAIRS[implCompany] : undefined;
	const others = REVIEW_COMPANIES.filter((c) => c !== implCompany);
	const lowReasons: string[] = [];
	// verifier only (a reviewer returned above through pickReviewer)
	const reviewerCompany = input.reviewerModel === undefined ? undefined : companyOfRef(table, input.reviewerModel, input.accounts);
	if (reviewerCompany === undefined) lowReasons.push(`reviewer model ${input.reviewerModel ? "is not in the table" : "not given"}, so the verifier cannot be shown to differ from it`);
	else if (reviewerCompany === implCompany) lowReasons.push(`the reviewer is on the implementation's company (${implCompany})`);
	const independent: string[] =
		reviewerCompany !== undefined && reviewerCompany !== implCompany
			? others.filter((c) => c !== reviewerCompany)
			: (pair ? [pair[1], pair[0]] : [...others]).filter((c) => c !== reviewerCompany);
	const lowOrder: string[] = [...(reviewerCompany !== undefined && reviewerCompany !== implCompany ? [reviewerCompany] : []), implCompany];

	const independentCands: RouteCandidate[] = [];
	for (const company of independent) for (const c of usable(company)) independentCands.push({ model: c.ref, modelId: c.id, company });
	const lowCands: RouteCandidate[] = [];
	for (const company of lowOrder) {
		if (independent.includes(company)) continue;
		for (const c of usable(company)) lowCands.push({ model: c.ref, modelId: c.id, company, low: true });
	}
	const candidates = [...independentCands, ...lowCands];
	if (candidates.length === 0) return { ...fail(role, stage, "no usable candidate in any company (low independence, nothing to pick)", skipped), noCandidate: true };
	const chosen = candidates[0];
	const pairText = `implementation ${implCompany} -> ${role} ${chosen.company}`;
	if (!chosen.low && lowReasons.length === 0) {
		return withEffort({ ok: true, model: chosen.model, modelId: chosen.modelId, skipped, line: `role-model ${role} (${stage}): ${chosen.model}; ${pairText}${skipText(skipped)}`, candidates });
	}
	const why = chosen.low ? [`no usable model of ${independent.join(" or ") || "another company"}`, ...lowReasons] : lowReasons;
	return withEffort({ ok: true, model: chosen.model, modelId: chosen.modelId, skipped, line: `role-model ${role} (${stage}): ${chosen.model}; ${pairText}; low independence: ${why.join("; ")}${skipText(skipped)}`, candidates });
}
