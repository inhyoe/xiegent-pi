/**
 * Killing a timed-out check process together with every descendant it started.
 *
 * Shared helper for xiegent-task's check runner, which is the only caller.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Resolves once the child exited and its pipes closed (an already-exited child resolves at once). */
function closedPromise(child: ChildProcess): Promise<void> {
	return new Promise<void>((done) => {
		if (child.exitCode !== null || child.signalCode !== null) done();
		else child.once("close", () => done());
	});
}

/**
 * taskkill by absolute path, so a `taskkill.exe` in the cwd or earlier on PATH is never the one run.
 * A %SystemRoot% that is missing or not a drive path (relative, UNC) falls back to C:\Windows.
 */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
	const root = env.SystemRoot;
	return path.win32.join(root !== undefined && /^[A-Za-z]:[\\/]/.test(root) ? root : "C:\\Windows", "System32", "taskkill.exe");
}

/** Seams for the Windows branch, so its fallback can be tested on any platform. */
export interface KillTreeOptions {
	/** The branch to take (default: process.platform). */
	platform?: NodeJS.Platform;
	/** The taskkill program to run (default: taskkillPath()). */
	taskkill?: string;
}

/**
 * Kills a check process and every descendant, resolving only once the tree is gone.
 *
 * `shell: true` puts the real work in a grandchild (cmd.exe on Windows, sh on POSIX), and a run that
 * had to be timed out is exactly the kind that leaves a long-lived grandchild behind, so killing the
 * shell alone is not enough:
 * - Windows: `taskkill /T /F` walks the tree and we await taskkill's own exit. When taskkill cannot
 *   run or exits non-zero, the root is killed through `child.kill` instead, so the caller never waits
 *   on a process nobody killed (its descendants may then survive).
 * - POSIX: the check is spawned detached, so it leads its own process group; the group is killed and
 *   the shell's `close` is awaited.
 */
export function killCheckTree(child: ChildProcess, opts: KillTreeOptions = {}): Promise<void> {
	const pid = child.pid;
	const closed = closedPromise(child);
	if (pid === undefined) return closed; // never started: nothing to kill
	if ((opts.platform ?? process.platform) === "win32") {
		// An exited child's pid may already belong to an unrelated process, which taskkill /T would
		// kill with its whole tree; nothing of ours can be found by that pid any more.
		if (child.exitCode !== null || child.signalCode !== null) return closed;
		return killWindowsTree(child, pid, opts.taskkill ?? taskkillPath(), closed);
	}
	try {
		process.kill(-pid, "SIGKILL"); // the whole group, grandchild included
	} catch {
		try {
			child.kill("SIGKILL"); // no group of its own: fall back to the shell
		} catch {
			return closed; // already exited
		}
	}
	return closed;
}

function killWindowsTree(child: ChildProcess, pid: number, taskkill: string, closed: Promise<void>): Promise<void> {
	let rootKilled = false;
	const killRoot = (): void => {
		if (rootKilled) return;
		rootKilled = true;
		try {
			child.kill("SIGKILL");
		} catch {
			// already exited
		}
	};
	// A missing taskkill is known now, and from a process 'exit' listener only synchronous work runs,
	// so the root is killed here rather than after an asynchronous spawn error.
	if (!fs.existsSync(taskkill)) {
		killRoot();
		return closed;
	}
	return new Promise<void>((resolve) => {
		const settle = (): void => void closed.then(() => resolve());
		let killer: ChildProcess;
		try {
			killer = spawn(taskkill, ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore", shell: false });
		} catch {
			killRoot();
			settle();
			return;
		}
		// taskkill exited 0 AND the root closed: the tree is gone, not merely signalled.
		killer.on("error", () => {
			killRoot();
			settle();
		});
		killer.on("close", (code) => {
			if (code !== 0) killRoot();
			settle();
		});
	});
}
