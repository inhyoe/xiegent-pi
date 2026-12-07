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

async function gitChangePaths(dir: string, base: string, run: RunGit): Promise<Set<string>> {
	const status = await run(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=all", "--no-renames"]);
	const paths = new Set(statusPaths(status));
	const diff = await run(dir, ["diff", "--name-only", "-z", "--ignore-submodules=all", "--no-ext-diff", "--no-textconv", "--no-renames", base, "--"]);
	for (const p of nameList(diff)) paths.add(p);
	return paths;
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
		canonicalFiles(snap, work, caseDirs, files);
	} catch (e) {
		return { ok: false, reason: (e as Error).message };
	}
	const changed = new Set(diffTrees(snap.work, work, true));
	// The caller sets this attestation only for an index of known host provenance.
	const exempt = (p: string): boolean =>
		opts.allowNewCodegraph === true && !snap.hadCodegraph && work.get(".codegraph")?.type === "dir" && codegraphPath(p);
	// The file snapshot already shows most out-of-scope writes: stop before any git runs on such a tree.
	const early = [...changed].filter((p) => !exempt(p) && !pathAllowed(p, files, false)).sort();
	if (early.length) return { ok: false, reason: "changes outside files", paths: early };
	try {
		const head = stripEol(await runGit(snap.cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"]));
		if (head !== snap.baseOid) return { ok: false, reason: "base changed", paths: [head] };
		for (const p of await gitChangePaths(snap.cloneDir, snap.baseOid, runGit)) if (!snap.gitPaths.has(p)) changed.add(p);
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
	const outside = [...changed].filter((p) => !pathAllowed(p, files, false)).sort();
	if (outside.length) return { ok: false, reason: "changes outside files", paths: outside };
	const result = { ok: true as const, changed: [...changed].sort(), disposable: disposable.sort() };
	checkedWork.set(snap, { result, work });
	return result;
}

// ---------------------------------------------------------------- Step 4: adoption (W4b)

/** The work tree a passed check saw, per snapshot: adoption commits exactly this, never a later state. */
const checkedWork = new WeakMap<AgySnapshot, { result: CheckResult & { ok: true }; work: Tree }>();

export type AdoptResult =
	| { ok: true; changed: false }
	| { ok: true; changed: true; ref: string; oid: string; paths: string[] }
	| { ok: false; reason: string; paths?: string[] };

/** A task id usable as the last segment of `refs/xiegent/agy/<id>` (git check-ref-format, plus no leading `-`). */
export function validAgyTaskId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..") && !id.endsWith(".") && !/\.lock$/i.test(id);
}

const ADOPT_IDENTITY = ["-c", "user.name=xiegent", "-c", "user.email=xiegent@localhost", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];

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
	const paths = check.changed;
	if (paths.length === 0) return { ok: true, changed: false };
	// Host file API before any git: the clone's metadata and every checked path are as the check left them.
	try {
		const gitNow = diffTrees(snap.git, walkTree(snap.gitDir));
		if (gitNow.length) return { ok: false, reason: "git metadata changed after the check", paths: gitNow.map((p) => `.git/${p}`) };
		const moved = paths.filter((p) => {
			const abs = path.join(snap.cloneDir, ...p.split("/"));
			const st = fs.lstatSync(abs, { throwIfNoEntry: false });
			const was = seen.work.get(p);
			if (!st) return was !== undefined;
			try {
				return !same(was, entryOf(abs, st));
			} catch {
				return true;
			}
		});
		if (moved.length) return { ok: false, reason: "work tree changed after the check", paths: moved };
	} catch (e) {
		return { ok: false, reason: `adoption check failed: ${(e as Error).message.split("\n")[0]}` };
	}
	const ref = `refs/xiegent/agy/${opts.taskId}`;
	const specDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-agy-adopt-"));
	try {
		const specFile = path.join(specDir, "paths");
		fs.writeFileSync(specFile, paths.map((p) => `${p}\0`).join(""));
		let oid: string;
		try {
			await runGit(snap.cloneDir, ["read-tree", snap.baseOid]);
			await runGit(snap.cloneDir, ["--literal-pathspecs", "add", "-f", "-A", `--pathspec-from-file=${specFile}`, "--pathspec-file-nul"]);
			await runGit(snap.cloneDir, [...ADOPT_IDENTITY, "commit", "-q", "--no-verify", "-m", opts.message?.trim() || `agy: ${opts.taskId}`]);
			oid = stripEol(await runGit(snap.cloneDir, ["rev-parse", "--verify", "HEAD^{commit}"]));
			if (!OID.test(oid)) return { ok: false, reason: "unreadable commit OID" };
			if (stripEol(await runGit(snap.cloneDir, ["rev-list", "--parents", "-n", "1", oid])) !== `${oid} ${snap.baseOid}`) {
				return { ok: false, reason: "commit parent is not the pinned base" };
			}
			const inCommit = nameList(await runGit(snap.cloneDir, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", snap.baseOid, oid, "--"])).sort();
			if (inCommit.join("\0") !== paths.join("\0")) return { ok: false, reason: "commit paths differ from the checked changes", paths: inCommit };
			const stale = nameList(await runGit(snap.cloneDir, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", oid, "--"]));
			if (stale.length) return { ok: false, reason: "commit content differs from the checked work tree", paths: stale };
		} catch (e) {
			return { ok: false, reason: `commit failed: ${(e as Error).message.split("\n")[0]}` };
		}
		try {
			// HEAD, not the bare OID: a server may refuse an unadvertised want. Without `+` an existing ref only fast-forwards.
			await runGit(snap.sourceGitDir, ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", snap.cloneDir, `HEAD:${ref}`]);
		} catch (e) {
			return { ok: false, reason: `fetch into the source refused: ${(e as Error).message.split("\n").find((l) => /rejected|fatal|error/i.test(l)) ?? (e as Error).name}` };
		}
		const fetched = stripEol(await runGit(snap.sourceGitDir, ["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => ""));
		if (fetched !== oid) return { ok: false, reason: "the source ref does not hold the adopted commit", paths: [ref] };
		return { ok: true, changed: true, ref, oid, paths };
	} finally {
		try {
			fs.rmSync(specDir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
}

/** The lines the task result reports for an adoption (Korean, like the other task report lines). */
export function agyAdoptionReport(r: AdoptResult, cleanupCommand?: string): string {
	const lines: string[] = [];
	if (!r.ok) {
		lines.push(`agy 변경 인수 0건: ${r.reason}`);
		if (r.paths?.length) lines.push(`관련 경로: ${r.paths.join(", ")}`);
	} else if (!r.changed) {
		lines.push("agy 변경 없음: 인수할 커밋이 없다.");
	} else {
		lines.push(`agy 변경 인수: ${r.ref} = ${r.oid}`);
		lines.push(`변경 파일: ${r.paths.join(", ")}`);
		lines.push("라이브 브랜치는 그대로다. 리드가 이 ref를 검토해 병합한다.");
	}
	if (cleanupCommand) lines.push(`격리 사본 정리: ${cleanupCommand}`);
	return lines.join("\n");
}
