// "No checkout" and "no origin" answers on the recall path (extensions/xiegent-memory/store.ts): recall resolves the
// project identity on every prompt and every edit, write and bash call (at most one per 10 s). A cwd outside any git
// checkout (a pi session in the home folder) and a repo without an origin used to spawn git on each of those, about
// 0.1 s each on Windows. Now "not a checkout" is reused while no `.git` entry exists from the cwd up to the root, and a
// repo whose git config files never name `origin` is answered without asking git. Any change shows: a `git init` here
// or above, an origin added by command or by an in-place edit. Real git repos and real files; spawns are counted.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { projectId, projectIdentityAsync } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function git(dir, ...args) {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function initRepo(dir, remote) {
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	if (remote) git(dir, "remote", "add", "origin", remote);
	return dir;
}

/** A folder with no `.git` entry in it or in any parent (the test temp root is outside every checkout). */
function plainDir(prefix) {
	const dir = path.join(tmpDir(prefix), "work");
	fs.mkdirSync(dir, { recursive: true });
	for (let d = dir; ; d = path.dirname(d)) {
		assert.equal(fs.existsSync(path.join(d, ".git")), false, `${d} holds a .git entry: the test needs a folder outside every checkout`);
		if (path.dirname(d) === d) break;
	}
	return dir;
}

/** Runs fn (sync or async) and counts git spawns whose arguments include `word`, by spawnSync and by spawn. */
async function countGit(word, fn) {
	const realSync = childProcess.spawnSync;
	const realSpawn = childProcess.spawn;
	let n = 0;
	const hit = (args) => args[0] === "git" && Array.isArray(args[1]) && args[1].includes(word);
	childProcess.spawnSync = function (...args) {
		if (hit(args)) n++;
		return realSync.apply(this, args);
	};
	childProcess.spawn = function (...args) {
		if (hit(args)) n++;
		return realSpawn.apply(this, args);
	};
	syncBuiltinESMExports();
	try {
		await fn();
	} finally {
		childProcess.spawnSync = realSync;
		childProcess.spawn = realSpawn;
		syncBuiltinESMExports();
	}
	return n;
}

test("outside any checkout, projectId asks git once and then reuses the answer", async () => {
	const dir = plainDir("xmem-neg-plain-");
	let ids = [];
	const spawns = await countGit("rev-parse", () => {
		ids = [projectId(dir), projectId(dir), projectId(dir)];
	});
	assert.equal(spawns, 1, "only the first call asks git");
	assert.match(ids[0], /^work-[0-9a-f]{8}$/);
	assert.deepEqual(ids, [ids[0], ids[0], ids[0]]);
});

test("projectIdentityAsync reuses the same 'not a checkout' answer", async () => {
	const dir = plainDir("xmem-neg-async-");
	const syncId = projectId(dir);
	let asyncId;
	const spawns = await countGit("rev-parse", async () => {
		asyncId = (await projectIdentityAsync(dir)).id;
	});
	assert.equal(spawns, 0);
	assert.equal(asyncId, syncId);
});

test("a git init in the folder after a 'not a checkout' answer is seen on the next call", async () => {
	const dir = plainDir("xmem-neg-init-");
	const before = projectId(dir);
	initRepo(dir);
	const after = projectId(dir);
	assert.notEqual(after, before, "the repo's common dir now names the project");
});

test("a git init in a parent folder after a 'not a checkout' answer is seen on the next call", async () => {
	const parent = plainDir("xmem-neg-parent-");
	const dir = path.join(parent, "sub");
	fs.mkdirSync(dir);
	const before = projectId(dir);
	initRepo(parent, "https://github.com/Owner/Parent.git");
	assert.match(projectId(dir), /^Parent-[0-9a-f]{8}$/);
	assert.notEqual(projectId(dir), before);
});

test("with GIT_DIR set, a 'not a checkout' answer is not reused", async () => {
	const dir = plainDir("xmem-neg-gitdir-");
	const saved = process.env.GIT_DIR;
	process.env.GIT_DIR = path.join(dir, "missing.git");
	try {
		const spawns = await countGit("rev-parse", () => {
			projectId(dir);
			projectId(dir);
		});
		assert.equal(spawns, 2, "git finds the repo from the environment, so every call asks it");
	} finally {
		if (saved === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = saved;
	}
});

test("a repo whose config files never name origin is answered without git remote get-url", async () => {
	const repo = initRepo(path.join(tmpDir("xmem-neg-noorigin-"), "Solo"));
	let ids = [];
	const spawns = await countGit("get-url", async () => {
		ids = [projectId(repo), projectId(repo), (await projectIdentityAsync(repo)).id];
	});
	assert.equal(spawns, 0);
	assert.match(ids[0], /^Solo-[0-9a-f]{8}$/);
	assert.deepEqual(ids, [ids[0], ids[0], ids[0]]);
});

test("an origin added by an in-place config edit with the mtime put back is seen on the next call, also spelled with a backslash", () => {
	// git drops a backslash inside a quoted subsection name: [remote "ori\gin"] is the remote origin (#182 review).
	for (const header of ['[remote "origin"]', '[remote "ori\\gin"]']) {
		const repo = initRepo(path.join(tmpDir("xmem-neg-edit-"), "Solo"));
		const before = projectId(repo);
		const config = path.join(repo, ".git", "config");
		const st = fs.statSync(config);
		fs.appendFileSync(config, `${header}\n\turl = https://github.com/Owner/Edited.git\n`);
		fs.utimesSync(config, st.atime, st.mtime);
		const after = projectId(repo);
		assert.notEqual(after, before, header);
		assert.match(after, /^Edited-[0-9a-f]{8}$/, header);
	}
});

test("a legacy .git/remotes/origin file makes git be asked on every call, so the id follows its creation, edit and removal", () => {
	const repo = initRepo(path.join(tmpDir("xmem-neg-legacy-"), "Solo"));
	const before = projectId(repo);
	const file = path.join(repo, ".git", "remotes", "origin");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	/** What git itself answers now, or undefined (no such remote, or a git built without legacy remote files). */
	const gitSays = () => {
		try {
			return git(repo, "remote", "get-url", "origin");
		} catch {
			return undefined;
		}
	};
	for (const name of ["Legacy", "Shifts"]) {
		// The same size and mtime as before: only the text tells A from B (the #182 re-review probe).
		const st = fs.existsSync(file) ? fs.statSync(file) : undefined;
		fs.writeFileSync(file, `URL: https://github.com/Owner/${name}.git\n`);
		if (st) fs.utimesSync(file, st.atime, st.mtime);
		const id = projectId(repo);
		if (gitSays()) assert.match(id, new RegExp(`^${name}-[0-9a-f]{8}$`), name);
		else assert.equal(id, before, name);
	}
	fs.rmSync(file);
	assert.equal(projectId(repo), before, "removing the file brings the common-dir id back");
});

test("with a relative GIT_CONFIG_GLOBAL, git is asked and the id follows git's answer", async () => {
	// Where git reads a relative path from is git's business: the shortcut only answers for config files it can pin.
	const repo = initRepo(path.join(tmpDir("xmem-neg-relcfg-"), "Solo"));
	fs.writeFileSync(path.join(repo, "team.cfg"), '[remote "origin"]\n\turl = https://github.com/Owner/Team.git\n');
	const saved = process.env.GIT_CONFIG_GLOBAL;
	process.env.GIT_CONFIG_GLOBAL = "team.cfg";
	try {
		let gitSays;
		try {
			gitSays = git(repo, "remote", "get-url", "origin");
		} catch {
			gitSays = undefined;
		}
		let id;
		const spawns = await countGit("get-url", () => {
			id = projectId(repo);
		});
		assert.equal(spawns, 1, "a relative config path is not pinned, so git is asked");
		assert.match(id, gitSays ? /^Team-[0-9a-f]{8}$/ : /^Solo-[0-9a-f]{8}$/);
	} finally {
		process.env.GIT_CONFIG_GLOBAL = saved;
	}
});

test("a folder opened through a link sees a git init in its real parent after a 'not a checkout' answer", () => {
	const real = plainDir("xmem-neg-real-");
	const sub = path.join(real, "sub");
	fs.mkdirSync(sub);
	const link = path.join(plainDir("xmem-neg-link-"), "linked");
	fs.symlinkSync(sub, link, process.platform === "win32" ? "junction" : "dir");
	const before = projectId(link);
	initRepo(real, "https://github.com/Owner/Parent.git");
	const after = projectId(link);
	assert.notEqual(after, before);
	assert.match(after, /^Parent-[0-9a-f]{8}$/);
});

test("when a git config file mentions origin anywhere, git is still asked on every call", async () => {
	const globalConfig = process.env.GIT_CONFIG_GLOBAL;
	assert.ok(globalConfig, "the hermetic env sets GIT_CONFIG_GLOBAL");
	const saved = fs.readFileSync(globalConfig, "utf8");
	try {
		fs.writeFileSync(globalConfig, `${saved}\n# the team origin lives elsewhere\n`);
		const repo = initRepo(path.join(tmpDir("xmem-neg-mention-"), "Solo"));
		let ids = [];
		const spawns = await countGit("get-url", () => {
			ids = [projectId(repo), projectId(repo)];
		});
		assert.equal(spawns, 2, "a mention of origin may be a remote: no shortcut, and no url to cache");
		assert.equal(ids[0], ids[1]);
	} finally {
		fs.writeFileSync(globalConfig, saved);
	}
});
