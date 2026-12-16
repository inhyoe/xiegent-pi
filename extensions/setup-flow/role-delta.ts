/**
 * Role-model user delta builder and safe persistence (R6).
 * Pure delta calculation + safe atomic filesystem helpers with no pi runtime imports.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setupMessages, formatSetupMessage } from "./ui-copy.ts";
import { mergeOverlay } from "../shared/config-overlay.ts";
import type { RecommendResult } from "./recommend.ts";

const LEVELS = ["other", "hard"] as const;
const OMIT = Symbol("omit");
const USER_TABLE_FILENAME = "role-model-table.json";

const own = (obj: unknown, key: string): boolean =>
	typeof obj === "object" && obj !== null && Object.prototype.hasOwnProperty.call(obj, key);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function cloneRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) return {};
	const entries: [string, unknown][] = [];
	for (const key of Object.keys(value)) {
		entries.push([key, structuredClone(value[key])]);
	}
	return Object.fromEntries(entries);
}

/**
 * Moves only the first occurrence of `selectedId` to the front of `candidates`,
 * preserving all other elements and their relative order.
 */
export function proposeCandidateOrder(candidates: readonly string[], selectedId: string): string[] {
	const idx = candidates.indexOf(selectedId);
	if (idx === 0) return [...candidates];
	if (idx < 0) return [selectedId, ...candidates];
	return [selectedId, ...candidates.slice(0, idx), ...candidates.slice(idx + 1)];
}

function pruneEqualToBase(base: unknown, value: unknown): unknown | typeof OMIT {
	if (isRecord(base) && isRecord(value)) {
		const entries: [string, unknown][] = [];
		for (const key of Object.keys(value)) {
			if (!own(base, key)) {
				entries.push([key, structuredClone(value[key])]);
				continue;
			}
			const pruned = pruneEqualToBase(base[key], value[key]);
			if (pruned !== OMIT) {
				entries.push([key, pruned]);
			}
		}
		return entries.length === 0 ? OMIT : Object.fromEntries(entries);
	}
	if (isDeepStrictEqual(base, value)) {
		return OMIT;
	}
	return structuredClone(value);
}

function readBaseCandidates(
	base: Record<string, unknown>,
	role: string,
	level: "other" | "hard",
): readonly string[] | null {
	if (!own(base, "roles") || !isRecord(base.roles)) return null;
	if (!own(base.roles, role)) return null;
	const roleEntry = base.roles[role];
	if (!isRecord(roleEntry) || !own(roleEntry, level)) return null;
	const list = roleEntry[level];
	if (!Array.isArray(list)) return null;
	for (const item of list) {
		if (typeof item !== "string") return null;
	}
	return list;
}

/**
 * Builds the minimal user role-model delta over `base`:
 * - Updates only `roles.<role>.<other|hard>` where `recommendation` selected a candidate,
 *   moving only that id to the front of the shipped candidate array.
 * - Preserves all other user delta entries and leaves levels without a selection unchanged.
 * - Recursively removes keys equal to `base` (comparing arrays with order) and drops
 *   any object path that becomes empty.
 */
export function buildRoleModelDelta(
	base: Record<string, unknown>,
	currentDelta: Record<string, unknown> | null | undefined,
	recommendation: RecommendResult,
): Record<string, unknown> {
	const working = cloneRecord(currentDelta);

	if (recommendation.ok) {
		for (const row of recommendation.rows) {
			for (const level of LEVELS) {
				const selected = row[level].selected;
				if (selected === null) continue;
				const baseCandidates = readBaseCandidates(base, row.role, level);
				if (baseCandidates === null) continue;
				const proposed = proposeCandidateOrder(baseCandidates, selected.id);

				const rolesObj = own(working, "roles") && isRecord(working.roles) ? working.roles : {};
				const roleObj = own(rolesObj, row.role) && isRecord(rolesObj[row.role]) ? rolesObj[row.role] : {};
				const nextRoleEntries: [string, unknown][] = Object.keys(roleObj as Record<string, unknown>)
					.filter((k) => k !== level)
					.map((k) => [k, (roleObj as Record<string, unknown>)[k]]);
				nextRoleEntries.push([level, proposed]);

				const nextRolesEntries: [string, unknown][] = Object.keys(rolesObj)
					.filter((k) => k !== row.role)
					.map((k) => [k, rolesObj[k]]);
				nextRolesEntries.push([row.role, Object.fromEntries(nextRoleEntries)]);

				working.roles = Object.fromEntries(nextRolesEntries);
			}
		}
	}

	const pruned = pruneEqualToBase(base, working);
	return pruned === OMIT || !isRecord(pruned) ? {} : pruned;
}

export interface DeltaChangeEntry {
	path: string;
	kind: "added" | "updated" | "removed";
}

export interface RoleDeltaPlan {
	nextDelta: Record<string, unknown>;
	hasChanges: boolean;
	isEmpty: boolean;
	changes: DeltaChangeEntry[];
	changedPaths: string[];
	overwrittenKeys: string[];
}

function collectDeltaChanges(
	prev: unknown,
	next: unknown,
	prefix: readonly string[],
	out: DeltaChangeEntry[],
): void {
	if (isRecord(prev) && isRecord(next)) {
		const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
		for (const key of keys) {
			const hasPrev = own(prev, key);
			const hasNext = own(next, key);
			const nextPrefix = [...prefix, key];
			if (!hasPrev && hasNext) {
				if (isRecord(next[key])) {
					collectDeltaChanges({}, next[key], nextPrefix, out);
				} else {
					out.push({ path: nextPrefix.join("."), kind: "added" });
				}
			} else if (hasPrev && !hasNext) {
				if (isRecord(prev[key])) {
					collectDeltaChanges(prev[key], {}, nextPrefix, out);
				} else {
					out.push({ path: nextPrefix.join("."), kind: "removed" });
				}
			} else {
				collectDeltaChanges(prev[key], next[key], nextPrefix, out);
			}
		}
		return;
	}

	if (!isDeepStrictEqual(prev, next) && prefix.length > 0) {
		out.push({ path: prefix.join("."), kind: "updated" });
	}
}

function readRoleLevelValue(delta: Record<string, unknown>, role: string, level: "other" | "hard"): unknown {
	if (!own(delta, "roles") || !isRecord(delta.roles)) return undefined;
	if (!own(delta.roles, role)) return undefined;
	const roleObj = delta.roles[role];
	if (!isRecord(roleObj) || !own(roleObj, level)) return undefined;
	return roleObj[level];
}

export function planRoleModelDelta(
	base: Record<string, unknown>,
	currentDelta: Record<string, unknown>,
	recommendation: RecommendResult,
): RoleDeltaPlan {
	const nextDelta = buildRoleModelDelta(base, currentDelta, recommendation);
	const hasChanges = !isDeepStrictEqual(currentDelta, nextDelta);
	const isEmpty = Object.keys(nextDelta).length === 0;
	const changes: DeltaChangeEntry[] = [];
	if (hasChanges) {
		collectDeltaChanges(currentDelta, nextDelta, [], changes);
	}
	const overwrittenKeys: string[] = [];
	if (recommendation.ok) {
		for (const row of recommendation.rows) {
			for (const level of LEVELS) {
				if (row[level].selected === null) continue;
				const prevVal = readRoleLevelValue(currentDelta, row.role, level);
				if (!Array.isArray(prevVal)) continue;
				const nextVal = readRoleLevelValue(nextDelta, row.role, level);
				if (!isDeepStrictEqual(prevVal, nextVal)) {
					overwrittenKeys.push(`roles.${row.role}.${level}`);
				}
			}
		}
	}

	return {
		nextDelta,
		hasChanges,
		isEmpty,
		changes,
		changedPaths: changes.map((c) => c.path),
		overwrittenKeys,
	};
}

function escapePreviewCell(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/\r\n/g, "\\n")
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

/**
 * Renders the confirmation preview showing changed key paths and overwritten user arrays.
 * Never includes filesystem paths, permissions, or file identifiers.
 */
export function renderRoleDeltaPreview(plan: RoleDeltaPlan, existed: boolean, language: "ko" | "en" = "ko"): string {
	const copy = setupMessages[language];
	const lines: string[] = [];
	lines.push(copy.DELTA_KEYS);
	for (const change of plan.changes) {
		const label = change.kind === "added" ? copy.DELTA_ADDED : change.kind === "removed" ? copy.DELTA_REMOVED : copy.DELTA_CHANGED;
		lines.push(`- ${escapePreviewCell(change.path)} (${label})`);
	}
	if (plan.overwrittenKeys.length > 0) {
		lines.push(
			formatSetupMessage(copy.DELTA_OVERWRITE, { keys: plan.overwrittenKeys.map((k) => escapePreviewCell(k)).join(", ") }),
		);
	}
	if (plan.isEmpty && existed) {
		lines.push(copy.DELTA_REMOVE);
	}
	return lines.join("\n");
}

export interface ResolveAgentDirOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	homedir?: string;
}

/** Settings, role overrides and language must use the same profile even with an injected environment. */
export function resolveSetupAgentDir(opts: ResolveAgentDirOptions = {}): string {
	const env = opts.env ?? process.env;
	const home = opts.homedir ?? os.homedir();
	return opts.agentDir ?? (env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent"));
}

export function resolveUserRoleTablePath(opts: ResolveAgentDirOptions = {}): string {
	return path.join(resolveSetupAgentDir(opts), USER_TABLE_FILENAME);
}

export interface UserTableSnapshot {
	existed: boolean;
	sha256?: string;
	size?: bigint;
	mtimeNs?: bigint;
	ino?: bigint;
	dev?: bigint;
}

export type InspectUserRoleTableReason =
	| "symlink"
	| "not-file"
	| "invalid-json"
	| "invalid-shape"
	| "read-error";

export type InspectUserRoleTableResult =
	| {
			ok: true;
			existed: boolean;
			delta: Record<string, unknown>;
			snapshot: UserTableSnapshot;
	  }
	| {
			ok: false;
			reason: InspectUserRoleTableReason;
	  };

function errCode(err: unknown): string | undefined {
	if (typeof err === "object" && err !== null && "code" in err) {
		const code = (err as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function sha256Hex(buf: Buffer): string {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

const OPEN_READ_NO_FOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const OPEN_CREATE_EXCL_NO_FOLLOW =
	fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

type ReadRegularResult =
	| { ok: true; buffer: Buffer; stat: fs.BigIntStats }
	| { ok: false; reason: "symlink" | "not-file" | "read-error" | "not-found" };

function readRegularFileNoFollow(filePath: string): ReadRegularResult {
	let lstat: fs.BigIntStats;
	try {
		lstat = fs.lstatSync(filePath, { bigint: true });
	} catch (e) {
		return errCode(e) === "ENOENT" ? { ok: false, reason: "not-found" } : { ok: false, reason: "read-error" };
	}

	if (lstat.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!lstat.isFile()) return { ok: false, reason: "not-file" };

	let fd: number;
	try {
		fd = fs.openSync(filePath, OPEN_READ_NO_FOLLOW);
	} catch (e) {
		const code = errCode(e);
		if (code === "ENOENT") return { ok: false, reason: "not-found" };
		if (code === "ELOOP") return { ok: false, reason: "symlink" };
		return { ok: false, reason: "read-error" };
	}

	try {
		const fstat = fs.fstatSync(fd, { bigint: true });
		if (!fstat.isFile()) return { ok: false, reason: "not-file" };
		if (lstat.ino !== 0n && fstat.ino !== 0n && (lstat.ino !== fstat.ino || lstat.dev !== fstat.dev)) {
			return { ok: false, reason: "read-error" };
		}
		const buffer = fs.readFileSync(fd);
		return { ok: true, buffer, stat: fstat };
	} catch {
		return { ok: false, reason: "read-error" };
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore close error
		}
	}
}

function inspectParentDir(
	filePath: string,
): { ok: true; exists: boolean } | { ok: false; reason: "symlink" | "not-file" | "read-error" } {
	const dir = path.dirname(filePath);
	let st: fs.Stats;
	try {
		st = fs.lstatSync(dir);
	} catch (e) {
		return errCode(e) === "ENOENT" ? { ok: true, exists: false } : { ok: false, reason: "read-error" };
	}
	if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!st.isDirectory()) return { ok: false, reason: "not-file" };
	return { ok: true, exists: true };
}

/**
 * Safely inspects an existing user role-model table without following symlinks.
 * Allows either a missing file or a regular JSON object file whose merge over `shippedTable`
 * yields version 1 with `models` and `roles` objects.
 */
export function inspectUserRoleTable(
	filePath: string,
	shippedTable: Record<string, unknown>,
): InspectUserRoleTableResult {
	const parent = inspectParentDir(filePath);
	if (!parent.ok) return parent;
	if (!parent.exists) {
		return { ok: true, existed: false, delta: {}, snapshot: { existed: false } };
	}

	const read = readRegularFileNoFollow(filePath);
	if (!read.ok) {
		if (read.reason === "not-found") {
			return { ok: true, existed: false, delta: {}, snapshot: { existed: false } };
		}
		return { ok: false, reason: read.reason };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(read.buffer.toString("utf8"));
	} catch {
		return { ok: false, reason: "invalid-json" };
	}

	if (!isRecord(parsed)) {
		return { ok: false, reason: "invalid-shape" };
	}

	const merged = mergeOverlay(shippedTable, parsed).value;
	if (!isRecord(merged) || merged.version !== 1 || !isRecord(merged.models) || !isRecord(merged.roles)) {
		return { ok: false, reason: "invalid-shape" };
	}

	return {
		ok: true,
		existed: true,
		delta: parsed,
		snapshot: {
			existed: true,
			sha256: sha256Hex(read.buffer),
			size: read.stat.size,
			mtimeNs: read.stat.mtimeNs,
			ino: read.stat.ino,
			dev: read.stat.dev,
		},
	};
}

function verifySnapshotUnchanged(filePath: string, snapshot: UserTableSnapshot): boolean {
	const parent = inspectParentDir(filePath);
	if (!parent.ok) return false;

	if (!snapshot.existed) {
		if (!parent.exists) return true;
		try {
			fs.lstatSync(filePath);
			// Any entry now exists where none existed before.
			return false;
		} catch (e) {
			return errCode(e) === "ENOENT";
		}
	}

	if (!parent.exists) return false;
	const read = readRegularFileNoFollow(filePath);
	if (!read.ok) return false;

	if (read.stat.size !== snapshot.size || read.stat.mtimeNs !== snapshot.mtimeNs) {
		return false;
	}
	if (
		snapshot.ino !== undefined &&
		snapshot.dev !== undefined &&
		snapshot.ino !== 0n &&
		read.stat.ino !== 0n &&
		(read.stat.ino !== snapshot.ino || read.stat.dev !== snapshot.dev)
	) {
		return false;
	}
	return sha256Hex(read.buffer) === snapshot.sha256;
}

export interface SaveRoleDeltaFsOps {
	renameSync?: (from: string, to: string) => void;
	unlinkSync?: (target: string) => void;
	writeExclusive?: (target: string, text: string) => void;
}

export type SaveRoleDeltaResult =
	| { ok: true; action: "created" | "updated" | "removed" | "unchanged" }
	| { ok: false; reason: "changed" | "write-error" };

function defaultWriteExclusive(target: string, text: string): void {
	const fd = fs.openSync(target, OPEN_CREATE_EXCL_NO_FOLLOW, 0o600);
	try {
		fs.writeFileSync(fd, text, "utf8");
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Persists the approved role-model delta safely:
 * - Verifies target file/type/content has not changed since `snapshot`.
 * - Empty delta removes only the existing user role table.
 * - New file is created exclusively (`O_CREAT | O_EXCL`).
 * - Existing file is atomically replaced via a same-directory temporary file + `renameSync`.
 */
export function saveRoleModelDelta(
	filePath: string,
	nextDelta: Record<string, unknown>,
	snapshot: UserTableSnapshot,
	fsOps: SaveRoleDeltaFsOps = {},
): SaveRoleDeltaResult {
	if (!verifySnapshotUnchanged(filePath, snapshot)) {
		return { ok: false, reason: "changed" };
	}

	const writeExclusive = fsOps.writeExclusive ?? defaultWriteExclusive;
	const renameSync = fsOps.renameSync ?? ((from, to) => fs.renameSync(from, to));
	const unlinkSync = fsOps.unlinkSync ?? ((target) => fs.unlinkSync(target));

	const isEmpty = Object.keys(nextDelta).length === 0;

	if (isEmpty) {
		if (!snapshot.existed) {
			return { ok: true, action: "unchanged" };
		}
		try {
			unlinkSync(filePath);
			return { ok: true, action: "removed" };
		} catch (e) {
			return errCode(e) === "ENOENT"
				? { ok: false, reason: "changed" }
				: { ok: false, reason: "write-error" };
		}
	}

	const text = `${JSON.stringify(nextDelta, null, 2)}\n`;
	const dir = path.dirname(filePath);

	if (!snapshot.existed) {
		try {
			fs.mkdirSync(dir, { recursive: true });
		} catch {
			return { ok: false, reason: "write-error" };
		}
		const parentAfter = inspectParentDir(filePath);
		if (!parentAfter.ok || !parentAfter.exists) {
			return { ok: false, reason: "changed" };
		}
		try {
			writeExclusive(filePath, text);
			return { ok: true, action: "created" };
		} catch (e) {
			const code = errCode(e);
			if (code === "EEXIST" || code === "ELOOP") {
				return { ok: false, reason: "changed" };
			}
			return { ok: false, reason: "write-error" };
		}
	}

	const tmpPath = path.join(
		dir,
		`.${USER_TABLE_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
	);
	let tmpCreated = false;
	try {
		writeExclusive(tmpPath, text);
		tmpCreated = true;

		if (!verifySnapshotUnchanged(filePath, snapshot)) {
			return { ok: false, reason: "changed" };
		}

		renameSync(tmpPath, filePath);
		tmpCreated = false;
		return { ok: true, action: "updated" };
	} catch {
		return { ok: false, reason: "write-error" };
	} finally {
		if (tmpCreated) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// ignore temp cleanup failure
			}
		}
	}
}
