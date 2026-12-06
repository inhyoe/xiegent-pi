// The self-checking caches on the memory recall path (extensions/xiegent-memory/store.ts) survive an auto-reload:
// pi loads each extension with its own module loader (moduleCache off), so module-level Maps started empty after every
// /reload, and the first prompt asked git again for the project identity (rev-parse twice and remote get-url, about
// 0.1 s each on Windows) and reread every note description. They now live on globalThis[Symbol.for(...)], shared by
// every copy of the module; each entry is still checked before use. The first identity of a checkout also asks
// `rev-parse` once for both the toplevel and the common dir. Real git repos and files; two module copies.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fsCjs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";

const fs = fsCjs;
const storeHref = pathToFileURL(path.join(import.meta.dirname, "..", "extensions", "xiegent-memory", "store.ts")).href;
let copies = 0;
/** A fresh copy of store.ts, the way pi loads it again after /reload. */
const freshStore = () => import(`${storeHref}?copy=${++copies}`);

function initRepo(dir, remote) {
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	return dir;
}

/** Runs fn and returns the argument lists of the git processes it started synchronously. */
async function gitCalls(fn) {
	const real = childProcess.spawnSync;
	const calls = [];
	childProcess.spawnSync = function (...args) {
		if (args[0] === "git" && Array.isArray(args[1])) calls.push(args[1].join(" "));
		return real.apply(this, args);
	};
	syncBuiltinESMExports();
	try {
		await fn();
	} finally {
		childProcess.spawnSync = real;
		syncBuiltinESMExports();
	}
	return calls;
}

/** Runs fn and counts reads of files named `name`. */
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

test("the first identity of a checkout asks rev-parse once for the toplevel and the common dir", async () => {
	const store = await freshStore();
	const repo = initRepo(path.join(tmpDir("xmem-shared-one-"), "Atlas"), "https://github.com/Owner/Atlas.git");
	let id;
	const calls = await gitCalls(() => {
		id = store.projectId(repo);
	});
	assert.match(id, /^Atlas-[0-9a-f]{8}$/);
	assert.equal(calls.filter((c) => c.includes("rev-parse")).length, 1, calls.join("\n"));
});

test("after a reload (a new copy of store.ts) the identity of a checkout asks git nothing", async () => {
	const before = await freshStore();
	const repo = initRepo(path.join(tmpDir("xmem-shared-repo-"), "Atlas"), "https://github.com/Owner/Atlas.git");
	const first = before.projectId(repo);
	const after = await freshStore();
	let second;
	const calls = await gitCalls(() => {
		second = after.projectId(repo);
	});
	assert.equal(second, first);
	assert.deepEqual(calls, [], "rev-parse and remote get-url are answered from the shared cache");
});

test("after a reload a folder outside any checkout asks git nothing, and a later git init is still seen", async () => {
	const before = await freshStore();
	const dir = path.join(tmpDir("xmem-shared-plain-"), "work");
	fs.mkdirSync(dir, { recursive: true });
	const bare = before.projectId(dir);
	const after = await freshStore();
	assert.deepEqual(await gitCalls(() => assert.equal(after.projectId(dir), bare)), []);
	initRepo(dir);
	const third = await freshStore();
	assert.notEqual(third.projectId(dir), bare, "the shared 'not a checkout' answer is checked before use");
});

test("after a reload an origin set-url is still seen (shared entries keep their stamp check)", async () => {
	const before = await freshStore();
	const repo = initRepo(path.join(tmpDir("xmem-shared-seturl-"), "Atlas"), "https://github.com/Owner/Atlas.git");
	assert.match(before.projectId(repo), /^Atlas-[0-9a-f]{8}$/);
	execFileSync("git", ["remote", "set-url", "origin", "https://github.com/Owner/Other.git"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
	const after = await freshStore();
	assert.match(after.projectId(repo), /^Other-[0-9a-f]{8}$/);
});

test("a linked worktree removed and recreated at the same path for another repo gets the other repo's id, also after a reload", async () => {
	// #187 review: a shared entry outlives the reload, so it must notice that the .git file now points to another repo.
	const root = tmpDir("xmem-shared-wtswap-");
	const alpha = initRepo(path.join(root, "Alpha"));
	const bravo = initRepo(path.join(root, "Bravo"));
	for (const r of [alpha, bravo]) execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: r, stdio: ["ignore", "pipe", "pipe"] });
	const wt = path.join(root, "shared-wt");
	execFileSync("git", ["worktree", "add", "-q", "-b", "wa", wt], { cwd: alpha, stdio: ["ignore", "pipe", "pipe"] });
	const before = await freshStore();
	const alphaId = before.projectId(wt);
	assert.match(alphaId, /^Alpha-[0-9a-f]{8}$/);
	execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: alpha, stdio: ["ignore", "pipe", "pipe"] });
	execFileSync("git", ["worktree", "add", "-q", "-b", "wb", wt], { cwd: bravo, stdio: ["ignore", "pipe", "pipe"] });
	assert.match(before.projectId(wt), /^Bravo-[0-9a-f]{8}$/, "same module copy");
	const after = await freshStore();
	assert.match(after.projectId(wt), /^Bravo-[0-9a-f]{8}$/, "after a reload");
});

test("while GIT_DIR and GIT_WORK_TREE pick another repo, a cached checkout is neither used nor overwritten", async () => {
	// #187 review: git ignores the cwd's parents then, which is all the cache checks look at.
	const root = tmpDir("xmem-shared-gitdir-");
	const alpha = initRepo(path.join(root, "Alpha"));
	const bravo = initRepo(path.join(root, "Bravo"));
	const store = await freshStore();
	const alphaId = store.projectId(alpha);
	assert.match(alphaId, /^Alpha-[0-9a-f]{8}$/);
	const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
	process.env.GIT_DIR = path.join(bravo, ".git");
	process.env.GIT_WORK_TREE = alpha;
	try {
		const after = await freshStore();
		assert.match(after.projectId(alpha), /^Bravo-[0-9a-f]{8}$/, "git's choice, not the cached Alpha");
		assert.match((await after.projectIdentityAsync(alpha)).id, /^Bravo-[0-9a-f]{8}$/);
	} finally {
		if (saved.dir === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = saved.dir;
		if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
		else process.env.GIT_WORK_TREE = saved.tree;
	}
	const back = await freshStore();
	assert.equal(back.projectId(alpha), alphaId, "the env answer was not stored over Alpha");
});

test("an async lookup started under GIT_DIR stores nothing even when the env is gone by the time git answers", async () => {
	// #187 re-review: the async lookup took its env when git started, and the store check ran only after the await.
	// Both repos have an origin, so the origin lookup must use the same env as the checkout lookup (#187 4th review).
	const root = tmpDir("xmem-shared-asyncenv-");
	const alpha = initRepo(path.join(root, "Alpha"), "https://github.com/Owner/AlphaRemote.git");
	const bravo = initRepo(path.join(root, "Bravo"), "https://github.com/Owner/BravoRemote.git");
	const store = await freshStore();
	const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
	process.env.GIT_DIR = path.join(bravo, ".git");
	process.env.GIT_WORK_TREE = alpha;
	let pending;
	try {
		pending = store.projectIdentityAsync(alpha); // git starts here, under Bravo's env
	} finally {
		if (saved.dir === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = saved.dir;
		if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
		else process.env.GIT_WORK_TREE = saved.tree;
	}
	assert.match((await pending).id, /^BravoRemote-[0-9a-f]{8}$/, "checkout and origin both from the env the lookup started with");
	assert.match(store.projectId(alpha), /^AlphaRemote-[0-9a-f]{8}$/, "that answer was not stored for Alpha");
	assert.match((await store.projectIdentityAsync(alpha)).id, /^AlphaRemote-[0-9a-f]{8}$/);
});

test("after a reload an unchanged old note's description is not read again", async () => {
	const before = await freshStore();
	const home = tmpDir("xmem-shared-home-");
	before.ensureRepo(home);
	const cwd = initRepo(path.join(tmpDir("xmem-shared-cwd-"), "Notes"), "https://github.com/Owner/Notes.git");
	await before.applyWrite(home, { action: "add", scope: "global", target: "notes/gamma.md", text: "gamma description\nbody", cwd });
	await new Promise((r) => setTimeout(r, 2_100)); // past the racy window, so the description is trusted
	assert.equal(countReads("gamma.md", () => before.listNotes(home, "global", cwd)), 1);
	const after = await freshStore();
	assert.equal(countReads("gamma.md", () => after.listNotes(home, "global", cwd)), 0);
	assert.deepEqual(after.listNotes(home, "global", cwd), [{ name: "gamma.md", description: "gamma description" }]);
});
