// Safe Reaper + drift core (extensions/shared/git-lifecycle.ts) against real temp git
// repositories: squash-merged worktree reaping with a node_modules link, same-name/different-SHA
// preservation, real node_modules cleanup, lease/lock ownership, CAS branch deletion races,
// option injection, and drift badge/block sanitization. Isolation uses exec/fs options only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import {
	DRIFT_STATUS_KEY,
	GIT_LIFECYCLE_KEY,
	MAX_DRIFT_BADGE_CHARS,
	MAX_DRIFT_BLOCK_BYTES,
	MAX_DRIFT_ITEMS,
	MAX_SCANNED_WORKTREES,
	canonicalPathForCompare,
	containsGhPrMergeExecution,
	defaultExecRunner,
	detectGitDrift,
	getGitLifecycleState,
	pruneSessionLease,
	releaseSessionLeaseEntries,
	runSafeReaper,
	sanitizeDriftField,
	tryReleaseLifecycleLockOnExit,
	writeSessionLease,
} from "../extensions/shared/git-lifecycle.ts";
import { tmpDir } from "./tmp.mjs";
import { ageWorktrees } from "./worktree-idle.mjs";

const tmp = tmpDir("xg-git-lifecycle-");
const win = process.platform === "win32";
let seq = 0;
const HANDOFF = Symbol.for("xiegent.task.handoff");

const norm = (p) => String(p).split("\\").join("/").toLowerCase();
const hasPath = (list, p) => list.some((x) => norm(x) === norm(p));
const reasonFor = (report, p) => report.skipped.find((s) => norm(s.target) === norm(p))?.reason;

function resetShared() {
	const st = getGitLifecycleState();
	st.taskProvider = undefined;
	st.mergedPrCache = undefined;
	delete globalThis[HANDOFF];
}

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}
function gitOk(cwd, ...args) {
	try {
		git(cwd, ...args);
		return true;
	} catch {
		return false;
	}
}

/** Repo on main with .gitignore (node_modules/), one base commit, and a parent node_modules sentinel. */
function makeRepo() {
	const dir = path.join(tmp, `repo${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const root = fs.realpathSync.native(dir);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "t@example.com");
	git(root, "config", "user.name", "t");
	git(root, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	const baseSha = git(root, "rev-parse", "HEAD");
	const parentPkg = path.join(root, "node_modules", "pkg", "index.js");
	return { root, baseSha, parentPkg };
}

function addWt(repo, name, branch, start = "HEAD") {
	const wt = path.join(tmp, `wt${++seq}-${name}`);
	git(repo.root, "worktree", "add", "-q", "-b", branch, wt, start);
	return fs.realpathSync.native(wt);
}

function linkNodeModules(wt, repoRoot) {
	const target = path.join(repoRoot, "node_modules");
	const pkg = path.join(target, "pkg", "index.js");
	fs.mkdirSync(path.dirname(pkg), { recursive: true });
	if (!fs.existsSync(pkg)) fs.writeFileSync(pkg, "parent dependency\n");
	fs.symlinkSync(target, path.join(wt, "node_modules"), win ? "junction" : "dir");
}

function branchSha(repo, branch) {
	try {
		return git(repo.root, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
	} catch {
		return undefined;
	}
}

/** A child commit of `parent` that is not on main (created without a checkout). */
function strayCommit(repo, parent, msg) {
	const tree = git(repo.root, "rev-parse", `${parent}^{tree}`);
	return git(repo.root, "commit-tree", tree, "-p", parent, "-m", msg);
}

/** Fake exec: gh serves the given merged head oids; git delegates to the real runner (onGit may intervene). */
function fakeExec({ merged = () => [], ghError = false, onGit } = {}) {
	return async (bin, args, opts) => {
		if (bin === "gh") {
			if (ghError) return { code: 1, stdout: "", stderr: "gh: not found", errorCode: "ENOENT" };
			const oids = typeof merged === "function" ? merged() : merged;
			return { code: 0, stdout: JSON.stringify(oids.map((h, i) => ({ number: i + 1, headRefOid: h }))), stderr: "" };
		}
		if (onGit) {
			const r = await onGit(args, opts);
			if (r) return r;
		}
		return defaultExecRunner(bin, args, opts);
	};
}

test("shared state is one in-place object across module copies (Symbol.for)", async () => {
	resetShared();
	const a = getGitLifecycleState();
	assert.ok(Object.is(a, getGitLifecycleState()));
	assert.equal(a.cwdLeaseConfirmed, false);
	const copy2 = await import(new URL("../extensions/shared/git-lifecycle.ts?instance=2", import.meta.url).href);
	assert.ok(Object.is(copy2.getGitLifecycleState(), a), "module copy 2 must share the same state object");
	assert.equal(copy2.GIT_LIFECYCLE_KEY, GIT_LIFECYCLE_KEY);

	// A taskProvider registered through one copy protects the worktree from the other copy's reaper.
	const repo = makeRepo();
	const wt = addWt(repo, "shared", "feat/shared");
	a.taskProvider = { snapshot: () => ({ paths: [wt], branches: [] }) };
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await copy2.runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.equal(fs.existsSync(wt), true, JSON.stringify(report));
	assert.equal(hasPath(report.reapedWorktrees, wt), false);
	resetShared();
});

test("R1-1: squash-merged worktree with node_modules link is reaped, parent package preserved", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "a", "xiegent/task-10");
	linkNodeModules(wt, repo.root);
	const inFlightSeen = [];
	const exec = fakeExec({
		merged: [repo.baseSha],
		onGit: (args) => {
			if ((args[0] === "worktree" && args[1] === "remove") || args[0] === "update-ref")
				inFlightSeen.push(getGitLifecycleState().inFlightMutatingGit ?? 0);
			return undefined;
		},
	});
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec });
	assert.equal(fs.existsSync(wt), false, JSON.stringify(report));
	assert.equal(fs.existsSync(repo.parentPkg), true, "parent node_modules target must survive junction unlink");
	assert.equal(branchSha(repo, "xiegent/task-10"), undefined);
	assert.ok(hasPath(report.reapedWorktrees, wt), JSON.stringify(report));
	assert.ok(report.reapedBranches.includes("xiegent/task-10"));
	assert.ok(inFlightSeen.length >= 2 && inFlightSeen.every((n) => n > 0), `mutating git must run with inFlightMutatingGit>0, saw ${inFlightSeen}`);
});

/** Moves a standalone branch's reflog 8 days back (#95: past REAP_UNSTARTED_MIN_IDLE_MS). */
function ageBranchLog(repo, branch, ageMs = 8 * 24 * 60 * 60_000) {
	const t = new Date(Date.now() - ageMs);
	fs.utimesSync(path.join(repo.root, ".git", "logs", "refs", "heads", ...branch.split("/")), t, t);
}

test("#95 Phase B: a standalone branch with no commit of its own waits 7 idle days by its reflog; no reflog keeps it", async () => {
	resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	git(repo.root, "branch", "feat/fresh", repo.baseSha);
	git(repo.root, "branch", "feat/aged", repo.baseSha);
	git(repo.root, "branch", "feat/nolog", repo.baseSha);
	ageBranchLog(repo, "feat/aged");
	fs.rmSync(path.join(repo.root, ".git", "logs", "refs", "heads", "feat", "nolog"));
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ ghError: true }) });
	assert.equal(branchSha(repo, "feat/fresh"), repo.baseSha, JSON.stringify(report));
	assert.ok(report.skipped.some((s) => s.target === "feat/fresh" && s.reason === "not-started"), JSON.stringify(report.skipped));
	assert.equal(branchSha(repo, "feat/nolog"), repo.baseSha, "no reflog: unknown, kept");
	assert.equal(branchSha(repo, "feat/aged"), undefined, "the same branch idle 8 days is reaped");
	assert.deepEqual(report.reapedBranches, ["feat/aged"]);
});

test("a failed `gh pr list` is cached for 15 s like a successful one", async () => {
	resetShared();
	const repo = makeRepo();
	let ghCalls = 0;
	const inner = fakeExec({ ghError: true });
	const exec = (bin, args, opts) => {
		if (bin === "gh") ghCalls += 1;
		return inner(bin, args, opts);
	};
	let now = 1_800_000_000_000;
	await runSafeReaper({ cwd: repo.root, exec, now: () => now });
	await detectGitDrift({ cwd: repo.root, exec, now: () => now + 14_000 });
	assert.equal(ghCalls, 1, "second pass within 15 s reuses the failed result");
	now += 15_000;
	await runSafeReaper({ cwd: repo.root, exec, now: () => now });
	assert.equal(ghCalls, 2, "after 15 s gh is asked again");
});

test("R1-2: gh missing (ENOENT) falls back to origin/main ancestry; fake pi-bolt execPath is irrelevant", async () => {
	resetShared();
	const repo = makeRepo();
	const wtB = addWt(repo, "b", "feat/ff");
	git(repo.root, "branch", "feat/old", repo.baseSha);
	const wipSha = strayCommit(repo, repo.baseSha, "wip");
	git(repo.root, "branch", "feat/wip", wipSha);
	fs.writeFileSync(path.join(repo.root, "second.txt"), "2\n");
	git(repo.root, "add", "-A");
	git(repo.root, "commit", "-q", "-m", "second");
	const main2 = git(repo.root, "rev-parse", "HEAD");
	git(repo.root, "update-ref", "refs/remotes/origin/main", main2);

	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	ageBranchLog(repo, "feat/old");
	const savedArgv1 = process.argv[1];
	const savedExecPath = process.execPath;
	process.argv[1] = "/$bunfs/root/pi-bolt";
	try {
		Object.defineProperty(process, "execPath", { value: "C:\\fake\\pi-bolt.exe", configurable: true, writable: true });
	} catch { /* execPath is never read by the module; the argv1 marker alone pins this */ }
	try {
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ ghError: true }) });
		assert.equal(fs.existsSync(wtB), false, JSON.stringify(report));
		assert.equal(branchSha(repo, "feat/ff"), undefined);
		assert.equal(branchSha(repo, "feat/old"), undefined, "standalone ancestor branch reaped in Phase B");
		assert.equal(branchSha(repo, "feat/wip"), wipSha, "unmerged branch preserved");
		assert.ok(report.reapedBranches.includes("feat/old"));
	} finally {
		process.argv[1] = savedArgv1;
		try { Object.defineProperty(process, "execPath", { value: savedExecPath, configurable: true, writable: true }); } catch { /* restore best-effort */ }
	}
});

test("R1-3: same-name different-SHA branch (fix/stage1-quick-wins) is preserved with its worktree", async () => {
	resetShared();
	const repo = makeRepo();
	const localTip = strayCommit(repo, repo.baseSha, "local extra work");
	git(repo.root, "branch", "fix/stage1-quick-wins", localTip);
	const wt = path.join(tmp, `wt${++seq}-stage1`);
	git(repo.root, "worktree", "add", "-q", wt, "fix/stage1-quick-wins");
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	// The merged PR's headRefOid is a *different* commit than the local tip.
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.equal(branchSha(repo, "fix/stage1-quick-wins"), localTip, JSON.stringify(report));
	assert.equal(fs.existsSync(wt), true);
	assert.equal(report.reapedBranches.includes("fix/stage1-quick-wins"), false);
});

function installPackage(wt) {
	const pkg = path.join(wt, "node_modules", "foo", "index.js");
	fs.mkdirSync(path.dirname(pkg), { recursive: true });
	fs.writeFileSync(pkg, "real install\n");
	return pkg;
}

test("R1-4a: merged clean idle worktree with real node_modules is reaped without following nested links", async () => {
	resetShared();
	const repo = makeRepo();
	const wtReal = addWt(repo, "realnm", "feat/realnm");
	installPackage(wtReal);
	const outside = installPackage(repo.root);
	fs.symlinkSync(path.dirname(outside), path.join(wtReal, "node_modules", "linked"), win ? "junction" : "dir");
	assert.equal(git(wtReal, "-c", "status.showUntrackedFiles=all", "status", "--porcelain"), "");
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.ok(hasPath(report.reapedWorktrees, wtReal), JSON.stringify(report));
	assert.equal(fs.existsSync(wtReal), false);
	assert.equal(branchSha(repo, "feat/realnm"), undefined);
	assert.equal(fs.readFileSync(outside, "utf8"), "real install\n");
});

test("R1-4b: dirty worktree keeps its real node_modules", async () => {
	resetShared();
	const repo = makeRepo();
	const wtDirty = addWt(repo, "dirty", "feat/dirty");
	const pkg = installPackage(wtDirty);
	fs.writeFileSync(path.join(wtDirty, "notes.txt"), "uncommitted\n");
	ageWorktrees(repo.root);
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.equal(fs.readFileSync(pkg, "utf8"), "real install\n");
	assert.equal(fs.existsSync(path.join(wtDirty, "notes.txt")), true);
	assert.equal(reasonFor(report, wtDirty), "dirty", JSON.stringify(report.skipped));
	assert.ok(branchSha(repo, "feat/dirty"));
});

for (const reason of ["unmerged", "recent-activity"]) {
	test(`R1-4c: ${reason} worktree keeps its real node_modules`, async () => {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, reason, `feat/${reason}`);
		git(wt, "commit", "--allow-empty", "-qm", "feature");
		const tip = git(wt, "rev-parse", "HEAD");
		const pkg = installPackage(wt);
		if (reason === "unmerged") ageWorktrees(repo.root);
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [reason === "unmerged" ? repo.baseSha : tip] }) });
		assert.equal(reasonFor(report, wt), reason, JSON.stringify(report));
		assert.equal(fs.readFileSync(pkg, "utf8"), "real install\n");
		assert.equal(branchSha(repo, `feat/${reason}`), tip);
	});
}

test("R1-4d: node_modules removal failure preserves the worktree and the pass continues", async () => {
	resetShared();
	const repo = makeRepo();
	const [busy, next] = [addWt(repo, "busy", "feat/one"), addWt(repo, "next", "feat/two")].sort();
	const busyPkg = installPackage(busy);
	installPackage(next);
	ageWorktrees(repo.root);
	const report = await runSafeReaper({
		cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }),
		fsOps: { rmSync(p, opts) {
			if (norm(p) === norm(path.join(busy, "node_modules"))) throw Object.assign(new Error("busy"), { code: "EBUSY" });
			fs.rmSync(p, opts);
		} },
	});
	assert.equal(reasonFor(report, busy), "node-modules-remove-failed", JSON.stringify(report));
	assert.equal(fs.readFileSync(busyPkg, "utf8"), "real install\n");
	assert.equal(fs.existsSync(next), false);
	assert.ok(hasPath(report.reapedWorktrees, next));
});

for (const hasFile of [false, true]) {
	test(`R1-4e: ${hasFile ? "preserve mixed leftover shell" : "remove link-only leftover shell"}`, async () => {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, "shell", "feat/shell");
		const sentinel = installPackage(repo.root);
		const links = [path.join(wt, "bench"), path.join(wt, "docs", "specs")];
		const file = path.join(wt, "docs", "work.txt");
		const exec = fakeExec({ merged: [repo.baseSha], onGit: async (args, opts) => {
			if (args[0] !== "worktree" || args[1] !== "remove") return;
			const r = await defaultExecRunner("git", args, opts);
			if (r.code === 0) {
				fs.mkdirSync(path.join(wt, "empty"), { recursive: true });
				fs.mkdirSync(path.join(wt, "docs"));
				for (const link of links) fs.symlinkSync(path.dirname(sentinel), link, win ? "junction" : "dir");
				if (hasFile) fs.writeFileSync(file, "keep");
			}
			return r;
		} });
		ageWorktrees(repo.root);
		const report = await runSafeReaper({ cwd: repo.root, exec });
		assert.ok(hasPath(report.reapedWorktrees, wt), JSON.stringify(report));
		assert.equal(reasonFor(report, wt), hasFile ? "leftover-shell" : undefined);
		assert.equal(fs.existsSync(wt), hasFile);
		if (hasFile) {
			assert.equal(fs.readFileSync(file, "utf8"), "keep");
			assert.ok(fs.existsSync(path.join(wt, "empty")));
			for (const link of links) assert.ok(fs.lstatSync(link).isSymbolicLink());
		}
		assert.equal(fs.readFileSync(sentinel, "utf8"), "real install\n");
	});
}

for (const fault of ["dangling-link", "realpath-error", "lstat-error"]) {
	test(`R1-4f: ${fault} prevents real node_modules removal`, async () => {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, "fault", "feat/fault");
		installPackage(wt);
		const nm = path.join(wt, "node_modules");
		let checks = 0;
		let removes = 0;
		ageWorktrees(repo.root);
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }), fsOps: {
			lstatSync(p, ...args) {
				if (norm(p) === norm(nm)) {
					if (fault === "lstat-error") throw Object.assign(new Error("unreadable"), { code: "EACCES" });
					if (++checks === 3 && fault === "dangling-link") {
						fs.renameSync(nm, path.join(wt, "original"));
						fs.symlinkSync(path.join(wt, "missing"), nm, win ? "junction" : "dir");
					}
				}
				return fs.lstatSync(p, ...args);
			},
			realpathSync(p) {
				if (norm(p) === norm(nm) && fault === "realpath-error") throw Object.assign(new Error("unreadable"), { code: "ELOOP" });
				return fs.realpathSync.native(p);
			},
			rmSync(p, opts) {
				if (norm(p) === norm(nm)) removes++;
				return fs.rmSync(p, opts);
			},
		} });
		assert.equal(reasonFor(report, wt), fault === "lstat-error" ? "node-modules-unreadable" : "node-modules-remove-failed", JSON.stringify(report));
		assert.equal(removes, 0);
		assert.ok(fs.existsSync(wt));
		if (fault === "dangling-link") assert.ok(fs.lstatSync(nm).isSymbolicLink());
	});
}

test("R1-4g: real node_modules shared by an active worktree is preserved", async () => {
	resetShared();
	const repo = makeRepo();
	const source = addWt(repo, "source", "feat/source");
	const active = addWt(repo, "active", "feat/active");
	linkNodeModules(active, source);
	ageWorktrees(repo.root);
	const report = await runSafeReaper({ cwd: repo.root, processCwd: active, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.equal(reasonFor(report, source), "node-modules-shared", JSON.stringify(report));
	assert.equal(reasonFor(report, active), "active");
	assert.equal(fs.readFileSync(path.join(active, "node_modules", "pkg", "index.js"), "utf8"), "parent dependency\n");
});

const GUARD_REASONS = {
	active: "active",
	"lease-after-scan": "active-changed",
	"worktree-list-failed": "worktree-list-failed",
	"dirty-under-lock": "dirty",
	"tip-changed": "tip-changed",
};
for (const [guard, expected] of Object.entries(GUARD_REASONS)) {
	test(`R1-4h: ${guard} keeps the worktree and its real node_modules`, async () => {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, "guard", "feat/guard");
		const pkg = installPackage(wt);
		if (guard === "active") getGitLifecycleState().taskProvider = { snapshot: () => ({ paths: [wt], branches: [] }) };
		let lists = 0;
		let leased = false;
		const exec = fakeExec({ merged: [repo.baseSha], onGit: (args) => {
			if (guard === "lease-after-scan" && !leased && args[0] === "rev-parse" && args.some((a) => a.includes("refs/heads/feat/guard"))) {
				leased = true; // another session's lease file lands after the initial scan (as in R1-9a)
				const leasesDir = path.join(repo.root, ".git", "xiegent-leases");
				fs.mkdirSync(leasesDir, { recursive: true });
				fs.writeFileSync(path.join(leasesDir, `${process.pid}-othersess.json`), JSON.stringify({ v: 1, pid: process.pid, sessionToken: "othersess", cwd: wt, paths: [wt], branches: ["feat/guard"], updatedAt: Date.now() }));
			}
			// The second `worktree list` is the one taken under the lifecycle lock, before the final checks.
			if (args[0] !== "worktree" || args[1] !== "list" || ++lists !== 2) return undefined;
			if (guard === "worktree-list-failed") return { code: 1, stdout: "", stderr: "boom" };
			if (guard === "dirty-under-lock") fs.writeFileSync(path.join(wt, "late.txt"), "late\n");
			if (guard === "tip-changed") git(repo.root, "update-ref", "refs/heads/feat/guard", strayCommit(repo, repo.baseSha, "moved"));
			return undefined;
		} });
		ageWorktrees(repo.root);
		const report = await runSafeReaper({ cwd: repo.root, exec });
		assert.equal(reasonFor(report, wt), expected, JSON.stringify(report));
		assert.equal(fs.readFileSync(pkg, "utf8"), "real install\n");
		assert.ok(fs.existsSync(wt));
		assert.ok(branchSha(repo, "feat/guard"));
		resetShared();
	});
}

test("R1-5: cwd / taskProvider / HANDOFF / live lease protect; dead lease is cleaned and worktree reaped", SLOW, async () => {
	resetShared();
	const repo = makeRepo();
	const wtCwd = addWt(repo, "cwd", "feat/cwd");
	const wtProc = addWt(repo, "proc", "feat/proc");
	const wtTask = addWt(repo, "task", "feat/task");
	const wtHandoff = addWt(repo, "handoff", "feat/handoff");
	const wtLease = addWt(repo, "lease", "feat/lease");
	const wtDead = addWt(repo, "dead", "feat/dead");
	const sub = path.join(wtCwd, "sub");
	fs.mkdirSync(sub, { recursive: true });
	// The subdir makes wtCwd dirty only if not ignored — an empty dir is invisible to git, so
	// protection here must come from the cwd rule (canonicalization: /var vs /private/var on macOS).
	assert.equal(canonicalPathForCompare(sub).startsWith(canonicalPathForCompare(wtCwd)), true);

	const st = getGitLifecycleState();
	st.taskProvider = { snapshot: () => ({ paths: [wtTask], branches: ["feat/task"] }) };
	globalThis[HANDOFF] = { tasks: [{ state: { worktree: { path: wtHandoff, branch: "feat/handoff" } } }], seq: 1 };

	const leasesDir = path.join(repo.root, ".git", "xiegent-leases");
	fs.mkdirSync(leasesDir, { recursive: true });
	const liveLease = path.join(leasesDir, `${process.pid}-live.json`);
	fs.writeFileSync(liveLease, JSON.stringify({ v: 1, pid: process.pid, sessionToken: "live", cwd: wtLease, paths: [wtLease], branches: ["feat/lease"], updatedAt: 1 }));
	const deadLease = path.join(leasesDir, "424242-dead.json");
	fs.writeFileSync(deadLease, JSON.stringify({ v: 1, pid: 424242, sessionToken: "dead", cwd: wtDead, paths: [wtDead], branches: ["feat/dead"], updatedAt: 1 }));

	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({
		cwd: sub,
		processCwd: wtProc,
		exec: fakeExec({ merged: [repo.baseSha] }),
		pidAlive: (pid) => pid !== 424242,
	});
	for (const wt of [wtCwd, wtProc, wtTask, wtHandoff, wtLease])
		assert.equal(fs.existsSync(wt), true, `${wt} must be protected: ${JSON.stringify(report)}`);
	assert.equal(fs.existsSync(repo.root), true, "main worktree preserved");
	assert.equal(fs.existsSync(wtDead), false, `dead-lease worktree reaped: ${JSON.stringify(report)}`);
	assert.equal(fs.existsSync(deadLease), false, "dead-PID lease file cleaned");
	assert.equal(fs.existsSync(liveLease), true, "live lease file untouched");
	resetShared();
});

test("R1-6: EBUSY worktree remove restores the node_modules link and the pass continues", async () => {
	resetShared();
	const repo = makeRepo();
	const wtLocked = addWt(repo, "locked", "feat/locked");
	linkNodeModules(wtLocked, repo.root);
	const wtClean = addWt(repo, "clean", "feat/clean");
	const exec = fakeExec({
		merged: [repo.baseSha],
		onGit: (args) => {
			if (args[0] === "worktree" && args[1] === "remove" && args.some((a) => norm(a) === norm(wtLocked)))
				return { code: 1, stdout: "", stderr: "EBUSY: resource busy", errorCode: "EBUSY" };
			return undefined;
		},
	});
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec });
	assert.equal(fs.existsSync(wtLocked), true, JSON.stringify(report));
	assert.equal(fs.lstatSync(path.join(wtLocked, "node_modules")).isSymbolicLink(), true, "link restored after failed remove");
	assert.ok(branchSha(repo, "feat/locked"));
	assert.equal(fs.existsSync(wtClean), false, "other worktree still reaped");
	assert.equal(branchSha(repo, "feat/clean"), undefined);
});

test("R1-7: dash-prefixed branch names and worktree paths cannot inject git options", async () => {
	resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/heads/-D-inject", repo.baseSha);
	git(repo.root, "update-ref", "refs/heads/--help", repo.baseSha);
	const dashWt = path.join(tmp, `-f${++seq}`);
	git(repo.root, "worktree", "add", "-q", "-b", "feat/dashpath", dashWt, "HEAD");
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	ageBranchLog(repo, "-D-inject");
	ageBranchLog(repo, "--help");
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ ghError: true }) });
	assert.equal(gitOk(repo.root, "show-ref", "--verify", "refs/heads/-D-inject"), false, JSON.stringify(report));
	assert.equal(gitOk(repo.root, "show-ref", "--verify", "refs/heads/--help"), false, JSON.stringify(report));
	assert.equal(fs.existsSync(dashWt), false, "worktree remove -- <path> reaped the -f path");
	assert.ok(branchSha(repo, "main"), "main never touched");
});

test("R1-9a: activation lease landing after the initial scan stops the delete (active-changed)", async () => {
	resetShared();
	const repo = makeRepo();
	const wtRace = addWt(repo, "race", "feat/race");
	let activated = false;
	const exec = fakeExec({
		merged: [repo.baseSha],
		onGit: (args) => {
			if (!activated && args[0] === "rev-parse" && args.some((a) => a.includes("refs/heads/feat/race"))) {
				activated = true;
				// Another process's session: it publishes its own lease file. This must not call this
				// process's writeSessionLease reentrantly (the shared state.mutex serializes it with
				// the running reaper); cross-process activation is the lease file on disk.
				const leasesDir = path.join(repo.root, ".git", "xiegent-leases");
				fs.mkdirSync(leasesDir, { recursive: true });
				const leasePath = path.join(leasesDir, `${process.pid}-othersess.json`);
				fs.writeFileSync(`${leasePath}.tmp`, JSON.stringify({ v: 1, pid: process.pid, sessionToken: "othersess", cwd: wtRace, paths: [wtRace], branches: ["feat/race"], updatedAt: Date.now() }));
				fs.renameSync(`${leasePath}.tmp`, leasePath);
			}
			return undefined;
		},
	});
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec });
	assert.equal(activated, true);
	assert.equal(fs.existsSync(wtRace), true, JSON.stringify(report));
	assert.equal(reasonFor(report, wtRace), "active-changed", JSON.stringify(report.skipped));
	assert.ok(branchSha(repo, "feat/race"));
});

test("R1-9b: external commit C2 after the last check survives via update-ref CAS (tip-changed)", async () => {
	resetShared();
	const repo = makeRepo();
	const wtRace = addWt(repo, "cas", "feat/cas");
	let c2;
	const exec = fakeExec({
		merged: [repo.baseSha],
		onGit: (args) => {
			if (!c2 && args[0] === "update-ref") {
				c2 = strayCommit(repo, repo.baseSha, "C2 pushed in externally");
				git(repo.root, "update-ref", "refs/heads/feat/cas", c2);
			}
			return undefined;
		},
	});
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec });
	assert.ok(c2, "race hook ran");
	assert.equal(branchSha(repo, "feat/cas"), c2, `C2 must survive the CAS delete: ${JSON.stringify(report)}`);
	assert.ok(report.skipped.some((s) => s.reason === "tip-changed"), JSON.stringify(report.skipped));
	assert.equal(fs.existsSync(wtRace), false, "the (clean, merged-tip) worktree itself was removed");
});

test("R1-9b2: a lease arriving during worktree remove preserves the branch (post-remove active re-read)", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "postremove", "feat/post");
	let planted = false;
	const exec = fakeExec({
		merged: [repo.baseSha],
		onGit: (args) => {
			if (!planted && args[0] === "worktree" && args[1] === "remove" && args.some((a) => norm(a) === norm(wt))) {
				planted = true;
				const leasesDir = path.join(repo.root, ".git", "xiegent-leases");
				fs.mkdirSync(leasesDir, { recursive: true });
				fs.writeFileSync(path.join(leasesDir, `${process.pid}-postremove.json`), JSON.stringify({ v: 1, pid: process.pid, sessionToken: "postremove", cwd: repo.root, paths: [], branches: ["feat/post"], updatedAt: Date.now() }));
			}
			return undefined;
		},
	});
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec });
	assert.equal(planted, true);
	assert.equal(fs.existsSync(wt), false, "worktree removal itself already succeeded");
	assert.equal(branchSha(repo, "feat/post"), repo.baseSha, `branch protected after remove must survive CAS: ${JSON.stringify(report)}`);
	assert.equal(report.reapedBranches.includes("feat/post"), false);
	assert.ok(report.skipped.some((s) => s.target === "feat/post" && s.reason === "active-changed"), JSON.stringify(report.skipped));
});

test("R1-9b3: an unreadable lease arriving during remove aborts the rest of the pass", async () => {
	resetShared();
	const repo = makeRepo();
	const wt1 = addWt(repo, "abort1", "feat/abort1");
	const wt2 = addWt(repo, "abort2", "feat/abort2");
	let planted = false;
	const exec = fakeExec({
		merged: [repo.baseSha],
		onGit: (args) => {
			if (!planted && args[0] === "worktree" && args[1] === "remove") {
				planted = true;
				const leasesDir = path.join(repo.root, ".git", "xiegent-leases");
				fs.mkdirSync(leasesDir, { recursive: true });
				fs.writeFileSync(path.join(leasesDir, "999-broken.json"), "{oops");
			}
			return undefined;
		},
	});
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const report = await runSafeReaper({ cwd: repo.root, exec });
	const gone = [wt1, wt2].filter((p) => !fs.existsSync(p));
	assert.equal(gone.length, 1, `only the in-flight worktree may be gone: ${JSON.stringify(report)}`);
	assert.ok(branchSha(repo, "feat/abort1"), "no branch is deleted once leases are unreadable");
	assert.ok(branchSha(repo, "feat/abort2"));
	assert.ok(report.skipped.some((s) => s.reason === "lease-unreadable"), JSON.stringify(report.skipped));
});

test("R1-9c: reaper never touches an existing lifecycle lock (alive / dead / 0-byte)", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "lockskip", "feat/lockskip");
	const lockPath = path.join(repo.root, ".git", "xiegent-lifecycle.lock");

	const alive = JSON.stringify({ v: 1, pid: process.pid, token: "owner-a", role: "reaper", createdAt: Date.now() });
	fs.writeFileSync(lockPath, alive);
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	let report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.deepEqual(report.reapedWorktrees, []);
	assert.ok(report.skipped.some((s) => s.reason === "lifecycle-locked"), JSON.stringify(report));
	assert.equal(fs.readFileSync(lockPath, "utf8"), alive, "non-owner must not unlink/rename the lock");
	assert.equal(fs.existsSync(wt), true);

	// A dead owner's lock younger than STALE_LOCK_MIN_AGE_MS stays (#83 reclaims only older ones;
	// tests/git-lifecycle-stale-lock.test.mjs covers the reclaim).
	const dead = JSON.stringify({ v: 1, pid: 424242, token: "owner-dead", role: "reaper", createdAt: Date.now() });
	fs.writeFileSync(lockPath, dead);
	report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }), pidAlive: (p) => p !== 424242 });
	assert.ok(report.skipped.some((s) => s.reason === "stale-lifecycle-lock"), JSON.stringify(report));
	assert.equal(fs.readFileSync(lockPath, "utf8"), dead, "a young dead owner's lock is never moved by the reaper");
	assert.equal(fs.existsSync(wt), true);

	fs.writeFileSync(lockPath, "");
	report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.ok(report.skipped.some((s) => s.reason === "lifecycle-locked"), JSON.stringify(report));
	assert.equal(fs.existsSync(lockPath), true);
	fs.unlinkSync(lockPath);
});

test("R1-9d: writeSessionLease lock barrier — busy/stale rollback, worktree-reaped, prior lease restore", async () => {
	resetShared();
	const repo = makeRepo();
	const common = path.join(repo.root, ".git");
	const lockPath = path.join(common, "xiegent-lifecycle.lock");
	const leasesDir = path.join(common, "xiegent-leases");
	const leaseFile = (tok) => path.join(leasesDir, `${process.pid}-${tok}.json`);

	const ok = await writeSessionLease({ cwd: repo.root, paths: [repo.root], branches: ["main"], mustExistPaths: [repo.root], sessionToken: "tok1" });
	assert.deepEqual(ok, { ok: true });
	assert.equal(fs.existsSync(leaseFile("tok1")), true);
	assert.equal(fs.existsSync(lockPath), false, "lock released after barrier check");

	// Alive foreign lock: activation refused without the lock, prior lease content restored, lock untouched.
	const alive = JSON.stringify({ v: 1, pid: process.pid, token: "foreign", role: "reaper", createdAt: Date.now() });
	fs.writeFileSync(lockPath, alive);
	const busy = await writeSessionLease({ cwd: repo.root, paths: ["/elsewhere"], branches: [], sessionToken: "tok1", lockTimeoutMs: 60 });
	assert.equal(busy.ok, false);
	assert.equal(busy.reason, "lifecycle-lock-busy");
	assert.equal(busy.lockPath, lockPath);
	assert.deepEqual(JSON.parse(fs.readFileSync(leaseFile("tok1"), "utf8")).paths, [repo.root], "provisional lease entries rolled back");
	assert.equal(fs.readFileSync(lockPath, "utf8"), alive);

	// Dead-PID lock younger than STALE_LOCK_MIN_AGE_MS: still no lockless activation.
	const dead = JSON.stringify({ v: 1, pid: 424242, token: "dead-owner", role: "reaper", createdAt: Date.now() });
	fs.writeFileSync(lockPath, dead);
	const stale = await writeSessionLease({ cwd: repo.root, paths: [repo.root], branches: [], sessionToken: "tok3", lockTimeoutMs: 60, pidAlive: (p) => p !== 424242 });
	assert.equal(stale.ok, false);
	assert.equal(stale.reason, "stale-lifecycle-lock");
	assert.equal(fs.existsSync(leaseFile("tok3")), false, "new provisional lease removed on rollback");
	assert.equal(fs.readFileSync(lockPath, "utf8"), dead, "stale lock left in place");

	// 0-byte corrupt lock: busy, not stale.
	fs.writeFileSync(lockPath, "");
	const corrupt = await writeSessionLease({ cwd: repo.root, paths: [repo.root], branches: [], sessionToken: "tok4", lockTimeoutMs: 60 });
	assert.equal(corrupt.ok, false);
	assert.equal(corrupt.reason, "lifecycle-lock-busy");
	fs.unlinkSync(lockPath);

	// Lock acquired only after the worktree vanished: worktree-reaped.
	const gone = await writeSessionLease({ cwd: repo.root, paths: [path.join(repo.root, "nope")], branches: [], mustExistPaths: [path.join(repo.root, "nope")], sessionToken: "tok5" });
	assert.equal(gone.ok, false);
	assert.equal(gone.reason, "worktree-reaped");
	assert.equal(fs.existsSync(leaseFile("tok5")), false);
	assert.equal(fs.existsSync(lockPath), false, "our own lock released");
});

test("R1-9d2: concurrent same-process leases serialize through state.mutex (A's rollback cannot clobber B)", async () => {
	resetShared();
	const repo = makeRepo();
	const common = path.join(repo.root, ".git");
	const lockPath = path.join(common, "xiegent-lifecycle.lock");
	const leaseFile = path.join(common, "xiegent-leases", `${process.pid}-shared.json`);
	fs.writeFileSync(lockPath, JSON.stringify({ v: 1, pid: process.pid, token: "foreign", role: "reaper", createdAt: Date.now() }));
	const markerA = path.join(repo.root, "lease-a");
	const markerB = path.join(repo.root, "lease-b");
	// Both calls start together; the foreign lock goes away only after A has timed out and rolled
	// back (not on a wall-clock timer, which a loaded machine can fire before A's first lock try).
	const pendingA = writeSessionLease({ cwd: repo.root, paths: [markerA], branches: ["feat/a"], sessionToken: "shared", lockTimeoutMs: 60 });
	const pendingB = writeSessionLease({ cwd: repo.root, paths: [markerB], branches: ["feat/b"], sessionToken: "shared", lockTimeoutMs: 4000 });
	const a = await pendingA;
	try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
	const b = await pendingB;
	assert.equal(a.ok, false);
	assert.equal(b.ok, true, JSON.stringify(b));
	assert.equal(fs.existsSync(leaseFile), true, "B's confirmed lease must still be on disk after A timed out");
	// Union lease (Finding 1): B's confirmed path plus the call cwd, never A's rolled-back entry.
	assert.deepEqual(JSON.parse(fs.readFileSync(leaseFile, "utf8")).paths, [markerB, repo.root]);
});

test("R1-9e: exit-time lock release only when no mutating git is in flight and the token matches", () => {
	const lockPath = path.join(tmp, `lock${++seq}.json`);
	fs.writeFileSync(lockPath, JSON.stringify({ v: 1, pid: process.pid, token: "mine", role: "reaper", createdAt: 1 }));
	assert.equal(tryReleaseLifecycleLockOnExit(lockPath, "mine", 1), false);
	assert.equal(fs.existsSync(lockPath), true, "inFlightMutatingGit>0 keeps the lock so orphans cannot race a new owner");
	assert.equal(tryReleaseLifecycleLockOnExit(lockPath, "someone-else", 0), false);
	assert.equal(fs.existsSync(lockPath), true, "A/B cross-talk: another token's lock is never removed");
	assert.equal(tryReleaseLifecycleLockOnExit(lockPath, "mine", 0), true);
	assert.equal(fs.existsSync(lockPath), false);
});

test("taskProvider failure and unreadable lease abort the whole pass (fail-closed)", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "failclosed", "feat/failclosed");
	const st = getGitLifecycleState();
	st.taskProvider = { snapshot: () => { throw new Error("registry gone"); } };
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	let report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.equal(fs.existsSync(wt), true, JSON.stringify(report));
	assert.deepEqual(report.reapedWorktrees, []);
	st.taskProvider = undefined;

	const leasesDir = path.join(repo.root, ".git", "xiegent-leases");
	fs.mkdirSync(leasesDir, { recursive: true });
	fs.writeFileSync(path.join(leasesDir, "123-broken.json"), "{not json");
	report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.equal(fs.existsSync(wt), true, JSON.stringify(report));
	assert.ok(report.skipped.some((s) => s.reason === "lease-unreadable"), JSON.stringify(report.skipped));
	resetShared();
});

test("containsGhPrMergeExecution: real executions only, not echoes or comments", () => {
	assert.equal(containsGhPrMergeExecution("gh pr merge 42 --squash --delete-branch"), true);
	assert.equal(containsGhPrMergeExecution("gh pr checks 1 && gh pr merge 1 --squash"), true);
	assert.equal(containsGhPrMergeExecution('echo "gh pr merge 42"'), false);
	assert.equal(containsGhPrMergeExecution("# gh pr merge 42\necho hi"), false);
	assert.equal(containsGhPrMergeExecution("echo done # gh pr merge 42"), false);
	assert.equal(containsGhPrMergeExecution("gh pr view 42"), false);
});

test("R3: detectGitDrift is silent when clean and in sync", async () => {
	resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	const drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.deepEqual(
		{ hasDrift: drift.hasDrift, behind: drift.behind, unpushedWt: drift.unpushedWt, dirtyWt: drift.dirtyWt, unknownWt: drift.unknownWt },
		{ hasDrift: false, behind: 0, unpushedWt: 0, dirtyWt: 0, unknownWt: 0 },
	);
	assert.equal(drift.badgeText, undefined);
	assert.equal(drift.contextBlock, undefined);
	assert.equal(DRIFT_STATUS_KEY, "xiegent-git-drift");
	assert.equal(MAX_DRIFT_BADGE_CHARS, 48);
	assert.equal(MAX_DRIFT_ITEMS, 5);
	assert.equal(MAX_DRIFT_BLOCK_BYTES, 600);
	assert.equal(MAX_SCANNED_WORKTREES, 20);
});

test("R3-2 core: behind + unpushed worktree badge and context block", async () => {
	resetShared();
	const repo = makeRepo();
	const wtFeat = addWt(repo, "feat", "feat/login");
	fs.writeFileSync(path.join(wtFeat, "feat.txt"), "f\n");
	git(wtFeat, "add", "-A");
	git(wtFeat, "commit", "-q", "-m", "feat work");
	fs.writeFileSync(path.join(repo.root, "second.txt"), "2\n");
	git(repo.root, "add", "-A");
	git(repo.root, "commit", "-q", "-m", "second");
	const main2 = git(repo.root, "rev-parse", "HEAD");
	git(repo.root, "update-ref", "refs/remotes/origin/main", main2);
	git(repo.root, "reset", "-q", "--hard", repo.baseSha);

	const drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.equal(drift.behind, 1, JSON.stringify(drift));
	assert.equal(drift.unpushedWt, 1, JSON.stringify(drift));
	assert.equal(drift.dirtyWt, 0);
	assert.equal(drift.badgeText, "git: main ↓1 · 미푸시 wt 1");
	assert.ok(drift.badgeText.length <= MAX_DRIFT_BADGE_CHARS);
	assert.ok(drift.contextBlock.startsWith("<xiegent-git-drift>"));
	assert.ok(drift.contextBlock.endsWith("</xiegent-git-drift>"));
	assert.ok(Buffer.byteLength(drift.contextBlock, "utf8") <= MAX_DRIFT_BLOCK_BYTES);
	assert.ok(drift.contextBlock.includes("(feat/login): 1 unpushed commit"), drift.contextBlock);
	assert.ok(drift.contextBlock.includes("(main): 1 commit behind"), drift.contextBlock);
});

test("R3-5 core: corrupt .git/index counts unknownWt and the scan continues", SLOW, async () => {
	resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	const wtBroken = addWt(repo, "broken", "feat/corrupt");
	const idxRel = git(wtBroken, "rev-parse", "--git-path", "index");
	fs.writeFileSync(path.resolve(wtBroken, idxRel), "this is not a git index\n");
	const wtDirty = addWt(repo, "okdirty", "feat/ok");
	fs.writeFileSync(path.join(wtDirty, "x.txt"), "dirty\n");

	const drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.equal(drift.hasDrift, true);
	assert.equal(drift.behind, 0, JSON.stringify(drift));
	assert.equal(drift.unpushedWt, 0, JSON.stringify(drift));
	assert.equal(drift.dirtyWt, 1, JSON.stringify(drift));
	assert.equal(drift.unknownWt, 1, JSON.stringify(drift));
	assert.equal(drift.badgeText, "git: 미커밋 wt 1 · 확인실패 wt 1");
	assert.ok(drift.contextBlock.includes("1 check-failed worktree"), drift.contextBlock);
	assert.ok(drift.contextBlock.includes(`(${path.basename(wtBroken)})`) || drift.contextBlock.includes("(feat/corrupt): status check failed"), drift.contextBlock);
	assert.ok(drift.contextBlock.includes("(feat/corrupt): status check failed"), drift.contextBlock);
	assert.ok(drift.contextBlock.includes("(feat/ok): 1 uncommitted file"), drift.contextBlock);
});

test("R3: failed worktree list surfaces as unknownWt=1 instead of silent zero", async () => {
	resetShared();
	const repo = makeRepo();
	const exec = fakeExec({ onGit: (args) => (args[0] === "worktree" ? { code: 1, stdout: "", stderr: "boom" } : undefined) });
	const drift = await detectGitDrift({ cwd: repo.root, exec });
	assert.equal(drift.unknownWt, 1, JSON.stringify(drift));
	assert.equal(drift.hasDrift, true);
	assert.ok(drift.contextBlock.includes("status check failed"), drift.contextBlock);
});

test("R3: more than MAX_DRIFT_ITEMS dirty worktrees fold into the omitted line under 600 bytes", SLOW, async () => {
	resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	for (let i = 0; i < 6; i++) {
		const wt = addWt(repo, `many${i}`, `feat/m${i}`);
		fs.writeFileSync(path.join(wt, "dirty.txt"), "d\n");
	}
	const drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.equal(drift.dirtyWt, 6, JSON.stringify(drift));
	const itemLines = drift.contextBlock.split("\n").filter((l) => l.startsWith("- ") && !/^- \d+ more worktrees?$/.test(l));
	assert.ok(itemLines.length <= MAX_DRIFT_ITEMS, drift.contextBlock);
	assert.ok(drift.contextBlock.includes("- 1 more worktree"), drift.contextBlock);
	assert.ok(Buffer.byteLength(drift.contextBlock, "utf8") <= MAX_DRIFT_BLOCK_BYTES, drift.contextBlock);
	assert.ok(drift.contextBlock.endsWith("</xiegent-git-drift>"));
});

test("R3: current-worktree behind-probe failure counts unknownWt even beyond the 20-worktree scan cap", async () => {
	resetShared();
	const sha = "a".repeat(40);
	const wtPath = (i) => path.join(tmp, `fakewt${i}`);
	const toks = [];
	for (let i = 1; i <= 21; i++) toks.push(`worktree ${wtPath(i)}`, `HEAD ${sha}`, `branch refs/heads/feat/w${i}`, "");
	const porcelain = toks.join("\0");
	const fakeDriftExec = async (bin, args) => {
		if (bin === "gh") return { code: 0, stdout: "[]", stderr: "" };
		const a = args.join(" ");
		if (args[0] === "worktree") return { code: 0, stdout: porcelain, stderr: "" };
		if (a.includes("--git-common-dir")) return { code: 0, stdout: path.join(tmp, "fake-common") + "\n", stderr: "" };
		if (a.includes("--git-dir")) return { code: 0, stdout: ".git\n", stderr: "" };
		if (a.includes("status")) return { code: 0, stdout: "", stderr: "" };
		if (args[0] === "rev-list" && a.includes("HEAD..refs/remotes/origin/main")) return { code: 128, stdout: "", stderr: "bad revision" };
		if (args[0] === "rev-list") return { code: 0, stdout: "0\n", stderr: "" };
		if (a.includes("@{upstream}")) return { code: 1, stdout: "", stderr: "no upstream" };
		if (a.includes("--abbrev-ref")) return { code: 0, stdout: "feat/w21\n", stderr: "" };
		if (a.includes("--verify") && a.includes("refs/remotes/origin/main^{commit}")) return { code: 0, stdout: sha + "\n", stderr: "" };
		if (a.includes("--verify")) return { code: 1, stdout: "", stderr: "" };
		return { code: 1, stdout: "", stderr: "unhandled " + a };
	};
	const drift = await detectGitDrift({ cwd: wtPath(21), exec: fakeDriftExec });
	assert.equal(drift.unknownWt, 1, JSON.stringify(drift));
	assert.equal(drift.hasDrift, true);
	assert.equal(drift.dirtyWt, 0);
	assert.equal(drift.unpushedWt, 0);
	assert.ok(drift.badgeText.includes("확인실패 wt 1"), drift.badgeText);
	assert.ok(drift.contextBlock.includes("(feat/w21): status check failed"), drift.contextBlock);
	// Deduplicated when the current worktree is inside the scanned window: still exactly one.
	const driftScanned = await detectGitDrift({ cwd: wtPath(1), exec: fakeDriftExec });
	assert.equal(driftScanned.unknownWt, 1, JSON.stringify(driftScanned));
});

test("R3-3 core: sanitizeDriftField redacts before truncation, strips controls/NUL, escapes XML", () => {
	const ghToken = "gh" + "p_" + "A".repeat(24);
	// A secret straddling the truncation boundary must be masked on the whole raw string first.
	const out = sanitizeDriftField("z".repeat(29) + "-" + ghToken, 40);
	assert.equal(out.includes("ghp_"), false, out);
	assert.equal(out.includes("AAAA"), false, out);
	assert.equal(sanitizeDriftField("a b<script>&", 40), "ab&lt;script&gt;&amp;");
	const long = sanitizeDriftField("y".repeat(40_000), 40);
	assert.ok([...long].length <= 40, `code points ${[...long].length}`);
	assert.ok(long.endsWith("…"));
});

test("Finding 1: activating child B keeps earlier active child A leased; releasing A reaps only A", async () => {
	resetShared();
	const repo = makeRepo();
	const wtA = addWt(repo, "fa", "feat/f1-a");
	const wtB = addWt(repo, "fb", "feat/f1-b");
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = repo.root; // lead cwd of parent P
	try {
		const r1 = await writeSessionLease({ cwd: repo.root, paths: [wtA], branches: ["feat/f1-a"], mustExistPaths: [wtA] });
		assert.equal(r1.ok, true, JSON.stringify(r1));
		const r2 = await writeSessionLease({ cwd: wtB, paths: [wtB], branches: ["feat/f1-b"], mustExistPaths: [wtB] });
		assert.equal(r2.ok, true, JSON.stringify(r2));
		// Another process's reaper: no taskProvider here, only the on-disk lease can protect A and B.
		st.taskProvider = undefined;
		st.mergedPrCache = undefined;
		ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
		assert.equal(fs.existsSync(wtA), true, `A must survive B's activation: ${JSON.stringify(report)}`);
		assert.equal(fs.existsSync(wtB), true, JSON.stringify(report));
		assert.ok(branchSha(repo, "feat/f1-a"));
		assert.ok(branchSha(repo, "feat/f1-b"));
		// Closing A releases only A's entries; B stays protected.
		await releaseSessionLeaseEntries({ cwd: repo.root, paths: [wtA], branches: ["feat/f1-a"] });
		st.mergedPrCache = undefined;
		const report2 = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
		assert.equal(fs.existsSync(wtA), false, `released A must be reaped: ${JSON.stringify(report2)}`);
		assert.equal(branchSha(repo, "feat/f1-a"), undefined);
		assert.equal(fs.existsSync(wtB), true, JSON.stringify(report2));
		assert.ok(branchSha(repo, "feat/f1-b"));
	} finally {
		st.leasedCwd = savedLeasedCwd;
		resetShared();
	}
});

function ownLeaseFile(repoRoot) {
	const dir = path.join(repoRoot, ".git", "xiegent-leases");
	const name = fs.readdirSync(dir).find((n) => n.startsWith(`${process.pid}-`) && n.endsWith(".json"));
	return name ? path.join(dir, name) : undefined;
}

test("lease-release input 4: prune drops stale entries, keeps lead cwd + snapshot, then the reaper reaps the stale worktree", async () => {
	resetShared();
	const repo = makeRepo();
	const wtStale = addWt(repo, "stale", "feat/stale");
	const wtActive = addWt(repo, "active", "feat/active");
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = repo.root;
	try {
		const r = await writeSessionLease({ cwd: repo.root, paths: [wtStale, wtActive], branches: ["feat/stale", "feat/active"], mustExistPaths: [wtStale, wtActive] });
		assert.equal(r.ok, true, JSON.stringify(r));
		st.taskProvider = { snapshot: () => ({ paths: [wtActive], branches: ["feat/active"] }) };
		await pruneSessionLease({ cwd: repo.root });
		const rec = JSON.parse(fs.readFileSync(ownLeaseFile(repo.root), "utf8"));
		assert.equal(hasPath(rec.paths, repo.root), true, `lead cwd kept: ${JSON.stringify(rec)}`);
		assert.equal(hasPath(rec.paths, wtActive), true, `snapshot path kept: ${JSON.stringify(rec)}`);
		assert.equal(hasPath(rec.paths, wtStale), false, `stale path dropped: ${JSON.stringify(rec)}`);
		assert.deepEqual(rec.branches, ["feat/active"]);
		st.mergedPrCache = undefined;
		ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }) });
		assert.equal(fs.existsSync(wtStale), false, `pruned stale worktree reaped: ${JSON.stringify(report)}`);
		assert.equal(fs.existsSync(wtActive), true, JSON.stringify(report));
	} finally {
		st.leasedCwd = savedLeasedCwd;
		resetShared();
	}
});

test("lease-release input 6: prune and release are no-ops on missing/corrupt/wrong-shape lease files", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "corrupt", "feat/corrupt-lease");
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = repo.root;
	try {
		await pruneSessionLease({ cwd: repo.root }); // no lease file at all
		const r = await writeSessionLease({ cwd: repo.root, paths: [wt], branches: ["feat/corrupt-lease"], mustExistPaths: [wt] });
		assert.equal(r.ok, true, JSON.stringify(r));
		const file = ownLeaseFile(repo.root);
		for (const bad of ["not json{{{", JSON.stringify({ v: 2, cwd: 42 }), JSON.stringify([1, 2])]) {
			fs.writeFileSync(file, bad);
			await pruneSessionLease({ cwd: repo.root });
			await releaseSessionLeaseEntries({ cwd: repo.root, paths: [wt], branches: ["feat/corrupt-lease"] });
			assert.equal(fs.readFileSync(file, "utf8"), bad, "a corrupt lease is left untouched, never throws");
		}
		fs.rmSync(file);
		await pruneSessionLease({ cwd: repo.root });
		assert.equal(fs.existsSync(file), false, "prune does not recreate a missing lease");
	} finally {
		st.leasedCwd = savedLeasedCwd;
		resetShared();
	}
});

test("lease-release input 6b: prune leaves the lease untouched when the active snapshot throws or is malformed", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "snapfail", "feat/snapfail");
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = repo.root;
	try {
		const r = await writeSessionLease({ cwd: repo.root, paths: [wt], branches: ["feat/snapfail"], mustExistPaths: [wt] });
		assert.equal(r.ok, true, JSON.stringify(r));
		const file = ownLeaseFile(repo.root);
		const before = fs.readFileSync(file, "utf8");
		for (const bad of [
			() => { throw new Error("snapshot boom"); },
			() => null,
			() => ({ paths: "nope", branches: [] }),
			() => ({ paths: [42], branches: [] }),
		]) {
			st.taskProvider = { snapshot: bad };
			await pruneSessionLease({ cwd: repo.root });
			assert.equal(fs.readFileSync(file, "utf8"), before, "a failed/malformed snapshot must not read as nothing-active");
		}
	} finally {
		st.leasedCwd = savedLeasedCwd;
		resetShared();
	}
});

// #7: a branch forcibly checked out twice is not exclusively owned by either tree.
test("same branch in two worktrees keeps both checkouts and their shared ref", async () => {
	resetShared();
	const repo = makeRepo();
	const name = "feat/shared-ref";
	const first = addWt(repo, "first", name);
	const second = path.join(tmp, `wt${++seq}-second`);
	git(repo.root, "worktree", "add", "--force", second, name);
	ageWorktrees(repo.root);
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec({ merged: [repo.baseSha] }), processCwd: second });
	assert.equal(branchSha(repo, name), repo.baseSha, JSON.stringify(report));
	assert.equal(fs.existsSync(first), true);
	assert.equal(fs.existsSync(second), true);
	assert.equal(reasonFor(report, first), "branch-checked-out-elsewhere");
});

test("a peer checking out the branch after worktree removal keeps its ref", async () => {
	resetShared();
	const repo = makeRepo();
	const name = "feat/new-peer";
	const first = addWt(repo, "first", name);
	const second = path.join(tmp, `wt${++seq}-joined`);
	ageWorktrees(repo.root);
	const exec = fakeExec({ merged: [repo.baseSha], onGit: async (args, opts) => {
		if (args[0] !== "worktree" || args[1] !== "remove") return;
		const result = await defaultExecRunner("git", args, opts);
		if (result.code === 0) git(repo.root, "worktree", "add", "-q", second, name);
		return result;
	} });
	const report = await runSafeReaper({ cwd: repo.root, exec });
	assert.ok(hasPath(report.reapedWorktrees, first), JSON.stringify(report));
	assert.equal(branchSha(repo, name), repo.baseSha, JSON.stringify(report));
	assert.equal(git(second, "rev-parse", "HEAD"), repo.baseSha);
	assert.equal(reasonFor(report, name), "branch-checked-out-elsewhere");
});

test("a new same-ref peer visible at the last pre-remove check keeps both worktrees", async () => {
	resetShared();
	const repo = makeRepo();
	const name = "feat/pre-remove-peer";
	const first = addWt(repo, "first", name);
	const peer = path.join(tmp, `wt${++seq}-joined`);
	let tipReads = 0;
	const exec = fakeExec({ merged: [repo.baseSha], onGit: (args) => {
		if (args[0] === "rev-parse" && args.includes(`refs/heads/${name}^{commit}`) && ++tipReads === 2)
			git(repo.root, "worktree", "add", "--force", peer, name);
	} });
	const report = await runSafeReaper({ cwd: repo.root, exec, readActivityMs: () => 1 });
	assert.equal(tipReads, 2);
	assert.equal(fs.existsSync(first), true, JSON.stringify(report));
	assert.equal(git(peer, "rev-parse", "HEAD"), repo.baseSha);
	assert.equal(branchSha(repo, name), repo.baseSha);
	assert.equal(reasonFor(report, first), "branch-checked-out-elsewhere");
});
