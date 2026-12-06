/**
 * Process layer for xiegent-bg: start `bash -c <command>` with its output appended to a log file,
 * and kill a job's whole process tree.
 *
 * Logs are written through pipes (a file descriptor passed as stdio on Windows produced empty
 * logs in testing), and the completion is only reported after the write stream closed, so the
 * tail always sees the job's last output.
 *
 * No pi imports: tests import this module directly.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Readable } from "node:stream";

/** Default Git for Windows bash. */
export const WINDOWS_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";

/** A bash that is not Git for Windows: the WSL launcher (System32) and the Store alias (WindowsApps). */
function isForbiddenWindowsBash(p: string): boolean {
	const lower = p.toLowerCase().replace(/\//g, "\\");
	return lower.includes("\\system32\\") || lower.includes("\\windowsapps\\") || lower.includes("\\sysnative\\");
}

/** `<git root>\bin\bash.exe` from a `where git` result (`<root>\cmd\git.exe`, `<root>\bin\git.exe`, `<root>\mingw64\bin\git.exe`). */
function bashFromGitPath(gitPath: string): string | undefined {
	const w = path.win32;
	let dir = w.dirname(gitPath.trim());
	const base = w.basename(dir).toLowerCase();
	if (base === "cmd" || base === "bin") dir = w.dirname(dir);
	if (w.basename(dir).toLowerCase() === "mingw64") dir = w.dirname(dir);
	return dir === "" || dir === "." ? undefined : w.join(dir, "bin", "bash.exe");
}

/**
 * The bash to run jobs with. On win32 this is always an absolute Git for Windows bash: a host
 * process (pi-bolt) resolves a bare `bash` through the Windows PATH, which finds the WSL launcher
 * C:\Windows\System32\bash.exe before Git Bash; WSL gets neither the Windows paths nor the
 * environment, so jobs ran nothing and still exited 0. Order: XIEGENT_BG_BASH (only a Git bash),
 * Program Files, Program Files (x86), then the Git install found by `where git`. Undefined when
 * none exists. Other platforms: `bash` from PATH.
 */
export function resolveBash(
	platform: string,
	exists: (p: string) => boolean,
	env: Record<string, string | undefined> = {},
	gitPath?: string,
): string | undefined {
	if (platform !== "win32") return "bash";
	const candidates: string[] = [];
	const override = env.XIEGENT_BG_BASH?.trim();
	// Only a Git `\bin\bash.exe` launcher: `<git>\usr\bin\bash.exe` started from a Windows-only PATH
	// resolves its inner bash to System32 (WSL) and finds no coreutils.
	if (override && /git/i.test(override) && /\\bin\\bash\.exe$/i.test(override.replace(/\//g, "\\")) && !/\\usr\\bin\\bash\.exe$/i.test(override.replace(/\//g, "\\"))) {
		candidates.push(override);
	}
	candidates.push(WINDOWS_BASH, "C:\\Program Files (x86)\\Git\\bin\\bash.exe");
	if (gitPath) {
		const fromGit = bashFromGitPath(gitPath);
		if (fromGit) candidates.push(fromGit);
	}
	for (const c of candidates) {
		if (isForbiddenWindowsBash(c)) continue;
		try {
			if (exists(c)) return c;
		} catch {
			// Unreadable candidate: try the next one.
		}
	}
	return undefined;
}

let cachedBash: string | undefined;
/** resolveBash for this process, cached once found; `where git` only runs when the fixed paths are missing. */
function hostBash(): string | undefined {
	if (cachedBash !== undefined) return cachedBash;
	let found = resolveBash(process.platform, fs.existsSync, process.env);
	if (found === undefined && process.platform === "win32") {
		try {
			const r = spawnSync("where", ["git"], { encoding: "utf8", windowsHide: true, timeout: 3000 });
			const first = String(r.stdout ?? "").split(/\r?\n/).find((l) => l.trim() !== "");
			if (first) found = resolveBash(process.platform, fs.existsSync, process.env, first);
		} catch {
			// No git on PATH.
		}
	}
	if (found !== undefined) cachedBash = found;
	return found;
}

/**
 * The wrapper bash runs as `bash -c <WRAPPER>`: it writes its own MSYS pid ($$) to the pid file
 * first, then runs the user command. On Windows the MSYS pid is what kills MSYS children that
 * `taskkill /T` misses.
 *
 * Nothing from the caller is spliced into this text: the pid-file path and the command arrive in
 * the environment (`XIEGENT_BG_PIDFILE`, `XIEGENT_BG_CMD`) and argv stays a fixed `["-c", WRAPPER]`.
 * (The original production failure, `xiegent-bg: line 1: : No such file or directory` with exit 0,
 * came from running the WSL bash, see resolveBash; argv quoting was ruled out under node and Bun.)
 * `bash -c --` keeps a command that starts with `-` a command rather than an option.
 */
export const WRAPPER =
	'[ -n "$XIEGENT_BG_CMD" ] || { echo "xiegent-bg: empty command" >&2; exit 97; }; echo $$ > "$XIEGENT_BG_PIDFILE"; c=$XIEGENT_BG_CMD; unset XIEGENT_BG_CMD XIEGENT_BG_PIDFILE; exec "$BASH" -c -- "$c"';

export interface SpawnLoggedOpts {
	command: string;
	cwd: string;
	logPath: string;
}

/** How long a job's exit waits for its stdout/stderr to end before the log is closed. */
export const STDIO_DRAIN_MS = 1000;

function streamEnded(stream: Readable | null): Promise<void> {
	if (stream === null || stream.readableEnded || stream.destroyed) return Promise.resolve();
	return new Promise<void>((resolve) => {
		stream.once("end", () => resolve());
		stream.once("close", () => resolve());
	});
}

/** Resolves once the process started; rejects when bash or the cwd is missing (nothing keeps running). */
export async function spawnLoggedJob(
	opts: SpawnLoggedOpts,
	onExit: (code: number | null, signal: NodeJS.Signals | null) => void,
): Promise<{ pid: number; pidFile: string }> {
	const out = fs.createWriteStream(opts.logPath, { flags: "a" });
	// A late write or a disk error must never become an uncaught 'error' in the host process.
	out.on("error", () => {});
	const pidFile = `${opts.logPath}.pid`;
	const attempt = async (bash: string): Promise<{ pid: number; pidFile: string }> => {
		const child = spawn(bash, ["-c", WRAPPER], {
			cwd: opts.cwd,
			env: { ...process.env, XIEGENT_BG_PIDFILE: pidFile, XIEGENT_BG_CMD: opts.command },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			// A new process group on POSIX is what kill(-pid) later ends as one tree.
			detached: process.platform !== "win32",
		});
		child.stdout?.pipe(out, { end: false });
		child.stderr?.pipe(out, { end: false });
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", () => resolve());
			child.once("error", reject);
		});
		child.on("exit", async (code, signal) => {
			// 'exit' can come before stdout/stderr have drained, and a background process the command
			// started may still hold them open. Wait up to STDIO_DRAIN_MS for both to end so their tail
			// reaches the log, then unpipe so a later write never hits the ended stream.
			await Promise.race([
				Promise.all([streamEnded(child.stdout), streamEnded(child.stderr)]),
				new Promise<void>((resolve) => setTimeout(resolve, STDIO_DRAIN_MS).unref?.()),
			]);
			// unpipe pauses a stream left with no destination. Resume it so later output is read and
			// dropped: a paused pipe fills up and blocks a background process that keeps writing.
			child.stdout?.unpipe(out);
			child.stderr?.unpipe(out);
			child.stdout?.resume();
			child.stderr?.resume();
			out.end();
			let fired = false;
			let fallback: NodeJS.Timeout | undefined;
			const fire = () => {
				if (fired) return;
				fired = true;
				if (fallback !== undefined) clearTimeout(fallback);
				onExit(code, signal);
			};
			out.once("close", fire);
			fallback = setTimeout(fire, 500);
			fallback.unref?.();
		});
		return { pid: child.pid as number, pidFile };
	};
	try {
		const bash = hostBash();
		if (bash === undefined) throw new Error("Git for Windows bash not found (C:\\Program Files\\Git\\bin\\bash.exe); set XIEGENT_BG_BASH to its bash.exe");
		return await attempt(bash);
	} catch (err) {
		out.end();
		throw err;
	}
}

/**
 * Ends a job and everything it started.
 *
 * win32: MSYS bash children do not appear in the Windows process tree (`taskkill /T` misses them),
 * so the MSYS pids are killed first by walking the wrapper's descendants from its own pid, then
 * `taskkill /T /F` removes the Windows side. POSIX: SIGKILL to the process group.
 */
export function killTree(pid: number, pidFile?: string): void {
	try {
		if (process.platform === "win32") {
			const msysPid = readPidFile(pidFile);
			if (msysPid !== undefined) killMsysTree(msysPid);
			spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
			return;
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			process.kill(pid, "SIGKILL");
		}
	} catch {
		// Already gone, or not ours: killing is best-effort.
	}
}

/** The MSYS pid the wrapper wrote to `<log>.pid`, or undefined when it is missing or unparsable. */
function readPidFile(pidFile: string | undefined): number | undefined {
	if (!pidFile) return undefined;
	// The wrapper writes the file just after spawn, so a stop or shutdown that races the start may
	// still find it missing: wait briefly (bounded, ~1 s) instead of losing the MSYS pid.
	for (let i = 0; i < 40; i++) {
		try {
			const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) return pid;
		} catch {
			// Not written yet.
		}
		const until = Date.now() + 25;
		while (Date.now() < until) {
			// Short synchronous wait: killTree is called from sync shutdown/bg_stop paths.
		}
	}
	return undefined;
}

/** Kills an MSYS process subtree: children first (ps -ef column 3 is the parent pid), then the pid itself. */
function killMsysTree(msysPid: number): void {
	const script = 'kill_tree(){ for c in $(ps -ef | awk -v p=$1 \'$3==p{print $2}\'); do kill_tree $c; done; kill -9 $1 2>/dev/null; }; kill_tree $1';
	const bash = hostBash();
	if (bash === undefined) return;
	try {
		spawnSync(bash, ["-c", script, "xiegent-bg-kill", String(msysPid)], { stdio: "ignore", windowsHide: true, timeout: 2000 });
	} catch {
		// Best-effort; taskkill still runs afterwards.
	}
}

/** Whether a pid still exists (EPERM counts as alive). */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
	}
}
