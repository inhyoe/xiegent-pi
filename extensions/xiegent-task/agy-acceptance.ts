/**
 * Host checks around one agy write child (balanced spec 2026-12-06, Requirement 2 "검사·인수 순서" steps 1-3).
 *
 * snapshotForAgy runs after the clone is prepared and before agy starts. It records, in host memory the child cannot
 * reach: the base OID; every entry of the clone's own `.git` (content hashes, links); the source repository's executable
 * git surfaces (`config`, `hooks/`, `info/`); and every work-tree entry of the clone, ignored and untracked ones included.
 *
 * checkAfterAgy runs after the child's process tree ended. Order matters: first the host file API compares the git
 * metadata (a changed hook or config must never run), only then a controlled git (no shell, no GIT_* from the parent,
 * hooks and fsmonitor off) lists changes as a cross-check. The authoritative change list is the file snapshot diff; git
 * output only adds to it. A git that fails, times out or prints something unreadable is a check failure, never an empty
 * diff. Every changed path must match a `files` entry by whole path segments.
 *
 * Source git directory: the spec asks to stop on any change of the source's git directory. Its refs, objects, logs and
 * index change with every commit in any worktree that shares it, so only the surfaces that run code or change how git
 * reads files (config, hooks, info) are held unchanged; a concurrent commit elsewhere does not abort the acceptance.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type Entry = { type: "file" | "dir" | "link" | "other"; size?: number; hash?: string; target?: string };
/** Repository-relative path ("/"-joined segments) to its entry. */
export type Tree = Map<string, Entry>;
export type RunGit = (cwd: string, args: readonly string[]) => Promise<string>;

export interface AgySnapshot {
	cloneDir: string;
	gitDir: string;
	sourceGitDir: string;
	baseOid: string;
	git: Tree;
	source: Tree;
	work: Tree;
	foldCase: boolean;
}

export type CheckResult =
	| { ok: true; changed: string[]; disposable: string[] }
	| { ok: false; reason: string; paths?: string[] };

/** A clone or git directory with more entries than this is not checked (fail closed). */
export const MAX_ENTRIES = 200_000;
const SOURCE_SURFACES = ["config", "hooks", "info"];
const GIT_TIMEOUT_MS = 60_000;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** git with no shell, no GIT_* of the parent, no system/global config, hooks and fsmonitor off, no optional locks. */
export const runControlledGit: RunGit = async (cwd, args) => {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!/^git_/i.test(k)) env[k] = v;
	env.GIT_CONFIG_NOSYSTEM = "1";
	// git reads "/dev/null" on every platform (Git for Windows maps it); os.devNull (`\\.\nul`) is "Invalid argument" to it.
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_OPTIONAL_LOCKS = "0";
	env.GIT_NO_REPLACE_OBJECTS = "1";
	const cfg = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.quotePath=false"];
	const { stdout } = await exec("git", ["-C", cwd, ...cfg, ...args], { cwd: os.homedir(), env, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
	return stdout;
};

const toRel = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join("/");

function entryOf(abs: string, st: fs.Stats): Entry {
	if (st.isSymbolicLink()) return { type: "link", target: fs.readlinkSync(abs) };
	if (st.isDirectory()) return { type: "dir" };
	if (st.isFile()) return { type: "file", size: st.size, hash: createHash("sha256").update(fs.readFileSync(abs)).digest("hex") };
	return { type: "other" };
}

/** Every entry under `root` (links are recorded, never followed). `skip`/`only` filter the first-level names. */
export function walkTree(root: string, opts: { skip?: readonly string[]; only?: readonly string[] } = {}): Tree {
	const tree: Tree = new Map();
	const stack: string[] = [];
	for (const name of fs.readdirSync(root)) {
		if (opts.skip?.includes(name)) continue;
		if (opts.only && !opts.only.includes(name)) continue;
		stack.push(path.join(root, name));
	}
	while (stack.length) {
		const abs = stack.pop()!;
		const e = entryOf(abs, fs.lstatSync(abs));
		tree.set(toRel(root, abs), e);
		if (tree.size > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries under ${root}`);
		if (e.type === "dir") for (const name of fs.readdirSync(abs)) stack.push(path.join(abs, name));
	}
	return tree;
}

const same = (a: Entry | undefined, b: Entry | undefined): boolean =>
	!!a && !!b && a.type === b.type && a.size === b.size && a.hash === b.hash && a.target === b.target;

/** Paths whose entry was added, removed or changed (a folder counts only when a file or link became one or left one). */
export function diffTrees(before: Tree, after: Tree): string[] {
	const out = new Set<string>();
	for (const [p, e] of after) {
		const b = before.get(p);
		if (same(b, e)) continue;
		if (e.type === "dir" && (b === undefined || b.type === "dir")) continue;
		out.add(p);
	}
	for (const [p, e] of before) if (!after.has(p) && e.type !== "dir") out.add(p);
	return [...out].sort();
}

function realDir(p: string, what: string): string {
	const st = fs.lstatSync(p);
	if (!st.isDirectory()) throw new Error(`${what} is not a real directory`);
	return fs.realpathSync.native(p);
}

/** True when the file system holding `dir` treats names that differ only in case as the same name. */
function foldsCase(dir: string): boolean {
	const base = path.basename(dir);
	const swapped = base === base.toLowerCase() ? base.toUpperCase() : base.toLowerCase();
	if (swapped === base) return process.platform === "win32" || process.platform === "darwin";
	try {
		return fs.realpathSync.native(path.join(path.dirname(dir), swapped)).toLowerCase() === fs.realpathSync.native(dir).toLowerCase();
	} catch {
		return false;
	}
}

/** Step 1: the baseline, taken after the clone is ready and before agy starts. */
export async function snapshotForAgy(opts: { cloneDir: string; sourceRepo: string; runGit?: RunGit }): Promise<AgySnapshot> {
	const runGit = opts.runGit ?? runControlledGit;
	const cloneDir = realDir(opts.cloneDir, "clone");
	const gitDir = realDir(path.join(cloneDir, ".git"), "the clone's .git");
	const baseOid = (await runGit(cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
	if (!OID.test(baseOid)) throw new Error("unreadable base OID");
	const common = (await runGit(opts.sourceRepo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
	const sourceGitDir = realDir(common, "the source git directory");
	if (sourceGitDir === gitDir) throw new Error("the clone shares the source git directory");
	return {
		cloneDir,
		gitDir,
		sourceGitDir,
		baseOid,
		git: walkTree(gitDir),
		source: walkTree(sourceGitDir, { only: SOURCE_SURFACES }),
		work: walkTree(cloneDir, { skip: [".git"] }),
		foldCase: foldsCase(cloneDir),
	};
}

/**
 * A `files` entry as repository-relative segments, or undefined when it is empty, absolute, has NUL, or has an empty,
 * `.` or `..` segment. A trailing `/` makes it a folder entry. Only Windows reads a backslash as a separator.
 */
export function normalizeFilesEntry(entry: unknown, platform: string = process.platform): { path: string; dir: boolean } | undefined {
	if (typeof entry !== "string" || entry === "" || entry.includes("\0")) return undefined;
	const p = platform === "win32" ? entry.replace(/\\/g, "/") : entry;
	if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return undefined;
	const dir = p.endsWith("/");
	const segs = (dir ? p.slice(0, -1) : p).split("/");
	if (segs.some((s) => s === "" || s === "." || s === "..")) return undefined;
	return { path: segs.join("/"), dir };
}

/** True when `changed` is a `files` entry or lies under a folder entry, by whole segments. */
export function pathAllowed(changed: string, files: readonly { path: string; dir: boolean }[], foldCase: boolean): boolean {
	const key = (s: string): string => (foldCase ? s.toLowerCase() : s);
	const c = key(changed);
	return files.some((f) => c === key(f.path) || (f.dir && c.startsWith(`${key(f.path)}/`)));
}

/** NUL-separated porcelain v1 status: the path of every record (with --no-renames there is one path per record). */
function statusPaths(out: string): string[] {
	if (out !== "" && !out.endsWith("\0")) throw Object.assign(new Error("unreadable git status output"), { name: "UnreadableOutput" });
	return out
		.split("\0")
		.slice(0, -1)
		.map((rec) => {
			if (rec.length < 4 || rec[2] !== " ") throw Object.assign(new Error("unreadable git status record"), { name: "UnreadableOutput" });
			return rec.slice(3);
		});
}

function nameList(out: string): string[] {
	if (out !== "" && !out.endsWith("\0")) throw Object.assign(new Error("unreadable git name list"), { name: "UnreadableOutput" });
	return out.split("\0").slice(0, -1);
}

/** Steps 2 and 3: after the child's process tree ended. */
export async function checkAfterAgy(
	snap: AgySnapshot,
	opts: { files: readonly unknown[]; allowNewCodegraph?: boolean; runGit?: RunGit; platform?: string },
): Promise<CheckResult> {
	const runGit = opts.runGit ?? runControlledGit;
	const files: { path: string; dir: boolean }[] = [];
	for (const f of opts.files) {
		const n = normalizeFilesEntry(f, opts.platform);
		if (!n) return { ok: false, reason: "invalid files entry", paths: [String(f)] };
		files.push(n);
	}
	if (files.length === 0) return { ok: false, reason: "no files" };
	// Host file API first: nothing below runs git until the git metadata is proven unchanged.
	try {
		if (realDir(snap.gitDir, "the clone's .git") !== snap.gitDir) return { ok: false, reason: "git metadata changed", paths: [".git"] };
		const gitChanged = diffTrees(snap.git, walkTree(snap.gitDir));
		if (gitChanged.length) return { ok: false, reason: "git metadata changed", paths: gitChanged.map((p) => `.git/${p}`) };
		const sourceChanged = diffTrees(snap.source, walkTree(snap.sourceGitDir, { only: SOURCE_SURFACES }));
		if (sourceChanged.length) return { ok: false, reason: "source git config or hooks changed", paths: sourceChanged };
	} catch (e) {
		return { ok: false, reason: `metadata check failed: ${(e as Error).message.split("\n")[0]}` };
	}
	let work: Tree;
	try {
		work = walkTree(snap.cloneDir, { skip: [".git"] });
	} catch (e) {
		return { ok: false, reason: `work tree check failed: ${(e as Error).message.split("\n")[0]}` };
	}
	const links = [...work].filter(([p, e]) => e.type === "link" && !same(snap.work.get(p), e)).map(([p]) => p);
	if (links.length) return { ok: false, reason: "link created or changed", paths: links.sort() };
	const changed = new Set(diffTrees(snap.work, work));
	try {
		const head = (await runGit(snap.cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
		if (head !== snap.baseOid) return { ok: false, reason: "base changed", paths: [head] };
		const status = await runGit(snap.cloneDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--no-renames"]);
		for (const p of statusPaths(status)) changed.add(p);
		const diff = await runGit(snap.cloneDir, ["diff", "--name-only", "-z", "--no-renames", snap.baseOid]);
		for (const p of nameList(diff)) changed.add(p);
	} catch (e) {
		return { ok: false, reason: `git check failed: ${(e as Error).name}` };
	}
	const disposable: string[] = [];
	const hadCodegraph = [...snap.work.keys()].some((p) => p === ".codegraph" || p.startsWith(".codegraph/"));
	for (const p of [...changed]) {
		if (opts.allowNewCodegraph && !hadCodegraph && (p === ".codegraph" || p.startsWith(".codegraph/"))) {
			changed.delete(p);
			disposable.push(p);
		}
	}
	const outside = [...changed].filter((p) => !pathAllowed(p, files, snap.foldCase)).sort();
	if (outside.length) return { ok: false, reason: "changes outside files", paths: outside };
	return { ok: true, changed: [...changed].sort(), disposable: disposable.sort() };
}
