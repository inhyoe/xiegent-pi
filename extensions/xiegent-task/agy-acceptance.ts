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
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { acquireCloneLock, cloneLockFile, defaultRoot } from "./agy-clone-lock.ts";
import { computeTreeFingerprint } from "./auto-review.ts";

const exec = promisify(execFile);

export type Entry = { type: "file" | "dir" | "link" | "other"; size?: number; hash?: string; target?: string; mode?: number };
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
	caseDirs: Set<string>;
	roots: string[];
	gitPaths: Set<string>;
	sourcePointers: Map<string, Entry | undefined>;
	hadCodegraph: boolean;
}

export type CheckResult =
	| { ok: true; changed: string[]; disposable: string[] }
	| { ok: false; reason: string; paths?: string[] };

/** A clone or git directory with more entries than this is not checked (fail closed). */
export const MAX_ENTRIES = 200_000;
/** Source git-directory files that run code or redirect git; never refs, objects, logs or the index, which move with work. */
const SOURCE_SURFACES = ["config", "config.worktree", "hooks", "info"];
/** Per linked worktree: its pointers and its own config (HEAD, index and logs move with work). */
const WORKTREE_POINTERS = ["config.worktree", "commondir", "gitdir"];
const MAX_MODULE_DEPTH = 8;
const GIT_TIMEOUT_MS = 60_000;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const stripEol = (s: string): string => s.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");

/** git with no shell, no GIT_* of the parent, no system/global config, hooks and fsmonitor off, no optional locks. */
export const runControlledGit: RunGit = async (cwd, args) => {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!/^git_/i.test(k)) env[k] = v;
	env.GIT_CONFIG_NOSYSTEM = "1";
	// git reads "/dev/null" on every platform (Git for Windows maps it); os.devNull (`\\.\nul`) is "Invalid argument" to it.
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_OPTIONAL_LOCKS = "0";
	env.GIT_NO_REPLACE_OBJECTS = "1";
	env.GIT_NO_LAZY_FETCH = "1";
	env.GIT_ATTR_NOSYSTEM = "1";
	const cfg = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.quotePath=false", "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null"];
	const { stdout } = await exec("git", ["-C", cwd, ...cfg, ...args], { cwd: os.homedir(), env, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" });
	return decoder.decode(stdout);
};

const toRel = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join("/");

function entryOf(abs: string, st: fs.Stats): Entry {
	if (st.isSymbolicLink()) return { type: "link", target: decoder.decode(fs.readlinkSync(abs, { encoding: "buffer" })) };
	if (st.isDirectory()) return { type: "dir", mode: st.mode };
	if (!st.isFile() || st.nlink !== 1) throw new Error(`special or multiply linked file: ${abs}`);
	return { type: "file", size: st.size, mode: st.mode, hash: createHash("sha256").update(fs.readFileSync(abs)).digest("hex") };
}

const namesOf = (dir: string): string[] => fs.readdirSync(dir, { encoding: "buffer" }).map((b) => decoder.decode(b));
const identity = (p: string): string => {
	const s = fs.lstatSync(p, { bigint: true });
	return `${s.dev}:${s.ino}:${s.mode}`;
};

// Probe a real child *inside* its parent. Siblings with different inode numbers are not aliases.
function caseAlias(dir: string, a: string, b: string): boolean {
	if (process.platform === "linux" || a === b) return false;
	const x = fs.lstatSync(path.join(dir, a), { bigint: true, throwIfNoEntry: false });
	const y = fs.lstatSync(path.join(dir, b), { bigint: true, throwIfNoEntry: false });
	return !!x && !!y && x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
}

/** Every entry under `root` (links are recorded, never followed). `skip`/`only` filter the first-level names. */
export function walkTree(root: string, opts: { skip?: readonly string[]; only?: readonly string[]; caseDirs?: Set<string> } = {}): Tree {
	const tree: Tree = new Map();
	const stack: string[] = [];
	const pushChildren = (dir: string): void => {
		const names = namesOf(dir);
		if (opts.caseDirs && process.platform !== "linux") {
			const sample = names.find((n) => /[A-Za-z]/.test(n));
			if (sample && caseAlias(dir, sample, sample.replace(/[A-Za-z]/, (c) => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))) opts.caseDirs.add(toRel(root, dir));
		}
		for (const name of names) {
			if (dir === root && opts.skip?.includes(name)) continue;
			if (dir === root && opts.only && !opts.only.some((n) => n === name || (n.toLowerCase() === name.toLowerCase() && caseAlias(dir, n, name)))) continue;
			stack.push(path.join(dir, name));
		}
	};
	pushChildren(root);
	while (stack.length) {
		const abs = stack.pop()!;
		const e = entryOf(abs, fs.lstatSync(abs));
		tree.set(toRel(root, abs), e);
		if (tree.size > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries under ${root}`);
		if (e.type === "dir") pushChildren(abs);
	}
	return tree;
}

const same = (a: Entry | undefined, b: Entry | undefined): boolean =>
	!!a && !!b && a.type === b.type && a.size === b.size && a.hash === b.hash && a.target === b.target && a.mode === b.mode;

/** Suppress only implicit parent directories of work-tree additions/deletions, not empty directories or metadata. */
export function diffTrees(before: Tree, after: Tree, workTree = false): string[] {
	const parents = (t: Tree): Set<string> => new Set(workTree ? Array.from(t.keys(), (p) => path.posix.dirname(p)) : []);
	const oldParents = parents(before), newParents = parents(after);
	const out = new Set<string>();
	for (const [p, e] of after) {
		const b = before.get(p);
		if (same(b, e)) continue;
		if (e.type === "dir" && !b && newParents.has(p)) continue;
		out.add(p);
	}
	for (const [p, e] of before) if (!after.has(p) && !(e.type === "dir" && oldParents.has(p))) out.add(p);
	return [...out].sort();
}

function realDir(p: string, what: string): string {
	const st = fs.lstatSync(p);
	if (!st.isDirectory()) throw new Error(`${what} is not a real directory`);
	return fs.realpathSync.native(p);
}

// A baseline link is checkable only when its final target belongs to the tree we actually hash.
function checkLinkTargets(root: string, t: Tree): void {
	for (const [p, e] of t) if (e.type === "link") {
		const direct = path.resolve(path.dirname(path.join(root, p)), e.target!);
		if (!direct.startsWith(root + path.sep) || !t.has(toRel(root, direct))) throw new Error(`external link: ${p}`);
		const dest = fs.realpathSync.native(path.join(root, p));
		const rel = toRel(root, dest);
		if (!dest.startsWith(root + path.sep) || !t.has(rel)) throw new Error(`external link: ${p}`);
	}
}

/** False when absent; true for a real directory; throws for anything else (a link or a file where git reads a folder). */
const isRealDir = (p: string): boolean => {
	const st = fs.lstatSync(p, { throwIfNoEntry: false });
	if (!st) return false;
	if (!st.isDirectory()) throw new Error(`not a real git directory: ${p}`);
	return true;
};

/**
 * The executable surface of the source git directory: SOURCE_SURFACES, the pointers and config of every linked worktree
 * (`worktrees/<name>`), and SOURCE_SURFACES of every submodule git directory under `modules/` (a module name may hold
 * `/`, and modules nest). Linked worktree folders are recorded as `worktrees/<name>` so a worktree that another session
 * adds or removes meanwhile can be told apart from a changed one.
 */
export function sourceSurface(gitDir: string): Tree {
	const tree = walkTree(gitDir, { only: SOURCE_SURFACES });
	const put = (rel: string, abs: string): void => {
		const st = fs.lstatSync(abs, { throwIfNoEntry: false });
		if (!st) return;
		tree.set(rel, entryOf(abs, st));
		if (tree.size > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries under ${gitDir}`);
	};
	const worktrees = path.join(gitDir, "worktrees");
	if (isRealDir(worktrees)) {
		for (const name of namesOf(worktrees)) {
			const dir = path.join(worktrees, name);
			if (!isRealDir(dir)) continue;
			put(`worktrees/${name}`, dir);
			for (const f of WORKTREE_POINTERS) put(`worktrees/${name}/${f}`, path.join(dir, f));
		}
	}
	const modules = (dir: string, rel: string, depth: number): void => {
		if (!isRealDir(dir)) return;
		if (depth > MAX_MODULE_DEPTH) throw new Error(`submodule git directories nest deeper than ${MAX_MODULE_DEPTH}: ${rel}`);
		for (const name of namesOf(dir)) {
			const abs = path.join(dir, name), r = `${rel}/${name}`;
			if (!isRealDir(abs)) continue;
			if (fs.lstatSync(path.join(abs, "HEAD"), { throwIfNoEntry: false })) {
				for (const [p, e] of walkTree(abs, { only: SOURCE_SURFACES })) tree.set(`${r}/${p}`, e);
				if (tree.size > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries under ${gitDir}`);
				modules(path.join(abs, "modules"), `${r}/modules`, depth + 1);
			} else {
				modules(abs, r, depth + 1);
			}
		}
	};
	modules(path.join(gitDir, "modules"), "modules", 0);
	return tree;
}

/**
 * Changed source-surface paths, leaving out linked worktrees that exist in only one of the two snapshots.
 * If a removed spelling still resolves on disk, the old worktree name is still usable by Git.
 */
function sourceChanges(before: Tree, after: Tree, gitDir: string): string[] {
	const changed = diffTrees(before, after);
	const worktreeRoot = /^worktrees\/[^/]+$/;
	const aliases = new Set<string>(), aliasIds = new Set<string>();
	const dirId = (p: string): string | undefined => {
		const st = fs.lstatSync(path.join(gitDir, p), { bigint: true, throwIfNoEntry: false });
		// Any entry (also a link or junction) still at the old spelling is what Git opens there.
		return st ? `${st.dev}:${st.ino}` : undefined;
	};
	for (const p of changed) {
		if (!worktreeRoot.test(p) || after.has(p)) continue;
		const id = dirId(p);
		if (id !== undefined) {
			aliases.add(p);
			aliasIds.add(id);
		}
	}
	if (aliasIds.size) {
		for (const p of changed) {
			if (!worktreeRoot.test(p) || before.has(p)) continue;
			const id = dirId(p);
			if (id !== undefined && aliasIds.has(id)) aliases.add(p);
		}
	}
	return changed.filter((p) => {
		const root = /^worktrees\/[^/]+/.exec(p)?.[0];
		return !root || aliases.has(root) || before.has(root) === after.has(root);
	});
}

function pointer(p: string): Entry | undefined {
	const st = fs.lstatSync(p, { throwIfNoEntry: false });
	if (!st) return undefined;
	if (st.isDirectory()) return { type: "dir", hash: identity(p) };
	if (!st.isFile()) throw new Error(`invalid git directory pointer: ${p}`);
	return entryOf(p, st);
}

const codegraphPath = (p: string): boolean => p === ".codegraph" || p.startsWith(".codegraph/");

/** Step 1: the baseline, taken after the clone is ready and before agy starts. */
export async function snapshotForAgy(opts: { cloneDir: string; sourceRepo: string; runGit?: RunGit }): Promise<AgySnapshot> {
	const runGit = opts.runGit ?? runControlledGit;
	const cloneDir = realDir(opts.cloneDir, "clone");
	const gitDir = realDir(path.join(cloneDir, ".git"), "the clone's .git");
	const git = walkTree(gitDir);
	checkLinkTargets(gitDir, git);
	for (const p of ["commondir", "gitdir", "objects/info/alternates", "objects/info/http-alternates"]) {
		if (fs.lstatSync(path.join(gitDir, p), { throwIfNoEntry: false })) throw new Error(`clone has external git reference: ${p}`);
	}
	// Frozen config bytes do not freeze an include, a redirected worktree, or a filter executable.
	for (const name of ["config", "config.worktree"]) if (fs.existsSync(path.join(gitDir, name))) {
		const keys = await runGit(cloneDir, ["config", "--file", path.join(gitDir, name), "--no-includes", "--name-only", "--null", "--list"]);
		if (keys && !keys.endsWith("\0")) throw new Error("unreadable config keys");
		for (const k of keys.split("\0").slice(0, -1)) {
			if (!/^[a-z][a-z0-9-]*\.[\s\S]+$/i.test(k)) throw new Error("unreadable config key");
			if (/^(?:include(?:if)?\.|core\.worktree$|filter\..*\.(?:clean|smudge|process)$)/is.test(k)) throw new Error(`external git configuration: ${k}`);
		}
	}
	const caseDirs = new Set<string>();
	const work = walkTree(cloneDir, { skip: [".git"], caseDirs });
	checkWorkNames(work);
	checkLinkTargets(cloneDir, work);
	const baseOid = stripEol(await runGit(cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"]));
	if (!OID.test(baseOid)) throw new Error("unreadable base OID");
	const common = stripEol(await runGit(opts.sourceRepo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
	if (!path.isAbsolute(common)) throw new Error("unreadable git common directory");
	const sourceGitDir = realDir(common, "the source git directory");
	if (identity(sourceGitDir) === identity(gitDir)) throw new Error("the clone shares the source git directory");
	const sourcePointers = new Map<string, Entry | undefined>();
	const sourceRoot = fs.realpathSync.native(opts.sourceRepo);
	const admin = stripEol(await runGit(sourceRoot, ["rev-parse", "--absolute-git-dir"]));
	if (!path.isAbsolute(admin)) throw new Error("unreadable source git directory");
	const adminDir = realDir(admin, "the source worktree git directory");
	// Pin the discovery chain, not the source worktree's HEAD, refs, objects or index.
	for (let dir = sourceRoot; dir !== adminDir; dir = path.dirname(dir)) {
		const marker = path.join(dir, ".git"), e = pointer(marker);
		sourcePointers.set(marker, e);
		if (e) break;
		if (dir === path.dirname(dir)) throw new Error("cannot identify source git directory pointer");
	}
	if (adminDir !== sourceGitDir) {
		for (const p of [adminDir, path.join(adminDir, "commondir"), path.join(adminDir, "gitdir")]) sourcePointers.set(p, pointer(p));
	}
	const source = sourceSurface(sourceGitDir);
	checkLinkTargets(sourceGitDir, source);
	const gitPaths = await gitChangePaths(cloneDir, baseOid, runGit);
	const tracked = nameList(await runGit(cloneDir, ["ls-files", "--cached", "-z"]));
	const atIndex = (p: string): boolean => codegraphPath(caseDirs.has("") ? p.toLowerCase() : p);
	return {
		cloneDir,
		gitDir,
		sourceGitDir,
		baseOid,
		git, source, work, caseDirs,
		roots: [cloneDir, gitDir, sourceGitDir].map(identity),
		gitPaths, sourcePointers,
		hadCodegraph: tracked.some(atIndex) || [...work.keys()].some(atIndex) || [...gitPaths].some(atIndex),
		foldCase: caseDirs.has(""),
	};
}

/**
 * A `files` entry as repository-relative segments, or undefined when it is empty, absolute, has NUL, or has an empty,
 * `.` or `..` segment. A trailing `/` makes it a folder entry. Only Windows reads a backslash as a separator.
 */
export function normalizeFilesEntry(entry: unknown, platform: string = process.platform): { path: string; dir: boolean } | undefined {
	if (typeof entry !== "string" || entry === "" || entry.includes("\0")) return undefined;
	const p = platform === "win32" ? entry.replace(/\\/g, "/") : entry;
	if (p.startsWith("/")) return undefined;
	const dir = p.endsWith("/");
	const segs = (dir ? p.slice(0, -1) : p).split("/");
	if (segs.some((s) => s === "" || s === "." || s === "..")) return undefined;
	if (platform === "win32" && segs.some((s) => /[<>:"|?*]|[. ]$/.test(s) || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(s))) return undefined;
	return { path: segs.join("/"), dir };
}

/** True when `changed` is a `files` entry or lies under a folder entry, by whole segments. */
export function pathAllowed(changed: string, files: readonly { path: string; dir: boolean }[], foldCase: boolean): boolean {
	const key = (s: string): string => (foldCase ? s.toLowerCase() : s);
	const c = key(changed);
	return files.some((f) => c === key(f.path) || (f.dir && c.startsWith(`${key(f.path)}/`)));
}

function checkWorkNames(t: Tree): void {
	for (const p of t.keys()) {
		if (!normalizeFilesEntry(p) || p.split("/").some((s) => (process.platform === "linux" ? s : s.toLowerCase()) === ".git")) throw new Error(`invalid or embedded repository path: ${p}`);
	}
}

// Map user spellings to the actual directory entries, never fold an entire volume on the strength of one probe.
function canonicalFiles(snap: AgySnapshot, work: Tree, nowFolded: Set<string>, files: { path: string; dir: boolean }[]): void {
	const old = snap.work;
	const folded = new Map<string, string>();
	const join = (a: string, b: string): string => a ? `${a}/${b}` : b;
	for (const t of [old, work]) for (const p of t.keys()) {
		const i = p.lastIndexOf("/"), parent = i < 0 ? "" : p.slice(0, i);
		if (!snap.caseDirs.has(parent) && !nowFolded.has(parent)) continue;
		const key = join(parent, p.slice(i + 1).toUpperCase());
		const previous = folded.get(key);
		if (previous && previous !== p) throw new Error(`path alias collision: ${p}`);
		folded.set(key, p);
	}
	const seen = new Set<string>();
	for (const f of files) {
		let parent = "";
		for (const seg of f.path.split("/")) {
			if (old.get(parent)?.type === "link" || work.get(parent)?.type === "link") throw new Error(`files traverses link: ${parent}`);
			const p = join(parent, seg), match = folded.get(join(parent, seg.toUpperCase()));
			if (work.has(p) || old.has(p)) parent = p;
			else if (match && work.has(match) && caseAlias(path.join(snap.cloneDir, parent), seg, path.posix.basename(match))) parent = match;
			else if (match && !work.has(match) && snap.caseDirs.has(parent) && /^[\x00-\x7f]+$/.test(seg) && /^[\x00-\x7f]+$/.test(path.posix.basename(match))) parent = match;
			else {
				// An addressable spelling absent from the enumerated tree is an alias (e.g. a DOS short name).
				if (fs.lstatSync(path.join(snap.cloneDir, p), { throwIfNoEntry: false })) throw new Error(`files path alias: ${p}`);
				parent = p;
			}
		}
		if (seen.has(parent)) throw new Error(`files alias collision: ${parent}`);
		seen.add(parent);
		f.path = parent;
	}
}

function gitPath(p: string, allowDir = false): string {
	const n = normalizeFilesEntry(p);
	if (!n || (n.dir && !allowDir) || (n.path + (n.dir ? "/" : "")) !== p) throw new Error("unreadable git path");
	return n.path;
}

/** NUL-separated porcelain v1 status: the path of every record (with --no-renames there is one path per record). */
function statusPaths(out: string): string[] {
	if (out !== "" && !out.endsWith("\0")) throw Object.assign(new Error("unreadable git status output"), { name: "UnreadableOutput" });
	return out
		.split("\0")
		.slice(0, -1)
		.map((rec) => {
			if (!/^(?: [MTDA]|[MTA][ MTD]|D |DD|AU|UD|UA|DU|AA|UU|\?\?|!!) /.test(rec)) throw Object.assign(new Error("unreadable git status record"), { name: "UnreadableOutput" });
			return gitPath(rec.slice(3), rec.startsWith("?? ") || rec.startsWith("!! "));
		});
}

function nameList(out: string): string[] {
	if (out !== "" && !out.endsWith("\0")) throw Object.assign(new Error("unreadable git name list"), { name: "UnreadableOutput" });
	return out.split("\0").slice(0, -1).map((p) => gitPath(p));
}

async function gitChangePaths(dir: string, base: string, run: RunGit, ignored?: Set<string>): Promise<Set<string>> {
	const status = await run(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=all", "--no-renames"]);
	const paths = new Set(statusPaths(status));
	if (ignored) for (const record of status.split("\0")) if (record.startsWith("!! ")) ignored.add(gitPath(record.slice(3), true));
	const diff = await run(dir, ["diff", "--name-only", "-z", "--ignore-submodules=all", "--no-ext-diff", "--no-textconv", "--no-renames", base, "--"]);
	for (const p of nameList(diff)) paths.add(p);
	return paths;
}

/** Steps 2 and 3: after the child's process tree ended. */
export async function checkAfterAgy(
	snap: AgySnapshot,
	opts: ({ files: readonly unknown[]; allowNewCodegraph?: boolean; scope?: never } | { scope: { kind: "repo"; denied: (rel: string) => boolean }; files?: never; allowNewCodegraph?: never }) & { runGit?: RunGit; platform?: string },
): Promise<CheckResult> {
	checkedWork.delete(snap);
	const runGit = opts.runGit ?? runControlledGit;
	const files: { path: string; dir: boolean }[] = [];
	if (opts.scope && (opts.files !== undefined || opts.scope.kind !== "repo" || typeof opts.scope.denied !== "function")) return { ok: false, reason: "invalid review scope" };
	for (const f of opts.files ?? []) {
		const n = normalizeFilesEntry(f, opts.platform);
		if (!n) return { ok: false, reason: "invalid files entry", paths: [String(f)] };
		files.push(n);
	}
	if (!opts.scope && files.length === 0) return { ok: false, reason: "no files" };
	// Host file API first: nothing below runs git until the git metadata is proven unchanged.
	try {
		for (const [i, dir] of [snap.cloneDir, snap.gitDir, snap.sourceGitDir].entries()) {
			if (realDir(dir, "snapshot root") !== dir || identity(dir) !== snap.roots[i]) return { ok: false, reason: "snapshot root changed", paths: [dir] };
		}
		for (const [p, prior] of snap.sourcePointers) {
			const now = pointer(p);
			if ((prior || now) && !same(prior, now)) return { ok: false, reason: "source git directory pointer changed", paths: [p] };
		}
		const git = walkTree(snap.gitDir);
		const gitChanged = diffTrees(snap.git, git);
		if (gitChanged.length) return { ok: false, reason: "git metadata changed", paths: gitChanged.map((p) => `.git/${p}`) };
		checkLinkTargets(snap.gitDir, git);
		const source = sourceSurface(snap.sourceGitDir);
		const sourceChanged = sourceChanges(snap.source, source, snap.sourceGitDir);
		if (sourceChanged.length) return { ok: false, reason: "source git config or hooks changed", paths: sourceChanged };
		checkLinkTargets(snap.sourceGitDir, source);
	} catch (e) {
		return { ok: false, reason: `metadata check failed: ${(e as Error).message.split("\n")[0]}` };
	}
	let work: Tree;
	const caseDirs = new Set<string>();
	try {
		work = walkTree(snap.cloneDir, { skip: [".git"], caseDirs });
		checkWorkNames(work);
	} catch (e) {
		return { ok: false, reason: `work tree check failed: ${(e as Error).message.split("\n")[0]}` };
	}
	const links = [...work].filter(([p, e]) => e.type === "link" && !same(snap.work.get(p), e)).map(([p]) => p);
	if (links.length) return { ok: false, reason: "link created or changed", paths: links.sort() };
	try {
		checkLinkTargets(snap.cloneDir, work);
		if (!opts.scope) canonicalFiles(snap, work, caseDirs, files);
	} catch (e) {
		return { ok: false, reason: (e as Error).message };
	}
	const changed = new Set(diffTrees(snap.work, work, true));
	// The caller sets this attestation only for an index of known host provenance.
	const exempt = (p: string): boolean =>
		!opts.scope && opts.allowNewCodegraph === true && !snap.hadCodegraph && work.get(".codegraph")?.type === "dir" && codegraphPath(p);
	// The file snapshot already shows most out-of-scope writes: stop before any git runs on such a tree.
	const denied = opts.scope?.denied ?? ((p: string) => !exempt(p) && !pathAllowed(p, files, false));
	const reason = opts.scope ? "changes in excluded paths" : "changes outside files";
	const early = [...changed].filter(denied).sort();
	if (early.length) return { ok: false, reason, paths: early };
	const ignored = opts.scope ? new Set<string>() : undefined;
	try {
		const head = stripEol(await runGit(snap.cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"]));
		if (head !== snap.baseOid) return { ok: false, reason: "base changed", paths: [head] };
		for (const p of await gitChangePaths(snap.cloneDir, snap.baseOid, runGit, ignored)) if (!snap.gitPaths.has(p)) changed.add(p);
	} catch (e) {
		return { ok: false, reason: `git check failed: ${(e as Error).name}` };
	}
	const disposable: string[] = [];
	for (const p of [...changed]) {
		if (exempt(p)) {
			changed.delete(p);
			disposable.push(p);
		}
	}
	const outside = [...changed].filter(denied).sort();
	if (outside.length) return { ok: false, reason, paths: outside };
	if (ignored?.size) {
		const paths = [...changed].filter(p => {
			for (let dir = p; dir !== "."; dir = path.posix.dirname(dir)) if (ignored.has(dir)) return true;
			return false;
		});
		if (paths.length) return { ok: false, reason: "ignored path changed", paths: paths.sort() };
	}
	const result = { ok: true as const, changed: [...changed].sort(), disposable: disposable.sort() };
	checkedWork.set(snap, { result, work, paths: [...result.changed] });
	return result;
}

// ---------------------------------------------------------------- Step 4: adoption (W4b)

/** The work tree a passed check saw, per snapshot: adoption commits exactly this, never a later state. */
const checkedWork = new WeakMap<AgySnapshot, { result: CheckResult & { ok: true }; work: Tree; paths: string[] }>();

/** Copy first, then verify the private copy against the check. Git's path filters must see exactly these bytes. */
async function copyCheckedFile(abs: string, dest: string, was: Entry | undefined): Promise<void> {
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st && !was) return undefined;
	if (st && was?.type === "dir" && st.isDirectory() && st.mode === was.mode) return undefined;
	if (!st?.isFile() || st.nlink !== 1 || was?.type !== "file" || was.size !== st.size || was.mode !== st.mode) throw new Error("entry changed");
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(abs, dest, fs.constants.COPYFILE_EXCL);
	const digest = createHash("sha256");
	for await (const chunk of fs.createReadStream(dest)) digest.update(chunk);
	if (digest.digest("hex") !== was.hash) throw new Error("content changed");
}

export type ReviewApplyResult = { ok: true; paths: string[] } | { ok: false; reason: string; paths?: string[] };
export const APPLY_LOCK_BUSY = "apply lock busy";
export interface ReviewApplyOptions {
	top: string; startTree: string; root?: string; runGit?: RunGit;
	fingerprint?: (top: string) => Promise<string>;
	beforeApply?: () => void | Promise<void>;
	beforeWrite?: (rel: string, index: number) => void | Promise<void>;
}

/** Install primary-stream bytes only; copying a file here could carry Windows alternate streams. */
function replaceReviewFile(from: string, dest: string, mode: number): void {
	const tmp = path.join(path.dirname(dest), `.xiegent-review-${randomUUID()}`);
	const fd = fs.openSync(tmp, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, fs.readFileSync(from));
			fs.fchmodSync(fd, mode & 0o777);
		} finally { fs.closeSync(fd); }
		fs.renameSync(tmp, dest);
	} finally { fs.rmSync(tmp, { force: true }); }
}

/** Apply only the exact check's files, without changing the live index, branch or commits. */
export async function applyAgyReviewChanges(snap: AgySnapshot, check: CheckResult, opts: ReviewApplyOptions): Promise<ReviewApplyResult> {
	const seen = checkedWork.get(snap);
	if (!check.ok) return check;
	if (!seen || seen.result !== check) return { ok: false, reason: "not checked" };
	const top = opts.top, run = opts.runGit ?? runControlledGit;
	const fingerprint = opts.fingerprint ?? ((cwd: string) => computeTreeFingerprint(cwd, undefined, { quiet: true }));
	const key = (p: string) => createHash("sha256").update(p).digest("hex").slice(0, 16);
	const lockId = { root: path.resolve(opts.root ?? defaultRoot()), repoId: key(snap.sourceGitDir), taskId: `apply-${key(top)}` };
	const lock = await acquireCloneLock(lockId);
	if (!lock.ok) {
		if (lock.reason !== "busy") return { ok: false, reason: `apply lock failed: ${lock.reason}` };
		// A crash leaves the lock behind and nothing may steal it, so the report names the file (agyReviewFixReport).
		return { ok: false, reason: APPLY_LOCK_BUSY, paths: [cloneLockFile(lockId.root, lockId.repoId, lockId.taskId)] };
	}
	const dirs = new Map<string, string | undefined>(), createdDirs: string[] = [];
	const stat = (p: string) => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
	type Stat = ReturnType<typeof stat>;
	const plans: { rel: string; dest: string; was: Stat; after?: string; mode: number; copy: string; backup: string }[] = [];
	const done: { plan: typeof plans[number]; installed: Stat }[] = [];
	const stampEqual = (a: Stat, b: Stat) => a === undefined ? b === undefined : b?.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
	const literal = (p: string) => {
		if (fs.realpathSync.native(p).toLowerCase() !== p.toLowerCase()) throw new Error("path alias");
	};
	const ancestors = (dest: string, stage: "plan" | "write" | "verify") => {
		let dir = top;
		for (const part of ["", ...path.relative(top, path.dirname(dest)).split(path.sep).filter(Boolean)]) {
			dir = path.join(dir, part);
			let st = stat(dir);
			if (st && !st.isDirectory()) throw new Error("ancestor is a link");
			if (st) literal(dir);
			const id = st && `${st.dev}:${st.ino}`;
			if (!dirs.has(dir) && stage === "plan") dirs.set(dir, id);
			if (dirs.get(dir) !== id || (!st && dir === top)) throw new Error("live file changed during apply");
			if (!st && stage !== "plan") {
				if (stage !== "write") throw new Error("live file changed during apply");
				// Record the folder before any check can throw, so a failed check still rolls it back or reports it.
				fs.mkdirSync(dir); createdDirs.push(dir); st = stat(dir);
				if (!st?.isDirectory()) throw new Error("ancestor is a link");
				literal(dir); dirs.set(dir, `${st.dev}:${st.ino}`);
			}
		}
	};
	let tmp: string | undefined;
	try {
		if (!OID.test(opts.startTree) || await fingerprint(top) !== opts.startTree) return { ok: false, reason: "review tree changed" };
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-review-"));
		for (const rel of seen.paths) {
			const old = snap.work.get(rel), now = seen.work.get(rel);
			if ((old && now && old.type !== now.type) || [old, now].some(e => e && e.type !== "file" && e.type !== "dir")) return { ok: false, reason: "file/directory type change", paths: [rel] };
			if (old?.type !== "file" && now?.type !== "file") continue;
			const dest = path.join(top, rel);
			ancestors(dest, "plan");
			const was = stat(dest);
			if (was && !was.isSymbolicLink()) literal(dest);
			if (old ? !was?.isFile() || was.nlink !== 1n : was !== undefined) return { ok: false, reason: "live file changed during apply", paths: [rel] };
			const copy = path.join(tmp, `new-${plans.length}`), backup = path.join(tmp, `old-${plans.length}`);
			try {
				await copyCheckedFile(path.join(snap.cloneDir, rel), copy, now);
				if (was) fs.copyFileSync(dest, backup, fs.constants.COPYFILE_EXCL);
			} catch { return { ok: false, reason: "work tree changed after the check", paths: [rel] }; }
			plans.push({ rel, dest, was, after: now?.hash, mode: was ? Number(was.mode) : (now?.mode ?? 0) & 0o111 ? 0o755 : 0o644, copy, backup });
		}
		await opts.beforeApply?.();
		for (const [i, plan] of plans.entries()) {
			await opts.beforeWrite?.(plan.rel, i);
			ancestors(plan.dest, "write");
			if (!stampEqual(plan.was, stat(plan.dest))) throw new Error("live file changed during apply");
			if (plan.after) replaceReviewFile(plan.copy, plan.dest, plan.mode);
			else fs.unlinkSync(plan.dest);
			done.push({ plan, installed: stat(plan.dest) });
			if (plan.after) literal(plan.dest);
		}
		for (const {plan, installed} of done) {
			ancestors(plan.dest, "verify");
			if (!stampEqual(installed, stat(plan.dest)) || (plan.after && entryOf(plan.dest, fs.lstatSync(plan.dest)).hash !== plan.after)) throw new Error("live file changed during apply");
		}
		const paths = plans.map(p => p.rel);
		if (paths.length) {
			const tree = await fingerprint(top);
			if (!OID.test(tree)) throw new Error("change not visible to the tree fingerprint");
			const visible = new Set(nameList(await run(top, ["ls-tree", "-r", "--name-only", "-z", tree])));
			const diff = new Set(nameList(await run(top, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", opts.startTree, tree])));
			if (diff.size !== paths.length || plans.some(p => !diff.has(p.rel) || visible.has(p.rel) !== !!p.after)) throw new Error("change not visible to the tree fingerprint");
		}
		return { ok: true, paths };
	} catch (err) {
		const unrestored: string[] = [];
		for (const {plan, installed} of done.reverse()) {
			try {
				ancestors(plan.dest, "verify");
				if (!stampEqual(installed, stat(plan.dest))) throw new Error();
				if (installed) literal(plan.dest);
				if (plan.was) replaceReviewFile(plan.backup, plan.dest, plan.mode);
				else fs.unlinkSync(plan.dest);
			} catch { unrestored.push(plan.rel); }
		}
		for (const dir of createdDirs.reverse()) {
			try { ancestors(path.join(dir, "_"), "verify"); fs.rmdirSync(dir); }
			catch { unrestored.push(toRel(top, dir)); }
		}
		return unrestored.length ? { ok: false, reason: "rollback incomplete", paths: unrestored } : { ok: false, reason: (err as Error).message };
	} finally {
		try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); } finally { lock.release(); }
	}
}

export type AdoptResult =
	| { ok: true; changed: false }
	| { ok: true; changed: true; ref: string; oid: string; paths: string[] }
	| { ok: false; reason: string; paths?: string[] };

/** A task id usable as the last segment of `refs/xiegent/agy/<id>` (git check-ref-format, plus no leading `-`). */
export function validAgyTaskId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..") && !id.endsWith(".") && !/\.lock$/i.test(id);
}

export const ADOPT_IDENTITY = ["-c", "user.name=xiegent", "-c", "user.email=xiegent@localhost", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];

/**
 * Step 4: after a passed checkAfterAgy on the same snapshot, the host commits exactly the checked changes on the pinned
 * base inside the clone and fetches that commit into the source as `refs/xiegent/agy/<taskId>` (never a live branch;
 * an existing ref only fast-forwards). Refuses when the check failed or was not this snapshot's, when the clone's git
 * metadata or any checked path changed since the check, or when the commit is not exactly base + the checked paths with
 * the work tree's content. Every git runs through `runGit` (controlled: no hooks, no parent GIT_*, no global config).
 */
export async function adoptAgyChanges(
	snap: AgySnapshot,
	check: CheckResult,
	opts: { taskId: string; message?: string; runGit?: RunGit },
): Promise<AdoptResult> {
	const runGit = opts.runGit ?? runControlledGit;
	if (!check.ok) return { ok: false, reason: `check failed: ${check.reason}`, ...(check.paths ? { paths: check.paths } : {}) };
	if (!validAgyTaskId(opts.taskId)) return { ok: false, reason: "invalid task id" };
	const seen = checkedWork.get(snap);
	if (!seen || seen.result !== check) return { ok: false, reason: "not checked: run checkAfterAgy on this snapshot first" };
	const paths = seen.paths.slice();
	const blobs = new Map<string, string | undefined>();
	if (paths.length === 0) return { ok: true, changed: false };
	const ref = `refs/xiegent/agy/${opts.taskId}`;
	let specDir: string | undefined;
	try {
		specDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-agy-adopt-"));
		const verified = path.join(specDir, "work");
		fs.mkdirSync(verified);
		// Host file API before any git: verify changed files and preserve their inherited attribute rules.
		for (const [i, dir] of [snap.cloneDir, snap.gitDir].entries()) {
			if (realDir(dir, "snapshot root") !== dir || identity(dir) !== snap.roots[i]) return { ok: false, reason: "snapshot root changed", paths: [dir] };
		}
		const gitNow = diffTrees(snap.git, walkTree(snap.gitDir));
		if (gitNow.length) return { ok: false, reason: "git metadata changed after the check", paths: gitNow.map((p) => `.git/${p}`) };
		const inputs = new Set(paths);
		const ancestors = new Set<string>();
		for (const p of paths) {
			for (let dir = path.posix.dirname(p); !ancestors.has(dir); dir = path.posix.dirname(dir)) ancestors.add(dir);
		}
		for (const [p, entry] of seen.work) {
			if (entry.type === "file" && path.posix.basename(p).toLowerCase() === ".gitattributes" && ancestors.has(path.posix.dirname(p))) inputs.add(p);
		}
		for (const p of inputs) {
			try {
				await copyCheckedFile(path.join(snap.cloneDir, p), path.join(verified, p), seen.work.get(p));
			} catch {
				return { ok: false, reason: "work tree changed after the check", paths: [p] };
			}
		}
		const specFile = path.join(specDir, "paths");
		fs.writeFileSync(specFile, paths.map((p) => `${p}\0`).join(""));
		let oid: string;
		try {
			await runGit(snap.cloneDir, ["read-tree", snap.baseOid]);
			// hash-object applies each named file's attributes, just as add does; only private, verified inputs are read.
			// Batch names to stay below Windows' command-line limit even after quoting.
			let batch: string[] = [], chars = 0;
			const flush = async (): Promise<void> => {
				if (!batch.length) return;
				const hashes = stripEol(await runGit(verified, [`--git-dir=${snap.gitDir}`, `--work-tree=${verified}`, "hash-object", "--", ...batch])).split(/\r?\n/);
				if (hashes.length !== batch.length || hashes.some((h) => !OID.test(h))) throw new Error("unreadable blob OIDs");
				batch.forEach((p, i) => blobs.set(p, hashes[i]));
				batch = []; chars = 0;
			};
			for (const p of paths) {
				if (seen.work.get(p)?.type !== "file") { blobs.set(p, undefined); continue; }
				if (chars + p.length + 1 > 8192) await flush();
				batch.push(p); chars += p.length + 1;
			}
			await flush();
			await runGit(snap.cloneDir, ["--literal-pathspecs", "add", "-f", "-A", `--pathspec-from-file=${specFile}`, "--pathspec-file-nul"]);
			// Compare immutable tree entries, not a filtered work-tree diff (eol, ident and encodings can change bytes).
			const tree = stripEol(await runGit(snap.cloneDir, ["write-tree"]));
			if (!OID.test(tree)) return { ok: false, reason: "unreadable tree OID" };
			const raw = await runGit(snap.cloneDir, ["diff-tree", "-r", "--raw", "--no-abbrev", "-z", "--no-renames", "--ignore-submodules=none", snap.baseOid, tree, "--"]);
			const fields = raw.split("\0");
			if (fields.pop() !== "" || fields.length !== 2 * paths.length) return { ok: false, reason: "commit paths differ from the checked changes" };
			for (let i = 0; i < fields.length; i += 2) {
				const m = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) [ADMT]$/.exec(fields[i]), p = gitPath(fields[i + 1]);
				if (!m || !blobs.has(p)) return { ok: false, reason: "unexpected tree entry", paths: [p] };
				const blob = blobs.get(p), entry = seen.work.get(p);
				// Windows does not expose Git's executable bit: preserve the base mode of existing regular files.
				const executable = process.platform === "win32" ? m[1] === "100755" : !!((entry?.mode ?? 0) & 0o100);
				const mode = blob ? (executable ? "100755" : "100644") : "000000";
				if (m[2] !== mode || m[3] !== (blob ?? "0".repeat(snap.baseOid.length))) return { ok: false, reason: "commit content differs from the checked work tree", paths: [p] };
				blobs.delete(p);
			}
			await runGit(snap.cloneDir, [...ADOPT_IDENTITY, "commit", "-q", "--no-verify", "-m", opts.message?.trim() || `agy: ${opts.taskId}`]);
			oid = stripEol(await runGit(snap.cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"]));
			if (!OID.test(oid)) return { ok: false, reason: "unreadable commit OID" };
			if (stripEol(await runGit(snap.cloneDir, ["rev-list", "--parents", "-n", "1", oid])) !== `${oid} ${snap.baseOid}`) {
				return { ok: false, reason: "commit parent is not the pinned base" };
			}
			if (stripEol(await runGit(snap.cloneDir, ["rev-parse", "--verify", `${oid}^{tree}`])) !== tree) return { ok: false, reason: "commit tree differs from the checked tree" };
		} catch (e) {
			return { ok: false, reason: `commit failed: ${(e as Error).message.split("\n")[0]}` };
		}
		try {
			const sourceDir = snap.sourceGitDir;
			if (realDir(sourceDir, "source git directory") !== sourceDir || identity(sourceDir) !== snap.roots[2]) return { ok: false, reason: "source git directory changed" };
			for (const [p, prior] of snap.sourcePointers) {
				const now = pointer(p);
				if ((prior || now) && !same(prior, now)) return { ok: false, reason: "source git directory pointer changed", paths: [p] };
			}
			const surface = sourceSurface(sourceDir), drift = sourceChanges(snap.source, surface, sourceDir);
			if (drift.length) return { ok: false, reason: "source git config or hooks changed", paths: drift };
			checkLinkTargets(sourceDir, surface);
			// Fetch advertised HEAD, but verify it before publishing. Never dereference a task ref into a live branch.
			const incoming = `refs/xiegent/incoming/${randomUUID()}`;
			await runGit(sourceDir, ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", "--no-prune", "--refmap=", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "--", snap.cloneDir, `HEAD:${incoming}`]);
			let fetched: string;
			try {
				fetched = stripEol(await runGit(sourceDir, ["rev-parse", "--verify", incoming]));
			} finally {
				await runGit(sourceDir, ["update-ref", "--no-deref", "-d", incoming]);
			}
			if (fetched !== oid) return { ok: false, reason: "fetch did not return the checked commit" };
			const old = stripEol(await runGit(sourceDir, ["for-each-ref", "--format=%(objectname)", ref]));
			if (old && old !== snap.baseOid) return { ok: false, reason: "fetch refused: task ref is not the pinned base" };
			await runGit(sourceDir, ["update-ref", "--no-deref", ref, oid, old || "0".repeat(oid.length)]);
		} catch (e) {
			return { ok: false, reason: `fetch into the source refused: ${(e as Error).message.split("\n").find((l) => /rejected|fatal|error/i.test(l)) ?? (e as Error).name}` };
		}
		return { ok: true, changed: true, ref, oid, paths };
	} catch (e) {
		return { ok: false, reason: `adoption check failed: ${(e as Error).message.split("\n")[0]}` };
	} finally {
		try {
			if (specDir) fs.rmSync(specDir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
}

const AGY_REPORT_MAX_PATHS = 20;
const AGY_REPORT_MAX_PATH_CHARS = 200;

/** Paths for a report line: first 20, each cut to 200 chars before JSON escaping, then `외 N개` for the rest. */
export function reportPaths(paths: string[]): string {
	const cut = (p: string): string => {
		if (p.length <= AGY_REPORT_MAX_PATH_CHARS) return p;
		let end = 0, count = 0;
		for (const char of p) {
			if (count === AGY_REPORT_MAX_PATH_CHARS) return `${p.slice(0, end)}…`;
			end += char.length;
			count++;
		}
		return p;
	};
	const shown = paths.slice(0, AGY_REPORT_MAX_PATHS).map((p) => JSON.stringify(cut(p))).join(", ");
	return paths.length > AGY_REPORT_MAX_PATHS ? `${shown} and ${paths.length - AGY_REPORT_MAX_PATHS} more` : shown;
}

/** The lines the task result reports for an adoption (Korean, like the other task report lines). */
export function agyAdoptionReport(r: AdoptResult, cleanupCommand?: string): string {
	const lines: string[] = [];
	if (!r.ok) {
		lines.push(`agy adopted 0 changes: ${r.reason}`);
		if (r.paths?.length) lines.push(`Related paths: ${reportPaths(r.paths)}`);
	} else if (!r.changed) {
		lines.push("no agy changes: no commit to adopt.");
	} else {
		lines.push(`agy adopted changes: ${r.ref} = ${r.oid}`);
		lines.push(`Changed files: ${reportPaths(r.paths)}`);
		lines.push("The live branch is unchanged. The lead reviews and merges this ref.");
	}
	if (cleanupCommand) lines.push(`Clone cleanup: ${cleanupCommand}`);
	return lines.join("\n");
}
