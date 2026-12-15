/**
 * Opt-in git worktree isolation for one task (`task` with `worktree: true`), ported from
 * Hermes Agent's `delegation.worktree_isolation`.
 *
 * The child runs in its own checkout — `<repoParent>/.xiegent-worktrees/<repoName>/<taskId>` on
 * branch `xiegent/task-<taskId>` created at HEAD or an explicit commit — so its edits never land in the parent's
 * working tree. The parent's `node_modules` is linked in (a junction on Windows) when it exists; a parent
 * without one links a real `node_modules` of another worktree of the same repository with the same
 * package-lock.json instead (nodeModulesSource).
 *
 * Everything here fails closed: a cwd outside a git repository, a detached HEAD (with no start commit given), an existing
 * branch or worktree path, or a failed `git worktree add` returns an error and the caller starts
 * no child in the shared tree. The parent's uncommitted changes are NOT carried over; the caller
 * reports that in the start message.
 *
 * Nothing here deletes a worktree: the end of a task only reports it, because the RPC child stays
 * alive and idle after its run (a later task_send follow-up needs its files) and a panel shares one
 * worktree between several children. The notification names the command the user runs to remove it.
 *
 * No pi imports and no long command lines: every git call is execFile with an argument array and
 * windowsHide, so tests import this module directly.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runControlledGit } from "./agy-acceptance.ts";
import { type ExecRunner, type GitLifecycleFsOps, type ProcessStartTimeReader, lifecycleLockHint, writeSessionLease } from "../shared/git-lifecycle.ts";

/** Everything needed to run in a worktree, remap paths into it, and report it afterwards. */
export interface WorktreeInfo {
	/** Repository the worktree was made from. */
	repoRoot: string;
	/** Worktree root: `<repoParent>/.xiegent-worktrees/<repoName>/<taskId>`. */
	path: string;
	branch: string;
	/** Commit the branch was created at: "no commits beyond the base" is counted from here. */
	base: string;
	/** The child's cwd: the subdirectory inside the worktree matching the requested cwd. */
	cwd: string;
}

export type CreateWorktreeResult =
	| { ok: true; info: WorktreeInfo; /** the parent had uncommitted changes (not carried over) */ dirty: boolean; warnings: string[] }
	| { ok: false; error: string };

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** One git call. Never rejects: a missing git, a timeout, or a spawn error resolves as code 1. */
export function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<GitResult> {
	return new Promise((resolve) => {
		try {
			execFile("git", args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
				const raw = (error as { code?: unknown } | null)?.code;
				resolve({ code: error ? (typeof raw === "number" ? raw : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
			});
		} catch (e) {
			resolve({ code: 1, stdout: "", stderr: String(e) });
		}
	});
}

const oneLine = (s: string): string => s.trim().replace(/\s+/g, " ").slice(0, 400);
const message = (e: unknown): string => oneLine(e instanceof Error ? e.message : String(e));

/** "~/x" (and a bare "~") expanded against the home directory; anything else unchanged. */
const expandHome = (p: string): string => (p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p);

/**
 * True where the file system folds case: Windows by definition, and macOS, whose default APFS volume is
 * case-insensitive. Linux is exact. One constant for both path functions, so the remap rule they
 * document cannot drift apart.
 */
const foldsCase = process.platform === "win32" || process.platform === "darwin";

/**
 * Where `abs` sits inside `root` ("" for the root itself), or undefined when it is outside it.
 * A sibling is outside: `C:/repo-other` does not live under `C:/repo`.
 */
function insideRepo(abs: string, root: string): string | undefined {
	const rel = path.relative(root, abs);
	if (!rel) return "";
	if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) return undefined;
	return rel;
}

/**
 * `insideRepo` for a case-folding file system whose `path` module does not fold on its own (macOS, where
 * `path.posix` is exact). The entry's own casing is kept: only the root's prefix is compared that way.
 * A sibling that merely shares the text (`/repo-other` next to `/repo`) is outside.
 */
function insideRepoIgnoringCase(abs: string, root: string): string | undefined {
	const prefix = root.replace(/[\\/]+$/, "");
	if (abs.length < prefix.length || abs.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return undefined;
	const rest = abs.slice(prefix.length);
	if (!rest) return "";
	if (!/^[\\/]/.test(rest)) return undefined;
	return rest.replace(/^[\\/]+/, "");
}

/**
 * The path `entry` has inside `info`'s worktree when it lies under the repository root, else the
 * entry unchanged (a trailing "/" marks a directory and is kept). A leading "@" (pi's file syntax)
 * and "~/" are resolved first and the "@" is kept on the way out, because a follow-up message passes
 * these entries back to the child's file tools.
 *
 * The comparison follows the file system: case- and slash-insensitive on Windows (where git reports
 * `C:/Users/...` while the caller may hold `c:\users\...`) and on macOS, whose default APFS volume folds
 * case too; exact on Linux. Folding errs towards the worktree, which is the safe direction: a root that
 * differs only in case still names the repository, and the child must never be pointed back at the
 * shared checkout.
 */
export function remapPath(entry: string, info: WorktreeInfo): string {
	const raw = String(entry ?? "");
	const at = raw.startsWith("@") ? "@" : "";
	const body = at ? raw.slice(1) : raw;
	const dir = /[\\/]$/.test(body);
	const expanded = expandHome(body);
	if (!expanded || !path.isAbsolute(expanded)) return raw; // a relative entry resolves against the child's worktree cwd anyway
	const abs = path.resolve(expanded);
	// `path` folds case itself on Windows; on macOS it does not, and the default APFS volume does.
	const rel = insideRepo(abs, info.repoRoot) ?? (foldsCase ? insideRepoIgnoringCase(abs, info.repoRoot) : undefined);
	if (rel === undefined) return raw;
	const out = rel ? path.join(info.path, rel) : info.path;
	return `${at}${out}${dir ? "/" : ""}`;
}

/** Remaps a `files` / `mustRead` list into the worktree (undefined stays undefined). */
export function remapPaths(entries: string[] | undefined, info: WorktreeInfo): string[] | undefined {
	return entries?.map((e) => remapPath(e, info));
}

/**
 * `text` with every mention of the repository root pointing into the worktree: prompts and follow-up
 * messages. Both slash styles are matched, and so is any casing of the root wherever the file system
 * folds case (Windows, macOS); the replacement keeps the style the text used, and the match ends at a
 * path boundary so `C:/repo-other` and `C:/repository` are left alone. The `~/...` and `~\...` forms of
 * the root are matched too: a prompt saying `~/repo/a.ts` names the shared tree exactly as the absolute
 * form does.
 */
export function remapText(text: string, info: Pick<WorktreeInfo, "repoRoot" | "path">): string {
	const root = String(info.repoRoot ?? "");
	if (!root) return text;
	// Every slash style of a path, which is what the text may hold.
	const styles = (p: string): string[] => [p, p.split("\\").join("/"), p.split("/").join("\\")];
	const home = os.homedir();
	// `~/repo` / `~\repo`: only for a root under the home directory, the tilde that expands to it.
	// Casing may differ between the two (C:\Users vs c:\users, /Users vs /users), so compare the way the
	// platform's file system does.
	const cut = (h: string): number =>
		foldsCase && root.slice(0, h.length).toLowerCase() === h.toLowerCase() ? h.length : root.startsWith(h) ? h.length : 0;
	const tilde = styles(home)
		.map(cut)
		.filter((n) => n > 0 && root.length > n)
		.flatMap((n) => styles(`~${root.slice(n)}`));
	const alts = [...new Set([...styles(root), ...tilde])].map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	// A match preceded by one of these is the tail of a longer path, not the root. The hyphen is the
	// last member so it stays literal: with it in the middle the class is a RANGE from backslash (92)
	// to tilde (126) and backtick, `]`, `^`, `_`, `{`, `|`, `}` all block the remap.
	const re = new RegExp(`(?<![A-Za-z0-9._~\\\\-])(?:${alts})(?![A-Za-z0-9._-])`, foldsCase ? "gi" : "g");
	const fwd = info.path.split("\\").join("/");
	return text.replace(re, (m: string) => (m.includes("\\") ? info.path : fwd));
}

/** The prompt the child sees: repository paths point into the worktree, plus a short note about it. */
export function worktreePrompt(prompt: string, info: WorktreeInfo): string {
	const note = `<worktree>\nYou are working in an isolated git worktree: ${info.path} (branch ${info.branch}). Repository paths in this prompt point inside it. Changes here do not touch the main working tree.\n</worktree>`;
	return `${remapText(prompt, info)}\n\n${note}`;
}

/**
 * Creates the worktree for one task. Fails closed with a message naming the reason; on a failed
 * `git worktree add` the branch it may have created is deleted so a retry can reuse the name.
 */
export async function createWorktree(opts: {
	cwd: string;
	taskId: string;
	/**
	 * The commit the branch starts at instead of HEAD (balanced spec R4-b: an agy write's review worktree starts at the
	 * commit the host adopted). It names the commit itself, so a detached HEAD in the repository is no reason to refuse.
	 */
	startOid?: string;
	/** Lease-barrier seams (tests only): how long activation may wait for the lifecycle lock, and how liveness is judged. */
	lockTimeoutMs?: number;
	lockPollMs?: number;
	pidAlive?: (pid: number) => boolean;
	processStartTime?: ProcessStartTimeReader;
	exec?: ExecRunner;
	fsOps?: GitLifecycleFsOps;
	now?: () => number;
}): Promise<CreateWorktreeResult> {
	const cwd = path.resolve(opts.cwd);
	const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (top.code !== 0) return { ok: false, error: `${cwd} is not inside a git repository (git rev-parse --show-toplevel failed)` };
	const repoRoot = path.resolve(top.stdout.trim());
	let base: string;
	if (opts.startOid !== undefined) {
		const start = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${opts.startOid}^{commit}`]);
		if (start.code !== 0 || !start.stdout.trim()) return { ok: false, error: `commit ${opts.startOid} is not in ${repoRoot}` };
		base = start.stdout.trim();
	} else {
		const head = await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
		if (head.code !== 0) return { ok: false, error: `cannot read HEAD in ${repoRoot}: ${oneLine(head.stderr) || "git failed"}` };
		if (head.stdout.trim() === "HEAD") return { ok: false, error: `${repoRoot} is at a detached HEAD; check out a branch before requesting a worktree` };
		const sha = await git(repoRoot, ["rev-parse", "HEAD"]);
		if (sha.code !== 0 || !sha.stdout.trim()) return { ok: false, error: `cannot resolve HEAD in ${repoRoot}: ${oneLine(sha.stderr) || "git failed"}` };
		base = sha.stdout.trim();
	}
	const branch = `xiegent/task-${opts.taskId}`;
	if ((await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0)
		return { ok: false, error: `branch ${branch} already exists in ${repoRoot}; delete it (git branch -D ${branch}) or start a task with another id` };
	const parent = path.join(path.dirname(repoRoot), ".xiegent-worktrees", path.basename(repoRoot));
	const wtPath = path.join(parent, opts.taskId);
	if (fs.existsSync(wtPath)) return { ok: false, error: `${wtPath} already exists; remove it (git worktree remove --force "${wtPath}") first` };
	// Pre-barrier: take the lifecycle lock and pre-register the lease before `git worktree add`
	// touches .git/worktrees, so a lock held by another session stops creation before it starts.
	const preLease = await writeSessionLease({
		cwd: repoRoot,
		paths: [wtPath],
		branches: [branch],
		exec: opts.exec,
		fsOps: opts.fsOps,
		now: opts.now,
		lockTimeoutMs: opts.lockTimeoutMs,
		lockPollMs: opts.lockPollMs,
		pidAlive: opts.pidAlive,
		processStartTime: opts.processStartTime,
	});
	if (!preLease.ok)
		return { ok: false, error: `worktree activation held (${preLease.reason}): the git lifecycle lease was not confirmed${preLease.lockPath ? ` (lock: ${preLease.lockPath})` : ""}; git worktree add was not run and the task was NOT started in ${wtPath}.${preLease.reason === "worktree-reaped" ? "" : ` ${lifecycleLockHint(preLease.lockPath)}`}` };
	try {
		fs.mkdirSync(parent, { recursive: true });
	} catch (e) {
		return { ok: false, error: `cannot create ${parent}: ${message(e)}` };
	}
	// HEAD may have moved while we waited for the lifecycle lease. Keep the recorded base.
	const add = await git(repoRoot, ["worktree", "add", "-b", branch, wtPath, base], 180_000);
	if (add.code !== 0) return { ok: false, error: `git worktree add failed: ${oneLine(add.stderr || add.stdout) || `exit code ${add.code}`}` };
	const relEarly = path.relative(repoRoot, cwd);
	const leaseCwd = relEarly && relEarly !== "." ? path.join(wtPath, relEarly) : wtPath;
	try {
		fs.mkdirSync(leaseCwd, { recursive: true }); // the subdirectory may hold only untracked files
	} catch {
		/* git created the path: the lease barrier checks existence itself */
	}
	// Activation barrier: the new worktree is entered only after the lease is confirmed under the
	// lifecycle lock (a reaper in another process may be deleting right now). A refusal removes
	// the just-made worktree and branch again, so a retry can reuse the task id.
	const lease = await writeSessionLease({
		cwd: leaseCwd,
		paths: [wtPath],
		branches: [branch],
		mustExistPaths: [wtPath, leaseCwd],
		exec: opts.exec,
		fsOps: opts.fsOps,
		now: opts.now,
		lockTimeoutMs: opts.lockTimeoutMs,
		lockPollMs: opts.lockPollMs,
		pidAlive: opts.pidAlive,
		processStartTime: opts.processStartTime,
	});
	if (!lease.ok) {
		const removed = await git(repoRoot, ["worktree", "remove", "--", wtPath], 60_000);
		if (removed.code === 0) await git(repoRoot, ["branch", "-D", branch]);
		const kept = removed.code === 0 ? "" : ` The just-made worktree could not be removed and is kept: ${wtPath} (branch ${branch}).`;
		return { ok: false, error: `worktree activation held (${lease.reason}): the git lifecycle lease was not confirmed${lease.lockPath ? ` (lock: ${lease.lockPath})` : ""}; the task was NOT started in ${wtPath}.${kept}${lease.reason === "worktree-reaped" ? "" : ` ${lifecycleLockHint(lease.lockPath)}`}` };
	}
	const warnings: string[] = [];
	try {
		const source = await nodeModulesSource(repoRoot, wtPath);
		const link = path.join(wtPath, "node_modules");
		if (source && !fs.existsSync(link)) {
			fs.symlinkSync(source.path, link, "junction");
			if (source.from) warnings.push(`node_modules linked from the worktree ${source.from}: ${repoRoot} has none, and both have the same package-lock.json`);
		}
	} catch (e) {
		warnings.push(`node_modules was not linked into ${wtPath}: ${message(e)}`);
	}
	const rel = path.relative(repoRoot, cwd);
	const childCwd = rel && rel !== "." ? path.join(wtPath, rel) : wtPath;
	try {
		fs.mkdirSync(childCwd, { recursive: true }); // the subdirectory may hold only untracked files
	} catch {
		/* git created the path: the child can run there */
	}
	const dirty = (await git(repoRoot, ["status", "--porcelain"])).stdout.trim().length > 0;
	return { ok: true, info: { repoRoot, path: wtPath, branch, base, cwd: childCwd }, dirty, warnings };
}

const samePath = (a: string, b: string): boolean => {
	const x = path.resolve(a);
	const y = path.resolve(b);
	return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/**
 * The node_modules a new worktree links to. The repository's own comes first. A main checkout kept without
 * dependencies (the live pi package, so pi never loads them) falls back to a real node_modules directory of
 * another worktree of the same repository whose package-lock.json has the same bytes, so the child's typecheck
 * and tests find their dependencies. A node_modules that is itself a link, a different or missing lock file, or a
 * git failure gives no fallback (undefined): the worktree then has no node_modules, as before.
 */
async function nodeModulesSource(repoRoot: string, wtPath: string): Promise<{ path: string; from?: string } | undefined> {
	const own = path.join(repoRoot, "node_modules");
	if (fs.existsSync(own)) return { path: own };
	let lock: Buffer;
	try {
		lock = fs.readFileSync(path.join(repoRoot, "package-lock.json"));
	} catch {
		return undefined;
	}
	const list = await git(repoRoot, ["worktree", "list", "--porcelain"]);
	if (list.code !== 0) return undefined;
	for (const line of list.stdout.split(/\r?\n/)) {
		if (!line.startsWith("worktree ")) continue;
		const wt = line.slice("worktree ".length);
		if (samePath(wt, repoRoot) || samePath(wt, wtPath)) continue;
		const candidate = path.join(wt, "node_modules");
		try {
			const st = fs.lstatSync(candidate);
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
			if (!fs.readFileSync(path.join(wt, "package-lock.json")).equals(lock)) continue;
		} catch {
			continue;
		}
		return { path: path.resolve(candidate), from: path.resolve(wt) };
	}
	return undefined;
}

/**
 * True when `<wt>/node_modules` is a link (the junction createWorktree makes) rather than a real
 * directory: the files `git status` lists through it live in the parent's dependency tree, so they are
 * not the child's work.
 */
function nodeModulesJunction(info: WorktreeInfo): boolean {
	try {
		return fs.lstatSync(path.join(info.path, "node_modules")).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Project the next adopted agy commit, never switch branches or overwrite work left by the lead or checks. */
export async function fastForwardReviewWorktree(info: WorktreeInfo, head: string): Promise<void> {
	const status = (await runControlledGit(info.path, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=none"])).split("\0").filter(Boolean);
	if (!status.includes(`# branch.head ${info.branch}`)) throw new Error("review branch mismatch");
	if (status.includes(`# branch.oid ${head}`)) return;
	const dirty = status.filter((r) => !r.startsWith("# "));
	if (dirty.length && !(dirty.length === 1 && /^\? node_modules\/?$/.test(dirty[0]) && nodeModulesJunction(info)
		&& fs.realpathSync.native(path.join(info.path, "node_modules")) === fs.realpathSync.native(path.join(info.repoRoot, "node_modules")))) {
		throw new Error("review worktree has uncommitted changes");
	}
	await runControlledGit(info.path, ["merge-base", "--is-ancestor", "HEAD", head]);
	await runControlledGit(info.path, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--", head]);
}

/**
 * Files changed in the worktree: uncommitted ones plus those in commits made beyond the base.
 * `status.showUntrackedFiles=all` is passed explicitly, because a repository configured with `no` would
 * otherwise read a worktree holding only new files as clean and understate the child's work.
 * A failed `git status` or `git rev-list` is reported, never read as "no changes".
 */
async function changedFiles(info: WorktreeInfo): Promise<WorktreeReport> {
	const status = await git(info.path, ["-c", "status.showUntrackedFiles=all", "status", "--porcelain", "-z"], 30_000);
	if (status.code !== 0) return { ok: false, reason: `git status failed in ${info.path} (${oneLine(status.stderr) || `exit code ${status.code}`})` };
	const link = nodeModulesJunction(info);
	const names = new Set<string>();
	// -z: NUL-separated records with no quoting, so a spaced or CJK path is the one file it is.
	const records = status.stdout.split("\0");
	for (let i = 0; i < records.length; i++) {
		const record = records[i] ?? "";
		if (record.length < 4) continue;
		// A rename/copy record is `XY <new>\0<old>`: the old path is the next token, not a record of
		// its own (reading it as one would count the rename twice and invent a path from its tail).
		if (record[0] === "R" || record[0] === "C") i += 1;
		// `-uall` lists every file under the junction rather than the directory itself: skip the whole
		// node_modules subtree, which is the parent's dependencies and not the child's work.
		const entry = record.slice(3);
		if (link && entry.split(/[\\/]/)[0] === "node_modules") continue;
		names.add(entry);
	}
	const inTree = names.size;
	const count = await git(info.path, ["rev-list", "--count", `${info.base}..HEAD`], 30_000);
	const text = count.stdout.trim();
	if (count.code !== 0 || !/^\d+$/.test(text)) return { ok: false, reason: `git rev-list --count ${info.base}..HEAD failed in ${info.path} (${oneLine(count.stderr) || `exit code ${count.code}: ${oneLine(text) || "no output"}`})` };
	const commits = Number.parseInt(text, 10);
	if (commits > 0) {
		// -z too: without it git quotes a non-ASCII path as "\303\251.txt", which differs from the raw
		// name `git status -z` reports and would count the same file twice.
		const diff = await git(info.path, ["diff", "--name-only", "-z", `${info.base}..HEAD`], 30_000);
		if (diff.code === 0) for (const name of diff.stdout.split("\0")) if (name.trim()) names.add(name);
	}
	// Commits and uncommitted files together: merging the branch alone would drop the uncommitted ones
	// (an agy run commits only the implementer's work; a reviewer's own fixes stay in the tree, 2026-12-08).
	return commits > 0 && inTree > 0 ? { ok: true, changed: names.size, commits, uncommitted: inTree } : { ok: true, changed: names.size, commits };
}

/** What a finished task reports about its worktree: the counts, or why they could not be read. */
/**
 * `uncommitted` is set only when the branch has commits and the tree also has uncommitted files, the one case where
 * merging the branch is not the whole result.
 */
export type WorktreeReport = { ok: true; changed: number; commits: number; uncommitted?: number } | { ok: false; reason: string };

/**
 * End of a task: count what the child left in its worktree and report it — nothing is deleted. The
 * worktree and its branch are kept because the RPC child stays alive-idle after its run (a follow-up
 * task_send needs its files) and a panel shares one worktree between its children, so removing it is a
 * manual step that the completion line spells out.
 */
export async function inspectWorktree(info: WorktreeInfo): Promise<WorktreeReport> {
	return changedFiles(info);
}

/** The completion-notification line for a kept worktree: where it is, what is in it, how to remove it. */
export function worktreeNote(info: WorktreeInfo, report: WorktreeReport): string {
	const counts = report.ok ? (report.changed === 0 && report.commits === 0 ? "no changes" : `${report.changed} files changed, ${report.commits} commits`) : `changes unknown: ${report.reason}`;
	const pending = report.ok && (report.uncommitted ?? 0) > 0 ? `; ${report.uncommitted} uncommitted files are not on the branch yet: commit them on ${info.branch} before merging it` : "";
	// The link comes first: on Git for Windows < 2.54 `git worktree remove` follows it into the
	// parent's node_modules and deletes the dependencies there. It is a symlink on POSIX (unlinked with
	// `rm`) and a junction on Windows (a real directory entry, removed with `rmdir`).
	const unlink = process.platform === "win32" ? `rmdir "${path.join(info.path, "node_modules")}"` : `rm "${path.join(info.path, "node_modules")}"`;
	// Only a link needs the unlink step: a real directory there is the child's work, and no directory
	// at all has nothing to remove first.
	const hint = nodeModulesJunction(info) ? `. node_modules there is a symlink (a junction on Windows): unlink it first (${unlink}), then` : ".";
	return `worktree: ${info.path} branch: ${info.branch} (${counts})${pending}${hint} remove with: git worktree remove "${info.path}" && git branch -D ${info.branch}`;
}
