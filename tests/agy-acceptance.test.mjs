// W4a (balanced spec 2026-12-06, Requirement 2 steps 1-3, Scenarios 2-2 and 2-3): the host's snapshot before an agy write
// child and its checks after, on a real git repository and a `--no-local` clone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { adoptAgyChanges, agyAdoptionReport, checkAfterAgy, normalizeFilesEntry, pathAllowed, runControlledGit, snapshotForAgy } from "../extensions/xiegent-task/agy-acceptance.ts";
import { tmpDir } from "./tmp.mjs";

const git = (cwd, ...a) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A source repository (src/a.ts, src/b.ts, README.md, .gitignore with *.log) and its --no-local clone. */
function setup() {
	const root = tmpDir("xg-agy-accept-");
	const source = path.join(root, "source");
	fs.mkdirSync(path.join(source, "src"), { recursive: true });
	fs.writeFileSync(path.join(source, "src", "a.ts"), "export const a = 1;\n");
	fs.writeFileSync(path.join(source, "src", "b.ts"), "export const b = 1;\n");
	fs.writeFileSync(path.join(source, "README.md"), "readme\n");
	fs.writeFileSync(path.join(source, ".gitignore"), "*.log\n");
	git(source, "init", "-q");
	git(source, "add", ".");
	git(source, "commit", "-q", "-m", "base");
	const clone = path.join(root, "clone");
	git(root, "clone", "-q", "--no-local", source, clone);
	return { root, source, clone };
}

const snap = (s, extra = {}) => snapshotForAgy({ cloneDir: s.clone, sourceRepo: s.source, ...extra });
const write = (dir, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};

test("2-1 base: an edit of an allowed file passes and is the only change; nothing changed is an empty pass", async () => {
	const s = setup();
	const before = await snap(s);
	assert.match(before.baseOid, /^[0-9a-f]{40}$/);
	assert.deepEqual(await checkAfterAgy(before, { files: ["src/a.ts"] }), { ok: true, changed: [], disposable: [] });
	write(s.clone, "src/a.ts", "export const a = 2;\n");
	assert.deepEqual(await checkAfterAgy(before, { files: ["src/a.ts"] }), { ok: true, changed: ["src/a.ts"], disposable: [] });
});

test("2-2 outside files: a tracked file, a new untracked file and a new ignored file outside `files` all stop the acceptance", async () => {
	for (const [rel, text] of [["src/b.ts", "x"], ["new.ts", "x"], ["debug.log", "x"]]) {
		const s = setup();
		const before = await snap(s);
		write(s.clone, "src/a.ts", "export const a = 2;\n");
		write(s.clone, rel, text);
		const r = await checkAfterAgy(before, { files: ["src/a.ts"] });
		assert.equal(r.ok, false, rel);
		assert.equal(r.reason, "changes outside files", rel);
		assert.deepEqual(r.paths, [rel], rel);
	}
});

test("2-2 a deleted file and both sides of a rename must be in `files`", async () => {
	const s = setup();
	const before = await snap(s);
	fs.renameSync(path.join(s.clone, "src", "a.ts"), path.join(s.clone, "src", "c.ts"));
	const only = await checkAfterAgy(before, { files: ["src/a.ts"] });
	assert.equal(only.ok, false);
	assert.deepEqual(only.paths, ["src/c.ts"]);
	const both = await checkAfterAgy(before, { files: ["src/a.ts", "src/c.ts"] });
	assert.deepEqual(both, { ok: true, changed: ["src/a.ts", "src/c.ts"], disposable: [] });
});

test("2-2 git metadata: a changed hook, config or index stops the acceptance before any git runs", async () => {
	for (const [rel, text] of [["hooks/pre-commit", "#!/bin/sh\necho owned\n"], ["config", "[core]\n\thooksPath = /tmp/x\n"], ["index", "garbage"]]) {
		const s = setup();
		const before = await snap(s);
		write(path.join(s.clone, ".git"), rel, text);
		let gitCalls = 0;
		const r = await checkAfterAgy(before, { files: ["src/a.ts"], runGit: async () => (gitCalls++, "") });
		assert.equal(r.ok, false, rel);
		assert.equal(r.reason, "git metadata changed", rel);
		assert.deepEqual(r.paths, [`.git/${rel}`], rel);
		assert.equal(gitCalls, 0, `${rel}: no git runs on changed metadata`);
	}
});

test("2-2 the source's config or hooks changing stops it; a concurrent commit in the source does not", async () => {
	const s = setup();
	const before = await snap(s);
	write(s.source, "src/a.ts", "export const a = 9;\n");
	git(s.source, "commit", "-q", "-am", "concurrent work elsewhere");
	write(s.clone, "src/a.ts", "export const a = 2;\n");
	assert.equal((await checkAfterAgy(before, { files: ["src/a.ts"] })).ok, true, "refs and objects of the source may move");
	write(path.join(s.source, ".git"), "hooks/post-checkout", "#!/bin/sh\n");
	const r = await checkAfterAgy(before, { files: ["src/a.ts"] });
	assert.equal(r.reason, "source git config or hooks changed");
	assert.deepEqual(r.paths, ["hooks/post-checkout"]);
});

test("2-2 skip-worktree: a changed file git is told to ignore is still seen by the file snapshot", async () => {
	const s = setup();
	git(s.clone, "update-index", "--skip-worktree", "src/b.ts");
	const before = await snap(s);
	write(s.clone, "src/b.ts", "export const b = 99;\n");
	assert.equal(git(s.clone, "--no-optional-locks", "status", "--porcelain").trim(), "", "control: git itself reports nothing");
	const r = await checkAfterAgy(before, { files: ["src/a.ts"] });
	assert.equal(r.ok, false);
	assert.deepEqual(r.paths, ["src/b.ts"]);
});

test("2-2 a git that fails, times out or prints garbage is a check failure, never an empty diff", async () => {
	const s = setup();
	const before = await snap(s);
	const real = (await import("../extensions/xiegent-task/agy-acceptance.ts")).runControlledGit;
	const cases = {
		throws: async () => {
			throw Object.assign(new Error("killed"), { name: "TimeoutError" });
		},
		garbage: async (cwd, args) => (args[0] === "status" ? "not nul terminated" : real(cwd, args)),
		badXY: async (cwd, args) => (args[0] === "status" ? "ZZ src/a.ts\0" : real(cwd, args)),
		badSegment: async (cwd, args) => (args[0] === "diff" ? "src/../a.ts\0" : real(cwd, args)),
		emptyName: async (cwd, args) => (args[0] === "diff" ? "\0" : real(cwd, args)),
		otherHead: async (cwd, args) => (args[0] === "rev-parse" ? "0".repeat(40) : real(cwd, args)),
	};
	for (const [name, runGit] of Object.entries(cases)) {
		const r = await checkAfterAgy(before, { files: ["src/a.ts"], runGit });
		assert.equal(r.ok, false, name);
		assert.match(r.reason, name === "otherHead" ? /^base changed$/ : /^git check failed: /, name);
	}
});

test("2-3 a new link in the work tree stops it; a new .codegraph/ is disposable only when allowed and new", async () => {
	const s = setup();
	const before = await snap(s);
	fs.symlinkSync(s.root, path.join(s.clone, "escape"), process.platform === "win32" ? "junction" : "dir");
	const r = await checkAfterAgy(before, { files: ["src/a.ts", "escape"] });
	assert.equal(r.reason, "link created or changed");
	assert.deepEqual(r.paths, ["escape"]);

	const c = setup();
	const cb = await snap(c);
	write(c.clone, ".codegraph/index.db", "x");
	write(c.clone, "src/a.ts", "export const a = 2;\n");
	assert.deepEqual(await checkAfterAgy(cb, { files: ["src/a.ts"], allowNewCodegraph: true }), { ok: true, changed: ["src/a.ts"], disposable: [".codegraph/index.db"] });
	assert.equal((await checkAfterAgy(cb, { files: ["src/a.ts"] })).reason, "changes outside files", "not allowed: counted");

	const t = setup();
	write(t.source, ".codegraph/index.db", "tracked");
	git(t.source, "add", ".");
	git(t.source, "commit", "-q", "-m", "tracked index");
	git(t.clone, "pull", "-q");
	const tb = await snap(t);
	write(t.clone, ".codegraph/index.db", "changed");
	const tr = await checkAfterAgy(tb, { files: ["src/a.ts"], allowNewCodegraph: true });
	assert.equal(tr.reason, "changes outside files", "an existing (tracked) index is never exempt");
	git(t.clone, "update-index", "--skip-worktree", ".codegraph/index.db");
	fs.rmSync(path.join(t.clone, ".codegraph"), { recursive: true });
	const sparse = await snap(t);
	write(t.clone, ".codegraph/index.db", "new content in a tracked path");
	assert.deepEqual((await checkAfterAgy(sparse, { files: ["src/a.ts"], allowNewCodegraph: true })).paths, [".codegraph/index.db"]);
});

test("paths: whole segments only, folder entries end with /, invalid entries are refused, case folds only where the file system does", async () => {
	assert.deepEqual(normalizeFilesEntry("src/a.ts"), { path: "src/a.ts", dir: false });
	assert.deepEqual(normalizeFilesEntry("src/"), { path: "src", dir: true });
	assert.deepEqual(normalizeFilesEntry("src\\a.ts", "win32"), { path: "src/a.ts", dir: false });
	assert.deepEqual(normalizeFilesEntry("src\\a.ts", "linux"), { path: "src\\a.ts", dir: false }, "a backslash is a name character on Linux");
	for (const bad of ["", "/abs", "C:/x", "c:x", "a/../b", "./a", "a//b", "..", "a\0b", 5, null]) assert.equal(normalizeFilesEntry(bad, "win32"), undefined, String(bad));
	const files = [{ path: "src/a.ts", dir: false }, { path: "lib", dir: true }];
	assert.equal(pathAllowed("src/a.ts", files, false), true);
	assert.equal(pathAllowed("src/a.ts.bak", files, false), false, "a prefix of another file name is not the file");
	assert.equal(pathAllowed("lib/x/y.ts", files, false), true);
	assert.equal(pathAllowed("library.ts", files, false), false, "a folder entry matches by whole segment");
	assert.equal(pathAllowed("SRC/A.ts", files, false), false);
	assert.equal(pathAllowed("SRC/A.ts", files, true), true);
	assert.equal(pathAllowed("src/a.ts\nx", files, false), false);

	const s = setup();
	const before = await snap(s);
	write(s.clone, "src/a.ts", "export const a = 2;\n");
	assert.equal((await checkAfterAgy(before, { files: ["../source/src/a.ts"] })).reason, "invalid files entry");
	assert.equal((await checkAfterAgy(before, { files: [] })).reason, "no files");
	if (process.platform === "linux") assert.equal(before.foldCase, false, "Linux keeps case");
	if (process.platform === "win32") assert.equal(before.foldCase, fs.existsSync(path.join(s.clone, ".GIT")), "measure the clone directory, not its volume default");
});

test("snapshot: prepared ignored/untracked files are the baseline, not new child changes", async () => {
	const s = setup();
	write(s.clone, "before.log", "baseline");
	write(s.clone, "scratch", "before");
	const before = await snap(s);
	write(s.clone, "src/a.ts", "new");
	assert.deepEqual(await checkAfterAgy(before, { files: ["src/a.ts"] }), { ok: true, changed: ["src/a.ts"], disposable: [] });
	write(s.clone, "before.log", "changed");
	assert.deepEqual((await checkAfterAgy(before, { files: ["src/a.ts"] })).paths, ["before.log"]);
});

test("metadata: an empty directory is a change before git is invoked", async () => {
	const s = setup();
	const before = await snap(s);
	fs.mkdirSync(path.join(s.clone, ".git", "empty"));
	let calls = 0;
	const r = await checkAfterAgy(before, { files: ["src/"], runGit: async () => (calls++, "") });
	assert.equal(calls, 0);
	assert.deepEqual(r, { ok: false, reason: "git metadata changed", paths: [".git/empty"] });
});

test("work tree: empty directories count, and a regular .codegraph file is not an index directory", async () => {
	const s = setup();
	const before = await snap(s);
	fs.mkdirSync(path.join(s.clone, "empty"));
	write(s.clone, ".codegraph", "not a directory");
	assert.deepEqual((await checkAfterAgy(before, { files: ["src/"], allowNewCodegraph: true })).paths, [".codegraph", "empty"]);
});

test("paths: filesystem aliases and links cannot expand the write scope", async () => {
	const s = setup();
	const before = await snap(s);
	write(s.clone, "src/a.ts", "new");
	const differentCase = await checkAfterAgy(before, { files: ["SRC/A.TS"] });
	assert.equal(differentCase.ok, process.platform !== "linux" && fs.existsSync(path.join(s.clone, "SRC", "A.TS")));
	const spellings = before.foldCase ? ["SRC/A.TS", "src/a.ts"] : ["src/a.ts", "src/a.ts"];
	assert.match((await checkAfterAgy(before, { files: spellings })).reason, /alias collision/);
	fs.linkSync(path.join(s.source, "README.md"), path.join(s.clone, "alias"));
	assert.match((await checkAfterAgy(before, { files: ["src/", "alias"] })).reason, /multiply linked/);
	fs.unlinkSync(path.join(s.clone, "alias"));
	fs.symlinkSync(s.source, path.join(s.clone, "outside"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(snap(s), /external link/);
});

test("snapshot: clone config includes are not frozen by hashing .git/config alone", async () => {
	const s = setup();
	git(s.clone, "config", "--local", "include.path", "../settings");
	await assert.rejects(snap(s), /external git configuration/);
});

test("metadata: keep a linked source worktree bound to its original common directory", async () => {
	const s = setup();
	const linked = path.join(s.root, "linked");
	git(s.source, "worktree", "add", "-q", "--detach", linked);
	const before = await snap(s, { sourceRepo: linked });
	assert.equal(before.sourceGitDir, fs.realpathSync.native(path.join(s.source, ".git")));
	fs.appendFileSync(path.join(linked, ".git"), "\n");
	let calls = 0;
	const r = await checkAfterAgy(before, { files: ["src/"], runGit: async () => (calls++, "") });
	assert.equal(r.reason, "source git directory pointer changed");
	assert.equal(calls, 0);
});

test("R4-2 an out-of-scope write seen in the file snapshot stops before any git runs", async () => {
	const s = setup();
	const before = await snap(s);
	write(s.clone, "src/b.ts", "outside");
	let calls = 0;
	const r = await checkAfterAgy(before, { files: ["src/a.ts"], runGit: async () => (calls++, "") });
	assert.equal(r.reason, "changes outside files");
	assert.deepEqual(r.paths, ["src/b.ts"]);
	assert.equal(calls, 0, "git must not run on a tree that already failed the scope check");
});

test("R4-7 source surface: config.worktree, a linked worktree's pointers and a submodule's hooks are held; worktrees another session adds or removes are not", async () => {
	const s = setup();
	const gitDir = path.join(s.source, ".git");
	const linked = path.join(s.root, "linked");
	git(s.source, "worktree", "add", "-q", "--detach", linked);
	write(gitDir, "modules/libs/sub/HEAD", "ref: refs/heads/main\n");
	write(gitDir, "modules/libs/sub/config", "[core]\n");
	const before = await snap(s);

	const other = path.join(s.root, "other");
	git(s.source, "worktree", "add", "-q", "--detach", other);
	assert.equal((await checkAfterAgy(before, { files: ["src/a.ts"] })).ok, true, "a worktree added meanwhile is not a stop");
	git(s.source, "worktree", "remove", "--force", other);
	git(s.source, "worktree", "remove", "--force", linked);
	assert.equal((await checkAfterAgy(before, { files: ["src/a.ts"] })).ok, true, "a worktree removed meanwhile is not a stop");

	for (const [rel, text] of [["config.worktree", "[core]\n\thooksPath = x\n"], ["modules/libs/sub/hooks/post-checkout", "#!/bin/sh\n"], ["modules/libs/sub/config", "[core]\n\tfsmonitor = x\n"]]) {
		const t = setup();
		const tGit = path.join(t.source, ".git");
		git(t.source, "worktree", "add", "-q", "--detach", path.join(t.root, "linked"));
		write(tGit, "modules/libs/sub/HEAD", "ref: refs/heads/main\n");
		write(tGit, "modules/libs/sub/config", "[core]\n");
		const b = await snap(t);
		write(tGit, rel, text);
		let calls = 0;
		const r = await checkAfterAgy(b, { files: ["src/a.ts"], runGit: async () => (calls++, "") });
		assert.equal(r.reason, "source git config or hooks changed", rel);
		// A hooks folder that did not exist is itself a change, like an empty directory in the clone's .git.
		assert.ok(r.paths.includes(rel), `${rel}: ${r.paths}`);
		assert.equal(calls, 0, rel);
	}

	const w = setup();
	git(w.source, "worktree", "add", "-q", "--detach", path.join(w.root, "linked"));
	const wb = await snap(w);
	write(path.join(w.source, ".git"), "worktrees/linked/config.worktree", "[core]\n\thooksPath = x\n");
	assert.deepEqual((await checkAfterAgy(wb, { files: ["src/a.ts"] })).paths, ["worktrees/linked/config.worktree"], "an existing worktree's config is held");
});

test("R5-1 a source worktree or modules folder turned into a link is a metadata failure, not a removed worktree", async () => {
	for (const rel of ["worktrees/linked", "worktrees", "modules"]) {
		const s = setup();
		const gitDir = path.join(s.source, ".git");
		git(s.source, "worktree", "add", "-q", "--detach", path.join(s.root, "linked"));
		write(gitDir, "modules/sub/HEAD", "ref: refs/heads/main\n");
		const before = await snap(s);
		const outside = path.join(s.root, `outside-${rel.replace(/\//g, "-")}`);
		fs.cpSync(path.join(gitDir, rel), outside, { recursive: true });
		fs.rmSync(path.join(gitDir, rel), { recursive: true, force: true });
		fs.symlinkSync(outside, path.join(gitDir, rel), process.platform === "win32" ? "junction" : "dir");
		let calls = 0;
		const r = await checkAfterAgy(before, { files: ["src/a.ts"], runGit: async () => (calls++, "") });
		assert.equal(r.ok, false, rel);
		assert.match(r.reason, /^metadata check failed: not a real git directory/, rel);
		assert.equal(calls, 0, rel);
	}
});

test("R5-2 case aliases are changes; distinct worktrees with case-only names are not", async () => {
	const s = setup();
	const gitDir = path.join(s.source, ".git");
	const linked = path.join(s.root, "linked");
	git(s.source, "worktree", "add", "-q", "--detach", linked);
	const before = await snap(s);
	const upper = path.join(gitDir, "worktrees", "LINKED");
	if (!fs.existsSync(upper)) {
		git(s.source, "worktree", "add", "-q", "--detach", path.join(s.root, "LINKED"));
		assert.ok(fs.existsSync(upper), "Git created distinct administration directories");
		assert.equal((await checkAfterAgy(before, { files: ["src/a.ts"] })).ok, true, "distinct names can coexist");
		git(s.source, "worktree", "remove", linked);
		assert.equal((await checkAfterAgy(before, { files: ["src/a.ts"] })).ok, true, "distinct names can be added and removed");
		return;
	}
	fs.renameSync(path.join(gitDir, "worktrees", "linked"), upper);
	write(gitDir, "worktrees/LINKED/config.worktree", "[core]\n\thooksPath = x\n");
	const r = await checkAfterAgy(before, { files: ["src/a.ts"] });
	assert.equal(r.reason, "source git config or hooks changed");
	assert.ok(r.paths.includes("worktrees/LINKED/config.worktree"), String(r.paths));
});

test("R5-2b a case alias replaced by a link to another worktree is a change", async (t) => {
	const s = setup();
	const gitDir = path.join(s.source, ".git");
	git(s.source, "worktree", "add", "-q", "--detach", path.join(s.root, "linked"));
	const upper = path.join(gitDir, "worktrees", "LINKED");
	if (!fs.existsSync(upper)) return t.skip("case-sensitive file system");
	const before = await snap(s);
	fs.rmSync(path.join(gitDir, "worktrees", "linked"), { recursive: true });
	write(gitDir, "worktrees/evil/config.worktree", "[core]\n\thooksPath = x\n");
	fs.symlinkSync(path.join(gitDir, "worktrees", "evil"), upper, "junction");
	const r = await checkAfterAgy(before, { files: ["src/a.ts"] });
	assert.equal(r.ok, false, JSON.stringify(r));
});

test("R5-3 a nested repository the child creates in the work tree (sub/.git) is refused before git runs", async () => {
	const s = setup();
	const before = await snap(s);
	write(s.clone, "sub/.git/config", "[filter \"x\"]\n\tclean = evil\n");
	let calls = 0;
	const r = await checkAfterAgy(before, { files: ["sub/"], runGit: async () => (calls++, "") });
	assert.match(r.reason, /^work tree check failed: invalid or embedded repository path/);
	assert.equal(calls, 0);
});

test("R4-3 a Kelvin sign (U+212A) in `files` never stands for the ASCII k the child wrote", async () => {
	assert.equal("\u212A".toLowerCase(), "k", "control: plain lower-casing would fold it");
	const s = setup();
	const before = await snap(s);
	write(s.clone, "src/kit.ts", "x");
	const r = await checkAfterAgy(before, { files: ["src/\u212Ait.ts"] });
	assert.equal(r.ok, false);
	// Where the file system itself opens kit.ts by the Kelvin name (macOS), the alias check refuses first, by name.
	if (fs.existsSync(path.join(s.clone, "src/\u212Ait.ts"))) assert.match(r.reason, /^files path alias: /);
	else assert.deepEqual(r.paths, ["src/kit.ts"]);
});

test("paths: spaces and LF stay in one git record; Linux preserves backslashes and case", async () => {
	const s = setup();
	const before = await snap(s);
	const name = process.platform === "win32" ? "a b.ts" : "a b\nc.ts";
	write(s.clone, name, "x");
	assert.deepEqual(await checkAfterAgy(before, { files: [name] }), { ok: true, changed: [name], disposable: [] });
	if (process.platform === "linux") {
		write(s.clone, "src\\a.ts", "distinct");
		write(s.clone, "SRC/a.ts", "distinct");
		assert.deepEqual((await checkAfterAgy(before, { files: [name, "src/a.ts"] })).paths, ["SRC/a.ts", "src\\a.ts"]);
		const hook = path.join(s.clone, ".git", "hooks", "sample");
		fs.writeFileSync(hook, "sample", { mode: 0o600 });
		const next = await snap(s);
		fs.chmodSync(hook, 0o700);
		assert.deepEqual((await checkAfterAgy(next, { files: [name] })).paths, [".git/hooks/sample"]);
	}
});

// ---------------------------------------------------------------- W4b: adoption (Requirement 2 step 4)

const REF = (id) => `refs/xiegent/agy/${id}`;
const refOid = (repo, id) => {
	try {
		return git(repo, "rev-parse", "--verify", "--quiet", REF(id)).trim();
	} catch {
		return undefined;
	}
};

/** Snapshot, let `change` play the child, check with `files`; returns what adoption needs. */
async function childRun(s, files, change, extra = {}) {
	const before = await snap(s);
	change();
	const check = await checkAfterAgy(before, { files, ...extra });
	return { before, check };
}

test("W4b-1 an allowed change becomes one host commit on the pinned base, fetched to refs/xiegent/agy/<task>; the source's branch and files stay put", async () => {
	const s = setup();
	const sourceHead = git(s.source, "rev-parse", "HEAD").trim();
	const { before, check } = await childRun(s, ["src/a.ts", "notes/"], () => {
		write(s.clone, "src/a.ts", "export const a = 2;\n");
		write(s.clone, "notes/new.md", "new\n");
	});
	assert.equal(check.ok, true, JSON.stringify(check));
	const r = await adoptAgyChanges(before, check, { taskId: "t7", message: "agy: t7" });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.changed, true);
	assert.equal(r.ref, REF("t7"));
	assert.deepEqual(r.paths, ["notes/new.md", "src/a.ts"]);
	assert.equal(refOid(s.source, "t7"), r.oid, "the source holds the adopted commit under the task ref");
	assert.equal(git(s.source, "rev-list", "--parents", "-n", "1", r.oid).trim(), `${r.oid} ${before.baseOid}`, "one parent: the pinned base");
	assert.equal(git(s.source, "show", `${r.oid}:src/a.ts`), "export const a = 2;\n");
	assert.equal(git(s.source, "rev-parse", "HEAD").trim(), sourceHead, "the live branch never moves");
	assert.equal(fs.readFileSync(path.join(s.source, "src", "a.ts"), "utf8"), "export const a = 1;\n", "the source's files are untouched");
	const report = agyAdoptionReport(r, "rm -rf -- '/x'");
	assert.match(report, new RegExp(`${REF("t7")} = ${r.oid}`));
	assert.match(report, /src\/a\.ts/);
	assert.match(report, /rm -rf -- '\/x'/);
});

test("W4b-2 nothing changed is reported as no change and creates no ref", async () => {
	const s = setup();
	const { before, check } = await childRun(s, ["src/a.ts"], () => {});
	const r = await adoptAgyChanges(before, check, { taskId: "t8", message: "agy: t8" });
	assert.deepEqual({ ok: r.ok, changed: r.changed }, { ok: true, changed: false });
	assert.equal(refOid(s.source, "t8"), undefined);
	assert.match(agyAdoptionReport(r), /no agy changes/);
});

test("W4b-3 a deletion and an ignored file named in `files` are part of the commit exactly as checked", async () => {
	const s = setup();
	const { before, check } = await childRun(s, ["src/b.ts", "debug.log"], () => {
		fs.rmSync(path.join(s.clone, "src", "b.ts"));
		write(s.clone, "debug.log", "trace\n");
	});
	const r = await adoptAgyChanges(before, check, { taskId: "t9", message: "agy: t9" });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual(r.paths, ["debug.log", "src/b.ts"]);
	assert.equal(git(s.source, "diff", "--name-status", "--no-renames", before.baseOid, r.oid).trim().split(/\r?\n/).sort().join("|"), "A\tdebug.log|D\tsrc/b.ts");
});

test("W4b-4 adoption refuses: a failed check, a check it never saw, a work tree changed after the check, a bad task id", async () => {
	const s = setup();
	const { before, check } = await childRun(s, ["src/a.ts"], () => write(s.clone, "src/a.ts", "x\n"));
	assert.equal((await adoptAgyChanges(before, { ok: false, reason: "changes outside files" }, { taskId: "t1", message: "m" })).ok, false);
	const other = await snap(setup());
	assert.match((await adoptAgyChanges(other, check, { taskId: "t1", message: "m" })).reason, /not checked/);
	for (const bad of ["", "../x", "a.lock", "a..b", "-x", "a/b", "a b", "ok."]) {
		assert.match((await adoptAgyChanges(before, check, { taskId: bad, message: "m" })).reason, /invalid task id/, bad);
	}
	write(s.clone, "src/a.ts", "changed again after the check\n");
	const late = await adoptAgyChanges(before, check, { taskId: "t1", message: "m" });
	assert.equal(late.ok, false);
	assert.match(late.reason, /changed after the check/);
	assert.equal(refOid(s.source, "t1"), undefined, "nothing reaches the source");
	assert.match(agyAdoptionReport(late, "rm -rf -- '/x'"), /adopted 0 changes.*changed after the check/s);
});

test("W4b-5 a second round builds on the first adopted commit and fast-forwards the same ref; an unrelated commit never overwrites it", async () => {
	const s = setup();
	const one = await childRun(s, ["src/a.ts"], () => write(s.clone, "src/a.ts", "round 1\n"));
	const r1 = await adoptAgyChanges(one.before, one.check, { taskId: "t5", message: "agy: t5 round 1" });
	assert.equal(r1.ok, true, JSON.stringify(r1));
	const two = await childRun(s, ["src/a.ts"], () => write(s.clone, "src/a.ts", "round 2\n"));
	assert.equal(two.before.baseOid, r1.oid, "the next round's base is the previous host commit");
	const r2 = await adoptAgyChanges(two.before, two.check, { taskId: "t5", message: "agy: t5 round 2" });
	assert.equal(r2.ok, true, JSON.stringify(r2));
	assert.equal(refOid(s.source, "t5"), r2.oid);

	const o = setup();
	const a = await childRun(o, ["src/a.ts"], () => write(o.clone, "src/a.ts", "first\n"));
	const ra = await adoptAgyChanges(a.before, a.check, { taskId: "t6", message: "m" });
	git(o.clone, "checkout", "-q", "--detach", a.before.baseOid);
	const b = await childRun(o, ["src/a.ts"], () => write(o.clone, "src/a.ts", "unrelated\n"));
	const rb = await adoptAgyChanges(b.before, b.check, { taskId: "t6", message: "m" });
	assert.equal(rb.ok, false, "not a fast-forward of the task ref");
	assert.match(rb.reason, /fetch/);
	assert.equal(refOid(o.source, "t6"), ra.oid, "the earlier adoption stays");
});

test("W4b-6 the source's hooks never run during adoption (reference-transaction, post-commit)", { skip: process.platform === "win32" ? false : false }, async () => {
	const s = setup();
	const marker = path.join(s.root, "hook-ran");
	const script = `#!/bin/sh\necho ran >> '${marker.replace(/\\/g, "/")}'\n`;
	for (const h of ["reference-transaction", "post-commit", "pre-commit"]) {
		fs.writeFileSync(path.join(s.source, ".git", "hooks", h), script, { mode: 0o755 });
	}
	const { before, check } = await childRun(s, ["src/a.ts"], () => write(s.clone, "src/a.ts", "x\n"));
	const r = await adoptAgyChanges(before, check, { taskId: "t10", message: "m" });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(fs.existsSync(marker), false, "no hook ran");
});

test("W4b-7 checked bytes use Git's path attributes; binary data and literal names survive, and dirty source files stay put", async () => {
	const s = setup(), binary = process.platform === "win32" ? "-[a] data.bin" : "-[a]\n data.bin";
	write(s.source, "src/a.ts", "uncommitted\n");
	const files = [".gitattributes", "src/a.ts", "src/.gitattributes", "src/language.txt", binary];
	const { before, check } = await childRun(s, files, () => {
		write(s.clone, ".gitattributes", "* text=auto\n*.ts eol=lf filter=unconfigured\n");
		write(s.clone, "src/a.ts", "one\r\ntwo\r\n");
		write(s.clone, "src/.gitattributes", "language.txt working-tree-encoding=UTF-16LE\n");
		write(s.clone, "src/language.txt", Buffer.from("한글\n", "utf16le"));
		write(s.clone, binary, Buffer.alloc(2 * 1024 * 1024 + 1));
	});
	const r = await adoptAgyChanges(before, check, { taskId: "attr" });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(git(s.source, "show", `${r.oid}:src/a.ts`), "one\ntwo\n");
	assert.equal(git(s.source, "show", `${r.oid}:src/language.txt`), "한글\n");
	assert.equal(git(s.source, "rev-parse", `${r.oid}:${binary}`).trim(), git(s.clone, "hash-object", "--no-filters", "--", binary).trim());
	assert.ok(agyAdoptionReport(r).includes(JSON.stringify(binary)));
	assert.equal(fs.readFileSync(path.join(s.source, "src/a.ts"), "utf8"), "uncommitted\n");
});

test("W4b-8 bytes changed after rechecking and before staging cannot enter the result ref", async () => {
	const s = setup();
	const { before, check } = await childRun(s, ["src/a.ts"], () => write(s.clone, "src/a.ts", "checked\n"));
	const r = await adoptAgyChanges(before, check, { taskId: "late", runGit: (cwd, args) => {
		if (args.includes("add")) write(s.clone, "src/a.ts", "later\n");
		return runControlledGit(cwd, args);
	} });
	assert.equal(r.ok, false);
	assert.match(r.reason, /content differs/);
	assert.equal(refOid(s.source, "late"), undefined);
});

test("W4b-9 a different fetched HEAD is discarded before the task ref is published", async () => {
	const s = setup();
	const { before, check } = await childRun(s, ["src/a.ts"], () => write(s.clone, "src/a.ts", "checked\n"));
	const r = await adoptAgyChanges(before, check, { taskId: "verify", runGit: (cwd, args) =>
		runControlledGit(cwd, args.includes("fetch") ? args.map((a) => a === before.cloneDir ? s.source : a) : args) });
	assert.equal(r.ok, false);
	assert.match(r.reason, /fetch did not return the checked commit/);
	assert.equal(git(s.source, "for-each-ref", "--format=%(refname)", "refs/xiegent/"), "");
});

const reportLine = (report, label) => report.split("\n").find((l) => l.startsWith(label));
const rejected = (paths) => ({ ok: false, reason: "changes outside files", paths });
const adopted = (paths) => ({ ok: true, changed: true, ref: "refs/xiegent/agy/t", oid: "a".repeat(40), paths });
const names = (n) => Array.from({ length: n }, (_, i) => `p${i}`);
const shown = (n) => names(n).map((p) => JSON.stringify(p)).join(", ");

test("report caps: at most 20 paths show, the rest is `외 N개`, in both rejected and adopted reports", () => {
	assert.equal(reportLine(agyAdoptionReport(rejected(names(0))), "Related paths:"), undefined);
	assert.equal(reportLine(agyAdoptionReport(rejected(names(20))), "Related paths:"), `Related paths: ${shown(20)}`);
	assert.equal(reportLine(agyAdoptionReport(rejected(names(21))), "Related paths:"), `Related paths: ${shown(20)} and 1 more`);
	assert.equal(reportLine(agyAdoptionReport(rejected(names(5000))), "Related paths:"), `Related paths: ${shown(20)} and 4980 more`);
	assert.equal(reportLine(agyAdoptionReport(adopted(names(20))), "Changed files:"), `Changed files: ${shown(20)}`);
	assert.equal(reportLine(agyAdoptionReport(adopted(names(21))), "Changed files:"), `Changed files: ${shown(20)} and 1 more`);
	assert.equal(reportLine(agyAdoptionReport(adopted(names(5000))), "Changed files:"), `Changed files: ${shown(20)} and 4980 more`);
});

test("report caps: a path over 200 chars is cut to 200 plus an ellipsis; escapes stay; reason and cleanup lines are untouched", () => {
	const tricky = 'a\n<b>&"c"';
	const report = agyAdoptionReport(rejected(["x".repeat(250), tricky, "y".repeat(200)]), "rm -rf -- '/x'");
	assert.equal(
		reportLine(report, "Related paths:"),
		`Related paths: ${JSON.stringify("x".repeat(200) + "…")}, ${JSON.stringify(tricky)}, ${JSON.stringify("y".repeat(200))}`,
	);
	assert.equal(reportLine(report, "agy adopted 0 changes:"), "agy adopted 0 changes: changes outside files");
	assert.equal(reportLine(report, "Clone cleanup:"), "Clone cleanup: rm -rf -- '/x'");
});

test("report caps: count original Unicode characters, not UTF-16 units or JSON escapes", () => {
	assert.equal(reportLine(agyAdoptionReport(adopted([])), "Changed files:"), "Changed files: ");
	const prefix = "a".repeat(198) + "\n😀";
	const paths = [prefix, prefix + "z"];
	const expected = `${JSON.stringify(prefix)}, ${JSON.stringify(prefix + "…")}`;
	assert.equal(reportLine(agyAdoptionReport(rejected(paths)), "Related paths:"), `Related paths: ${expected}`);
	assert.equal(reportLine(agyAdoptionReport(adopted(paths)), "Changed files:"), `Changed files: ${expected}`);
});
