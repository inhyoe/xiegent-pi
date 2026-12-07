// One agy write attempt end to end (balanced spec 2026-12-06, Requirement 2, Scenarios 2-1, 2-2, 2-4): a real source
// repository, a real clone under a temp root, the fake agy writing files, and the host check and adoption.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AGY_WRITE_SETTINGS_JSON } from "../extensions/xiegent-task/agy-child.ts";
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
const refOf = (source, taskId) => {
	try { return git(source, "rev-parse", "--verify", "-q", `refs/xiegent/agy/${taskId}`); } catch { return undefined; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture(taskId = "t1-a1") {
	const base = tmpDir("xg-agy-write-task-");
	const source = path.join(base, "src");
	fs.mkdirSync(source);
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	fs.writeFileSync(path.join(source, "b.txt"), "keep\n");
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	const head = git(source, "rev-parse", "HEAD");
	fs.writeFileSync(path.join(source, "a.txt"), "parent uncommitted\n"); // the parent's own edit: never copied, never touched
	const root = path.join(base, "clones");
	const fake = makeFakeAgyWrite(path.join(base, "fake"));
	const spec = { label: "write", target: "agent:backend", prompt: "edit a.txt", model: "agy/gemini-4-neon-max", cwd: source, timeoutMs: 15_001 };
	const run = (over = {}, env = {}) =>
		runAgyWriteTask(spec, createChildState(spec), 1, undefined, () => {}, { codegraphOpts: { baseEnv: { ...process.env, ...env, XIEGENT_AGY_BIN: fake.bin } } },
			{ source, files: ["a.txt"], taskId, root, ...over });
	return { source, root, fake, run, head, taskId };
}
const lockFiles = (root) => (fs.existsSync(root) ? fs.readdirSync(root).flatMap((r) => fs.readdirSync(path.join(root, r)).filter((n) => n.endsWith(".lock"))) : []);

test("2-1: a write child edits a fresh clone and its change lands only in refs/xiegent/agy/<task>", async () => {
	const { source, root, fake, run, head, taskId } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "edited a.txt" });
	const state = await run();
	assert.equal(state.status, "completed", state.error);
	const [log] = fake.readLog();
	assert.equal(path.basename(log.cwd), taskId);
	assert.equal(path.dirname(path.dirname(log.cwd)), root);
	assert.deepEqual(log.argv.slice(4, 8), ["--mode", "accept-edits", "--settings", AGY_WRITE_SETTINGS_JSON]);
	const oid = refOf(source, taskId);
	assert.ok(oid, "the result ref exists");
	assert.equal(git(source, "rev-parse", `${oid}^`), head);
	assert.equal(git(source, "show", `${oid}:a.txt`), "new");
	assert.deepEqual(git(source, "diff", "--name-only", head, oid).split("\n"), ["a.txt"]);
	assert.equal(git(source, "rev-parse", "HEAD"), head, "the live branch did not move");
	assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "parent uncommitted\n");
	assert.match(state.output, /^edited a\.txt\n\nagy 변경 인수: refs\/xiegent\/agy\/t1-a1 = [0-9a-f]{40}\n/);
	assert.match(state.output, /격리 사본 정리: rm -rf -- '/);
	assert.deepEqual(lockFiles(root), [], "the lock is released after adoption");
	assert.ok(fs.existsSync(log.cwd), "the clone is kept for the cleanup command");
});

test("2-2: a successful turn that also edits a file outside `files` adopts nothing", async () => {
	const { source, root, fake, run, taskId } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }, { write: { path: "b.txt", content: "changed\n" } }], response: "done" });
	const state = await run();
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy 쓰기 인수 실패: check failed: changes outside files/);
	assert.equal(state.limit, undefined);
	assert.ok(state.items.some((i) => i.type === "text" && /agy 변경 인수 0건/.test(i.text) && /"b\.txt"/.test(i.text)));
	assert.equal(refOf(source, taskId), undefined);
	assert.deepEqual(lockFiles(root), []);
});

test("2-4: parent secrets stay out of the child env, and a second call on the held clone spawns nothing", async () => {
	const { fake, run, root } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "done", delayMs: 1500 });
	const first = run({}, { XG_SECRET_TOKEN: "tok", GIT_DIR: "/elsewhere", NODE_OPTIONS: "--require=x" });
	for (let i = 0; i < 200 && fake.readLog().length === 0; i++) await sleep(50);
	assert.equal(fake.readLog().length, 1, "the first child started");
	assert.equal(lockFiles(root).length, 1, "the lock is held while the child runs");
	const second = await run();
	assert.equal(second.status, "error");
	assert.match(second.error, /사용 중/);
	assert.equal(fake.readLog().length, 1, "no second spawn");
	const state = await first;
	assert.equal(state.status, "completed", state.error);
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
	assert.match(state.error, /^agy 쓰기 거절: agy result ERROR/);
	assert.equal(state.limit, "quota");
	assert.ok(state.items.some((i) => i.type === "text" && /^agy 변경 인수 0건: 쓰기 턴이 성공하지 않음\n격리 사본 정리: /.test(i.text)));
	assert.equal(refOf(source, taskId), undefined);
	assert.deepEqual(lockFiles(root), []);
});

test("a bad task id or empty files never makes a clone or spawns agy", async () => {
	const { root, fake, run } = fixture();
	for (const over of [{ taskId: "../x" }, { taskId: "a.lock" }, { files: [] }]) {
		const state = await run(over);
		assert.equal(state.status, "error");
		assert.match(state.error, /^agy 쓰기 준비 실패: /);
	}
	assert.deepEqual(fake.readLog(), []);
	assert.equal(fs.existsSync(root), false);
});
