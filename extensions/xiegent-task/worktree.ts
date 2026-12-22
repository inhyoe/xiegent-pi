/**
 * Opt-in git worktree isolation for one task (`task` with `worktree: true`), ported from
 * Hermes Agent's `delegation.worktree_isolation`.
 *
 * The child runs in its own checkout — `<repoParent>/.xiegent-worktrees/<repoName>/<taskId>` on
 * branch `xiegent/task-<taskId>` created at HEAD or an explicit commit (both take a random 8-hex suffix, `<taskId>-<hex>`,
 * when a stale branch or folder already holds the name; ids restart per process) — so its edits never land in the parent's
 * working tree. The parent's `node_modules` is linked in (a junction on Windows) when it exists; a parent
 * without one links a real `node_modules` of another worktree of the same repository with the same
 * package-lock.json instead (nodeModulesSource). Worktrees of the live checkout `~/xiegent-pi` use the shared cache helper
 * instead (linkSharedNodeModules): no parent-first rule, only the same-lock lookup in worktree order while the cache is not trusted.
 *
 * Everything here fails closed: a cwd outside a git repository, a detached HEAD (with no start commit given), every
 * candidate name taken, a refused lease, or a failed `git worktree add` returns an error and the caller starts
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
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runControlledGit } from "./agy-acceptance.ts";
import { type ExecRunner, type GitLifecycleFsOps, type ProcessStartTimeReader, lifecycleLockHint, sharedNodeModulesRoots, WINDOWS_SHARED_DEPS, writeSessionLease } from "../shared/git-lifecycle.ts";

/** Everything needed to run in a worktree, remap paths into it, and report it afterwards. */
export interface WorktreeInfo {
	/** Repository the worktree was made from. */
	repoRoot: string;
	/** Worktree root: `<repoParent>/.xiegent-worktrees/<repoName>/<taskId>`, or `<taskId>-<hex>` when that name was taken. */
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
 * Creates the worktree for one task, trying a fresh name on collision. A failed `git worktree add`
 * never deletes a branch: only a successful add establishes ownership for rollback.
 */
export async function createWorktree(opts: {
	cwd: string;
	taskId: string;
	/**
	 * The commit the branch starts at instead of HEAD (balanced spec R4-b: an agy write's review worktree starts at the
	 * commit the host adopted). It names the commit itself, so a detached HEAD in the repository is no reason to refuse.
	 */
	startOid?: string;
	/** Naming and add-race seams (tests only). */
	randomSuffix?: () => string;
	addGit?: typeof git;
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
	// git's own prefix of cwd, not path.relative(repoRoot, cwd): a cwd reached through a symlink (macOS /tmp, /var) is not
	// under the real toplevel git reports, and the task would then be leased outside its worktree.
	const top = await git(cwd, ["rev-parse", "--show-toplevel", "--show-prefix"]);
	if (top.code !== 0) return { ok: false, error: `${cwd} is not inside a git repository (git rev-parse --show-toplevel failed)` };
	const [topLine = "", prefix = ""] = top.stdout.split(/\r?\n/);
	const repoRoot = path.resolve(topLine.trim());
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
	const parent = path.join(path.dirname(repoRoot), ".xiegent-worktrees", path.basename(repoRoot));
	const leaseOpts = {
		exec: opts.exec,
		fsOps: opts.fsOps,
		now: opts.now,
		lockTimeoutMs: opts.lockTimeoutMs,
		lockPollMs: opts.lockPollMs,
		pidAlive: opts.pidAlive,
		processStartTime: opts.processStartTime,
	};
	let branch: string;
	let wtPath: string;
	let lastStderr = "";
	for (let tried = 0; ; tried++) {
		if (tried === 4)
			return { ok: false, error: `a worktree branch or folder for ${opts.taskId} already exists in ${repoRoot} (tried ${tried} names)${lastStderr ? `; last git stderr: ${lastStderr}` : ""}` };
		const name = tried === 0 ? opts.taskId : `${opts.taskId}-${opts.randomSuffix ? opts.randomSuffix() : randomBytes(4).toString("hex")}`;
		branch = `xiegent/task-${name}`;
		wtPath = path.join(parent, name);
		const candidateExists = async () =>
			(await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0 || fs.existsSync(wtPath);
		if (await candidateExists()) continue;
		// Lease this candidate before add touches .git/worktrees.
		const preLease = await writeSessionLease({ ...leaseOpts, cwd: repoRoot, paths: [wtPath], branches: [branch] });
		if (!preLease.ok)
			return { ok: false, error: `worktree activation held (${preLease.reason}): the git lifecycle lease was not confirmed${preLease.lockPath ? ` (lock: ${preLease.lockPath})` : ""}; git worktree add was not run and the task was NOT started in ${wtPath}.${preLease.reason === "worktree-reaped" ? "" : ` ${lifecycleLockHint(preLease.lockPath)}`}` };
		try {
			fs.mkdirSync(parent, { recursive: true });
		} catch (e) {
			return { ok: false, error: `cannot create ${parent}: ${message(e)}` };
		}
		// HEAD may have moved while we waited for the lifecycle lease. Keep the recorded base.
		const add = await (opts.addGit ?? git)(repoRoot, ["worktree", "add", "-b", branch, wtPath, base], 180_000);
		if (add.code === 0) break;
		if (!(await candidateExists())) return { ok: false, error: `git worktree add failed: ${oneLine(add.stderr || add.stdout) || `exit code ${add.code}`}` };
		lastStderr = oneLine(add.stderr);
	}
	const relEarly = prefix.trim().replace(/\/+$/, "");
	const leaseCwd = relEarly && relEarly !== "." ? path.join(wtPath, relEarly) : wtPath;
	try {
		fs.mkdirSync(leaseCwd, { recursive: true }); // the subdirectory may hold only untracked files
	} catch {
		/* git created the path: the lease barrier checks existence itself */
	}
	// Activation barrier: the new worktree is entered only after the lease is confirmed under the
	// lifecycle lock (a reaper in another process may be deleting right now). A refusal removes
	// the just-made worktree and branch again, so a retry can reuse the task id.
	const lease = await writeSessionLease({ ...leaseOpts, cwd: leaseCwd, paths: [wtPath], branches: [branch], mustExistPaths: [wtPath, leaseCwd] });
	if (!lease.ok) {
		const removed = await git(repoRoot, ["worktree", "remove", "--", wtPath], 60_000);
		if (removed.code === 0) await git(repoRoot, ["branch", "-D", branch]);
		const kept = removed.code === 0 ? "" : ` The just-made worktree could not be removed and is kept: ${wtPath} (branch ${branch}).`;
		return { ok: false, error: `worktree activation held (${lease.reason}): the git lifecycle lease was not confirmed${lease.lockPath ? ` (lock: ${lease.lockPath})` : ""}; the task was NOT started in ${wtPath}.${kept}${lease.reason === "worktree-reaped" ? "" : ` ${lifecycleLockHint(lease.lockPath)}`}` };
	}
	const info = { repoRoot, path: wtPath, branch, base, cwd: leaseCwd };
	const warnings: string[] = [];
	try {
		let from: string | undefined;
		if (await sharedScope(wtPath)) {
			from = await linkSharedPeer(wtPath, warnings, productionPlatform);
		} else {
			const source = await nodeModulesSource(repoRoot, wtPath);
			const link = path.join(wtPath, "node_modules");
			if (source && !fs.existsSync(link)) {
				fs.symlinkSync(source.path, link, "junction");
				from = source.from;
				if (from) warnings.push(`node_modules linked from the worktree ${from}: ${repoRoot} has none, and both have the same package-lock.json`);
			}
		}
		if (from && !samePath(from, repoRoot)) {
			const token = {};
			reviewPeers.set(token, { path: wtPath, from, identity: peerLinkIdentity(info, from) });
			Object.assign(info, { [reviewToken]: token });
		}
	} catch (e) {
		warnings.push(`node_modules was not linked into ${wtPath}: ${message(e)}`);
	}
	try {
		fs.mkdirSync(info.cwd, { recursive: true }); // the subdirectory may hold only untracked files
	} catch {
		/* git created the path: the child can run there */
	}
	const dirty = (await git(repoRoot, ["status", "--porcelain"])).stdout.trim().length > 0;
	return { ok: true, info, dirty, warnings };
}

const samePath = (a: string, b: string): boolean => {
	const x = path.resolve(a);
	const y = path.resolve(b);
	return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** How a creation path reaches the shared cache helper (scripts/shared-node-modules.mjs), never chosen by the target worktree. */
export interface SharedNodeModulesPlatform {
	/** `link <worktree>`: 0 linked, 10 no usable entry, 11 not applicable or no lock, 12 error; `hash` is the lock hash line or "". */
	link(worktree: string): Promise<{ code: number; hash: string }>;
	/** Starts a detached `populate` worker without waiting for it; absent while no worker is independently trusted. */
	startPopulate?: (worktree: string, hash: string) => void;
}

/**
 * Raw SHA-256 of the released helper installed as C:\Program Files\Xiegent\SharedDeps\shared-node-modules.mjs, never of the
 * checkout's script. Provenance: the LF blob of scripts/shared-node-modules.mjs at commit 1e85abf, the reviewed source of that
 * publication. It pairs with WINDOWS_PUBLICATION_SHA256 and changes only together with a new reviewed publication.
 */
export const WINDOWS_HELPER_SHA256 = "fa7b4328e58a7c03358b4e84cc73bab2199371a4e9d39861f9fe29689d33f990";
/**
 * The one administrator-published archive this release trusts (its publication.sha256 receipt). It changes only with a
 * new reviewed publication, never with a branch's package.json: an unpublished lock still gets 10 and the legacy lookup.
 */
export const WINDOWS_PUBLICATION_SHA256 = "6196e5a74bdbcdc3bf09d58d10011f5a861869cd4481a77783d990fc3ea9a17e";

/** True only for a regular file whose raw bytes hash exactly to `expected` (the released helper by default); any doubt is false. */
export function releaseHelperMatches(script: string, expected: string = WINDOWS_HELPER_SHA256): boolean {
	if (!/^[0-9a-f]{64}$/.test(expected)) return false;
	try {
		if (!fs.lstatSync(script).isFile()) return false;
		return createHash("sha256").update(fs.readFileSync(script)).digest("hex") === expected;
	} catch {
		return false;
	}
}

/** True only for a single-link regular file whose bytes are exactly `<expected>\n` (lowercase hex + LF); any doubt is false. */
export function publicationReceiptMatches(receipt: string, expected: string = WINDOWS_PUBLICATION_SHA256): boolean {
	if (!/^[0-9a-f]{64}$/.test(expected)) return false;
	const want = Buffer.from(`${expected}\n`, "ascii");
	let fd: number | undefined;
	try {
		const before = fs.lstatSync(receipt);
		if (!before.isFile() || before.nlink !== 1 || before.size !== want.length) return false;
		fd = fs.openSync(receipt, "r");
		const opened = fs.fstatSync(fd);
		if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== want.length) return false;
		const got = Buffer.alloc(want.length + 1);
		const read = fs.readSync(fd, got, 0, got.length, 0);
		return read === want.length && got.subarray(0, read).equals(want);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already failed closed */ }
	}
}
const windowsEnv = { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" };

// Check the launch path before hashing: an ordinary account must not be able to swap
// the file, its interpreter or any ancestor between the digest check and execFile.
const checkLauncher = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
$trusted = @('S-1-5-32-544','S-1-5-18')
$installer = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
foreach ($p in @('C:\','C:\Program Files','C:\Program Files\nodejs','C:\Program Files\nodejs\node.exe',
    'C:\Program Files\Xiegent','C:\Program Files\Xiegent\SharedDeps','C:\Program Files\Xiegent\SharedDeps\shared-node-modules.mjs')) {
  if ([int][IO.File]::GetAttributes($p) -band 1024) { exit 1 }
  $acl = [Security.AccessControl.RawSecurityDescriptor]::new([IO.File]::GetAccessControl($p).GetSecurityDescriptorSddlForm('Owner,Access'))
  $owners = if ($p -in @('C:\','C:\Program Files')) { $trusted + $installer } else { $trusted }
  if (!$acl.DiscretionaryAcl -or $acl.Owner.Value -notin $owners) { exit 1 }
  foreach ($ace in $acl.DiscretionaryAcl) {
    if ($ace.AceType -ne 'AccessAllowed') { exit 1 }
    if (([int]$ace.AceFlags -band 8) -or $ace.SecurityIdentifier.Value -in $owners) { continue }
    $mask = if ($p -eq 'C:\') { 0x1200ad } else { 0x1200a9 }
    if ($ace.AccessMask -band (-bnot $mask)) { exit 1 }
  }
}
[Console]::Write('verified')`;

const productionPlatform: SharedNodeModulesPlatform = {
	async link(worktree) {
		const failed = { code: 12, hash: "" };
		if (process.platform !== "win32") return failed;
		const node = String.raw`C:\Program Files\nodejs\node.exe`;
		const script = path.join(WINDOWS_SHARED_DEPS, "shared-node-modules.mjs");
		const home = os.userInfo().homedir;
		if (!samePath(home, os.homedir()) || !lstatOrNull(script)?.isFile()) return failed;
		const { stdout } = await promisify(execFile)(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
			["-NoProfile", "-NonInteractive", "-Command", checkLauncher], { cwd: "C:\\Windows\\System32", env: windowsEnv, windowsHide: true, timeout: 15_000 });
		if (stdout !== "verified" || !releaseHelperMatches(script)) return failed;
		// The verified SharedDeps folder admits no ordinary writer; its receipt must name the pinned archive exactly.
		if (!publicationReceiptMatches(path.join(WINDOWS_SHARED_DEPS, "publication.sha256"))) return failed;
		return trustedSharedNodeModulesCli({ node, script, home })?.link(worktree) ?? failed;
	},
};

/**
 * Opt-in adapter for a trusted helper deployment: `node` and `script` are fixed absolute regular files outside every target
 * worktree, run from `home` with no inherited configuration, no shell and windowsHide. `link` waits for the exit code and hash line;
 * only `link` is exposed by productionPlatform. Undefined when a path is not trustworthy.
 */
export function trustedSharedNodeModulesCli(input: { node: string; script: string; home: string }): SharedNodeModulesPlatform | undefined {
	const opts = { ...input };
	const pins = [opts.node, opts.script, opts.home].map((p) => ({ p, id: lstatOrNull(p) }));
	if (pins.some(({ p, id }, index) => !path.isAbsolute(p) || !id || (index === 2 ? !id.isDirectory() : !id.isFile()))) return undefined;
	const unchanged = () => pins.every(({ p, id }) => {
		const now = lstatOrNull(p);
		return !!id && !!now && id.dev === now.dev && id.ino === now.ino && !now.isSymbolicLink() &&
			(id.isDirectory() ? now.isDirectory() : now.isFile() && id.size === now.size && id.mtimeMs === now.mtimeMs);
	});
	// Without the supplied home a non-deployed helper falls back to the OS account's profile.
	const protectedCli = process.platform === "win32" && opts.script === path.join(WINDOWS_SHARED_DEPS, "shared-node-modules.mjs");
	const env = { HOME: opts.home, USERPROFILE: opts.home, ...(protectedCli ? windowsEnv : {}) };
	return {
		link: (worktree) =>
			new Promise((resolve) => {
				try {
					if (!unchanged()) return resolve({ code: 12, hash: "" });
					execFile(opts.node, [opts.script, "link", worktree], { cwd: opts.home, env, shell: false, timeout: protectedCli ? 150_000 : 60_000, windowsHide: true }, (error, stdout) => {
						const raw = (error as { code?: unknown } | null)?.code;
						const hash = String(stdout ?? "").trim();
						resolve({ code: error ? (typeof raw === "number" ? raw : 12) : 0, hash: /^[0-9a-f]{64}$/.test(hash) ? hash : "" });
					});
				} catch {
					resolve({ code: 12, hash: "" });
				}
			}),
		startPopulate: (worktree, hash) => {
			if (!unchanged()) return;
			const child = spawn(opts.node, [opts.script, "populate", worktree, hash], { cwd: opts.home, env, shell: false, detached: true, stdio: "ignore", windowsHide: true });
			child.on("error", () => {
				/* a worker that cannot start leaves the legacy link in place */
			});
			child.unref();
		},
	};
}

/** Prefer the helper's fixed Git. Only ordinary worktree discovery may fall back to PATH, always from home. */
async function sharedGit(wt: string, args: string[]): Promise<GitResult> {
	const argv = ["-C", wt, ...args];
	if (process.platform !== "win32") return git(os.homedir(), argv);
	try {
		const result = await promisify(execFile)(String.raw`C:\Program Files\Git\cmd\git.exe`, argv, {
			cwd: os.homedir(), timeout: 15_000, windowsHide: true,
			env: { ...windowsEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL", GIT_TERMINAL_PROMPT: "0" },
		});
		return { code: 0, ...result };
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return git(os.homedir(), argv);
		return { code: 1, stdout: "", stderr: "" };
	}
}

/** A stale worktree-list entry can now be an ordinary directory or a checkout of a different repository. */
async function worktreeIdentity(wt: string): Promise<string | undefined> {
	const result = await sharedGit(wt, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
	const [top, common] = result.stdout.trimEnd().split(/\r?\n/);
	try {
		if (result.code !== 0 || !top || !common || !samePath(fs.realpathSync.native(top), fs.realpathSync.native(wt))) return undefined;
		return fs.realpathSync.native(common);
	} catch {
		return undefined;
	}
}

/** True when `wtPath` shares its git common directory with the live checkout `~/xiegent-pi` (the shared cache scope, R1). */
async function sharedScope(wtPath: string): Promise<boolean> {
	const live = path.join(os.homedir(), "xiegent-pi");
	if (!fs.lstatSync(live, { throwIfNoEntry: false })) return false;
	const dirs = await Promise.all([live, wtPath].map((d) => sharedGit(d, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));
	if (dirs.some((r) => r.code !== 0 || !r.stdout.trim())) throw new Error("cannot determine shared worktree scope");
	const [a, b] = dirs.map((r) => fs.realpathSync.native(r.stdout.trim()));
	return samePath(a, b);
}

function lstatOrNull(p: string): fs.Stats | null {
	try {
		return fs.lstatSync(p);
	} catch {
		return null;
	}
}

function inSharedCache(wt: string): boolean {
	try {
		const real = fs.realpathSync.native(wt);
		const inside = (root: string) => insideRepo(real, root) !== undefined || insideRepo(path.resolve(wt), root) !== undefined;
		return sharedNodeModulesRoots(process.platform).some((cache) => {
			if (inside(cache)) return true;
			try {
				return inside(fs.realpathSync.native(cache));
			} catch (e) {
				return (e as NodeJS.ErrnoException).code !== "ENOENT";
			}
		});
	} catch {
		return true;
	}
}

/**
 * R1/R2 for the live repository: the verified shared cache link first. Otherwise a trusted populate worker is started without
 * waiting, and the first other worktree in `git worktree list --porcelain -z` order with a real node_modules and the same lock
 * bytes is linked (the parent only by that same rule), with one warning line. No lock: nothing is linked or installed.
 * An existing node_modules is never overwritten. Exported so tests can inject the platform.
 */
export async function linkSharedNodeModules(wtPath: string, warnings: string[], platform: SharedNodeModulesPlatform = productionPlatform): Promise<undefined> {
	await linkSharedPeer(wtPath, warnings, platform);
	return undefined;
}

async function linkSharedPeer(wtPath: string, warnings: string[], platform: SharedNodeModulesPlatform): Promise<string | undefined> {
	let lock: Buffer;
	try {
		if (!fs.lstatSync(path.join(wtPath, "package-lock.json")).isFile()) return undefined;
		lock = fs.readFileSync(path.join(wtPath, "package-lock.json"));
	} catch {
		return undefined;
	}
	let code = 12;
	let hash = "";
	try {
		({ code, hash } = await platform.link(wtPath));
	} catch {
		// A helper failure must not disable the same-lock fallback.
	}
	if (code === 0 || code === 11) return undefined;
	if (code === 10 && hash && platform.startPopulate) {
		try {
			platform.startPopulate(wtPath, hash);
		} catch {
			/* creation neither waits on nor fails for the worker */
		}
	}
	const link = path.join(wtPath, "node_modules");
	let from = "";
	if (!lstatOrNull(link)) {
		const common = await worktreeIdentity(wtPath);
		const list = await sharedGit(wtPath, ["worktree", "list", "--porcelain", "-z"]);
		for (const field of common && list.code === 0 ? list.stdout.split("\0") : []) {
			if (!field.startsWith("worktree ")) continue;
			const wt = field.slice("worktree ".length);
			if (samePath(wt, wtPath) || inSharedCache(wt)) continue;
			const candidate = path.join(wt, "node_modules");
			const st = lstatOrNull(candidate);
			if (!st || st.isSymbolicLink() || !st.isDirectory() || lstatOrNull(path.join(wt, "package-lock.json"))?.isFile() !== true) continue;
			const peer = await worktreeIdentity(wt);
			if (!common || !peer || !samePath(common, peer)) continue;
			try {
				if (inSharedCache(wt) || ![wt, wtPath].every((p) => {
					const file = path.join(p, "package-lock.json");
					return fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(lock);
				}) || !fs.lstatSync(candidate).isDirectory()) continue;
				fs.symlinkSync(path.resolve(candidate), link, "junction");
				from = path.resolve(wt);
				break;
			} catch {
				if (lstatOrNull(link)) break; // Preserve a racing destination; otherwise try the next peer.
			}
		}
	}
	warnings.push(`shared node_modules unavailable; using legacy lookup${from ? `; node_modules linked from ${from}` : ""}`);
	return from || undefined;
}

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

// agy spreads the info to adjust its base. An enumerable symbol carries the token through that copy, not JSON.
const reviewToken = Symbol("reviewPeer");
const reviewPeers = new WeakMap<object, { path: string; from: string; identity: string }>();

function peerLinkIdentity(info: WorktreeInfo, from: string): string {
	const link = path.join(info.path, "node_modules");
	const source = path.join(from, "node_modules");
	const entry = fs.lstatSync(link, { bigint: true });
	const target = fs.lstatSync(source, { bigint: true });
	if (!entry.isSymbolicLink() || !target.isDirectory() || !samePath(fs.realpathSync.native(link), fs.realpathSync.native(source))) {
		throw new Error("peer node_modules link changed");
	}
	return `${entry.dev}:${entry.ino}:${entry.ctimeNs}:${target.dev}:${target.ino}:${target.birthtimeNs}`;
}

async function reviewLinkMatches(info: WorktreeInfo & { [reviewToken]?: object }): Promise<boolean> {
	try {
		const token = info[reviewToken];
		if (!token) return nodeModulesJunction(info) && fs.realpathSync.native(path.join(info.path, "node_modules")) === fs.realpathSync.native(path.join(info.repoRoot, "node_modules"));
		const peer = reviewPeers.get(token);
		if (!peer || !samePath(info.path, peer.path)) return false;
		const [common, owner] = await Promise.all([worktreeIdentity(info.path), worktreeIdentity(peer.from)]);
		if (!common || !owner || !samePath(common, owner) || inSharedCache(peer.from)) return false;
		const locks = [info.path, peer.from].map((wt) => path.join(wt, "package-lock.json"));
		return locks.every((file) => fs.lstatSync(file).isFile()) && fs.readFileSync(locks[0]).equals(fs.readFileSync(locks[1]))
			&& peerLinkIdentity(info, peer.from) === peer.identity;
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
	if ((dirty.length && !(dirty.length === 1 && /^\? node_modules\/?$/.test(dirty[0])))
		|| ((dirty.length || reviewToken in info) && !(await reviewLinkMatches(info)))) {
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
