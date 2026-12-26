/**
 * Cleanup after a synchronous git call that `spawnSync` killed on its timeout: the processes the
 * killed git left running (hook shells and what they started) and, for an index-writing call, the
 * `.git/index.lock` that call provably created. Shared by the memory store and the guard's repo
 * lookups; no pi imports.
 *
 * Why two platform paths:
 * - POSIX: git is spawned detached, so it leads its own process group and every hook process joins
 *   it. SIGKILL to the group plus a short wait for the group to empty is cheap and synchronous.
 * - Windows: `spawnSync` kills only the process it started. That may be the Git for Windows
 *   launcher (`cmd\git.exe`), whose real `git.exe` child then keeps running and keeps the lock, and
 *   a hook's MSYS grandchild (`sleep`) is not in the Windows parent tree at all (its Windows parent
 *   is an MSYS fork stub that already exited). Finding them needs a process snapshot (PowerShell
 *   CIM for the native tree, MSYS `/proc` for processes carrying the call's environment marker),
 *   which costs seconds on a busy machine, so it runs asynchronously and callers that need the
 *   result await it (see settle points in the memory store).
 * A process is only ever killed when it is provably the killed git's: a native descendant created
 * while that call ran, or a process whose environment carries the call's random marker. A dead or
 * reused PID is never signalled on its own.
 */
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { Socket } from "node:net";
import * as path from "node:path";

/** Environment variable that tags every process one git call starts (inherited by hooks and their children). */
export const GIT_CALL_MARKER_ENV = "XIEGENT_GIT_CALL_ID";

/** A lock younger than this is never treated as an orphan at write start. */
export const STALE_INDEX_LOCK_MS = 60_000;

/** A random per-call marker value (hex, so it is safe as a shell argument). */
export function newGitCallMarker(): string {
	return crypto.randomBytes(12).toString("hex");
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type KillFn = (pid: number, signal?: NodeJS.Signals | number) => true;

/** Linux: any live (not zombie) process in group `pgid`; undefined where /proc cannot tell. */
function groupHasLiveMemberLinux(pgid: number): boolean | undefined {
	let names: string[];
	try {
		names = fs.readdirSync("/proc");
		fs.statSync("/proc/self/stat");
	} catch {
		return undefined;
	}
	for (const name of names) {
		if (!/^\d+$/.test(name)) continue;
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
		} catch {
			continue; // exited while scanning
		}
		// Fields after the parenthesized comm: state ppid pgrp ...
		const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (Number(rest[2]) === pgid && rest[0] !== "Z" && rest[0] !== "X") return true;
	}
	return false;
}

/**
 * POSIX: SIGKILLs the timed-out git's process group (spawned detached, so it holds every hook
 * process), then waits up to `waitMs` until no live member is left. True only when the group is
 * confirmed empty (zombies hold no files and count as gone).
 */
export function reapGitGroupPosix(pgid: number, waitMs = 1_000, kill: KillFn = process.kill.bind(process) as KillFn): boolean {
	if (!Number.isInteger(pgid) || pgid <= 1) return false;
	try {
		kill(-pgid, "SIGKILL");
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ESRCH"; // group already empty
	}
	const until = Date.now() + waitMs;
	for (;;) {
		const viaProc = process.platform === "linux" ? groupHasLiveMemberLinux(pgid) : undefined;
		if (viaProc === false) return true;
		if (viaProc === undefined) {
			try {
				kill(-pgid, 0);
			} catch (e) {
				return (e as NodeJS.ErrnoException).code === "ESRCH";
			}
		}
		if (Date.now() >= until) return false;
		sleepSync(10);
	}
}

function systemRoot(env: NodeJS.ProcessEnv): string {
	const sysRoot = env.SystemRoot;
	return sysRoot !== undefined && /^[A-Za-z]:[\\/][A-Za-z0-9_.\\/\- ]*$/.test(sysRoot) ? sysRoot : "C:\\Windows";
}

let msysShellCache: { key: string; value: string | null } | undefined;

/**
 * Git for Windows' MSYS `sh.exe` (the one that runs hooks), found from the `git.exe` on PATH
 * (`<root>\cmd`, `<root>\bin`, `<root>\mingw64\bin`, `<root>\ucrt64\bin`, ...) without running git.
 * Null when there is none.
 */
function gitMsysShell(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
	const pathVar = env.Path ?? env.PATH ?? "";
	if (msysShellCache && msysShellCache.key === pathVar && exists === fs.existsSync) return msysShellCache.value;
	let value: string | null = null;
	for (const rawDir of pathVar.split(";")) {
		const dir = rawDir.trim().replace(/^"+|"+$/g, "").trim();
		if (!dir || !exists(path.win32.join(dir, "git.exe"))) continue;
		for (const up of ["..", "..\\.."]) {
			const sh = path.win32.join(dir, up, "usr", "bin", "sh.exe");
			if (exists(sh)) {
				value = sh;
				break;
			}
		}
		break; // only the git that PATH resolves first
	}
	if (exists === fs.existsSync) msysShellCache = { key: pathVar, value };
	return value;
}

interface ExecResult {
	code: number | null;
	stdout: string;
}

/** Runs a program asynchronously (never blocks the event loop) and resolves with its exit code and stdout. */
type ExecAsyncFn = (file: string, args: string[], timeoutMs: number) => Promise<ExecResult>;

const execAsync = (file: string, args: string[], timeoutMs: number, unref = false): Promise<ExecResult> =>
	new Promise((resolve) => {
		try {
			let timer: NodeJS.Timeout | undefined;
			// execFile's own timeout timer keeps the process alive, so an unref'd run gets its own.
			const child = execFile(file, args, { timeout: unref ? 0 : timeoutMs, windowsHide: true, encoding: "utf8", killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
				clearTimeout(timer);
				const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
				resolve({ code, stdout: String(stdout ?? "") });
			});
			if (unref) {
				timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
				timer.unref();
				child.unref();
				(child.stdout as Socket | null)?.unref();
				(child.stderr as Socket | null)?.unref();
			}
		} catch {
			resolve({ code: null, stdout: "" });
		}
	});

/**
 * MSYS script: kill every process whose environment carries the marker (`$1`), repeat until none is
 * left, print `gone` (or `alive` after five rounds). The scanning shell itself does not carry the
 * marker: it gets it as an argument, never in its environment.
 */
const MSYS_REAP_SCRIPT = [
	'PATH="/usr/bin:$PATH"',
	'm="$1"',
	"n=0",
	"errs=0",
	"while :; do",
	'  out=$(grep -laF -- "$m" /proc/[0-9]*/environ 2>/dev/null)',
	"  rc=$?",
	'  if [ "$rc" -ge 126 ]; then echo err; exit 1; fi',
	'  p=""',
	'  for f in $out; do d="${f%/environ}"; p="$p ${d#/proc/}"; done',
	'  if [ "$rc" -ge 2 ]; then',
	'    if [ -n "$p" ]; then kill -9 $p 2>/dev/null; fi',
	"    errs=$((errs+1))",
	'    if [ "$errs" -gt 5 ]; then echo err; exit 1; fi',
	"    sleep 0.1",
	"    continue",
	"  fi",
	"  errs=0",
	'  if [ -z "$p" ]; then echo gone; exit 0; fi',
	"  n=$((n+1))",
	'  if [ "$n" -gt 10 ]; then echo alive; exit 1; fi',
	"  kill -9 $p 2>/dev/null",
	"  sleep 0.1",
	"done",
].join("\n");

/** Windows timer tick / CIM CreationDate granularity slack (ms). */
const NATIVE_CREATE_SLACK_MS = 100;

/** PowerShell script: the killed git's native descendants (created while it ran), killed and awaited. */
function nativeReapScript(pid: number, startedAt: number, killedAt: number, selfPid: number): string {
	return [
		"$ErrorActionPreference='Stop'",
		`$start=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(startedAt) - NATIVE_CREATE_SLACK_MS}).LocalDateTime`,
		`$kill=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.ceil(killedAt) + NATIVE_CREATE_SLACK_MS}).LocalDateTime`,
		`$reuseLow=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(killedAt) - NATIVE_CREATE_SLACK_MS}).LocalDateTime`,
		"try { $all=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate) } catch { 'err'; exit 1 }",
		"if($all.Count -eq 0){ 'err'; exit 1 }",
		"$ErrorActionPreference='SilentlyContinue'",
		"$reusedAt=$null",
		"$kids=@{}",
		`foreach($p in $all){ if($p.CreationDate -eq $null){ continue }; if([int]$p.ProcessId -eq ${pid} -and $p.CreationDate -ge $reuseLow){ $reusedAt=$p.CreationDate }; if($p.CreationDate -ge $start){ $k=[int]$p.ParentProcessId; if(-not $kids.ContainsKey($k)){ $kids[$k]=New-Object System.Collections.Generic.List[object] }; $kids[$k].Add($p) } }`,
		"$found=New-Object System.Collections.Generic.List[int]",
		"$q=New-Object System.Collections.Generic.Queue[object]",
		`$q.Enqueue(@{Pid=${pid};At=$start})`,
		"while($q.Count -gt 0){ $node=$q.Dequeue(); $x=[int]$node.Pid; $parentAt=$node.At; if($kids.ContainsKey($x)){ foreach($c in $kids[$x]){ $cp=[int]$c.ProcessId",
		"  if($c.CreationDate -lt $parentAt){ continue }",
		// A direct child of the dead git must have been created before git was killed (and before any new owner of the reused PID).
		`  if($x -eq ${pid} -and ($c.CreationDate -gt $kill -or ($reusedAt -ne $null -and $c.CreationDate -ge $reusedAt))){ continue }`,
		`  if($cp -ne ${selfPid} -and -not $found.Contains($cp)){ $found.Add($cp); $q.Enqueue(@{Pid=$cp;At=$c.CreationDate}) } } } }`,
		"foreach($c in $found){ Stop-Process -Id $c -Force }",
		"$deadline=(Get-Date).AddSeconds(5)",
		"while((Get-Date) -lt $deadline){ $left=@($found | Where-Object { Get-Process -Id $_ }); if($left.Count -eq 0){ 'gone'; exit 0 }; Start-Sleep -Milliseconds 50 }",
		"'alive'",
		"exit 1",
	].join("\n");
}

export interface ReapWin32Options {
	/** PID `spawnSync` reported for the killed git (already dead). */
	pid: number;
	/** The marker value given to that git in GIT_CALL_MARKER_ENV. */
	marker: string;
	/** Date.now() just before the spawn. */
	startedAt: number;
	/** Date.now() just after spawnSync returned. */
	killedAt: number;
	env?: NodeJS.ProcessEnv;
	/** The cleanup must not keep this process alive: an exit does not wait for it (a call that holds no lock). */
	unref?: boolean;
	/** Test seam: the program runner. */
	exec?: ExecAsyncFn;
	/** Test seam: the MSYS shell (null: none). */
	msysShell?: string | null;
}

/**
 * Windows: kills what the timed-out git left (native descendants created while it ran, then every
 * process carrying its marker) without blocking the event loop. Resolves true only when both
 * lookups ran and confirmed nothing is left.
 */
export async function reapTimedOutGitWin32(o: ReapWin32Options): Promise<boolean> {
	if (!Number.isInteger(o.pid) || o.pid <= 0 || !/^[0-9a-f]{8,64}$/.test(o.marker)) return false;
	const env = o.env ?? process.env;
	const exec: ExecAsyncFn = o.exec ?? ((file, args, timeoutMs) => execAsync(file, args, timeoutMs, o.unref));
	const ps = path.win32.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const native = await exec(ps, ["-NoProfile", "-NonInteractive", "-Command", nativeReapScript(o.pid, o.startedAt, o.killedAt, process.pid)], 20_000);
	const sh = o.msysShell === undefined ? gitMsysShell(env) : o.msysShell;
	if (sh === null) return false;
	const msys = await exec(sh, ["-c", MSYS_REAP_SCRIPT, "xiegent-git-reap", `${GIT_CALL_MARKER_ENV}=${o.marker}`], 15_000);
	return native.code === 0 && native.stdout.trim() === "gone" && msys.code === 0 && msys.stdout.trim() === "gone";
}

/**
 * File times are coarser than Date.now(): Linux stamps them from the kernel's coarse clock (one
 * jiffy, up to 10 ms behind; a lock git made 3 ms after the call started was measured 3 ms before
 * it) and Windows from a ~15.6 ms tick. "Before the call started" means more than this before.
 */
const FILE_TIME_SLACK_MS = 100;

/**
 * Deletes `.git/index.lock` after a timed-out index-writing call, only when that call provably made
 * it and nothing it started is left: the lock was absent right before the call (`absentBefore`),
 * the call's processes are confirmed gone (`gone`), and the lock's mtime falls inside the call
 * (not before it started, not after now: a clock that went back is not trusted). True when deleted.
 */
export function removeOwnIndexLock(
	lockAbs: string,
	o: { startedAt: number; killedAt?: number; absentBefore: boolean; gone: boolean; now?: number },
): boolean {
	if (!o.absentBefore || !o.gone) return false;
	let st: fs.Stats;
	try {
		st = fs.lstatSync(lockAbs);
	} catch {
		return false;
	}
	if (!st.isFile()) return false;
	const now = o.now ?? Date.now();
	const upper = o.killedAt !== undefined ? Math.min(o.killedAt + FILE_TIME_SLACK_MS, now + 1_000) : now + 1_000;
	if (st.mtimeMs < o.startedAt - FILE_TIME_SLACK_MS || st.mtimeMs > upper) return false;
	try {
		fs.unlinkSync(lockAbs);
		return true;
	} catch {
		return false;
	}
}

/** Whether any git process runs on this machine: true, false, or undefined when it cannot be told. */
async function anyGitProcessRunning(exec: ExecAsyncFn = execAsync, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<boolean | undefined> {
	if (platform === "win32") {
		const tasklist = path.win32.join(systemRoot(env), "System32", "tasklist.exe");
		const r = await exec(tasklist, ["/FI", "IMAGENAME eq git.exe", "/FO", "CSV", "/NH"], 15_000);
		if (r.code !== 0) return undefined;
		return r.stdout.split(/\r?\n/).some((l) => /^"git\.exe"/i.test(l.trim()));
	}
	const r = await exec("ps", ["-A", "-o", "comm="], 5_000);
	if (r.code !== 0 || r.stdout.trim() === "") return undefined;
	return r.stdout.split("\n").some((l) => path.posix.basename(l.trim()) === "git");
}

/**
 * At write start: deletes an orphan `.git/index.lock` that is at least STALE_INDEX_LOCK_MS old
 * (a future mtime is never stale) while no git process runs at all. Anything unknown keeps it.
 * True when deleted.
 */
export async function clearStaleIndexLock(lockAbs: string, deps?: { now?: number; gitRunning?: () => Promise<boolean | undefined> }): Promise<boolean> {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(lockAbs);
	} catch {
		return false;
	}
	if (!st.isFile()) return false;
	const age = (deps?.now ?? Date.now()) - st.mtimeMs;
	if (!(age >= STALE_INDEX_LOCK_MS)) return false;
	const running = await (deps?.gitRunning ?? (() => anyGitProcessRunning()))();
	if (running !== false) return false;
	try {
		const again = fs.lstatSync(lockAbs);
		if (again.ino !== st.ino || again.mtimeMs !== st.mtimeMs || !again.isFile()) return false; // replaced meanwhile
		fs.unlinkSync(lockAbs);
		return true;
	} catch {
		return false;
	}
}
