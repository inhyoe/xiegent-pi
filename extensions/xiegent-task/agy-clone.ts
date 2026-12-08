import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { type AgySnapshot, type RunGit, runControlledGit, snapshotForAgy, walkTree } from "./agy-acceptance.ts";

const exec = promisify(execFile);
const defaultRoot = () => path.join(os.homedir(), ".xiegent", "agy-clones");
type Failure = { ok: false; reason: string };
type Lock = { ok: true; release(): void };
type Verified = { recordVerified(): void };
const failure = (err: unknown): Failure => ({ ok: false, reason: err instanceof Error ? err.message : String(err) });

/**
 * The clone's .git as the host file API sees it, no git run. The host records it after every round it verified and
 * adopted, outside the clone where agy cannot write, and a reopen compares it before any git: a round that ended
 * unverified (failed turn, refused check or adoption) may have left a hook or config there for the host's next git.
 */
function gitDigest(dir: string): string {
	const gitDir = path.join(dir, ".git");
	checkDirectory(gitDir);
	const entries = [...walkTree(gitDir)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
const verifiedFile = (dir: string): string => path.join(path.dirname(dir), `.${path.basename(dir)}.git-verified`);
// Caller holds the task lock in the checked, host-controlled parent. Do not follow a link at the record itself.
function readVerified(dir: string): string {
	const file = verifiedFile(dir);
	const st = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
	if (!st) return "";
	if (!st.isFile() || st.nlink !== 1n) throw new Error("verification record is not a private file");
	const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || fst.dev !== st.dev || fst.ino !== st.ino) {
			throw new Error("verification record is not a private file");
		}
		return fs.readFileSync(fd, "utf8").trim();
	} finally {
		fs.closeSync(fd);
	}
}
const verifier = (dir: string): Verified => ({
	recordVerified() {
		const file = verifiedFile(dir), contents = `${gitDigest(dir)}\n`;
		const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, contents, { flag: "wx", mode: 0o600 });
		try {
			fs.renameSync(tmp, file);
		} catch (err) {
			try { fs.rmSync(tmp, { force: true }); } catch {}
			throw err;
		}
	},
});

function checkTaskId(id: string) {
	if (typeof id !== "string" || !/^[a-z\d][a-z\d._-]*$/i.test(id) || id.includes("..") || id.endsWith(".") || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id)) {
		throw new Error("invalid taskId");
	}
}

// The same overrides as runControlledGit: a reopened clone's .git/config is agy's to write, and git runs core.fsmonitor
// on any index read (rev-parse --shared-index-path included) before the snapshot checks that config.
const CLONE_GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null"];

async function git(cwd: string, ...args: string[]) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
	const { stdout } = await exec("git", ["-C", cwd, ...CLONE_GIT_CONFIG, ...args], {
		cwd: os.homedir(), windowsHide: true, timeout: 60_000, encoding: "utf8",
		env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_NO_REPLACE_OBJECTS: "1" },
	});
	return stdout.replace(/\r?\n$/, "");
}

function checkDirectory(dir: string) {
	const st = fs.lstatSync(dir);
	if (!st.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) throw new Error(`not a real directory: ${dir}`);
	if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o022))) throw new Error(`not a host-controlled directory: ${dir}`);
}

/** The exclusive file is outside the clone. Never infer permission to steal it from PID or age. */
export async function acquireCloneLock({ root = defaultRoot(), repoId, taskId }: {
	root?: string; repoId: string; taskId: string;
}): Promise<Lock | Failure> {
	try {
		checkTaskId(taskId);
		if (typeof repoId !== "string" || !/^[a-f0-9]{16}$/.test(repoId)) throw new Error("invalid repoId");
		root = path.resolve(root);
		let ancestor = root;
		while (path.dirname(ancestor) !== ancestor && !fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
		if (path.relative(ancestor, fs.realpathSync.native(ancestor))) throw new Error("linked clone management path");
		const parent = path.join(root, repoId);
		await fs.promises.mkdir(root, { mode: 0o700, recursive: true });
		checkDirectory(root);
		await fs.promises.mkdir(parent, { mode: 0o700, recursive: true });
		checkDirectory(parent);
		const file = path.join(parent, `.${taskId}.lock`);
		try {
			await fs.promises.writeFile(file, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
		} catch (err) {
			if (err instanceof Error && "code" in err && err.code === "EEXIST") return { ok: false, reason: "busy" };
			throw err;
		}
		let held = true;
		return { ok: true, release() {
			if (held) fs.unlinkSync(file);
			held = false;
		} };
	} catch (err) { return failure(err); }
}

function rejectAlternates(gitDir: string) {
	for (const name of ["alternates", "http-alternates"]) {
		if (fs.lstatSync(path.join(gitDir, "objects", "info", name), { throwIfNoEntry: false })) throw new Error(`unexpected ${name}`);
	}
}

function inside(parent: string, child: string) {
	const rel = path.relative(parent, child);
	return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Caller holds the task lock. Never walk through a link to clean it. */
export async function detachNodeModulesLink(dir: string): Promise<{ ok: true } | Failure> {
	try {
		dir = path.resolve(dir);
		checkDirectory(dir);
		const gitDir = path.join(dir, ".git");
		if (!fs.lstatSync(gitDir).isDirectory()) throw new Error("clone must have its own .git directory");
		rejectAlternates(gitDir);
		const modules = path.join(dir, "node_modules");
		const link = fs.lstatSync(modules, { throwIfNoEntry: false });
		if (link) {
			if (!link.isSymbolicLink() || link.nlink !== 1) throw new Error("node_modules is not a private directory link");
			const target = fs.realpathSync.native(modules);
			const before = fs.statSync(target, { bigint: true });
			if (!before.isDirectory() || inside(target, dir) || inside(gitDir, target)) throw new Error("invalid node_modules target");
			fs.unlinkSync(modules);
			const after = fs.lstatSync(target, { bigint: true });
			if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) throw new Error("node_modules target changed");
		}
		const pending = [dir];
		while (pending.length) {
			const parent = pending.pop()!;
			for (const entry of await fs.promises.readdir(parent, { withFileTypes: true })) {
				const file = path.join(parent, entry.name);
				if (!path.relative(parent, gitDir) && /^(?:commondir$|gitdir$|sharedindex\.)/i.test(entry.name)) throw new Error(`shared git metadata: ${entry.name}`);
				if (!path.relative(path.join(parent, ".git"), file) && path.relative(gitDir, file)) throw new Error(`nested .git: ${file}`);
				if (!inside(gitDir, file) && !path.relative(path.join(parent, "node_modules"), file)) throw new Error(`unexpected node_modules: ${file}`);
				if (entry.isDirectory()) { pending.push(file); continue; }
				if ((await fs.promises.lstat(file)).nlink !== 1) throw new Error(`hardlinked file: ${file}`);
				if (entry.isSymbolicLink() && !inside(gitDir, file)) {
					const dest = path.resolve(parent, await fs.promises.readlink(file));
					const real = await fs.promises.realpath(file);
					if (inside(dir, dest) && inside(dir, real) && !inside(gitDir, real) && !inside(real, parent)) continue;
				}
				if (!entry.isFile()) throw new Error(`unexpected link or special file: ${file}`);
			}
		}
		const layout = (await git(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir", "--git-path", "index", "--shared-index-path")).split(/\r?\n/);
		const expected = [dir, gitDir, gitDir, path.join(gitDir, "index")];
		if (layout.length !== expected.length || expected.some((p, i) => path.relative(p, layout[i]))) throw new Error("external git layout");
		return { ok: true };
	} catch (err) { return failure(err); }
}

/**
 * The same task's clone again, for the next round of its conversation (balanced spec R3: "R2의 같은 배타 락 아래 같은
 * 클론"). Takes the task lock first, then accepts only the existing clone folder of this source and task: a real folder with
 * its own `.git` (detachNodeModulesLink's checks), HEAD exactly `headOid` (the host's last adopted commit, or the pinned base
 * when nothing was adopted) and a clean work tree, so the next round starts from a verified base and never from leftovers.
 * It never makes a new clone. Caller holds release() through adoption.
 */
export async function reopenAgyClone({ source, headOid, taskId, root = defaultRoot(), runGit = runControlledGit }: {
	source: string; headOid: string; taskId: string; root?: string; runGit?: RunGit;
}): Promise<(Lock & Verified & { dir: string; cleanupCommand: string; snapshot: AgySnapshot }) | Failure> {
	try {
		checkTaskId(taskId);
		if (typeof headOid !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(headOid)) throw new Error("invalid headOid");
		source = fs.realpathSync.native(source);
		const common = fs.realpathSync.native(await git(source, "rev-parse", "--path-format=absolute", "--git-common-dir"));
		const repoId = createHash("sha256").update(common).digest("hex").slice(0, 16);
		const lock = await acquireCloneLock({ root, repoId, taskId });
		if (!lock.ok) return lock;
		try {
			const dir = path.resolve(root, repoId, taskId);
			if (!fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error("no clone of this task to continue");
			checkDirectory(dir);
			const recorded = readVerified(dir);
			if (!recorded || recorded !== gitDigest(dir)) throw new Error("clone git metadata changed since the last verified round");
			const safe = await detachNodeModulesLink(dir);
			if (!safe.ok) throw new Error(safe.reason);
			// The snapshot checks local git configuration before running status, and includes ignored files.
			const snapshot = await snapshotForAgy({ cloneDir: dir, sourceRepo: source, runGit });
			if (snapshot.baseOid !== headOid.toLowerCase()) throw new Error("clone HEAD is not the last adopted commit");
			// This host never sets skip-worktree or assume-unchanged. Such entries hide work-tree edits from status.
			const entries = (await runGit(dir, ["ls-files", "-v", "-z"])).split("\0");
			if (entries.pop() !== "") throw new Error("unreadable clone index");
			if (snapshot.gitPaths.size || entries.some(e => !e.startsWith("H ")) ||
				// The snapshot ignores submodules; a staged gitlink deletion no longer appears in ls-files.
				await runGit(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"])) {
				throw new Error("clone has changes that were not adopted");
			}
			return { ...lock, ...verifier(dir), dir, snapshot, cleanupCommand: `rm -rf -- '${dir.replaceAll("'", "'\\''")}'` };
		} catch (err) {
			lock.release();
			throw err;
		}
	} catch (err) { return failure(err); }
}

/** baseOid is the full starting HEAD pinned by the host. Caller holds release() through adoption. */
export async function prepareAgyClone({ source, baseOid, taskId, root = defaultRoot(), fetchRef, runGit = runControlledGit }: {
	source: string; baseOid: string; taskId: string; root?: string; fetchRef?: string; runGit?: RunGit;
}): Promise<(Lock & Verified & { dir: string; cleanupCommand: string }) | Failure> {
	try {
		checkTaskId(taskId);
		if (typeof baseOid !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseOid)) throw new Error("invalid baseOid");
		source = fs.realpathSync.native(source);
		const common = fs.realpathSync.native(await git(source, "rev-parse", "--path-format=absolute", "--git-common-dir"));
		const repoId = createHash("sha256").update(common).digest("hex").slice(0, 16);
		const lock = await acquireCloneLock({ root, repoId, taskId });
		if (!lock.ok) return lock;
		let cleanupCommand: string | undefined;
		try {
			rejectAlternates(common);
			const dir = path.resolve(root, repoId, taskId);
			await fs.promises.mkdir(dir, { mode: 0o700 }); // Never reuse a partial or retained checkout.
			fs.rmSync(verifiedFile(dir), { force: true }); // A record of an earlier clone of this task never vouches for this one.
			// POSIX shell (Git Bash on Windows), including host paths containing a single quote.
			cleanupCommand = `rm -rf -- '${dir.replaceAll("'", "'\\''")}'`;
			await git(path.dirname(dir), "clone", "--no-local", "--no-checkout", "--template=", "--", source, dir);
			const fresh = await detachNodeModulesLink(dir);
			if (!fresh.ok) throw new Error(fresh.reason); // Do not let checkout write through a shared index/gitdir.
			if (fetchRef !== undefined) {
				if (fetchRef !== `refs/xiegent/review-base/${taskId}`) throw new Error("invalid review base ref");
				await runGit(dir, ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", "--no-prune", "--refmap=", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "--", source, `${fetchRef}:${fetchRef}`]);
			}
			// Review snapshots must see tracked links as links, not Git for Windows text placeholders.
			await git(dir, ...(fetchRef ? ["-c", "core.symlinks=true"] : []), "checkout", "--detach", baseOid, "--");
			if (await git(dir, "rev-parse", "--verify", "HEAD") !== baseOid.toLowerCase()) throw new Error("checkout differs from pinned OID");
			const safe = await detachNodeModulesLink(dir);
			if (!safe.ok) throw new Error(safe.reason);
			return { ...lock, ...verifier(dir), dir, cleanupCommand };
		} catch (err) {
			lock.release();
			if (cleanupCommand) return { ok: false, reason: `${failure(err).reason}\nRetained clone; clean up with: ${cleanupCommand}` };
			throw err;
		}
	} catch (err) { return failure(err); }
}
