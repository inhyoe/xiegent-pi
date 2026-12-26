/**
 * Safe Reaper + Git drift core: reaps only merged, clean, inactive linked worktrees and
 * standalone local branches, and reports local drift without fetching. Deletion of local,
 * unmerged commits, uncommitted changes, live-session worktrees, and Windows node_modules
 * junction targets is what every guard here defends against: any failed or uncertain check
 * preserves (fail-closed). No `@earendil-works/*` runtime imports, and `process.execPath` is
 * never executed — only `execFile("git"|"gh", ...)` with argv arrays, because on Pi-Bolt
 * `execPath` is `pi-bolt.exe`, not node.
 *
 * Cross-process safety rests on three pieces: per-session lease files under
 * `<commonGitDir>/xiegent-leases/<pid>-<sessionToken>.json`, one lifecycle lock
 * (`xiegent-lifecycle.lock`, published by `linkSync`, released by its token owner but never
 * while a mutating child git is in flight, and reclaimed by a non-owner at once when its owner
 * pid is dead, the record names this platform and host, and it says no mutating child git was
 * running, otherwise only once the
 * owner pid is dead, or alive but started after the lock was created (a reused pid, #87), and
 * it is older than STALE_LOCK_MIN_AGE_MS), and branch deletion through
 * `git update-ref --no-deref -d refs/heads/<branch> <expectedSha>` so a ref moved after our
 * last check is rejected atomically instead of deleted.
 *
 * Other agents (Orca workers, agy) hold no lease, so a worktree is also kept while it shows
 * recent activity, and a branch with no commit of its own counts as "not started", not merged,
 * until it has been idle much longer (#95; REAP_MIN_IDLE_MS, REAP_UNSTARTED_MIN_IDLE_MS).
 */
import { execFile, type ExecFileException } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "./flags.ts";
import { redactText } from "./redact.ts";

export const GIT_LIFECYCLE_KEY = Symbol.for("xiegent.git-lifecycle.v1");
export const HANDOFF_KEY = Symbol.for("xiegent.task.handoff");

export const DRIFT_STATUS_KEY = "xiegent-git-drift";
export const MAX_DRIFT_BADGE_CHARS = 48;
export const MAX_DRIFT_ITEMS = 5;
export const MAX_DRIFT_BLOCK_BYTES = 600;
export const MAX_SCANNED_WORKTREES = 20;
/**
 * A non-owner may reclaim a lifecycle lock whose dead owner may have left a mutating child git
 * running (the record is marked, or predates the mark) only when it is older than this. It
 * stands in for "every child git the dead owner started has finished": the longest mutating
 * child git runs under a 10 s timeout, so 5 minutes is a wide margin.
 */
export const STALE_LOCK_MIN_AGE_MS = 5 * 60_000;
/** A reclaim gate older than this is stale even if its pid still answers (see reclaimGateIsStale). */
export const RECLAIM_GATE_MAX_AGE_MS = 60_000;
/**
 * A linked worktree whose last activity (see readWorktreeLastActivityMs) is not older than this
 * is never a reap candidate (#95): another agent (an Orca worker, an agy session) may be using it,
 * and nothing but its files tells us so. A day covers a worker that pauses overnight.
 */
export const REAP_MIN_IDLE_MS = 24 * 60 * 60_000;
/**
 * A branch that never moved since it was created (no commit of its own, see branchNeverMoved) is
 * "not started", not "merged": its tip is an ancestor of origin/main only because it was cut from
 * main. Such a worktree is reaped only after this much inactivity (#95).
 */
export const REAP_UNSTARTED_MIN_IDLE_MS = 7 * 24 * 60 * 60_000;
/**
 * A lock whose owner pid answers is still reclaimable when that process started more than this
 * after the lock's `createdAt`: the real owner wrote `createdAt` after it started, so a later
 * start means the pid was reused by an unrelated process (#87). The margin covers start-time
 * rounding (whole seconds from `ps`, boot-time seconds on Linux) and small clock steps.
 */
export const REUSED_PID_START_SLACK_MS = 5_000;
/**
 * Time limit for the child process that reads another process's start time. The Windows CIM fallback was measured at
 * 5.7 to 6.9 s, so this is about twice that: a busy PC must not turn a readable start time into an unknown one.
 */
export const PROCESS_START_TIME_TIMEOUT_MS = 15_000;

/**
 * Reads a process's start time in epoch milliseconds, or null when it cannot be read. May be
 * synchronous or asynchronous; a throw or rejection counts as null.
 */
export type ProcessStartTimeReader = (pid: number) => number | null | Promise<number | null>;

export interface ActiveWorktreeSnapshot {
	paths: string[];
	branches: string[];
}

export interface ActiveWorktreeProvider {
	snapshot: () => ActiveWorktreeSnapshot;
}

export interface ExecRunnerResult {
	code: number;
	stdout: string;
	stderr: string;
	errorCode?: string;
	timedOut?: boolean;
}

export type ExecRunner = (
	bin: "git" | "gh",
	args: readonly string[],
	opts: { cwd: string; timeoutMs: number },
) => Promise<ExecRunnerResult>;

/** Injectable subset of `node:fs` for tests (options seam only, never environment variables). */
export type GitLifecycleFsOps = Partial<typeof fs>;

export interface ReapReport {
	reapedWorktrees: string[];
	reapedBranches: string[];
	skipped: Array<{ target: string; reason: string }>;
	/** Set when this pass reclaimed a stale lifecycle lock, with what made it stale. */
	reclaimedLock?: { lockPath: string; basis: LockReclaimBasis };
}

/** Why a stale lock was reclaimed: its owner pid is gone, or the pid now names a newer process. */
export type LockReclaimBasis = "owner-dead" | "reused-pid";

export interface DriftSnapshot {
	hasDrift: boolean;
	behind: number;
	unpushedWt: number;
	dirtyWt: number;
	unknownWt: number;
	badgeText?: string;
	contextBlock?: string;
}

export interface GitLifecycleOptions {
	cwd: string;
	exec?: ExecRunner;
	now?: () => number;
	fsOps?: GitLifecycleFsOps;
	pidAlive?: (pid: number) => boolean;
	/** Start-time reader for a live lock owner pid (argument seam; defaults to readProcessStartTime). */
	processStartTime?: ProcessStartTimeReader;
	/** Test seam for the "another live process cwd" input; defaults to process.cwd(). */
	processCwd?: string;
	platform?: string;
	/**
	 * Test seam for a worktree's last activity time (ms since epoch; undefined = unreadable, which
	 * preserves the worktree). Defaults to readWorktreeLastActivityMs over `fsOps`.
	 */
	readActivityMs?: (probe: WorktreeActivityProbe) => number | undefined;
	/** #155 shared dependency store root (argument seam); defaults to ~/.xiegent-worktrees/.node_modules. */
	sharedNodeModulesRoot?: string;
}

export interface WorktreeActivityProbe {
	/** The linked worktree's top-level folder. */
	path: string;
	/** Its per-worktree git dir (`<commonGitDir>/worktrees/<name>`). */
	gitDir: string;
	commonGitDir: string;
	branch: string;
}

export interface LockRecord {
	v: 1;
	pid: number;
	token: string;
	/** "reclaim" marks a reclaim gate (removeStaleUnderGate), never the lifecycle lock itself. */
	role: "reaper" | "activate" | "reclaim";
	createdAt: number;
	/** True while the owner runs a mutating child git; absent in records of older versions. */
	mutating?: boolean;
	/** When `mutating` was last written. The age of the lock counts from here; `createdAt` stays, to tell a reused pid apart. */
	markedAt?: number;
	/** The owner's process.platform and os.hostname(): its pid means something only where both match. */
	platform?: string;
	hostname?: string;
}

/**
 * Sub-reason for `stale-lifecycle-lock`: why a dead owner's lock could not be reclaimed. `reclaim-held`: the lock may
 * be reclaimed, but its reclaim gate is taken, its token cannot name a gate, or its record changed meanwhile.
 */
export type StaleLockBlockDetail = "too-young" | "bad-created-at" | "reclaim-failed" | "reclaim-held";

export type LeaseAcquireResult =
	| { ok: true }
	| { ok: false; reason: LeaseBlockReason; lockPath?: string; staleDetail?: StaleLockBlockDetail; reclaimErrorCode?: string };

/**
 * `owner-start-unknown`: the lock is old and its owner pid answers, but that process's start
 * time could not be read, so a reused pid cannot be told from the real owner and it is held.
 */
export type LeaseBlockReason = "lifecycle-lock-busy" | "stale-lifecycle-lock" | "owner-start-unknown" | "worktree-reaped";

export interface GitLifecycleSharedState {
	taskProvider?: ActiveWorktreeProvider;
	/** Same-process async mutex tail serializing reaper passes. */
	mutex?: Promise<void>;
	sessionId?: string;
	leasedCwd?: string;
	cwdLeaseConfirmed: boolean;
	cwdLeasePromise?: Promise<LeaseAcquireResult>;
	cwdLeaseBlockReason?: LeaseBlockReason;
	cwdLeaseStaleDetail?: StaleLockBlockDetail;
	cwdLeaseReclaimErrorCode?: string;
	cwdLeaseLockPath?: string;
	scanGen: number;
	inFlight?: Promise<void>;
	drift?: DriftSnapshot;
	driftInjected: boolean;
	sessionReaped: boolean;
	mergedPrCache?: { at: number; repoKey: string; headOids: Set<string> };
	onBgJobSucceeded?: (command: string) => void;
	/** Per-process lease filename token (PID-reuse-proof file names). */
	sessionToken?: string;
	/** Mutating child git processes currently running; the owner lock outlives them on exit. */
	inFlightMutatingGit: number;
}

export function getGitLifecycleState(): GitLifecycleSharedState {
	const holder = globalThis as Record<symbol, GitLifecycleSharedState | undefined>;
	holder[GIT_LIFECYCLE_KEY] ??= {
		cwdLeaseConfirmed: false,
		scanGen: 0,
		driftInjected: false,
		sessionReaped: false,
		inFlightMutatingGit: 0,
	};
	return holder[GIT_LIFECYCLE_KEY];
}

export interface SessionLeaseRecord {
	v: 1;
	pid: number;
	sessionToken: string;
	cwd: string;
	paths: string[];
	branches: string[];
	updatedAt: number;
	/** The writer's process.platform and os.hostname(); absent in records of older versions. */
	platform?: string;
	hostname?: string;
}

export interface ReleaseSessionLeaseEntriesOptions {
	cwd: string;
	paths: string[];
	branches: string[];
	now?: () => number;
	exec?: ExecRunner;
	fsOps?: GitLifecycleFsOps;
	sessionToken?: string;
	pid?: number;
	commonGitDir?: string;
}

export interface WriteSessionLeaseOptions {
	cwd: string;
	paths: string[];
	branches: string[];
	mustExistPaths?: string[];
	now?: () => number;
	exec?: ExecRunner;
	fsOps?: GitLifecycleFsOps;
	lockTimeoutMs?: number;
	lockPollMs?: number;
	pidAlive?: (pid: number) => boolean;
	/** Start-time reader for a live lock owner pid (argument seam; defaults to readProcessStartTime). */
	processStartTime?: ProcessStartTimeReader;
	sessionToken?: string;
	pid?: number;
	commonGitDir?: string;
	/** Environment read for `XIEGENT_GIT_LIFECYCLE=off` (argument seam; defaults to process.env). */
	env?: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

function errCode(e: unknown): string | undefined {
	const c = (e as NodeJS.ErrnoException | null | undefined)?.code;
	return typeof c === "string" ? c : undefined;
}

function randomHex(bytes: number): string {
	return randomBytes(bytes).toString("hex");
}

function sleep(ms: number): Promise<void> {
	return new Promise((res) => setTimeout(res, ms));
}

type PidStatus = "alive" | "dead" | "unknown";

function pidStatus(pid: number, pidAlive?: (pid: number) => boolean): PidStatus {
	if (!Number.isInteger(pid) || pid <= 0) return "unknown";
	if (pidAlive) {
		try {
			return pidAlive(pid) ? "alive" : "dead";
		} catch {
			return "unknown";
		}
	}
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (e) {
		const c = errCode(e);
		if (c === "EPERM") return "alive";
		if (c === "ESRCH") return "dead";
		return "unknown";
	}
}

// ---------------------------------------------------------------------------
// process start time (reused-pid check, #87)
// ---------------------------------------------------------------------------

/**
 * PowerShell script for Windows. The pid is not part of this text: it is the next argv element,
 * bound to the `[int]` parameter. Get-Process is tried first (about 1.4 s on the test PC); it
 * cannot read StartTime of another user's or an elevated process, so Win32_Process.CreationDate
 * (CIM, about 4-5 s there) is the fallback. No double quotes, so argv quoting cannot change it.
 */
const WINDOWS_START_TIME_SCRIPT =
	"& { param([int]$p) $t = $null; " +
	"try { $t = (Get-Process -Id $p -ErrorAction Stop).StartTime } catch {}; " +
	"if ($null -eq $t) { try { $t = (Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $p) -ErrorAction Stop).CreationDate } catch {} }; " +
	"if ($null -ne $t) { ([DateTimeOffset]$t).ToUnixTimeMilliseconds() } }";

/** Start-tick field of a `/proc/<pid>/stat` line (field 22), or null. `comm` may hold spaces and parens. */
export function parseProcStatStartTicks(statLine: string): number | null {
	const close = statLine.lastIndexOf(")");
	if (close < 0) return null;
	const fields = statLine.slice(close + 1).trim().split(/\s+/);
	// fields[0] is field 3 (state), so field 22 (starttime) is fields[19].
	const v = fields[19];
	return v !== undefined && /^\d+$/.test(v) ? Number(v) : null;
}

/**
 * `ps -o lstart=` output in the C locale ("Tue Dec  1 10:00:00 2026") as epoch ms, or null. The text is local time,
 * or UTC when `utc` is true (the caller ran ps with `TZ=UTC`, which has no daylight-saving hour that happens twice).
 */
export function parsePsLstart(text: string, utc = false): number | null {
	const m = /^\s*[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/.exec(text);
	if (!m) return null;
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(m[1]);
	if (month < 0) return null;
	const parts = [Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])] as const;
	const t = utc ? Date.UTC(...parts) : new Date(...parts).getTime();
	return Number.isFinite(t) ? t : null;
}

function execText(bin: string, args: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<string | null> {
	return new Promise((resolve) => {
		try {
			execFile(
				bin,
				[...args],
				{ timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024, env },
				(err, stdout) => resolve(err ? null : String(stdout)),
			);
		} catch {
			resolve(null);
		}
	});
}

export interface ReadProcessStartTimeOptions {
	platform?: string;
	timeoutMs?: number;
	/** Test seam: the program runner (default: execFile). */
	exec?: (bin: string, args: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<string | null>;
}

/**
 * Start time of process `pid` in epoch milliseconds from the OS, or null on any failure
 * (invalid pid, no such process, access denied, timeout, unparsable output). Windows runs
 * PowerShell (see WINDOWS_START_TIME_SCRIPT); Linux reads `/proc/<pid>/stat` starttime plus
 * `/proc/stat` btime (USER_HZ 100, the Linux user ABI); macOS and other systems run
 * `/bin/ps -o lstart= -p <pid>` in the C locale and in UTC. The pid is validated as a positive safe integer
 * and only ever passed as its own argv element, never inside shell text.
 */
export async function readProcessStartTime(pid: number, opts: ReadProcessStartTimeOptions = {}): Promise<number | null> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	const platform = opts.platform ?? process.platform;
	const timeoutMs = opts.timeoutMs ?? PROCESS_START_TIME_TIMEOUT_MS;
	const run = opts.exec ?? execText;
	try {
		if (platform === "win32") {
			const root = process.env.SystemRoot;
			const ps = root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
			const out = await run(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_START_TIME_SCRIPT, String(pid)], timeoutMs);
			const line = out?.trim() ?? "";
			return /^\d{1,16}$/.test(line) ? Number(line) : null;
		}
		if (platform === "linux") {
			const ticks = parseProcStatStartTicks(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
			const btime = /^btime\s+(\d+)\s*$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1];
			if (ticks === null || btime === undefined) return null;
			return Number(btime) * 1000 + ticks * 10;
		}
		// The system ps by its full path (a `ps` earlier on PATH is not trusted), in the C locale and in UTC: `lstart` is
		// printed in the local zone, which a daylight-saving change would make ambiguous for an hour (#101).
		const out = await run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], timeoutMs, { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" });
		return out === null ? null : parsePsLstart(out, true);
	} catch {
		return null;
	}
}

function withFs(over?: GitLifecycleFsOps): typeof fs {
	if (!over) return fs;
	return { ...fs, ...over } as typeof fs;
}

/** Absolute path with symlinks resolved as far as the deepest existing ancestor. */
export function normalizeRealPath(p: string, F: typeof fs = fs): string {
	const abs = path.resolve(p);
	const rp: (q: string) => string =
		typeof F.realpathSync?.native === "function" ? (q) => F.realpathSync.native(q) : (q) => F.realpathSync(q);
	try {
		return rp(abs);
	} catch {
		// fall through to the ancestor walk
	}
	let cur = abs;
	const rest: string[] = [];
	for (;;) {
		const parent = path.dirname(cur);
		if (parent === cur) return abs;
		rest.unshift(path.basename(cur));
		cur = parent;
		try {
			return path.join(rp(cur), ...rest);
		} catch {
			// keep walking up
		}
	}
}

export const WINDOWS_SHARED_DEPS = String.raw`C:\Program Files\Xiegent\SharedDeps`;

export function sharedNodeModulesRoots(platform: string, homeStore = path.join(os.homedir(), ".xiegent-worktrees", ".node_modules")): string[] {
	return platform === "win32" ? [homeStore, WINDOWS_SHARED_DEPS] : [homeStore];
}

/** One spelling for compared paths: realpath'd, forward slashes, folded on darwin/win32. */
export function canonicalPathForCompare(p: string, platform: string = process.platform, F: typeof fs = fs): string {
	return resolvedPathForCompare(normalizeRealPath(p, F), platform);
}

function resolvedPathForCompare(resolved: string, platform: string): string {
	let out = resolved.split("\\").join("/");
	if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) out = out.replace(/\/+$/, "") || "/";
	if (platform === "win32" || platform === "darwin") out = out.toLowerCase();
	return out;
}

export function isInsideOrEqual(childCanon: string, parentCanon: string): boolean {
	if (childCanon === parentCanon) return true;
	const prefix = parentCanon.endsWith("/") ? parentCanon : `${parentCanon}/`;
	return childCanon.startsWith(prefix);
}

async function withLifecycleMutex<T>(state: GitLifecycleSharedState, fn: () => Promise<T>): Promise<T> {
	const prev = state.mutex ?? Promise.resolve();
	let release!: () => void;
	const mine = new Promise<void>((res) => {
		release = res;
	});
	state.mutex = prev.then(
		() => mine,
		() => mine,
	);
	await prev.catch(() => undefined);
	try {
		return await fn();
	} finally {
		release();
	}
}

// ---------------------------------------------------------------------------
// exec runner
// ---------------------------------------------------------------------------

export const defaultExecRunner: ExecRunner = (bin, args, opts) =>
	new Promise((resolve) => {
		execFile(
			bin,
			[...args],
			{ cwd: opts.cwd, timeout: opts.timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
					return;
				}
				const e = error as ExecFileException & { killed?: boolean };
				resolve({
					code: typeof e.code === "number" ? e.code : 1,
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
					errorCode: typeof e.code === "string" ? e.code : undefined,
					timedOut: e.killed === true,
				});
			},
		);
	});

async function runExec(
	exec: ExecRunner,
	bin: "git" | "gh",
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<ExecRunnerResult> {
	try {
		const r = await exec(bin, args, { cwd, timeoutMs });
		return { code: typeof r?.code === "number" ? r.code : 1, stdout: r?.stdout ?? "", stderr: r?.stderr ?? "", errorCode: r?.errorCode, timedOut: r?.timedOut };
	} catch (e) {
		return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
	}
}

/**
 * Runs a mutating git child under the held lock. The lock is marked before the spawn and the mark
 * cleared after the child ends: a dead owner's lock is reclaimed at once only when unmarked, so a
 * child it left running is never raced. When the mark cannot be written, git is not run.
 */
async function runMutatingGit(
	state: GitLifecycleSharedState,
	lock: LifecycleLockHandle,
	exec: ExecRunner,
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<ExecRunnerResult> {
	if (!lock.markMutating(true)) return { code: 1, stdout: "", stderr: "lifecycle lock mark failed" };
	state.inFlightMutatingGit = (state.inFlightMutatingGit ?? 0) + 1;
	try {
		return await runExec(exec, "git", args, cwd, timeoutMs);
	} finally {
		state.inFlightMutatingGit -= 1;
		lock.markMutating(false);
	}
}

// ---------------------------------------------------------------------------
// lifecycle lock: linkSync publication, owner-token release, exit guard
// ---------------------------------------------------------------------------

type LockRead = { kind: "ok"; record: LockRecord } | { kind: "missing" } | { kind: "unreadable" };

function readLockRecord(F: typeof fs, lockPath: string): LockRead {
	let text: string;
	try {
		text = F.readFileSync(lockPath, "utf8");
	} catch (e) {
		return errCode(e) === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed == null || typeof parsed !== "object") return { kind: "unreadable" };
		const r = parsed as Record<string, unknown>;
		if (r.v !== 1 || typeof r.pid !== "number" || typeof r.token !== "string" || r.token.length === 0)
			return { kind: "unreadable" };
		return { kind: "ok", record: r as unknown as LockRecord };
	} catch {
		return { kind: "unreadable" };
	}
}

function releaseOwnedLock(F: typeof fs, lockPath: string, token: string): void {
	const cur = readLockRecord(F, lockPath);
	if (cur.kind === "ok" && cur.record.token === token) {
		try {
			F.unlinkSync(lockPath);
		} catch {
			/* already gone or replaced: never force */
		}
	}
}

/**
 * The abnormal-exit guard: deletes the lock only when no mutating child git is still
 * running and the on-disk token is ours. Exported so the invariant is testable without
 * really exiting; the live `process.once("exit")` handler delegates here. Returns true
 * when the lock file was removed.
 */
export function tryReleaseLifecycleLockOnExit(
	lockPath: string,
	token: string,
	inFlightMutatingGit: number,
	fsOps?: GitLifecycleFsOps,
): boolean {
	if (inFlightMutatingGit > 0) return false;
	const F = withFs(fsOps);
	const cur = readLockRecord(F, lockPath);
	if (cur.kind !== "ok" || cur.record.token !== token) return false;
	try {
		F.unlinkSync(lockPath);
		return true;
	} catch {
		return false;
	}
}

export interface LifecycleLockHandle {
	lockPath: string;
	token: string;
	release: () => void;
	/** Rewrites our record with `mutating`; false when the file is not ours or cannot be written. */
	markMutating: (on: boolean) => boolean;
}

/**
 * Publishes `json` at `target` only when nothing is there: a fully written stage file is
 * hard-linked into place (no 0-byte window), with an `O_EXCL` create as the fallback where
 * links are unsupported. It never overwrites an existing file.
 */
function publishExclusive(F: typeof fs, target: string, json: string): boolean {
	const stagePath = `${target}.${process.pid}.${randomHex(4)}.tmp`;
	try {
		F.writeFileSync(stagePath, json, "utf8");
	} catch {
		return false;
	}
	let published = false;
	try {
		F.linkSync(stagePath, target);
		published = true;
	} catch (e) {
		const c = errCode(e);
		if (c === "ENOSYS" || c === "EXDEV") {
			let created = false;
			try {
				const fd = F.openSync(target, "wx");
				created = true;
				try {
					F.writeFileSync(fd, json, "utf8");
				} finally {
					F.closeSync(fd);
				}
				published = true;
			} catch {
				// Our own "wx" file, empty or cut short (a full disk): nobody may reclaim an unreadable lock, so it would stay.
				if (created) {
					try {
						F.unlinkSync(target);
					} catch {
						/* cannot be removed: held, as any unreadable lock */
					}
				}
			}
		}
	}
	try {
		F.unlinkSync(stagePath);
	} catch {
		/* staging cleanup is best-effort */
	}
	return published;
}

function tryAcquireLifecycleLock(
	F: typeof fs,
	commonGitDir: string,
	role: LockRecord["role"],
	nowFn: () => number,
): LifecycleLockHandle | undefined {
	const lockPath = path.join(commonGitDir, "xiegent-lifecycle.lock");
	const token = randomHex(16);
	const record: LockRecord = {
		v: 1,
		pid: process.pid,
		token,
		role,
		createdAt: nowFn(),
		mutating: false,
		platform: process.platform,
		hostname: os.hostname(),
	};
	if (!publishExclusive(F, lockPath, JSON.stringify(record))) return undefined;
	const onExit = () => {
		tryReleaseLifecycleLockOnExit(lockPath, token, getGitLifecycleState().inFlightMutatingGit ?? 0);
	};
	process.once("exit", onExit);
	return {
		lockPath,
		token,
		release: () => {
			process.removeListener("exit", onExit);
			releaseOwnedLock(F, lockPath, token);
		},
		markMutating: (on) => {
			const cur = readLockRecord(F, lockPath);
			if (cur.kind !== "ok" || cur.record.token !== token) return false;
			const stage = `${lockPath}.${process.pid}.${randomHex(4)}.tmp`;
			try {
				F.writeFileSync(stage, JSON.stringify({ ...record, mutating: on, markedAt: nowFn() }), "utf8");
				F.renameSync(stage, lockPath);
				return true;
			} catch {
				try {
					F.unlinkSync(stage);
				} catch {
					/* staging cleanup is best-effort */
				}
				return false;
			}
		},
	};
}

type StaleLockVerdict =
	| "reclaimable"
	| "reused-pid"
	| "owner-alive"
	| "owner-start-pending"
	| "owner-start-unknown"
	| "owner-unknown"
	| "bad-created-at"
	| "too-young";

/**
 * Start times of live lock owners, shared by the attempts of one lease wait or reaper pass.
 * Reading one needs a child process (seconds on Windows), so the synchronous acquire step only
 * asks for it (`need`) and the async caller reads it and retries (acquireOrReclaimWithStart).
 * Keyed by lock token and pid so a value never outlives the record it was read for.
 */
interface OwnerStartProbe {
	starts: Map<string, number | null>;
	need?: { key: string; pid: number };
	verdict?: StaleLockVerdict;
	reclaimedBy?: LockReclaimBasis;
	reclaimFailed?: boolean;
	reclaimErrorCode?: string;
}

function newOwnerStartProbe(): OwnerStartProbe {
	return { starts: new Map() };
}

const ownerStartKey = (record: LockRecord): string => `${record.token}\u0000${record.pid}`;

const validTime = (t: unknown): number | undefined => (typeof t === "number" && Number.isFinite(t) && t > 0 ? t : undefined);

/**
 * A held lock may be reclaimed by a non-owner only when its owner is gone. A confirmed-dead pid
 * whose record names this platform and host and says no mutating child git was running is
 * reclaimed at once, whatever its age ("reclaimable"). Any other dead pid (a marked record, one
 * from another platform or host, or one that predates these fields) is reclaimed only
 * past STALE_LOCK_MIN_AGE_MS by a positive, finite `createdAt` or a later `markedAt` (a child git
 * may outlive its owner, #4), or by the file's mtime (`mtimeAt`) when that is ahead of the clock. A pid that
 * answers is reclaimed only when `createdAt` is not ahead of the clock, the lock is past that same
 * age and the process holding it started more than
 * REUSED_PID_START_SLACK_MS after `createdAt`, so it is not the process that wrote the lock
 * ("reused-pid", #87). Everything else holds: a young lock, an odd `createdAt`, a pid that is
 * not a positive integer, and a live pid whose start time is earlier, within the margin, not
 * read yet ("owner-start-pending"), or unreadable or implausible: null, NaN, non-positive, or
 * later than now ("owner-start-unknown").
 */
function staleLockVerdict(
	record: LockRecord,
	nowMs: number,
	pidAlive?: (pid: number) => boolean,
	probe?: OwnerStartProbe,
	mtimeAt?: () => number | undefined,
): StaleLockVerdict {
	const st = pidStatus(record.pid, pidAlive);
	if (st === "unknown") return "owner-unknown";
	const createdAt = validTime((record as { createdAt?: unknown }).createdAt);
	const lastAt = Math.max(createdAt ?? 0, validTime((record as { markedAt?: unknown }).markedAt) ?? 0);
	const isOld = (): boolean => {
		if (!Number.isFinite(nowMs)) return false;
		const since = lastAt > nowMs ? mtimeAt?.() : lastAt;
		return since !== undefined && nowMs - since > STALE_LOCK_MIN_AGE_MS;
	};
	if (st === "dead") {
		// At once only for an unmarked record of this platform and host: elsewhere (WSL and Windows on one repo, a
		// shared disk) the pid names another process, so the age rule below holds.
		const local = record.platform === process.platform && record.hostname === os.hostname();
		if (local && (record as { mutating?: unknown }).mutating === false) return "reclaimable";
		if (createdAt === undefined) return "bad-created-at";
		return isOld() ? "reclaimable" : "too-young";
	}
	// The pid answers. Only an old, well-formed lock is worth asking the OS about.
	if (createdAt === undefined || createdAt > nowMs || !probe || !isOld()) return "owner-alive";
	const key = ownerStartKey(record);
	if (!probe.starts.has(key)) {
		probe.need = { key, pid: record.pid };
		return "owner-start-pending";
	}
	const started = probe.starts.get(key);
	if (typeof started !== "number" || !Number.isFinite(started) || started <= 0 || started > nowMs) return "owner-start-unknown";
	return started - createdAt > REUSED_PID_START_SLACK_MS ? "reused-pid" : "owner-alive";
}

/**
 * A reclaim gate is held only for a few file operations, so it is stale once its holder pid
 * is dead, or once it is older than RECLAIM_GATE_MAX_AGE_MS whatever the pid says (a pid
 * reused by an unrelated process must not keep the gate shut).
 */
function reclaimGateIsStale(record: LockRecord, nowMs: number, pidAlive?: (pid: number) => boolean): boolean {
	if (pidStatus(record.pid, pidAlive) === "dead") return true;
	const createdAt: unknown = (record as { createdAt?: unknown }).createdAt;
	return (
		typeof createdAt === "number" &&
		Number.isFinite(createdAt) &&
		createdAt > 0 &&
		Number.isFinite(nowMs) &&
		nowMs - createdAt > RECLAIM_GATE_MAX_AGE_MS
	);
}

const RECLAIM_TOKEN = /^[A-Za-z0-9_-]{1,64}$/;
/** Gate-of-gate depth: each level needs another reclaimer to die inside a few file operations. */
const MAX_RECLAIM_GATE_DEPTH = 3;

type ReclaimOutcome = "reclaimed" | "gone" | "held";

/**
 * Removes `filePath` (the lifecycle lock, or a reclaim gate) whose record `observed` the
 * caller judged stale. Removal is serialized by the exclusive gate
 * `<filePath>.reclaim.<observed.token>`: only that gate's holder may remove a file carrying
 * that token, and only after re-reading the same token under the gate. While the token is
 * there nobody else can replace the file (publication never overwrites, the owner is dead,
 * and every other remover needs this gate), so the re-read cannot go stale before the
 * unlink. Nothing is ever moved aside and put back: a live lock is neither resurrected
 * after its owner released it nor cleared while its owner still holds it (#83 review).
 * A gate left by a dead reclaimer is itself removed the same way, one level deeper.
 */
function removeStaleUnderGate(
	F: typeof fs,
	filePath: string,
	observed: LockRecord,
	nowFn: () => number,
	pidAlive: ((pid: number) => boolean) | undefined,
	depth: number,
	onUnlinkError?: (code: string | undefined) => void,
): ReclaimOutcome {
	if (!RECLAIM_TOKEN.test(observed.token)) return "held";
	const gatePath = `${filePath}.reclaim.${observed.token}`;
	const gateToken = randomHex(16);
	// A failed publication can wait behind a nested gate. Stamp the retry, not the first attempt.
	const publishGate = () => publishExclusive(F, gatePath,
		JSON.stringify({ v: 1, pid: process.pid, token: gateToken, role: "reclaim", createdAt: nowFn() } satisfies LockRecord));
	let gated = publishGate();
	if (!gated) {
		// Another session is reclaiming this very lock: leave it to them unless they are gone.
		const gate = readLockRecord(F, gatePath);
		if (gate.kind === "missing") {
			gated = publishGate();
		} else if (gate.kind === "ok" && depth < MAX_RECLAIM_GATE_DEPTH && reclaimGateIsStale(gate.record, nowFn(), pidAlive)) {
			if (removeStaleUnderGate(F, gatePath, gate.record, nowFn, pidAlive, depth + 1) !== "held")
				gated = publishGate();
		}
		if (!gated) return "held";
	}
	try {
		const cur = readLockRecord(F, filePath);
		if (cur.kind === "missing") return "gone";
		if (cur.kind !== "ok" || cur.record.token !== observed.token) return "held";
		// The owner may have marked a git child after the verdict and died: the marked record has its own rule.
		if (cur.record.mutating !== observed.mutating) return "held";
		try {
			F.unlinkSync(filePath);
		} catch (e) {
			const code = errCode(e);
			if (code === "ENOENT") return "gone";
			onUnlinkError?.(code);
			return "held";
		}
		return "reclaimed";
	} finally {
		releaseOwnedLock(F, gatePath, gateToken);
	}
}

/**
 * Non-owner reclaim of a stale lifecycle lock (#83). A lock left by an owner that was killed
 * without running its exit handler (Windows TerminateProcess) would otherwise hold every
 * linked worktree of the repository forever. Only a lock `staleLockVerdict` calls
 * "reclaimable" is removed, through the per-token reclaim gate.
 */
function reclaimStaleLifecycleLock(
	F: typeof fs,
	lockPath: string,
	observed: LockRecord,
	nowFn: () => number,
	pidAlive?: (pid: number) => boolean,
	probe?: OwnerStartProbe,
): ReclaimOutcome {
	const nowMs = nowFn();
	// A lock written before the clock stepped back has its mtime ahead too: that mtime is moved to
	// now once, so the hold ends STALE_LOCK_MIN_AGE_MS after the lock is first seen.
	const mtimeAt = (): number | undefined => {
		try {
			const m = F.statSync(lockPath).mtimeMs;
			if (m <= nowMs) return m;
			F.utimesSync(lockPath, new Date(nowMs), new Date(nowMs));
		} catch {
			/* unknown: hold */
		}
		return undefined;
	};
	const verdict = staleLockVerdict(observed, nowMs, pidAlive, probe, mtimeAt);
	if (probe) {
		probe.verdict = verdict;
		probe.reclaimFailed = false;
		probe.reclaimErrorCode = undefined;
	}
	if (verdict !== "reclaimable" && verdict !== "reused-pid") return "held";
	const out = removeStaleUnderGate(F, lockPath, observed, nowFn, pidAlive, 0, (code) => {
		if (probe) {
			probe.reclaimFailed = true;
			probe.reclaimErrorCode = code;
		}
	});
	if (out === "reclaimed" && probe) probe.reclaimedBy = verdict === "reused-pid" ? "reused-pid" : "owner-dead";
	return out;
}

/**
 * One synchronous attempt. Without a probe a live owner always holds (no child process is
 * started); with one, a live owner of an old lock is judged by the start time in the probe,
 * and a missing start time is requested through `probe.need`.
 */
function acquireOrReclaimLifecycleLock(
	F: typeof fs,
	commonGitDir: string,
	role: LockRecord["role"],
	nowFn: () => number,
	pidAlive?: (pid: number) => boolean,
	probe?: OwnerStartProbe,
): LifecycleLockHandle | undefined {
	if (probe) {
		probe.need = undefined;
		probe.verdict = undefined;
	}
	const handle = tryAcquireLifecycleLock(F, commonGitDir, role, nowFn);
	if (handle) return handle;
	const lockPath = path.join(commonGitDir, "xiegent-lifecycle.lock");
	const cur = readLockRecord(F, lockPath);
	if (cur.kind !== "ok") return undefined;
	if (reclaimStaleLifecycleLock(F, lockPath, cur.record, nowFn, pidAlive, probe) === "held") return undefined;
	return tryAcquireLifecycleLock(F, commonGitDir, role, nowFn);
}

async function readStartSafely(reader: ProcessStartTimeReader, pid: number): Promise<number | null> {
	try {
		const v = await reader(pid);
		return typeof v === "number" ? v : null;
	} catch {
		return null;
	}
}

/**
 * acquireOrReclaimLifecycleLock, and when the lock's owner pid answers and the lock is past
 * the minimum age, one read of that process's start time followed by one more attempt. This
 * is the only path that starts a child process, and only for that rare lock state; the value
 * is kept in `probe`, so later attempts on the same record do not read it again.
 */
async function acquireOrReclaimWithStart(
	F: typeof fs,
	commonGitDir: string,
	role: LockRecord["role"],
	nowFn: () => number,
	pidAlive: ((pid: number) => boolean) | undefined,
	reader: ProcessStartTimeReader,
	probe: OwnerStartProbe,
): Promise<LifecycleLockHandle | undefined> {
	const handle = acquireOrReclaimLifecycleLock(F, commonGitDir, role, nowFn, pidAlive, probe);
	if (handle || !probe.need) return handle;
	const { key, pid } = probe.need;
	probe.starts.set(key, await readStartSafely(reader, pid));
	return acquireOrReclaimLifecycleLock(F, commonGitDir, role, nowFn, pidAlive, probe);
}

export interface AcquireLifecycleLockOptions {
	commonGitDir: string;
	role: LockRecord["role"];
	now?: () => number;
	pidAlive?: (pid: number) => boolean;
	/**
	 * Synchronous start-time reader for a live owner of an old lock. Without it a live owner
	 * always holds in this one step; writeSessionLease and runSafeReaper read it from the OS.
	 */
	processStartTime?: (pid: number) => number | null;
	fsOps?: GitLifecycleFsOps;
}

/**
 * One non-blocking attempt at the lifecycle lock, reclaiming a stale lock in the way first:
 * the step the reaper and the activation wait loop repeat. Exported so concurrent holders
 * can be driven deterministically in tests.
 */
export function acquireLifecycleLock(opts: AcquireLifecycleLockOptions): LifecycleLockHandle | undefined {
	const F = withFs(opts.fsOps);
	const nowFn = opts.now ?? Date.now;
	const reader = opts.processStartTime;
	if (!reader) return acquireOrReclaimLifecycleLock(F, opts.commonGitDir, opts.role, nowFn, opts.pidAlive);
	const probe = newOwnerStartProbe();
	const handle = acquireOrReclaimLifecycleLock(F, opts.commonGitDir, opts.role, nowFn, opts.pidAlive, probe);
	if (handle || !probe.need) return handle;
	let started: number | null;
	try {
		started = reader(probe.need.pid);
	} catch {
		started = null;
	}
	probe.starts.set(probe.need.key, typeof started === "number" ? started : null);
	return acquireOrReclaimLifecycleLock(F, opts.commonGitDir, opts.role, nowFn, opts.pidAlive, probe);
}

/**
 * The guidance every lifecycle-lock refusal carries: which file holds it, when it frees
 * itself, and the bypass switch.
 */
export function lifecycleLockHint(lockPath?: string): string {
	const where = lockPath ?? "<repo>/.git/xiegent-lifecycle.lock";
	const minutes = STALE_LOCK_MIN_AGE_MS / 60_000;
	return (
		`Lock file: ${where}. It is released automatically once the reclaim conditions hold (owner pid dead, lock older than ${minutes} minutes; an owner pid that answers but now belongs to a process started after the lock was created counts as dead); ` +
		`a corrupt lock file is never reclaimed, so delete it by hand once no git worktree operation is running. ` +
		`If it is urgent, restart pi with XIEGENT_GIT_LIFECYCLE=off.`
	);
}

// ---------------------------------------------------------------------------
// repo resolution and merged-PR proof
// ---------------------------------------------------------------------------

async function resolveCommonGitDir(exec: ExecRunner, cwd: string): Promise<string | undefined> {
	for (const args of [
		["rev-parse", "--path-format=absolute", "--git-common-dir"],
		["rev-parse", "--git-common-dir"],
	]) {
		const r = await runExec(exec, "git", args, cwd, 5000);
		const line = r.code === 0 ? r.stdout.trim().split(/\r?\n/)[0]?.trim() : undefined;
		if (line) return path.isAbsolute(line) ? line : path.resolve(cwd, line);
	}
	return undefined;
}

async function resolveRepo(exec: ExecRunner, cwd: string): Promise<{ commonGitDir: string; repoRoot: string } | undefined> {
	const r = await runExec(exec, "git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], cwd, 5000);
	if (r.code === 0) {
		const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
		if (lines.length >= 2) {
			return {
				commonGitDir: path.isAbsolute(lines[0]) ? lines[0] : path.resolve(cwd, lines[0]),
				repoRoot: path.isAbsolute(lines[1]) ? lines[1] : path.resolve(cwd, lines[1]),
			};
		}
	}
	const common = await resolveCommonGitDir(exec, cwd);
	if (!common) return undefined;
	const top = await runExec(exec, "git", ["rev-parse", "--show-toplevel"], cwd, 5000);
	const root = top.code === 0 ? top.stdout.trim().split(/\r?\n/)[0]?.trim() : undefined;
	if (!root) return undefined;
	return { commonGitDir: common, repoRoot: path.isAbsolute(root) ? root : path.resolve(cwd, root) };
}

const SHA40 = /^[0-9a-f]{40}$/;

/** Merged PR head oids (40-hex only), 15s per-repo cache (a failure too), silent empty-set fallback. */
async function fetchMergedHeadOids(
	state: GitLifecycleSharedState,
	exec: ExecRunner,
	cwd: string,
	repoKey: string,
	nowFn: () => number,
): Promise<Set<string>> {
	const now = nowFn();
	const cache = state.mergedPrCache;
	if (cache && cache.repoKey === repoKey && Math.abs(now - cache.at) < 15_000) return cache.headOids;
	const r = await runExec(exec, "gh", ["pr", "list", "--state", "merged", "--limit", "300", "--json", "number,headRefOid"], cwd, 5000);
	const oids = new Set<string>();
	state.mergedPrCache = { at: now, repoKey, headOids: oids };
	if (r.code !== 0) return oids;
	let parsed: unknown;
	try {
		parsed = JSON.parse(r.stdout);
	} catch {
		return oids;
	}
	if (!Array.isArray(parsed)) return oids;
	for (const item of parsed) {
		const oid = (item as { headRefOid?: unknown } | null)?.headRefOid;
		if (typeof oid === "string" && SHA40.test(oid.toLowerCase())) oids.add(oid.toLowerCase());
	}
	return oids;
}

async function revParseSha(exec: ExecRunner, cwd: string, ref: string, timeoutMs = 5000): Promise<string | undefined> {
	const r = await runExec(exec, "git", ["rev-parse", "--verify", ref], cwd, timeoutMs);
	if (r.code !== 0) return undefined;
	const sha = r.stdout.trim().toLowerCase();
	return SHA40.test(sha) ? sha : undefined;
}

async function originMainExists(exec: ExecRunner, cwd: string, timeoutMs = 5000): Promise<boolean> {
	const r = await runExec(exec, "git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"], cwd, timeoutMs);
	return r.code === 0 && SHA40.test(r.stdout.trim().toLowerCase());
}

async function isAncestorOfOriginMain(
	exec: ExecRunner,
	cwd: string,
	sha: string,
	originExists: boolean,
	timeoutMs = 5000,
): Promise<boolean> {
	if (!originExists) return false;
	const r = await runExec(exec, "git", ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"], cwd, timeoutMs);
	return r.code === 0;
}

// ---------------------------------------------------------------------------
// leases and the active-worktree set
// ---------------------------------------------------------------------------

async function writeSessionLeaseInner(opts: WriteSessionLeaseOptions): Promise<LeaseAcquireResult> {
	const F = withFs(opts.fsOps);
	const exec = opts.exec ?? defaultExecRunner;
	const nowFn = opts.now ?? Date.now;
	const state = getGitLifecycleState();
	const commonGitDir = opts.commonGitDir ?? (await resolveCommonGitDir(exec, opts.cwd));
	if (!commonGitDir) return { ok: false, reason: "lifecycle-lock-busy" };
	const lockPath = path.join(commonGitDir, "xiegent-lifecycle.lock");
	const pid = opts.pid ?? process.pid;
	const sessionToken = opts.sessionToken ?? (state.sessionToken ??= randomHex(8));
	const leasesDir = path.join(commonGitDir, "xiegent-leases");
	const leasePath = path.join(leasesDir, `${pid}-${sessionToken}.json`);

	let prevContent: string | undefined;
	try {
		prevContent = F.readFileSync(leasePath, "utf8");
	} catch {
		prevContent = undefined;
	}
	let prevRecord: SessionLeaseRecord | undefined;
	if (prevContent !== undefined) {
		try {
			const parsed: unknown = JSON.parse(prevContent);
			if (parsed != null && typeof parsed === "object") {
				const r = parsed as Record<string, unknown>;
				const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
				if (r.v === 1 && typeof r.cwd === "string" && isStrArr(r.paths) && isStrArr(r.branches)) prevRecord = r as unknown as SessionLeaseRecord;
			}
		} catch {
			prevRecord = undefined;
		}
	}
	// Union, never replacement: one process token serves the lead cwd and every active child,
	// so activating worktree B must not drop the already-confirmed lease entries for worktree A
	// (another process's reaper sees only this file, never our taskProvider).
	let snap: ActiveWorktreeSnapshot = { paths: [], branches: [] };
	try {
		const s = state.taskProvider?.snapshot();
		if (s != null && typeof s === "object") {
			snap = {
				paths: Array.isArray(s.paths) ? s.paths.filter((p): p is string => typeof p === "string") : [],
				branches: Array.isArray(s.branches) ? s.branches.filter((b): b is string => typeof b === "string") : [],
			};
		}
	} catch {
		snap = { paths: [], branches: [] };
	}
	const canon = (p: string): string => canonicalPathForCompare(p, process.platform, F);
	const activeCanon = new Set<string>();
	for (const p of snap.paths) activeCanon.add(canon(p));
	if (state.leasedCwd) activeCanon.add(canon(state.leasedCwd));
	for (const p of opts.paths) activeCanon.add(canon(p));
	activeCanon.add(canon(opts.cwd));
	const unionPaths = new Map<string, string>();
	const addPath = (p: string): void => {
		const c = canon(p);
		if (!unionPaths.has(c)) unionPaths.set(c, p);
	};
	if (prevRecord) {
		// Confirmed entries survive while they still exist on disk or are still active; a path
		// already reaped is dropped so a dead entry cannot stick forever.
		if (F.existsSync(prevRecord.cwd) || activeCanon.has(canon(prevRecord.cwd))) addPath(prevRecord.cwd);
		for (const p of prevRecord.paths) if (F.existsSync(p) || activeCanon.has(canon(p))) addPath(p);
	}
	if (state.leasedCwd) addPath(state.leasedCwd);
	for (const p of snap.paths) addPath(p);
	for (const p of opts.paths) addPath(p);
	addPath(opts.cwd);
	const record: SessionLeaseRecord = {
		v: 1,
		pid,
		sessionToken,
		cwd: state.leasedCwd ?? prevRecord?.cwd ?? opts.cwd,
		paths: [...unionPaths.values()],
		branches: [...new Set([...(prevRecord?.branches ?? []), ...snap.branches, ...opts.branches])],
		updatedAt: nowFn(),
		platform: process.platform,
		hostname: os.hostname(),
	};
	try {
		F.mkdirSync(leasesDir, { recursive: true });
		const stage = `${leasePath}.${randomHex(4)}.tmp`;
		F.writeFileSync(stage, JSON.stringify(record), "utf8");
		F.renameSync(stage, leasePath);
	} catch {
		return { ok: false, reason: "lifecycle-lock-busy", lockPath };
	}

	const rollback = () => {
		try {
			if (prevContent !== undefined) {
				const stage = `${leasePath}.${randomHex(4)}.tmp`;
				F.writeFileSync(stage, prevContent, "utf8");
				F.renameSync(stage, leasePath);
			} else {
				F.unlinkSync(leasePath);
			}
		} catch {
			/* rollback is best-effort; the refusal itself is what protects the caller */
		}
	};

	// XIEGENT_GIT_LIFECYCLE=off is the user's emergency bypass: the lease above is still
	// published (other sessions' reapers keep honouring it), only the lock wait is skipped.
	if (isOff("XIEGENT_GIT_LIFECYCLE", opts.env ?? process.env)) {
		if ((opts.mustExistPaths ?? []).some((p) => !F.existsSync(p))) {
			rollback();
			return { ok: false, reason: "worktree-reaped" };
		}
		return { ok: true };
	}

	// Barrier fence: activation is confirmed only after *actually* holding the lifecycle lock
	// (never lockless). Live, garbled, and young confirmed-dead locks are waited out; a lock
	// whose owner pid is dead and older than STALE_LOCK_MIN_AGE_MS is reclaimed (#83).
	const timeoutMs = opts.lockTimeoutMs ?? 5000;
	const pollMs = opts.lockPollMs ?? 25;
	// Elapsed wait time is local; persisted lock and lease timestamps stay on the wall clock.
	const deadline = performance.now() + Math.max(0, timeoutMs);
	const probe = newOwnerStartProbe();
	const reader = opts.processStartTime ?? readProcessStartTime;
	const attempt = () => acquireOrReclaimWithStart(F, commonGitDir, "activate", nowFn, opts.pidAlive, reader, probe);
	let handle = await attempt();
	while (!handle && performance.now() < deadline) {
		await sleep(Math.min(pollMs, Math.max(1, deadline - performance.now())));
		handle = await attempt();
	}
	if (!handle) {
		const cur = readLockRecord(F, lockPath);
		const confirmedDead = cur.kind === "ok" && pidStatus(cur.record.pid, opts.pidAlive) === "dead";
		rollback();
		if (confirmedDead) {
			const staleDetail: StaleLockBlockDetail =
				probe.verdict === "bad-created-at"
					? "bad-created-at"
					: probe.reclaimFailed
						? "reclaim-failed"
						: probe.verdict === "reclaimable"
							? "reclaim-held"
							: "too-young";
			return {
				ok: false,
				reason: "stale-lifecycle-lock",
				lockPath,
				staleDetail,
				...(probe.reclaimErrorCode ? { reclaimErrorCode: probe.reclaimErrorCode } : {}),
			};
		}
		const reason: LeaseBlockReason =
			probe.verdict === "owner-start-unknown"
				? "owner-start-unknown"
				: "lifecycle-lock-busy";
		return { ok: false, reason, lockPath };
	}
	try {
		const missing = (opts.mustExistPaths ?? []).some((p) => !F.existsSync(p));
		if (missing) {
			rollback();
			return { ok: false, reason: "worktree-reaped" };
		}
		return { ok: true };
	} finally {
		handle.release();
	}
}

/**
 * Lease publication, the lock-barrier check, and rollback are one transaction, serialized
 * with same-process reaper passes and with each other through `state.mutex`. Without that
 * a timed-out writer A could roll back over a newer lease that concurrent writer B has
 * since published (and later confirms), leaving B's confirmed paths absent from disk.
 * Cross-process exclusion is the lifecycle lock itself.
 */
export async function writeSessionLease(opts: WriteSessionLeaseOptions): Promise<LeaseAcquireResult> {
	const state = getGitLifecycleState();
	return withLifecycleMutex(state, () => writeSessionLeaseInner(opts));
}

async function releaseSessionLeaseEntriesInner(opts: ReleaseSessionLeaseEntriesOptions): Promise<void> {
	const F = withFs(opts.fsOps);
	const exec = opts.exec ?? defaultExecRunner;
	const nowFn = opts.now ?? Date.now;
	const state = getGitLifecycleState();
	const commonGitDir = opts.commonGitDir ?? (await resolveCommonGitDir(exec, opts.cwd));
	if (!commonGitDir) return;
	const pid = opts.pid ?? process.pid;
	const sessionToken = opts.sessionToken ?? state.sessionToken;
	if (!sessionToken) return;
	const leasePath = path.join(commonGitDir, "xiegent-leases", `${pid}-${sessionToken}.json`);
	let prevRecord: SessionLeaseRecord | undefined;
	try {
		const parsed: unknown = JSON.parse(F.readFileSync(leasePath, "utf8"));
		if (parsed != null && typeof parsed === "object") {
			const r = parsed as Record<string, unknown>;
			const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
			if (r.v === 1 && typeof r.cwd === "string" && isStrArr(r.paths) && isStrArr(r.branches)) prevRecord = r as unknown as SessionLeaseRecord;
		}
	} catch {
		return; // no (readable) lease of ours: nothing to release
	}
	if (!prevRecord) return;
	// Entries still shared with the lead cwd or another live task stay leased; only the closed
	// child's own paths/branches leave the file, so a union lease never sticks forever.
	let snap: ActiveWorktreeSnapshot = { paths: [], branches: [] };
	try {
		const s = state.taskProvider?.snapshot();
		if (s != null && typeof s === "object") {
			snap = {
				paths: Array.isArray(s.paths) ? s.paths.filter((p): p is string => typeof p === "string") : [],
				branches: Array.isArray(s.branches) ? s.branches.filter((b): b is string => typeof b === "string") : [],
			};
		}
	} catch {
		snap = { paths: [], branches: [] };
	}
	const canon = (p: string): string => canonicalPathForCompare(p, process.platform, F);
	const keepCanon = new Set(snap.paths.map(canon));
	if (state.leasedCwd) keepCanon.add(canon(state.leasedCwd));
	keepCanon.add(canon(prevRecord.cwd));
	const keepBranches = new Set(snap.branches);
	const dropCanon = new Set(opts.paths.map(canon));
	const dropBranches = new Set(opts.branches);
	const record: SessionLeaseRecord = {
		...prevRecord,
		paths: prevRecord.paths.filter((p) => !dropCanon.has(canon(p)) || keepCanon.has(canon(p))),
		branches: prevRecord.branches.filter((b) => !dropBranches.has(b) || keepBranches.has(b)),
		updatedAt: nowFn(),
	};
	try {
		const stage = `${leasePath}.${randomHex(4)}.tmp`;
		F.writeFileSync(stage, JSON.stringify(record), "utf8");
		F.renameSync(stage, leasePath);
	} catch {
		/* best-effort: a stuck entry only over-protects, it never deletes */
	}
}

/** Remove one closed child's entries from this process's lease file (same mutex as writes). */
export async function releaseSessionLeaseEntries(opts: ReleaseSessionLeaseEntriesOptions): Promise<void> {
	const state = getGitLifecycleState();
	return withLifecycleMutex(state, () => releaseSessionLeaseEntriesInner(opts));
}

export type PruneSessionLeaseOptions = Omit<ReleaseSessionLeaseEntriesOptions, "paths" | "branches">;

async function pruneSessionLeaseInner(opts: PruneSessionLeaseOptions): Promise<void> {
	try {
		const F = withFs(opts.fsOps);
		const exec = opts.exec ?? defaultExecRunner;
		const nowFn = opts.now ?? Date.now;
		const state = getGitLifecycleState();
		const commonGitDir = opts.commonGitDir ?? (await resolveCommonGitDir(exec, opts.cwd));
		if (!commonGitDir) return;
		const pid = opts.pid ?? process.pid;
		const sessionToken = opts.sessionToken ?? state.sessionToken;
		if (!sessionToken) return;
		const leasePath = path.join(commonGitDir, "xiegent-leases", `${pid}-${sessionToken}.json`);
		let prevRecord: SessionLeaseRecord | undefined;
		try {
			const parsed: unknown = JSON.parse(F.readFileSync(leasePath, "utf8"));
			if (parsed != null && typeof parsed === "object") {
				const r = parsed as Record<string, unknown>;
				const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
				if (r.v === 1 && typeof r.cwd === "string" && isStrArr(r.paths) && isStrArr(r.branches)) prevRecord = r as unknown as SessionLeaseRecord;
			}
		} catch {
			return; // no (readable) lease of ours: nothing to prune
		}
		if (!prevRecord) return;
		let snap: ActiveWorktreeSnapshot = { paths: [], branches: [] };
		if (state.taskProvider) {
			// A failed or malformed snapshot must not read as "nothing active": dropping entries
			// on that guess could unlease a running task's worktree for another process's reaper.
			let s: ActiveWorktreeSnapshot;
			try {
				s = state.taskProvider.snapshot();
			} catch {
				return;
			}
			const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
			if (s == null || typeof s !== "object" || !isStrArr(s.paths) || !isStrArr(s.branches)) return;
			snap = { paths: [...s.paths], branches: [...s.branches] };
		}
		// Only the lead cwd and currently active tasks stay leased; every other entry (e.g. a
		// barrier lease of a task that has since closed, recorded before per-task release
		// existed) leaves the file so the reaper can judge that worktree on its merits.
		const canon = (p: string): string => canonicalPathForCompare(p, process.platform, F);
		const keepPaths = new Map<string, string>();
		const keep = (p: string): void => { const c = canon(p); if (!keepPaths.has(c)) keepPaths.set(c, p); };
		keep(prevRecord.cwd);
		if (state.leasedCwd) keep(state.leasedCwd);
		for (const p of snap.paths) keep(p);
		const record: SessionLeaseRecord = {
			...prevRecord,
			paths: [...keepPaths.values()],
			branches: [...new Set(snap.branches)],
			updatedAt: nowFn(),
		};
		try {
			const stage = `${leasePath}.${randomHex(4)}.tmp`;
			F.writeFileSync(stage, JSON.stringify(record), "utf8");
			F.renameSync(stage, leasePath);
		} catch {
			/* best-effort: a stuck entry only over-protects, it never deletes */
		}
	} catch {
		/* pruning never throws and never deletes a worktree */
	}
}

/** Drop this process's own lease entries that no active task or the lead cwd still needs (same mutex as writes). */
export async function pruneSessionLease(opts: PruneSessionLeaseOptions): Promise<void> {
	const state = getGitLifecycleState();
	return withLifecycleMutex(state, () => pruneSessionLeaseInner(opts));
}

function readLiveLeases(
	F: typeof fs,
	commonGitDir: string,
	pidAlive?: (pid: number) => boolean,
): { ok: true; leases: SessionLeaseRecord[] } | { ok: false } {
	const leasesDir = path.join(commonGitDir, "xiegent-leases");
	let names: string[];
	try {
		names = F.readdirSync(leasesDir);
	} catch (e) {
		return errCode(e) === "ENOENT" ? { ok: true, leases: [] } : { ok: false };
	}
	const leases: SessionLeaseRecord[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const filePath = path.join(leasesDir, name);
		let rec: SessionLeaseRecord;
		try {
			const parsed: unknown = JSON.parse(F.readFileSync(filePath, "utf8"));
			if (parsed == null || typeof parsed !== "object") return { ok: false };
			const r = parsed as Record<string, unknown>;
			const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
			if (r.v !== 1 || typeof r.pid !== "number" || typeof r.cwd !== "string" || !isStrArr(r.paths) || !isStrArr(r.branches))
				return { ok: false };
			rec = r as unknown as SessionLeaseRecord;
		} catch {
			return { ok: false };
		}
		if (pidStatus(rec.pid, pidAlive) === "dead") {
			try {
				F.unlinkSync(filePath);
			} catch {
				/* cleanup of a dead session's own lease file is best-effort */
			}
			continue;
		}
		leases.push(rec);
	}
	return { ok: true, leases };
}

interface ActiveSet {
	pathsCanon: Set<string>;
	branches: Set<string>;
	cwdsCanon: Set<string>;
}

function collectHandoff(into: { paths: string[]; branches: string[] }): void {
	const raw = (globalThis as Record<symbol, unknown>)[HANDOFF_KEY];
	const tasksRaw = (raw as { tasks?: unknown } | undefined)?.tasks ?? raw;
	const list: unknown[] = Array.isArray(tasksRaw)
		? tasksRaw
		: tasksRaw instanceof Map
			? [...tasksRaw.values()]
			: tasksRaw != null && typeof tasksRaw === "object"
				? Object.values(tasksRaw as Record<string, unknown>)
				: [];
	for (const item of list) {
		if (item == null || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const state = rec.state as Record<string, unknown> | undefined;
		const wt = (state?.worktree ?? rec.worktree) as Record<string, unknown> | string | undefined;
		if (typeof wt === "string") into.paths.push(wt);
		else if (wt != null && typeof wt === "object") {
			if (typeof wt.path === "string") into.paths.push(wt.path);
			if (typeof wt.branch === "string") into.branches.push(wt.branch);
		}
		if (typeof rec.path === "string") into.paths.push(rec.path);
		if (typeof rec.branch === "string") into.branches.push(rec.branch);
	}
}

export function collectActive(
	state: GitLifecycleSharedState,
	F: typeof fs,
	commonGitDir: string,
	pidAlive: ((pid: number) => boolean) | undefined,
	platform: string,
): { ok: true; active: ActiveSet } | { ok: false; reason: string } {
	const raw = { paths: [] as string[], branches: [] as string[] };
	if (state.taskProvider) {
		let snap: ActiveWorktreeSnapshot;
		try {
			snap = state.taskProvider.snapshot();
		} catch {
			return { ok: false, reason: "task-provider-error" };
		}
		if (snap == null || typeof snap !== "object") return { ok: false, reason: "task-provider-error" };
		if (Array.isArray(snap.paths)) raw.paths.push(...snap.paths.filter((p): p is string => typeof p === "string"));
		if (Array.isArray(snap.branches)) raw.branches.push(...snap.branches.filter((b): b is string => typeof b === "string"));
	}
	collectHandoff(raw);
	const leaseRead = readLiveLeases(F, commonGitDir, pidAlive);
	if (!leaseRead.ok) return { ok: false, reason: "lease-unreadable" };
	const pathsCanon = new Set(raw.paths.map((p) => canonicalPathForCompare(p, platform, F)));
	const branches = new Set(raw.branches);
	const cwdsCanon = new Set<string>();
	for (const lease of leaseRead.leases) {
		cwdsCanon.add(canonicalPathForCompare(lease.cwd, platform, F));
		for (const p of lease.paths) pathsCanon.add(canonicalPathForCompare(p, platform, F));
		for (const b of lease.branches) branches.add(b);
	}
	return { ok: true, active: { pathsCanon, branches, cwdsCanon } };
}

export function isActiveFor(active: ActiveSet, wtCanon: string, branch: string, protectCwdsCanon: readonly string[]): boolean {
	for (const c of protectCwdsCanon) if (isInsideOrEqual(c, wtCanon)) return true;
	for (const c of active.cwdsCanon) if (isInsideOrEqual(c, wtCanon)) return true;
	for (const p of active.pathsCanon) if (isInsideOrEqual(p, wtCanon)) return true;
	return active.branches.has(branch);
}

// ---------------------------------------------------------------------------
// git output parsing and worktree probes
// ---------------------------------------------------------------------------

export interface WorktreeEntry {
	path: string;
	head?: string;
	branch?: string;
	detached: boolean;
	locked: boolean;
	bare: boolean;
}

export function parseWorktreeListZ(stdout: string): WorktreeEntry[] {
	const entries: WorktreeEntry[] = [];
	let cur: WorktreeEntry | undefined;
	for (const tok of stdout.split("\0")) {
		if (tok.startsWith("worktree ")) {
			cur = { path: tok.slice("worktree ".length), detached: false, locked: false, bare: false };
			entries.push(cur);
			continue;
		}
		if (!cur) continue;
		if (tok.startsWith("HEAD ")) cur.head = tok.slice("HEAD ".length).trim().toLowerCase();
		else if (tok.startsWith("branch refs/heads/")) cur.branch = tok.slice("branch refs/heads/".length);
		else if (tok === "detached") cur.detached = true;
		else if (tok === "locked" || tok.startsWith("locked ")) cur.locked = true;
		else if (tok === "bare") cur.bare = true;
	}
	return entries;
}

export function countStatusEntries(stdout: string, nmIsLink: boolean, excludeNodeModules = false, exemptIgnored?: (entry: string) => boolean): number {
	let count = 0;
	const toks = stdout.split("\0");
	for (let i = 0; i < toks.length; i++) {
		const rec = toks[i];
		if (rec.length < 4) continue;
		// Rename/copy records are `XY <new>\0<old>`: the next token is the old path, not a record.
		if (rec[0] === "R" || rec[0] === "C" || rec[1] === "R" || rec[1] === "C") i += 1;
		const entry = rec.slice(3);
		if (excludeNodeModules && entry.split(/[\\/]/, 1)[0] === "node_modules") continue;
		// Git emits "/" in -z paths even on Windows. Root dependencies have their own removal checks.
		if (rec.startsWith("!! ")) {
			if (entry.startsWith("node_modules/") || (nmIsLink && entry === "node_modules")) continue;
			if (exemptIgnored?.(entry.replace(/\/$/, ""))) continue;
		}
		if (nmIsLink && rec.startsWith("??") && (entry === "node_modules" || entry === "node_modules/")) continue;
		count += 1;
	}
	return count;
}

type NmState = "absent" | "link" | "real" | "error";

export function nodeModulesState(F: typeof fs, wtPath: string): NmState {
	try {
		return F.lstatSync(path.join(wtPath, "node_modules")).isSymbolicLink() ? "link" : "real";
	} catch (e) {
		return errCode(e) === "ENOENT" ? "absent" : "error";
	}
}

// A nested link's parent may have been replaced since status. Never traverse a link to reach another.
function ignoredEntryStat(F: typeof fs, wtPath: string, entry: string): fs.Stats | undefined {
	try {
		const parts = entry.split("/");
		let dir = wtPath;
		for (const part of parts.slice(0, -1)) {
			dir = path.join(dir, part);
			if (!F.lstatSync(dir).isDirectory()) return undefined;
		}
		return F.lstatSync(path.join(wtPath, entry));
	} catch {
		return undefined;
	}
}

/** True when another registered worktree's node_modules link resolves to `source`. Throws when a link can't be read. */
function nodeModulesLinkedByPeer(F: typeof fs, peers: WorktreeEntry[], wtPath: string, source: string, platform: string): boolean {
	return peers.some((entry) => {
		if (entry.bare || entry.path === wtPath) return false;
		const other = path.join(entry.path, "node_modules");
		try {
			if (!F.lstatSync(other).isSymbolicLink()) return false;
			const target = path.resolve(entry.path, F.readlinkSync(other));
			return resolvedPathForCompare(F.realpathSync(target), platform) === source;
		} catch (e) {
			if (errCode(e) === "ENOENT") return false;
			throw e;
		}
	});
}

async function isCleanWorktree(exec: ExecRunner, F: typeof fs, wtPath: string, nmIsLink: boolean, links?: string[]): Promise<"clean" | "dirty" | "failed"> {
	// --no-optional-locks: status must not refresh and rewrite a racy index, which would move the index mtime (an activity
	// signal of the idle rule) to now just because the worktree was looked at (#99).
	// Even a non-forced worktree remove can delete ignored files. Ask for matching directories as a
	// single entry, and fail closed on warnings (e.g. Git couldn't read a directory but exited zero).
	const r = await runExec(exec, "git", ["--no-optional-locks", "-c", "status.showUntrackedFiles=all", "status", "--porcelain", "-z", "--ignored=matching"], wtPath, 5000);
	if (r.code !== 0 || r.stderr.trim()) return "failed";
	const count = countStatusEntries(r.stdout, nmIsLink, false, (entry) => {
		const stat = ignoredEntryStat(F, wtPath, entry);
		if (entry === "tsconfig.tsbuildinfo" && stat?.isFile()) return true;
		if (!stat?.isSymbolicLink()) return false;
		links?.push(entry);
		return true;
	});
	return count === 0 ? "clean" : "dirty";
}

/**
 * The worktree's own git dir and whether it is the main worktree. `undefined` when git cannot
 * answer: not the main worktree as far as we know, and no git dir to read activity from.
 */
async function probeWorktreeGitDir(
	exec: ExecRunner,
	wtPath: string,
	platform: string,
	F: typeof fs,
): Promise<{ gitDir: string; isMain: boolean } | undefined> {
	const r = await runExec(exec, "git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], wtPath, 5000);
	if (r.code !== 0) return undefined;
	const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
	if (lines.length < 2) return undefined;
	const gitDir = path.isAbsolute(lines[0]) ? lines[0] : path.resolve(wtPath, lines[0]);
	const a = canonicalPathForCompare(gitDir, platform, F);
	const b = canonicalPathForCompare(path.isAbsolute(lines[1]) ? lines[1] : path.resolve(wtPath, lines[1]), platform, F);
	return { gitDir, isMain: a === b };
}

function isActivityTime(ms: number | undefined): ms is number {
	return ms !== undefined && Number.isFinite(ms) && ms > 0;
}

/**
 * Last activity of a linked worktree, as the latest mtime among: its git dir and every entry
 * directly in it (HEAD, index, ORIG_HEAD, logs, ...), its HEAD reflog (`logs/HEAD`), the branch
 * reflog in the common dir, and the worktree's top-level folder. Commits, checkouts, `git add`,
 * and files created or renamed at the top level move one of these; any agent's work does, so
 * this needs no knowledge of who uses the folder (#95).
 *
 * Fail-closed: `undefined` (the caller preserves the worktree) when the git dir, its HEAD, or the
 * top-level folder cannot be stat'ed, when the git dir cannot be listed, or when any other file
 * fails with something other than ENOENT (EACCES, EPERM, EBUSY), or an mtime is non-finite or non-positive.
 * A missing optional file (no reflog, no index yet, an entry gone between list and stat) is fine.
 */
export function readWorktreeLastActivityMs(probe: WorktreeActivityProbe, F: typeof fs = fs): number | undefined {
	let latest = -Infinity;
	const take = (p: string, required: boolean): boolean => {
		let m: number;
		try {
			m = F.statSync(p).mtimeMs;
		} catch (e) {
			return !required && errCode(e) === "ENOENT";
		}
		if (!isActivityTime(m)) return false;
		if (m > latest) latest = m;
		return true;
	};
	if (!take(probe.gitDir, true) || !take(path.join(probe.gitDir, "HEAD"), true) || !take(probe.path, true)) return undefined;
	let names: string[];
	try {
		names = F.readdirSync(probe.gitDir);
	} catch {
		return undefined;
	}
	for (const name of names) if (!take(path.join(probe.gitDir, name), false)) return undefined;
	if (!take(path.join(probe.gitDir, "logs", "HEAD"), false)) return undefined;
	const segs = probe.branch.split("/");
	// Never build a path from a branch name that could leave logs/refs/heads.
	if (probe.branch && !segs.some((s) => s === "" || s === "." || s === "..") && !/[\x00-\x1f\x7f\\:]/.test(probe.branch)) {
		if (!take(path.join(probe.commonGitDir, "logs", "refs", "heads", ...segs), false)) return undefined;
	}
	return Number.isFinite(latest) ? latest : undefined;
}

export type ReapIdleVerdict = "ok" | "recent-activity" | "not-started" | "activity-unreadable";

/**
 * Whether a merged, clean worktree has been idle long enough to reap. The age must be strictly
 * greater than the limit: an age exactly at the limit is still "recent" (when unsure, keep).
 * A branch that never moved ("not started") waits REAP_UNSTARTED_MIN_IDLE_MS, any other branch
 * REAP_MIN_IDLE_MS. An unknown activity time or clock preserves the worktree.
 */
export function reapIdleVerdict(nowMs: number, lastActivityMs: number | undefined, unstarted: boolean): ReapIdleVerdict {
	if (!isActivityTime(lastActivityMs) || !isActivityTime(nowMs)) return "activity-unreadable";
	const limit = unstarted ? REAP_UNSTARTED_MIN_IDLE_MS : REAP_MIN_IDLE_MS;
	if (nowMs - lastActivityMs > limit) return "ok";
	return unstarted ? "not-started" : "recent-activity";
}

/**
 * True only when the branch reflog holds exactly one entry (its creation) and that entry is the
 * current tip: the branch has had no commit of its own. An absent reflog (core.logAllRefUpdates
 * off, expired, reftable without logs), a failed git call, or a tip that differs from the sole
 * entry all answer false, so only the plain REAP_MIN_IDLE_MS rule applies to them.
 */
async function branchNeverMoved(exec: ExecRunner, repoRoot: string, branch: string, tipSha: string): Promise<boolean> {
	const r = await runExec(exec, "git", ["log", "--walk-reflogs", "-n", "2", "--format=%H", `refs/heads/${branch}`, "--"], repoRoot, 5000);
	if (r.code !== 0) return false;
	const lines = r.stdout.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l.length > 0);
	return lines.length === 1 && lines[0] === tipSha;
}

function isValidBranchForCas(branch: string): boolean {
	if (branch === "main" || branch === "master" || branch === "HEAD") return false;
	if (/[\x00-\x1f\x7f]/.test(branch)) return false;
	if (branch.split("/").includes("..")) return false;
	return true;
}

// ---------------------------------------------------------------------------
// Safe Reaper
// ---------------------------------------------------------------------------

// Inspect the entire shell before unlinking anything: even one real file preserves it all.
function removeWorktreeShell(F: typeof fs, root: string, win: boolean): boolean {
	const walk = (p: string, remove: boolean): boolean => {
		const stat = F.lstatSync(p);
		if (stat.isSymbolicLink()) {
			if (p === root) return false;
			if (!remove) return true;
			if (win) F.rmdirSync(p);
			else F.unlinkSync(p);
			try {
				F.lstatSync(p);
				return false;
			} catch (e) {
				return errCode(e) === "ENOENT";
			}
		}
		if (!stat.isDirectory()) return false;
		for (const name of F.readdirSync(p)) if (!walk(path.join(p, name), remove)) return false;
		if (remove) F.rmdirSync(p);
		return true;
	};
	try {
		return walk(root, false) && walk(root, true);
	} catch {
		try {
			F.lstatSync(root);
			return false;
		} catch (e) {
			return errCode(e) === "ENOENT";
		}
	}
}

interface ReapCandidate {
	wtPath: string;
	wtCanon: string;
	branch: string;
	localTipSha: string;
	gitDir: string;
	activityMs: number;
	unstarted: boolean;
}

async function runSafeReaperInner(opts: GitLifecycleOptions, state: GitLifecycleSharedState): Promise<ReapReport> {
	const report: ReapReport = { reapedWorktrees: [], reapedBranches: [], skipped: [] };
	const F = withFs(opts.fsOps);
	const exec = opts.exec ?? defaultExecRunner;
	const nowFn = opts.now ?? Date.now;
	const platform = opts.platform ?? process.platform;
	const win = platform === "win32";

	const repo = await resolveRepo(exec, opts.cwd);
	if (!repo) {
		report.skipped.push({ target: opts.cwd, reason: "not-a-repo" });
		return report;
	}
	const { commonGitDir, repoRoot } = repo;
	// Network-bound merged-PR lookup finishes before the lifecycle lock is taken.
	const mergedOids = await fetchMergedHeadOids(state, exec, repoRoot, canonicalPathForCompare(commonGitDir, platform, F), nowFn);
	const originExists = await originMainExists(exec, repoRoot);

	const checkMerged = async (sha: string): Promise<boolean> =>
		mergedOids.has(sha) || (await isAncestorOfOriginMain(exec, repoRoot, sha, originExists));

	const active0 = collectActive(state, F, commonGitDir, opts.pidAlive, platform);
	if (!active0.ok) {
		report.skipped.push({ target: commonGitDir, reason: active0.reason });
		return report;
	}
	const protectCwdsCanon = [
		canonicalPathForCompare(opts.cwd, platform, F),
		canonicalPathForCompare(opts.processCwd ?? process.cwd(), platform, F),
	];
	// #155 R5: never reap a worktree inside the shared store or one that contains it. Both sides are
	// resolved again on every call, so an alias created between scan and removal is still caught.
	const sharedRoots = sharedNodeModulesRoots(platform, opts.sharedNodeModulesRoot);
	// Physical spelling, or undefined when it cannot be determined: only a genuinely missing tail
	// (ENOENT with no entry, not a dangling link) walks up; any other read error fails closed.
	const strictCanon = (p: string): string | undefined => {
		const rp = typeof F.realpathSync?.native === "function" ? F.realpathSync.native : F.realpathSync;
		const rest: string[] = [];
		for (let cur = path.resolve(p); ; ) {
			try {
				return resolvedPathForCompare(path.join(rp(cur), ...rest), platform);
			} catch (e) {
				if (errCode(e) !== "ENOENT") return undefined;
			}
			try {
				if (F.lstatSync(cur, { throwIfNoEntry: false })) return undefined;
			} catch {
				return undefined;
			}
			const parent = path.dirname(cur);
			if (parent === cur) return undefined;
			rest.unshift(path.basename(cur));
			cur = parent;
		}
	};
	// Resolves `p` one entry at a time and returns the physical spelling of every entry crossed
	// (directories and links) plus the final path: a store reached through a link inside the
	// candidate breaks when the candidate goes, wherever it lands. Undefined (fail closed) on a read
	// error or a link loop; only a genuinely missing entry ends the walk early.
	const crossedEntries = (p: string): { crossed: string[]; final: string } | undefined => {
		const rp = typeof F.realpathSync?.native === "function" ? F.realpathSync.native : F.realpathSync;
		const split = (q: string) => q.split(/[\\/]+/).filter((n) => n && n !== ".");
		const abs = path.resolve(p);
		let done = path.parse(abs).root;
		const todo = split(abs.slice(done.length));
		const crossed: string[] = [];
		try {
			for (let hops = 0; todo.length > 0; ) {
				const name = todo.shift() as string;
				if (name === "..") { done = path.dirname(done); continue; }
				const next = path.join(done, name);
				const st = F.lstatSync(next, { throwIfNoEntry: false });
				if (!st) return { crossed, final: resolvedPathForCompare(path.join(rp(done), name, ...todo), platform) };
				crossed.push(resolvedPathForCompare(path.join(rp(done), name), platform));
				if (!st.isSymbolicLink()) { done = next; continue; }
				if (++hops > 40) return undefined;
				const target = F.readlinkSync(next);
				if (path.isAbsolute(target)) done = path.parse(target).root;
				todo.unshift(...split(path.isAbsolute(target) ? target.slice(done.length) : target));
			}
			return { crossed, final: resolvedPathForCompare(rp(done), platform) };
		} catch {
			return undefined;
		}
	};
	const touchesSharedStore = (wtPath: string): boolean => sharedRoots.some((sharedRoot) => {
		const storePhys = strictCanon(sharedRoot);
		const wtPhys = strictCanon(wtPath);
		const chain = crossedEntries(sharedRoot);
		if (storePhys === undefined || wtPhys === undefined || chain === undefined) return true;
		const overlap = (a: string, b: string) => isInsideOrEqual(a, b) || isInsideOrEqual(b, a);
		// Lexical too: a root link spelled beneath the worktree must not be deleted with it.
		const storeLex = resolvedPathForCompare(path.resolve(sharedRoot), platform);
		const wtLex = resolvedPathForCompare(path.resolve(wtPath), platform);
		return overlap(wtPhys, storePhys) || overlap(wtLex, storeLex) || overlap(wtPhys, storeLex) || overlap(wtLex, storePhys)
			|| overlap(wtPhys, chain.final) || overlap(wtLex, chain.final)
			|| chain.crossed.some((c) => isInsideOrEqual(c, wtPhys) || isInsideOrEqual(c, wtLex));
	});

	const readActivity = (probe: WorktreeActivityProbe): number | undefined => {
		try {
			return (opts.readActivityMs ?? ((p: WorktreeActivityProbe) => readWorktreeLastActivityMs(p, F)))(probe);
		} catch {
			return undefined;
		}
	};

	// Phase A initial scan: the full 6-way AND, before any lock is held.
	const listRes = await runExec(exec, "git", ["worktree", "list", "--porcelain", "-z"], repoRoot, 5000);
	if (listRes.code !== 0) {
		report.skipped.push({ target: repoRoot, reason: "worktree-list-failed" });
		return report;
	}
	const candidates: ReapCandidate[] = [];
	const keepBranches = new Set<string>();
	const entries = parseWorktreeListZ(listRes.stdout);
	const checkoutCounts = new Map<string, number>();
	for (const wt of entries) {
		if (wt.branch && !wt.bare && !wt.detached) checkoutCounts.set(wt.branch, (checkoutCounts.get(wt.branch) ?? 0) + 1);
	}
	for (let idx = 0; idx < entries.length; idx++) {
		const entry = entries[idx];
		if (idx === 0 || entry.bare) continue; // the main worktree is never a target
		const skip = (reason: string) => report.skipped.push({ target: entry.path, reason });
		if (entry.locked) { skip("locked"); continue; }
		if (entry.detached || !entry.branch) { skip("detached"); continue; }
		const branch = entry.branch;
		// Git permits a forced second checkout of the same ref. Neither working copy is exclusively ours.
		if ((checkoutCounts.get(branch) ?? 0) > 1) { keepBranches.add(branch); skip("branch-checked-out-elsewhere"); continue; }
		const wtGit = await probeWorktreeGitDir(exec, entry.path, platform, F);
		if (wtGit?.isMain) { skip("main-worktree"); continue; }
		const wtCanon = canonicalPathForCompare(entry.path, platform, F);
		if (touchesSharedStore(entry.path)) { skip("shared-node-modules-root"); continue; }
		if (isActiveFor(active0.active, wtCanon, branch, protectCwdsCanon)) { skip("active"); continue; }
		// Take a baseline before the clean/tip probes. Judge it last to keep the existing
		// reasons (dirty, unmerged, ...) first in the report.
		const activityMs = wtGit ? readActivity({ path: entry.path, gitDir: wtGit.gitDir, commonGitDir, branch }) : undefined;
		const nm = nodeModulesState(F, entry.path);
		if (nm === "error") { skip("node-modules-unreadable"); continue; }
		const clean = await isCleanWorktree(exec, F, entry.path, nm === "link");
		if (clean === "failed") { skip("status-failed"); continue; }
		if (clean === "dirty") { skip("dirty"); continue; }
		const headSha = await revParseSha(exec, entry.path, "HEAD^{commit}");
		const branchSha = await revParseSha(exec, repoRoot, `refs/heads/${branch}^{commit}`);
		if (!headSha || !branchSha || headSha !== branchSha) { skip("tip-mismatch"); continue; }
		if (!(await checkMerged(headSha))) { skip("unmerged"); continue; }
		// #95: "merged" by ancestry also matches a branch just cut from main that an agent is
		// working in. Recent activity, or a never-moved branch younger than the longer limit, keeps it.
		if (!wtGit || !isActivityTime(activityMs)) { skip("activity-unreadable"); continue; }
		const unstarted = await branchNeverMoved(exec, repoRoot, branch, headSha);
		const idle = reapIdleVerdict(nowFn(), activityMs, unstarted);
		if (idle !== "ok") { skip(idle); continue; }
		if (nm === "real") {
			let shared: boolean;
			try {
				shared = nodeModulesLinkedByPeer(F, entries, entry.path, path.posix.join(wtCanon, "node_modules"), platform);
			} catch {
				skip("node-modules-unreadable");
				continue;
			}
			if (shared) { skip("node-modules-shared"); continue; }
		}
		candidates.push({ wtPath: entry.path, wtCanon, branch, localTipSha: headSha, gitDir: wtGit.gitDir, activityMs, unstarted });
	}

	// Critical section: lifecycle lock. A pre-existing lock is never waited out here; a stale
	// one (dead owner pid, older than STALE_LOCK_MIN_AGE_MS) is reclaimed and the acquire
	// retried, and ENOENT on the re-read (a just-finished owner) earns one retry, nothing more.
	const lockPath = path.join(commonGitDir, "xiegent-lifecycle.lock");
	let handle: LifecycleLockHandle | undefined;
	const probe = newOwnerStartProbe();
	const reader = opts.processStartTime ?? readProcessStartTime;
	for (let attempt = 0; attempt < 2 && !handle; attempt++) {
		handle = await acquireOrReclaimWithStart(F, commonGitDir, "reaper", nowFn, opts.pidAlive, reader, probe);
		if (handle) break;
		const cur = readLockRecord(F, lockPath);
		if (cur.kind !== "missing") {
			const confirmedDead = cur.kind === "ok" && pidStatus(cur.record.pid, opts.pidAlive) === "dead";
			const reason = confirmedDead
				? "stale-lifecycle-lock"
				: probe.verdict === "owner-start-unknown"
					? "lifecycle-locked-owner-start-unknown"
					: "lifecycle-locked";
			report.skipped.push({ target: commonGitDir, reason });
			return report;
		}
	}
	if (!handle) {
		report.skipped.push({ target: commonGitDir, reason: "lifecycle-locked" });
		return report;
	}
	if (probe.reclaimedBy) report.reclaimedLock = { lockPath, basis: probe.reclaimedBy };

	let aborted = false;
	try {
		for (const cand of candidates) {
			// Pre-delete re-verification: active set, node_modules, cleanliness, tip, activity.
			const fresh = collectActive(state, F, commonGitDir, opts.pidAlive, platform);
			if (!fresh.ok) {
				report.skipped.push({ target: commonGitDir, reason: fresh.reason });
				aborted = true;
				break;
			}
			if (isActiveFor(fresh.active, cand.wtCanon, cand.branch, protectCwdsCanon)) {
				report.skipped.push({ target: cand.wtPath, reason: "active-changed" });
				continue;
			}
			const nmAgain = nodeModulesState(F, cand.wtPath);
			if (nmAgain === "error") {
				report.skipped.push({ target: cand.wtPath, reason: "node-modules-unreadable" });
				continue;
			}
			// Refresh the registered paths under the lock, before the final clean/tip checks.
			let peers: WorktreeEntry[] = [];
			if (nmAgain === "real") {
				const listed = await runExec(exec, "git", ["worktree", "list", "--porcelain", "-z"], repoRoot, 5000);
				if (listed.code !== 0) {
					report.skipped.push({ target: cand.wtPath, reason: "worktree-list-failed" });
					continue;
				}
				peers = parseWorktreeListZ(listed.stdout);
			}
			const links: string[] = [];
			const cleanAgain = await isCleanWorktree(exec, F, cand.wtPath, nmAgain === "link", links);
			if (cleanAgain !== "clean") {
				report.skipped.push({ target: cand.wtPath, reason: "dirty" });
				continue;
			}
			const headAgain = await revParseSha(exec, cand.wtPath, "HEAD^{commit}");
			const branchAgain = await revParseSha(exec, repoRoot, `refs/heads/${cand.branch}^{commit}`);
			if (headAgain !== cand.localTipSha || branchAgain !== cand.localTipSha) {
				report.skipped.push({ target: cand.wtPath, reason: "tip-changed" });
				continue;
			}
			// Refresh both checkout ownership and shared dependencies as the last awaited probe.
			// An external Git process is not serialized by our lifecycle lock.
			const listed = await runExec(exec, "git", ["worktree", "list", "--porcelain", "-z"], repoRoot, 5000);
			if (listed.code !== 0 || !listed.stdout.trim() || listed.stderr.trim()) {
				keepBranches.add(cand.branch);
				report.skipped.push({ target: cand.wtPath, reason: "worktree-list-failed" });
				continue;
			}
			peers = parseWorktreeListZ(listed.stdout);
			const checkedOut = peers.filter((wt) => wt.branch === cand.branch);
			if (checkedOut.length !== 1 || checkedOut[0].locked ||
				canonicalPathForCompare(checkedOut[0].path, platform, F) !== cand.wtCanon) {
				keepBranches.add(cand.branch);
				report.skipped.push({ target: cand.wtPath, reason: checkedOut.length > 1 ? "branch-checked-out-elsewhere" : "checkout-changed" });
				continue;
			}

			// A fetch or a touch of the worktree folder can leave both status and tip unchanged.
			// Status uses --no-optional-locks, so the scan itself won't refresh a racy index.
			// Recheck after all awaited probes, before touching even the dependency tree.
			const activity = readActivity({ path: cand.wtPath, gitDir: cand.gitDir, commonGitDir, branch: cand.branch });
			const idle = reapIdleVerdict(nowFn(), activity, cand.unstarted);
			if (idle !== "ok" || activity !== cand.activityMs) {
				report.skipped.push({ target: cand.wtPath, reason: idle === "ok" ? "activity-changed" : idle });
				continue;
			}

			if (touchesSharedStore(cand.wtPath)) {
				report.skipped.push({ target: cand.wtPath, reason: "shared-node-modules-root" });
				continue;
			}
			const nmPath = path.join(cand.wtPath, "node_modules");
			const source = path.posix.join(cand.wtCanon, "node_modules");
			if (nmAgain === "real") {
				try {
					if (nodeModulesLinkedByPeer(F, peers, cand.wtPath, source, platform)) {
						report.skipped.push({ target: cand.wtPath, reason: "node-modules-shared" });
						continue;
					}
				} catch {
					report.skipped.push({ target: cand.wtPath, reason: "node-modules-unreadable" });
					continue;
				}
			}

			// Do not let Git traverse an ignored junction, even if its target is outside the repository.
			try {
				for (const entry of links) {
					if (!ignoredEntryStat(F, cand.wtPath, entry)?.isSymbolicLink()) throw new Error("link changed");
					const link = path.join(cand.wtPath, entry);
					F.unlinkSync(link);
					if (F.lstatSync(link, { throwIfNoEntry: false })) throw new Error("link still present");
				}
			} catch {
				report.skipped.push({ target: cand.wtPath, reason: "link-remove-failed" });
				continue;
			}

			if (nodeModulesState(F, cand.wtPath) !== nmAgain) {
				report.skipped.push({ target: cand.wtPath, reason: nmAgain === "real" ? "node-modules-remove-failed" : "link-remove-failed" });
				continue;
			}
			let linkTarget: string | undefined;
			let linkRemoved = false;
			if (nmAgain === "link") {
				try {
					linkTarget = F.readlinkSync(nmPath);
					if (win) F.rmdirSync(nmPath);
					else F.unlinkSync(nmPath);
				} catch {
					// ENOENT from removal is not the subsequent, independent absence check.
					report.skipped.push({ target: cand.wtPath, reason: "link-remove-failed" });
					continue;
				}
				try {
					F.lstatSync(nmPath);
					// Still present: never let `git worktree remove` follow the link.
					report.skipped.push({ target: cand.wtPath, reason: "link-remove-failed" });
					continue;
				} catch (e) {
					if (linkTarget === undefined || errCode(e) !== "ENOENT") {
						report.skipped.push({ target: cand.wtPath, reason: "link-remove-failed" });
						continue;
					}
					linkRemoved = true;
				}
			} else if (nmAgain === "real") {
				try {
					if (!F.lstatSync(nmPath).isDirectory() || resolvedPathForCompare(F.realpathSync(nmPath), platform) !== source) {
						report.skipped.push({ target: cand.wtPath, reason: "node-modules-remove-failed" });
						continue;
					}
					F.rmSync(nmPath, { recursive: true, force: true, maxRetries: 3 });
				} catch {
					report.skipped.push({ target: cand.wtPath, reason: "node-modules-remove-failed" });
					continue;
				}
			}

			const removeRes = await runMutatingGit(state, handle, exec, ["worktree", "remove", "--", cand.wtPath], repoRoot, 10_000);
			if (removeRes.code !== 0) {
				if (linkRemoved && linkTarget !== undefined) {
					try {
						F.symlinkSync(linkTarget, nmPath, win ? "junction" : "dir");
					} catch {
						/* best-effort link restore */
					}
				}
				report.skipped.push({ target: cand.wtPath, reason: "worktree-remove-failed" });
				continue;
			}
			report.reapedWorktrees.push(cand.wtPath);
			if (!removeWorktreeShell(F, cand.wtPath, win)) {
				report.skipped.push({ target: cand.wtPath, reason: "leftover-shell" });
			}

			// A checkout may have joined since our initial snapshot. update-ref's oid CAS
			// does not protect a branch still used by another worktree. Keep it on errors too.
			const checkout = await runExec(exec, "git", ["worktree", "list", "--porcelain", "-z"], repoRoot, 5000);
			if (checkout.code !== 0 || !checkout.stdout.trim() || checkout.stderr.trim()) {
				keepBranches.add(cand.branch);
				report.skipped.push({ target: cand.branch, reason: "worktree-list-failed" });
				continue;
			}
			if (parseWorktreeListZ(checkout.stdout).some((wt) => wt.branch === cand.branch)) {
				keepBranches.add(cand.branch);
				report.skipped.push({ target: cand.branch, reason: "branch-checked-out-elsewhere" });
				continue;
			}

			// A lease may have landed while `worktree remove` was awaited; the CAS below only
			// checks the SHA, not activation, so refresh the active set before deleting the
			// branch. Unreadable leases / provider errors abort the rest of the pass.
			const freshAfterRemove = collectActive(state, F, commonGitDir, opts.pidAlive, platform);
			if (!freshAfterRemove.ok) {
				report.skipped.push({ target: commonGitDir, reason: freshAfterRemove.reason });
				aborted = true;
				break;
			}
			if (isActiveFor(freshAfterRemove.active, cand.wtCanon, cand.branch, protectCwdsCanon)) {
				report.skipped.push({ target: cand.branch, reason: "active-changed" });
				continue;
			}

			if (!isValidBranchForCas(cand.branch)) {
				report.skipped.push({ target: cand.branch, reason: "invalid-branch" });
				continue;
			}
			const cas = await runMutatingGit(
				state,
				handle,
				exec,
				["update-ref", "--no-deref", "-d", `refs/heads/${cand.branch}`, cand.localTipSha],
				repoRoot,
				5000,
			);
			if (cas.code === 0) report.reapedBranches.push(cand.branch);
			else report.skipped.push({ target: cand.branch, reason: "tip-changed" });
		}

		// Phase B: standalone local branches, same CAS deletion under the same lock.
		if (!aborted) {
			const refRes = await runExec(
				exec,
				"git",
				["for-each-ref", "--format=%(refname:short)%00%(objectname)%00%(worktreepath)", "refs/heads/"],
				repoRoot,
				5000,
			);
			if (refRes.code === 0) {
				const activeB0 = collectActive(state, F, commonGitDir, opts.pidAlive, platform);
				if (!activeB0.ok) {
					report.skipped.push({ target: commonGitDir, reason: activeB0.reason });
				} else {
					for (const line of refRes.stdout.split(/\r?\n/)) {
						if (!line) continue;
						const [branch, oidRaw, wtpath] = line.split("\0");
						if (!branch || keepBranches.has(branch) || !isValidBranchForCas(branch)) continue;
						if (wtpath) continue; // checked out somewhere
						const oid = (oidRaw ?? "").trim().toLowerCase();
						if (!SHA40.test(oid)) continue;
						if (activeB0.active.branches.has(branch)) continue;
						if (!(await checkMerged(oid))) continue;
						// #95 without a worktree: a branch that never moved is "not started" and waits
						// REAP_UNSTARTED_MIN_IDLE_MS from its reflog's mtime. No readable reflog keeps it.
						const segs = branch.split("/");
						let reflogMs: number | undefined;
						if (!segs.some((s) => s === "" || s === "." || s === "..") && !/[\x00-\x1f\x7f\\:]/.test(branch)) {
							try {
								reflogMs = F.statSync(path.join(commonGitDir, "logs", "refs", "heads", ...segs)).mtimeMs;
							} catch {
								reflogMs = undefined;
							}
						}
						if (!isActivityTime(reflogMs)) {
							report.skipped.push({ target: branch, reason: "activity-unreadable" });
							continue;
						}
						if (await branchNeverMoved(exec, repoRoot, branch, oid)) {
							const idle = reapIdleVerdict(nowFn(), reflogMs, true);
							if (idle !== "ok") {
								report.skipped.push({ target: branch, reason: idle });
								continue;
							}
						}
						const freshB = collectActive(state, F, commonGitDir, opts.pidAlive, platform);
						if (!freshB.ok) {
							report.skipped.push({ target: commonGitDir, reason: freshB.reason });
							break;
						}
						if (freshB.active.branches.has(branch)) {
							report.skipped.push({ target: branch, reason: "active-changed" });
							continue;
						}
						const cas = await runMutatingGit(state, handle, exec, ["update-ref", "--no-deref", "-d", `refs/heads/${branch}`, oid], repoRoot, 5000);
						if (cas.code === 0) report.reapedBranches.push(branch);
						else report.skipped.push({ target: branch, reason: "tip-changed" });
					}
				}
			}
		}
	} finally {
		handle.release();
	}
	return report;
}

export async function runSafeReaper(opts: GitLifecycleOptions): Promise<ReapReport> {
	const state = getGitLifecycleState();
	return withLifecycleMutex(state, () => runSafeReaperInner(opts, state));
}

// ---------------------------------------------------------------------------
// drift detection and output sanitization
// ---------------------------------------------------------------------------

function truncateCodePoints(s: string, max: number): string {
	if (max <= 0) return "";
	const cps = [...s];
	if (cps.length <= max) return s;
	return cps.slice(0, max - 1).join("") + "…";
}

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * Untrusted identifier (worktree basename, branch name) for the drift block, in order:
 * redact the *whole* raw string first (a secret straddling the cut must not leak), strip
 * NUL/control chars, truncate on code-point boundaries, then XML-escape last.
 */
export function sanitizeDriftField(raw: string, maxCodePoints: number): string {
	const redacted = redactText(String(raw ?? ""));
	const stripped = redacted.replace(CONTROL_CHARS, "");
	const truncated = truncateCodePoints(stripped, maxCodePoints);
	return truncated.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncateBadge(s: string): string {
	if (s.length <= MAX_DRIFT_BADGE_CHARS) return s;
	let out = "";
	for (const ch of s) {
		if (out.length + ch.length > MAX_DRIFT_BADGE_CHARS - 1) break;
		out += ch;
	}
	return out + "…";
}

interface DriftItem {
	name: string;
	branch: string;
	reasons: string[];
	/** Uncommitted changes in a linked worktree: `/worktrees archive <name>` can save and clean it. */
	archivable?: boolean;
}

/** Archive trims its argument and resolves the basename against the full list, including clean and unscanned entries. */
export function isArchivableWorktreeName(name: string, entries: readonly WorktreeEntry[]): boolean {
	return name !== "" && name === name.trim() && !name.includes("..") && !/[\\/\x00-\x1f\x7f-\x9f]/.test(name)
		&& entries.filter((entry) => path.basename(entry.path) === name).length === 1;
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
	return `${n} ${n === 1 ? singular : pluralForm}`;
}

function composeDriftSnapshot(p: {
	behind: number;
	unpushedWt: number;
	dirtyWt: number;
	unknownWt: number;
	currentBranch: string;
	items: DriftItem[];
	unscannedCount: number;
}): DriftSnapshot {
	const base: DriftSnapshot = {
		hasDrift: false,
		behind: p.behind,
		unpushedWt: p.unpushedWt,
		dirtyWt: p.dirtyWt,
		unknownWt: p.unknownWt,
	};
	if (p.behind === 0 && p.unpushedWt === 0 && p.dirtyWt === 0 && p.unknownWt === 0) return base;

	const branchPlain = truncateCodePoints(redactText(String(p.currentBranch || "HEAD")).replace(CONTROL_CHARS, ""), 16);
	const segments: string[] = [];
	if (p.behind > 0) segments.push(`${branchPlain} ↓${p.behind}`);
	if (p.unpushedWt > 0) segments.push(`미푸시 wt ${p.unpushedWt}`);
	if (p.dirtyWt > 0) segments.push(`미커밋 wt ${p.dirtyWt}`);
	if (p.unknownWt > 0) segments.push(`확인실패 wt ${p.unknownWt}`);
	const badgeText = truncateBadge(`git: ${segments.join(" · ")}`);

	const headerExtra = p.unknownWt > 0 ? `, ${plural(p.unknownWt, "check-failed worktree")}` : "";
	const header = `Drift detected: ${plural(p.behind, "commit")} behind, ${plural(p.unpushedWt, "unpushed worktree")}, ${plural(p.dirtyWt, "uncommitted worktree")}${headerExtra}`;
	let shown = Math.min(p.items.length, MAX_DRIFT_ITEMS);
	let block = "";
	for (;;) {
		const omitted = p.items.length - shown + p.unscannedCount;
		const lines = [
			"<xiegent-git-drift>",
			header,
			...p.items
				.slice(0, shown)
				.map((it) => {
					const name = sanitizeDriftField(it.name, 32);
					const archive = it.archivable && name === it.name ? ` → /worktrees archive ${name}` : "";
					return `- ${name} (${sanitizeDriftField(it.branch, 40)}): ${it.reasons.join(", ")}${archive}`;
				}),
			...(omitted > 0 ? [`- ${plural(omitted, "more worktree")}`] : []),
			...(p.dirtyWt > 0 ? ["Archive stale ones with the user command /worktrees archive <name>."] : []),
			"</xiegent-git-drift>",
		];
		block = lines.join("\n");
		if (Buffer.byteLength(block, "utf8") <= MAX_DRIFT_BLOCK_BYTES || shown === 0) break;
		shown -= 1; // drop whole trailing item lines: UTF-8 and XML entities stay intact
	}
	return { ...base, hasDrift: true, badgeText, contextBlock: block };
}

function parseCount(r: ExecRunnerResult): number | undefined {
	if (r.code !== 0) return undefined;
	const t = r.stdout.trim();
	if (!/^\d+$/.test(t)) return undefined;
	return Number.parseInt(t, 10);
}

export async function detectGitDrift(opts: GitLifecycleOptions): Promise<DriftSnapshot> {
	const empty: DriftSnapshot = { hasDrift: false, behind: 0, unpushedWt: 0, dirtyWt: 0, unknownWt: 0 };
	const F = withFs(opts.fsOps);
	const exec = opts.exec ?? defaultExecRunner;
	const nowFn = opts.now ?? Date.now;
	const platform = opts.platform ?? process.platform;
	const state = getGitLifecycleState();

	const gitDir = await runExec(exec, "git", ["rev-parse", "--git-dir"], opts.cwd, 3000);
	if (gitDir.code !== 0) return empty;

	const commonGitDir = await resolveCommonGitDir(exec, opts.cwd);
	const repoKey = canonicalPathForCompare(commonGitDir ?? opts.cwd, platform, F);
	const mergedOids = await fetchMergedHeadOids(state, exec, opts.cwd, repoKey, nowFn);
	const originExists = await originMainExists(exec, opts.cwd, 3000);

	let behind = 0;
	let behindFailed = false;
	if (originExists) {
		const n = parseCount(await runExec(exec, "git", ["rev-list", "--count", "HEAD..refs/remotes/origin/main"], opts.cwd, 3000));
		if (n === undefined) behindFailed = true;
		else behind = n;
	}
	const branchRes = await runExec(exec, "git", ["rev-parse", "--abbrev-ref", "HEAD"], opts.cwd, 3000);
	const currentBranch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : "HEAD";

	const listRes = await runExec(exec, "git", ["worktree", "list", "--porcelain", "-z"], opts.cwd, 3000);
	if (listRes.code !== 0) {
		const reasons = [...(behind > 0 ? [`${plural(behind, "commit")} behind`] : []), "status check failed"];
		return composeDriftSnapshot({
			behind,
			unpushedWt: 0,
			dirtyWt: 0,
			unknownWt: 1,
			currentBranch,
			items: [{ name: path.basename(path.resolve(opts.cwd)), branch: currentBranch, reasons }],
			unscannedCount: 0,
		});
	}

	const listed = parseWorktreeListZ(listRes.stdout);
	const entries = listed.filter((e) => !e.bare);
	const scanned = entries.slice(0, MAX_SCANNED_WORKTREES);
	let unscannedCount = Math.max(0, entries.length - scanned.length);
	const cwdCanon = canonicalPathForCompare(opts.cwd, platform, F);
	let unpushedWt = 0;
	let dirtyWt = 0;
	let unknownWt = 0;
	const items: DriftItem[] = [];

	let sawCurrent = false;
	for (const entry of scanned) {
		const wtCanon = canonicalPathForCompare(entry.path, platform, F);
		const isCurrent = isInsideOrEqual(cwdCanon, wtCanon);
		if (isCurrent) sawCurrent = true;
		let unknown = false;
		let dirtyFiles = 0;
		let unpushed = 0;

		const nm = nodeModulesState(F, entry.path);
		if (nm === "error") unknown = true;
		const statusRes = await runExec(
			exec,
			"git",
			["--no-optional-locks", "-c", "status.showUntrackedFiles=all", "status", "--porcelain", "-z"],
			entry.path,
			3000,
		);
		if (statusRes.code !== 0) unknown = true;
		else dirtyFiles += countStatusEntries(statusRes.stdout, nm === "link", true);

		const headSha = entry.head && SHA40.test(entry.head) ? entry.head : await revParseSha(exec, entry.path, "HEAD^{commit}", 3000);
		if (!headSha) unknown = true;
		else if (mergedOids.has(headSha)) unpushed = 0;
		else {
			const remoteRefs: string[] = [];
			if (originExists) remoteRefs.push("refs/remotes/origin/main");
			const up = await runExec(exec, "git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], entry.path, 3000);
			const upRef = up.code === 0 ? up.stdout.trim() : "";
			if (upRef.startsWith("refs/remotes/") && !remoteRefs.includes(upRef)) remoteRefs.push(upRef);
			if (entry.branch) {
				const ob = `refs/remotes/origin/${entry.branch}`;
				if (!remoteRefs.includes(ob)) {
					const exists = await runExec(exec, "git", ["rev-parse", "--verify", "--quiet", `${ob}^{commit}`], entry.path, 3000);
					if (exists.code === 0) remoteRefs.push(ob);
				}
			}
			const args = ["rev-list", "--count", "HEAD", ...(remoteRefs.length > 0 ? ["--not", ...remoteRefs] : [])];
			const n = parseCount(await runExec(exec, "git", args, entry.path, 3000));
			if (n === undefined) unknown = true;
			else unpushed = n;
		}
		if (isCurrent && behindFailed) unknown = true;

		const reasons: string[] = [];
		if (isCurrent && behind > 0) reasons.push(`${plural(behind, "commit")} behind`);
		if (unpushed > 0) {
			reasons.push(plural(unpushed, "unpushed commit"));
			unpushedWt += 1;
		}
		if (dirtyFiles > 0) {
			reasons.push(plural(dirtyFiles, "uncommitted file"));
			dirtyWt += 1;
		}
		if (unknown) {
			reasons.push("status check failed");
			unknownWt += 1;
		}
		if (reasons.length > 0) {
			const name = path.basename(entry.path);
			const archivable = dirtyFiles > 0 && entry !== listed[0] && isArchivableWorktreeName(name, listed);
			items.push({ name, branch: entry.branch ?? "HEAD", reasons, archivable });
		}
	}

	// The behind probe runs from opts.cwd independently of the capped detail loop: if the
	// current worktree sits beyond the scan cap its behind/failure must still be counted,
	// exactly once (the scanned case above already attributed it to that entry).
	if (!sawCurrent && (behind > 0 || behindFailed)) {
		const currentEntry = entries.find((e) => isInsideOrEqual(cwdCanon, canonicalPathForCompare(e.path, platform, F)));
		const reasons: string[] = [];
		if (behind > 0) reasons.push(`${plural(behind, "commit")} behind`);
		if (behindFailed) {
			reasons.push("status check failed");
			unknownWt += 1;
		}
		items.unshift({
			name: currentEntry ? path.basename(currentEntry.path) : path.basename(path.resolve(opts.cwd)),
			branch: currentEntry?.branch ?? currentBranch,
			reasons,
		});
		if (currentEntry && unscannedCount > 0) unscannedCount -= 1; // now represented by its item
	}

	return composeDriftSnapshot({ behind, unpushedWt, dirtyWt, unknownWt, currentBranch, items, unscannedCount });
}

// ---------------------------------------------------------------------------
// `gh pr merge` execution detection (tool_result trigger)
// ---------------------------------------------------------------------------

function tokenizeShell(command: string): string[][] {
	const segments: string[][] = [];
	let seg: string[] = [];
	let tok = "";
	let tokStarted = false;
	let quote: "'" | '"' | undefined;
	const pushTok = () => {
		if (tokStarted || tok.length > 0) seg.push(tok);
		tok = "";
		tokStarted = false;
	};
	const pushSeg = () => {
		pushTok();
		if (seg.length > 0) segments.push(seg);
		seg = [];
	};
	let i = 0;
	while (i < command.length) {
		const ch = command[i];
		const next = i + 1 < command.length ? command[i + 1] : undefined;
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			else tok += ch;
			i += 1;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = undefined;
				i += 1;
				continue;
			}
			if (ch === "\\" && next !== undefined && ['"', "\\", "$", "`", "\n"].includes(next)) {
				if (next !== "\n") tok += next;
				i += 2;
				continue;
			}
			if (ch === "$" && next === "(") {
				pushSeg();
				quote = undefined;
				i += 2;
				continue;
			}
			if (ch === "`") {
				pushSeg();
				quote = undefined;
				i += 1;
				continue;
			}
			tok += ch;
			tokStarted = true;
			i += 1;
			continue;
		}
		if (ch === "\\") {
			if (next === "\n") { i += 2; continue; }
			if (next === "\r" && command[i + 2] === "\n") { i += 3; continue; }
			if (next !== undefined) {
				tok += next;
				tokStarted = true;
				i += 2;
				continue;
			}
			i += 1;
			continue;
		}
		if (ch === "'") { quote = "'"; tokStarted = true; i += 1; continue; }
		if (ch === '"') { quote = '"'; tokStarted = true; i += 1; continue; }
		if (ch === "#" && !tokStarted) {
			while (i < command.length && command[i] !== "\n") i += 1;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") { pushTok(); i += 1; continue; }
		if (ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") { pushSeg(); i += 1; continue; }
		if (ch === "$" && next === "(") { pushSeg(); i += 2; continue; }
		if (ch === "`") { pushSeg(); i += 1; continue; }
		if (ch === ">" || ch === "<") {
			pushTok();
			i += 1;
			if (command[i] === "&") {
				i += 1;
				while (i < command.length && /[0-9-]/.test(command[i])) i += 1;
			}
			continue;
		}
		tok += ch;
		tokStarted = true;
		i += 1;
	}
	pushSeg();
	return segments;
}

function basenameCommand(tok: string): string {
	const last = tok.split(/[\\/]/).pop() ?? tok;
	return last.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

function segmentIsGhPrMerge(seg: readonly string[]): boolean {
	let i = 0;
	while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i])) i += 1;
	for (;;) {
		if (i >= seg.length) return false;
		const base = basenameCommand(seg[i]);
		if (base === "env") {
			i += 1;
			while (i < seg.length && (seg[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i]))) i += 1;
			continue;
		}
		if (base === "command" || base === "nohup" || base === "time") { i += 1; continue; }
		break;
	}
	if (basenameCommand(seg[i]) !== "gh") return false;
	i += 1;
	const positional: string[] = [];
	for (; i < seg.length; i++) {
		const t = seg[i];
		if (t === "--") break;
		if (t.startsWith("--")) {
			if (!t.includes("=") && (t === "--repo" || t === "--hostname")) i += 1;
			continue;
		}
		if (t.startsWith("-") && t.length > 1) {
			if (t === "-R") i += 1;
			continue;
		}
		positional.push(t);
	}
	return positional[0] === "pr" && positional[1] === "merge";
}

const NESTED_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "pwsh", "powershell", "cmd", "eval"]);

function containsGhPrMergeInner(command: string, depth: number): boolean {
	for (const seg of tokenizeShell(command)) {
		if (segmentIsGhPrMerge(seg)) return true;
		if (depth < 4) {
			let i = 0;
			while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i])) i += 1;
			if (i < seg.length && NESTED_SHELLS.has(basenameCommand(seg[i]))) {
				for (const t of seg.slice(i + 1)) if (containsGhPrMergeInner(t, depth + 1)) return true;
			}
		}
	}
	return false;
}

/** True only when `gh pr merge` sits in an actual execution position (not an echo/comment). */
export function containsGhPrMergeExecution(command: string): boolean {
	if (typeof command !== "string" || command.length === 0) return false;
	return containsGhPrMergeInner(command, 0);
}
