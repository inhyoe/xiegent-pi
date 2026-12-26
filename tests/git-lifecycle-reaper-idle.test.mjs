// #95: the Safe Reaper keeps a worktree another agent may be using. A worktree with recent
// activity is not a candidate, and a branch with no commit of its own is "not started" (longer
// idle limit) rather than "merged". Real temp git repositories; the clock and the activity time
// are injected through options (`now`, `readActivityMs`, `fsOps`), never environment variables,
// and real activity is aged with utimes (tests/worktree-idle.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
// Namespace import: on main (before #95) the new exports are absent, and the first test still
// runs and fails for the real reason (the fresh worktree is reaped) instead of a link error.
import * as gl from "../extensions/shared/git-lifecycle.ts";
import { tmpDir } from "./tmp.mjs";
import { DAY, HOUR, ageWorktree, ageWorktrees } from "./worktree-idle.mjs";

const tmp = tmpDir("xg-git-lifecycle-idle-");
let seq = 0;
const HANDOFF = Symbol.for("xiegent.task.handoff");

const norm = (p) => String(p).split("\\").join("/").toLowerCase();
const hasPath = (list, p) => list.some((x) => norm(x) === norm(p));
const reasonFor = (report, p) => report.skipped.find((s) => norm(s.target) === norm(p))?.reason;
const insideOrEqual = (p, dir) => norm(p) === norm(dir) || norm(p).startsWith(`${norm(dir)}/`);

function resetShared() {
	const st = gl.getGitLifecycleState();
	st.taskProvider = undefined;
	st.mergedPrCache = undefined;
	delete globalThis[HANDOFF];
}

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function branchSha(repo, branch) {
	try {
		return git(repo.root, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
	} catch {
		return undefined;
	}
}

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
	git(root, "update-ref", "refs/remotes/origin/main", baseSha);
	return { root, baseSha };
}

function addWt(repo, name, branch, start = "HEAD") {
	const wt = path.join(tmp, `wt${++seq}-${name}`);
	git(repo.root, "worktree", "add", "-q", "-b", branch, wt, start);
	return fs.realpathSync.native(wt);
}

/** A worktree whose branch has one commit of its own, already in origin/main (a merged, started branch). */
function addMergedStartedWt(repo, name, branch) {
	const wt = addWt(repo, name, branch);
	fs.writeFileSync(path.join(wt, `${name}.txt`), `${name}\n`);
	git(wt, "add", "-A");
	git(wt, "commit", "-q", "-m", `${name} work`);
	const tip = git(wt, "rev-parse", "HEAD");
	git(repo.root, "update-ref", "refs/remotes/origin/main", tip);
	return { wt, tip };
}

/** gh is offline: merge proof is origin/main ancestry only. */
const exec = async (bin, args, opts) => {
	if (bin === "gh") return { code: 1, stdout: "", stderr: "offline", errorCode: "ENOENT" };
	return gl.defaultExecRunner(bin, args, opts);
};

const worktreeGitDir = (wt) => git(wt, "rev-parse", "--path-format=absolute", "--git-dir");

test("#95: a clean worktree just cut from main HEAD (no commits) is not reaped", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "fresh", "feat/fresh-worker");
	const report = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.equal(fs.existsSync(wt), true, `a working agent's fresh folder must survive: ${JSON.stringify(report)}`);
	assert.equal(branchSha(repo, "feat/fresh-worker"), repo.baseSha);
	assert.deepEqual(report.reapedWorktrees, []);
	assert.equal(reasonFor(report, wt), "not-started", JSON.stringify(report.skipped));
});

test("#95: a merged clean worktree with activity an hour ago is kept (recent-activity)", async () => {
	resetShared();
	const repo = makeRepo();
	const { wt, tip } = addMergedStartedWt(repo, "hour", "feat/hour");
	ageWorktree(wt, 1 * HOUR);
	const report = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.equal(fs.existsSync(wt), true, JSON.stringify(report));
	assert.equal(branchSha(repo, "feat/hour"), tip);
	assert.equal(reasonFor(report, wt), "recent-activity", JSON.stringify(report.skipped));
});

test("#95: a merged clean worktree idle for 25 hours is reaped as before", async () => {
	resetShared();
	const repo = makeRepo();
	const { wt } = addMergedStartedWt(repo, "idle25", "feat/idle25");
	ageWorktree(wt, 25 * HOUR);
	const report = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.equal(fs.existsSync(wt), false, JSON.stringify(report));
	assert.ok(hasPath(report.reapedWorktrees, wt));
	assert.equal(branchSha(repo, "feat/idle25"), undefined);
	assert.ok(report.reapedBranches.includes("feat/idle25"));
});

test("#95: a never-moved branch is reaped after 8 idle days, kept after 2 (not-started); a started one goes after 2", async () => {
	resetShared();
	const repo = makeRepo();
	const wtOld = addWt(repo, "unstarted8", "feat/unstarted8");
	const wtYoung = addWt(repo, "unstarted2", "feat/unstarted2");
	const { wt: wtStarted } = addMergedStartedWt(repo, "started2", "feat/started2");
	ageWorktree(wtOld, 8 * DAY);
	ageWorktree(wtYoung, 2 * DAY);
	ageWorktree(wtStarted, 2 * DAY);
	const report = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.equal(fs.existsSync(wtOld), false, JSON.stringify(report));
	assert.equal(branchSha(repo, "feat/unstarted8"), undefined);
	assert.equal(fs.existsSync(wtYoung), true, JSON.stringify(report));
	assert.ok(branchSha(repo, "feat/unstarted2"));
	assert.equal(reasonFor(report, wtYoung), "not-started", JSON.stringify(report.skipped));
	assert.equal(fs.existsSync(wtStarted), false, "a started, merged branch only needs the 24h limit");
});

test("#95 boundary (pure): age equal to the limit is kept, limit + 1 ms is reaped", () => {
	const T = 1_800_000_000_000;
	assert.equal(gl.REAP_MIN_IDLE_MS, 24 * HOUR);
	assert.equal(gl.REAP_UNSTARTED_MIN_IDLE_MS, 7 * DAY);
	assert.equal(gl.reapIdleVerdict(T + gl.REAP_MIN_IDLE_MS, T, false), "recent-activity");
	assert.equal(gl.reapIdleVerdict(T + gl.REAP_MIN_IDLE_MS + 1, T, false), "ok");
	assert.equal(gl.reapIdleVerdict(T + gl.REAP_UNSTARTED_MIN_IDLE_MS, T, true), "not-started");
	assert.equal(gl.reapIdleVerdict(T + gl.REAP_UNSTARTED_MIN_IDLE_MS + 1, T, true), "ok");
	// A started branch past 24h but a never-moved one under 7 days.
	assert.equal(gl.reapIdleVerdict(T + 2 * DAY, T, true), "not-started");
	// Activity in the future (clock skew) is recent; unknown inputs preserve.
	assert.equal(gl.reapIdleVerdict(T, T + HOUR, false), "recent-activity");
	assert.equal(gl.reapIdleVerdict(T, undefined, false), "activity-unreadable");
	assert.equal(gl.reapIdleVerdict(T, Number.NaN, false), "activity-unreadable");
	assert.equal(gl.reapIdleVerdict(Number.NaN, T, false), "activity-unreadable");
	assert.equal(gl.reapIdleVerdict(T, Number.POSITIVE_INFINITY, true), "activity-unreadable");
	for (const bad of [0, -1]) {
		assert.equal(gl.reapIdleVerdict(T, bad, false), "activity-unreadable");
		assert.equal(gl.reapIdleVerdict(bad, T, true), "activity-unreadable");
	}
});

test("#95 boundary (runSafeReaper): injected now and activity at exactly the limit and limit + 1 ms", async () => {
	const T = Date.now();
	for (const [unstarted, limit] of [[false, gl.REAP_MIN_IDLE_MS], [true, gl.REAP_UNSTARTED_MIN_IDLE_MS]]) {
		for (const [extra, reaped] of [[0, false], [1, true]]) {
			resetShared();
			const repo = makeRepo();
			const name = `b${unstarted ? "u" : "s"}${extra}`;
			const wt = unstarted ? addWt(repo, name, `feat/${name}`) : addMergedStartedWt(repo, name, `feat/${name}`).wt;
			const gitDir = worktreeGitDir(wt);
			const probes = [];
			const report = await gl.runSafeReaper({
				cwd: repo.root,
				exec,
				now: () => T + limit + extra,
				readActivityMs: (probe) => {
					probes.push(probe);
					return T;
				},
			});
			assert.equal(fs.existsSync(wt), !reaped, `${name}: ${JSON.stringify(report)}`);
			if (!reaped) assert.equal(reasonFor(report, wt), unstarted ? "not-started" : "recent-activity", JSON.stringify(report.skipped));
			assert.equal(probes.length, reaped ? 2 : 1);
			if (reaped) assert.deepEqual(probes[1], probes[0]);
			assert.equal(norm(probes[0].path), norm(wt));
			assert.equal(probes[0].branch, `feat/${name}`);
			assert.equal(norm(probes[0].gitDir), norm(gitDir));
		}
	}
});

for (const signal of ["FETCH_HEAD", "folder"]) {
	test("#7: fresh " + signal + " after the last tip check preserves a clean worktree and dependencies", async () => {
		resetShared();
		const repo = makeRepo();
		const branch = "feat/recheck";
		const { wt, tip } = addMergedStartedWt(repo, "recheck", branch);
		const gitDir = worktreeGitDir(wt);
		const pkg = path.join(wt, "node_modules", "pkg.js");
		fs.mkdirSync(path.dirname(pkg));
		fs.writeFileSync(pkg, "installed");
		ageWorktrees(repo.root);
		let tips = 0;
		const observe = async (bin, args, opts) => {
			const result = await exec(bin, args, opts);
			if (bin === "git" && args[0] === "rev-parse" && args.includes("refs/heads/" + branch + "^{commit}") && ++tips === 2) {
				if (signal === "FETCH_HEAD") fs.writeFileSync(path.join(gitDir, signal), tip + "\n");
				else fs.utimesSync(wt, new Date(), new Date());
			}
			return result;
		};
		const report = await gl.runSafeReaper({ cwd: repo.root, exec: observe });
		assert.equal(tips, 2);
		assert.equal(reasonFor(report, wt), "recent-activity", JSON.stringify(report));
		assert.equal(fs.readFileSync(pkg, "utf8"), "installed");
		assert.equal(branchSha(repo, branch), tip);
	});
}

test("#7: a missing, invalid or changed second reading preserves the candidate, even when still old", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "again", "feat/again");
	const first = Date.now() - 10 * DAY;
	for (const second of [undefined, 0, -1, first + 1, first - 1]) {
		let reads = 0;
		const report = await gl.runSafeReaper({
			cwd: repo.root, exec, readActivityMs: () => ++reads === 1 ? first : second,
		});
		assert.equal(reads, 2);
		assert.equal(reasonFor(report, wt), second > 0 ? "activity-changed" : "activity-unreadable", JSON.stringify(report));
		assert.ok(fs.existsSync(wt));
		assert.equal(branchSha(repo, "feat/again"), repo.baseSha);
	}
});

test("#95 fail-closed: unreadable activity (seam undefined/throws, EACCES, missing HEAD, readdir EPERM, NaN mtime) keeps the worktree", async () => {
	const fsErr = (code) => Object.assign(new Error(`${code}: injected`), { code });
	const cases = [
		["seam returns undefined", () => ({ readActivityMs: () => undefined })],
		["seam returns zero", () => ({ readActivityMs: () => 0 })],
		["seam returns negative", () => ({ readActivityMs: () => -1 })],
		["non-positive HEAD mtime among valid signals", (gitDir) => ({
			fsOps: { statSync: (p, o) => norm(p) === norm(path.join(gitDir, "HEAD")) ? { mtimeMs: 0 } : fs.statSync(p, o) },
		})],
		["seam throws", () => ({ readActivityMs: () => { throw new Error("boom"); } })],
		[
			"EACCES on the git dir HEAD",
			(gitDir) => ({ fsOps: { statSync: (p, o) => (norm(p) === norm(path.join(gitDir, "HEAD")) ? (() => { throw fsErr("EACCES"); })() : fs.statSync(p, o)) } }),
		],
		[
			"ENOENT on the git dir HEAD (required file)",
			(gitDir) => ({ fsOps: { statSync: (p, o) => (norm(p) === norm(path.join(gitDir, "HEAD")) ? (() => { throw fsErr("ENOENT"); })() : fs.statSync(p, o)) } }),
		],
		[
			"EPERM on the optional logs/HEAD",
			(gitDir) => ({ fsOps: { statSync: (p, o) => (norm(p) === norm(path.join(gitDir, "logs", "HEAD")) ? (() => { throw fsErr("EPERM"); })() : fs.statSync(p, o)) } }),
		],
		[
			"EPERM listing the git dir",
			(gitDir) => ({ fsOps: { readdirSync: (p, o) => (norm(p) === norm(gitDir) ? (() => { throw fsErr("EPERM"); })() : fs.readdirSync(p, o)) } }),
		],
		[
			"NaN mtime inside the git dir",
			(gitDir) => ({
				fsOps: {
					statSync: (p, o) => {
						const st = fs.statSync(p, o);
						return insideOrEqual(p, gitDir) && norm(p).endsWith("/index") ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mtimeMs: Number.NaN }) : st;
					},
				},
			}),
		],
	];
	for (const [label, make] of cases) {
		resetShared();
		const repo = makeRepo();
		const { wt, tip } = addMergedStartedWt(repo, "fc", "feat/fc");
		ageWorktrees(repo.root);
		let walks = 0;
		const observe = (bin, args, opts) => {
			if (bin === "git" && args.includes("--walk-reflogs")) walks++;
			return exec(bin, args, opts);
		};
		const report = await gl.runSafeReaper({ cwd: repo.root, exec: observe, ...make(worktreeGitDir(wt)) });
		assert.equal(fs.existsSync(wt), true, `${label}: ${JSON.stringify(report)}`);
		assert.equal(branchSha(repo, "feat/fc"), tip, label);
		assert.equal(reasonFor(report, wt), "activity-unreadable", `${label}: ${JSON.stringify(report.skipped)}`);
		assert.equal(walks, 0, label);
	}
});

test("#95: a missing optional signal (ENOENT on logs/HEAD) is not a read failure; the idle worktree is reaped", async () => {
	resetShared();
	const repo = makeRepo();
	const { wt } = addMergedStartedWt(repo, "optional", "feat/optional");
	ageWorktrees(repo.root);
	const logsHead = norm(path.join(worktreeGitDir(wt), "logs", "HEAD"));
	const enoent = Object.assign(new Error("ENOENT: injected"), { code: "ENOENT" });
	const report = await gl.runSafeReaper({
		cwd: repo.root,
		exec,
		fsOps: { statSync: (p, o) => { if (norm(p) === logsHead) throw enoent; return fs.statSync(p, o); } },
	});
	assert.equal(fs.existsSync(wt), false, JSON.stringify(report));
});

test("#95 readWorktreeLastActivityMs: latest mtime among the git dir, its entries, logs/HEAD, branch reflog, and the folder", () => {
	const repo = makeRepo();
	const { wt } = addMergedStartedWt(repo, "probe", "feat/probe");
	ageWorktree(wt, 10 * DAY);
	const gitDir = worktreeGitDir(wt);
	const probe = { path: wt, gitDir, commonGitDir: path.join(repo.root, ".git"), branch: "feat/probe" };
	const old = gl.readWorktreeLastActivityMs(probe);
	assert.ok(old !== undefined && Date.now() - old > 9 * DAY, String(old));
	const bump = (p, ageMs) => {
		const t = new Date(Date.now() - ageMs);
		fs.utimesSync(p, t, t);
	};
	// Each signal on its own moves the result.
	for (const [label, p, ageMs] of [
		["index", path.join(gitDir, "index"), 5 * DAY],
		["logs/HEAD", path.join(gitDir, "logs", "HEAD"), 4 * DAY],
		["branch reflog", path.join(repo.root, ".git", "logs", "refs", "heads", "feat", "probe"), 3 * DAY],
		["worktree folder", wt, 2 * DAY],
	]) {
		bump(p, ageMs);
		const got = gl.readWorktreeLastActivityMs(probe);
		assert.ok(got !== undefined && Math.abs(Date.now() - ageMs - got) < 5_000, `${label}: ${got}`);
	}
	// A branch name that would leave logs/refs/heads is never turned into a path.
	const statted = [];
	const F = { ...fs, statSync: (p, o) => { statted.push(norm(p)); return fs.statSync(p, o); } };
	gl.readWorktreeLastActivityMs({ ...probe, branch: "../../escape" }, F);
	assert.ok(!statted.some((p) => p.includes("escape")), statted.join("\n"));
});

test("#95: existing reasons keep their precedence on idle worktrees (locked, detached, active, dirty, unmerged, tip mismatch)", async () => {
	resetShared();
	const repo = makeRepo();
	const wtLocked = addWt(repo, "locked", "feat/locked");
	git(repo.root, "worktree", "lock", "--reason", "test", wtLocked);
	const wtDetached = path.join(tmp, `wt${++seq}-detached`);
	git(repo.root, "worktree", "add", "-q", "--detach", wtDetached, "HEAD");
	const wtActive = addWt(repo, "active", "feat/active");
	const wtDirty = addWt(repo, "dirty", "feat/dirty");
	fs.writeFileSync(path.join(wtDirty, "wip.txt"), "uncommitted\n");
	const wtUnmerged = addWt(repo, "unmerged", "feat/unmerged");
	fs.writeFileSync(path.join(wtUnmerged, "u.txt"), "u\n");
	git(wtUnmerged, "add", "-A");
	git(wtUnmerged, "commit", "-q", "-m", "not in main");
	const wtTip = addWt(repo, "tip", "feat/tip");
	gl.getGitLifecycleState().taskProvider = { snapshot: () => ({ paths: [wtActive], branches: [] }) };
	ageWorktrees(repo.root);
	const other = git(repo.root, "commit-tree", git(repo.root, "rev-parse", "HEAD^{tree}"), "-p", repo.baseSha, "-m", "x");
	const tipExec = async (bin, args, opts) => {
		if (bin === "git" && args[0] === "rev-parse" && args.includes("refs/heads/feat/tip^{commit}")) return { code: 0, stdout: `${other}\n`, stderr: "" };
		return exec(bin, args, opts);
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: tipExec });
	for (const wt of [wtLocked, wtDetached, wtActive, wtDirty, wtUnmerged, wtTip]) assert.equal(fs.existsSync(wt), true, `${wt}: ${JSON.stringify(report)}`);
	assert.equal(reasonFor(report, wtLocked), "locked");
	assert.equal(reasonFor(report, wtDetached), "detached");
	assert.equal(reasonFor(report, wtActive), "active");
	assert.equal(reasonFor(report, wtDirty), "dirty");
	assert.equal(reasonFor(report, wtUnmerged), "unmerged");
	assert.equal(reasonFor(report, wtTip), "tip-mismatch");
	assert.equal(fs.existsSync(repo.root), true, "main worktree preserved");
	assert.equal(report.skipped.some((s) => norm(s.target) === norm(repo.root) && s.reason !== "not-a-repo"), false, "main worktree is never even a candidate");
	resetShared();
});

for (const file of ["notes.local", "sub/node_modules/local.txt", "readme.txt", "untracked.txt"]) {
	test("reaper: an idle merged worktree keeps " + file + " and its root dependencies", async () => {
		resetShared();
		const repo = makeRepo();
		fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\n*.local\n");
		const wt = addWt(repo, "preserve", "feat/preserve");
		const pkg = path.join(wt, "node_modules", "pkg.js");
		const local = path.join(wt, file);
		for (const p of [pkg, local]) {
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, "local work\n");
		}
		if (file.endsWith(".local") || file.startsWith("sub/")) {
			assert.equal(git(wt, "status", "--porcelain"), "", "ordinary status misses ignored files");
		}
		ageWorktrees(repo.root);
		const report = await gl.runSafeReaper({ cwd: repo.root, exec });
		assert.equal(reasonFor(report, wt), "dirty", JSON.stringify(report));
		assert.equal(fs.readFileSync(local, "utf8"), "local work\n");
		assert.equal(fs.readFileSync(pkg, "utf8"), "local work\n");
		assert.equal(branchSha(repo, "feat/preserve"), repo.baseSha);
	});
}

test("#7: ignored results keep an idle merged worktree whatever their age, and an ignored link never pulls its target in", async () => {
	resetShared();
	const repo = makeRepo();
	fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\nresults\n");
	const outside = path.join(tmp, `outside${++seq}`);
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, "bench.json"), "linked");
	const wts = {};
	for (const name of ["recent", "old", "nested", "linked"]) {
		wts[name] = addWt(repo, name, `feat/results-${name}`);
		if (name !== "linked") fs.mkdirSync(path.join(wts[name], "results", "run1"), { recursive: true });
	}
	fs.symlinkSync(outside, path.join(wts.linked, "results"), process.platform === "win32" ? "junction" : "dir");
	fs.writeFileSync(path.join(wts.old, "results", "run1", "bench.json"), "old");
	git(path.join(wts.nested, "results", "run1"), "init", "-q");
	ageWorktrees(repo.root);
	const old = new Date(Date.now() - 8 * DAY);
	fs.utimesSync(path.join(wts.old, "results", "run1", "bench.json"), old, old);
	fs.writeFileSync(path.join(wts.recent, "results", "run1", "bench.json"), "new"); // the top-level folder stays 8 days old
	const report = await gl.runSafeReaper({ cwd: repo.root, exec });
	for (const name of ["recent", "old", "nested"]) {
		assert.equal(reasonFor(report, wts[name]), "dirty", `${name}: ${JSON.stringify(report)}`);
		assert.ok(fs.existsSync(path.join(wts[name], "results", "run1")), name);
	}
	assert.ok(hasPath(report.reapedWorktrees, wts.linked), `control: only a link, nothing to lose: ${JSON.stringify(report)}`);
	assert.equal(fs.readFileSync(path.join(outside, "bench.json"), "utf8"), "linked");
});

test("#7: ageWorktree refuses a worktree outside the temp folder and changes nothing there", () => {
	// The temp folder is narrowed for this call, so the "outside" worktree is still a throwaway one.
	const wt = addWt(makeRepo(), "outside", "feat/outside");
	const before = fs.statSync(wt).mtimeMs;
	const inner = path.join(tmp, `inner${++seq}`);
	fs.mkdirSync(inner);
	const keys = ["TMPDIR", "TMP", "TEMP"];
	const saved = keys.map((key) => process.env[key]);
	try {
		for (const key of keys) process.env[key] = inner;
		assert.throws(() => ageWorktree(wt, DAY), /outside the temp folder/);
	} finally {
		keys.forEach((key, i) => (saved[i] === undefined ? delete process.env[key] : (process.env[key] = saved[i])));
	}
	assert.equal(fs.statSync(wt).mtimeMs, before);
	ageWorktree(wt, DAY);
	assert.ok(fs.statSync(wt).mtimeMs < before, "control: inside the temp folder it is aged");
});

test("reaper: only ignored root node_modules entries are expendable, never tracked changes or lookalikes", () => {
	assert.equal(gl.countStatusEntries("!! node_modules/\0!! node_modules/pkg.js\0", false), 0);
	for (const record of [" M node_modules/pkg.js", "?? node_modules/pkg.js", "!! node_modules.local", "!! sub/node_modules/"]) {
		assert.equal(gl.countStatusEntries(record + "\0", false), 1, record);
	}
});

test("reaper: unlinks ignored root, nested and dangling links before Git removes the worktree", async () => {
	resetShared();
	const repo = makeRepo();
	fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\nplans\nspecs\nbench\n");
	const wt = addWt(repo, "links", "feat/links");
	const target = path.join(tmp, `store${seq}`);
	fs.mkdirSync(target);
	fs.writeFileSync(path.join(target, "keep"), "private work");
	fs.mkdirSync(path.join(wt, "docs"));
	const links = [path.join(wt, "plans"), path.join(wt, "docs", "specs"), path.join(wt, "bench")];
	for (const link of links) {
		fs.symlinkSync(link === links[2] ? path.join(target, "missing") : target, link, process.platform === "win32" ? "junction" : "dir");
	}
	ageWorktrees(repo.root);
	let remaining;
	const probe = async (bin, args, opts) => {
		if (bin === "git" && args.includes("worktree") && args.includes("remove")) {
			remaining = links.filter((link) => fs.lstatSync(link, { throwIfNoEntry: false }));
		}
		return exec(bin, args, opts);
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe });
	assert.ok(hasPath(report.reapedWorktrees, wt), JSON.stringify(report));
	assert.deepEqual(remaining, []);
	assert.equal(fs.existsSync(wt), false);
	assert.equal(fs.readFileSync(path.join(target, "keep"), "utf8"), "private work");
});

test("reaper: a failed ignored link unlink skips removal and preserves dependencies", async () => {
	resetShared();
	const repo = makeRepo();
	fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\nplans\n");
	const wt = addWt(repo, "blocked", "feat/blocked");
	const plans = path.join(wt, "plans");
	fs.symlinkSync(repo.root, plans, process.platform === "win32" ? "junction" : "dir");
	const pkg = path.join(wt, "node_modules", "pkg.js");
	fs.mkdirSync(path.dirname(pkg));
	fs.writeFileSync(pkg, "dependency");
	ageWorktrees(repo.root);
	const fsOps = {
		unlinkSync(p) {
			if (norm(p) === norm(plans)) throw Object.assign(new Error("locked"), { code: "EPERM" });
			return fs.unlinkSync(p);
		},
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec, fsOps });
	assert.equal(reasonFor(report, wt), "link-remove-failed", JSON.stringify(report));
	assert.equal(fs.lstatSync(plans).isSymbolicLink(), true);
	assert.equal(fs.readFileSync(pkg, "utf8"), "dependency");
	assert.equal(branchSha(repo, "feat/blocked"), repo.baseSha);
});

test("reaper: an ignored link replaced by a real folder after the final scan skips removal", async () => {
	resetShared();
	const repo = makeRepo();
	fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\nspecs\n");
	const wt = addWt(repo, "swapped", "feat/swapped");
	fs.mkdirSync(path.join(wt, "docs"));
	const specs = path.join(wt, "docs", "specs");
	fs.symlinkSync(repo.root, specs, process.platform === "win32" ? "junction" : "dir");
	ageWorktrees(repo.root);
	const local = path.join(specs, "local");
	let statuses = 0;
	let swapped = false;
	const probe = async (bin, args, opts) => {
		// Swap on the first Git call after the final scan has classified the link.
		if (bin === "git" && statuses === 2 && !swapped) {
			swapped = true;
			fs.unlinkSync(specs);
			fs.mkdirSync(specs);
			fs.writeFileSync(local, "local work");
		}
		if (bin === "git" && args.includes("status") && norm(opts?.cwd ?? "") === norm(wt)) statuses += 1;
		return exec(bin, args, opts);
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe });
	assert.equal(swapped, true, JSON.stringify(report));
	assert.equal(reasonFor(report, wt), "link-remove-failed", JSON.stringify(report));
	assert.equal(fs.readFileSync(local, "utf8"), "local work");
	assert.equal(branchSha(repo, "feat/swapped"), repo.baseSha);
});

test("reaper: a real node_modules that another worktree links to is kept until that worktree is gone", async () => {
	resetShared();
	const repo = makeRepo();
	const host = addWt(repo, "host", "feat/host");
	const pkg = path.join(host, "node_modules", "pkg.js");
	fs.mkdirSync(path.dirname(pkg));
	fs.writeFileSync(pkg, "dependency");
	// The dependent is not a candidate itself (dirty), like a worktree still in use.
	const dependent = addWt(repo, "dependent", "feat/dependent");
	fs.writeFileSync(path.join(dependent, "work.txt"), "in progress");
	const link = path.join(dependent, "node_modules");
	fs.symlinkSync(path.join(host, "node_modules"), link, process.platform === "win32" ? "junction" : "dir");
	ageWorktrees(repo.root);
	const first = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.equal(reasonFor(first, host), "node-modules-shared", JSON.stringify(first));
	assert.equal(reasonFor(first, dependent), "dirty", JSON.stringify(first));
	assert.equal(fs.readFileSync(pkg, "utf8"), "dependency");
	assert.equal(fs.readFileSync(path.join(link, "pkg.js"), "utf8"), "dependency");
	assert.equal(branchSha(repo, "feat/host"), repo.baseSha);

	if (process.platform === "win32") fs.rmdirSync(link);
	else fs.unlinkSync(link);
	git(repo.root, "worktree", "remove", "--force", dependent);
	ageWorktrees(repo.root);
	const second = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.ok(hasPath(second.reapedWorktrees, host), JSON.stringify(second));
	assert.equal(fs.existsSync(host), false);
});

test("reaper: a node_modules link that appears after the final scan still keeps the real node_modules", async () => {
	resetShared();
	const repo = makeRepo();
	const host = addWt(repo, "late-host", "feat/late-host");
	const pkg = path.join(host, "node_modules", "pkg.js");
	fs.mkdirSync(path.dirname(pkg));
	fs.writeFileSync(pkg, "dependency");
	ageWorktrees(repo.root);
	let statuses = 0;
	let link;
	const probe = async (bin, args, opts) => {
		// Like the post-checkout hook: a new worktree links to the host while the reaper is between probes.
		if (bin === "git" && statuses === 2 && !link) {
			const late = addWt(repo, "late", "feat/late");
			link = path.join(late, "node_modules");
			fs.symlinkSync(path.join(host, "node_modules"), link, process.platform === "win32" ? "junction" : "dir");
		}
		if (bin === "git" && args.includes("status") && norm(opts?.cwd ?? "") === norm(host)) statuses += 1;
		return exec(bin, args, opts);
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe });
	assert.ok(link, JSON.stringify(report));
	assert.equal(reasonFor(report, host), "node-modules-shared", JSON.stringify(report));
	assert.equal(fs.readFileSync(pkg, "utf8"), "dependency");
	assert.equal(fs.readFileSync(path.join(link, "pkg.js"), "utf8"), "dependency");
	assert.equal(branchSha(repo, "feat/late-host"), repo.baseSha);
});

// #155 R5: the shared dependency store (~/.xiegent-worktrees/.node_modules) is injected through the
// `sharedNodeModulesRoot` argument, so these fixtures never touch the real home folder.
const dirLink = (target, link) => fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
const unlinkDir = (link) => (process.platform === "win32" ? fs.rmdirSync(link) : fs.unlinkSync(link));

function makeSharedEntry() {
	const root = path.join(tmp, `shared${++seq}`, ".node_modules");
	const pkg = path.join(root, "a".repeat(64), "node_modules", "pkg.js");
	fs.mkdirSync(path.dirname(pkg), { recursive: true });
	fs.writeFileSync(pkg, "shared dependency");
	return { root, nm: path.dirname(pkg), pkg };
}

test("R5 5.1: of two shared-store consumers only the eligible one is reaped, its link gone before removal", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const done = addWt(repo, "consumer-done", "feat/consumer-done");
	const busy = addWt(repo, "consumer-busy", "feat/consumer-busy");
	fs.writeFileSync(path.join(busy, "work.txt"), "in progress");
	dirLink(shared.nm, path.join(done, "node_modules"));
	dirLink(shared.nm, path.join(busy, "node_modules"));
	ageWorktrees(repo.root);
	const linkAtRemove = [];
	const probe = async (bin, args, opts) => {
		if (bin === "git" && args[0] === "worktree" && args[1] === "remove") {
			linkAtRemove.push(fs.lstatSync(path.join(args.at(-1), "node_modules"), { throwIfNoEntry: false }));
		}
		return exec(bin, args, opts);
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: shared.root });
	assert.deepEqual(report.reapedWorktrees.map(norm), [norm(done)], JSON.stringify(report));
	assert.deepEqual(linkAtRemove, [undefined]);
	assert.equal(reasonFor(report, busy), "dirty");
	assert.equal(fs.readFileSync(shared.pkg, "utf8"), "shared dependency");
	assert.equal(fs.readFileSync(path.join(busy, "node_modules", "pkg.js"), "utf8"), "shared dependency");
});

test("R5 5.1: a shared-store link that cannot be removed blocks the worktree removal", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const wt = addWt(repo, "stuck-link", "feat/stuck-link");
	dirLink(shared.nm, path.join(wt, "node_modules"));
	ageWorktrees(repo.root);
	const fail = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
	const report = await gl.runSafeReaper({
		cwd: repo.root, exec, sharedNodeModulesRoot: shared.root, fsOps: { rmdirSync: fail, unlinkSync: fail },
	});
	assert.equal(reasonFor(report, wt), "link-remove-failed", JSON.stringify(report));
	assert.ok(fs.existsSync(wt));
	assert.equal(fs.readFileSync(shared.pkg, "utf8"), "shared dependency");
});

test("R5 5.1: a worktree inside, aliased into, or containing the shared store is never reaped; a sibling prefix is", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const inside = path.join(shared.root, "b".repeat(64), "wt");
	fs.mkdirSync(path.dirname(inside), { recursive: true });
	git(repo.root, "worktree", "add", "-q", "-b", "feat/inside", inside);
	const sibling = `${shared.root}-sibling`;
	git(repo.root, "worktree", "add", "-q", "-b", "feat/sibling", sibling);
	// The shared root lives under this worktree's ignored node_modules (an ancestor of the store).
	const outerRepo = makeRepo();
	const outer = addWt(outerRepo, "outer", "feat/outer");
	const nested = makeSharedEntry();
	const outerRoot = path.join(outer, "node_modules", ".node_modules");
	fs.mkdirSync(path.dirname(outerRoot), { recursive: true });
	fs.renameSync(nested.root, outerRoot);
	// The store is named through an alias (a directory link) of its real folder.
	const alias = path.join(tmp, `alias${++seq}`);
	dirLink(path.dirname(shared.root), alias);
	ageWorktrees(repo.root);
	ageWorktrees(outerRepo.root);
	const removed = [];
	const probe = async (bin, args, opts) => {
		if (bin === "git" && args[0] === "worktree" && args[1] === "remove") removed.push(args.at(-1));
		return exec(bin, args, opts);
	};
	const viaAlias = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: path.join(alias, ".node_modules") });
	assert.equal(reasonFor(viaAlias, inside), "shared-node-modules-root", JSON.stringify(viaAlias));
	const direct = await gl.runSafeReaper({ cwd: outerRepo.root, exec: probe, sharedNodeModulesRoot: outerRoot });
	assert.equal(reasonFor(direct, outer), "shared-node-modules-root", JSON.stringify(direct));
	assert.ok(hasPath(viaAlias.reapedWorktrees, sibling), JSON.stringify(viaAlias));
	assert.ok(!removed.some((p) => norm(p) === norm(inside) || norm(p) === norm(outer)), JSON.stringify(removed));
	assert.equal(fs.readFileSync(shared.pkg, "utf8"), "shared dependency");
	assert.equal(fs.readFileSync(path.join(outerRoot, "a".repeat(64), "node_modules", "pkg.js"), "utf8"), "shared dependency");
	unlinkDir(alias);
});

test("R5: ENOENT from unlink is not proof of absence, and a dangling store is not a missing store", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const wt = addWt(repo, "unconfirmed", "feat/unconfirmed");
	dirLink(shared.nm, path.join(wt, "node_modules"));
	ageWorktrees(repo.root);
	const fail = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };
	const probe = async (bin, args, opts) => {
		if (args[0] === "worktree" && args[1] === "remove") return { code: 1, stdout: "", stderr: "unexpected removal" };
		return exec(bin, args, opts);
	};
	const dangling = path.join(tmp, `dangling${++seq}`);
	dirLink(path.join(tmp, `absent${++seq}`), dangling);
	const held = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: dangling });
	assert.equal(reasonFor(held, wt), "shared-node-modules-root", JSON.stringify(held));
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: shared.root, fsOps: { rmdirSync: fail, unlinkSync: fail } });
	assert.equal(reasonFor(report, wt), "link-remove-failed", JSON.stringify(report));
	assert.equal(fs.readFileSync(shared.pkg, "utf8"), "shared dependency");
});

test("R5 5.1: a shared store that appears under the candidate during the final checks blocks removal", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "late-store", "feat/late-store");
	const pkg = path.join(wt, "node_modules", "pkg.js");
	fs.mkdirSync(path.dirname(pkg));
	fs.writeFileSync(pkg, "dependency");
	const storeParent = path.join(tmp, `late-store${++seq}`);
	fs.mkdirSync(storeParent);
	const root = path.join(storeParent, ".node_modules");
	ageWorktrees(repo.root);
	let statuses = 0;
	const probe = async (bin, args, opts) => {
		// The store root becomes an alias of the candidate's node_modules between scan and removal.
		if (bin === "git" && statuses === 2 && !fs.existsSync(root)) dirLink(path.join(wt, "node_modules"), root);
		if (bin === "git" && args.includes("status") && norm(opts?.cwd ?? "") === norm(wt)) statuses += 1;
		return exec(bin, args, opts);
	};
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: root });
	assert.ok(fs.existsSync(root), JSON.stringify(report));
	assert.equal(reasonFor(report, wt), "shared-node-modules-root", JSON.stringify(report));
	assert.equal(fs.readFileSync(pkg, "utf8"), "dependency");
	unlinkDir(root);
});

test("R5 5.1: an unreadable shared root at the final probe blocks removal; an absent root does not", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const wt = addWt(repo, "eacces", "feat/eacces");
	ageWorktrees(repo.root);
	let statuses = 0;
	const probe = async (bin, args, opts) => {
		if (bin === "git" && args.includes("status") && norm(opts?.cwd ?? "") === norm(wt)) statuses += 1;
		return exec(bin, args, opts);
	};
	const realpathSync = (p, o) => {
		if (statuses >= 2 && norm(p) === norm(shared.root)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		return fs.realpathSync.native(p, o);
	};
	const blocked = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: shared.root, fsOps: { realpathSync } });
	assert.equal(reasonFor(blocked, wt), "shared-node-modules-root", JSON.stringify(blocked));
	assert.ok(fs.existsSync(wt));
	// The control must not be eligible for removal in the first pass, regardless of Git's path order.
	const ok = addWt(repo, "absent-store", "feat/absent-store");
	ageWorktrees(repo.root);
	const absent = path.join(tmp, `absent${++seq}`, ".node_modules");
	const control = await gl.runSafeReaper({ cwd: repo.root, exec, sharedNodeModulesRoot: absent });
	assert.ok(hasPath(control.reapedWorktrees, ok), JSON.stringify(control));
});

test("R6: the Windows publication and the home store both protect aliases, including at final removal", { skip: process.platform !== "win32" }, async () => {
	resetShared();
	const repo = makeRepo();
	const early = addWt(repo, "early-store", "feat/early-store");
	const late = addWt(repo, "late-alias", "feat/late-alias");
	const legacy = addWt(repo, "old-store", "feat/old-store");
	const control = addWt(repo, "safe-sibling", "feat/safe-sibling");
	ageWorktrees(repo.root);
	let statuses = 0;
	const probe = async (bin, args, opts) => {
		if (bin === "git" && args.includes("status") && norm(opts?.cwd ?? "") === norm(late)) statuses++;
		return exec(bin, args, opts);
	};
	const realpathSync = (p, o) => norm(p) === norm(String.raw`C:\Program Files\Xiegent\SharedDeps`)
		? (statuses >= 2 ? late : early) : fs.realpathSync.native(p, o);
	const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: legacy, fsOps: { realpathSync } });
	for (const wt of [early, late, legacy]) {
		assert.equal(reasonFor(report, wt), "shared-node-modules-root", JSON.stringify(report));
		assert.ok(fs.existsSync(wt));
	}
	assert.ok(hasPath(report.reapedWorktrees, control), JSON.stringify(report));
});

test("R5 5.1: a shared root spelled beneath the candidate is protected even when it links elsewhere", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const wt = addWt(repo, "spelled", "feat/spelled");
	const spelled = path.join(wt, "node_modules", ".node_modules");
	fs.mkdirSync(path.dirname(spelled));
	dirLink(shared.root, spelled);
	ageWorktrees(repo.root);
	const report = await gl.runSafeReaper({ cwd: repo.root, exec, sharedNodeModulesRoot: spelled });
	assert.equal(reasonFor(report, wt), "shared-node-modules-root", JSON.stringify(report));
	assert.ok(fs.lstatSync(spelled).isSymbolicLink());
	assert.equal(fs.readFileSync(shared.pkg, "utf8"), "shared dependency");
});

test("R5 5.1: a shared root that resolves through the candidate's node_modules link is protected at both checks", async () => {
	resetShared();
	const repo = makeRepo();
	const shared = makeSharedEntry();
	const wt = addWt(repo, "via-link", "feat/via-link");
	dirLink(shared.root, path.join(wt, "node_modules"));
	const control = addWt(repo, "via-peer", "feat/via-peer");
	const root = path.join(tmp, `via${++seq}`);
	dirLink(path.join(wt, "node_modules"), root);
	const inner = path.join(tmp, `via${++seq}`);
	fs.mkdirSync(inner);
	const late = path.join(inner, ".node_modules");
	ageWorktrees(repo.root);
	const pkg = path.join("a".repeat(64), "node_modules", "pkg.js");
	const report = await gl.runSafeReaper({ cwd: repo.root, exec, sharedNodeModulesRoot: root });
	assert.equal(reasonFor(report, wt), "shared-node-modules-root", JSON.stringify(report));
	assert.equal(fs.readFileSync(path.join(root, pkg), "utf8"), "shared dependency");
	assert.ok(hasPath(report.reapedWorktrees, control), JSON.stringify(report));
	// Final check: the chain through the candidate appears only after the scan.
	let statuses = 0;
	const probe = async (bin, args, opts) => {
		if (bin === "git" && statuses === 2 && !fs.existsSync(late)) dirLink(path.join(wt, "node_modules"), late);
		if (bin === "git" && args.includes("status") && norm(opts?.cwd ?? "") === norm(wt)) statuses += 1;
		return exec(bin, args, opts);
	};
	const final = await gl.runSafeReaper({ cwd: repo.root, exec: probe, sharedNodeModulesRoot: late });
	assert.equal(reasonFor(final, wt), "shared-node-modules-root", JSON.stringify(final));
	assert.equal(fs.readFileSync(path.join(late, pkg), "utf8"), "shared dependency");
	unlinkDir(late);
	unlinkDir(root);
});

for (const mode of ["dirty", "recent-activity"]) {
	test(`R5 5.2: a legacy source whose last link is gone stays while it is ${mode}`, async () => {
		resetShared();
		const repo = makeRepo();
		const { wt: host } = addMergedStartedWt(repo, `src-${mode}`, `feat/src-${mode}`);
		const pkg = path.join(host, "node_modules", "pkg.js");
		fs.mkdirSync(path.dirname(pkg));
		fs.writeFileSync(pkg, "dependency");
		const dependent = addWt(repo, `dep-${mode}`, `feat/dep-${mode}`);
		const link = path.join(dependent, "node_modules");
		dirLink(path.join(host, "node_modules"), link);
		unlinkDir(link);
		git(repo.root, "worktree", "remove", "--force", dependent);
		ageWorktrees(repo.root);
		if (mode === "dirty") fs.writeFileSync(path.join(host, "work.txt"), "in progress");
		else ageWorktree(host, HOUR);
		const report = await gl.runSafeReaper({ cwd: repo.root, exec });
		assert.equal(reasonFor(report, host), mode, JSON.stringify(report));
		assert.equal(fs.readFileSync(pkg, "utf8"), "dependency");
	});
}

test("reaper: only the ignored root tsconfig.tsbuildinfo file is expendable", async () => {
	resetShared();
	const repo = makeRepo();
	fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\n*.tsbuildinfo\n.env\nplans\n");
	const cache = "tsconfig.tsbuildinfo";
	const clean = addWt(repo, "cache", "feat/cache");
	fs.writeFileSync(path.join(clean, cache), "build cache");
	const keep = [".env", "other.tsbuildinfo", path.join("sub", cache), path.join(cache, "local"), path.join("plans", "local")].map((file, i) => {
		const wt = addWt(repo, `keep${i}`, `feat/keep${i}`);
		const local = path.join(wt, file);
		fs.mkdirSync(path.dirname(local), { recursive: true });
		fs.writeFileSync(local, "local work");
		assert.equal(git(wt, "status", "--porcelain"), "", file);
		return { wt, local };
	});
	ageWorktrees(repo.root);
	const report = await gl.runSafeReaper({ cwd: repo.root, exec });
	assert.ok(hasPath(report.reapedWorktrees, clean), JSON.stringify(report));
	assert.equal(fs.existsSync(clean), false);
	for (const { wt, local } of keep) {
		assert.equal(reasonFor(report, wt), "dirty", local);
		assert.equal(fs.readFileSync(local, "utf8"), "local work");
	}
});

for (const mode of ["late file", "scan failure", "scan warning"]) {
	test("reaper: ignored-file check fails closed on " + mode, async () => {
		resetShared();
		const repo = makeRepo();
		fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "\n*.local\n");
		const wt = addWt(repo, "recheck", "feat/recheck");
		const notes = path.join(wt, "notes.local");
		ageWorktrees(repo.root);
		let scans = 0;
		const probe = async (bin, args, opts) => {
			if (bin === "git" && args.includes("status") && norm(opts.cwd) === norm(wt)) {
				scans++;
				if (mode === "late file" && scans === 2) fs.writeFileSync(notes, "keep me");
				if (mode !== "late file" && args.includes("--ignored=matching")) {
					return { code: mode === "scan failure" ? 1 : 0, stdout: "", stderr: "cannot open directory" };
				}
			}
			return exec(bin, args, opts);
		};
		const report = await gl.runSafeReaper({ cwd: repo.root, exec: probe });
		assert.equal(reasonFor(report, wt), mode === "late file" ? "dirty" : "status-failed", JSON.stringify(report));
		assert.equal(scans, mode === "late file" ? 2 : 1);
		if (mode === "late file") assert.equal(fs.readFileSync(notes, "utf8"), "keep me");
		assert.ok(fs.existsSync(wt));
		assert.equal(branchSha(repo, "feat/recheck"), repo.baseSha);
	});
}
