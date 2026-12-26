// One agy write attempt end to end (balanced spec 2026-12-06, Requirement 2, Scenarios 2-1, 2-2, 2-4): a real source
// repository, a real clone under a temp root, the fake agy writing files, and the host check and adoption.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runControlledGit } from "../extensions/xiegent-task/agy-acceptance.ts";
import { computeAgyWriteKey } from "../extensions/xiegent-task/agy-write-policy.ts";
import { AGY_WRITE_SETTINGS_JSON, resolveAgyBin, runAgyChild } from "../extensions/xiegent-task/agy-child.ts";
import { runAgyWriteTask } from "../extensions/xiegent-task/agy-write-task.ts";
import { createChildState } from "../extensions/xiegent-task/child-run.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^git_/i.test(k)));
Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
const git = (cwd, ...args) =>
	execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
		encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"],
	}).trim();
const refOf = (source, taskId) => git(source, "for-each-ref", "--format=%(objectname)", `refs/xiegent/agy/${taskId}`) || undefined;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture(taskId = "t1-a1") {
	const base = tmpDir("xg-agy-write-task-");
	const source = path.join(base, "src");
	fs.mkdirSync(source);
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	fs.writeFileSync(path.join(source, "b.txt"), "keep\n");
	fs.writeFileSync(path.join(source, ".gitignore"), "*.ignored\n");
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	const head = git(source, "rev-parse", "HEAD");
	fs.writeFileSync(path.join(source, "a.txt"), "parent uncommitted\n"); // the parent's own edit: never copied, never touched
	const root = path.join(base, "clones");
	const fake = makeFakeAgyWrite(path.join(base, "fake"));
	const spec = { label: "write", target: "agent:backend", prompt: "edit a.txt", model: "agy/gemini-4-neon-medium", cwd: source, timeoutMs: 15_001 };
	const deps = { pluginDir: path.join(base, "plugin"), platform: () => ({ os: process.platform, arch: process.arch, build: "123" }), runVersion: () => "1.5.21" };
	fs.mkdirSync(path.join(deps.pluginDir, "hooks"), { recursive: true });
	fs.writeFileSync(path.join(deps.pluginDir, "hooks.json"), "{}");
	const baseEnv = { ...process.env, XIEGENT_AGY_BIN: fake.bin };
	const key = computeAgyWriteKey({ ...deps, resolveBin: () => resolveAgyBin({ env: baseEnv }) });
	assert.ok(key);
	const run = (over = {}, env = {}, { list = { version: 1, entries: [key] }, observe = () => {}, runAgy } = {}) => {
		const state = createChildState(spec);
		return runAgyWriteTask(spec, state, 1, undefined, () => observe(state), { codegraphOpts: { baseEnv: { ...baseEnv, ...env } }, writePolicy: { deps, list } },
			{ source, files: ["a.txt"], taskId, root, ...over }, runAgy);
	};
	return { source, root, fake, run, head, taskId, key };
}
const lockFiles = (root) => (fs.existsSync(root) ? fs.readdirSync(root).flatMap((r) => fs.readdirSync(path.join(root, r)).filter((n) => n.endsWith(".lock"))) : []);

test("2-1: a write child edits a fresh clone and its change lands only in refs/xiegent/agy/<task>", async () => {
	const { source, root, fake, run, head, taskId } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "edited a.txt" });
	const completions = [];
	const state = await run({}, {}, { observe(s) {
		if (s.status === "completed") {
			completions.push(refOf(source, taskId));
			throw new Error("display disconnected");
		}
	} });
	assert.equal(state.status, "completed", state.error);
	const [log] = fake.readLog();
	assert.equal(path.basename(log.cwd), taskId);
	assert.equal(path.dirname(path.dirname(log.cwd)), root);
	assert.ok(fs.lstatSync(path.join(log.cwd, ".git")).isDirectory());
	assert.deepEqual(log.argv, ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "accept-edits", "--settings", AGY_WRITE_SETTINGS_JSON,
		"--model", "gemini-4-neon-medium", "--print-timeout", "16s"]);
	const oid = refOf(source, taskId);
	assert.ok(oid, "the result ref exists");
	assert.deepEqual(completions, [oid], "completion is published only after adoption");
	assert.equal(git(source, "rev-parse", `${oid}^`), head);
	assert.equal(git(source, "show", `${oid}:a.txt`), "new");
	assert.deepEqual(git(source, "diff", "--name-only", head, oid).split("\n"), ["a.txt"]);
	assert.equal(git(source, "rev-parse", "HEAD"), head, "the live branch did not move");
	assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "parent uncommitted\n");
	assert.match(state.output, /^edited a\.txt\n\nagy adopted changes: refs\/xiegent\/agy\/t1-a1 = [0-9a-f]{40}\n/);
	assert.match(state.output, /Clone cleanup: rm -rf -- '/);
	assert.deepEqual(lockFiles(root), [], "the lock is released after adoption");
	assert.ok(fs.existsSync(log.cwd), "the clone is kept for the cleanup command");
});

test("2-2: a successful turn that also edits a file outside `files` adopts nothing", async () => {
	const { source, root, fake, run, head, taskId } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }, { write: { path: "b.txt", content: "changed\n" } }], response: "child claims success" });
	const updates = [];
	const state = await run({}, {}, { observe: (s) => updates.push(s.status) });
	assert.ok(!updates.includes("completed"));
	assert.doesNotMatch(state.output + JSON.stringify(state.items), /child claims success/);
	assert.match(state.output, /agy adopted 0 changes:[\s\S]+Clone cleanup:/);
	assert.equal(git(source, "rev-parse", "HEAD"), head);
	assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "parent uncommitted\n");
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy write adoption failed: check failed: changes outside files/);
	assert.equal(state.limit, undefined);
	assert.ok(state.items.some((i) => i.type === "text" && /agy adopted 0 changes/.test(i.text) && /"b\.txt"/.test(i.text)));
	assert.equal(refOf(source, taskId), undefined);
	assert.deepEqual(lockFiles(root), []);
});

test("2-4: parent secrets stay out of the child env, and a second call on the held clone spawns nothing", async () => {
	const { fake, run, root, taskId } = fixture();
	const phases = [];
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "done", delayMs: 1500 });
	const first = run({ runGit: async (cwd, args) => {
		const result = await runControlledGit(cwd, args);
		if (fake.readLog().length && args[0] === "status") phases.push(["checked", lockFiles(root).length]);
		if (args[0] === "update-ref" && args.includes(`refs/xiegent/agy/${taskId}`)) phases.push(["published", lockFiles(root).length]);
		return result;
	} }, { XG_SECRET_TOKEN: "tok", GIT_DIR: "/elsewhere", NODE_OPTIONS: "--require=x" });
	for (let i = 0; i < 200 && fake.readLog().length === 0; i++) await sleep(50);
	assert.equal(fake.readLog().length, 1, "the first child started");
	assert.equal(lockFiles(root).length, 1, "the lock is held while the child runs");
	const second = await run();
	assert.equal(second.status, "error");
	assert.match(second.error, /in use/);
	assert.equal(fake.readLog().length, 1, "no second spawn");
	const state = await first;
	assert.equal(state.status, "completed", state.error);
	assert.deepEqual(phases, [["checked", 1], ["published", 1]], "the lock survives child exit, checking and ref publication");
	const keys = fake.readLog()[0].envKeys;
	for (const k of ["XG_SECRET_TOKEN", "GIT_DIR", "NODE_OPTIONS"]) assert.ok(!keys.includes(k), k);
	assert.deepEqual(lockFiles(root), []);
});

test("a failed write turn keeps its own error and limit and adopts nothing", async () => {
	const { source, root, fake, run, taskId } = fixture();
	// No tool call: agy-child reads a limit from stderr only for a turn that ran no tool.
	fake.setPlan({ status: "ERROR", stderr: "429 Too Many Requests" });
	const state = await run();
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy write rejected: agy result ERROR/);
	assert.equal(state.limit, "quota");
	assert.ok(state.items.some((i) => i.type === "text" && i.text.startsWith("agy adopted 0 changes: write turn did not succeed\nClone cleanup: ")));
	assert.equal(refOf(source, taskId), undefined);
	assert.deepEqual(lockFiles(root), []);
});

test("a bad task id or empty files never makes a clone or spawns agy", async () => {
	const { root, fake, run } = fixture();
	for (const over of [{ taskId: "../x" }, { taskId: "a.lock" }, { files: [] }, { files: [""] }, { files: ["a.txt", "../other"] }]) {
		const state = await run(over);
		assert.equal(state.status, "error");
		assert.match(state.error, /^agy write setup failed: /);
	}
	assert.deepEqual(fake.readLog(), []);
	assert.equal(fs.existsSync(root), false);
});

test("2-1: no write spawn for a different version, OS or combo", async () => {
	const { fake, run, key } = fixture();
	for (const mismatch of [{ agyVersion: "9.9.9" }, { platform: { ...key.platform, os: "other" } }, { combo: "0".repeat(64) }]) {
		const state = await run({}, {}, { list: { version: 1, entries: [{ ...key, ...mismatch }] } });
		assert.equal(state.status, "error");
		assert.match(state.error, /tuple mismatch/);
	}
	assert.deepEqual(fake.readLog(), []);
});

// Use a real successful fake turn. Where its file tool cannot express the fixture (e.g. staging or a concurrent
// host config change), arrange that on the host after child exit and before returning to the postflight check.
for (const [name, file, arrange] of [
	["untracked, same prefix", "a.txt.extra"],
	["ignored", "new.ignored"],
	["staged", "b.txt", dir => git(dir, "add", "--", "b.txt")],
	["skip-worktree", "b.txt", dir => git(dir, "update-index", "--skip-worktree", "b.txt")],
	["index bit only", "a.txt", dir => git(dir, "update-index", "--assume-unchanged", "b.txt")],
	["common metadata", "a.txt", (_dir, source) => git(source, "config", "test.concurrent", "yes")],
	["base changed", "a.txt", dir => git(dir, "commit", "--allow-empty", "-qm", "another base")],
	["rename source outside files", "a.txt", dir => fs.renameSync(path.join(dir, "b.txt"), path.join(dir, "a.txt"))],
]) {
	test(`2-2: ${name} rejects even SUCCESS`, async () => {
		const { source, root, fake, run, head, taskId } = fixture();
		fake.setPlan({ actions: [{ write: { path: file, content: "edit\n" } }] });
		let childStatus;
		const runAgy = async (...args) => {
			const turn = await runAgyChild(...args);
			childStatus = turn.status;
			arrange?.(args[5].write.cloneDir, source);
			return turn;
		};
		const state = await run({}, {}, { runAgy });
		assert.equal(childStatus, "completed");
		assert.match(state.error, /^agy write adoption failed: check failed:/);
		assert.match(state.output, /agy adopted 0 changes:/);
		assert.equal(refOf(source, taskId), undefined);
		assert.equal(git(source, "rev-parse", "HEAD"), head);
		assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "parent uncommitted\n");
		assert.deepEqual(lockFiles(root), []);
	});
}

for (const [name, file, allowed] of [
	["case", "a.txt", "A.TXT"], ["separator", "dir/foo", "dir\\foo"],
	...(process.platform === "win32" ? [] : [["newline", "two\nlines", "two\nlines"]]),
]) {
	test(`2-2: ${name} follows the host filesystem`, async () => {
		const { source, fake, run, taskId } = fixture();
		fake.setPlan({ actions: [{ write: { path: file, content: "value\n" } }] });
		const accept = name === "case" ? fs.existsSync(path.join(source, allowed)) : (name === "newline" || process.platform === "win32");
		const state = await run({ files: [allowed] });
		assert.equal(state.status, accept ? "completed" : "error", state.error);
		const ref = refOf(source, taskId);
		if (accept) assert.equal(git(source, "show", `${ref}:${file}`), "value");
		else assert.equal(ref, undefined);
	});
}

for (const phase of ["snapshot", "nonzero", "timeout", "fetch", "exception"]) {
	test(`failure at ${phase} leaves no result ref and unlocks the preserved clone`, async () => {
		const { fake, run, taskId, root, source, head } = fixture();
		fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }] });
		let atFailure;
		const runGit = async (cwd, args) => {
			const check = fake.readLog().length && args[0] === "rev-parse";
			if ((phase === "snapshot" && args[0] === "config") || (phase === "fetch" && args.includes("fetch")) || (check && ["nonzero", "timeout"].includes(phase))) {
				atFailure = lockFiles(root).length;
				if (phase === "nonzero") return runControlledGit(cwd, ["rev-parse", "--verify", "refs/heads/missing"]);
				throw new Error(phase);
			}
			return runControlledGit(cwd, args);
		};
		const runAgy = phase === "exception" ? async () => { atFailure = lockFiles(root).length; throw new Error(phase); } : undefined;
		const state = await run({ runGit }, {}, { runAgy });
		assert.equal(atFailure, 1);
		assert.equal(state.status, "error");
		assert.match(state.output, /Clone cleanup:/);
		assert.equal(fake.readLog().length, ["snapshot", "exception"].includes(phase) ? 0 : 1);
		assert.equal(refOf(source, taskId), undefined);
		assert.equal(git(source, "rev-parse", "HEAD"), head);
		assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "parent uncommitted\n");
		assert.deepEqual(lockFiles(root), []);
	});
}
