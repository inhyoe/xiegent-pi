/**
 * Optional skills and Telegram bundle selection checklist and settings.json
 * persistence for the final step of `/skill:xiegent-setup` (R2).
 *
 * Pure merge helpers + injectable atomic filesystem IO + `ctx.ui.custom` checklist.
 * No pi runtime imports so tests run directly under Node.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { getUiLanguage, type UiLanguage } from "../shared/ui-language.ts";
import { resolveSetupAgentDir } from "./role-delta.ts";
import { setupMessages } from "./ui-copy.ts";
import { taskDepth } from "../shared/task-env.ts";

export const OPTIONAL_CHECKLIST_TITLE = setupMessages.ko.OPT_OPTIONAL_CHECKLIST_TITLE;
export const TELEGRAM_NPM_PACKAGE_SOURCE = "npm:@llblab/pi-telegram" as const;
export const TELEGRAM_LOCAL_EXTENSION_REL_DIR = "extensions/telegram-skill-menu" as const;
export const TELEGRAM_LOCAL_EXTENSION_FILTER = "+telegram-skill-menu.ts" as const;

export const OPTIONAL_SKILL_IDS = [
	"security-review",
	"investigate-first",
	"improve-codebase-architecture",
	"ui-design/frontend-design",
	"ui-design/better-interface",
	"ui-design/emil-design-eng",
	"ui-design/impeccable",
	"colab-gpu",
	"device-qa",
] as const;

export type OptionalSkillId = (typeof OPTIONAL_SKILL_IDS)[number];
export type OptionalItemId = OptionalSkillId | "telegram";

export interface OptionalItemDefinition {
	readonly id: OptionalItemId;
	readonly kind: "skill" | "telegram";
	readonly label: string;
	readonly description: string;
	readonly skillRelPath?: OptionalSkillId;
}

export const OPTIONAL_ITEMS: readonly OptionalItemDefinition[] = [
	{
		id: "security-review",
		kind: "skill",
		label: "security-review",
		description: setupMessages.ko["item.security-review"],
		skillRelPath: "security-review",
	},
	{
		id: "investigate-first",
		kind: "skill",
		label: "investigate-first",
		description: setupMessages.ko["item.investigate-first"],
		skillRelPath: "investigate-first",
	},
	{
		id: "improve-codebase-architecture",
		kind: "skill",
		label: "improve-codebase-architecture",
		description: setupMessages.ko["item.improve-codebase-architecture"],
		skillRelPath: "improve-codebase-architecture",
	},
	{
		id: "ui-design/frontend-design",
		kind: "skill",
		label: "ui-design/frontend-design",
		description: setupMessages.ko["item.ui-design/frontend-design"],
		skillRelPath: "ui-design/frontend-design",
	},
	{
		id: "ui-design/better-interface",
		kind: "skill",
		label: "ui-design/better-interface",
		description: setupMessages.ko["item.ui-design/better-interface"],
		skillRelPath: "ui-design/better-interface",
	},
	{
		id: "ui-design/emil-design-eng",
		kind: "skill",
		label: "ui-design/emil-design-eng",
		description: setupMessages.ko["item.ui-design/emil-design-eng"],
		skillRelPath: "ui-design/emil-design-eng",
	},
	{
		id: "ui-design/impeccable",
		kind: "skill",
		label: "ui-design/impeccable",
		description: setupMessages.ko["item.ui-design/impeccable"],
		skillRelPath: "ui-design/impeccable",
	},
	{
		id: "colab-gpu",
		kind: "skill",
		label: "colab-gpu",
		description: setupMessages.ko["item.colab-gpu"],
		skillRelPath: "colab-gpu",
	},
	{
		id: "device-qa",
		kind: "skill",
		label: "device-qa",
		description: setupMessages.ko["item.device-qa"],
		skillRelPath: "device-qa",
	},
	{
		id: "telegram",
		kind: "telegram",
		label: setupMessages.ko.TELEGRAM,
		description: setupMessages.ko["item.telegram"],
	},
] as const;

export interface ManagedLocalTelegramPackage {
	source: string;
	extensions: [typeof TELEGRAM_LOCAL_EXTENSION_FILTER];
}

export interface ManagedNpmTelegramPackage {
	source: typeof TELEGRAM_NPM_PACKAGE_SOURCE;
	skills: [];
	prompts: [];
	themes: [];
}

export interface OptionalMergeOptions {
	installRoot?: string;
	agentDir?: string;
	homedir?: string;
}

export type OptionalValidationError = "invalid-settings-shape" | "invalid-skills" | "invalid-packages";

export type ApplyOptionalSelectionResult =
	| {
			ok: true;
			nextSettings: Record<string, unknown>;
			changed: boolean;
			selectedIds: OptionalItemId[];
	  }
	| {
			ok: false;
			reason: OptionalValidationError;
	  };

const DEFAULT_INSTALL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const own = (obj: unknown, key: string): boolean =>
	typeof obj === "object" && obj !== null && Object.prototype.hasOwnProperty.call(obj, key);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function isWindowsDrivePath(p: string): boolean {
	return /^[A-Za-z]:[\\/]/.test(p);
}

function isUncPath(p: string): boolean {
	return p.startsWith("\\\\") || p.startsWith("//");
}

function normalizePosixAbsolute(raw: string): string {
	if (isUncPath(raw)) {
		const rest = raw.replace(/^[\\/]+/, "").replace(/\\/g, "/");
		const norm = path.posix.normalize(`/${rest}`).replace(/\/+$/, "");
		return `/${norm}`;
	}
	if (isWindowsDrivePath(raw)) {
		const drive = raw.slice(0, 2);
		const rest = raw.slice(2).replace(/\\/g, "/");
		const norm = path.posix.normalize(rest.startsWith("/") ? rest : `/${rest}`);
		const trimmed = norm.length > 1 ? norm.replace(/\/+$/, "") : norm;
		return `${drive}${trimmed}`;
	}
	const slashed = raw.replace(/\\/g, "/");
	if (slashed.startsWith("/")) {
		const norm = path.posix.normalize(slashed);
		return norm.length > 1 ? norm.replace(/\/+$/, "") : norm;
	}
	const resolved = path.resolve(raw);
	return normalizePosixAbsolute(resolved);
}

function joinPosixAbsolute(baseAbs: string, rel: string): string {
	const relSlashed = rel.replace(/\\/g, "/");
	if (isUncPath(baseAbs)) {
		const rest = baseAbs.replace(/^\/+/, "");
		const joined = path.posix.normalize(`/${rest}/${relSlashed}`).replace(/\/+$/, "");
		return `/${joined}`;
	}
	if (isWindowsDrivePath(baseAbs)) {
		const drive = baseAbs.slice(0, 2);
		const baseRest = baseAbs.slice(2);
		const joined = path.posix.normalize(`${baseRest}/${relSlashed}`);
		const trimmed = joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
		return `${drive}${trimmed}`;
	}
	const joined = path.posix.normalize(`${baseAbs}/${relSlashed}`);
	return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
}

function extractPackageSource(entry: unknown): string | null {
	if (typeof entry === "string") {
		const trimmed = entry.trim();
		return trimmed.length > 0 ? trimmed : null;
	}
	if (isRecord(entry) && typeof entry.source === "string") {
		const trimmed = entry.source.trim();
		return trimmed.length > 0 ? trimmed : null;
	}
	return null;
}

function extractNpmPackageName(source: string): string | null {
	if (!source.startsWith("npm:")) return null;
	const spec = source.slice(4).trim();
	if (!spec) return null;
	if (spec.startsWith("@")) {
		const slashIdx = spec.indexOf("/");
		if (slashIdx < 0) return null;
		const atIdx = spec.indexOf("@", slashIdx + 1);
		return atIdx === -1 ? spec : spec.slice(0, atIdx);
	}
	const atIdx = spec.indexOf("@");
	return atIdx === -1 ? spec : spec.slice(0, atIdx);
}

function isRemotePackageSource(source: string): boolean {
	return /^(?:npm:|git:|https?:\/\/|ssh:\/\/|git@)/i.test(source);
}

function resolveLocalPackageSource(source: string, agentDir: string, homedir: string): string | null {
	if (isRemotePackageSource(source)) return null;
	if (source === "~") return normalizePosixAbsolute(homedir);
	if (source.startsWith("~/") || source.startsWith("~\\")) {
		return joinPosixAbsolute(normalizePosixAbsolute(homedir), source.slice(2));
	}
	if (isWindowsDrivePath(source) || isUncPath(source) || source.startsWith("/")) {
		return normalizePosixAbsolute(source);
	}
	return joinPosixAbsolute(normalizePosixAbsolute(agentDir), source);
}

function isSameLocalPath(a: string, b: string): boolean {
	if (isWindowsDrivePath(a) && isWindowsDrivePath(b)) {
		return a.toLowerCase() === b.toLowerCase();
	}
	return a === b;
}

function hasEquivalentNpmSource(packages: readonly unknown[], targetSource: string): boolean {
	const targetName = extractNpmPackageName(targetSource);
	if (!targetName) return false;
	return packages.some((entry) => {
		const src = extractPackageSource(entry);
		if (!src) return false;
		return extractNpmPackageName(src) === targetName;
	});
}

function hasEquivalentLocalSource(
	packages: readonly unknown[],
	targetAbsSource: string,
	agentDir: string,
	homedir: string,
): boolean {
	const normalizedTarget = normalizePosixAbsolute(targetAbsSource);
	return packages.some((entry) => {
		const src = extractPackageSource(entry);
		if (!src) return false;
		const resolved = resolveLocalPackageSource(src, agentDir, homedir);
		return resolved !== null && isSameLocalPath(resolved, normalizedTarget);
	});
}

export function resolveDefaultInstallRoot(): string {
	return normalizePosixAbsolute(DEFAULT_INSTALL_ROOT);
}

/**
 * A plain path: pi loads a skill from a plain settings entry, while a `+` entry only re-enables a path that
 * a plain entry or auto-discovery already found, so `+<root>/skills/<name>/SKILL.md` alone loads nothing.
 */
export function buildManagedSkillEntry(installRoot: string, skillRelPath: string): string {
	const root = normalizePosixAbsolute(installRoot);
	const rel = skillRelPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	return `${root}/skills/${rel}/SKILL.md`;
}

/** The `+` form older setups wrote: it still counts as selected and is replaced by the plain path on apply. */
function legacyManagedSkillEntry(installRoot: string, skillRelPath: string): string {
	return `+${buildManagedSkillEntry(installRoot, skillRelPath)}`;
}

export function buildManagedTelegramEntries(
	installRoot: string,
): readonly [ManagedLocalTelegramPackage, ManagedNpmTelegramPackage] {
	const root = normalizePosixAbsolute(installRoot);
	return [
		{
			source: `${root}/${TELEGRAM_LOCAL_EXTENSION_REL_DIR}`,
			extensions: [TELEGRAM_LOCAL_EXTENSION_FILTER],
		},
		{
			source: TELEGRAM_NPM_PACKAGE_SOURCE,
			skills: [],
			prompts: [],
			themes: [],
		},
	] as const;
}

function validateSettingsArrays(settings: unknown): OptionalValidationError | null {
	if (!isRecord(settings)) return "invalid-settings-shape";
	if (own(settings, "skills") && settings.skills !== undefined) {
		if (!Array.isArray(settings.skills) || !settings.skills.every((v) => typeof v === "string")) {
			return "invalid-skills";
		}
	}
	if (own(settings, "packages") && settings.packages !== undefined) {
		if (!Array.isArray(settings.packages)) {
			return "invalid-packages";
		}
	}
	return null;
}

function getManagedItemIdsInOrder(selectedSet: ReadonlySet<OptionalItemId>): OptionalItemId[] {
	return OPTIONAL_ITEMS.filter((item) => selectedSet.has(item.id)).map((item) => item.id);
}

export function readManagedOptionalSelection(
	settings: Record<string, unknown>,
	opts: OptionalMergeOptions = {},
): OptionalItemId[] {
	if (validateSettingsArrays(settings) !== null) return [];
	const installRoot = normalizePosixAbsolute(opts.installRoot ?? DEFAULT_INSTALL_ROOT);
	const skills = Array.isArray(settings.skills) ? (settings.skills as string[]) : [];
	const packages = Array.isArray(settings.packages) ? settings.packages : [];
	const [managedLocalTg, managedNpmTg] = buildManagedTelegramEntries(installRoot);

	const selected: OptionalItemId[] = [];
	for (const item of OPTIONAL_ITEMS) {
		if (item.kind === "skill" && item.skillRelPath) {
			const entry = buildManagedSkillEntry(installRoot, item.skillRelPath);
			if (skills.includes(entry) || skills.includes(legacyManagedSkillEntry(installRoot, item.skillRelPath))) {
				selected.push(item.id);
			}
		} else if (item.kind === "telegram") {
			const hasManagedTg = packages.some(
				(pkg) => isDeepStrictEqual(pkg, managedLocalTg) || isDeepStrictEqual(pkg, managedNpmTg),
			);
			if (hasManagedTg) {
				selected.push("telegram");
			}
		}
	}
	return selected;
}

export function applyOptionalSelection(
	settings: Record<string, unknown>,
	selectedIds: readonly OptionalItemId[],
	opts: OptionalMergeOptions = {},
): ApplyOptionalSelectionResult {
	const validationError = validateSettingsArrays(settings);
	if (validationError !== null) {
		return { ok: false, reason: validationError };
	}

	const installRoot = normalizePosixAbsolute(opts.installRoot ?? DEFAULT_INSTALL_ROOT);
	const selectedSet = new Set<OptionalItemId>(selectedIds);
	const orderedSelection = getManagedItemIdsInOrder(selectedSet);

	const nextSettings: Record<string, unknown> = structuredClone(settings);

	// 1. Skills
	const hadSkillsKey = own(settings, "skills") && settings.skills !== undefined;
	const prevSkills = hadSkillsKey ? [...(settings.skills as string[])] : [];
	// Plain and legacy `+` entries of each optional skill, mapped to the plain entry.
	const managedSkillEntries = new Map<string, { skillId: OptionalSkillId; plain: string }>();
	for (const skillId of OPTIONAL_SKILL_IDS) {
		const plain = buildManagedSkillEntry(installRoot, skillId);
		managedSkillEntries.set(plain, { skillId, plain });
		managedSkillEntries.set(legacyManagedSkillEntry(installRoot, skillId), { skillId, plain });
	}

	// A wanted skill keeps its place (a legacy `+` entry becomes the plain path), an unwanted one is dropped,
	// and every other entry stays as it is.
	const nextSkills: string[] = [];
	for (const entry of prevSkills) {
		const managed = managedSkillEntries.get(entry);
		if (managed === undefined) nextSkills.push(entry);
		else if (selectedSet.has(managed.skillId) && !nextSkills.includes(managed.plain)) nextSkills.push(managed.plain);
	}
	for (const skillId of OPTIONAL_SKILL_IDS) {
		if (!selectedSet.has(skillId)) continue;
		const entry = buildManagedSkillEntry(installRoot, skillId);
		if (!nextSkills.includes(entry)) nextSkills.push(entry);
	}

	if (!isDeepStrictEqual(nextSkills, prevSkills)) {
		if (nextSkills.length === 0) {
			delete nextSettings.skills;
		} else {
			nextSettings.skills = nextSkills;
		}
	}

	// 2. Packages (Telegram bundle)
	const hadPackagesKey = own(settings, "packages") && settings.packages !== undefined;
	const prevPackages = hadPackagesKey ? structuredClone(settings.packages as unknown[]) : [];
	const [managedLocalTg, managedNpmTg] = buildManagedTelegramEntries(installRoot);
	const homedir = opts.homedir ?? os.homedir();
	const agentDir = opts.agentDir ?? path.join(homedir, ".pi", "agent");
	const wantTelegram = selectedSet.has("telegram");

	let removedAnyPkg = false;
	let addedAnyPkg = false;
	const nextPackages: unknown[] = [];

	if (wantTelegram) {
		nextPackages.push(...prevPackages);
		if (!hasEquivalentLocalSource(nextPackages, managedLocalTg.source, agentDir, homedir)) {
			nextPackages.push(structuredClone(managedLocalTg));
			addedAnyPkg = true;
		}
		if (!hasEquivalentNpmSource(nextPackages, managedNpmTg.source)) {
			nextPackages.push(structuredClone(managedNpmTg));
			addedAnyPkg = true;
		}
	} else {
		for (const pkg of prevPackages) {
			if (isDeepStrictEqual(pkg, managedLocalTg) || isDeepStrictEqual(pkg, managedNpmTg)) {
				removedAnyPkg = true;
				continue;
			}
			nextPackages.push(pkg);
		}
	}

	if (addedAnyPkg || removedAnyPkg) {
		if (nextPackages.length === 0) {
			delete nextSettings.packages;
		} else {
			nextSettings.packages = nextPackages;
		}
	}

	const changed = !isDeepStrictEqual(settings, nextSettings);
	return {
		ok: true,
		nextSettings,
		changed,
		selectedIds: orderedSelection,
	};
}

const USER_SETTINGS_FILENAME = "settings.json";
const OPEN_READ_NO_FOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const OPEN_CREATE_EXCL_NO_FOLLOW =
	fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

export interface ResolveSettingsPathOptions {
	settingsPath?: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	homedir?: string;
}

export function resolveUserSettingsPath(opts: ResolveSettingsPathOptions = {}): string {
	if (opts.settingsPath) return opts.settingsPath;
	return path.join(resolveSetupAgentDir(opts), USER_SETTINGS_FILENAME);
}

export interface SettingsSnapshot {
	sha256: string;
	size: bigint;
	mtimeNs: bigint;
	ino: bigint;
	dev: bigint;
	mode: number;
}

export interface OptionalSettingsFsOps {
	lstatSync?: (target: string, options: { bigint: true }) => fs.BigIntStats;
	openSync?: (target: string, flags: number, mode?: number) => number;
	fstatSync?: (fd: number, options: { bigint: true }) => fs.BigIntStats;
	readFileSync?: (fd: number) => Buffer;
	closeSync?: (fd: number) => void;
	writeExclusive?: (target: string, text: string, mode?: number) => void;
	renameSync?: (from: string, to: string) => void;
	unlinkSync?: (target: string) => void;
}

export type InspectUserSettingsReason =
	| "missing"
	| "symlink"
	| "not-file"
	| "invalid-json"
	| "invalid-shape"
	| "invalid-skills"
	| "invalid-packages"
	| "read-error";

export type InspectUserSettingsResult =
	| {
			ok: true;
			settings: Record<string, unknown>;
			snapshot: SettingsSnapshot;
	  }
	| {
			ok: false;
			reason: InspectUserSettingsReason;
	  };

export type SaveUserSettingsResult =
	| { ok: true; action: "updated" }
	| { ok: false; reason: "changed" | "write-error" };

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

function inspectParentDir(
	filePath: string,
	lstatSyncFn: (target: string, options: { bigint: true }) => fs.BigIntStats,
): { ok: true } | { ok: false; reason: "missing" | "symlink" | "not-file" | "read-error" } {
	const dir = path.dirname(filePath);
	let st: fs.BigIntStats;
	try {
		st = lstatSyncFn(dir, { bigint: true });
	} catch (e) {
		return errCode(e) === "ENOENT" ? { ok: false, reason: "missing" } : { ok: false, reason: "read-error" };
	}
	if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!st.isDirectory()) return { ok: false, reason: "not-file" };
	return { ok: true };
}

type ReadRegularResult =
	| { ok: true; buffer: Buffer; stat: fs.BigIntStats }
	| { ok: false; reason: "missing" | "symlink" | "not-file" | "read-error" };

function readRegularFileNoFollow(filePath: string, fsOps: OptionalSettingsFsOps = {}): ReadRegularResult {
	const lstatSyncFn = fsOps.lstatSync ?? ((target, options) => fs.lstatSync(target, options));
	const openSyncFn = fsOps.openSync ?? ((target, flags, mode) => fs.openSync(target, flags, mode));
	const fstatSyncFn = fsOps.fstatSync ?? ((fd, options) => fs.fstatSync(fd, options));
	const readFileSyncFn = fsOps.readFileSync ?? ((fd) => fs.readFileSync(fd));
	const closeSyncFn = fsOps.closeSync ?? ((fd) => fs.closeSync(fd));

	const parent = inspectParentDir(filePath, lstatSyncFn);
	if (!parent.ok) return parent;

	let lstat: fs.BigIntStats;
	try {
		lstat = lstatSyncFn(filePath, { bigint: true });
	} catch (e) {
		return errCode(e) === "ENOENT" ? { ok: false, reason: "missing" } : { ok: false, reason: "read-error" };
	}

	if (lstat.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!lstat.isFile()) return { ok: false, reason: "not-file" };

	let fd: number;
	try {
		fd = openSyncFn(filePath, OPEN_READ_NO_FOLLOW);
	} catch (e) {
		const code = errCode(e);
		if (code === "ENOENT") return { ok: false, reason: "missing" };
		if (code === "ELOOP") return { ok: false, reason: "symlink" };
		return { ok: false, reason: "read-error" };
	}

	try {
		const fstat = fstatSyncFn(fd, { bigint: true });
		if (!fstat.isFile()) return { ok: false, reason: "not-file" };
		if (lstat.ino !== 0n && fstat.ino !== 0n && (lstat.ino !== fstat.ino || lstat.dev !== fstat.dev)) {
			return { ok: false, reason: "read-error" };
		}
		const buffer = readFileSyncFn(fd);
		return { ok: true, buffer, stat: fstat };
	} catch {
		return { ok: false, reason: "read-error" };
	} finally {
		try {
			closeSyncFn(fd);
		} catch {
			// ignore close error
		}
	}
}

export function inspectUserSettings(
	filePath: string,
	fsOps: OptionalSettingsFsOps = {},
): InspectUserSettingsResult {
	const read = readRegularFileNoFollow(filePath, fsOps);
	if (!read.ok) {
		return { ok: false, reason: read.reason };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(read.buffer.toString("utf8"));
	} catch {
		return { ok: false, reason: "invalid-json" };
	}

	const validationError = validateSettingsArrays(parsed);
	if (validationError !== null) {
		return {
			ok: false,
			reason: validationError === "invalid-settings-shape" ? "invalid-shape" : validationError,
		};
	}

	return {
		ok: true,
		settings: parsed as Record<string, unknown>,
		snapshot: {
			sha256: sha256Hex(read.buffer),
			size: read.stat.size,
			mtimeNs: read.stat.mtimeNs,
			ino: read.stat.ino,
			dev: read.stat.dev,
			mode: Number(read.stat.mode & 0o777n),
		},
	};
}

function verifySnapshotUnchanged(
	filePath: string,
	snapshot: SettingsSnapshot,
	fsOps: OptionalSettingsFsOps = {},
): boolean {
	const read = readRegularFileNoFollow(filePath, fsOps);
	if (!read.ok) return false;
	if (read.stat.size !== snapshot.size || read.stat.mtimeNs !== snapshot.mtimeNs) {
		return false;
	}
	if (
		snapshot.ino !== 0n &&
		read.stat.ino !== 0n &&
		(read.stat.ino !== snapshot.ino || read.stat.dev !== snapshot.dev)
	) {
		return false;
	}
	return sha256Hex(read.buffer) === snapshot.sha256;
}

function defaultWriteExclusive(target: string, text: string, mode = 0o600): void {
	const fd = fs.openSync(target, OPEN_CREATE_EXCL_NO_FOLLOW, mode);
	try {
		fs.writeFileSync(fd, text, "utf8");
	} finally {
		fs.closeSync(fd);
	}
}

export function saveUserSettingsAtomic(
	filePath: string,
	nextSettings: Record<string, unknown>,
	snapshot: SettingsSnapshot,
	fsOps: OptionalSettingsFsOps = {},
): SaveUserSettingsResult {
	if (!verifySnapshotUnchanged(filePath, snapshot, fsOps)) {
		return { ok: false, reason: "changed" };
	}

	const writeExclusive = fsOps.writeExclusive ?? defaultWriteExclusive;
	const renameSync = fsOps.renameSync ?? ((from, to) => fs.renameSync(from, to));
	const unlinkSync = fsOps.unlinkSync ?? ((target) => fs.unlinkSync(target));

	const dir = path.dirname(filePath);
	const tmpPath = path.join(
		dir,
		`.${USER_SETTINGS_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
	);
	const text = `${JSON.stringify(nextSettings, null, 2)}\n`;
	const fileMode = snapshot.mode > 0 ? snapshot.mode : 0o600;

	let tmpCreated = false;
	try {
		writeExclusive(tmpPath, text, fileMode);
		tmpCreated = true;

		if (!verifySnapshotUnchanged(filePath, snapshot, fsOps)) {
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
				unlinkSync(tmpPath);
			} catch {
				// cleanup best effort
			}
		}
	}
}

export interface OptionalChecklistTuiLike {
	requestRender?: () => void;
}

export interface OptionalChecklistThemeLike {
	fg?: (color: string, text: string) => string;
}

export interface OptionalChecklistKeybindingsLike {
	matches?: (data: string, action: string) => boolean;
}

export interface OptionalChecklistPromptResult {
	confirmed: boolean;
	selectedIds: OptionalItemId[];
}

export interface OptionalChecklistComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
}

export interface OptionalChecklistComponentOptions {
	language?: UiLanguage;
	initialSelected: readonly OptionalItemId[];
	tui?: OptionalChecklistTuiLike;
	theme?: OptionalChecklistThemeLike;
	keybindings?: OptionalChecklistKeybindingsLike;
	done: (result: OptionalChecklistPromptResult) => void;
}

export interface OptionalChecklistUiLike {
	custom?: <T>(
		factory: (
			tui: OptionalChecklistTuiLike,
			theme: OptionalChecklistThemeLike,
			keybindings: OptionalChecklistKeybindingsLike,
			done: (result: T) => void,
		) => OptionalChecklistComponent,
	) => Promise<T> | T;
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

export interface OptionalChecklistContext {
	hasUI?: boolean;
	ui?: OptionalChecklistUiLike;
}

export interface RunOptionalChecklistOptions {
	installRoot?: string;
	agentDir?: string;
	settingsPath?: string;
	env?: NodeJS.ProcessEnv;
	homedir?: string;
	fsOps?: OptionalSettingsFsOps;
}

export type OptionalChecklistStatus =
	| "saved"
	| "unchanged"
	| "cancelled"
	| "invalid-settings"
	| "changed-during-prompt"
	| "write-error"
	| "non-interactive"
	| "child-session";

export interface RunOptionalChecklistOutcome {
	ok: boolean;
	saved: boolean;
	status: OptionalChecklistStatus;
	selectedIds?: OptionalItemId[];
	reason?: string;
	settingsPath?: string;
}

function formatSettingsInspectError(language: UiLanguage, reason: InspectUserSettingsReason | OptionalValidationError): string {
	switch (reason) {
		case "missing":
			return setupMessages[language].SETTINGS_MISSING;
		case "symlink":
			return setupMessages[language].SETTINGS_SYMLINK;
		case "not-file":
			return setupMessages[language].SETTINGS_NOT_FILE;
		case "invalid-json":
			return setupMessages[language].SETTINGS_JSON;
		case "invalid-packages":
			return setupMessages[language].SETTINGS_PACKAGES;
		case "invalid-skills":
			return setupMessages[language].SETTINGS_SKILLS;
		case "invalid-shape":
		case "invalid-settings-shape":
			return setupMessages[language].SETTINGS_SHAPE;
		default:
			return setupMessages[language].SETTINGS_READ;
	}
}

function charDisplayWidth(ch: string): number {
	const cp = ch.codePointAt(0) ?? 0;
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6)
	) {
		return 2;
	}
	return 1;
}

function wrapLine(text: string, maxWidth: number, indent: string): string[] {
	const limit = Math.max(16, Math.floor(maxWidth));
	const out: string[] = [];
	let current = "";
	let currentWidth = 0;

	for (const ch of text) {
		const w = charDisplayWidth(ch);
		if (currentWidth > 0 && currentWidth + w > limit) {
			out.push(current);
			current = indent + ch;
			currentWidth = indent.length + w;
		} else {
			current += ch;
			currentWidth += w;
		}
	}
	if (current.length > 0 || out.length === 0) {
		out.push(current);
	}
	return out;
}

function paint(theme: OptionalChecklistThemeLike | undefined, color: string, text: string): string {
	if (typeof theme?.fg !== "function") return text;
	try {
		return theme.fg(color, text);
	} catch {
		return text;
	}
}

function matchesAction(
	keybindings: OptionalChecklistKeybindingsLike | undefined,
	data: string,
	actions: readonly string[],
): boolean {
	if (typeof keybindings?.matches !== "function") return false;
	for (const action of actions) {
		try {
			if (keybindings.matches(data, action)) return true;
		} catch {
			// ignore broken stub
		}
	}
	return false;
}

export function createOptionalChecklistComponent(
	opts: OptionalChecklistComponentOptions,
): OptionalChecklistComponent {
	const copy = setupMessages[opts.language ?? getUiLanguage()];
	const selected = new Set<OptionalItemId>(opts.initialSelected);
	let cursor = 0;
	let finished = false;

	const finish = (result: OptionalChecklistPromptResult): void => {
		if (finished) return;
		finished = true;
		opts.done(result);
	};

	return {
		render(width: number): string[] {
			const safeWidth = Number.isFinite(width) && width > 0 ? width : 80;
			const lines: string[] = [];
			for (const line of wrapLine(copy.OPT_OPTIONAL_CHECKLIST_TITLE, safeWidth, "")) {
				lines.push(paint(opts.theme, "accent", line));
			}
			for (const line of wrapLine(copy.OPT_MSG_HINT, safeWidth, "")) {
				lines.push(paint(opts.theme, "dim", line));
			}
			lines.push("");

			for (let idx = 0; idx < OPTIONAL_ITEMS.length; idx += 1) {
				const item = OPTIONAL_ITEMS[idx]!;
				const pointer = idx === cursor ? ">" : " ";
				const mark = selected.has(item.id) ? "[x]" : "[ ]";
				const label = item.id === "telegram" ? copy.TELEGRAM : item.label;
				const raw = `${pointer} ${mark} ${label} — ${copy[`item.${item.id}`]}`;
				const wrapped = wrapLine(raw, safeWidth, "      ");
				for (const line of wrapped) {
					lines.push(idx === cursor ? paint(opts.theme, "accent", line) : line);
				}
			}

			return lines;
		},

		handleInput(data: string): void {
			if (finished) return;

			if (
				matchesAction(opts.keybindings, data, ["tui.select.cancel"]) ||
				data === "\x1b" ||
				data === "\x03" ||
				data === "\x1b[27u"
			) {
				finish({ confirmed: false, selectedIds: [] });
				return;
			}

			if (
				matchesAction(opts.keybindings, data, ["tui.select.up", "tui.editor.cursorUp"]) ||
				data === "\x1b[A" ||
				data === "\x1bOA"
			) {
				if (cursor > 0) {
					cursor -= 1;
					opts.tui?.requestRender?.();
				}
				return;
			}

			if (
				matchesAction(opts.keybindings, data, ["tui.select.down", "tui.editor.cursorDown"]) ||
				data === "\x1b[B" ||
				data === "\x1bOB"
			) {
				if (cursor < OPTIONAL_ITEMS.length - 1) {
					cursor += 1;
					opts.tui?.requestRender?.();
				}
				return;
			}

			if (data === " " || data === "\x1b[32u" || data === "\x1b[32;1u") {
				const current = OPTIONAL_ITEMS[cursor];
				if (current) {
					if (selected.has(current.id)) {
						selected.delete(current.id);
					} else {
						selected.add(current.id);
					}
					opts.tui?.requestRender?.();
				}
				return;
			}

			if (
				matchesAction(opts.keybindings, data, ["tui.select.confirm"]) ||
				data === "\r" ||
				data === "\n" ||
				data === "\x1b[13u" ||
				data === "\x1b[13;1u"
			) {
				finish({
					confirmed: true,
					selectedIds: getManagedItemIdsInOrder(selected),
				});
			}
		},

		invalidate(): void {},
	};
}

/**
 * Interactive checklist for optional skills (7) and the Telegram bundle (1)
 * shown once at the end of `/skill:xiegent-setup` (R2).
 */
export async function runOptionalChecklist(
	ctx: OptionalChecklistContext,
	opts: RunOptionalChecklistOptions = {},
): Promise<RunOptionalChecklistOutcome> {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1) {
		return { ok: true, saved: false, status: "child-session" };
	}

	if (ctx?.hasUI !== true || typeof ctx?.ui?.custom !== "function") {
		return { ok: true, saved: false, status: "non-interactive" };
	}

	const settingsPath = resolveUserSettingsPath({
		settingsPath: opts.settingsPath,
		agentDir: opts.agentDir,
		env,
		homedir: opts.homedir,
	});
	const agentDir = path.dirname(settingsPath);
	const language = getUiLanguage(resolveSetupAgentDir(opts));
	const copy = setupMessages[language];
	const homedir = opts.homedir ?? os.homedir();
	const installRoot = opts.installRoot ?? DEFAULT_INSTALL_ROOT;

	const inspected = inspectUserSettings(settingsPath, opts.fsOps);
	if (!inspected.ok) {
		ctx.ui.notify?.(formatSettingsInspectError(language, inspected.reason), "error");
		return {
			ok: false,
			saved: false,
			status: "invalid-settings",
			reason: inspected.reason,
			settingsPath,
		};
	}

	const initialSelected = readManagedOptionalSelection(inspected.settings, {
		installRoot,
		agentDir,
		homedir,
	});

	let promptResult: OptionalChecklistPromptResult | undefined;
	try {
		promptResult = await ctx.ui.custom<OptionalChecklistPromptResult>((tui, theme, keybindings, done) =>
			createOptionalChecklistComponent({
				language,
				initialSelected,
				tui,
				theme,
				keybindings,
				done,
			}),
		);
	} catch {
		promptResult = undefined;
	}

	if (!promptResult || promptResult.confirmed !== true) {
		return {
			ok: true,
			saved: false,
			status: "cancelled",
			settingsPath,
		};
	}

	const applied = applyOptionalSelection(inspected.settings, promptResult.selectedIds, {
		installRoot,
		agentDir,
		homedir,
	});
	if (!applied.ok) {
		ctx.ui.notify?.(formatSettingsInspectError(language, applied.reason), "error");
		return {
			ok: false,
			saved: false,
			status: "invalid-settings",
			reason: applied.reason,
			settingsPath,
		};
	}

	if (!applied.changed) {
		ctx.ui.notify?.(copy.OPT_MSG_UNCHANGED, "info");
		return {
			ok: true,
			saved: false,
			status: "unchanged",
			selectedIds: applied.selectedIds,
			settingsPath,
		};
	}

	const saved = saveUserSettingsAtomic(settingsPath, applied.nextSettings, inspected.snapshot, opts.fsOps);
	if (!saved.ok) {
		if (saved.reason === "changed") {
			ctx.ui.notify?.(copy.OPT_MSG_CHANGED_DURING_PROMPT, "error");
			return {
				ok: false,
				saved: false,
				status: "changed-during-prompt",
				reason: saved.reason,
				selectedIds: applied.selectedIds,
				settingsPath,
			};
		}
		ctx.ui.notify?.(copy.OPT_MSG_WRITE_ERROR, "error");
		return {
			ok: false,
			saved: false,
			status: "write-error",
			reason: saved.reason,
			selectedIds: applied.selectedIds,
			settingsPath,
		};
	}

	ctx.ui.notify?.(copy.OPT_MSG_SAVED, "info");
	return {
		ok: true,
		saved: true,
		status: "saved",
		selectedIds: applied.selectedIds,
		settingsPath,
	};
}
