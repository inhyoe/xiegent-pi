import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { acquireCloneLock, prepareAgyClone, detachNodeModulesLink } from "../extensions/xiegent-task/agy-clone.ts";

function temp(t) {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-clone-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
	return dir;
}

const lockIds = { repoId: "1234567890abcdef", taskId: "task-1" };
test("only one concurrent acquire wins; releasing an old handle cannot unlock its successor", async (t) => {
	const options = { root: temp(t), ...lockIds };
	const pair = await Promise.all([acquireCloneLock(options), acquireCloneLock(options)]);
	assert.deepEqual(pair.map((r) => r.ok).sort(), [false, true]);
	assert.equal(pair.find((r) => !r.ok).reason, "busy");
	const first = pair.find((r) => r.ok);
	await first.release();
	const second = await acquireCloneLock(options);
	assert.equal(second.ok, true);
	await first.release();
	assert.equal((await acquireCloneLock(options)).reason, "busy");
	await second.release();
});

test("a dead owner's lock is still busy in another pi process", async (t) => {
	const options = { root: temp(t), ...lockIds };
	const moduleUrl = new URL("../extensions/xiegent-task/agy-clone.ts", import.meta.url).href;
	execFileSync("node", ["--input-type=module", "-", moduleUrl, JSON.stringify(options)], {
		input: `const { acquireCloneLock } = await import(process.argv[2]);
		if (!(await acquireCloneLock(JSON.parse(process.argv[3]))).ok) process.exitCode = 1;`,
	});
	assert.deepEqual(await acquireCloneLock(options), { ok: false, reason: "busy" });
});

function git(cwd, ...args) {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
		cwd, encoding: "utf8", windowsHide: true,
		env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^git_/i.test(k))), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	}).trimEnd();
}

function repo(t, objectFormat = "sha1") {
	const home = temp(t);
	const source = path.join(home, "source");
	fs.mkdirSync(source, { mode: 0o700 });
	git(source, "init", "--quiet", "--template=", `--object-format=${objectFormat}`, "--initial-branch=main");
	fs.writeFileSync(path.join(source, "note"), "base");
	fs.writeFileSync(path.join(source, ".gitignore"), "ignored\nnode_modules/\n");
	git(source, "add", "--all");
	git(source, "commit", "--quiet", "-m", "base");
	return { source, baseOid: git(source, "rev-parse", "HEAD"), taskId: "task-1", root: path.join(home, "host's clones") };
}

function repoId(source) {
	return createHash("sha256").update(fs.realpathSync.native(path.join(source, ".git"))).digest("hex").slice(0, 16);
}

function assertOk(result) { assert.equal(result.ok, true, result.reason); }
const linkDir = (target, link) => fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

test("clone is independent, contains only the pinned commit, and remains locked through caller handoff", async (t) => {
	const options = repo(t);
	const { source, baseOid, root, taskId } = options;
	fs.writeFileSync(path.join(source, "note"), "later");
	git(source, "commit", "--quiet", "-am", "advanced HEAD");
	fs.writeFileSync(path.join(source, "note"), "dirty");
	for (const f of ["untracked", "ignored"]) fs.writeFileSync(path.join(source, f), f);
	fs.mkdirSync(path.join(source, "node_modules"));
	fs.writeFileSync(path.join(source, "node_modules", "dep"), "dependency");
	const clone = await prepareAgyClone(options);
	assertOk(clone);
	const { dir } = clone;
	assert.equal(dir, path.join(root, repoId(source), taskId));
	assert.match(clone.cleanupCommand, /rm -rf -- /);
	assert.ok(fs.lstatSync(path.join(dir, ".git")).isDirectory());
	assert.equal(git(dir, "rev-parse", "HEAD"), baseOid);
	assert.equal(fs.readFileSync(path.join(dir, "note"), "utf8"), "base");
	for (const f of ["untracked", "ignored", "node_modules", ".git/objects/info/alternates"]) assert.equal(fs.existsSync(path.join(dir, f)), false, f);
	const objects = path.join(dir, ".git", "objects");
	const files = fs.readdirSync(objects, { recursive: true }).map((p) => fs.statSync(path.join(objects, p))).filter((s) => s.isFile());
	assert.ok(files.length > 0);
	assert.ok(files.every((s) => s.nlink === 1));
	assert.deepEqual(await prepareAgyClone(options), { ok: false, reason: "busy" });
	await clone.release();
	const lock = await acquireCloneLock({ root, taskId, repoId: repoId(source) });
	assertOk(lock);
	await lock.release();
	assert.equal((await prepareAgyClone(options)).ok, false, "never overwrite a retained clone");
	assert.equal(fs.readFileSync(path.join(dir, "note"), "utf8"), "base");
});

test("a linked source's SHA-256 commit is cloned under its common-dir ID despite inherited GIT_*", (t) => {
	const options = repo(t, "sha256");
	const linked = path.join(path.dirname(options.source), "linked");
	git(options.source, "worktree", "add", "--quiet", "--detach", linked, options.baseOid);
	const moduleUrl = new URL("../extensions/xiegent-task/agy-clone.ts", import.meta.url).href;
	const result = JSON.parse(execFileSync("node", ["--input-type=module", "-", moduleUrl, JSON.stringify({ ...options, source: linked })], {
		input: `const { prepareAgyClone } = await import(process.argv[2]);
		const result = await prepareAgyClone(JSON.parse(process.argv[3]));
		if (result.ok) result.release();
		console.log(JSON.stringify(result));`,
		env: { ...process.env, GIT_DIR: path.join(linked, "absent"), GIT_INDEX_FILE: path.join(linked, "foreign-index") },
		encoding: "utf8",
	}));
	assertOk(result);
	assert.equal(result.dir, path.join(options.root, repoId(options.source), options.taskId));
	assert.equal(options.baseOid.length, 64);
	assert.equal(git(result.dir, "rev-parse", "HEAD"), options.baseOid);
	assert.equal(fs.existsSync(path.join(linked, "foreign-index")), false);
});

test("unsafe path segments and malformed OIDs are rejected before creating anything", async (t) => {
	const options = repo(t);
	for (const taskId of ["..", "a..b", "a/b", "a\\b", "a\0b", "NUL.txt", "alias.", "a:b"]) {
		assert.equal((await acquireCloneLock({ root: options.root, repoId: lockIds.repoId, taskId })).ok, false, taskId);
		assert.equal((await prepareAgyClone({ ...options, taskId })).ok, false, taskId);
	}
	for (const baseOid of ["HEAD", "1234", "f".repeat(41), "f".repeat(63), "x".repeat(40)]) assert.equal((await prepareAgyClone({ ...options, baseOid })).ok, false);
	assert.equal((await acquireCloneLock({ root: options.root, taskId: "safe", repoId: "../elsewhere" })).ok, false);
	assert.equal(fs.existsSync(options.root), false);
});

test("management directories are not created through an external directory link", async (t) => {
	const target = temp(t);
	const alias = path.join(temp(t), "alias");
	linkDir(target, alias);
	const result = await acquireCloneLock({ ...lockIds, root: path.join(alias, "clones") });
	assert.equal(result.ok, false);
	assert.deepEqual(fs.readdirSync(target), []);
});

test("missing OID fails closed and releases the lock without deleting the partial clone", async (t) => {
	const options = repo(t);
	const result = await prepareAgyClone({ ...options, baseOid: "1".repeat(40) });
	assert.equal(result.ok, false);
	assert.match(result.reason, /rm -rf -- /);
	const id = repoId(options.source);
	assert.ok(fs.existsSync(path.join(options.root, id, options.taskId, ".git")));
	const lock = await acquireCloneLock({ root: options.root, repoId: id, taskId: options.taskId });
	assertOk(lock);
	await lock.release();
});

test("even an empty alternates file in the source refuses preparation", async (t) => {
	const options = repo(t);
	const info = path.join(options.source, ".git", "objects", "info");
	fs.mkdirSync(info, { recursive: true });
	fs.writeFileSync(path.join(info, "alternates"), "");
	const result = await prepareAgyClone(options);
	assert.equal(result.ok, false);
	assert.match(result.reason, /alternates/);
});

test("even a tracked nested node_modules directory cannot be handed off after checkout", async (t) => {
	const options = repo(t);
	const deps = path.join(options.source, "packages", "a", "node_modules");
	fs.mkdirSync(deps, { recursive: true });
	fs.writeFileSync(path.join(deps, "dep"), "tracked");
	git(options.source, "add", "--force", "packages");
	git(options.source, "commit", "--quiet", "-m", "tracked dependencies");
	const result = await prepareAgyClone({ ...options, baseOid: git(options.source, "rev-parse", "HEAD") });
	assert.equal(result.ok, false);
	assert.match(result.reason, /unexpected node_modules/);
});

test("pre-spawn check unlinks only node_modules and preserves its target", async (t) => {
	const { source } = repo(t);
	const dep = path.join(temp(t), "dependencies");
	fs.mkdirSync(dep);
	fs.writeFileSync(path.join(dep, "marker"), "unchanged");
	const modules = path.join(source, "node_modules");
	linkDir(dep, modules);
	assertOk(await detachNodeModulesLink(source));
	assert.equal(fs.lstatSync(modules, { throwIfNoEntry: false }), undefined);
	assert.equal(fs.readFileSync(path.join(dep, "marker"), "utf8"), "unchanged");
});

test("pre-spawn check refuses a real node_modules directory without removing it", async (t) => {
	const { source } = repo(t);
	const dir = path.join(source, "node_modules");
	fs.mkdirSync(dir);
	assert.equal((await detachNodeModulesLink(source)).ok, false);
	assert.ok(fs.statSync(dir).isDirectory());
});

test("pre-spawn check refuses a cyclic node_modules junction", async (t) => {
	const { source } = repo(t);
	const modules = path.join(source, "node_modules");
	linkDir(source, modules);
	assert.equal((await detachNodeModulesLink(source)).ok, false);
	assert.ok(fs.lstatSync(modules).isSymbolicLink());
});

test("pre-spawn check refuses a different nested external directory link", async (t) => {
	const { source } = repo(t);
	const nested = path.join(source, "nested");
	fs.mkdirSync(nested);
	linkDir(temp(t), path.join(nested, "external"));
	assert.equal((await detachNodeModulesLink(source)).ok, false);
	assert.ok(fs.lstatSync(path.join(nested, "external")).isSymbolicLink());
});

test("pre-spawn check refuses a .git file even when git itself can resolve the external gitdir", async (t) => {
	const { source, baseOid } = repo(t);
	const metadata = path.join(path.dirname(source), "metadata");
	fs.renameSync(path.join(source, ".git"), metadata);
	fs.writeFileSync(path.join(source, ".git"), `gitdir: ${metadata}\n`);
	assert.equal(git(source, "rev-parse", "HEAD"), baseOid);
	assert.equal((await detachNodeModulesLink(source)).ok, false);
});

test("pre-spawn check refuses hardlinked object files and split indexes", async (t) => {
	const { source } = repo(t);
	const oid = git(source, "rev-parse", "HEAD");
	const file = path.join(source, ".git", "objects", oid.slice(0, 2), oid.slice(2));
	const shared = path.join(path.dirname(source), "shared");
	fs.linkSync(file, shared);
	assert.equal((await detachNodeModulesLink(source)).ok, false);
	fs.unlinkSync(shared);
	assertOk(await detachNodeModulesLink(source));
	git(source, "update-index", "--split-index");
	assert.ok(git(source, "rev-parse", "--shared-index-path"));
	assert.equal((await detachNodeModulesLink(source)).ok, false);
});
