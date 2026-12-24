/**
 * Portable environment version lock and 3-way per-item sync (R3, R2.4).
 * Pure logic + atomic local settings/state helpers; git commit/push and package
 * installation are injected so tests run without network or pi imports.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { CommitOverlayPath, EnvLocalState, PackageEntry } from "../../shared/portable-env.ts";
import { ENV_STATE_FILE, noteOnce, packageEntrySpec, packageId, readEnvLocalState, updateEnvLocalState } from "../../shared/portable-env.ts";
import type { ParsedSemver } from "../env-sync/sync.ts";
import { compareSemver, parseSemver } from "../env-sync/sync.ts";

const PI_BOLT_TXT_RE =
	/^Pi-Bolt\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s(]+)?)(?:\s*\(Pi\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)\))?/;

const STRICT_SEMVER_RE = /^v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ABBREV_SHA_RE = /^[0-9a-f]{7,39}$/i;
const GIT_REF_RE = /^[A-Za-z0-9._/@+-]+$/;

const MAX_LOCK_BYTES = 512 * 1024;
const MAX_LOCK_ITEMS = 200;
const DEFAULT_RELEASE_REPO = "opensec-git/Pi-Bolt";
const INVALID_SENTINEL = "<invalid version>";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const execFileAsync = promisify(execFile);

export interface EnvLockPiBolt {
	version: string;
	piCoreVersion?: string;
	releaseRepo?: string;
}

export interface EnvLockPackageEntry {
	version?: string;
	ref?: string;
	source?: "public" | "private";
}

export interface EnvLockFile {
	schemaVersion: 1;
	updatedAt?: string;
	updatedBy?: string;
	piBolt?: EnvLockPiBolt | null;
	packages?: Record<string, EnvLockPackageEntry>;
	piBoltPackages?: Record<string, string | null>;
}

export interface NoticeEntry {
	kind: string;
	message: string;
}

export interface PlanLockSyncOptions {
	local: LocalVersions;
	baseState: EnvLocalState;
	remoteLockText: string | undefined;
	runtime: "pi-bolt" | "pi";
	pullFailed?: boolean;
	updatedBy?: string;
	now?: () => string;
	/**
	 * Package ids this PC's effective manifest leaves out (overlay `-` entry, `when` not met). They are never
	 * published, applied or kept in the per-PC base, so the lock cannot bring back a package the owner removed
	 * or keep warning about one this OS skips.
	 */
	excludedIds?: ReadonlySet<string>;
}

export interface LockSyncPlan {
	wholeLockState?: "S7" | "S8";
	lockError?: string;
	decisions: {
		piBolt?: ItemDecision;
		packages: Record<string, ItemDecision>;
		piBoltPackages: Record<string, ItemDecision>;
	};
	apply: {
		piBoltUpdate?: { local: string; remote: string; releaseRepo: string };
		packages: Record<string, string>;
		piBoltPackages: Record<string, string | null>;
	};
	publish: {
		needed: boolean;
		nextLock?: EnvLockFile;
		nextLockText?: string;
		updatedItems: {
			piBolt?: string;
			packages: Record<string, string>;
			piBoltPackages: Record<string, string | null>;
		};
	};
	notices: string[];
	noticeEntries: NoticeEntry[];
	nextLastSeenVersions: NonNullable<EnvLocalState["lastSeenVersions"]>;
}

export type LockItemState = "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "S8";
export type LockItemKind = "piBolt" | "npm" | "git" | "piBoltPackage";

export interface DecideItemOptions {
	kind?: LockItemKind;
	nullIsValue?: boolean;
	baseExists?: boolean;
}

export interface ItemDecision {
	state: LockItemState;
	winner?: "local" | "remote" | "none";
	applyValue?: string | null;
	publishValue?: string | null;
	updateBase: boolean;
	nextBase?: string | null;
	conflict: boolean;
	reason?: string;
}

export interface ParsedPiBoltTxt {
	version: string;
	piCoreVersion: string | undefined;
}

export interface LocalVersions {
	piBolt: string | null;
	piCoreVersion?: string;
	packages: Record<string, string>;
	piBoltPackages: Record<string, string | null>;
}

export interface ResolvePiBoltTxtPathsOptions {
	env?: Record<string, string | undefined>;
	argv1?: string;
	execPath?: string;
	homedir?: string;
	platform?: string;
	arch?: string;
}

export interface ReadLocalVersionsOptions {
	agentDir: string;
	settings: Record<string, unknown> | null | undefined;
	piBoltTxtPaths: readonly string[];
	readFile?: (filePath: string) => string | undefined;
	gitShortHead?: (dir: string) => string | undefined | Promise<string | undefined>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasControlOrNul(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function hasUnsafePathSegments(parts: readonly string[]): boolean {
	return parts.some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes("\\") || hasControlOrNul(seg));
}

function defaultReadFile(filePath: string): string | undefined {
	try {
		return fs.readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

// The full SHA, not an abbreviated one: `pi install git:...@<ref>` runs `git fetch origin <ref>`,
// and GitHub refuses an abbreviated SHA there ("couldn't find remote ref").
async function defaultGitShortHead(dir: string): Promise<string | undefined> {
	try {
		if (!fs.statSync(dir).isDirectory()) return undefined;
		const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: 5000, windowsHide: true });
		const trimmed = stdout.trim();
		return trimmed === "" ? undefined : trimmed;
	} catch {
		return undefined;
	}
}

function safeReadFile(reader: (p: string) => string | undefined, filePath: string): string | undefined {
	try {
		const res = reader(filePath);
		return typeof res === "string" ? res : undefined;
	} catch {
		return undefined;
	}
}

async function safeGitShortHead(
	getter: (d: string) => string | undefined | Promise<string | undefined>,
	dir: string,
): Promise<string | undefined> {
	try {
		const res = await getter(dir);
		if (typeof res !== "string") return undefined;
		const trimmed = res.trim();
		return trimmed === "" ? undefined : trimmed;
	} catch {
		return undefined;
	}
}

export function parsePiBoltTxt(firstLine: string | null | undefined): ParsedPiBoltTxt | null {
	if (typeof firstLine !== "string" || firstLine === "") return null;
	const line = firstLine.split(/\r?\n/, 1)[0] ?? "";
	const match = PI_BOLT_TXT_RE.exec(line);
	if (!match) return null;
	return {
		version: match[1],
		piCoreVersion: match[2] ?? undefined,
	};
}

export function resolvePiBoltTxtPaths(opts: ResolvePiBoltTxtPathsOptions = {}): string[] {
	const env = opts.env ?? process.env;
	const argv1 = opts.argv1 ?? process.argv[1];
	const execPath = opts.execPath ?? process.execPath;
	const homedir = opts.homedir ?? os.homedir();
	const platform = opts.platform ?? process.platform;
	const arch = opts.arch ?? process.arch;

	const candidates: string[] = [];
	const envDir = env.PI_BOLT_DIR;
	if (typeof envDir === "string" && envDir.trim() !== "") {
		candidates.push(path.join(envDir.trim(), "pi-bolt.txt"));
	}
	if (typeof argv1 === "string" && argv1.startsWith("/$bunfs/") && typeof execPath === "string" && execPath !== "") {
		candidates.push(path.join(path.dirname(execPath), "pi-bolt.txt"));
	}
	candidates.push(path.join(homedir, ".pi-bolt", `pi-bolt-${platform}-${arch}`, "pi-bolt.txt"));

	const seen = new Set<string>();
	const unique: string[] = [];
	for (const p of candidates) {
		if (!seen.has(p)) {
			seen.add(p);
			unique.push(p);
		}
	}
	return unique;
}

function extractEntrySource(entry: unknown): string | null {
	if (typeof entry === "string") return entry;
	if (isRecord(entry) && typeof entry.source === "string") {
		return packageEntrySpec(entry as PackageEntry);
	}
	return null;
}

function splitPinnedSpec(rawSpec: string): {
	id: string;
	kind: "npm" | "git";
	targetName: string;
	pinned: string | undefined;
} | null {
	const trimmed = rawSpec.trim();
	const body = trimmed.startsWith("-") ? trimmed.slice(1) : trimmed;
	if (body.startsWith("npm:")) {
		const rest = body.slice(4);
		if (rest === "" || hasControlOrNul(rest)) return null;
		const at = rest.indexOf("@", rest.startsWith("@") ? 1 : 0);
		const pkgName = at === -1 ? rest : rest.slice(0, at);
		const pinned = at === -1 ? undefined : rest.slice(at + 1) || undefined;
		if (pkgName === "" || UNSAFE_KEYS.has(pkgName)) return null;
		const id = packageId(`npm:${pkgName}`);
		if (UNSAFE_KEYS.has(id)) return null;
		return { id, kind: "npm", targetName: pkgName, pinned };
	}
	if (body.startsWith("git:")) {
		const rest = body.slice(4);
		if (rest === "" || hasControlOrNul(rest)) return null;
		const slash = rest.indexOf("/");
		const at = rest.lastIndexOf("@");
		const hasRef = at > slash && slash >= 0;
		const repoPart = hasRef ? rest.slice(0, at) : rest;
		const pinned = hasRef ? rest.slice(at + 1) || undefined : undefined;
		if (repoPart === "") return null;
		const id = packageId(`git:${repoPart}`);
		if (UNSAFE_KEYS.has(id)) return null;
		return { id, kind: "git", targetName: repoPart, pinned };
	}
	return null;
}

async function resolveMetadataVersion(
	agentDir: string,
	kind: "npm" | "git",
	targetName: string,
	readFile: (p: string) => string | undefined,
	gitShortHead: (d: string) => string | undefined | Promise<string | undefined>,
): Promise<string> {
	if (kind === "npm") {
		const segments = targetName.split("/");
		if (hasUnsafePathSegments(segments)) return "unpinned";
		const pkgJsonPath = path.join(agentDir, "npm", "node_modules", ...segments, "package.json");
		const raw = safeReadFile(readFile, pkgJsonPath);
		if (raw === undefined) return "unpinned";
		try {
			const parsed: unknown = JSON.parse(raw);
			if (isRecord(parsed) && typeof parsed.version === "string" && parsed.version.trim() !== "") {
				return parsed.version.trim();
			}
		} catch {
			return "unpinned";
		}
		return "unpinned";
	}
	const cleanRepo = targetName.replace(/^https?:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
	const segments = cleanRepo.split("/");
	if (segments.length < 2 || hasUnsafePathSegments(segments)) return "unpinned";
	const repoDir = path.join(agentDir, "git", ...segments);
	return (await safeGitShortHead(gitShortHead, repoDir)) ?? "unpinned";
}

export async function readLocalVersions(opts: ReadLocalVersionsOptions): Promise<LocalVersions> {
	const readFile = opts.readFile ?? defaultReadFile;
	const gitShortHead = opts.gitShortHead ?? defaultGitShortHead;

	let piBolt: string | null = null;
	let piCoreVersion: string | undefined;
	let sawAnyPiBoltTxt = false;
	for (const candidatePath of opts.piBoltTxtPaths) {
		const content = safeReadFile(readFile, candidatePath);
		if (content === undefined) continue;
		sawAnyPiBoltTxt = true;
		const parsed = parsePiBoltTxt(content);
		if (parsed) {
			piBolt = parsed.version;
			piCoreVersion = parsed.piCoreVersion;
			break;
		}
	}
	if (piBolt === null && sawAnyPiBoltTxt) {
		piBolt = "unpinned";
	}

	const packages: Record<string, string> = {};
	const piBoltPackages: Record<string, string | null> = {};
	const settings = isRecord(opts.settings) ? opts.settings : undefined;

	if (settings && Array.isArray(settings.packages)) {
		for (const entry of settings.packages) {
			const source = extractEntrySource(entry);
			if (source === null) continue;
			const trimmed = source.trim();
			if (trimmed.startsWith("-")) {
				const parsed = splitPinnedSpec(trimmed);
				if (parsed) delete packages[parsed.id];
				continue;
			}
			const parsed = splitPinnedSpec(trimmed);
			if (!parsed) continue;
			packages[parsed.id] =
				parsed.pinned ?? (await resolveMetadataVersion(opts.agentDir, parsed.kind, parsed.targetName, readFile, gitShortHead));
		}
	}

	const piBoltSection = settings && isRecord(settings.piBolt) ? settings.piBolt : undefined;
	if (piBoltSection && Array.isArray(piBoltSection.packages)) {
		for (const entry of piBoltSection.packages) {
			const source = extractEntrySource(entry);
			if (source === null) continue;
			const trimmed = source.trim();
			const parsed = splitPinnedSpec(trimmed);
			if (!parsed) continue;
			if (trimmed.startsWith("-")) {
				piBoltPackages[parsed.id] = null;
				continue;
			}
			piBoltPackages[parsed.id] =
				parsed.pinned ?? (await resolveMetadataVersion(opts.agentDir, parsed.kind, parsed.targetName, readFile, gitShortHead));
		}
	}

	return {
		piBolt,
		...(piCoreVersion !== undefined ? { piCoreVersion } : {}),
		packages,
		piBoltPackages,
	};
}

function parseStrictSemver(raw: string): ParsedSemver | null {
	if (!STRICT_SEMVER_RE.test(raw)) return null;
	return parseSemver(raw);
}

function isValidGitRef(raw: string): boolean {
	if (raw === "" || raw === "unpinned" || raw.startsWith("-") || hasControlOrNul(raw)) return false;
	if (!GIT_REF_RE.test(raw)) return false;
	if (raw.includes("..") || raw.includes("//") || raw.includes("@{") || raw.endsWith("/") || raw.endsWith(".lock")) {
		return false;
	}
	return true;
}

function isValidVersionValue(raw: string, kind?: LockItemKind): boolean {
	if (raw === "unpinned" || raw === "" || hasControlOrNul(raw) || /\s/.test(raw)) return false;
	if (kind === "npm" || kind === "piBolt" || kind === "piBoltPackage") {
		return parseStrictSemver(raw) !== null;
	}
	if (kind === "git") {
		return isValidGitRef(raw);
	}
	return parseStrictSemver(raw) !== null || HEX_SHA_RE.test(raw);
}

// True when `abbrev` is an abbreviated SHA of the full SHA `full` (the same commit).
function abbreviates(abbrev: unknown, full: unknown): boolean {
	return (
		typeof abbrev === "string" &&
		typeof full === "string" &&
		ABBREV_SHA_RE.test(abbrev) &&
		FULL_SHA_RE.test(full) &&
		full.toLowerCase().startsWith(abbrev.toLowerCase())
	);
}

function validateValueShape(v: unknown, kind?: LockItemKind): string | null {
	if (v === undefined || v === null) return null;
	if (typeof v !== "string") return "invalid value type";
	if (v === "unpinned") return "unpinned item";
	if (!isValidVersionValue(v, kind)) return `unparseable version "${v}"`;
	return null;
}

export function decideItem(
	local: string | null | undefined,
	base: string | null | undefined,
	remote: string | null | undefined,
	options: DecideItemOptions = {},
): ItemDecision {
	const decision = decideItemCore(local, base, remote, options);
	// An abbreviated remote git ref cannot be fetched or installed, so it is never applied: the item is
	// skipped as S8 instead of failing the sync on `git fetch origin <abbrev>`.
	if (options.kind === "git" && typeof decision.applyValue === "string" && ABBREV_SHA_RE.test(decision.applyValue)) {
		return {
			state: "S8",
			winner: "none",
			updateBase: false,
			conflict: false,
			reason: "abbreviated remote git ref",
		};
	}
	return decision;
}

function decideItemCore(
	local: string | null | undefined,
	base: string | null | undefined,
	remote: string | null | undefined,
	options: DecideItemOptions = {},
): ItemDecision {
	const nullIsValue = options.nullIsValue ?? options.kind === "piBoltPackage";

	const localErr = validateValueShape(local, options.kind);
	if (localErr) {
		return { state: "S8", winner: "none", updateBase: false, conflict: false, reason: localErr };
	}
	const baseErr = validateValueShape(base, options.kind);
	if (baseErr) {
		return { state: "S8", winner: "none", updateBase: false, conflict: false, reason: baseErr };
	}
	const remoteErr = validateValueShape(remote, options.kind);
	if (remoteErr) {
		return { state: "S8", winner: "none", updateBase: false, conflict: false, reason: remoteErr };
	}

	// An abbreviated git SHA cannot be installed (see defaultGitShortHead), so the full SHA of the same
	// commit replaces it: an abbreviated remote ref is republished as the local full SHA, and an
	// abbreviated local value takes the full SHA it abbreviates from the remote lock or the base.
	let localValue = local;
	let baseValue = base;
	if (options.kind === "git") {
		if (typeof local === "string" && abbreviates(remote, local)) {
			return {
				state: "S3",
				winner: "local",
				publishValue: local,
				updateBase: true,
				nextBase: local,
				conflict: false,
				reason: "abbreviated git ref replaced by full SHA",
			};
		}
		const full = [remote, base].find((v) => abbreviates(local, v));
		if (full !== undefined) localValue = full;
		// A base written by an older xiegent holds an abbreviated SHA of this PC's checkout or of the commit
		// another PC published; resolve it so the judgement matches a base that was always the full SHA.
		if (typeof base === "string" && ABBREV_SHA_RE.test(base)) {
			if (abbreviates(base, localValue)) {
				baseValue = localValue;
			} else if (abbreviates(base, remote)) {
				baseValue = remote;
			}
		}
	}

	const normLocal = nullIsValue ? localValue : localValue === null ? undefined : localValue;
	const normBase = nullIsValue ? baseValue : baseValue === null ? undefined : baseValue;
	const normRemote = nullIsValue ? remote : remote === null ? undefined : remote;

	const localHas = normLocal !== undefined;
	const remoteHas = normRemote !== undefined;
	const baseHasValue = normBase !== undefined;
	const basePresent = Boolean(options.baseExists) || baseHasValue;

	if (normLocal === normRemote) {
		if (!localHas && !remoteHas) {
			return { state: "S1", winner: "none", updateBase: false, conflict: false };
		}
		return { state: "S1", winner: "none", updateBase: true, nextBase: normRemote, conflict: false };
	}

	if (!basePresent) {
		if (remoteHas) {
			return {
				state: "S6",
				winner: "remote",
				applyValue: normRemote,
				updateBase: true,
				nextBase: normRemote,
				conflict: false,
			};
		}
		return {
			state: "S7",
			winner: "local",
			publishValue: normLocal,
			updateBase: true,
			nextBase: normLocal,
			conflict: false,
		};
	}

	if (normLocal === normBase && normRemote !== normBase) {
		return {
			state: "S2",
			winner: "remote",
			applyValue: normRemote,
			updateBase: true,
			nextBase: normRemote,
			conflict: false,
		};
	}

	if (normRemote === normBase && normLocal !== normBase) {
		if (!localHas || (nullIsValue && normLocal === null && typeof normBase === "string")) {
			return {
				state: "S4",
				winner: "none",
				updateBase: false,
				conflict: false,
				reason: "local package missing or removed",
			};
		}
		if (!baseHasValue || (nullIsValue && normBase === null && typeof normLocal === "string")) {
			return {
				state: "S3",
				winner: "local",
				publishValue: normLocal,
				updateBase: true,
				nextBase: normLocal,
				conflict: false,
			};
		}
		const sl = parseStrictSemver(normLocal as string);
		const sb = parseStrictSemver(normBase as string);
		if (sl && sb) {
			const cmp = compareSemver(sl, sb);
			if (cmp > 0) {
				return {
					state: "S3",
					winner: "local",
					publishValue: normLocal,
					updateBase: true,
					nextBase: normLocal,
					conflict: false,
				};
			}
			if (cmp < 0) {
				return {
					state: "S4",
					winner: "none",
					updateBase: false,
					conflict: false,
					reason: "local version downgrade",
				};
			}
			return { state: "S1", winner: "none", updateBase: true, nextBase: normRemote, conflict: false };
		}
		return {
			state: "S3",
			winner: "local",
			publishValue: normLocal,
			updateBase: true,
			nextBase: normLocal,
			conflict: false,
		};
	}

	if (typeof normLocal === "string" && typeof normRemote === "string") {
		const sl = parseStrictSemver(normLocal);
		const sr = parseStrictSemver(normRemote);
		if (sl && sr) {
			const cmp = compareSemver(sl, sr);
			if (cmp > 0) {
				return {
					state: "S5",
					winner: "local",
					publishValue: normLocal,
					updateBase: true,
					nextBase: normLocal,
					conflict: false,
				};
			}
			return {
				state: "S5",
				winner: "remote",
				applyValue: normRemote,
				updateBase: true,
				nextBase: normRemote,
				conflict: false,
			};
		}
	}

	return {
		state: "S5",
		winner: "local",
		updateBase: false,
		conflict: true,
		reason: "conflicting unorderable changes",
	};
}

function isSafeLockKey(key: string): boolean {
	return key !== "" && !UNSAFE_KEYS.has(key) && !key.startsWith("-") && !hasControlOrNul(key);
}

interface ParsedLockResult {
	ok: true;
	lock: EnvLockFile;
}

interface ParsedLockError {
	ok: false;
	reason: string;
}

function parseLockDocument(text: string): ParsedLockResult | ParsedLockError {
	if (Buffer.byteLength(text, "utf8") > MAX_LOCK_BYTES) {
		return { ok: false, reason: "exceeds 512 KB limit" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, reason: "invalid JSON" };
	}
	if (!isRecord(parsed) || parsed.schemaVersion !== 1) {
		return { ok: false, reason: "invalid schemaVersion" };
	}

	let piBolt: EnvLockPiBolt | null | undefined;
	if (parsed.piBolt !== undefined) {
		if (parsed.piBolt === null) {
			piBolt = null;
		} else if (isRecord(parsed.piBolt) && typeof parsed.piBolt.version === "string") {
			piBolt = {
				version: parsed.piBolt.version,
				...(typeof parsed.piBolt.piCoreVersion === "string" ? { piCoreVersion: parsed.piBolt.piCoreVersion } : {}),
				...(typeof parsed.piBolt.releaseRepo === "string" ? { releaseRepo: parsed.piBolt.releaseRepo } : {}),
			};
		} else {
			return { ok: false, reason: "invalid piBolt section" };
		}
	}

	const packages: Record<string, EnvLockPackageEntry> = {};
	if (parsed.packages !== undefined) {
		if (!isRecord(parsed.packages)) {
			return { ok: false, reason: "packages section is not an object" };
		}
		for (const key of Object.keys(parsed.packages)) {
			if (!isSafeLockKey(key)) {
				return { ok: false, reason: `unsafe package key "${key}"` };
			}
			const rawEntry = parsed.packages[key];
			if (isRecord(rawEntry)) {
				const source =
					rawEntry.source === "public" || rawEntry.source === "private" ? rawEntry.source : undefined;
				packages[key] = {
					...(typeof rawEntry.version === "string" ? { version: rawEntry.version } : {}),
					...(typeof rawEntry.ref === "string" ? { ref: rawEntry.ref } : {}),
					...(source ? { source } : {}),
				};
			} else {
				packages[key] = { version: INVALID_SENTINEL };
			}
		}
	}

	const piBoltPackages: Record<string, string | null> = {};
	if (parsed.piBoltPackages !== undefined) {
		if (!isRecord(parsed.piBoltPackages)) {
			return { ok: false, reason: "piBoltPackages section is not an object" };
		}
		for (const key of Object.keys(parsed.piBoltPackages)) {
			if (!isSafeLockKey(key)) {
				return { ok: false, reason: `unsafe piBoltPackage key "${key}"` };
			}
			const rawVal = parsed.piBoltPackages[key];
			if (rawVal === null || typeof rawVal === "string") {
				piBoltPackages[key] = rawVal;
			} else {
				piBoltPackages[key] = INVALID_SENTINEL;
			}
		}
	}

	const totalItems = Object.keys(packages).length + Object.keys(piBoltPackages).length;
	if (totalItems > MAX_LOCK_ITEMS) {
		return { ok: false, reason: `item count ${totalItems} exceeds ${MAX_LOCK_ITEMS}` };
	}

	return {
		ok: true,
		lock: {
			schemaVersion: 1,
			...(typeof parsed.updatedAt === "string" ? { updatedAt: parsed.updatedAt } : {}),
			...(typeof parsed.updatedBy === "string" ? { updatedBy: parsed.updatedBy } : {}),
			...(piBolt !== undefined ? { piBolt } : {}),
			packages,
			piBoltPackages,
		},
	};
}

function sortedKeys(...objs: Array<Record<string, unknown> | undefined>): string[] {
	const set = new Set<string>();
	for (const obj of objs) {
		if (!obj) continue;
		for (const k of Object.keys(obj)) {
			if (!UNSAFE_KEYS.has(k)) set.add(k);
		}
	}
	return [...set].sort();
}

function sortRecord<T>(obj: Record<string, T>): Record<string, T> {
	const out: Record<string, T> = {};
	for (const k of Object.keys(obj).sort()) {
		out[k] = obj[k];
	}
	return out;
}

function cloneLastSeen(
	lastSeen: EnvLocalState["lastSeenVersions"] | undefined,
): NonNullable<EnvLocalState["lastSeenVersions"]> {
	return {
		...(lastSeen && "piBolt" in lastSeen ? { piBolt: lastSeen.piBolt } : {}),
		packages: { ...lastSeen?.packages },
		piBoltPackages: { ...lastSeen?.piBoltPackages },
	};
}

function extractRemotePackageVal(id: string, entry: EnvLockPackageEntry | undefined): string | undefined {
	if (!entry) return undefined;
	if (id.startsWith("git:")) {
		return entry.ref ?? entry.version ?? INVALID_SENTINEL;
	}
	return entry.version ?? INVALID_SENTINEL;
}

function buildLockPackageEntry(
	id: string,
	value: string,
	existing?: EnvLockPackageEntry,
): EnvLockPackageEntry {
	const source = existing?.source;
	if (id.startsWith("git:")) {
		return { ref: value, ...(source ? { source } : {}) };
	}
	return { version: value, ...(source ? { source } : {}) };
}

function serializeLock(lock: EnvLockFile): string {
	const normalized: EnvLockFile = {
		schemaVersion: 1,
		...(lock.updatedAt !== undefined ? { updatedAt: lock.updatedAt } : {}),
		...(lock.updatedBy !== undefined ? { updatedBy: lock.updatedBy } : {}),
		...(lock.piBolt !== undefined ? { piBolt: lock.piBolt } : {}),
		packages: sortRecord(lock.packages ?? {}),
		piBoltPackages: sortRecord(lock.piBoltPackages ?? {}),
	};
	return `${JSON.stringify(normalized, null, 2)}\n`;
}

function summarizeIds(ids: readonly string[]): string {
	if (ids.length <= 5) return ids.join(", ");
	return `${ids.slice(0, 5).join(", ")} (+${ids.length - 5} more)`;
}

export function planLockSync(opts: PlanLockSyncOptions): LockSyncPlan {
	const baseSeen = opts.baseState?.lastSeenVersions;
	const hasBase = baseSeen !== undefined;
	const noticeEntries: NoticeEntry[] = [];
	const pushNotice = (kind: string, message: string) => {
		noticeEntries.push({ kind, message });
	};

	const emptyResult = (
		wholeLockState: "S8",
		lockError: string,
		kind: string,
		message: string,
	): LockSyncPlan => {
		pushNotice(kind, message);
		return {
			wholeLockState,
			lockError,
			decisions: { packages: {}, piBoltPackages: {} },
			apply: { packages: {}, piBoltPackages: {} },
			publish: { needed: false, updatedItems: { packages: {}, piBoltPackages: {} } },
			notices: noticeEntries.map((n) => n.message),
			noticeEntries,
			nextLastSeenVersions: cloneLastSeen(baseSeen),
		};
	};

	if (opts.pullFailed) {
		return emptyResult(
			"S8",
			"pull failed",
			"lock-pull-failed",
			"xiegent: env-lock pull failed — skipping lock sync and keeping local versions",
		);
	}

	let remoteLock: EnvLockFile | undefined;
	if (opts.remoteLockText !== undefined) {
		const parsed = parseLockDocument(opts.remoteLockText);
		if (!parsed.ok) {
			return emptyResult(
				"S8",
				parsed.reason,
				"lock-corrupt",
				`xiegent: env-lock error (${parsed.reason}) — skipping lock sync and keeping local versions`,
			);
		}
		remoteLock = parsed.lock;
	}

	const decisions: LockSyncPlan["decisions"] = { packages: {}, piBoltPackages: {} };
	const applyPackages: Record<string, string> = {};
	const applyPiBoltPackages: Record<string, string | null> = {};
	let applyPiBoltUpdate: LockSyncPlan["apply"]["piBoltUpdate"];

	const publishPackages: Record<string, string> = {};
	const publishPiBoltPackages: Record<string, string | null> = {};
	let publishPiBolt: string | undefined;

	const nextBasePackages: Record<string, string> = {};
	const nextBasePiBoltPackages: Record<string, string | null> = {};
	let nextBasePiBolt: string | null | undefined = hasBase ? baseSeen?.piBolt : undefined;

	const s4Items: string[] = [];
	const s5ConflictItems: string[] = [];
	const s8Items: string[] = [];

	// --- S7 Bootstrap when remoteLock does not exist ---
	if (remoteLock === undefined) {
		if (opts.local.piBolt === "unpinned") {
			const d = decideItem("unpinned", undefined, undefined, { kind: "piBolt" });
			decisions.piBolt = d;
			s8Items.push("piBolt");
		} else if (opts.local.piBolt !== null) {
			const d = decideItem(opts.local.piBolt, undefined, undefined, { kind: "piBolt" });
			decisions.piBolt = d;
			if (d.state === "S7" && typeof d.publishValue === "string") {
				publishPiBolt = d.publishValue;
				nextBasePiBolt = d.publishValue;
			} else if (d.state === "S8") {
				s8Items.push("piBolt");
			}
		} else {
			nextBasePiBolt = null;
		}

		for (const id of sortedKeys(opts.local.packages)) {
			if (opts.excludedIds?.has(id)) continue;
			const kind: LockItemKind = id.startsWith("git:") ? "git" : "npm";
			const d = decideItem(opts.local.packages[id], undefined, undefined, { kind });
			decisions.packages[id] = d;
			if (d.state === "S7" && typeof d.publishValue === "string") {
				publishPackages[id] = d.publishValue;
				nextBasePackages[id] = d.publishValue;
			} else if (d.state === "S8") {
				s8Items.push(id);
			}
		}

		for (const id of sortedKeys(opts.local.piBoltPackages)) {
			const d = decideItem(opts.local.piBoltPackages[id], undefined, undefined, {
				kind: "piBoltPackage",
				nullIsValue: true,
			});
			decisions.piBoltPackages[id] = d;
			if (d.state === "S7" && d.publishValue !== undefined) {
				publishPiBoltPackages[id] = d.publishValue;
				nextBasePiBoltPackages[id] = d.publishValue;
			} else if (d.state === "S8") {
				s8Items.push(id);
			}
		}

		const hasPublishable =
			publishPiBolt !== undefined ||
			Object.keys(publishPackages).length > 0 ||
			Object.keys(publishPiBoltPackages).length > 0;

		if (s8Items.length > 0) {
			pushNotice(
				"lock-s8-items",
				`xiegent: env-lock skipped unreadable/unpinned items (${summarizeIds(s8Items)})`,
			);
		}

		if (!hasPublishable) {
			return {
				wholeLockState: s8Items.length > 0 ? "S8" : "S7",
				decisions,
				apply: { packages: {}, piBoltPackages: {} },
				publish: { needed: false, updatedItems: { packages: {}, piBoltPackages: {} } },
				notices: noticeEntries.map((n) => n.message),
				noticeEntries,
				nextLastSeenVersions: cloneLastSeen(baseSeen),
			};
		}

		const nextPkgMap: Record<string, EnvLockPackageEntry> = {};
		for (const id of sortedKeys(publishPackages)) {
			nextPkgMap[id] = buildLockPackageEntry(id, publishPackages[id]);
		}
		const nextLock: EnvLockFile = {
			schemaVersion: 1,
			updatedAt: opts.now ? opts.now() : new Date().toISOString(),
			updatedBy: opts.updatedBy ?? os.hostname(),
			piBolt:
				publishPiBolt !== undefined
					? {
							version: publishPiBolt,
							...(opts.local.piCoreVersion ? { piCoreVersion: opts.local.piCoreVersion } : {}),
							releaseRepo: DEFAULT_RELEASE_REPO,
						}
					: null,
			packages: nextPkgMap,
			piBoltPackages: sortRecord(publishPiBoltPackages),
		};

		const nextLockText = serializeLock(nextLock);
		if (
			Object.keys(nextPkgMap).length + Object.keys(publishPiBoltPackages).length > MAX_LOCK_ITEMS ||
			Buffer.byteLength(nextLockText, "utf8") > MAX_LOCK_BYTES
		) {
			return emptyResult(
				"S8",
				"generated lock exceeds limits",
				"lock-oversize",
				"xiegent: generated env-lock exceeds size/item limits — skipping lock sync",
			);
		}

		return {
			wholeLockState: "S7",
			decisions,
			apply: { packages: {}, piBoltPackages: {} },
			publish: {
				needed: true,
				nextLock,
				nextLockText,
				updatedItems: {
					...(publishPiBolt !== undefined ? { piBolt: publishPiBolt } : {}),
					packages: publishPackages,
					piBoltPackages: publishPiBoltPackages,
				},
			},
			notices: noticeEntries.map((n) => n.message),
			noticeEntries,
			nextLastSeenVersions: {
				piBolt: nextBasePiBolt ?? null,
				packages: nextBasePackages,
				piBoltPackages: nextBasePiBoltPackages,
			},
		};
	}

	// --- Normal 3-way comparison with existing remoteLock ---
	const remotePiBoltVer = remoteLock.piBolt ? remoteLock.piBolt.version : undefined;
	const releaseRepo = remoteLock.piBolt?.releaseRepo ?? DEFAULT_RELEASE_REPO;

	if (opts.local.piBolt === "unpinned") {
		decisions.piBolt = decideItem("unpinned", hasBase ? baseSeen?.piBolt : undefined, remotePiBoltVer, {
			kind: "piBolt",
			baseExists: hasBase,
		});
		s8Items.push("piBolt");
	} else if (opts.local.piBolt !== null) {
		if (!hasBase && remotePiBoltVer === undefined) {
			// New PC without base and remote has no piBolt entry: do not publish on S6 boot
			nextBasePiBolt = opts.local.piBolt;
		} else {
			const d = decideItem(opts.local.piBolt, hasBase ? baseSeen?.piBolt : undefined, remotePiBoltVer, {
				kind: "piBolt",
				baseExists: hasBase,
			});
			decisions.piBolt = d;
			if (d.state === "S1") {
				nextBasePiBolt = d.nextBase ?? opts.local.piBolt;
			} else if (d.state === "S2" || d.state === "S6" || (d.state === "S5" && !d.conflict && d.winner === "remote")) {
				if (typeof d.applyValue === "string") {
					applyPiBoltUpdate = { local: opts.local.piBolt, remote: d.applyValue, releaseRepo };
					pushNotice(
						"pi-bolt-update",
						`xiegent: Pi-Bolt update available (${opts.local.piBolt} -> ${d.applyValue}) — download from github.com/${releaseRepo}`,
					);
				}
				nextBasePiBolt = opts.local.piBolt;
			} else if (d.state === "S3" || (d.state === "S5" && !d.conflict && d.winner === "local")) {
				if (typeof d.publishValue === "string") {
					publishPiBolt = d.publishValue;
					nextBasePiBolt = d.publishValue;
				}
			} else if (d.state === "S4") {
				s4Items.push("piBolt");
			} else if (d.state === "S5" && d.conflict) {
				s5ConflictItems.push("piBolt");
			} else if (d.state === "S8") {
				s8Items.push("piBolt");
			}
		}
	}

	const basePkgs = hasBase ? baseSeen?.packages ?? {} : {};
	const remotePkgs = remoteLock.packages ?? {};
	for (const id of sortedKeys(opts.local.packages, basePkgs, remotePkgs)) {
		if (opts.excludedIds?.has(id)) continue;
		const remoteVal = Object.hasOwn(remotePkgs, id) ? extractRemotePackageVal(id, remotePkgs[id]) : undefined;
		if (!hasBase && remoteVal === undefined) {
			continue;
		}
		const kind: LockItemKind = id.startsWith("git:") ? "git" : "npm";
		const baseVal = hasBase && Object.hasOwn(basePkgs, id) ? basePkgs[id] : undefined;
		const localVal = Object.hasOwn(opts.local.packages, id) ? opts.local.packages[id] : undefined;
		const d = decideItem(localVal, baseVal, remoteVal, { kind, baseExists: hasBase });
		decisions.packages[id] = d;

		if (d.state === "S1") {
			if (d.updateBase && typeof d.nextBase === "string") nextBasePackages[id] = d.nextBase;
		} else if (d.state === "S2" || d.state === "S6" || (d.state === "S5" && !d.conflict && d.winner === "remote")) {
			if (typeof d.applyValue === "string") {
				applyPackages[id] = d.applyValue;
				nextBasePackages[id] = d.applyValue;
			}
		} else if (d.state === "S3" || (d.state === "S5" && !d.conflict && d.winner === "local")) {
			if (typeof d.publishValue === "string") {
				publishPackages[id] = d.publishValue;
				nextBasePackages[id] = d.publishValue;
			}
		} else if (d.state === "S4") {
			if (baseVal !== undefined) nextBasePackages[id] = baseVal;
			s4Items.push(id);
		} else if (d.state === "S5" && d.conflict) {
			if (baseVal !== undefined) nextBasePackages[id] = baseVal;
			s5ConflictItems.push(id);
		} else if (d.state === "S8") {
			if (baseVal !== undefined) nextBasePackages[id] = baseVal;
			s8Items.push(id);
		}
	}

	const baseBoltPkgs = hasBase ? baseSeen?.piBoltPackages ?? {} : {};
	const remoteBoltPkgs = remoteLock.piBoltPackages ?? {};
	for (const id of sortedKeys(opts.local.piBoltPackages, baseBoltPkgs, remoteBoltPkgs)) {
		const remoteVal = Object.hasOwn(remoteBoltPkgs, id) ? remoteBoltPkgs[id] : undefined;
		if (!hasBase && remoteVal === undefined) {
			continue;
		}
		const baseVal = hasBase && Object.hasOwn(baseBoltPkgs, id) ? baseBoltPkgs[id] : undefined;
		const localVal = Object.hasOwn(opts.local.piBoltPackages, id) ? opts.local.piBoltPackages[id] : undefined;
		const d = decideItem(localVal, baseVal, remoteVal, {
			kind: "piBoltPackage",
			nullIsValue: true,
			baseExists: hasBase,
		});
		decisions.piBoltPackages[id] = d;

		if (d.state === "S1") {
			if (d.updateBase && d.nextBase !== undefined) nextBasePiBoltPackages[id] = d.nextBase;
		} else if (d.state === "S2" || d.state === "S6" || (d.state === "S5" && !d.conflict && d.winner === "remote")) {
			if (opts.runtime === "pi-bolt") {
				if (d.applyValue !== undefined) {
					applyPiBoltPackages[id] = d.applyValue;
					nextBasePiBoltPackages[id] = d.applyValue;
				}
			} else if (baseVal !== undefined) {
				nextBasePiBoltPackages[id] = baseVal;
			}
		} else if (d.state === "S3" || (d.state === "S5" && !d.conflict && d.winner === "local")) {
			if (d.publishValue !== undefined) {
				publishPiBoltPackages[id] = d.publishValue;
				nextBasePiBoltPackages[id] = d.publishValue;
			}
		} else if (d.state === "S4") {
			if (baseVal !== undefined) nextBasePiBoltPackages[id] = baseVal;
			s4Items.push(id);
		} else if (d.state === "S5" && d.conflict) {
			if (baseVal !== undefined) nextBasePiBoltPackages[id] = baseVal;
			s5ConflictItems.push(id);
		} else if (d.state === "S8") {
			if (baseVal !== undefined) nextBasePiBoltPackages[id] = baseVal;
			s8Items.push(id);
		}
	}

	if (s4Items.length > 0) {
		pushNotice(
			"lock-s4-downgrade",
			`xiegent: local downgrade or missing pinned items (${summarizeIds(s4Items)}) — not pushing; run /xiegent-sync to restore`,
		);
	}
	if (s5ConflictItems.length > 0) {
		pushNotice(
			"lock-s5-conflict",
			`xiegent: conflicting unorderable changes (${summarizeIds(s5ConflictItems)}) — keeping local without overwriting remote`,
		);
	}
	if (s8Items.length > 0) {
		pushNotice(
			"lock-s8-items",
			`xiegent: env-lock skipped unreadable/unpinned items (${summarizeIds(s8Items)})`,
		);
	}

	const publishNeeded =
		publishPiBolt !== undefined ||
		Object.keys(publishPackages).length > 0 ||
		Object.keys(publishPiBoltPackages).length > 0;

	let publish: LockSyncPlan["publish"] = {
		needed: false,
		updatedItems: { packages: {}, piBoltPackages: {} },
	};

	if (publishNeeded) {
		const nextPkgs: Record<string, EnvLockPackageEntry> = { ...remoteLock.packages };
		for (const id of Object.keys(publishPackages)) {
			nextPkgs[id] = buildLockPackageEntry(id, publishPackages[id], nextPkgs[id]);
		}
		const nextBoltPkgs: Record<string, string | null> = {
			...remoteLock.piBoltPackages,
			...publishPiBoltPackages,
		};
		const nextPiBolt =
			publishPiBolt !== undefined
				? {
						version: publishPiBolt,
						...(opts.local.piCoreVersion
							? { piCoreVersion: opts.local.piCoreVersion }
							: remoteLock.piBolt?.piCoreVersion
								? { piCoreVersion: remoteLock.piBolt.piCoreVersion }
								: {}),
						releaseRepo: remoteLock.piBolt?.releaseRepo ?? DEFAULT_RELEASE_REPO,
					}
				: remoteLock.piBolt;

		const nextLock: EnvLockFile = {
			schemaVersion: 1,
			updatedAt: opts.now ? opts.now() : new Date().toISOString(),
			updatedBy: opts.updatedBy ?? os.hostname(),
			...(nextPiBolt !== undefined ? { piBolt: nextPiBolt } : {}),
			packages: sortRecord(nextPkgs),
			piBoltPackages: sortRecord(nextBoltPkgs),
		};
		const nextLockText = serializeLock(nextLock);
		if (
			Object.keys(nextPkgs).length + Object.keys(nextBoltPkgs).length <= MAX_LOCK_ITEMS &&
			Buffer.byteLength(nextLockText, "utf8") <= MAX_LOCK_BYTES
		) {
			publish = {
				needed: true,
				nextLock,
				nextLockText,
				updatedItems: {
					...(publishPiBolt !== undefined ? { piBolt: publishPiBolt } : {}),
					packages: publishPackages,
					piBoltPackages: publishPiBoltPackages,
				},
			};
		} else {
			if (publishPiBolt !== undefined) {
				if (hasBase && baseSeen && "piBolt" in baseSeen) {
					nextBasePiBolt = baseSeen.piBolt;
				} else {
					nextBasePiBolt = undefined;
				}
			}
			for (const id of Object.keys(publishPackages)) {
				if (hasBase && Object.hasOwn(basePkgs, id)) {
					nextBasePackages[id] = basePkgs[id];
				} else {
					delete nextBasePackages[id];
				}
			}
			for (const id of Object.keys(publishPiBoltPackages)) {
				if (hasBase && Object.hasOwn(baseBoltPkgs, id)) {
					nextBasePiBoltPackages[id] = baseBoltPkgs[id];
				} else {
					delete nextBasePiBoltPackages[id];
				}
			}
			pushNotice(
				"lock-oversize",
				"xiegent: updated env-lock exceeds size/item limits — skipping publish",
			);
		}
	}

	return {
		decisions,
		apply: {
			...(applyPiBoltUpdate ? { piBoltUpdate: applyPiBoltUpdate } : {}),
			packages: applyPackages,
			piBoltPackages: applyPiBoltPackages,
		},
		publish,
		notices: noticeEntries.map((n) => n.message),
		noticeEntries,
		nextLastSeenVersions: {
			...(nextBasePiBolt !== undefined ? { piBolt: nextBasePiBolt } : {}),
			packages: nextBasePackages,
			piBoltPackages: nextBasePiBoltPackages,
		},
	};
}

function writeTextAtomically(filePath: string, content: string): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`);
	fs.writeFileSync(tmp, content, "utf8");
	try {
		fs.renameSync(tmp, filePath);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// tmp already removed
		}
		throw err;
	}
}

export interface SyncPiBoltPackagesResult {
	changed: boolean;
	skipped?: boolean;
	error?: string;
}

function formatPiBoltPackageEntry(id: string, version: string | null, existingEntry?: unknown): unknown {
	if (version === null) {
		return `-${id}`;
	}
	const spec = `${id}@${version}`;
	if (isRecord(existingEntry) && typeof existingEntry.source === "string") {
		return { ...existingEntry, source: spec };
	}
	return spec;
}

export function syncPiBoltPackages(
	settingsPath: string,
	target: Record<string, string | null>,
	runtime: "pi-bolt" | "pi" | string,
): SyncPiBoltPackagesResult {
	if (runtime !== "pi-bolt") {
		return { changed: false, skipped: true };
	}
	const targetKeys = Object.keys(target);
	if (targetKeys.length === 0) {
		return { changed: false, skipped: false };
	}

	const validTarget = new Map<string, string | null>();
	for (const id of targetKeys) {
		if (!isSafeLockKey(id) || (!id.startsWith("npm:") && !id.startsWith("git:"))) {
			return { changed: false, error: `invalid package id "${id}"` };
		}
		const val = target[id];
		if (val !== null) {
			if (typeof val !== "string" || !isValidVersionValue(val, id.startsWith("git:") ? "git" : "piBoltPackage")) {
				return { changed: false, error: `invalid version for "${id}"` };
			}
		}
		validTarget.set(id, val);
	}

	let rawObj: Record<string, unknown> = {};
	let existingText: string | undefined;
	try {
		existingText = fs.readFileSync(settingsPath, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== "ENOENT") {
			return { changed: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	if (existingText !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(existingText);
		} catch (err) {
			return { changed: false, error: `settings.json parse error (${err instanceof Error ? err.message : String(err)})` };
		}
		if (!isRecord(parsed)) {
			return { changed: false, error: "settings.json top level is not an object" };
		}
		rawObj = parsed;
	}

	const existingPiBolt = rawObj.piBolt;
	if (existingPiBolt !== undefined && !isRecord(existingPiBolt)) {
		return { changed: false, error: "settings.json piBolt field is not an object" };
	}
	const piBoltObj = existingPiBolt ? { ...existingPiBolt } : {};
	if (piBoltObj.packages !== undefined && !Array.isArray(piBoltObj.packages)) {
		return { changed: false, error: "settings.json piBolt.packages is not an array" };
	}
	const existingList: unknown[] = Array.isArray(piBoltObj.packages) ? piBoltObj.packages : [];

	const nextPackages: unknown[] = [];
	const handled = new Set<string>();
	for (const entry of existingList) {
		const src = extractEntrySource(entry);
		if (src === null) {
			nextPackages.push(entry);
			continue;
		}
		const id = packageId(src.trim());
		if (!validTarget.has(id)) {
			nextPackages.push(entry);
			continue;
		}
		if (handled.has(id)) continue;
		handled.add(id);
		nextPackages.push(formatPiBoltPackageEntry(id, validTarget.get(id)!, entry));
	}

	for (const id of [...validTarget.keys()].sort()) {
		if (!handled.has(id)) {
			handled.add(id);
			nextPackages.push(formatPiBoltPackageEntry(id, validTarget.get(id)!));
		}
	}

	const packagesOverlay =
		typeof piBoltObj.packagesOverlay === "boolean"
			? piBoltObj.packagesOverlay
			: nextPackages.length > 0
				? true
				: undefined;

	const nextPiBolt: Record<string, unknown> = {
		...piBoltObj,
		...(packagesOverlay !== undefined ? { packagesOverlay } : {}),
		packages: nextPackages,
	};
	const nextSettings: Record<string, unknown> = {
		...rawObj,
		piBolt: nextPiBolt,
	};
	const nextText = `${JSON.stringify(nextSettings, null, 2)}\n`;
	if (existingText === nextText) {
		return { changed: false, skipped: false };
	}
	try {
		writeTextAtomically(settingsPath, nextText);
	} catch (err) {
		return { changed: false, error: err instanceof Error ? err.message : String(err) };
	}
	return { changed: true, skipped: false };
}

export type MergeLockResult = { ok: true; text: string } | { ok: false };

function pickMergedSide(
	d: ItemDecision,
	oursPresent: boolean,
	theirsPresent: boolean,
): "ours" | "theirs" | "omit" {
	if (d.state === "S1") {
		return oursPresent ? "ours" : theirsPresent ? "theirs" : "omit";
	}
	if (d.state === "S2" || d.state === "S4" || d.state === "S6") {
		return theirsPresent ? "theirs" : "omit";
	}
	if (d.state === "S3" || d.state === "S7") {
		return oursPresent ? "ours" : "omit";
	}
	if (d.state === "S5") {
		if (!d.conflict && d.winner === "remote") {
			return theirsPresent ? "theirs" : "omit";
		}
		return oursPresent ? "ours" : theirsPresent ? "theirs" : "omit";
	}
	return "omit";
}

export function mergeLockThreeWay(
	baseText: string | undefined,
	oursText: string,
	theirsText: string,
): MergeLockResult {
	let baseLock: EnvLockFile | undefined;
	if (baseText !== undefined) {
		const parsedBase = parseLockDocument(baseText);
		if (!parsedBase.ok) return { ok: false };
		baseLock = parsedBase.lock;
	}
	const parsedOurs = parseLockDocument(oursText);
	if (!parsedOurs.ok) return { ok: false };
	const parsedTheirs = parseLockDocument(theirsText);
	if (!parsedTheirs.ok) return { ok: false };

	const oursLock = parsedOurs.lock;
	const theirsLock = parsedTheirs.lock;
	const hasBase = baseLock !== undefined;

	// Merge piBolt
	const oursBoltVer = oursLock.piBolt ? oursLock.piBolt.version : undefined;
	const baseBoltVer = baseLock?.piBolt ? baseLock.piBolt.version : undefined;
	const theirsBoltVer = theirsLock.piBolt ? theirsLock.piBolt.version : undefined;
	const boltDecision = decideItem(oursBoltVer, baseBoltVer, theirsBoltVer, {
		kind: "piBolt",
		baseExists: true,
	});
	if (boltDecision.state === "S8") return { ok: false };

	let mergedPiBolt: EnvLockPiBolt | null | undefined;
	const boltSide = pickMergedSide(boltDecision, oursLock.piBolt != null, theirsLock.piBolt != null);
	if (boltSide === "ours") {
		mergedPiBolt = oursLock.piBolt ?? null;
	} else if (boltSide === "theirs") {
		mergedPiBolt = theirsLock.piBolt ?? null;
	} else if (oursLock.piBolt === null || theirsLock.piBolt === null) {
		mergedPiBolt = null;
	}

	// Merge packages
	const mergedPackages: Record<string, EnvLockPackageEntry> = {};
	const oursPkgs = oursLock.packages ?? {};
	const basePkgs = baseLock?.packages ?? {};
	const theirsPkgs = theirsLock.packages ?? {};

	for (const id of sortedKeys(oursPkgs, basePkgs, theirsPkgs)) {
		const oursVal = Object.hasOwn(oursPkgs, id) ? extractRemotePackageVal(id, oursPkgs[id]) : undefined;
		const baseVal = hasBase && Object.hasOwn(basePkgs, id) ? extractRemotePackageVal(id, basePkgs[id]) : undefined;
		const theirsVal = Object.hasOwn(theirsPkgs, id) ? extractRemotePackageVal(id, theirsPkgs[id]) : undefined;
		const kind: LockItemKind = id.startsWith("git:") ? "git" : "npm";
		const d = decideItem(oursVal, baseVal, theirsVal, { kind, baseExists: true });
		if (d.state === "S8") return { ok: false };

		const side = pickMergedSide(d, oursVal !== undefined, theirsVal !== undefined);
		if (side === "ours" && oursVal !== undefined) {
			const src = oursPkgs[id]?.source ?? theirsPkgs[id]?.source ?? basePkgs[id]?.source;
			mergedPackages[id] = buildLockPackageEntry(id, oursVal, src ? { source: src } : undefined);
		} else if (side === "theirs" && theirsVal !== undefined) {
			const src = theirsPkgs[id]?.source ?? oursPkgs[id]?.source ?? basePkgs[id]?.source;
			mergedPackages[id] = buildLockPackageEntry(id, theirsVal, src ? { source: src } : undefined);
		}
	}

	// Merge piBoltPackages
	const mergedBoltPackages: Record<string, string | null> = {};
	const oursBolt = oursLock.piBoltPackages ?? {};
	const baseBolt = baseLock?.piBoltPackages ?? {};
	const theirsBolt = theirsLock.piBoltPackages ?? {};

	for (const id of sortedKeys(oursBolt, baseBolt, theirsBolt)) {
		const oursVal = Object.hasOwn(oursBolt, id) ? oursBolt[id] : undefined;
		const baseVal = hasBase && Object.hasOwn(baseBolt, id) ? baseBolt[id] : undefined;
		const theirsVal = Object.hasOwn(theirsBolt, id) ? theirsBolt[id] : undefined;
		const d = decideItem(oursVal, baseVal, theirsVal, {
			kind: "piBoltPackage",
			nullIsValue: true,
			baseExists: true,
		});
		if (d.state === "S8") return { ok: false };

		const side = pickMergedSide(d, oursVal !== undefined, theirsVal !== undefined);
		if (side === "ours" && oursVal !== undefined) {
			mergedBoltPackages[id] = oursVal;
		} else if (side === "theirs" && theirsVal !== undefined) {
			mergedBoltPackages[id] = theirsVal;
		}
	}

	if (Object.keys(mergedPackages).length + Object.keys(mergedBoltPackages).length > MAX_LOCK_ITEMS) {
		return { ok: false };
	}

	const mergedLock: EnvLockFile = {
		schemaVersion: 1,
		updatedAt: new Date().toISOString(),
		...(oursLock.updatedBy ? { updatedBy: oursLock.updatedBy } : theirsLock.updatedBy ? { updatedBy: theirsLock.updatedBy } : {}),
		...(mergedPiBolt !== undefined ? { piBolt: mergedPiBolt } : {}),
		packages: mergedPackages,
		piBoltPackages: mergedBoltPackages,
	};
	const text = serializeLock(mergedLock);
	if (Buffer.byteLength(text, "utf8") > MAX_LOCK_BYTES) {
		return { ok: false };
	}
	return { ok: true, text };
}

export interface RunLockSyncOptions {
	agentDir: string;
	settingsPath?: string;
	privateDir?: string;
	lockPath?: string;
	remoteLockText?: string;
	local?: LocalVersions;
	baseState?: EnvLocalState;
	piBoltTxtPaths?: readonly string[];
	readFile?: (filePath: string) => string | undefined;
	gitShortHead?: (dir: string) => string | undefined | Promise<string | undefined>;
	runtime: "pi-bolt" | "pi";
	sessionKey?: string;
	pullFailed?: boolean;
	updatedBy?: string;
	now?: () => string;
	excludedIds?: ReadonlySet<string>;
	commitOverlayPath: CommitOverlayPath;
	applyPackages: (versions: Record<string, string>) => Promise<void>;
}

export interface RunLockSyncResult {
	plan: LockSyncPlan;
	appliedPackages: Record<string, string>;
	appliedPiBoltPackages: Record<string, string | null>;
	published: boolean;
	pushed: boolean;
	notices: string[];
	stateUpdated: boolean;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function readSettingsObject(settingsPath: string): { ok: true; obj: Record<string, unknown> } | { ok: false; error: string } {
	let raw: string;
	try {
		raw = fs.readFileSync(settingsPath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
			return { ok: true, obj: {} };
		}
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) {
			return { ok: false, error: "settings.json top level is not an object" };
		}
		return { ok: true, obj: parsed };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function runLockSync(opts: RunLockSyncOptions): Promise<RunLockSyncResult> {
	const settingsPath = opts.settingsPath ?? path.join(opts.agentDir, "settings.json");
	const lockPath = opts.lockPath ?? (opts.privateDir ? path.join(opts.privateDir, "overlay", "env-lock.json") : undefined);
	const sessionKey = opts.sessionKey ?? "default";

	const emitOnce = (kind: string, message: string, sink: string[]) => {
		if (noteOnce(sessionKey, kind)) sink.push(message);
	};

	let baseState = opts.baseState;
	if (!baseState) {
		const stateRead = readEnvLocalState(opts.agentDir);
		if (stateRead.corrupt) {
			const notices: string[] = [];
			emitOnce("lock-state-corrupt", `xiegent: local state (${ENV_STATE_FILE}) is corrupt — skipping lock sync`, notices);
			const emptyPlan: LockSyncPlan = {
				wholeLockState: "S8",
				lockError: "corrupt local state",
				decisions: { packages: {}, piBoltPackages: {} },
				apply: { packages: {}, piBoltPackages: {} },
				publish: { needed: false, updatedItems: { packages: {}, piBoltPackages: {} } },
				notices,
				noticeEntries: notices.map((message) => ({ kind: "lock-state-corrupt", message })),
				nextLastSeenVersions: { packages: {}, piBoltPackages: {} },
			};
			return {
				plan: emptyPlan,
				appliedPackages: {},
				appliedPiBoltPackages: {},
				published: false,
				pushed: false,
				notices,
				stateUpdated: false,
			};
		}
		baseState = stateRead.state;
	}

	let local = opts.local;
	if (!local) {
		const settingsRead = readSettingsObject(settingsPath);
		if (!settingsRead.ok) {
			const notices: string[] = [];
			emitOnce("lock-settings-corrupt", `xiegent: settings.json unreadable (${settingsRead.error}) — skipping lock sync`, notices);
			const emptyPlan: LockSyncPlan = {
				wholeLockState: "S8",
				lockError: settingsRead.error,
				decisions: { packages: {}, piBoltPackages: {} },
				apply: { packages: {}, piBoltPackages: {} },
				publish: { needed: false, updatedItems: { packages: {}, piBoltPackages: {} } },
				notices,
				noticeEntries: notices.map((message) => ({ kind: "lock-settings-corrupt", message })),
				nextLastSeenVersions: cloneLastSeen(baseState.lastSeenVersions),
			};
			return {
				plan: emptyPlan,
				appliedPackages: {},
				appliedPiBoltPackages: {},
				published: false,
				pushed: false,
				notices,
				stateUpdated: false,
			};
		}
		local = await readLocalVersions({
			agentDir: opts.agentDir,
			settings: settingsRead.obj,
			piBoltTxtPaths: opts.piBoltTxtPaths ?? resolvePiBoltTxtPaths(),
			readFile: opts.readFile,
			gitShortHead: opts.gitShortHead,
		});
	}

	let remoteLockText: string | undefined;
	let pullFailed = opts.pullFailed ?? false;
	if (Object.hasOwn(opts, "remoteLockText")) {
		remoteLockText = opts.remoteLockText;
	} else if (lockPath !== undefined) {
		try {
			remoteLockText = fs.readFileSync(lockPath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
				remoteLockText = undefined;
			} else {
				pullFailed = true;
			}
		}
	}

	const plan = planLockSync({
		local,
		baseState,
		remoteLockText,
		runtime: opts.runtime,
		pullFailed,
		updatedBy: opts.updatedBy,
		now: opts.now,
		excludedIds: opts.excludedIds,
	});

	const notices: string[] = [];
	for (const n of plan.noticeEntries) {
		emitOnce(n.kind, n.message, notices);
	}

	if (plan.wholeLockState === "S8") {
		return {
			plan,
			appliedPackages: {},
			appliedPiBoltPackages: {},
			published: false,
			pushed: false,
			notices,
			stateUpdated: false,
		};
	}

	const nextSeen = cloneLastSeen(plan.nextLastSeenVersions);
	const prevSeen = baseState.lastSeenVersions;

	// 1. Apply top-level packages (S2 / S6 / S5-remote)
	let anyApplyFailed = false;
	let appliedPackages: Record<string, string> = {};
	if (Object.keys(plan.apply.packages).length > 0) {
		try {
			await opts.applyPackages({ ...plan.apply.packages });
			appliedPackages = { ...plan.apply.packages };
		} catch (err) {
			anyApplyFailed = true;
			const msg = err instanceof Error ? err.message : String(err);
			emitOnce("lock-apply-packages-failed", `xiegent: package sync failed (${msg})`, notices);
			for (const id of Object.keys(plan.apply.packages)) {
				if (prevSeen?.packages && Object.hasOwn(prevSeen.packages, id)) {
					nextSeen.packages![id] = prevSeen.packages[id];
				} else {
					delete nextSeen.packages![id];
				}
			}
		}
	}

	// 2. Apply piBolt.packages (pi-bolt runtime only)
	let appliedPiBoltPackages: Record<string, string | null> = {};
	if (Object.keys(plan.apply.piBoltPackages).length > 0) {
		const boltRes = syncPiBoltPackages(settingsPath, plan.apply.piBoltPackages, opts.runtime);
		if (boltRes.error) {
			anyApplyFailed = true;
			emitOnce("lock-apply-pibolt-failed", `xiegent: piBolt.packages sync failed (${boltRes.error})`, notices);
			for (const id of Object.keys(plan.apply.piBoltPackages)) {
				if (prevSeen?.piBoltPackages && Object.hasOwn(prevSeen.piBoltPackages, id)) {
					nextSeen.piBoltPackages![id] = prevSeen.piBoltPackages[id];
				} else {
					delete nextSeen.piBoltPackages![id];
				}
			}
		} else {
			appliedPiBoltPackages = { ...plan.apply.piBoltPackages };
		}
	}

	// 3. Publish overlay/env-lock.json (S3 / S7 / S5-local)
	let published = false;
	let pushed = false;
	if (plan.publish.needed && plan.publish.nextLockText) {
		const wroteDisk = lockPath !== undefined;
		if (wroteDisk) {
			writeTextAtomically(lockPath, plan.publish.nextLockText);
		}
		const commitMsg =
			plan.wholeLockState === "S7"
				? "xiegent: initialize overlay/env-lock.json"
				: "xiegent: update overlay/env-lock.json";
		let commitRes: { committed: boolean; pushed: boolean; reason?: string };
		try {
			commitRes = await opts.commitOverlayPath("overlay/env-lock.json", commitMsg);
		} catch (err) {
			commitRes = { committed: false, pushed: false, reason: err instanceof Error ? err.message : String(err) };
		}
		if (commitRes.committed) {
			published = true;
			pushed = commitRes.pushed;
		} else {
			if (wroteDisk) {
				if (remoteLockText !== undefined) {
					writeTextAtomically(lockPath, remoteLockText);
				} else {
					try {
						fs.rmSync(lockPath, { force: true });
					} catch {
						// ignore
					}
				}
			}
			// Roll back published items in nextSeen so they retry next session
			if (plan.publish.updatedItems.piBolt !== undefined) {
				if (prevSeen && "piBolt" in prevSeen) nextSeen.piBolt = prevSeen.piBolt;
				else delete nextSeen.piBolt;
			}
			for (const id of Object.keys(plan.publish.updatedItems.packages)) {
				if (prevSeen?.packages && Object.hasOwn(prevSeen.packages, id)) {
					nextSeen.packages![id] = prevSeen.packages[id];
				} else {
					delete nextSeen.packages![id];
				}
			}
			for (const id of Object.keys(plan.publish.updatedItems.piBoltPackages)) {
				if (prevSeen?.piBoltPackages && Object.hasOwn(prevSeen.piBoltPackages, id)) {
					nextSeen.piBoltPackages![id] = prevSeen.piBoltPackages[id];
				} else {
					delete nextSeen.piBoltPackages![id];
				}
			}
			if (commitRes.reason) {
				emitOnce("lock-commit-failed", `xiegent: env-lock commit skipped (${commitRes.reason})`, notices);
			}
		}
	}

	// 4. Update local state via updateEnvLocalState
	const effectiveLockText = published && plan.publish.nextLockText ? plan.publish.nextLockText : remoteLockText;
	const nextLockHash = effectiveLockText !== undefined ? sha256Hex(effectiveLockText) : baseState.lastSyncedLockHash;
	const prevSeenJson = JSON.stringify(prevSeen ?? null);
	const nextSeenJson = JSON.stringify(nextSeen);
	const canInitNewBase = prevSeen === undefined && !anyApplyFailed;
	const shouldUpdateState =
		canInitNewBase ||
		(prevSeen !== undefined && (prevSeenJson !== nextSeenJson || nextLockHash !== baseState.lastSyncedLockHash));

	let stateUpdated = false;
	if (shouldUpdateState && (effectiveLockText !== undefined || prevSeen !== undefined)) {
		updateEnvLocalState(opts.agentDir, {
			...(nextLockHash !== undefined ? { lastSyncedLockHash: nextLockHash } : {}),
			lastSeenVersions: nextSeen,
		});
		stateUpdated = true;
	}

	return {
		plan,
		appliedPackages,
		appliedPiBoltPackages,
		published,
		pushed,
		notices,
		stateUpdated,
	};
}
