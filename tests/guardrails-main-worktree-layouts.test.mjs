// The main-worktree check behind the live-checkout guard (repo.ts classifyWorktreeFromFs / mainWorktreeVerdict /
// isMainWorktree; lead item 190). Standard layouts are read from the filesystem with no git; every other layout runs
// git once and reads its answer; no answer is "unknown" (isMainWorktree true: fail closed). Each layout here is made
// by real git and checked three ways: the filesystem class, the verdict with the real git, and the verdict when git
// cannot start. The two cases the orca-xiegent#24 review found are pinned: a linked worktree whose main repository was
// deleted is no repository to git, and a `.git` with HEAD and objects/ but no refs/ is no main worktree.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultReachable, setDefaultReachable } from "../extensions/xiegent-guard/guardrails/network.ts";
import { classifyWorktreeFromFs, GIT_TIMEOUT_MS, isMainWorktree, mainWorktreeVerdict } from "../extensions/xiegent-guard/guardrails/repo.ts";
import { tmpDir } from "./tmp.mjs";

/** A git that answers slowly on a loaded machine still answers: the real-git cases wait this long. */
const ANSWER_TIMEOUT_MS = 60_000;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true });

function countingRealProbe() {
	const probe = (args, cwd, timeoutMs) => {
		probe.calls++;
		// The guard's timeout is checked elsewhere; a loaded test machine must not turn a real answer into "unknown" here.
		const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: Math.max(timeoutMs, ANSWER_TIMEOUT_MS), windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
		return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { errorCode: r.error.code ?? "ERROR" } : {}) };
	};
	probe.calls = 0;
	return probe;
}

function deadProbe() {
	const probe = () => {
		probe.calls++;
		return { status: null, stdout: "", stderr: "", errorCode: "ENOENT" };
	};
	probe.calls = 0;
	return probe;
}

function commitAll(dir) {
	fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "c");
}

/** Every layout under one temp base. */
function layouts() {
	const base = tmpDir("main-wt-layouts-");
	const L = {};
	L.main = path.join(base, "main");
	fs.mkdirSync(L.main);
	git(L.main, "init", "-q", "-b", "main");
	commitAll(L.main);

	L.linked = path.join(base, "linked");
	git(L.main, "worktree", "add", "-q", "-b", "feat", L.linked);

	L.subdir = path.join(L.main, "sub");
	fs.mkdirSync(L.subdir);

	L.plain = path.join(base, "plain");
	fs.mkdirSync(L.plain);

	L.missing = path.join(base, "does-not-exist");

	L.separate = path.join(base, "separate");
	git(base, "init", "-q", "-b", "main", "--separate-git-dir", path.join(base, "separate.gitdir"), L.separate);

	L.bare = path.join(base, "bare.git");
	git(base, "init", "-q", "--bare", "-b", "main", L.bare);

	// A linked worktree whose main repository was deleted: its .git file points at a git dir that is gone.
	const orphanMain = path.join(base, "orphan-main");
	fs.mkdirSync(orphanMain);
	git(orphanMain, "init", "-q", "-b", "main");
	commitAll(orphanMain);
	L.orphanLinked = path.join(base, "orphan-linked");
	git(orphanMain, "worktree", "add", "-q", "-b", "feat", L.orphanLinked);
	fs.rmSync(orphanMain, { recursive: true, force: true });

	// A hand-made half `.git`: HEAD and objects/ but no refs/. git does not take it for a repository.
	L.halfGit = path.join(base, "half");
	fs.mkdirSync(path.join(L.halfGit, ".git", "objects"), { recursive: true });
	fs.writeFileSync(path.join(L.halfGit, ".git", "HEAD"), "ref: refs/heads/main\n");

	// A `.git` file git cannot parse.
	L.badGitfile = path.join(base, "bad-gitfile");
	fs.mkdirSync(L.badGitfile);
	fs.writeFileSync(path.join(L.badGitfile, ".git"), "garbage\n");

	// A `.git` directory with a commondir file (what a linked worktree's git dir looks like), copied over a main.
	L.mainWithCommondir = path.join(base, "main-commondir");
	fs.mkdirSync(L.mainWithCommondir);
	git(L.mainWithCommondir, "init", "-q", "-b", "main");
	commitAll(L.mainWithCommondir);
	fs.writeFileSync(path.join(L.mainWithCommondir, ".git", "commondir"), "..\n");
	return L;
}

const L = layouts();

// [name, filesystem class, verdict with real git, verdict when git cannot start, git runs with real git]
const TABLE = [
	["standard main", "main", "main", "main", 0],
	["standard linked", "linked", "not-main", "not-main", 0],
	["no repository", "not-repo", "not-main", "not-main", 0],
	["missing folder", "not-repo", "not-main", "not-main", 0],
	["sub-folder of a main", "unknown", "main", "unknown", 1],
	["--separate-git-dir main", "unknown", "main", "unknown", 1],
	["bare repository", "unknown", "main", "unknown", 1],
	["linked worktree whose main repo was deleted", "unknown", "not-main", "unknown", 1],
	[".git with HEAD+objects, no refs", "unknown", "not-main", "unknown", 1],
	["unparsable .git file", "unknown", "not-main", "unknown", 1],
	[".git dir with a commondir file", "unknown", null, "unknown", 1],
];
const ROOTS = {
	"standard main": L.main,
	"standard linked": L.linked,
	"no repository": L.plain,
	"missing folder": L.missing,
	"sub-folder of a main": L.subdir,
	"--separate-git-dir main": L.separate,
	"bare repository": L.bare,
	"linked worktree whose main repo was deleted": L.orphanLinked,
	".git with HEAD+objects, no refs": L.halfGit,
	"unparsable .git file": L.badGitfile,
	".git dir with a commondir file": L.mainWithCommondir,
};

for (const [name, fsKind, withGit, gitDead, gitRuns] of TABLE) {
	test(`layout: ${name}`, () => {
		const root = ROOTS[name];
		assert.equal(classifyWorktreeFromFs(root), fsKind, "filesystem class");
		const real = countingRealProbe();
		const verdict = mainWorktreeVerdict(root, { gitProbeFn: real });
		// null: whatever git answers, as long as it is an answer (this hand-made layout's reading is git's business).
		if (withGit === null) assert.notEqual(verdict, "unknown", "git answered");
		else assert.equal(verdict, withGit, "verdict with real git");
		assert.equal(real.calls, gitRuns, "git runs");
		const dead = deadProbe();
		const deadVerdict = mainWorktreeVerdict(root, { gitProbeFn: dead });
		assert.equal(deadVerdict, gitDead, "verdict when git cannot start");
		assert.equal(isMainWorktree(root, { gitProbeFn: dead }), gitDead !== "not-main", "isMainWorktree fails closed");
	});
}

test("the real default git probe reads a deleted-main linked worktree and a half .git as no repository", () => {
	// No gitProbeFn: the probe repo.ts uses in the guard (C locale, stderr read), with a timeout a loaded machine meets.
	assert.equal(mainWorktreeVerdict(L.orphanLinked, { timeoutMs: ANSWER_TIMEOUT_MS }), "not-main");
	assert.equal(mainWorktreeVerdict(L.halfGit, { timeoutMs: ANSWER_TIMEOUT_MS }), "not-main");
	assert.equal(mainWorktreeVerdict(L.separate, { timeoutMs: ANSWER_TIMEOUT_MS }), "main");
	assert.equal(mainWorktreeVerdict(L.subdir, { timeoutMs: ANSWER_TIMEOUT_MS }), "main", "a sub-folder of a main worktree, as git-dir and common-dir agree");
});

test("a git repo override in the environment sends even a standard layout to git", () => {
	assert.equal(classifyWorktreeFromFs(L.main, { ...process.env, GIT_DIR: path.join(L.plain, ".git") }), "unknown");
	assert.equal(classifyWorktreeFromFs(L.main, { ...process.env, GIT_CEILING_DIRECTORIES: L.plain }), "unknown");
	assert.equal(classifyWorktreeFromFs(L.main, { ...process.env, git_work_tree: L.plain }), "unknown", "case-insensitive name");
	assert.equal(classifyWorktreeFromFs(L.main, { ...process.env, GIT_DIRX: "x" }), "main", "a look-alike name is no override");
});

test("a root that names no folder runs no git and is not called 'not a main worktree'", () => {
	for (const root of ["", "   ", "a\0b"]) {
		const probe = deadProbe();
		assert.equal(mainWorktreeVerdict(root, { gitProbeFn: probe }), "unknown", JSON.stringify(root));
		assert.equal(probe.calls, 0, `${JSON.stringify(root)}: no git in this process's cwd`);
	}
});

test("a probe that times out, throws, or answers in an unreadable way is no answer", () => {
	const answers = [
		{ status: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" },
		{ status: 128, stdout: "", stderr: "fatal: detected dubious ownership in repository\n" },
		{ status: 128, stdout: "", stderr: "" },
		{ status: 0, stdout: "", stderr: "" },
		{ status: 0, stdout: "a\nb\nc\n", stderr: "" },
		{ status: 1, stdout: "", stderr: "fatal: not a git repository\n" },
	];
	for (const a of answers) assert.equal(mainWorktreeVerdict(L.separate, { gitProbeFn: () => a }), "unknown", JSON.stringify(a));
	const throwing = () => {
		throw new Error("x");
	};
	assert.equal(mainWorktreeVerdict(L.separate, { gitProbeFn: throwing }), "unknown");
	// git's own "no repository" answers (exit 128) are answers; CRLF output is read like LF.
	const notRepo = { status: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" };
	assert.equal(mainWorktreeVerdict(L.separate, { gitProbeFn: () => notRepo }), "not-main");
	const crlf = { status: 0, stdout: ".git\r\n.git\r\n", stderr: "" };
	assert.equal(mainWorktreeVerdict(L.separate, { gitProbeFn: () => crlf }), "main");
});

test("the git fallback runs one rev-parse for both dirs, in the root, under the guard's git timeout", () => {
	const seen = [];
	mainWorktreeVerdict(L.separate, {
		gitProbeFn: (args, cwd, timeoutMs) => {
			seen.push({ args, cwd, timeoutMs });
			return { status: 0, stdout: ".git\n.git\n", stderr: "" };
		},
	});
	assert.deepEqual(seen, [{ args: ["rev-parse", "--git-dir", "--git-common-dir"], cwd: path.resolve(L.separate), timeoutMs: GIT_TIMEOUT_MS }]);
});

test("opts.env is forwarded to the default git fallback (GIT_DIR and empty PATH)", () => {
	const wtGitDir = path.join(L.main, ".git", "worktrees", path.basename(L.linked));
	const envWt = { ...process.env, GIT_DIR: wtGitDir };
	assert.equal(classifyWorktreeFromFs(L.main, envWt), "unknown");
	assert.equal(mainWorktreeVerdict(L.main, { env: envWt, timeoutMs: ANSWER_TIMEOUT_MS }), "not-main");
	assert.equal(isMainWorktree(L.main, { env: envWt, timeoutMs: ANSWER_TIMEOUT_MS }), false);

	const envNoPath = { ...process.env };
	for (const k of Object.keys(envNoPath)) {
		if (k.toUpperCase() === "PATH") delete envNoPath[k];
	}
	envNoPath.PATH = "";
	assert.equal(mainWorktreeVerdict(L.separate, { env: envNoPath, timeoutMs: ANSWER_TIMEOUT_MS }), "unknown");
	assert.equal(isMainWorktree(L.separate, { env: envNoPath, timeoutMs: ANSWER_TIMEOUT_MS }), true);
});

test("missing path, regular file, and unreachable UNC path are not-repo before GIT_* env fallback", () => {
	const regularFile = path.join(L.main, "f.txt");
	const unc = "\\\\203.0.113.42\\share\\repo";
	const envGitDir = { ...process.env, GIT_DIR: path.join(L.main, ".git") };
	const envGitCfg = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.autocrlf=false'" };
	const targets = [L.missing, regularFile];
	if (process.platform === "win32") targets.push(unc);
	// The share host answers "down" without touching the network, so the UNC case is decided the same on every machine.
	const asked = [];
	const before = defaultReachable;
	setDefaultReachable((root) => {
		asked.push(root);
		return false;
	});
	try {
		for (const env of [envGitDir, envGitCfg]) {
			for (const target of targets) {
				const probe = deadProbe();
				assert.equal(classifyWorktreeFromFs(target, env), "not-repo", target);
				assert.equal(mainWorktreeVerdict(target, { env, gitProbeFn: probe }), "not-main", target);
				assert.equal(isMainWorktree(target, { env, gitProbeFn: probe }), false, target);
				assert.equal(probe.calls, 0, `${target}: must not invoke git probe`);
			}
		}
	} finally {
		setDefaultReachable(before);
	}
	if (process.platform === "win32") assert.ok(asked.length > 0, "the UNC root was judged by the reachability check");
});

test("with GIT_* env set, an existing folder still goes to git and a git that does not answer keeps it protected", () => {
	const envGitCfg = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.autocrlf=false'" };
	for (const target of [L.main, L.plain, L.linked]) {
		const probe = deadProbe();
		assert.equal(classifyWorktreeFromFs(target, envGitCfg), "unknown", target);
		assert.equal(mainWorktreeVerdict(target, { env: envGitCfg, gitProbeFn: probe }), "unknown", target);
		assert.equal(isMainWorktree(target, { env: envGitCfg, gitProbeFn: probe }), true, target);
		assert.equal(probe.calls, 2, `${target}: one git run per call`);
	}
});
