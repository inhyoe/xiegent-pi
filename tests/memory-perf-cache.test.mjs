// Caches on the recall path (extensions/xiegent-memory/store.ts, bm25.ts): recall lists every note and
// resolves the project identity on each query (each edit, write and bash call). The origin url is reused
// while every git config file it can come from has the same text; a note description while its file keeps
// its stat (ctime included) and is older than the racy window; bm25 reuses per-corpus statistics for the
// same docs array. A change always shows: these tests expect the new value, and count git spawns and note
// reads to show the cache was used. Real git repos and real files.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fsCjs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { applyWrite, ensureRepo, listNotes, projectId } from "../extensions/xiegent-memory/store.ts";
import { rank } from "../extensions/xiegent-memory/bm25.ts";
import { tmpDir } from "./tmp.mjs";

const fs = fsCjs;

function git(dir, ...args) {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function initRepo(parent, name, remote) {
	const dir = path.join(parent, name);
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	if (remote) git(dir, "remote", "add", "origin", remote);
	return dir;
}

/** Runs fn and counts store.ts's `git remote get-url` spawns. */
function countGetUrl(fn) {
	const real = childProcess.spawnSync;
	let n = 0;
	childProcess.spawnSync = function (...args) {
		if (args[0] === "git" && Array.isArray(args[1]) && args[1].includes("get-url")) n++;
		return real.apply(this, args);
	};
	syncBuiltinESMExports();
	try {
		fn();
	} finally {
		childProcess.spawnSync = real;
		syncBuiltinESMExports();
	}
	return n;
}

/** Runs fn and counts reads of files whose name is `name`. */
function countReads(name, fn) {
	const real = fsCjs.readFileSync;
	let n = 0;
	fsCjs.readFileSync = function (file, ...rest) {
		if (typeof file === "string" && path.basename(file) === name) n++;
		return real.call(this, file, ...rest);
	};
	syncBuiltinESMExports();
	try {
		fn();
	} finally {
		fsCjs.readFileSync = real;
		syncBuiltinESMExports();
	}
	return n;
}

/** Rewrites a file in place to text of the same length, then puts its mtime back (the review's probe). */
function rewriteRestoringMtime(file, from, to) {
	assert.equal(from.length, to.length, "the replacement must keep the size");
	const before = fs.statSync(file);
	const text = fs.readFileSync(file, "utf8");
	assert.ok(text.includes(from), `${file} does not contain ${from}`);
	fs.writeFileSync(file, text.replace(from, to));
	fs.utimesSync(file, before.atime, before.mtime);
}

test("projectId asks git for the origin url once while the config files are unchanged", () => {
	const repo = initRepo(tmpDir("xmem-perf-origin-"), "Atlas", "https://github.com/Owner/Atlas.git");
	let first;
	const spawns = countGetUrl(() => {
		first = projectId(repo);
		assert.equal(projectId(repo), first);
		assert.equal(projectId(repo), first);
	});
	assert.match(first, /^Atlas-[0-9a-f]{8}$/);
	assert.equal(spawns, 1);
});

test("projectId follows an in-place config edit with the mtime put back, and a set-url", () => {
	const repo = initRepo(tmpDir("xmem-perf-origin-edit-"), "Atlas", "https://github.com/Owner/Atlas.git");
	assert.match(projectId(repo), /^Atlas-[0-9a-f]{8}$/);
	rewriteRestoringMtime(path.join(repo, ".git", "config"), "Owner/Atlas.git", "Owner/Other.git");
	assert.match(projectId(repo), /^Other-[0-9a-f]{8}$/);
	git(repo, "remote", "set-url", "origin", "https://github.com/Owner/Third.git");
	assert.match(projectId(repo), /^Third-[0-9a-f]{8}$/);
});

test("projectId is not cached when a global config includes another file, and follows that file", () => {
	const globalConfig = process.env.GIT_CONFIG_GLOBAL || path.join(os.homedir(), ".gitconfig");
	const saved = fs.existsSync(globalConfig) ? fs.readFileSync(globalConfig, "utf8") : undefined;
	const extra = path.join(tmpDir("xmem-perf-include-"), "extra.gitconfig");
	const mapTo = (host) => fs.writeFileSync(extra, `[url "https://${host}/Owner/"]\n\tinsteadOf = team:\n`);
	try {
		mapTo("github.com");
		fs.writeFileSync(globalConfig, `${saved ?? ""}\n[include]\n\tpath = ${extra.replace(/\\/g, "/")}\n`);
		const repo = initRepo(tmpDir("xmem-perf-include-repo-"), "Atlas", "team:Atlas.git");
		let before;
		let after;
		const spawns = countGetUrl(() => {
			before = projectId(repo);
			mapTo("gitlab.com");
			after = projectId(repo);
		});
		assert.equal(spawns, 2, "an include makes every call ask git");
		assert.match(before, /^Atlas-[0-9a-f]{8}$/);
		assert.match(after, /^Atlas-[0-9a-f]{8}$/);
		assert.notEqual(after, before, "the included insteadOf moved the origin to another host");
	} finally {
		if (saved === undefined) fs.rmSync(globalConfig, { force: true });
		else fs.writeFileSync(globalConfig, saved);
	}
});

test("projectId is not cached when the repo config has a worktreeConfig line, even with a trailing comment", () => {
	const repo = initRepo(tmpDir("xmem-perf-wtconfig-"), "Atlas", "https://github.com/Owner/Atlas.git");
	fs.appendFileSync(path.join(repo, ".git", "config"), "[extensions]\n\tworktreeConfig = true # per checkout\n");
	const spawns = countGetUrl(() => {
		projectId(repo);
		projectId(repo);
	});
	assert.equal(spawns, 2, "per-worktree config may hold the origin, so every call asks git");
});

test("projectId of a repo without origin is not pinned: adding origin later changes the id", () => {
	const repo = initRepo(tmpDir("xmem-perf-noorigin-"), "Solo");
	const before = projectId(repo);
	git(repo, "remote", "add", "origin", "https://github.com/Owner/Solo-Remote.git");
	const after = projectId(repo);
	assert.notEqual(after, before);
	assert.match(after, /^Solo-Remote-[0-9a-f]{8}$/);
});

test("listNotes follows an in-place note edit with the mtime put back", async () => {
	const home = tmpDir("xmem-perf-notes-home-");
	ensureRepo(home);
	const cwd = initRepo(tmpDir("xmem-perf-notes-cwd-"), "Notes", "https://github.com/Owner/Notes.git");
	await applyWrite(home, { action: "add", scope: "global", target: "notes/alpha.md", text: "first description\nbody line", cwd });
	const file = path.join(home, "global", "notes", "alpha.md");
	assert.deepEqual(listNotes(home, "global", cwd), [{ name: "alpha.md", description: "first description" }]);
	rewriteRestoringMtime(file, "first description", "other description");
	assert.deepEqual(listNotes(home, "global", cwd), [{ name: "alpha.md", description: "other description" }]);
	await applyWrite(home, { action: "replace", scope: "global", target: "notes/alpha.md", old: "other description", text: "new description!", cwd });
	assert.deepEqual(listNotes(home, "global", cwd), [{ name: "alpha.md", description: "new description!" }]);
});

test("listNotes reads an unchanged note once it is older than the racy window, and rereads a fresh one", async () => {
	const home = tmpDir("xmem-perf-notes-cache-home-");
	ensureRepo(home);
	const cwd = initRepo(tmpDir("xmem-perf-notes-cache-cwd-"), "Notes", "https://github.com/Owner/Notes.git");
	await applyWrite(home, { action: "add", scope: "global", target: "notes/beta.md", text: "beta description\nbody", cwd });
	// Fresh file: within the racy window every listing reads it.
	assert.equal(countReads("beta.md", () => listNotes(home, "global", cwd)), 1);
	assert.equal(countReads("beta.md", () => listNotes(home, "global", cwd)), 1);
	await new Promise((r) => setTimeout(r, 2_100));
	assert.equal(countReads("beta.md", () => listNotes(home, "global", cwd)), 1, "first read after the window");
	assert.equal(countReads("beta.md", () => listNotes(home, "global", cwd)), 0, "the description is reused");
	assert.deepEqual(listNotes(home, "global", cwd), [{ name: "beta.md", description: "beta description" }]);
});

test("rank gives the same hits for a reused docs array and recomputes after an in-place change", () => {
	const docs = [
		{ id: "a", text: "git worktree reaper deletes stale worktrees" },
		{ id: "b", text: "recall ranks memory notes with bm25" },
		{ id: "c", text: "기억 노트 검색 순위" },
	];
	const fresh = (q) => rank(docs.map((d) => ({ ...d })), q, 3);
	assert.deepEqual(rank(docs, "memory notes", 3), fresh("memory notes"));
	assert.deepEqual(rank(docs, "memory notes", 3), fresh("memory notes"));
	assert.deepEqual(rank(docs, "노트 검색", 3), fresh("노트 검색"));
	docs[0] = { id: "a", text: "memory notes memory notes" };
	const after = rank(docs, "memory notes", 3);
	assert.deepEqual(after, fresh("memory notes"));
	assert.equal(after[0].id, "a");
});
