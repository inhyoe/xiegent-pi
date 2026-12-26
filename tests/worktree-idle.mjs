// Test helper for the reaper's idle rule (#95): moves every activity signal the reaper reads
// (the per-worktree git dir and everything in it, the worktree's top-level folder, and the
// branch reflogs) back in time with real utimes, so the real reader sees an idle worktree.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function touchTree(p, t) {
	const st = fs.lstatSync(p);
	if (st.isSymbolicLink()) return;
	if (st.isDirectory()) for (const n of fs.readdirSync(p)) touchTree(path.join(p, n), t);
	fs.utimesSync(p, t, t);
}

/** Throws unless `p` lies inside the temp folder: aging a real repository would make its worktrees look abandoned. */
function assertInTemp(p) {
	const rel = path.relative(fs.realpathSync.native(os.tmpdir()), fs.realpathSync.native(p));
	if (rel === "" || rel.split(path.sep)[0] === ".." || path.isAbsolute(rel)) throw new Error(`refusing to age ${p}: outside the temp folder`);
}

/** Ages one linked worktree (and its branch reflog) to `ageMs` before now. */
export function ageWorktree(wt, ageMs) {
	const t = new Date(Date.now() - ageMs);
	const gitDir = git(wt, "rev-parse", "--path-format=absolute", "--git-dir");
	const commonDir = git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir");
	for (const p of [wt, gitDir, commonDir]) assertInTemp(p);
	const branch = (() => {
		try {
			return git(wt, "symbolic-ref", "--quiet", "--short", "HEAD");
		} catch {
			return "";
		}
	})();
	touchTree(gitDir, t);
	fs.utimesSync(wt, t, t);
	if (branch) {
		const log = path.join(commonDir, "logs", "refs", "heads", ...branch.split("/"));
		if (fs.existsSync(log)) fs.utimesSync(log, t, t);
	}
}

/** Ages every linked worktree of the repository (default 8 days: past both idle limits). */
export function ageWorktrees(repoRoot, ageMs = 8 * DAY) {
	const lines = git(repoRoot, "worktree", "list", "--porcelain").split(/\r?\n/);
	const wts = lines.filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)).slice(1);
	for (const wt of wts) if (fs.existsSync(wt)) ageWorktree(wt, ageMs);
}
