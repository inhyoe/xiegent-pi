/**
 * Filesystem/git facts for the guardrails: the running package's root,
 * whether a checkout is a main worktree, realpath normalization, and repo
 * resolution for a directory. Every function fails soft (undefined/false)
 * so the wiring layer can fail open, except the main-worktree check, which
 * fails closed ("unknown" / true): a live root git could not classify stays
 * protected. No pi imports.
 */
import { spawnSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { isOff } from "../../shared/flags.ts";
import { GIT_CALL_MARKER_ENV, newGitCallMarker, reapTimedOutGitWin32 } from "../../shared/git-timeout-cleanup.ts";
import { defaultReachable, isUnreachableNetworkPath, type Reachable } from "../../shared/network.ts";
import { piToolTarget } from "../../shared/pi-path.ts";
import { LIVE_PACKAGE_NAMES } from "../../shared/platform.ts";
import { classifyGitAliasValue, isGitDirOrVerifyPath, normalizePathForCompare } from "./gate.ts";

/** Local read-only git timeout for guard lookups (matches git-lifecycle-core precedent, fits within 10 s hook ceiling). */
export const GIT_TIMEOUT_MS = 2_500;

export type RepoExecFileSyncFn = (file: string, args: readonly string[], options: ExecFileSyncOptions) => string | Buffer;

export interface ExecGitOptions {
	execFileSyncFn?: RepoExecFileSyncFn;
	timeoutMs?: number;
}

/**
 * Per-call git environment, built on `base` (the caller's environment, this process's by default); on Windows it
 * carries a random marker so a timed-out call's leftovers can be found.
 */
function gitCallEnv(base: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; marker?: string } {
	const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
	if (process.platform !== "win32") return { env };
	const marker = newGitCallMarker();
	env[GIT_CALL_MARKER_ENV] = marker;
	return { env, marker };
}

/**
 * spawnSync already killed the timed-out git. POSIX: its process group (spawned detached) is
 * killed. Windows: the PID is dead and may be reused, so it is never signalled; what the call left
 * (native descendants created while it ran, processes carrying its marker) is reaped in the
 * background, so the guard returns without waiting for the process lookup, and an exiting pi (print mode) does not
 * wait for it either: a guard lookup only reads, so it leaves no lock (#20).
 */
function reapTimedOutGit(pid: number, marker: string | undefined, startedAt: number): void {
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// group already empty
		}
		return;
	}
	if (marker === undefined) return;
	reapTimedOutGitWin32({ pid, marker, startedAt, killedAt: Date.now(), unref: true }).catch(() => {
		/* best effort */
	});
}

/** Runs git and returns trimmed stdout, or undefined on any failure or timeout. */
export function execGit(args: string[], cwd: string, opts?: ExecGitOptions): string | undefined {
	const timeout = opts?.timeoutMs ?? GIT_TIMEOUT_MS;
	const { env, marker } = gitCallEnv();
	const execOpts: ExecFileSyncOptions = {
		cwd,
		encoding: "utf8",
		timeout,
		windowsHide: true,
		stdio: ["ignore", "pipe", "ignore"],
		env,
	};
	if (opts?.execFileSyncFn) {
		try {
			const out = opts.execFileSyncFn("git", args, execOpts);
			const text = typeof out === "string" ? out : out.toString("utf8");
			return text.trim();
		} catch {
			return undefined;
		}
	}
	try {
		const startedAt = Date.now();
		const res = spawnSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout,
			windowsHide: true,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "ignore"],
			env,
			...(process.platform !== "win32" ? { detached: true } : {}),
		});
		if (res.error || res.status !== 0) {
			if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" && typeof res.pid === "number" && res.pid > 0) {
				reapTimedOutGit(res.pid, marker, startedAt);
			}
			return undefined;
		}
		return typeof res.stdout === "string" ? res.stdout.trim() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Runs git config and tells "this key is unset" (exit 1, git's answer)
 * apart from "git broke" (malformed config, unreadable git dir, timeout): the
 * first is a real answer, the second means nothing about the alias can be
 * known, so callers fail closed.
 */
function readGitConfigValue(args: string[], cwd: string, opts?: ExecGitOptions): { value: string | undefined; failed: boolean } {
	const timeout = opts?.timeoutMs ?? GIT_TIMEOUT_MS;
	const { env, marker } = gitCallEnv();
	const execOpts: ExecFileSyncOptions = {
		cwd,
		encoding: "utf8",
		timeout,
		windowsHide: true,
		stdio: ["ignore", "pipe", "ignore"],
		env,
	};
	if (opts?.execFileSyncFn) {
		try {
			const out = opts.execFileSyncFn("git", args, execOpts);
			const text = typeof out === "string" ? out : out.toString("utf8");
			return { value: text.trim(), failed: false };
		} catch (err) {
			const status = (err as { status?: unknown } | null)?.status;
			return { value: undefined, failed: status !== 1 };
		}
	}
	try {
		const startedAt = Date.now();
		const res = spawnSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout,
			windowsHide: true,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "ignore"],
			env,
			...(process.platform !== "win32" ? { detached: true } : {}),
		});
		if (res.error) {
			if ((res.error as NodeJS.ErrnoException).code === "ETIMEDOUT" && typeof res.pid === "number" && res.pid > 0) {
				reapTimedOutGit(res.pid, marker, startedAt);
			}
			return { value: undefined, failed: true };
		}
		if (res.status === 0) {
			return { value: typeof res.stdout === "string" ? res.stdout.trim() : undefined, failed: false };
		}
		return { value: undefined, failed: res.status !== 1 };
	} catch {
		return { value: undefined, failed: true };
	}
}

/**
 * A path made absolute with symlinks resolved as far as the filesystem
 * allows: the deepest existing ancestor is realpath'd and the remainder
 * appended (write targets often do not exist yet).
 */
export function normalizeRealPath(p: string, realpath: (p: string) => string = fs.realpathSync, reachable: Reachable = defaultReachable): string {
	const abs = path.resolve(p);
	// A path on a host that does not answer is not opened: its spelling is all there is (see isUnreachableNetworkPath).
	if (isUnreachableNetworkPath(p, reachable) || isUnreachableNetworkPath(abs, reachable)) return abs;
	try {
		return realpath(abs);
	} catch {
		// Fall through to the ancestor walk.
	}
	let cur = abs;
	const rest: string[] = [];
	for (;;) {
		const parent = path.dirname(cur);
		if (parent === cur) return abs;
		rest.unshift(path.basename(cur));
		cur = parent;
		try {
			return path.join(realpath(cur), ...rest);
		} catch {
			// Keep walking up.
		}
	}
}

/**
 * One spelling for a path the guardrails compare across sources (a tool
 * cwd, git's output, a stored verify record): realpath'd as far as the
 * filesystem answers, then normalized for comparison. macOS spells its
 * temp dirs `/var/folders/...` while git answers `/private/var/...`
 * (`/var` is a symlink), and a junction/symlinked checkout has the same
 * pair; comparing canonical forms keeps one repo one repo.
 */
export function canonicalPathForCompare(p: string): string {
	return normalizePathForCompare(normalizeRealPath(p));
}

/**
 * Walks up from startDir (realpath'd) to the directory holding a
 * package.json whose name is one of LIVE_PACKAGE_NAMES (shared/platform.ts):
 * the root of the package currently loaded.
 */
export function findPackageRoot(startDir: string): string | undefined {
	let dir = normalizeRealPath(startDir);
	for (;;) {
		try {
			const text = fs.readFileSync(path.join(dir, "package.json"), "utf8");
			const parsed: unknown = JSON.parse(text);
			const name = parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).name : undefined;
			if (typeof name === "string" && LIVE_PACKAGE_NAMES.includes(name)) return dir;
		} catch {
			// No (readable) package.json here; keep walking up.
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** Test seam and override options for cached git queries (isolated by argument, not env). */
export interface GitCacheOptions {
	cacheFile?: string;
	execGitFn?: (args: string[], cwd: string) => string | undefined;
	now?: () => number;
	disableCache?: boolean;
}

interface WorktreeFingerprint {
	hash: string;
	gitDirId: string;
	commonDirId: string;
	gitDirPath: string;
	commonDirPath: string;
}

interface CachedRepoPaths {
	root: string;
	gitDir: string;
	commonDir: string;
}

interface CachedWorktreeEntry {
	canonicalKey: string;
	fingerprint: string;
	at: number;
	isMain?: boolean;
	repo?: CachedRepoPaths;
}

const WORKTREE_CACHE_VERSION = 1;
const WORKTREE_CACHE_MAX_ENTRIES = 32;
const WORKTREE_CACHE_MAX_BYTES = 256 * 1024;
const WORKTREE_CACHE_TTL_MS = 5 * 60 * 1000;
const WORKTREE_CLOCK_SKEW_MS = 5_000;
const SMALL_GIT_FILE_MAX_BYTES = 4096;
const GIT_CONFIG_MAX_BYTES = 64 * 1024;
const HEAD_HEX_RE = /^[0-9a-f]{40,64}$/i;
const GIT_REPO_ENV_RE =
	/^GIT_(?:DIR|COMMON_DIR|WORK_TREE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_SYSTEM)$/i;

const memoryWorktreeCache = new Map<string, CachedWorktreeEntry>();

function isPlainRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hasGitRepoOverrideEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	for (const key of Object.keys(env)) {
		if (GIT_REPO_ENV_RE.test(key) && env[key] !== undefined) return true;
	}
	return false;
}

function defaultWorktreeCacheFile(): string {
	const stateDir = process.env.XIEGENT_STATE_DIR?.trim();
	const base = stateDir && stateDir !== "" ? stateDir : path.join(homedir(), ".xiegent");
	return path.join(base, "agy-state", "_shared", "git-worktree-cache.json");
}

/** Canonical path spelling with Windows 8.3 short names and symlinks expanded. */
function canonicalCacheKey(p: string): string {
	const abs = path.resolve(p);
	if (isUnreachableNetworkPath(p) || isUnreachableNetworkPath(abs)) return normalizePathForCompare(abs);
	let real = abs;
	try {
		real = fs.realpathSync.native(abs);
	} catch {
		real = normalizeRealPath(abs);
	}
	if (process.platform === "win32") real = real.replace(/^\\\\\?\\(?!UNC\\)/i, "");
	return normalizePathForCompare(real);
}

function statId(st: fs.BigIntStats): string | undefined {
	if (st.ino === 0n) return undefined;
	return `${st.dev}:${st.ino}`;
}

function lstatDirId(dir: string): string | undefined {
	try {
		const st = fs.lstatSync(dir, { bigint: true });
		if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
		return statId(st);
	} catch {
		return undefined;
	}
}

function statDirId(dir: string): string | undefined {
	try {
		const st = fs.statSync(dir, { bigint: true });
		if (!st.isDirectory()) return undefined;
		return statId(st);
	} catch {
		return undefined;
	}
}

function readRegularSmallFile(file: string, maxBytes: number): { id: string; text: string } | undefined {
	try {
		const st = fs.lstatSync(file, { bigint: true });
		if (st.isSymbolicLink() || !st.isFile() || st.size > BigInt(maxBytes)) return undefined;
		const id = statId(st);
		if (id === undefined) return undefined;
		return { id, text: fs.readFileSync(file, "utf8") };
	} catch {
		return undefined;
	}
}

function gitConfigEnvScope(env: NodeJS.ProcessEnv = process.env): string {
	const globalCfg = env.GIT_CONFIG_GLOBAL ?? "";
	const noSystem = env.GIT_CONFIG_NOSYSTEM ?? "";
	let globalStat = "";
	if (globalCfg !== "") {
		try {
			const st = fs.statSync(globalCfg, { bigint: true });
			globalStat = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
		} catch {
			globalStat = "missing";
		}
	}
	return `${globalCfg}\0${globalStat}\0${noSystem}`;
}

/**
 * Collects a verifiable filesystem fingerprint for standard main (.git dir without commondir)
 * and standard linked worktrees (.git file pointing to a gitdir with commondir and back-pointer).
 * Returns undefined for --separate-git-dir checkouts, symlinks, missing/deleted/moved worktrees,
 * sub-directories without a direct .git entry, or any ambiguous state so callers fall back to git.
 */
function collectWorktreeFingerprint(root: string): WorktreeFingerprint | undefined {
	if (typeof root !== "string" || root.trim() === "" || root.includes("\0")) return undefined;
	if (isUnreachableNetworkPath(root)) return undefined;
	const absRoot = path.resolve(root);
	if (isUnreachableNetworkPath(absRoot)) return undefined;

	const rootId = statDirId(absRoot);
	if (rootId === undefined) return undefined;

	const dotGitPath = path.join(absRoot, ".git");
	let dotGitStat: fs.BigIntStats;
	try {
		dotGitStat = fs.lstatSync(dotGitPath, { bigint: true });
	} catch {
		return undefined;
	}
	if (dotGitStat.isSymbolicLink()) return undefined;
	const dotGitId = statId(dotGitStat);
	if (dotGitId === undefined) return undefined;

	const configScope = gitConfigEnvScope();

	if (dotGitStat.isDirectory()) {
		try {
			const headSt = fs.lstatSync(path.join(dotGitPath, "HEAD"), { bigint: true });
			if (headSt.isSymbolicLink() || !headSt.isFile()) return undefined;
		} catch {
			return undefined;
		}
		// Standard main worktree must not have a commondir file inside .git.
		try {
			fs.lstatSync(path.join(dotGitPath, "commondir"));
			return undefined;
		} catch (err) {
			if ((err as { code?: unknown } | null)?.code !== "ENOENT") return undefined;
		}
		const cfg = readRegularSmallFile(path.join(dotGitPath, "config"), GIT_CONFIG_MAX_BYTES);
		if (cfg === undefined) return undefined;
		const hash = sha256Hex(
			JSON.stringify({
				v: WORKTREE_CACHE_VERSION,
				kind: "dir",
				rootId,
				dotGitId,
				cfgHash: sha256Hex(cfg.text),
				configScope,
			}),
		);
		return {
			hash,
			gitDirId: dotGitId,
			commonDirId: dotGitId,
			gitDirPath: dotGitPath,
			commonDirPath: dotGitPath,
		};
	}

	if (dotGitStat.isFile()) {
		const dotGitFile = readRegularSmallFile(dotGitPath, SMALL_GIT_FILE_MAX_BYTES);
		if (dotGitFile === undefined) return undefined;
		const match = /^gitdir:\s*([^\r\n]+?)\s*(?:\r?\n)?$/.exec(dotGitFile.text);
		if (!match) return undefined;
		const targetRaw = match[1].trim();
		if (targetRaw === "" || targetRaw.includes("\0")) return undefined;
		const targetGitDir = path.resolve(absRoot, targetRaw);
		const targetId = lstatDirId(targetGitDir);
		if (targetId === undefined) return undefined;

		// A --separate-git-dir main worktree (or submodule) has no commondir file here:
		// return undefined so the caller falls back to the real git invocation.
		const commondirFile = readRegularSmallFile(path.join(targetGitDir, "commondir"), SMALL_GIT_FILE_MAX_BYTES);
		if (commondirFile === undefined) return undefined;
		const commondirRaw = commondirFile.text.trim();
		if (commondirRaw === "" || commondirRaw.includes("\0")) return undefined;

		const gitdirBack = readRegularSmallFile(path.join(targetGitDir, "gitdir"), SMALL_GIT_FILE_MAX_BYTES);
		if (gitdirBack === undefined) return undefined;
		const backTarget = path.resolve(targetGitDir, gitdirBack.text.trim());
		if (canonicalCacheKey(backTarget) !== canonicalCacheKey(dotGitPath)) return undefined;

		const commonGitDir = path.resolve(targetGitDir, commondirRaw);
		const commonId = lstatDirId(commonGitDir);
		if (commonId === undefined) return undefined;

		const cfg = readRegularSmallFile(path.join(commonGitDir, "config"), GIT_CONFIG_MAX_BYTES);
		if (cfg === undefined) return undefined;

		const hash = sha256Hex(
			JSON.stringify({
				v: WORKTREE_CACHE_VERSION,
				kind: "linked",
				rootId,
				dotGitId: dotGitFile.id,
				dotGitText: dotGitFile.text,
				targetId,
				commondirText: commondirRaw,
				gitdirBackText: gitdirBack.text,
				commonId,
				cfgHash: sha256Hex(cfg.text),
				configScope,
			}),
		);
		return {
			hash,
			gitDirId: targetId,
			commonDirId: commonId,
			gitDirPath: targetGitDir,
			commonDirPath: commonGitDir,
		};
	}

	return undefined;
}

function parseEntry(raw: unknown): CachedWorktreeEntry | undefined {
	if (!isPlainRecord(raw)) return undefined;
	if (typeof raw.canonicalKey !== "string" || raw.canonicalKey === "") return undefined;
	if (typeof raw.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(raw.fingerprint)) return undefined;
	if (typeof raw.at !== "number" || !Number.isFinite(raw.at) || raw.at < 0) return undefined;
	const entry: CachedWorktreeEntry = {
		canonicalKey: raw.canonicalKey,
		fingerprint: raw.fingerprint,
		at: raw.at,
	};
	if (raw.isMain !== undefined) {
		if (typeof raw.isMain !== "boolean") return undefined;
		entry.isMain = raw.isMain;
	}
	if (raw.repo !== undefined) {
		if (!isPlainRecord(raw.repo)) return undefined;
		const { root, gitDir, commonDir } = raw.repo;
		if (
			typeof root !== "string" ||
			root === "" ||
			typeof gitDir !== "string" ||
			gitDir === "" ||
			typeof commonDir !== "string" ||
			commonDir === ""
		) {
			return undefined;
		}
		entry.repo = { root, gitDir, commonDir };
	}
	return entry;
}

function readDiskWorktreeCache(cacheFile: string): Record<string, CachedWorktreeEntry> {
	try {
		const st = fs.lstatSync(cacheFile, { bigint: true });
		if (st.isSymbolicLink() || !st.isFile() || st.size > BigInt(WORKTREE_CACHE_MAX_BYTES)) return {};
		const parsed: unknown = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		if (!isPlainRecord(parsed) || parsed.version !== WORKTREE_CACHE_VERSION || !isPlainRecord(parsed.entries)) return {};
		const out: Record<string, CachedWorktreeEntry> = {};
		for (const [k, v] of Object.entries(parsed.entries)) {
			const entry = parseEntry(v);
			if (entry && entry.canonicalKey === k) out[k] = entry;
		}
		return out;
	} catch {
		return {};
	}
}

function isFreshEntry(entry: CachedWorktreeEntry, expectedKey: string, expectedFp: string, now: number): boolean {
	if (entry.canonicalKey !== expectedKey || entry.fingerprint !== expectedFp) return false;
	if (entry.at > now + WORKTREE_CLOCK_SKEW_MS) return false;
	return now - entry.at <= WORKTREE_CACHE_TTL_MS;
}

function rememberInMemory(memKey: string, entry: CachedWorktreeEntry): void {
	if (memoryWorktreeCache.size >= WORKTREE_CACHE_MAX_ENTRIES * 2 && !memoryWorktreeCache.has(memKey)) {
		const oldest = memoryWorktreeCache.keys().next().value;
		if (oldest !== undefined) memoryWorktreeCache.delete(oldest);
	}
	memoryWorktreeCache.set(memKey, entry);
}

function lookupWorktreeCache(
	cacheFile: string,
	canonicalKey: string,
	fp: WorktreeFingerprint,
	now: number,
): CachedWorktreeEntry | undefined {
	const memKey = `${cacheFile}\0${canonicalKey}`;
	const mem = memoryWorktreeCache.get(memKey);
	if (mem && isFreshEntry(mem, canonicalKey, fp.hash, now)) return mem;

	const disk = readDiskWorktreeCache(cacheFile);
	const entry = Object.hasOwn(disk, canonicalKey) ? disk[canonicalKey] : undefined;
	if (!entry || !isFreshEntry(entry, canonicalKey, fp.hash, now)) return undefined;
	rememberInMemory(memKey, entry);
	return entry;
}

function writeWorktreeCacheEntry(
	cacheFile: string,
	canonicalKey: string,
	fp: WorktreeFingerprint,
	now: number,
	patch: { isMain?: boolean; repo?: CachedRepoPaths },
): void {
	const memKey = `${cacheFile}\0${canonicalKey}`;
	const prevDisk = readDiskWorktreeCache(cacheFile);
	const prev = Object.hasOwn(prevDisk, canonicalKey) ? prevDisk[canonicalKey] : undefined;
	const base: CachedWorktreeEntry =
		prev && prev.fingerprint === fp.hash
			? { ...prev, at: now }
			: { canonicalKey, fingerprint: fp.hash, at: now };
	const nextEntry: CachedWorktreeEntry = {
		...base,
		...(patch.isMain !== undefined ? { isMain: patch.isMain } : {}),
		...(patch.repo !== undefined ? { repo: patch.repo } : {}),
	};
	rememberInMemory(memKey, nextEntry);

	try {
		const dir = path.dirname(cacheFile);
		fs.mkdirSync(dir, { recursive: true });
		try {
			const existing = fs.lstatSync(cacheFile);
			if (existing.isSymbolicLink() || !existing.isFile()) return;
		} catch (err) {
			if ((err as { code?: unknown } | null)?.code !== "ENOENT") return;
		}
		const merged: Record<string, CachedWorktreeEntry> = {};
		for (const [k, v] of Object.entries(prevDisk)) {
			if (v.at <= now + WORKTREE_CLOCK_SKEW_MS && now - v.at <= WORKTREE_CACHE_TTL_MS) merged[k] = v;
		}
		merged[canonicalKey] = nextEntry;
		const keepKeys = Object.keys(merged)
			.sort((a, b) => merged[b].at - merged[a].at)
			.slice(0, WORKTREE_CACHE_MAX_ENTRIES);
		const trimmed = Object.fromEntries(keepKeys.map((k) => [k, merged[k]]));
		const tmp = `${cacheFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify({ version: WORKTREE_CACHE_VERSION, entries: trimmed }));
			fs.renameSync(tmp, cacheFile);
		} catch {
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				// Ignore cleanup failures.
			}
		}
	} catch {
		// Cache writes are best-effort and must never affect guard verdicts.
	}
}

function readLooseHead(gitDir: string, commonDir: string): string | undefined {
	const headFile = readRegularSmallFile(path.join(gitDir, "HEAD"), SMALL_GIT_FILE_MAX_BYTES);
	if (headFile === undefined) return undefined;
	const text = headFile.text.trim();
	if (HEAD_HEX_RE.test(text)) return text.toLowerCase();
	if (!text.startsWith("ref:")) return undefined;
	const refName = text.slice(4).trim();
	if (!refName.startsWith("refs/") || refName.includes("..") || refName.includes("\\") || refName.includes("\0")) return undefined;
	const refFile = readRegularSmallFile(path.join(commonDir, ...refName.split("/")), 256);
	if (refFile === undefined) return undefined;
	const refVal = refFile.text.trim();
	return HEAD_HEX_RE.test(refVal) ? refVal.toLowerCase() : undefined;
}

/** What the filesystem alone says about a folder: a standard main or linked worktree, no repository, or "ask git". */
export type WorktreeFsKind = "main" | "linked" | "not-repo" | "unknown";

function isPlainDir(dir: string): boolean {
	try {
		const st = fs.lstatSync(dir);
		return !st.isSymbolicLink() && st.isDirectory();
	} catch {
		return false;
	}
}

function hasValidHeadFile(file: string): boolean {
	const head = readRegularSmallFile(file, SMALL_GIT_FILE_MAX_BYTES);
	if (head === undefined) return false;
	const text = head.text.trim();
	return HEAD_HEX_RE.test(text) || /^ref:\s*refs\/\S+$/.test(text);
}

/**
 * A git dir git itself accepts as the repository of a main worktree: HEAD, objects/ and refs/ (git's
 * is_git_directory needs all three; a `.git` holding HEAD and objects/ but no refs/ is no repository to git),
 * and no commondir (that file makes it a linked worktree's git dir).
 */
function isStandardMainGitDir(dir: string): boolean {
	if (!hasValidHeadFile(path.join(dir, "HEAD"))) return false;
	if (!isPlainDir(path.join(dir, "objects")) || !isPlainDir(path.join(dir, "refs"))) return false;
	try {
		fs.lstatSync(path.join(dir, "commondir"));
		return false;
	} catch (err) {
		return (err as { code?: unknown } | null)?.code === "ENOENT";
	}
}

/**
 * Classifies root from filesystem metadata alone, without running git. Only layouts whose answer is certain are
 * named: a standard main worktree (`.git` directory, see isStandardMainGitDir), a standard linked worktree (a `.git`
 * file pointing at `<common>/worktrees/<name>` whose gitdir file points back, with a valid common git dir), and a
 * folder with no `.git` and no git dir in it or any ancestor. Everything else - git env overrides, symlinks,
 * --separate-git-dir, submodules, bare repositories, sub-folders of a repository, a `.git` git would reject or
 * read differently - is "unknown", and the caller asks git.
 */
export function classifyWorktreeFromFs(root: string, env: NodeJS.ProcessEnv = process.env): WorktreeFsKind {
	if (typeof root !== "string" || root.trim() === "" || root.includes("\0")) return "unknown";
	// A path on a host that does not answer is not opened (see isUnreachableNetworkPath): git could not answer either.
	if (isUnreachableNetworkPath(root)) return "not-repo";
	const absRoot = path.resolve(root);
	if (isUnreachableNetworkPath(absRoot)) return "not-repo";

	// A folder that is not there (or a file) is no worktree whatever the env says: git could not even start in it.
	try {
		if (!fs.statSync(absRoot).isDirectory()) return "not-repo";
	} catch (err) {
		const code = (err as { code?: unknown } | null)?.code;
		return code === "ENOENT" || code === "ENOTDIR" ? "not-repo" : "unknown";
	}
	if (hasGitRepoOverrideEnv(env)) return "unknown";

	const dotGitPath = path.join(absRoot, ".git");
	let dotGitStat: fs.Stats;
	try {
		dotGitStat = fs.lstatSync(dotGitPath);
	} catch (err) {
		if ((err as { code?: unknown } | null)?.code !== "ENOENT") return "unknown";
		// No `.git` here. git's discovery also takes a folder that is itself a git dir (a bare repository, or the
		// inside of a `.git`), then walks up: any `.git` or HEAD on the way means git might find a repository.
		let cur = normalizeRealPath(absRoot);
		for (;;) {
			for (const marker of ["HEAD", ".git"]) {
				try {
					fs.lstatSync(path.join(cur, marker));
					return "unknown";
				} catch (ancErr) {
					if ((ancErr as { code?: unknown } | null)?.code !== "ENOENT") return "unknown";
				}
			}
			const parent = path.dirname(cur);
			if (parent === cur) return "not-repo";
			cur = parent;
		}
	}

	if (dotGitStat.isSymbolicLink()) return "unknown";
	if (dotGitStat.isDirectory()) return isStandardMainGitDir(dotGitPath) ? "main" : "unknown";
	if (!dotGitStat.isFile()) return "unknown";

	const dotGitFile = readRegularSmallFile(dotGitPath, SMALL_GIT_FILE_MAX_BYTES);
	if (dotGitFile === undefined) return "unknown";
	const match = /^gitdir:\s*([^\r\n]+?)\s*(?:\r?\n)?$/.exec(dotGitFile.text);
	if (!match) return "unknown";
	const targetRaw = match[1].trim();
	if (targetRaw === "" || targetRaw.includes("\0")) return "unknown";
	const targetGitDir = path.resolve(absRoot, targetRaw);
	if (isUnreachableNetworkPath(targetGitDir) || !isPlainDir(targetGitDir)) return "unknown";
	if (!hasValidHeadFile(path.join(targetGitDir, "HEAD"))) return "unknown";

	// A linked worktree's git dir carries commondir and a gitdir back-pointer; --separate-git-dir and submodules do not.
	const commondirFile = readRegularSmallFile(path.join(targetGitDir, "commondir"), SMALL_GIT_FILE_MAX_BYTES);
	if (commondirFile === undefined) return "unknown";
	const commondirRaw = commondirFile.text.trim();
	if (commondirRaw === "" || commondirRaw.includes("\0")) return "unknown";
	const backFile = readRegularSmallFile(path.join(targetGitDir, "gitdir"), SMALL_GIT_FILE_MAX_BYTES);
	if (backFile === undefined) return "unknown";
	const backRaw = backFile.text.trim();
	if (backRaw === "" || backRaw.includes("\0")) return "unknown";
	if (canonicalCacheKey(path.resolve(targetGitDir, backRaw)) !== canonicalCacheKey(dotGitPath)) return "unknown";

	const commonGitDir = path.resolve(targetGitDir, commondirRaw);
	if (isUnreachableNetworkPath(commonGitDir) || !isPlainDir(commonGitDir)) return "unknown";
	if (!isStandardMainGitDir(commonGitDir)) return "unknown";
	const canonTarget = canonicalCacheKey(targetGitDir);
	const worktreesPrefix = `${canonicalCacheKey(commonGitDir)}/worktrees/`;
	if (!canonTarget.startsWith(worktreesPrefix) || canonTarget.length <= worktreesPrefix.length) return "unknown";
	return "linked";
}

/** One git run's outcome as the main-worktree probe reads it. `errorCode` is set when git did not run to an exit. */
interface GitProbeResult {
	status: number | null;
	stdout: string;
	stderr: string;
	errorCode?: string;
}

export type GitProbeFn = (args: string[], cwd: string, timeoutMs: number) => GitProbeResult;

/**
 * Runs git once for the main-worktree probe: stderr kept (in the C locale, so its wording can be read), under
 * `baseEnv` so git sees the same environment the filesystem check was given.
 */
function defaultGitProbe(args: string[], cwd: string, timeoutMs: number, baseEnv: NodeJS.ProcessEnv = process.env): GitProbeResult {
	const { env, marker } = gitCallEnv(baseEnv);
	env.LC_ALL = "C";
	env.LANG = "C";
	delete env.LANGUAGE;
	const startedAt = Date.now();
	try {
		const res = spawnSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: timeoutMs,
			windowsHide: true,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "pipe"],
			env,
			...(process.platform !== "win32" ? { detached: true } : {}),
		});
		const errorCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? (res.error ? "ERROR" : undefined);
		if (errorCode === "ETIMEDOUT" && typeof res.pid === "number" && res.pid > 0) reapTimedOutGit(res.pid, marker, startedAt);
		return {
			status: res.status,
			stdout: typeof res.stdout === "string" ? res.stdout : "",
			stderr: typeof res.stderr === "string" ? res.stderr : "",
			...(errorCode !== undefined ? { errorCode } : {}),
		};
	} catch (err) {
		return { status: null, stdout: "", stderr: "", errorCode: String((err as { code?: unknown } | null)?.code ?? "ERROR") };
	}
}

/**
 * git's own "this folder is no repository" answers (exit 128): nothing found, a `.git` file whose git dir is gone
 * (a linked worktree whose main repository was deleted), or a `.git` file git cannot parse.
 */
const GIT_NOT_A_REPO_RE = /not a git repository|gitfile does not point to a valid repository|invalid gitfile format/i;

/**
 * True when the repository `dir` is in keeps its data in a folder that is not named `.git` (`git init --separate-git-dir`, a `.git` that is a
 * symlink, a bare repository), or when git cannot say: a rule about the name `.git` does not cover it.
 */
export function gitFolderHasOtherName(dir: string): boolean {
	const otherName = (env: NodeJS.ProcessEnv): boolean => {
		const res = defaultGitProbe(["rev-parse", "--git-dir", "--git-common-dir"], dir, GIT_TIMEOUT_MS, env);
		if (res.errorCode !== undefined || res.status !== 0) return !(res.status === 128 && GIT_NOT_A_REPO_RE.test(res.stderr));
		// Not trimmed: `.git ` is another name.
		const folders = res.stdout.split("\n").filter((line) => line !== "");
		return folders.length !== 2 || !folders.every((folder) => isGitDirOrVerifyPath(normalizeRealPath(path.resolve(dir, folder))));
	};
	if (otherName(process.env)) return true;
	// With one of these set, git answered for the repository they name, or for none: ask for the one `dir` lies in too.
	const named = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"].filter((name) => process.env[name] !== undefined);
	return named.length > 0 && otherName({ ...process.env, ...Object.fromEntries(named.map((name) => [name, undefined])) });
}

export interface MainWorktreeOptions {
	/** The git runner for a layout the filesystem cannot classify (tests pass a slow or failing one). */
	gitProbeFn?: GitProbeFn;
	timeoutMs?: number;
	/** The environment both the filesystem check and the default git run see (this process's by default). */
	env?: NodeJS.ProcessEnv;
}

/** "main" / "not-main" when the filesystem or git answered; "unknown" when git could not (timeout, no git, odd output). */
export type MainWorktreeVerdict = "main" | "not-main" | "unknown";

/**
 * Whether root is the main worktree of its repo (`git rev-parse --git-dir` and `--git-common-dir` resolve to the
 * same directory; a linked worktree's git dir is <main>/.git/worktrees/<name> while its common dir is <main>/.git).
 * A standard layout is read from the filesystem with no git process; any other layout runs git once. A git that
 * times out, cannot start, or answers in a way this cannot read gives "unknown", never "not-main": the live guard
 * reads that as "keep protecting".
 */
export function mainWorktreeVerdict(root: string, opts: MainWorktreeOptions = {}): MainWorktreeVerdict {
	const kind = classifyWorktreeFromFs(root, opts.env);
	if (kind === "main") return "main";
	if (kind === "linked" || kind === "not-repo") return "not-main";
	// No folder named: git would run in this process's cwd and answer for the wrong folder.
	if (typeof root !== "string" || root.trim() === "" || root.includes("\0")) return "unknown";

	const absRoot = path.resolve(root);
	const probe: GitProbeFn = opts.gitProbeFn ?? ((args, cwd, timeoutMs) => defaultGitProbe(args, cwd, timeoutMs, opts.env ?? process.env));
	let res: GitProbeResult;
	try {
		res = probe(["rev-parse", "--git-dir", "--git-common-dir"], absRoot, opts.timeoutMs ?? GIT_TIMEOUT_MS);
	} catch {
		return "unknown";
	}
	if (res.errorCode !== undefined) return "unknown";
	if (res.status === 0) {
		const lines = res.stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l !== "");
		if (lines.length !== 2) return "unknown";
		const a = canonicalPathForCompare(path.resolve(absRoot, lines[0]));
		const b = canonicalPathForCompare(path.resolve(absRoot, lines[1]));
		return a === b ? "main" : "not-main";
	}
	if (res.status === 128 && GIT_NOT_A_REPO_RE.test(res.stderr)) return "not-main";
	// Dubious ownership, a corrupt config, any other failure: git gave no answer about this folder.
	return "unknown";
}

/**
 * True when root is a main worktree or git could not tell (fail closed: the live guard keeps protecting a root it
 * cannot classify). False only when the filesystem or git says it is a linked worktree or no repository.
 */
export function isMainWorktree(root: string, opts: MainWorktreeOptions = {}): boolean {
	return mainWorktreeVerdict(root, opts) !== "not-main";
}

/** The real path of the file an `edit` or `write` call changes. */
export function resolveToolPath(raw: string, cwd: string, toolName: string): string {
	return normalizeRealPath(piToolTarget(toolName, raw, cwd));
}

/** Optional `--git-dir` / `--work-tree` of an invocation: git then reads that repo, not the cwd's. */
export interface RepoTarget {
	gitDir?: string;
	workTree?: string;
}

/** `--git-dir` / `--work-tree` as git global options, in order. */
function targetGitArgs(target: RepoTarget): string[] {
	const args: string[] = [];
	if (target.gitDir !== undefined) args.push(`--git-dir=${target.gitDir}`);
	if (target.workTree !== undefined) args.push(`--work-tree=${target.workTree}`);
	return args;
}

/**
 * Raw value of `alias.<name>` as git config reports it in this directory,
 * with the same reading of exit 1 as `gitAliasResolvesToPush`. `failed`
 * carries "git could not answer" (unreadable config), which callers must
 * treat as unknown rather than as an undefined alias.
 */
export function readGitAliasValue(
	dir: string,
	alias: string,
	target: RepoTarget = {},
	opts?: ExecGitOptions,
): { value: string | undefined; failed: boolean } {
	return readGitConfigValue([...targetGitArgs(target), "config", "--get", `alias.${alias.toLowerCase()}`], dir, opts);
}

type AliasKind = "push" | "not-push" | "unknown";

/**
 * True when `git <alias>` aimed at this target resolves to a push: alias
 * values are classified the way git splits them (shell quoting stripped,
 * `!` shell bodies re-parsed, chains followed through repo/global config) -
 * `alias.pub "'push'"` runs a push. A name with no alias definition is not a
 * push (git exits with "not a git command"), but every value that cannot be
 * resolved - empty, cyclic, a body hiding its command, or a config git
 * cannot read - is (fail closed). Read-only: one `git config --get` per
 * chain step.
 */
export function gitAliasResolvesToPush(
	dir: string,
	alias: string,
	target: RepoTarget = {},
	opts?: ExecGitOptions,
	/** Reads `alias.<name>` in `dir` (a reader shared within one tool call); used only when `target` sets no git dir or work tree. */
	readAlias?: (name: string, dir: string) => { value: string | undefined; failed: boolean },
): boolean {
	const gitArgs = targetGitArgs(target);
	const seen = new Set<string>();
	const resolve = (name: string, depth: number): AliasKind => {
		const key = name.toLowerCase();
		if (depth > 8 || seen.has(key)) return "unknown";
		seen.add(key);
		const { value, failed } =
			readAlias !== undefined && gitArgs.length === 0 ? readAlias(key, dir) : readGitConfigValue([...gitArgs, "config", "--get", `alias.${key}`], dir, opts);
		if (failed) return "unknown";
		if (value === undefined) return "not-push";
		const classified = classifyGitAliasValue(value);
		if (classified.kind !== "alias") return classified.kind;
		const kinds = classified.names.map((next) => resolve(next, depth + 1));
		if (kinds.includes("push")) return "push";
		return kinds.includes("unknown") ? "unknown" : "not-push";
	};
	const kind = resolve(alias, 0);
	return kind !== "not-push";
}

/**
 * Worktree root a git dir belongs to, or undefined: `<root>/.git` (also
 * `<git-common-dir>/worktrees/<name>` through its `gitdir` pointer).
 */
function worktreeRootOfGitDir(gitDir: string): string | undefined {
	if (path.basename(gitDir) === ".git") return normalizeRealPath(path.dirname(gitDir));
	try {
		const pointer = fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim();
		if (pointer === "") return undefined;
		const dotGit = path.resolve(gitDir, pointer);
		return path.basename(dotGit) === ".git" ? normalizeRealPath(path.dirname(dotGit)) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Root of the repo an invocation aims at, from its effective git dir.
 * git's own --show-toplevel reports the cwd when only a git dir is given
 * (that is git's work tree then), and a `--work-tree` alone leaves the
 * repository where the cwd finds it - so the git dir decides, and only a
 * layout it cannot map falls back to --work-tree / --show-toplevel.
 */
function targetRoot(toplevel: string, gitDir: string, target: RepoTarget): string {
	return worktreeRootOfGitDir(gitDir) ?? (target.workTree === undefined ? normalizeRealPath(toplevel) : normalizeRealPath(target.workTree));
}

/** Repo facts for one directory: worktree root, this worktree's git dir, HEAD sha. */
export interface RepoInfo {
	root: string;
	gitDir: string;
	head: string;
}

/**
 * Resolves the repo an invocation targets. The git dir is the per-worktree
 * one (--absolute-git-dir), so a verify record written there is shared by
 * every process working in the same worktree and by no other worktree.
 * `--git-dir`/`--work-tree` (or GIT_DIR/GIT_WORK_TREE) override the cwd's
 * repo, so `git --git-dir=<B>/.git push` is judged against B. Undefined when
 * the target is not in a repo or HEAD cannot be read.
 */
export function resolveRepo(dir: string, target: RepoTarget = {}, opts: GitCacheOptions = {}): RepoInfo | undefined {
	const absDir = path.resolve(dir);
	const runGit = opts.execGitFn ?? execGit;
	const hasExplicitTarget = target.gitDir !== undefined || target.workTree !== undefined;
	const useCache = !hasExplicitTarget && !opts.disableCache && !isOff("XIEGENT_GIT_CACHE") && !hasGitRepoOverrideEnv();
	let cacheFile = "";
	let canonicalKey = "";
	let fp: WorktreeFingerprint | undefined;
	const now = (opts.now ?? Date.now)();

	if (useCache) {
		fp = collectWorktreeFingerprint(absDir);
		if (fp !== undefined) {
			cacheFile = opts.cacheFile ?? defaultWorktreeCacheFile();
			canonicalKey = canonicalCacheKey(absDir);
			const cached = lookupWorktreeCache(cacheFile, canonicalKey, fp, now);
			if (cached?.repo !== undefined) {
				const { root, gitDir, commonDir } = cached.repo;
				if (
					canonicalCacheKey(root) === canonicalKey &&
					lstatDirId(gitDir) === fp.gitDirId &&
					lstatDirId(commonDir) === fp.commonDirId
				) {
					const head = readLooseHead(gitDir, commonDir);
					if (head !== undefined) {
						return { root, gitDir, head };
					}
				}
			}
		}
	}

	const storeAndReturn = (info: RepoInfo): RepoInfo => {
		if (useCache && fp !== undefined) {
			if (canonicalCacheKey(info.root) === canonicalKey && lstatDirId(info.gitDir) === fp.gitDirId) {
				const commonDir = normalizeRealPath(fp.commonDirPath);
				if (lstatDirId(commonDir) === fp.commonDirId) {
					writeWorktreeCacheEntry(cacheFile, canonicalKey, fp, now, {
						repo: { root: info.root, gitDir: info.gitDir, commonDir },
					});
				}
			}
		}
		return info;
	};

	const gitArgs = targetGitArgs(target);
	const combined = [...gitArgs, "rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD"];
	let out: string | undefined;
	let notARepo = false;
	if (opts.execGitFn !== undefined) out = runGit(combined, absDir);
	else {
		// stderr is read only to learn that this is no repository: the three single runs below would say the same.
		const res = defaultGitProbe(combined, absDir, GIT_TIMEOUT_MS);
		if (res.errorCode === undefined && res.status === 0) out = res.stdout.trim();
		notARepo = res.status === 128 && GIT_NOT_A_REPO_RE.test(res.stderr);
	}
	if (notARepo) return undefined;
	if (out !== undefined) {
		const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
		if (lines.length >= 3 && /^[0-9a-f]{7,64}$/i.test(lines[2])) {
			return storeAndReturn({
				root: targetRoot(lines[0], normalizeRealPath(lines[1]), target),
				gitDir: normalizeRealPath(lines[1]),
				head: lines[2].toLowerCase(),
			});
		}
	}
	const toplevel = runGit([...gitArgs, "rev-parse", "--show-toplevel"], absDir);
	const gitDirRaw = runGit([...gitArgs, "rev-parse", "--git-dir"], absDir);
	const head = runGit([...gitArgs, "rev-parse", "HEAD"], absDir);
	if (toplevel === undefined || gitDirRaw === undefined || head === undefined) return undefined;
	if (!/^[0-9a-f]{7,64}$/i.test(head)) return undefined;
	const resolvedGitDir = normalizeRealPath(path.resolve(absDir, gitDirRaw));
	return storeAndReturn({
		root: targetRoot(toplevel, resolvedGitDir, target),
		gitDir: resolvedGitDir,
		head: head.toLowerCase(),
	});
}
