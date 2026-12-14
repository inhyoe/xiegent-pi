import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	acquireLifecycleLock, canonicalPathForCompare, collectActive, countStatusEntries, getGitLifecycleState,
	isActiveFor, isInsideOrEqual, nodeModulesState, parseWorktreeListZ, runMutatingGit,
	type ExecRunner, type GitLifecycleSharedState, type WorktreeEntry,
} from "../../shared/git-lifecycle.ts";
import type { GitLifecycleUxOptions } from "./index.ts";

interface CommandContext {
	cwd: string;
	hasUI: boolean;
	ui: {
		confirm(title: string, message: string): Promise<boolean>;
		notify(message: string, level: "info" | "error"): void;
	};
}

function git(cwd: string, args: readonly string[], index?: string): Promise<Buffer> {
	const env = { ...process.env };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]) delete env[key];
	if (index) env.GIT_INDEX_FILE = index;
	return new Promise((resolve, reject) => {
		execFile("git", ["--no-optional-locks", ...args], {
			cwd, env, windowsHide: true, timeout: 30_000, encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
		}, (error, stdout, stderr) => {
			if (error) reject(new Error(`git ${args[0]}: ${stderr.toString().trim() || error.message}`));
			else resolve(stdout);
		});
	});
}

async function list(cwd: string): Promise<WorktreeEntry[]> {
	return parseWorktreeListZ((await git(cwd, ["worktree", "list", "--porcelain", "-z"])).toString());
}

const nameOf = (entry: WorktreeEntry) => path.basename(entry.path);
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const paths = (out: Buffer) => out.toString().split("\0").filter(Boolean);
const excludingDependencies = ["--", ".", ":(exclude,top,literal)node_modules"];

async function snapshot(wt: WorktreeEntry & { head: string }, F: typeof fs, dir: string) {
	const link = nodeModulesState(F, wt.path);
	if (link === "error") throw new Error("Cannot inspect node_modules.");
	const index = path.join(dir, "index");
	const actual = (await git(wt.path, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).toString().trimEnd();
	// A single patch applied with --index cannot restore two different versions of the same file.
	const staged = new Set(paths(await git(wt.path, ["diff", "--cached", "--name-only", "--no-renames", "-z", wt.head, "--"])));
	const unstaged = paths(await git(wt.path, ["diff", "--name-only", "--no-renames", "-z"]));
	if (paths(await git(wt.path, ["ls-files", "-v", "-z"])).some((entry) => /^[a-zS] /.test(entry)))
		throw new Error("Cannot archive an index with assume-unchanged or skip-worktree entries.");
	if (unstaged.some((p) => staged.has(p))) throw new Error("A file has different staged and unstaged changes; reconcile them first.");
	F.copyFileSync(actual, index);
	if (link === "link" && (await git(wt.path, ["ls-files", "--", "node_modules"], index)).length)
		throw new Error("Cannot archive a tracked node_modules link.");
	if ((await git(wt.path, ["ls-files", "--unmerged", "-z"], index)).length) throw new Error("Cannot archive an unmerged index.");
	// Forced removal would also delete ignored files. Preserve them except the dependency link.
	await git(wt.path, ["-c", "core.splitIndex=false", "add", "-A", "--force", ...(link === "link" ? excludingDependencies : ["--", "."])], index);
	if (paths(await git(wt.path, ["ls-files", "--stage", "-z"], index)).some((entry) => entry.startsWith("160000 ")))
		throw new Error("Cannot archive a submodule or embedded Git repository.");
	const diff = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none"];
	const files = paths(await git(wt.path, [...diff, "--name-only", "-z", wt.head, "--"], index)).length;
	// shortcut: patches larger than the Git output buffer fail closed; stream if larger backups are needed.
	const patch = await git(wt.path, [...diff, "--binary", "--full-index", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", wt.head, "--"], index);
	if (!files || !patch.length) throw new Error("No uncommitted changes to archive.");
	return { patch, files, link };
}

export function registerWorktrees(pi: ExtensionAPI, opts: GitLifecycleUxOptions, state: GitLifecycleSharedState): void {
	const F = opts.fsOps ? { ...fs, ...opts.fsOps } : fs;
	const canonical = (p: string) => canonicalPathForCompare(p, process.platform, F);
	const home = opts.home ?? os.homedir();
	const backupDir = path.join(home, ".xiegent", "backups", "worktrees");
	const commonDir = async (cwd: string) => (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).toString().trimEnd();

	async function archive(name: string, ctx: CommandContext): Promise<void> {
		if (!name || name.includes("..") || /[\\/\x00-\x1f\x7f-\x9f]/.test(name)) throw new Error("Use /worktrees archive <name> with a worktree name, not a path.");
		if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") throw new Error("Archiving requires interactive confirmation.");
		const entries = await list(ctx.cwd);
		const matching = entries.filter((entry) => nameOf(entry) === name);
		if (matching.length !== 1) throw new Error(matching.length ? "Ambiguous worktree name." : "Worktree not found.");
		const wt = matching[0];
		if (wt === entries[0] || wt.bare) throw new Error("Cannot archive the main worktree.");
		const target = canonical(wt.path);
		const protects = [ctx.cwd, process.cwd()].map(canonical);
		if (protects.some((p) => isInsideOrEqual(p, target))) throw new Error("Cannot archive the current worktree.");
		const { branch, head } = wt;
		if (wt.locked || !branch || !head || wt.detached) throw new Error("Cannot archive a locked, detached, or unborn worktree.");
		if ([backupDir, ...entries.filter((e) => e !== wt).map((e) => e.path)].some((p) => isInsideOrEqual(canonical(p), target)))
			throw new Error("Cannot archive a worktree containing another worktree or the backup directory.");
		const commonGitDir = await commonDir(ctx.cwd);
		if (canonical(await commonDir(wt.path)) !== canonical(commonGitDir)) throw new Error("Worktree repository changed.");
		const protectActive = () => {
			const active = collectActive(state, F, commonGitDir, opts.pidAlive, process.platform);
			if (!active.ok || isActiveFor(active.active, target, branch, protects)) throw new Error("Worktree is active or its leases could not be checked.");
		};
		protectActive();

		const temp = F.mkdtempSync(path.join(os.tmpdir(), "xiegent-archive-"));
		try {
			const saved = await snapshot({ ...wt, head }, F, temp);
			const stamp = new Date(opts.now?.() ?? Date.now()).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
			const backup = path.join(backupDir, `${name}-${stamp}.patch`);
			F.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
			F.writeFileSync(backup, saved.patch, { flag: "wx", mode: 0o600, flush: true });
			const verify = () => {
				if (!saved.patch.equals(F.readFileSync(backup))) throw new Error(`Patch verification failed: ${backup}`);
			};
			verify();
			const restore = `git worktree add -- ${quote(wt.path)} ${quote(branch)}\ngit -C ${quote(wt.path)} apply --index -- ${quote(backup)}`;
			if (!(await ctx.ui.confirm("Archive and remove worktree?", `${wt.path}\n${saved.files} uncommitted files\nPatch: ${backup}`))) {
				ctx.ui.notify(`Archive cancelled; worktree unchanged. Patch: ${backup}`, "info");
				return;
			}
			const lock = acquireLifecycleLock({ commonGitDir, role: "reaper", now: opts.now, pidAlive: opts.pidAlive, fsOps: opts.fsOps });
			try {
				if (!lock) throw new Error("Another Git lifecycle operation is running.");
				const fresh = (await list(ctx.cwd)).find((e) => e.path === wt.path);
				if (!fresh || fresh.locked || fresh.branch !== wt.branch || fresh.head !== wt.head || canonical(wt.path) !== target)
					throw new Error("Worktree changed during confirmation.");
				const current = await snapshot({ ...wt, head }, F, temp);
				if (!current.patch.equals(saved.patch) || current.link !== saved.link) throw new Error("Worktree changed during confirmation.");
				verify();
				protectActive();
				if (saved.link === "link") {
					const nm = path.join(wt.path, "node_modules");
					if (nodeModulesState(F, wt.path) !== "link") throw new Error("node_modules changed during archive.");
					if (process.platform === "win32") F.rmdirSync(nm);
					else F.unlinkSync(nm);
					if (nodeModulesState(F, wt.path) !== "absent") throw new Error("Could not unlink node_modules.");
				} else if (nodeModulesState(F, wt.path) !== saved.link) throw new Error("node_modules changed during archive.");
				const remove: ExecRunner = async (_bin, args, { cwd }) => ({ code: 0, stdout: (await git(cwd, args)).toString(), stderr: "" });
				const result = await runMutatingGit(getGitLifecycleState(), remove, ["worktree", "remove", "--force", "--", wt.path], ctx.cwd, 30_000);
				if (result.code !== 0) throw new Error(result.stderr);
			} catch (e) {
				throw new Error(`${e instanceof Error ? e.message : String(e)}\nPatch saved: ${backup}`);
			} finally {
				lock?.release();
			}
			const orca = isInsideOrEqual(target, canonical(path.join(home, "orca", "workspaces"))) ? "\nAlso clean up the workspace record in Orca." : "";
			ctx.ui.notify(`Archived to ${backup}\nRestore from this repository:\n${restore}${orca}`, "info");
		} finally {
			F.rmSync(temp, { recursive: true, force: true });
		}
	}

	pi.registerCommand?.("worktrees", {
		description: "List worktrees, or archive stale changes with /worktrees archive <name>",
		async handler(args: string, ctx: CommandContext) {
			try {
				const request = args.trim();
				if (request) {
					if (!/^archive\s/.test(request)) throw new Error("Use /worktrees or /worktrees archive <name>.");
					await archive(request.slice("archive".length).trimStart(), ctx);
					return;
				}
				const rows: string[] = [];
				for (const wt of await list(ctx.cwd)) {
					if (wt.bare) continue;
					const nm = nodeModulesState(F, wt.path);
					const counts = await Promise.allSettled([
						git(wt.path, ["status", "--porcelain", "-z", "--untracked-files=all", ...(nm === "link" ? excludingDependencies : [])])
							.then((out) => nm === "error" ? "?" : countStatusEntries(out.toString(), nm === "link", nm === "link")),
						git(wt.path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]).then((out) => out.toString().trim()),
					]);
					const [dirty, unpushed] = counts.map((r) => r.status === "fulfilled" ? r.value : "?");
					rows.push(`${nameOf(wt)} (${wt.branch ?? "detached HEAD"}): ${dirty} uncommitted files, ${unpushed} unpushed commits`);
				}
				ctx.ui.notify(rows.join("\n"), "info");
			} catch (e) {
				ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
			}
		},
	});
}
