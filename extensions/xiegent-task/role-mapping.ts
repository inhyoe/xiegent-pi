/**
 * /mapping model (docs/specs/2026-12-14-mapping-design.md): what each role of the role table runs on now, a draft's validation, and the
 * three ways a change lands (this session only, this PC, restore). Pure apart from `createMapping`, which reads and replaces only the
 * personal role-model-table.json through role-mapping-store.ts. Viewing calls no model and takes no rotation turn.
 */
import { isDeepStrictEqual } from "node:util";

import { readPersonal, savePersonal, type PersonalSnapshot, type StoreError } from "./role-mapping-store.ts";
import { REVIEWER_ANY, loadMergedRoleModelTable, mergeRoleTableOverlay, rotationPairsOf, tableOf, type TableLoad } from "./role-routing.ts";

type Rec = Record<string, unknown>;
const own = (o: unknown, k: string): boolean => typeof o === "object" && o !== null && Object.prototype.hasOwnProperty.call(o, k);
const isRecord = (o: unknown): o is Rec => typeof o === "object" && o !== null && !Array.isArray(o);

export type Stage = "hard" | "other";
export interface Placement {
	hard: string[];
	other: string[];
	/** [model id, weight] in order; empty means sequential. The same shape as `rotationOrder` of the personal file. */
	rotation: [string, number][];
}
const PLACEMENT_KEYS = ["hard", "other", "rotation", "rotationOrder"];
const VERIFIER_COMPANIES = new Set(["anthropic", "openai", "google"]);

const rolesOf = (t: Rec): Rec => (isRecord(t.roles) ? t.roles : {});
const modelsOf = (t: Rec): Rec => (isRecord(t.models) ? t.models : {});
const entryOf = (t: Rec, role: string): Rec | undefined => {
	const roles = rolesOf(t);
	return own(roles, role) && isRecord(roles[role]) ? roles[role] : undefined;
};

/** Model ids a role may be given: table models that are not agy (its twins follow their model), on one of the role's CLIs, and able to edit unless the role is paired; a reviewer takes upper models only. */
export function allowedModels(table: Rec, role: string): string[] {
	const e = entryOf(table, role);
	if (!e) return [];
	return Object.entries(modelsOf(table))
		.filter(([id, m]) => {
			if (!isRecord(m) || m.cli === "agy") return false;
			if (role === "reviewer" && !REVIEWER_ANY.includes(id)) return false;
			if (Array.isArray(e.cli) ? !e.cli.includes(m.cli) : e.cli !== "by-model") return false;
			if (role === "verifier" && (typeof m.company !== "string" || !VERIFIER_COMPANIES.has(m.company))) return false;
			return e.selection === "company-pair" || !(isRecord(m.pi) && m.pi.canEdit === false);
		})
		.map(([id]) => id);
}

const idList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function placementOf(table: Rec, role: string): Placement | undefined {
	const e = entryOf(table, role);
	if (!e) return undefined;
	const rotation = rotationPairsOf(e).filter((kv): kv is [string, number] => typeof kv[1] === "number");
	return { hard: idList(e.hard), other: idList(e.other), rotation };
}

/** Why a draft cannot be applied, or undefined. Only existing role and model ids pass; the existing router checks (login, limits, writing, review independence) still run at pick time. */
export function checkPlacement(table: Rec, role: string, p: Placement): string | undefined {
	if (!entryOf(table, role)) return "unknown-role";
	const models = modelsOf(table);
	const allowed = new Set(allowedModels(table, role));
	for (const list of [p.hard, p.other]) {
		if (!Array.isArray(list) || list.length === 0) return "empty-list";
		if (new Set(list).size !== list.length) return "duplicate";
		for (const id of list) {
			if (typeof id !== "string" || !own(models, id)) return "unknown-model";
			if (!allowed.has(id)) return "model-not-allowed";
		}
	}
	if (role === "verifier" && p.rotation.length > 0) return "no-rotation";
	if (new Set(p.rotation.map(([id]) => id)).size !== p.rotation.length) return "duplicate";
	for (const [id, w] of p.rotation) {
		if (role === "reviewer" && !REVIEWER_ANY.includes(id)) return "model-not-allowed";
		if (!Number.isInteger(w) || w < 1 || w > 9) return "bad-weight";
		if (!p.hard.includes(id) || !p.other.includes(id)) return "rotation-not-in-both";
	}
	return undefined;
}

/** The table the router reads from `shipped` and the personal table `personal`: undefined when the merge is no usable table (the router would keep the shipped one). */
const routable = (shipped: Rec, personal: Rec): Rec | undefined => {
	const t = tableOf(mergeRoleTableOverlay(shipped, personal));
	return t.ok ? t.table : undefined;
};

const placementEntry = (p: Placement): Rec => ({ hard: [...p.hard], other: [...p.other], rotationOrder: p.rotation.map(([id, w]) => [id, w]) });

/** `table` with the placements laid over it by the same merge the personal file goes through (preview, session and file share it). */
export function applySession(table: Rec, roles: ReadonlyMap<string, Placement> | undefined): Rec {
	if (!roles || roles.size === 0) return table;
	const merged = mergeRoleTableOverlay(table, { roles: Object.fromEntries([...roles].map(([role, p]) => [role, placementEntry(p)])) });
	return isRecord(merged) ? merged : table;
}

export const hasPlacement = (personal: Rec, role: string): boolean => {
	const roles = isRecord(personal.roles) ? personal.roles : {};
	return own(roles, role) && isRecord(roles[role]) && PLACEMENT_KEYS.some((k) => own(roles[role], k));
};

const replaceRole = (personal: Rec, role: string, entry: Rec | undefined): Rec => {
	const entries = Object.entries(isRecord(personal.roles) ? personal.roles : {});
	const at = entries.findIndex(([k]) => k === role);
	if (entry === undefined) {
		if (at >= 0) entries.splice(at, 1);
	} else if (at >= 0) entries[at] = [role, entry];
	else entries.push([role, entry]);
	return { ...personal, roles: Object.fromEntries(entries) };
};
const restOf = (personal: Rec, role: string): Rec => {
	const roles = isRecord(personal.roles) ? personal.roles : {};
	return own(roles, role) && isRecord(roles[role]) ? Object.fromEntries(Object.entries(roles[role]).filter(([k]) => !PLACEMENT_KEYS.includes(k))) : {};
};

/** The personal table with `role`'s placement replaced; everything else (other roles, effort, any other key) is kept. */
export const withPlacement = (personal: Rec, role: string, p: Placement): Rec => replaceRole(personal, role, { ...restOf(personal, role), ...placementEntry(p) });

/** The personal table without `role`'s hard, other, rotation and rotationOrder; effort and the rest stay. */
export const withoutPlacement = (personal: Rec, role: string): Rec => {
	if (!hasPlacement(personal, role)) return personal;
	const rest = restOf(personal, role);
	return replaceRole(personal, role, Object.keys(rest).length > 0 ? rest : undefined);
};

/** What must survive a save: the file without `role`'s placement and without an empty `roles` (an absent and an emptied `roles` are the same). */
const restWithout = (personal: Rec, role: string): Rec => {
	const rest = withoutPlacement(personal, role);
	return isRecord(rest.roles) && Object.keys(rest.roles).length === 0 ? Object.fromEntries(Object.entries(rest).filter(([k]) => k !== "roles")) : rest;
};

/** Models changed by the session only, bound to one session id: a switch, shutdown or reload drops them (memory only, never on disk). */
export class SessionPlacements {
	private id: string | undefined;
	private roles = new Map<string, Placement>();
	sync(id: string | undefined): void {
		if (id !== this.id) {
			this.roles = new Map();
			this.id = id;
		}
	}
	active(id: string | undefined): ReadonlyMap<string, Placement> | undefined {
		return id !== undefined && id === this.id && this.roles.size > 0 ? this.roles : undefined;
	}
	set(id: string, role: string, p: Placement): void {
		this.sync(id);
		this.roles.set(role, structuredClone(p));
	}
	has(role: string): boolean {
		return this.roles.has(role);
	}
	release(role: string): void {
		this.roles.delete(role);
	}
	clear(): void {
		this.roles = new Map();
		this.id = undefined;
	}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// What the screen shows.

export type Source = "default" | "pc" | "session" | "task";
export interface Named {
	id: string;
	label: string;
}
export interface StageView {
	regular: (Named & { weight: number })[];
	fallback: Named[];
}
export interface RoleView {
	role: string;
	source: Source;
	/** false while a separate task config decides the role (the table's own entry would change nothing). */
	editable: boolean;
	/** The hard and normal lists differ. */
	differs: boolean;
	taskDependent: boolean;
	limits: (Named & { kind: "login" | "rest" | "unregistered" })[];
	hard: StageView;
	other: StageView;
}

/** A label as plain text: terminal escapes and control characters dropped, one line, at most 24 characters. */
export const plain = (s: unknown, max = 24): string =>
	String(s ?? "")
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);

const SOURCE_RANK: Record<Source, number> = { pc: 0, session: 1, task: 2, default: 3 };

export function describeRoles(
	table: Rec,
	opts: { personal?: Rec; sessionRoles?: ReadonlySet<string>; taskConfigDecides?: (role: string) => boolean; probe?: (ref: string) => string | undefined },
): RoleView[] {
	const models = modelsOf(table);
	const named = (id: string): Named => ({ id, label: plain(isRecord(models[id]) && models[id].label ? models[id].label : id) || "?" });
	const stage = (e: Rec, key: Stage): StageView => {
		const list = idList(e[key]);
		const rotation = rotationPairsOf(e).filter(([id, w]) => list.includes(id) && typeof w === "number");
		const regular = rotation.length > 0 ? rotation.map(([id, w]) => ({ ...named(id), weight: w as number })) : list.slice(0, 1).map((id) => ({ ...named(id), weight: 1 }));
		return { regular, fallback: list.filter((id) => !regular.some((r) => r.id === id)).map(named) };
	};
	const taskTypes = Array.isArray(table.taskTypes) ? table.taskTypes : [];
	const rows = Object.keys(rolesOf(table))
		.map((role): RoleView | undefined => {
			const e = entryOf(table, role);
			if (!e) return undefined;
			const task = opts.taskConfigDecides?.(role) === true;
			const source: Source = task ? "task" : opts.sessionRoles?.has(role) ? "session" : opts.personal && hasPlacement(opts.personal, role) ? "pc" : "default";
			const limits: RoleView["limits"] = [];
			for (const id of new Set([...idList(e.hard), ...idList(e.other)])) {
				const m = models[id];
				const ref = isRecord(m) && isRecord(m.pi) && typeof m.pi.ref === "string" ? m.pi.ref : "";
				let why: string | undefined;
				if (!ref) why = "unregistered";
				else {
					try {
						why = opts.probe?.(ref);
					} catch {
						why = "no-login";
					}
				}
				if (why !== undefined) {
					const kind = why === "unregistered" || (why.startsWith("unknown-model") && !/no-login|no-subscription/.test(why)) ? "unregistered" : why === "limit-rest" ? "rest" : "login";
					limits.push({ ...named(id), kind });
				}
			}
			return {
				role,
				source,
				editable: !task,
				differs: !isDeepStrictEqual(idList(e.hard), idList(e.other)),
				taskDependent: taskTypes.some((t) => isRecord(t) && t.role === role && typeof t.first === "string"),
				limits,
				hard: stage(e, "hard"),
				other: stage(e, "other"),
			};
		})
		.filter((r): r is RoleView => r !== undefined);
	return rows.map((r, i) => ({ r, i })).sort((a, b) => SOURCE_RANK[a.r.source] - SOURCE_RANK[b.r.source] || a.i - b.i).map((x) => x.r);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Applying changes.

export interface MappingDeps {
	/** The table as the router reads it: shipped, then the personal file merged over it (no session changes). */
	loadBase(): TableLoad;
	/** The shipped table alone. */
	shipped(): TableLoad;
	/** Drops the router's cached table so the next pick reads again. */
	invalidate(): void;
	/** The approved personal config directory (the official agent dir), if any. */
	personalDir: string | undefined;
	homeDir: string;
	sessions: SessionPlacements;
	sessionId(): string | undefined;
	/** A reason code when the role table does not route this run ("mode": not mode A/B or no registry auth API; "table": unusable), else undefined. */
	inactive(): string | undefined;
	taskConfigDecides(role: string): boolean;
	/** Login and rest state of a model ref without a network call: undefined when usable, else a skip reason. */
	probe(ref: string): string | undefined;
}
export interface MappingState {
	inactive?: string;
	/** What runs now (base plus this session's changes) and what the file and shipped table give alone. */
	table: Rec;
	base: Rec;
	shipped?: Rec;
	rows: RoleView[];
	snap?: PersonalSnapshot;
	/** Why the personal file cannot be saved to ("no-path" or a store error), when `snap` is missing. */
	pcError?: StoreError | "no-path";
	sessionId?: string;
	/** The personal file changed since this lead last read or wrote it (another window). */
	changedElsewhere?: boolean;
}
export type SaveError = StoreError | "invalid" | "inactive" | "task-config" | "no-session" | "no-path" | "table";
export type SaveResult = { ok: true; unchanged?: true } | { ok: false; error: SaveError; problem?: string };

export interface Mapping {
	open(sessionId?: string): MappingState;
	preview(state: MappingState, role: string, p: Placement): RoleView | undefined;
	check(state: MappingState, role: string, p: Placement): string | undefined;
	saveSession(state: MappingState, role: string, p: Placement): SaveResult;
	savePc(state: MappingState, role: string, p: Placement): SaveResult;
	releaseSession(state: MappingState, role: string): SaveResult;
	restorePc(state: MappingState, role: string): SaveResult;
}

export function createMapping(deps: MappingDeps): Mapping {
	const read = (): ReturnType<typeof readPersonal> | undefined => (deps.personalDir ? readPersonal(deps.personalDir, deps.homeDir) : undefined);
	const first = read();
	let lastSha: string | undefined = first?.ok ? first.snap.sha : undefined;
	const gate = (state: MappingState, role: string): SaveError | undefined => {
		if (state.inactive) return "inactive";
		if (deps.taskConfigDecides(role)) return "task-config";
		return undefined;
	};
	/** Why a decision that writes nothing cannot rest on `state`: the personal file cannot be read now, or another window changed it since it was shown. */
	const stale = (state: MappingState): SaveError | undefined => {
		const now = read();
		if (now === undefined) return undefined;
		if (!now.ok) return now.error;
		return state.snap && (now.snap.kind !== state.snap.kind || now.snap.real !== state.snap.real || now.snap.ino !== state.snap.ino || now.snap.sha !== state.snap.sha) ? "conflict" : undefined;
	};
	const rowsFor = (table: Rec, personal: Rec | undefined, sessionRoles: Iterable<string>): RoleView[] =>
		describeRoles(table, { personal, sessionRoles: new Set(sessionRoles), taskConfigDecides: deps.taskConfigDecides, probe: deps.probe });
	const changed = (): void => {
		deps.invalidate();
		const r = read();
		lastSha = r?.ok ? r.snap.sha : lastSha;
	};
	const open = (sessionId?: string): MappingState => {
		const id = sessionId ?? deps.sessionId();
		deps.sessions.sync(id);
		deps.invalidate();
		// One read of the personal file: the table shown and the snapshot the save checks against come from the same text.
		const r = read();
		const snap = r?.ok ? r.snap : undefined;
		const sh = deps.shipped();
		const load = snap && sh.ok ? loadMergedRoleModelTable(() => JSON.stringify(sh.table), () => JSON.stringify(snap.json)) : deps.loadBase();
		const inactive = deps.inactive();
		if (!load.ok) return { inactive: inactive ?? "table", table: {}, base: {}, rows: [], sessionId: id };
		const session = deps.sessions.active(id);
		const state: MappingState = {
			...(inactive ? { inactive } : {}),
			table: applySession(load.table, session),
			base: load.table,
			...(sh.ok ? { shipped: sh.table } : {}),
			rows: [],
			...(snap ? { snap } : { pcError: r && !r.ok ? r.error : "no-path" }),
			...(id !== undefined ? { sessionId: id } : {}),
			...(snap && lastSha !== undefined && snap.sha !== lastSha ? { changedElsewhere: true } : {}),
		};
		if (snap) lastSha = snap.sha;
		state.rows = rowsFor(state.table, snap?.json, session?.keys() ?? []);
		return state;
	};
	return {
		open,
		preview: (state, role, p) => rowsFor(applySession(state.table, new Map([[role, p]])), state.snap?.json, [role]).find((r) => r.role === role),
		check: (state, role, p) => checkPlacement(state.base, role, p),
		saveSession(state, role, p) {
			const bad = gate(state, role);
			if (bad) return { ok: false, error: bad };
			const problem = checkPlacement(state.base, role, p);
			if (problem) return { ok: false, error: "invalid", problem };
			if (state.sessionId === undefined) return { ok: false, error: "no-session" };
			const gone = state.snap && stale(state);
			if (gone) return { ok: false, error: gone };
			if (isDeepStrictEqual(placementOf(state.table, role), p)) return { ok: true, unchanged: true };
			if (isDeepStrictEqual(placementOf(state.base, role), p)) deps.sessions.release(role);
			else deps.sessions.set(state.sessionId, role, p);
			deps.invalidate();
			return { ok: true };
		},
		savePc(state, role, p) {
			const bad = gate(state, role);
			if (bad) return { ok: false, error: bad };
			const problem = checkPlacement(state.base, role, p);
			if (problem) return { ok: false, error: "invalid", problem };
			if (!state.snap) return { ok: false, error: state.pcError ?? "no-path" };
			if (isDeepStrictEqual(placementOf(state.base, role), p)) {
				const gone = stale(state);
				if (gone) return { ok: false, error: gone };
				deps.sessions.release(role);
				deps.invalidate();
				return { ok: true, unchanged: true };
			}
			const shipped = deps.shipped();
			if (!shipped.ok) return { ok: false, error: "table" };
			const res = savePersonal(
				state.snap,
				(json) => withPlacement(json, role, p),
				(parsed, original) => {
					const merged = routable(shipped.table, parsed);
					return merged !== undefined && isDeepStrictEqual(placementOf(merged, role), p) && isDeepStrictEqual(restWithout(parsed, role), restWithout(original, role));
				},
			);
			if (!res.ok) return res;
			deps.sessions.release(role);
			changed();
			return { ok: true };
		},
		releaseSession(state, role) {
			const bad = gate(state, role);
			if (bad) return { ok: false, error: bad };
			if (!deps.sessions.has(role)) return { ok: true, unchanged: true };
			const gone = state.snap && stale(state);
			if (gone) return { ok: false, error: gone };
			deps.sessions.release(role);
			deps.invalidate();
			return { ok: true };
		},
		restorePc(state, role) {
			const bad = gate(state, role);
			if (bad) return { ok: false, error: bad };
			if (!state.snap) return { ok: false, error: state.pcError ?? "no-path" };
			const inFile = hasPlacement(state.snap.json, role);
			if (!inFile) {
				const gone = stale(state);
				if (gone) return { ok: false, error: gone };
			}
			if (!inFile && !deps.sessions.has(role)) return { ok: true, unchanged: true };
			if (inFile) {
				const shipped = deps.shipped();
				if (!shipped.ok) return { ok: false, error: "table" };
				const res = savePersonal(
					state.snap,
					(json) => withoutPlacement(json, role),
					(parsed, original) => {
						const merged = routable(shipped.table, parsed);
						return (
							merged !== undefined &&
							!hasPlacement(parsed, role) &&
							isDeepStrictEqual(placementOf(merged, role), placementOf(shipped.table, role)) &&
							isDeepStrictEqual(restWithout(parsed, role), restWithout(original, role))
						);
					},
				);
				if (!res.ok) return res;
			}
			deps.sessions.release(role);
			changed();
			return { ok: true };
		},
	};
}
