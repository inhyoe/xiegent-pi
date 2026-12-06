// The lifecycle's `git status` calls never take git's optional locks (issue #99, item 1).
//
// A plain `git status` refreshes the index when a tracked file's stat data no longer matches (a "racy" index:
// the file was touched but not changed) and writes it back. That write moves the index mtime to now, and the
// reaper reads the index mtime as an activity signal, so the first scan would restart the idle clock of the
// worktree it only looked at (up to 48 hours, 14 days for a worktree with no commit). `--no-optional-locks` keeps
// status read-only. Seams are arguments (exec, now); real temp git repositories, no environment variables.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultExecRunner, detectGitDrift, getGitLifecycleState, runSafeReaper } from "../extensions/shared/git-lifecycle.ts";
import { tmpDir } from "./tmp.mjs";
import { ageWorktrees } from "./worktree-idle.mjs";

const tmp = tmpDir("xg-git-no-optional-locks-");
let seq = 0;

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function makeRepo() {
	const dir = path.join(tmp, `repo${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const root = fs.realpathSync.native(dir);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "t@example.com");
	git(root, "config", "user.name", "t");
	git(root, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	git(root, "update-ref", "refs/remotes/origin/main", git(root, "rev-parse", "HEAD"));
	return root;
}

function addWt(root, name, branch) {
	const wt = path.join(tmp, `wt${++seq}-${name}`);
	git(root, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
	return fs.realpathSync.native(wt);
}

/** An exec that records every git argv and answers `gh` with no merged PRs; git runs for real. */
function recordingExec() {
	const calls = [];
	const exec = async (bin, args, opts) => {
		calls.push({ bin, args: [...args], cwd: opts.cwd });
		if (bin === "gh") return { code: 0, stdout: "[]", stderr: "" };
		return defaultExecRunner(bin, args, opts);
	};
	return { exec, calls };
}

const statusCalls = (calls) => calls.filter((c) => c.bin === "git" && c.args.includes("status"));

/** The file's stat data changes, its content does not: the index is racy, so a plain status would rewrite it. */
function makeIndexRacy(wt) {
	const file = path.join(wt, "readme.txt");
	const t = new Date(Date.now() - 3 * 60_000);
	fs.utimesSync(file, t, t);
}

function indexFile(wt) {
	return path.resolve(wt, git(wt, "rev-parse", "--git-path", "index"));
}

test("[#99-1] detectGitDrift runs every `git status` with --no-optional-locks", async () => {
	const root = makeRepo();
	addWt(root, "a", "feat/a");
	addWt(root, "b", "feat/b");
	const { exec, calls } = recordingExec();
	await detectGitDrift({ cwd: root, exec });
	const statuses = statusCalls(calls);
	assert.ok(statuses.length >= 3, `expected a status call per worktree, got ${statuses.length}`);
	for (const c of statuses) {
		assert.ok(c.args.indexOf("--no-optional-locks") !== -1 && c.args.indexOf("--no-optional-locks") < c.args.indexOf("status"), `status without the global option: ${c.args.join(" ")}`);
	}
});

test("[#99-1] runSafeReaper runs `git status` with --no-optional-locks and does not rewrite the index it only looked at", async () => {
	const root = makeRepo();
	const wt = addWt(root, "idle", "feat/idle");
	ageWorktrees(root); // past both idle limits: the reaper takes the clean-check path
	makeIndexRacy(wt);
	const before = fs.readFileSync(indexFile(wt));
	const { exec, calls } = recordingExec();
	// A worktree of another repo is not part of this scan; the state is shared, so start from a clean one.
	Object.assign(getGitLifecycleState(), { mergedPrCache: undefined });
	await runSafeReaper({ cwd: root, exec, now: () => Date.now() });
	const statuses = statusCalls(calls);
	assert.ok(statuses.length >= 1, "the reaper never ran git status");
	for (const c of statuses) assert.ok(c.args.indexOf("--no-optional-locks") !== -1 && c.args.indexOf("--no-optional-locks") < c.args.indexOf("status"), c.args.join(" "));
	// The idle clean worktree may be reaped; if it is still there, its index is exactly what it was.
	if (fs.existsSync(wt)) assert.ok(fs.readFileSync(indexFile(wt)).equals(before), "the index was rewritten by a scan");
});

test("[#99-1] a drift scan leaves a racy index byte for byte as it was", async () => {
	const root = makeRepo();
	const wt = addWt(root, "racy", "feat/racy");
	makeIndexRacy(wt);
	const idx = indexFile(wt);
	const before = fs.readFileSync(idx);
	const beforeMtime = fs.statSync(idx).mtimeMs;
	// Control: a plain status on a copy of the same state does rewrite the index (otherwise this test proves nothing).
	const control = addWt(root, "control", "feat/control");
	makeIndexRacy(control);
	const controlBefore = fs.readFileSync(indexFile(control));
	git(control, "status", "--porcelain");
	assert.ok(!fs.readFileSync(indexFile(control)).equals(controlBefore), "a plain git status no longer refreshes a racy index: the control is useless");

	const { exec } = recordingExec();
	await detectGitDrift({ cwd: root, exec });
	assert.ok(fs.readFileSync(idx).equals(before), "detectGitDrift rewrote the index");
	assert.equal(fs.statSync(idx).mtimeMs, beforeMtime, "detectGitDrift moved the index mtime");
});
