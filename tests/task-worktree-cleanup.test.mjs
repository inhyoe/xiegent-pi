// Worktree reporting, the node_modules junction and path remap, direct against
// extensions/xiegent-task/worktree.ts in real temp git repositories: a task's worktree is never
// deleted automatically (the child stays alive-idle and a panel shares it), so the report counts what
// is in it and names the manual removal, a git failure says "changes unknown" instead of "no
// changes", `status.showUntrackedFiles=all` is passed so a `no`-configured repository still counts new
// files, and `~/<repo>` / `~\<repo>` forms are remapped like absolute paths.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWorktree, fastForwardReviewWorktree, inspectWorktree, linkSharedNodeModules, remapPath, trustedSharedNodeModulesCli, remapPaths, remapText, worktreeNote, worktreePrompt } from "../extensions/xiegent-task/worktree.ts";
import { createTaskRegistry } from "../extensions/xiegent-task/task-registry.ts";
import { emptyUsage } from "../extensions/xiegent-task/child-run.ts";
import { tmpDir } from "./tmp.mjs";

const tmp = tmpDir("xg-worktree-cleanup-");
let seq = 0;
const win = process.platform === "win32";
// The remap rule follows the file system: Windows and macOS fold case (APFS is case-insensitive by
// default), Linux is exact. Folding errs towards the worktree, which is the safe direction.
const foldsCase = win || process.platform === "darwin";

/** A git repository with one commit, a subdirectory and a parent `node_modules` with a sentinel in it. */
function repo() {
	const root = path.join(tmp, `repo${++seq}`);
	fs.mkdirSync(path.join(root, "sub"), { recursive: true });
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	fs.writeFileSync(path.join(root, "sub", "a.ts"), "export const a = 1;\n");
	const g = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("config", "commit.gpgsign", "false");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	const nodeModules = path.join(root, "node_modules");
	fs.mkdirSync(path.join(nodeModules, "pkg"), { recursive: true });
	fs.writeFileSync(path.join(nodeModules, "sentinel.txt"), "the parent's dependency tree\n");
	return { root, nodeModules, g };
}

/** A fresh worktree (branch unique per call) plus the helpers that observe it. */
async function worktree(name) {
	const { root, nodeModules } = repo();
	const made = await createWorktree({ cwd: root, taskId: name });
	assert.equal(made.ok, true, made.ok ? "" : made.error);
	return {
		...made,
		info: made.info,
		nodeModules,
		branches: () => execFileSync("git", ["branch", "--format=%(refname:short)"], { cwd: root, stdio: "pipe" }).toString().split("\n").filter(Boolean),
		listed: () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: root, stdio: "pipe" }).toString().split("\\").join("/").includes(made.info.path.split("\\").join("/")),
	};
}

/** Adds `node_modules/` to this worktree's ignore file, as a real repository with dependencies would. */
function ignoreNodeModules(wt) {
	const rel = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: wt, stdio: "pipe" }).toString().trim();
	fs.mkdirSync(path.dirname(path.resolve(wt, rel)), { recursive: true });
	fs.writeFileSync(path.resolve(wt, rel), "node_modules/\n");
}

/** Corrupts the worktree's index so the next `git status` exits non-zero (no environment seam). */
function breakIndex(wt) {
	const rel = execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: wt, stdio: "pipe" }).toString().trim();
	fs.writeFileSync(path.resolve(wt, rel), "this is not a git index\n");
}
const infoFor = (over) => ({ repoRoot: path.join(path.sep, "repo"), path: path.join(path.sep, "wt"), branch: "b", base: "sha", cwd: path.join(path.sep, "wt"), ...over });

test("a failed git status reports the worktree with changes unknown and keeps it", async () => {
	const wt = await worktree("statusfail");
	breakIndex(wt.info.path);
	const report = await inspectWorktree(wt.info);
	assert.equal(report.ok, false, JSON.stringify(report));
	assert.match(report.reason ?? "", /git status failed/, JSON.stringify(report));
	assert.match(worktreeNote(wt.info, report), /\(changes unknown: git status failed/);
	assert.ok(fs.existsSync(wt.info.path), "nothing is ever removed at completion");
	assert.ok(wt.branches().includes(wt.info.branch), "and its branch stays");
});

test("a rev-list that cannot be read (not an exit 0 integer) is reported, not read as no changes", async () => {
	const wt = await worktree("revlistfail");
	// A base that does not resolve: the count exits non-zero with no integer on stdout.
	const report = await inspectWorktree({ ...wt.info, base: "0123456789abcdef0123456789abcdef01234567" });
	assert.equal(report.ok, false, JSON.stringify(report));
	assert.match(report.reason ?? "", /git rev-list --count .* failed/, JSON.stringify(report));
	assert.ok(fs.existsSync(wt.info.path));
	assert.ok(wt.branches().includes(wt.info.branch));
});

test("an untracked file in the worktree counts as a change", async () => {
	const wt = await worktree("untracked");
	fs.writeFileSync(path.join(wt.info.path, "scratch.txt"), "the child's new file\n");
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 1, commits: 0 });
	assert.match(worktreeNote(wt.info, report), /branch: xiegent\/task-untracked \(1 files changed, 0 commits\)/);
	assert.ok(fs.existsSync(path.join(wt.info.path, "scratch.txt")));
});

test("a commit on top of the base counts as a change even with a clean tree", async () => {
	const wt = await worktree("commits");
	fs.writeFileSync(path.join(wt.info.path, "sub", "a.ts"), "export const a = 2;\n");
	execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qam", "child work"], { cwd: wt.info.path, stdio: "pipe" });
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 1, commits: 1 });
	assert.ok(fs.existsSync(wt.info.path));
});

test("commits plus uncommitted files: the note says the branch alone is not the whole result", async () => {
	// 2026-12-08: an agy run commits the implementer's work, a reviewer's own fix stays in the tree, and merging
	// only the branch dropped it. The same file edited again after its commit counts once in each number.
	const wt = await worktree("mixed");
	fs.writeFileSync(path.join(wt.info.path, "sub", "a.ts"), "export const a = 2;\n");
	execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qam", "implementer"], { cwd: wt.info.path, stdio: "pipe" });
	fs.writeFileSync(path.join(wt.info.path, "sub", "a.ts"), "export const a = 3;\n");
	fs.writeFileSync(path.join(wt.info.path, "review-fix.txt"), "reviewer\n");
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 2, commits: 1, uncommitted: 2 });
	const note = worktreeNote(wt.info, report);
	assert.ok(
		note.includes("branch: xiegent/task-mixed (2 files changed, 1 commits); 2 uncommitted files are not on the branch yet: commit them on xiegent/task-mixed before merging it. node_modules there"),
		note,
	);
	// Committing them clears the warning: a clean tree on top of commits is the plain count again.
	execFileSync("git", ["add", "--", "sub/a.ts", "review-fix.txt"], { cwd: wt.info.path, stdio: "pipe" });
	execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "reviewer"], { cwd: wt.info.path, stdio: "pipe" });
	const after = await inspectWorktree(wt.info);
	assert.deepEqual(after, { ok: true, changed: 2, commits: 2 });
	assert.equal(worktreeNote(wt.info, after).includes("uncommitted"), false);
});

test("a clean worktree is kept and reported as no changes, with the manual removal spelled out", async () => {
	const wt = await worktree("clean");
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 0, commits: 0 });
	const note = worktreeNote(wt.info, report);
	assert.match(note, new RegExp(`^worktree: ${wt.info.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} branch: xiegent/task-clean \\(no changes\\)`), note);
	assert.ok(note.includes(`git worktree remove "${wt.info.path}" && git branch -D xiegent/task-clean`), note);
	assert.match(note, /node_modules there is a symlink \(a junction on Windows\): unlink it first/, "the junction hint comes before the removal command");
	assert.ok(note.indexOf("junction") < note.indexOf("git worktree remove"), note);
	assert.ok(fs.existsSync(wt.info.path), `${wt.info.path} must still be there`);
	assert.ok(wt.branches().includes(wt.info.branch), `the branch is kept too: ${wt.branches().join(", ")}`);
	assert.ok(wt.listed(), "the worktree stays registered with the repository");
});

test("the junction hint unlinks node_modules before the removal, so the parent's dependencies survive", async () => {
	const wt = await worktree("junction");
	const link = path.join(wt.info.path, "node_modules");
	assert.ok(fs.lstatSync(link).isSymbolicLink(), "createWorktree links the parent's node_modules");
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 0, commits: 0 }, "the link createWorktree made is not counted as a change");
	const note = worktreeNote(wt.info, report);
	const expected = win ? `rmdir "${link}"` : `rm "${link}"`;
	assert.ok(note.includes(expected), `the hint must unlink the junction first (${expected}):\n${note}`);
	// Following the hint by hand: unlink, then git removes only the worktree. The link is a real directory
	// entry (a junction) on Windows and a symlink elsewhere, where `rmdir` fails with ENOTDIR.
	if (win) fs.rmdirSync(link);
	else fs.unlinkSync(link);
	execFileSync("git", ["worktree", "remove", wt.info.path], { cwd: wt.info.repoRoot, stdio: "pipe" });
	assert.ok(!fs.existsSync(wt.info.path));
	assert.ok(fs.existsSync(path.join(wt.nodeModules, "sentinel.txt")), "removal must not follow the junction into the parent");
	assert.ok(fs.existsSync(path.join(wt.nodeModules, "pkg")), "the parent's node_modules is intact");
});

test("a repository with status.showUntrackedFiles=no still counts a new file", async () => {
	const wt = await worktree("untrackedno");
	// A repo (or its global config) that hides untracked files: `git status --porcelain` alone would
	// print nothing and read as "no changes". The -c override must still see the child's new file.
	execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: wt.info.repoRoot, stdio: "pipe" });
	fs.writeFileSync(path.join(wt.info.path, "new-only.txt"), "the child's only change\n");
	const plain = execFileSync("git", ["status", "--porcelain"], { cwd: wt.info.path, stdio: "pipe" }).toString().trim();
	assert.equal(plain, "", "the repository really is configured to hide untracked files");
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 1, commits: 0 });
	assert.match(worktreeNote(wt.info, report), /\(1 files changed, 0 commits\)/);
	assert.ok(fs.existsSync(wt.info.path));
});

/**
 * A repository whose main checkout has no node_modules (a live pi package is kept without dependencies) and a
 * second worktree of it that has a real one: `lock` writes package-lock.json in both, `otherLock` overrides the
 * second worktree's copy.
 */
function repoWithoutDeps({ lock = "{\"lockfileVersion\":3}\n", otherLock, otherLink = false } = {}) {
	const { root, g } = repo();
	fs.rmSync(path.join(root, "node_modules"), { recursive: true, force: true });
	if (lock !== null) fs.writeFileSync(path.join(root, "package-lock.json"), lock);
	const other = path.join(tmp, `other${seq}`);
	g("worktree", "add", "-q", "-b", `deps${seq}`, other);
	if (lock !== null || otherLock !== undefined) fs.writeFileSync(path.join(other, "package-lock.json"), otherLock ?? lock);
	const deps = path.join(other, "node_modules");
	if (otherLink) {
		const elsewhere = path.join(tmp, `elsewhere${seq}`, "node_modules");
		fs.mkdirSync(path.join(elsewhere, "pkg"), { recursive: true });
		fs.symlinkSync(elsewhere, deps, "junction");
	} else {
		fs.mkdirSync(path.join(deps, "pkg"), { recursive: true });
		fs.writeFileSync(path.join(deps, "sentinel.txt"), "the other worktree's dependency tree\n");
	}
	return { root, other, deps };
}

test("a main checkout without node_modules links a real node_modules of another worktree with the same package-lock.json", async () => {
	const { root, other, deps } = repoWithoutDeps();
	const made = await createWorktree({ cwd: root, taskId: "nm-fallback" });
	assert.equal(made.ok, true, made.ok ? "" : made.error);
	const link = path.join(made.info.path, "node_modules");
	assert.ok(fs.lstatSync(link).isSymbolicLink(), "the worktree gets a link, not a copy");
	assert.equal(fs.realpathSync(link), fs.realpathSync(deps), "the link points at the other worktree's node_modules");
	assert.ok(fs.existsSync(path.join(link, "sentinel.txt")));
	assert.ok(made.warnings.some((w) => w.includes("node_modules linked from") && w.includes(path.basename(other))), `the source is named: ${JSON.stringify(made.warnings)}`);
	assert.deepEqual(await inspectWorktree(made.info), { ok: true, changed: 0, commits: 0 }, "the link is not counted as the child's work");
	assert.match(worktreeNote(made.info, await inspectWorktree(made.info)), /unlink it first/, "the removal hint still unlinks it first");
});

test("no fallback link when the other worktree's package-lock.json differs, the repository has none, or its node_modules is itself a link", async () => {
	for (const [name, opts] of [["lockdiff", { otherLock: "{\"lockfileVersion\":2}\n" }], ["nolock", { lock: null }], ["linked", { otherLink: true }]]) {
		const { root } = repoWithoutDeps(opts);
		const made = await createWorktree({ cwd: root, taskId: `nm-${name}` });
		assert.equal(made.ok, true, made.ok ? "" : made.error);
		assert.equal(fs.existsSync(path.join(made.info.path, "node_modules")), false, `${name}: no node_modules link`);
		assert.equal(made.warnings.some((w) => w.includes("node_modules linked from")), false, `${name}: no fallback note`);
	}
});

test("the repository's own node_modules still wins over another worktree's", async () => {
	const { root, g, nodeModules } = repo();
	fs.writeFileSync(path.join(root, "package-lock.json"), "{}\n");
	const other = path.join(tmp, `own-other${seq}`);
	g("worktree", "add", "-q", "-b", `own-deps${seq}`, other);
	fs.writeFileSync(path.join(other, "package-lock.json"), "{}\n");
	fs.mkdirSync(path.join(other, "node_modules"), { recursive: true });
	const made = await createWorktree({ cwd: root, taskId: "nm-own" });
	assert.equal(made.ok, true, made.ok ? "" : made.error);
	assert.equal(fs.realpathSync(path.join(made.info.path, "node_modules")), fs.realpathSync(nodeModules));
	assert.equal(made.warnings.some((w) => w.includes("node_modules linked from")), false);
});

test("a real node_modules directory in the worktree is the child's work and counts", async () => {
	const wt = await worktree("realnode");
	const link = path.join(wt.info.path, "node_modules");
	fs.unlinkSync(link); // the child installed its own dependencies instead of using the junction
	fs.mkdirSync(path.join(link, "pkg"), { recursive: true });
	fs.writeFileSync(path.join(link, "pkg", "installed.js"), "installed in the worktree\n");
	const report = await inspectWorktree(wt.info);
	assert.equal(report.ok, true, JSON.stringify(report));
	assert.equal(report.changed, 1, JSON.stringify(report));
	assert.ok(fs.existsSync(wt.info.path));
});

test("remapPath maps ~, file:// and absolute repository entries into the worktree and keeps the boundary", () => {
	const info = infoFor({});
	const under = (...parts) => path.join(info.repoRoot, ...parts);
	assert.equal(remapPath(under("src", "a.ts"), info), path.join(info.path, "src", "a.ts"));
	assert.equal(remapPath(`@${under("src", "a.ts")}`, info), `@${under("src", "a.ts")}`, "a leading @ names a folder under the child's cwd, so the entry is relative");
	assert.equal(remapPath("@types/a.d.ts", info), "@types/a.d.ts");
	assert.equal(remapPath(under("@types", "a.d.ts"), info), path.join(info.path, "@types", "a.d.ts"));
	assert.equal(remapPath(pathToFileURL(under("@types", "a.d.ts")).href, info), path.join(info.path, "@types", "a.d.ts"), "a file URL names the shared tree too");
	assert.equal(remapPath("file:///foo%ZZ", info), "file:///foo%ZZ", "a malformed URL stays as written");
	assert.equal(remapPath(under("src").split(path.sep).join("/"), info), path.join(info.path, "src"), "forward slashes are fine");
	assert.equal(remapPath(`${under("src")}/`, info), `${path.join(info.path, "src")}/`, "a trailing slash marks a directory");
	assert.equal(remapPath(info.repoRoot, info), info.path, "the repository root itself maps to the worktree root");
	assert.equal(remapPath(`${under("..")}-other/a.ts`, info), `${under("..")}-other/a.ts`, "a sibling directory is outside the repo");
	assert.equal(remapPath(path.join(path.sep, "elsewhere", "a.ts"), info), path.join(path.sep, "elsewhere", "a.ts"));
	assert.equal(remapPath("src/a.ts", info), "src/a.ts", "a relative entry already resolves inside the worktree");
	assert.deepEqual(remapPaths([under("a.ts"), "b.ts", "@c/d.ts"], info), [path.join(info.path, "a.ts"), "b.ts", "@c/d.ts"]);
	assert.equal(remapPaths(undefined, info), undefined);

	// ~ expands against the home directory, so a path under it inside the repo is remapped.
	const home = os.homedir();
	const fake = infoFor({ repoRoot: path.join(home, "xg-repo"), path: path.join(home, "xg-wt") });
	assert.equal(remapPath("@~/xg-repo/lib/x.ts", fake), "@~/xg-repo/lib/x.ts", "`@~` is a folder name, not the home directory");
	assert.equal(remapPath("~/xg-repo/lib/x.ts", fake), path.join(home, "xg-wt", "lib", "x.ts"));
	assert.equal(remapPath("~/xg-repo-other/x.ts", fake), "~/xg-repo-other/x.ts", "a home-relative sibling stays put");
	assert.equal(remapPath("~/outside/x.ts", fake), "~/outside/x.ts", "a home path outside the repo is left alone");
});

test("remapPath is case- and slash-insensitive where the file system folds case, and exact elsewhere", () => {
	if (!win) {
		const info = infoFor({});
		assert.equal(remapPath(path.join(info.repoRoot, "sub").split(path.sep).join("/") + "/a.ts", info), path.join(info.path, "sub", "a.ts"));
		// A mixed-case root, so a folding platform and an exact one cannot agree by accident.
		const mixed = infoFor({ repoRoot: path.join(path.sep, "Repo"), path: path.join(path.sep, "wt") });
		const other = path.join(path.sep, "repo", "a.ts");
		if (foldsCase) {
			// macOS: the same directory spelled with another case still lives in the repository, so the
			// entry is moved into the worktree (the child must not be sent back to the shared checkout).
			assert.equal(remapPath(other, mixed), path.join(mixed.path, "a.ts"), "case is folded on macOS");
			assert.equal(remapPath(path.join(path.sep, "REPO", "sub", "a.ts"), mixed), path.join(mixed.path, "sub", "a.ts"));
			assert.equal(remapPath(`${path.join(path.sep, "Repo")}-other/a.ts`, mixed), `${path.join(path.sep, "Repo")}-other/a.ts`, "a sibling whose name only starts with the root is still outside");
		} else {
			assert.equal(remapPath(other, mixed), other, "a case-different root is a different path on Linux");
		}
		return;
	}
	const info = infoFor({ repoRoot: "C:\\repo", path: "C:\\wt" });
	assert.equal(remapPath("C:\\repo\\src\\a.ts", info), path.join("C:\\wt", "src", "a.ts"));
	assert.equal(remapPath("c:/repo/src/a.ts", info), path.join("C:\\wt", "src", "a.ts"), "lower case and forward slashes still match");
	assert.equal(remapPath("C:/REPO/src/A.ts", info), path.join("C:\\wt", "src", "A.ts"), "the entry's own casing is kept");
	assert.equal(remapPath("C:/repo-other/a.ts", info), "C:/repo-other/a.ts", "a prefix sibling must not match");
	assert.equal(remapPath("C:\\repository\\a.ts", info), "C:\\repository\\a.ts");
});

test("remapText rewrites every mention of the repo root with a path boundary, matching case and slashes", () => {
	const repoRoot = path.join(tmp, "promptrepo");
	const info = infoFor({ repoRoot, path: path.join(tmp, "promptwt") });
	const fwd = repoRoot.split("\\").join("/");
	const variants = [repoRoot, fwd];
	if (foldsCase) variants.push(repoRoot.toUpperCase(), `@${fwd.toLowerCase()}`);
	for (const v of variants) {
		const at = v.startsWith("@") ? "@" : "";
		assert.equal(remapText(`${v}/sub/a.ts`, info), `${at}${v.includes("\\") ? info.path : info.path.split("\\").join("/")}/sub/a.ts`, v);
		const out = remapText(`(see "${v}")`, info);
		assert.ok(!out.toLowerCase().includes(v.toLowerCase()), `no repository path may survive: ${out}`);
	}
	assert.ok(remapText(`run in ${fwd}`, info).includes(info.path.split("\\").join("/")), "a forward-slash mention gets a forward-slash worktree path");
	assert.ok(remapText(`run in ${repoRoot}`, info).includes(info.path), "a backslash mention gets the native worktree path");
	// A path that only starts with the root, or continues past it without a separator, is not the root.
	for (const near of [`${repoRoot}-other/a.ts`, `${path.dirname(repoRoot)}/${path.basename(repoRoot)}2/b.ts`, `${fwd}x/d.ts`]) {
		assert.equal(remapText(`leave ${near}`, info), `leave ${near}`, `${near} must not be rewritten`);
	}
});

test("remapText rewrites the ~ and ~\\ forms of the repo root too", () => {
	const home = os.homedir();
	const info = infoFor({ repoRoot: path.join(home, "xiegent"), path: path.join(home, "wt") });
	// `~` and `~\` name the same tree as the absolute path: the child must not touch the shared checkout.
	assert.equal(remapText("edit ~/xiegent/a.ts please", info), `edit ${info.path.split("\\").join("/")}/a.ts please`);
	assert.equal(remapText("edit ~\\xiegent\\a.ts please", info), `edit ${info.path}\\a.ts please`);
	assert.equal(remapText("edit @~/xiegent/a.ts please", info), `edit @${info.path.split("\\").join("/")}/a.ts please`, "the @~/ form pi's file tools use is rewritten too");
	assert.equal(remapText("see ~/xiegent", info), `see ${info.path.split("\\").join("/")}`, "the root itself is rewritten");
	// Boundaries: a repository whose name only starts with ours, and a plain home path, are left alone.
	assert.equal(remapText("leave ~/xiegent-other/a.ts", info), "leave ~/xiegent-other/a.ts");
	assert.equal(remapText("leave ~/notes/a.ts", info), "leave ~/notes/a.ts");
	assert.equal(remapText("leave ~other/xiegent/a.ts", info), "leave ~other/xiegent/a.ts", "a tilde inside a name is not the home directory");
	// The absolute forms still match in the same call.
	const both = remapText(`a ${info.repoRoot}/x.ts b ~/xiegent/y.ts`, info);
	assert.ok(!both.includes(info.repoRoot) && !both.includes("~/xiegent"), both);
});

test("worktreePrompt remaps the prompt and appends the worktree note", () => {
	const repoRoot = path.join(tmp, "noteRepo");
	const info = infoFor({ repoRoot, path: path.join(tmp, "noteWt"), branch: "xiegent/task-n1" });
	const out = worktreePrompt(`Change ${repoRoot}/sub/a.ts and ${repoRoot.split("\\").join("/")}/readme.txt`, info);
	assert.ok(!out.toLowerCase().includes(repoRoot.toLowerCase()), out);
	assert.ok(out.includes(`${info.path}/sub/a.ts`) || out.includes(`${info.path}\\sub\\a.ts`), out);
	assert.ok(out.includes(`${info.path.split("\\").join("/")}/readme.txt`), out);
	assert.match(out, new RegExp(`<worktree>\\nYou are working in an isolated git worktree: ${info.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(branch xiegent/task-n1\\)`));
});

test("remapText remaps a path inside a backtick, a quote, a parenthesis or after @ (absolute, ~/ and ~\\ forms)", () => {
	const home = os.homedir();
	const repoRoot = path.join(home, "xiegent");
	const info = infoFor({ repoRoot, path: path.join(tmp, "boundaryWt") });
	const fwd = info.path.split("\\").join("/");
	// The absolute and the home-relative forms name the same tree; every boundary marker must let the
	// match through. A backtick is the case a `\\-~` range in the lookbehind class silently blocked.
	const forms = [
		{ repo: repoRoot, wt: info.path }, // native absolute
		{ repo: repoRoot.split("\\").join("/"), wt: fwd }, // forward-slash absolute
		{ repo: "~/xiegent", wt: fwd }, // ~/ form
		{ repo: "~\\xiegent", wt: info.path }, // ~\ form keeps the text's slash style
	];
	for (const { repo, wt } of forms) {
		assert.equal(remapText(`edit \`${repo}/a.ts\``, info), `edit \`${wt}/a.ts\``, `backtick boundary, ${repo}`);
		assert.equal(remapText(`edit "${repo}/a.ts"`, info), `edit "${wt}/a.ts"`, `double-quote boundary, ${repo}`);
		assert.equal(remapText(`edit (${repo}/a.ts)`, info), `edit (${wt}/a.ts)`, `parenthesis boundary, ${repo}`);
		assert.equal(remapText(`edit @${repo}/a.ts`, info), `edit @${wt}/a.ts`, `@ boundary, ${repo}`);
		assert.equal(remapText(`[${repo}/a.ts]`, info), `[${wt}/a.ts]`, `bracket boundary, ${repo}`);
		assert.equal(remapText(`{${repo}/a.ts}`, info), `{${wt}/a.ts}`, `brace boundary, ${repo}`);
		assert.equal(remapText(`<${repo}/a.ts>`, info), `<${wt}/a.ts>`, `angle boundary, ${repo}`);
		assert.equal(remapText(`x=${repo}/a.ts`, info), `x=${wt}/a.ts`, `assignment boundary, ${repo}`);
		// A preceding path character still means "the tail of a longer path", not the root.
		for (const before of ["a", "0", "_", "-", ".", "~"]) {
			const text = `see ${before}${repo}/a.ts`;
			assert.equal(remapText(text, info), text, `a preceding "${before}" must not match, ${repo}`);
		}
	}
});

test("a staged rename counts as one changed file, and a rename plus another edit as two", async () => {
	const renamed = await worktree("renameonly");
	execFileSync("git", ["mv", "readme.txt", "renamed.txt"], { cwd: renamed.info.path, stdio: "pipe" });
	const porcelain = execFileSync("git", ["status", "--porcelain", "-z"], { cwd: renamed.info.path, stdio: "pipe" }).toString();
	assert.ok(porcelain.startsWith("R  renamed.txt\u0000readme.txt\u0000"), JSON.stringify(porcelain));
	const alone = await inspectWorktree(renamed.info);
	assert.deepEqual(alone, { ok: true, changed: 1, commits: 0 }, "the rename's source token is not a file of its own");
	assert.match(worktreeNote(renamed.info, alone), /\(1 files changed, 0 commits\)/);

	const both = await worktree("renameplus");
	execFileSync("git", ["mv", "readme.txt", "renamed.txt"], { cwd: both.info.path, stdio: "pipe" });
	fs.writeFileSync(path.join(both.info.path, "sub", "a.ts"), "export const a = 2;\n");
	const report = await inspectWorktree(both.info);
	assert.deepEqual(report, { ok: true, changed: 2, commits: 0 }, "the rename and the edited file, and nothing invented");
});

test("a rename committed beyond the base is one file, and a non-ASCII path is not counted twice", async () => {
	const wt = await worktree("renamecommit");
	const g = (...args) => execFileSync("git", args, { cwd: wt.info.path, stdio: "pipe" }).toString().trim();
	fs.writeFileSync(path.join(wt.info.path, "caf\u00e9.txt"), "accented\n");
	// Named explicitly: `add -A` would also commit the worktree's node_modules junction content.
	g("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "caf\u00e9.txt");
	g("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "add accented");
	g("mv", "readme.txt", "renamed.txt");
	g("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "rename");
	const report = await inspectWorktree(wt.info);
	assert.deepEqual(report, { ok: true, changed: 2, commits: 2 }, "caf\u00e9.txt and renamed.txt: neither is counted twice");
});

test("the junction hint appears only when node_modules really is a link", async () => {
	// Absent: nothing to unlink first.
	const none = await worktree("nolink");
	fs.unlinkSync(path.join(none.info.path, "node_modules"));
	const noneNote = worktreeNote(none.info, { ok: true, changed: 0, commits: 0 });
	assert.equal(noneNote.includes("junction"), false, noneNote);
	assert.ok(noneNote.includes(`(no changes). remove with: git worktree remove "${none.info.path}"`), noneNote);
	// A real directory: the child's own dependencies, and no link to unlink.
	const real = await worktree("realdir");
	fs.unlinkSync(path.join(real.info.path, "node_modules"));
	fs.mkdirSync(path.join(real.info.path, "node_modules", "pkg"), { recursive: true });
	const realNote = worktreeNote(real.info, { ok: true, changed: 0, commits: 0 });
	assert.equal(realNote.includes("junction"), false, realNote);
	assert.ok(realNote.includes(`git worktree remove "${real.info.path}"`), realNote);
});

/** Fake 500 ms flush timer: fire() runs everything queued. */
function fakeTimers() {
	let due = [];
	return {
		setTimer: (fn) => (due.push(fn), due.length),
		clearTimer: () => {},
		fire: () => {
			const fns = due;
			due = [];
			for (const fn of fns) fn();
		},
	};
}

const tick = () => new Promise((r) => setImmediate(r));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** A registry holding one already-completed worktree task; `report` is the injected worktree reader. */
function worktreeRegistry(report) {
	const sent = [];
	const timers = fakeTimers();
	const reg = createTaskRegistry({ send: (m) => sent.push(m), setTimer: timers.setTimer, clearTimer: timers.clearTimer, worktreeReport: report });
	let finish;
	const done = new Promise((r) => (finish = r));
	const wt = { repoRoot: path.join(path.sep, "repo"), path: path.join(path.sep, "repo-wt"), branch: "xiegent/task-t1", base: "sha", cwd: path.join(path.sep, "repo-wt") };
	const state = {
		label: "work",
		prompt: "p",
		cwd: wt.path,
		target: "agent:backend",
		status: "completed",
		output: "Done: x",
		error: undefined,
		items: [],
		usage: emptyUsage(),
		failures: 0,
		startedAt: undefined,
		endedAt: Date.now(),
		lastEventAt: undefined,
		worktree: wt,
	};
	const t = reg.register({ state, controller: new AbortController(), done, finish });
	return { reg, sent, timers, t, wt };
}

/** Waits, in real time, until the registry holds a collected report (the reader is async). */
async function settled(t) {
	for (const end = Date.now() + 5000; t.worktreeCollected === undefined; ) {
		if (Date.now() > end) throw new Error("timed out waiting for the worktree report");
		await tick();
		await pause(2);
	}
}

test("task_output right after completion keeps the worktree line: not delivered until the report is collected", async () => {
	let release;
	const gate = new Promise((r) => (release = r));
	const h = worktreeRegistry(() => gate);
	h.reg.settle(h.t);
	await pause(10); // the reader is in flight, the report is not collected
	// The result omits the line, but the task stays undelivered so the batched notification (the other
	// carrier of that line) is not dropped by the flush filter.
	const early = h.reg.output(h.t.id);
	assert.equal(early.includes("worktree:"), false, early);
	assert.equal(h.t.delivered, false, "an unfinished report must not mark the task delivered");
	release({ ok: true, changed: 1, commits: 0 });
	await settled(h.t);
	const late = h.reg.output(h.t.id);
	assert.ok(late.includes(`worktree: ${h.wt.path} branch: xiegent/task-t1 (1 files changed, 0 commits)`), late);
	assert.equal(h.t.delivered, true, "a result carrying the line is a full delivery");
	h.timers.fire();
	assert.equal(h.sent.length, 0, "no duplicate notification after a full task_output result");
	await h.t.done;
});

test("a report that is still uncollected leaves the later notification carrying the worktree line", async () => {
	let release;
	const gate = new Promise((r) => (release = r));
	const h = worktreeRegistry(() => gate);
	h.reg.settle(h.t);
	await pause(10);
	h.reg.output(h.t.id); // a task_output that could not carry the line
	release({ ok: true, changed: 2, commits: 1 });
	await settled(h.t);
	h.timers.fire();
	assert.equal(h.sent.length, 1, "the completion notification still goes out with the line");
	assert.ok(h.sent[0].content.includes(`worktree: ${h.wt.path} branch: xiegent/task-t1 (2 files changed, 1 commits)`), h.sent[0].content);
	assert.equal(h.sent[0].content.includes("uncommitted"), false, "no warning without uncommitted files");
	await h.t.done;
});

test("the completion notification carries the uncommitted-files warning to the lead", async () => {
	let release;
	const gate = new Promise((r) => (release = r));
	const h = worktreeRegistry(() => gate);
	h.reg.settle(h.t);
	await pause(10);
	release({ ok: true, changed: 2, commits: 1, uncommitted: 1 });
	await settled(h.t);
	h.timers.fire();
	assert.equal(h.sent.length, 1);
	assert.ok(
		h.sent[0].content.includes("(2 files changed, 1 commits); 1 uncommitted files are not on the branch yet: commit them on xiegent/task-t1 before merging it"),
		h.sent[0].content,
	);
	await h.t.done;
});

test("task_output reports the worktree with changes unknown when the git read fails", async () => {
	const h = worktreeRegistry(() => {
		throw new Error("git status failed in /repo-wt (fatal: index file smaller than expected)");
	});
	h.reg.settle(h.t);
	await settled(h.t);
	const text = h.reg.output(h.t.id);
	assert.ok(
		text.includes(`worktree: ${h.wt.path} branch: xiegent/task-t1 (changes unknown: git status failed in /repo-wt (fatal: index file smaller than expected))`),
		text,
	);
	assert.ok(text.includes(`git worktree remove "${h.wt.path}"`), text);
	await h.t.done;
});

/** The live checkout `~/xiegent-pi` (the hermetic home) with both manifests committed: the shared cache scope (#155 R1/R2). */
function assertHermeticHome() {
	assert.equal(os.homedir(), path.join(process.env.XIEGENT_TEST_HERMETIC_ROOT, "home"), "requires --import ./tests/hermetic-env.mjs");
}
function liveRepo() {
	assertHermeticHome();
	const root = path.join(os.homedir(), "xiegent-pi");
	fs.mkdirSync(root);
	const g = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	g("init", "-q", "-b", "main");
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) g("config", k, v);
	fs.writeFileSync(path.join(root, "package.json"), "{}\n");
	fs.writeFileSync(path.join(root, "package-lock.json"), "{\"lockfileVersion\":3}\n");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	return { root, g };
}
const fallbackLines = (warnings) => warnings.filter((w) => w.startsWith("shared node_modules unavailable; using legacy lookup"));

function livePeer(t) {
	const { root, g } = repo();
	const home = path.join(tmp, `shared home ${seq}`);
	const peer = path.join(home, "xiegent-pi");
	fs.writeFileSync(path.join(root, "package-lock.json"), "lock");
	g("add", "package-lock.json");
	g("commit", "-qm", "lock");
	g("worktree", "add", "-q", "--detach", peer);
	fs.mkdirSync(path.join(peer, "node_modules"));
	fs.unlinkSync(path.join(root, "package-lock.json"));
	t.mock.method(os, "homedir", () => home);
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	return { root, g, peer, home };
}

test("missing fixed Git keeps the live same-lock lookup and an unknown scope never takes the parent", async (t) => {
	const { root, peer, home } = livePeer(t);
	const { execFile } = childProcess;
	let missing = true;
	childProcess.execFile = (file, args, options, callback) => {
		if (path.basename(file).toLowerCase() === "git.exe" || (file === "git" && args[0] === "-C" && !missing)) {
			throw Object.assign(new Error("Git unavailable"), { code: missing ? "ENOENT" : "EACCES" });
		}
		if (file === "git" && args[0] === "-C") assert.equal(options.cwd, home);
		return execFile(file, args, options, callback);
	};
	t.after(() => { childProcess.execFile = execFile; syncBuiltinESMExports(); });
	syncBuiltinESMExports();
	const made = await createWorktree({ cwd: root, taskId: "missing-fixed" });
	assert.equal(made.ok, true, made.error);
	assert.equal(fs.realpathSync(path.join(made.info.path, "node_modules")), fs.realpathSync(path.join(peer, "node_modules")));
	missing = false;
	const unknown = await createWorktree({ cwd: root, taskId: "unknown-scope" });
	assert.equal(unknown.ok, true, unknown.error);
	assert.equal(fs.lstatSync(path.join(unknown.info.path, "node_modules"), { throwIfNoEntry: false }), undefined);
});

test("review fast-forward trusts only the creator's unchanged same-lock peer link, even without a parent lock", async (t) => {
	const { root, peer, g } = livePeer(t);
	const deps = path.join(peer, "node_modules");
	fs.writeFileSync(path.join(deps, "dependency"), "peer");
	const { info } = await createWorktree({ cwd: root, taskId: "peer-review" });
	const link = path.join(info.path, "node_modules");
	assert.equal(fs.realpathSync(link), fs.realpathSync(deps));
	fs.writeFileSync(path.join(root, "reviewed"), "first");
	g("add", "reviewed");
	g("commit", "-qm", "adopt");
	const head = g("rev-parse", "HEAD");
	await fastForwardReviewWorktree(info, head);
	assert.equal(g("-C", info.path, "rev-parse", "HEAD"), head);
	assert.equal(fs.readFileSync(path.join(info.path, "reviewed"), "utf8"), "first");
	g("commit", "--allow-empty", "-qm", "next");
	const next = g("rev-parse", "HEAD");
	const reject = () => assert.rejects(fastForwardReviewWorktree(info, next), /uncommitted changes/);
	const dirt = path.join(info.path, "mine");
	fs.writeFileSync(dirt, "mine");
	await reject();
	fs.unlinkSync(dirt);
	fs.writeFileSync(path.join(peer, "package-lock.json"), "different");
	await reject();
	fs.writeFileSync(path.join(peer, "package-lock.json"), "lock");
	const registration = path.join(peer, ".git");
	fs.renameSync(registration, `${registration}.saved`);
	await reject();
	fs.renameSync(`${registration}.saved`, registration);
	ignoreNodeModules(info.path);
	fs.unlinkSync(link);
	fs.symlinkSync(deps, link, "junction");
	await reject();
	assert.equal(g("-C", info.path, "rev-parse", "HEAD"), head);
});

test("review fast-forward preserves creator provenance through the agy adoption-base spread", async (t) => {
	const { root, peer, g } = livePeer(t);
	const deps = path.join(peer, "node_modules");
	fs.writeFileSync(path.join(deps, "dependency"), "peer");
	const adoptedBase = g("rev-parse", "HEAD^");
	const made = await createWorktree({ cwd: root, taskId: "spread-review", startOid: g("rev-parse", "HEAD") });
	assert.equal(made.ok, true, made.error);
	const info = { ...made.info, base: adoptedBase };
	const link = path.join(info.path, "node_modules");
	assert.equal(fs.realpathSync(link), fs.realpathSync(deps));
	assert.match(g("-C", info.path, "status", "--porcelain=v2"), /^\? node_modules\/?$/);
	g("commit", "--allow-empty", "-qm", "next adopted head");
	const next = g("rev-parse", "HEAD");
	await assert.rejects(fastForwardReviewWorktree(JSON.parse(JSON.stringify(info)), next), /uncommitted changes/);
	await fastForwardReviewWorktree(info, next);
	assert.equal(g("-C", info.path, "rev-parse", "HEAD"), next);
	g("commit", "--allow-empty", "-qm", "later");
	fs.unlinkSync(link);
	fs.symlinkSync(deps, link, "junction");
	await assert.rejects(fastForwardReviewWorktree(info, g("rev-parse", "HEAD")), /uncommitted changes/);
	assert.equal(g("-C", info.path, "rev-parse", "HEAD"), next);
});

test("review fast-forward refuses a user-created link to an otherwise eligible peer", async (t) => {
	const { root, peer, g } = livePeer(t);
	const deps = path.join(peer, "node_modules");
	fs.rmdirSync(deps);
	const { info } = await createWorktree({ cwd: root, taskId: "user-review" });
	fs.mkdirSync(deps);
	fs.writeFileSync(path.join(deps, "dependency"), "peer");
	fs.symlinkSync(deps, path.join(info.path, "node_modules"), "junction");
	g("commit", "--allow-empty", "-qm", "next");
	await assert.rejects(fastForwardReviewWorktree(info, g("rev-parse", "HEAD")), /uncommitted changes/);
});

test("the live repository without trusted capabilities: one warning, the same-lock lookup in worktree order, the parent only by that rule, no lock links nothing", async () => {
	const { root, g } = liveRepo();
	// The parent's node_modules is a link: the generic parent-first rule would take it, the shared scope must not.
	const elsewhere = path.join(tmp, "live-elsewhere");
	fs.mkdirSync(path.join(elsewhere, "pkg"), { recursive: true });
	fs.symlinkSync(elsewhere, path.join(root, "node_modules"), "junction");
	const other = path.join(tmp, "live-other");
	g("worktree", "add", "-q", "-b", "live-deps", other);
	fs.mkdirSync(path.join(other, "node_modules", "pkg"), { recursive: true });
	const made = await createWorktree({ cwd: root, taskId: "live-fallback" });
	assert.equal(made.ok, true, made.ok ? "" : made.error);
	assert.equal(fs.realpathSync(path.join(made.info.path, "node_modules")), fs.realpathSync(path.join(other, "node_modules")));
	assert.deepEqual(made.warnings, [`shared node_modules unavailable; using legacy lookup; node_modules linked from ${path.resolve(other)}`]);
	assert.equal(fs.existsSync(path.join(os.homedir(), ".xiegent-worktrees", ".node_modules")), false, "no shared root without trust");
	// A real parent node_modules with the same lock comes first in `git worktree list` order.
	if (win) fs.rmdirSync(path.join(root, "node_modules"));
	else fs.unlinkSync(path.join(root, "node_modules"));
	fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
	const parentFirst = await createWorktree({ cwd: root, taskId: "live-parent" });
	assert.equal(parentFirst.ok, true, parentFirst.ok ? "" : parentFirst.error);
	assert.equal(fs.realpathSync(path.join(parentFirst.info.path, "node_modules")), fs.realpathSync(path.join(root, "node_modules")));
	assert.equal(fallbackLines(parentFirst.warnings).length, 1);
	// A different lock everywhere else: no link, the warning alone.
	fs.writeFileSync(path.join(root, "package-lock.json"), "{\"lockfileVersion\":2}\n");
	fs.writeFileSync(path.join(other, "package-lock.json"), "{\"lockfileVersion\":2}\n");
	const none = await createWorktree({ cwd: root, taskId: "live-none" });
	assert.equal(none.ok, true, none.ok ? "" : none.error);
	assert.equal(fs.existsSync(path.join(none.info.path, "node_modules")), false);
	assert.deepEqual(none.warnings, ["shared node_modules unavailable; using legacy lookup"]);
	// No lock: no link and no warning, although the parent has a real node_modules.
	g("checkout", "--", "package-lock.json");
	g("rm", "-q", "package-lock.json");
	g("commit", "-q", "-m", "no lock");
	const noLock = await createWorktree({ cwd: root, taskId: "live-nolock" });
	assert.equal(noLock.ok, true, noLock.ok ? "" : noLock.error);
	assert.equal(fs.existsSync(path.join(noLock.info.path, "node_modules")), false);
	assert.deepEqual(noLock.warnings, []);
});

test("linkSharedNodeModules: a verified link needs no fallback; a cache miss starts the trusted worker without waiting and keeps the legacy lookup", async () => {
	const { root } = repoWithoutDeps();
	const wt = path.join(tmp, "shared-inject");
	execFileSync("git", ["worktree", "add", "-q", "-b", "shared-inject", wt], { cwd: root, stdio: "pipe" });
	fs.writeFileSync(path.join(wt, "package-lock.json"), "{\"lockfileVersion\":3}\n");
	const hash = "a".repeat(64);
	const linked = [];
	assert.equal(await linkSharedNodeModules(wt, linked, { link: async () => ({ code: 0, hash }) }), undefined);
	assert.deepEqual(linked, [], "a verified shared link carries no warning");
	const skipped = [];
	await linkSharedNodeModules(wt, skipped, { link: async () => ({ code: 11, hash: "" }) });
	assert.deepEqual(skipped, []);
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false);
	const started = [];
	const warnings = [];
	await linkSharedNodeModules(wt, warnings, { link: async () => ({ code: 10, hash }), startPopulate: (w, h) => started.push([w, h]) });
	assert.deepEqual(started, [[wt, hash]], "the worker is started once and not awaited");
	assert.equal(fallbackLines(warnings).length, 1);
	assert.ok(warnings[0].includes("node_modules linked from"), warnings[0]);
	assert.ok(fs.lstatSync(path.join(wt, "node_modules")).isSymbolicLink());
	const failed = [];
	let workersOn12 = 0;
	await linkSharedNodeModules(wt, failed, { link: async () => ({ code: 12, hash }), startPopulate: () => { workersOn12++; } });
	assert.equal(workersOn12, 0, "no worker on 12");
	assert.deepEqual(failed, ["shared node_modules unavailable; using legacy lookup"], "an existing node_modules is never overwritten");
});

test("a dangling cache still permits outside peers but a cache access error fails closed", async (t) => {
	const { root, peer, home } = livePeer(t);
	const cache = path.join(home, ".xiegent-worktrees", ".node_modules");
	fs.mkdirSync(path.dirname(cache));
	fs.symlinkSync(path.join(home, "absent"), cache, "junction");
	const made = await createWorktree({ cwd: root, taskId: "dangling-cache" });
	assert.equal(made.ok, true, made.error);
	assert.equal(fs.realpathSync(path.join(made.info.path, "node_modules")), fs.realpathSync(path.join(peer, "node_modules")));
	const { native } = fs.realpathSync;
	t.mock.method(fs.realpathSync, "native", (p, ...args) => {
		if (p === cache) throw Object.assign(new Error("denied"), { code: "EACCES" });
		return native(p, ...args);
	});
	const denied = await createWorktree({ cwd: root, taskId: "unreadable-cache" });
	assert.equal(denied.ok, true, denied.error);
	assert.equal(fs.existsSync(path.join(denied.info.path, "node_modules")), false);
});

test("the legacy lookup skips a peer inside the shared cache and a peer whose package-lock.json is a link", async (t) => {
	const { root } = repoWithoutDeps({ otherLink: true });
	const lock = "{\"lockfileVersion\":3}\n";
	const add = (wt, lockLink = false) => {
		execFileSync("git", ["worktree", "add", "-q", "-b", `peer${++seq}`, wt], { cwd: root, stdio: "pipe" });
		fs.mkdirSync(path.join(wt, "node_modules", "pkg"), { recursive: true });
		if (lockLink) fs.symlinkSync(path.join(root, "package-lock.json"), path.join(wt, "package-lock.json"), "file");
		else fs.writeFileSync(path.join(wt, "package-lock.json"), lock);
		return wt;
	};
	assertHermeticHome();
	add(path.join(os.homedir(), ".xiegent-worktrees", ".node_modules", `peer-in-cache${seq}`));
	try {
		add(path.join(tmp, `peer-lock-link${seq}`), true);
	} catch (e) {
		if (e?.code !== "EPERM") throw e;
		t.diagnostic("file symlinks need privileges here: the linked-lock peer is not exercised");
	}
	const wt = path.join(tmp, `peer-target${seq}`);
	execFileSync("git", ["worktree", "add", "-q", "-b", `peer-target${seq}`, wt], { cwd: root, stdio: "pipe" });
	fs.writeFileSync(path.join(wt, "package-lock.json"), lock);
	const warnings = [];
	await linkSharedNodeModules(wt, warnings, { link: async () => ({ code: 12, hash: "" }) });
	assert.deepEqual(warnings, ["shared node_modules unavailable; using legacy lookup"]);
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false);
	const good = add(path.join(tmp, `peer-good${seq}`));
	const again = [];
	await linkSharedNodeModules(wt, again, { link: async () => ({ code: 12, hash: "" }) });
	assert.equal(fs.realpathSync(path.join(wt, "node_modules")), fs.realpathSync(path.join(good, "node_modules")), "a regular peer is the positive control");
});

test("a peer losing its lock during lookup yields to the next peer without replacing a racing destination", async (t) => {
	const { root, peer, g } = livePeer(t);
	const firstLock = path.join(root, "package-lock.json");
	fs.writeFileSync(firstLock, "lock");
	const { readFileSync } = fs;
	let preserve = false;
	const wt = path.join(tmp, `racing target ${seq}`);
	g("worktree", "add", "-q", "--detach", wt);
	const link = path.join(wt, "node_modules");
	t.mock.method(fs, "readFileSync", (file, ...args) => {
		if (file === firstLock) {
			if (preserve) fs.mkdirSync(link);
			fs.unlinkSync(firstLock);
		}
		return readFileSync(file, ...args);
	});
	syncBuiltinESMExports();
	await linkSharedNodeModules(wt, []);
	assert.equal(fs.existsSync(firstLock), false);
	assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(peer, "node_modules")));
	fs.unlinkSync(link);
	fs.writeFileSync(firstLock, "lock");
	preserve = true;
	await linkSharedNodeModules(wt, []);
	assert.ok(fs.lstatSync(link).isDirectory());
});

test("fallback rejects a registered peer replaced by an unrelated directory and rechecks the target lock after lookup", async () => {
	const { root, other } = repoWithoutDeps();
	const wt = path.join(tmp, `changed-target${seq}`);
	execFileSync("git", ["worktree", "add", "-q", "-b", `changed-target${seq}`, wt], { cwd: root, stdio: "pipe" });
	const lock = path.join(wt, "package-lock.json");
	fs.copyFileSync(path.join(root, "package-lock.json"), lock);
	const changed = [];
	await linkSharedNodeModules(wt, changed, { link: async () => {
		fs.writeFileSync(lock, "changed");
		return { code: 12, hash: "" };
	} });
	assert.deepEqual(changed, ["shared node_modules unavailable; using legacy lookup"]);
	fs.copyFileSync(path.join(root, "package-lock.json"), lock);
	fs.renameSync(path.join(other, ".git"), path.join(other, "previous-registration"));
	const stale = [];
	await linkSharedNodeModules(wt, stale);
	assert.deepEqual(stale, ["shared node_modules unavailable; using legacy lookup"]);
	assert.equal(fs.lstatSync(path.join(wt, "node_modules"), { throwIfNoEntry: false }), undefined);
});

test("R6: pi pins the LF release helper, not a modified script", async () => {
	const { WINDOWS_HELPER_SHA256: released, WINDOWS_PUBLICATION_SHA256: archive, releaseHelperMatches } = await import("../extensions/xiegent-task/worktree.ts");
	// Next reviewed source of the helper (LF), not yet published; the launcher never trusts it.
	const NEXT_SOURCE_HELPER_SHA256 = "6a8616afde2a8bca76caa776205a149c978f2ec71359713d2c4b8fe528a7178e";
	const source = fs.readFileSync(new URL("../scripts/shared-node-modules.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
	assert.equal(NEXT_SOURCE_HELPER_SHA256, createHash("sha256").update(source).digest("hex"));
	assert.notEqual(NEXT_SOURCE_HELPER_SHA256, createHash("sha256").update(source + "\n").digest("hex"));
	// The frozen installed release pair (provenance: scripts/shared-node-modules.mjs at 1e85abf and its archive receipt).
	assert.equal(released, "fa7b4328e58a7c03358b4e84cc73bab2199371a4e9d39861f9fe29689d33f990");
	assert.equal(archive, "6196e5a74bdbcdc3bf09d58d10011f5a861869cd4481a77783d990fc3ea9a17e");
	assert.notEqual(released, NEXT_SOURCE_HELPER_SHA256, "the released file and the next source are distinct pins");
	// Pre-launch decision: a helper that is not the released file fails closed, including the current source.
	const dir = fs.mkdtempSync(path.join(tmp, "release-helper-"));
	const current = path.join(dir, "shared-node-modules.mjs");
	fs.writeFileSync(current, source);
	assert.equal(releaseHelperMatches(current), false, "the checkout's helper is not the release");
	assert.equal(releaseHelperMatches(current, NEXT_SOURCE_HELPER_SHA256), true);
	assert.equal(releaseHelperMatches(current, NEXT_SOURCE_HELPER_SHA256.toUpperCase()), false);
	fs.writeFileSync(current, source + "\n");
	assert.equal(releaseHelperMatches(current, NEXT_SOURCE_HELPER_SHA256), false, "one extra byte is refused");
	assert.equal(releaseHelperMatches(path.join(dir, "missing.mjs"), released), false);
	assert.equal(releaseHelperMatches(dir, released), false);
	const src = fs.readFileSync(new URL("../extensions/xiegent-task/worktree.ts", import.meta.url), "utf8");
	const body = src.slice(src.indexOf("const productionPlatform"), src.indexOf("export function trustedSharedNodeModulesCli"));
	const check = body.indexOf('if (stdout !== "verified" || !releaseHelperMatches(script)) return failed;');
	assert.ok(check > 0 && check < body.indexOf("trustedSharedNodeModulesCli("), "the released-helper pin precedes the helper launch");
});

test("R6: pi launches the helper only for the exact pinned publication receipt", async () => {
	const { WINDOWS_PUBLICATION_SHA256: pin, publicationReceiptMatches } = await import("../extensions/xiegent-task/worktree.ts");
	assert.equal(pin, "6196e5a74bdbcdc3bf09d58d10011f5a861869cd4481a77783d990fc3ea9a17e");
	const dir = fs.mkdtempSync(path.join(tmp, "receipt-"));
	const write = (name, bytes) => {
		const p = path.join(dir, name);
		fs.writeFileSync(p, bytes);
		return p;
	};
	const exact = write("exact", `${pin}\n`);
	assert.equal(publicationReceiptMatches(exact), true);
	const other = "0".repeat(64);
	for (const [name, bytes] of [
		["other", `${other}\n`],
		["upper", `${pin.toUpperCase()}\n`],
		["crlf", `${pin}\r\n`],
		["nolf", pin],
		["extra", `${pin}\n\n`],
		["bom", `\ufeff${pin}\n`],
		["empty", ""],
	]) {
		assert.equal(publicationReceiptMatches(write(name, bytes)), false, name);
	}
	// A well-formed receipt for another archive is refused even though its format is valid.
	assert.equal(publicationReceiptMatches(write("valid-other", `${other}\n`)), false);
	assert.equal(publicationReceiptMatches(write("valid-other2", `${other}\n`), other), true);
	assert.equal(publicationReceiptMatches(exact, pin.toUpperCase()), false);
	assert.equal(publicationReceiptMatches(path.join(dir, "missing")), false);
	fs.mkdirSync(path.join(dir, "folder"));
	assert.equal(publicationReceiptMatches(path.join(dir, "folder")), false);
	const linked = write("linked", `${pin}\n`);
	fs.linkSync(linked, path.join(dir, "linked2"));
	assert.equal(publicationReceiptMatches(linked), false, "a hard-linked receipt is not trusted");
	let symlinked = false;
	try {
		fs.symlinkSync(exact, path.join(dir, "sym"), "file");
		symlinked = true;
	} catch {
		// Windows without the symlink privilege cannot create one; the other cases still run.
	}
	if (symlinked) assert.equal(publicationReceiptMatches(path.join(dir, "sym")), false, "a redirected receipt is not trusted");
	// The production launch path checks the receipt before it reaches the helper CLI.
	const src = fs.readFileSync(new URL("../extensions/xiegent-task/worktree.ts", import.meta.url), "utf8");
	const body = src.slice(src.indexOf("const productionPlatform"), src.indexOf("export function trustedSharedNodeModulesCli"));
	const check = body.indexOf('publicationReceiptMatches(path.join(WINDOWS_SHARED_DEPS, "publication.sha256"))) return failed;');
	assert.ok(check > 0 && check < body.indexOf("trustedSharedNodeModulesCli("), "receipt pin precedes the helper launch");
});

test("the trusted helper CLI adapter runs fixed paths from home with no inherited environment and does not wait for the worker", async () => {
	const dir = path.join(tmp, "cli-adapter");
	fs.mkdirSync(dir, { recursive: true });
	const record = path.join(dir, "record.jsonl");
	const script = path.join(dir, "helper.mjs");
	fs.writeFileSync(script, `import fs from "node:fs";\nif (process.argv[2] === "populate") await new Promise((r) => setTimeout(r, 300));\nfs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + "\\n");\nif (process.argv[2] === "link") { process.stdout.write("${"b".repeat(64)}\\n"); process.exitCode = 10; }\n`);
	const node = fs.realpathSync(process.execPath);
	assert.equal(trustedSharedNodeModulesCli({ node: "node", script, home: os.homedir() }), undefined, "a PATH-resolved node is refused");
	assert.equal(trustedSharedNodeModulesCli({ node, script: path.join(dir, "missing.mjs"), home: os.homedir() }), undefined);
	const platform = trustedSharedNodeModulesCli({ node, script, home: os.homedir() });
	assert.ok(platform?.startPopulate);
	const saved = process.env.npm_config__auth;
	process.env.npm_config__auth = ["fake", "inherited", "credential"].join("-");
	try {
		assert.deepEqual(await platform.link(path.join(dir, "wt")), { code: 10, hash: "b".repeat(64) });
		const before = Date.now();
		platform.startPopulate(path.join(dir, "wt"), "b".repeat(64));
		assert.ok(Date.now() - before < 250, "the worker is not awaited");
	} finally {
		if (saved === undefined) delete process.env.npm_config__auth;
		else process.env.npm_config__auth = saved;
	}
	const lines = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l)) : []);
	for (let i = 0; i < 100 && lines().length < 2; i++) await new Promise((r) => setTimeout(r, 100));
	const [link, populate] = lines();
	assert.deepEqual(link.argv, ["link", path.join(dir, "wt")], "ordinary creation must not migrate an existing link");
	assert.deepEqual(populate.argv, ["populate", path.join(dir, "wt"), "b".repeat(64)]);
	for (const r of [link, populate]) {
		assert.equal(fs.realpathSync(r.cwd), fs.realpathSync(os.homedir()));
		assert.equal(JSON.stringify(r.env).includes("credential"), false, "no inherited environment");
		assert.equal(r.env.HOME, os.homedir());
		assert.equal(r.env.USERPROFILE, os.homedir());
	}
	fs.renameSync(script, `${script}.previous`);
	fs.writeFileSync(script, "process.exitCode = 0;\n");
	assert.deepEqual(await platform.link(path.join(dir, "wt")), { code: 12, hash: "" }, "a different script at the fixed name is not trusted");
});

test("the trusted CLI adapter gives the real helper the supplied home, not the account's: a registered worktree there is not ready (10) with its disk lock hash", async () => {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "adapter-home-")));
	assert.notEqual(home, fs.realpathSync(os.homedir()));
	const live = path.join(home, "xiegent-pi");
	fs.mkdirSync(live);
	const g = (...args) => execFileSync("git", args, { cwd: live, stdio: "pipe" }).toString();
	g("init", "-q", "-b", "main");
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) g("config", k, v);
	const lock = "{\"lockfileVersion\":3}\n";
	fs.writeFileSync(path.join(live, "package.json"), "{}\n");
	fs.writeFileSync(path.join(live, "package-lock.json"), lock);
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	const wt = path.join(home, ".xiegent-worktrees", "xiegent-pi", "adapter-wt");
	g("worktree", "add", "-q", "-b", "adapter-wt", wt);
	const script = fileURLToPath(new URL("../scripts/shared-node-modules.mjs", import.meta.url));
	const platform = trustedSharedNodeModulesCli({ node: fs.realpathSync(process.execPath), script, home });
	assert.deepEqual(await platform.link(wt), { code: 10, hash: createHash("sha256").update(Buffer.from(lock)).digest("hex") });
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false, "the untrusted helper links nothing");
	assert.equal(fs.existsSync(path.join(home, ".xiegent-worktrees", ".node_modules")), false);
});
