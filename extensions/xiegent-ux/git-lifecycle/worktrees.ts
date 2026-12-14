import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	acquireLifecycleLock, canonicalPathForCompare, collectActive, countStatusEntries,
	isActiveFor, isArchivableWorktreeName, isInsideOrEqual, nodeModulesState, parseWorktreeListZ,
	type GitLifecycleSharedState, type WorktreeEntry,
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
	if (paths(await git(wt.path, ["ls-files", "-v", "-z"])).some((entry) => /^[a-zS] /.test(entry)))
		throw new Error("Cannot archive an index with assume-unchanged or skip-worktree entries.");
	F.copyFileSync(actual, index);
	if (link === "link" && (await git(wt.path, ["ls-files", "--", "node_modules"], index)).length)
		throw new Error("Cannot archive a tracked node_modules link.");
	if ((await git(wt.path, ["ls-files", "--unmerged", "-z"], index)).length) throw new Error("Cannot archive an unmerged index.");
	// Include ignored files in the convenience patch too, except the dependency link.
	await git(wt.path, ["-c", "core.splitIndex=false", "add", "-A", "--force", ...(link === "link" ? excludingDependencies : ["--", "."])], index);
	const diff = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none"];
	const names = [...diff, "--name-only", "-z", wt.head, "--"];
	let files = paths(await git(wt.path, names, index)).length;
	if (!files) {
		// The working files may match HEAD even when the real index has staged changes.
		F.copyFileSync(actual, index);
		files = paths(await git(wt.path, names, index)).length;
	}
	if (paths(await git(wt.path, ["ls-files", "--stage", "-z"], index)).some((entry) => entry.startsWith("160000 ")))
		throw new Error("Cannot archive a submodule or embedded Git repository.");
	// shortcut: patches larger than the Git output buffer fail closed; stream if larger backups are needed.
	const patch = await git(wt.path, [...diff, "--binary", "--full-index", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", wt.head, "--"], index);
	if (!files || !patch.length) throw new Error("No uncommitted changes to archive.");
	return { patch, files, link };
}

export function registerWorktrees(
	pi: ExtensionAPI, opts: GitLifecycleUxOptions, state: GitLifecycleSharedState,
	refreshDrift: (ctx: CommandContext, cwd: string) => Promise<void>,
): void {
	const F = opts.fsOps ? { ...fs, ...opts.fsOps } : fs;
	const canonical = (p: string) => canonicalPathForCompare(p, process.platform, F);
	const home = opts.home ?? os.homedir();
	const backupDir = path.join(home, ".xiegent", "backups", "worktrees");
	const commonDir = async (cwd: string) => (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).toString().trimEnd();

	async function archive(name: string, ctx: CommandContext): Promise<void> {
		const sessionId = state.sessionId;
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
			const folder = path.join(backupDir, `${name}-${stamp}`);
			const backup = `${folder}.patch`;
			F.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
			F.writeFileSync(backup, saved.patch, { flag: "wx", mode: 0o600, flush: true });
			const verify = () => {
				if (!saved.patch.equals(F.readFileSync(backup))) throw new Error(`Patch verification failed: ${backup}`);
			};
			verify();
			if (!(await ctx.ui.confirm("Move and unregister worktree?", `${wt.path}\n${saved.files} files in the convenience patch\nPatch: ${backup}\nOriginal folder backup: ${folder}`))) {
				ctx.ui.notify(`Archive cancelled; worktree unchanged. Patch: ${backup}`, "info");
				return;
			}
			const lock = acquireLifecycleLock({ commonGitDir, role: "reaper", now: opts.now, pidAlive: opts.pidAlive, fsOps: opts.fsOps });
			let gitDir: string;
			let savedGitDir: string;
			let archiveRef: string;
			let ownedIndexLock: string | undefined;
			try {
				if (!lock) throw new Error("Another Git lifecycle operation is running.");
				const current = await list(ctx.cwd);
				const fresh = current.find((e) => e.path === wt.path);
				if (!fresh || fresh.locked || fresh.branch !== branch || fresh.head !== head || canonical(wt.path) !== target)
					throw new Error("Worktree changed during confirmation.");
				if ([folder, ...current.filter((e) => e !== fresh).map((e) => e.path)].some((p) => isInsideOrEqual(canonical(p), target)))
					throw new Error("Cannot move a worktree containing another worktree or its backup.");

				const registrations = path.join(commonGitDir, "worktrees");
				gitDir = (await git(wt.path, ["rev-parse", "--path-format=absolute", "--git-dir"])).toString().replace(/\r?\n$/, "");
				const dotGit = path.join(wt.path, ".git");
				if (!path.isAbsolute(gitDir) || canonical(path.dirname(gitDir)) !== canonical(registrations) ||
					!F.lstatSync(gitDir).isDirectory() || !F.lstatSync(dotGit).isFile() ||
					canonical(path.resolve(gitDir, F.readFileSync(path.join(gitDir, "gitdir"), "utf8").replace(/\r?\n$/, ""))) !== canonical(dotGit))
					throw new Error("Cannot verify this worktree's Git registration.");
				// Move only this registration outside Git's worktrees directory; retain its index for exact restoration.
				const metadata = path.join(commonGitDir, "xiegent-archived-worktrees");
				const archiveId = `${path.basename(gitDir)}-${stamp}`;
				savedGitDir = path.join(metadata, archiveId);
				F.mkdirSync(metadata, { recursive: true, mode: 0o700 });
				if ([folder, savedGitDir].some((p) => F.lstatSync(p, { throwIfNoEntry: false }))) throw new Error("Archive destination already exists.");
				// Keep the real index stable until its registration is moved; write-tree uses only the copy.
				const actual = path.join(gitDir, "index");
				const indexLock = `${actual}.lock`;
				const fd = F.openSync(indexLock, "wx");
				ownedIndexLock = indexLock;
				F.closeSync(fd);
				const index = path.join(temp, "index");
				F.copyFileSync(actual, index);
				const copied = F.readFileSync(index);
				const tree = (await git(wt.path, ["write-tree"], index)).toString().trim();
				const commit = (await git(wt.path, ["-c", "user.name=xiegent", "-c", "user.email=xiegent@localhost", "-c", "commit.gpgsign=false",
					"commit-tree", tree, "-p", head, "-m", "xiegent worktree archive"])).toString().trim();
				archiveRef = `refs/xiegent-archive/${archiveId}`;
				await git(wt.path, ["update-ref", archiveRef, commit, ""]);
				verify();
				protectActive();
				if (!copied.equals(F.readFileSync(actual))) throw new Error("Worktree index changed during archive.");

				const nm = path.join(wt.path, "node_modules");
				const link = nodeModulesState(F, wt.path);
				if (link === "error") throw new Error("Cannot inspect node_modules.");
				const linkTarget = link === "link" ? F.readlinkSync(nm) : undefined;
				let moved = false;
				try {
					if (linkTarget !== undefined) {
						if (process.platform === "win32") F.rmdirSync(nm);
						else F.unlinkSync(nm);
						if (nodeModulesState(F, wt.path) !== "absent") throw new Error("Could not unlink node_modules.");
					}
					F.renameSync(wt.path, folder);
					moved = true;
					const movedLink = nodeModulesState(F, folder);
					if (movedLink === "link" || movedLink === "error") throw new Error("Cannot verify that the backup is free of dependency links.");
					F.renameSync(gitDir, savedGitDir);
					ownedIndexLock = path.join(savedGitDir, "index.lock");
				} catch (e) {
					try {
						if (moved) {
							if (F.lstatSync(wt.path, { throwIfNoEntry: false })) throw new Error("Original worktree path is occupied.");
							F.renameSync(folder, wt.path);
						}
						if (linkTarget !== undefined && nodeModulesState(F, wt.path) === "absent")
							F.symlinkSync(process.platform === "win32" ? path.resolve(wt.path, linkTarget) : linkTarget, nm, process.platform === "win32" ? "junction" : "dir");
					} catch (rollback) {
						throw new Error(`${String(e)}\nRollback failed: ${String(rollback)}\nCheck original: ${wt.path}\nBackup folder: ${folder}\nGit registration: ${gitDir}`);
					}
					throw e;
				}
			} catch (e) {
				throw new Error(`${e instanceof Error ? e.message : String(e)}\nPatch saved: ${backup}`);
			} finally {
				try {
					if (ownedIndexLock !== undefined) F.unlinkSync(ownedIndexLock);
				} finally {
					lock?.release();
				}
			}
			if (state.sessionId === sessionId) await refreshDrift(ctx, ctx.cwd);
			const orca = isInsideOrEqual(target, canonical(path.join(home, "orca", "workspaces"))) ? "\nAlso clean up the workspace record in Orca." : "";
			const restore = `mv -- ${quote(folder)} ${quote(wt.path)} &&\nmkdir -p -- ${quote(path.dirname(gitDir))} &&\nmv -- ${quote(savedGitDir)} ${quote(gitDir)}`;
			const readTree = `git -C ${quote(wt.path)} read-tree ${quote(archiveRef)}`;
			const apply = `git worktree add -- ${quote(wt.path)} ${quote(branch)}\ngit -C ${quote(wt.path)} apply --index -- ${quote(backup)}`;
			ctx.ui.notify(`Archived original: ${folder}\nGit registration backup: ${savedGitDir}\nRestore both moves in Git Bash only if both original paths are free and the branch is not checked out elsewhere (recreate the dependency link if needed):\n${restore}\nIndex archive ref: ${archiveRef}\nTo rebuild the staged index after restoring the worktree, only if its saved index is unusable:\n${readTree}\nConvenience patch from before confirmation, which may omit raw file changes or staged/unstaged distinctions: ${backup}\nPatch-only alternative from this repository:\n${apply}${orca}`, "info");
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
				const entries = await list(ctx.cwd);
				for (const wt of entries) {
					if (wt.bare) continue;
					const nm = nodeModulesState(F, wt.path);
					const counts = await Promise.allSettled([
						git(wt.path, ["status", "--porcelain", "-z", "--untracked-files=all", ...(nm === "link" ? excludingDependencies : [])])
							.then((out) => nm === "error" ? "?" : countStatusEntries(out.toString(), nm === "link", nm === "link")),
						git(wt.path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]).then((out) => out.toString().trim()),
					]);
					const [dirty, unpushed] = counts.map((r) => r.status === "fulfilled" ? r.value : "?");
					const suggest = wt !== entries[0] && Number(dirty) > 0 && isArchivableWorktreeName(nameOf(wt), entries) ? ` → /worktrees archive ${nameOf(wt)}` : "";
					rows.push(`${nameOf(wt)} (${wt.branch ?? "detached HEAD"}): ${dirty} uncommitted files, ${unpushed} unpushed commits${suggest}`);
				}
				ctx.ui.notify(rows.join("\n"), "info");
			} catch (e) {
				ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
			}
		},
	});
}
