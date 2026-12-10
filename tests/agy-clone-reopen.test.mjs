// Balanced spec 2026-12-06, Requirement 3 (W6b): the next round of an agy write task reopens the task's own clone under the
// same lock, from the host's last adopted commit, and never from a missing, moved or dirty clone. Real git, the fake agy.
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { computeAgyWriteKey } from "../extensions/xiegent-task/agy-write-policy.ts";
import { resolveAgyBin } from "../extensions/xiegent-task/agy-child.ts";
import { runAgyWriteTask } from "../extensions/xiegent-task/agy-write-task.ts";
import { detachNodeModulesLink, prepareAgyClone, reopenAgyClone } from "../extensions/xiegent-task/agy-clone.ts";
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

function fixture(taskId = "t7-ab12cd34") {
	const base = tmpDir("xg-agy-reopen-");
	const source = path.join(base, "src");
	fs.mkdirSync(source);
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	fs.writeFileSync(path.join(source, ".gitignore"), "scratch.log\n");
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	const head = git(source, "rev-parse", "HEAD");
	const root = path.join(base, "clones");
	const fake = makeFakeAgyWrite(path.join(base, "fake"));
	const spec = { label: "write", target: "agent:backend", prompt: "edit a.txt", model: "agy/gemini-4-neon-medium", cwd: source, timeoutMs: 15_001 };
	const deps = { pluginDir: path.join(base, "plugin"), platform: () => ({ os: process.platform, arch: process.arch, build: "123" }), runVersion: () => "1.5.21" };
	fs.mkdirSync(path.join(deps.pluginDir, "hooks"), { recursive: true });
	fs.writeFileSync(path.join(deps.pluginDir, "hooks.json"), "{}");
	const baseEnv = { ...process.env, XIEGENT_AGY_BIN: fake.bin };
	const key = computeAgyWriteKey({ ...deps, resolveBin: () => resolveAgyBin({ env: baseEnv }) });
	assert.ok(key);
	const results = [];
	const run = (over = {}) =>
		runAgyWriteTask(spec, createChildState(spec), 1, undefined, () => {}, { codegraphOpts: { baseEnv }, writePolicy: { deps, list: { version: 1, entries: [key] } } },
			{ source, files: ["a.txt"], taskId, root, onResult: (r) => results.push(r), ...over });
	return { source, root, fake, run, head, taskId, results };
}

test("3-2: the next round reopens the same clone from the last adopted commit and moves the task ref forward", async () => {
	const { source, fake, run, head, taskId, results } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }], response: "round 1" });
	const first = await run();
	assert.equal(first.status, "completed", first.error);
	const h1 = refOf(source, taskId);
	assert.deepEqual(results, [{ taskId, headOid: h1 }]);
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "two\n" } }], response: "round 2" });
	const second = await run({ continueFrom: { headOid: h1 } });
	assert.equal(second.status, "completed", second.error);
	const h2 = refOf(source, taskId);
	assert.notEqual(h2, h1);
	assert.equal(git(source, "rev-parse", `${h2}^`), h1, "round 2 is based on round 1's adopted commit");
	assert.equal(git(source, "show", `${h2}:a.txt`), "two");
	assert.deepEqual(results.at(-1), { taskId, headOid: h2 });
	const [a, b] = fake.readLog();
	assert.equal(b.cwd, a.cwd, "both rounds ran in the same clone");
	assert.equal(git(source, "rev-parse", "HEAD"), head, "the live branch did not move");
});

test("a round with no change keeps the head it started from as the next base", async () => {
	const { source, fake, run, taskId, results } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	await run();
	const h1 = refOf(source, taskId);
	fake.setPlan({ response: "nothing to change" });
	const state = await run({ continueFrom: { headOid: h1 } });
	assert.equal(state.status, "completed", state.error);
	assert.deepEqual(results, [{ taskId, headOid: h1 }, { taskId, headOid: h1 }]);
	assert.equal(refOf(source, taskId), h1);
});

for (const [name, arrange, reason] of [
	["no clone of the task", async () => ({ headOid: "0".repeat(40), taskId: "t9-00000000" }), /no clone of this task to continue/],
	["clone HEAD is not the recorded head", async (f) => ({ headOid: f.head }), /clone HEAD is not the last adopted commit/],
	["the clone holds changes that were never adopted", async (f, cloneDir, h1) => {
		fs.writeFileSync(path.join(cloneDir, "a.txt"), "leftover\n");
		return { headOid: h1 };
	}, /clone has changes that were not adopted/],
	["an ignored file remains", async (f, cloneDir, h1) => {
		fs.writeFileSync(path.join(cloneDir, "scratch.log"), "previous round\n");
		return { headOid: h1 };
	}, /clone has changes that were not adopted/],
	// The flags live in .git/index, so the .git record catches them before the ls-files check does.
	...["--skip-worktree", "--assume-unchanged"].map((flag) => [flag, async (f, cloneDir, h1) => {
		git(cloneDir, "update-index", flag, "a.txt");
		fs.writeFileSync(path.join(cloneDir, "a.txt"), "local edit\n");
		return { headOid: h1 };
	}, /clone git metadata changed since the last verified round/]),
	["a linked verification record", async (f, cloneDir, h1) => {
		fs.linkSync(path.join(path.dirname(cloneDir), `.${f.taskId}.git-verified`), path.join(path.dirname(f.root), "alias"));
		return { headOid: h1 };
	}, /verification record is not a private file/],
	["a directory verification record", async (f, cloneDir, h1) => {
		const record = path.join(path.dirname(cloneDir), `.${f.taskId}.git-verified`);
		fs.rmSync(record, { force: true });
		fs.mkdirSync(record);
		return { headOid: h1 };
	}, /verification record is not a private file/],
	["a missing verification record", async (f, cloneDir, h1) => {
		fs.rmSync(path.join(path.dirname(cloneDir), `.${f.taskId}.git-verified`), { force: true });
		return { headOid: h1 };
	}, /clone git metadata changed since the last verified round/],
	["a bad head", async () => ({ headOid: "HEAD" }), /invalid continuation base commit/],
]) {
	test(`reopen refused without a spawn: ${name}`, async () => {
		const f = fixture();
		f.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
		await f.run();
		const h1 = refOf(f.source, f.taskId);
		const cloneDir = f.fake.readLog()[0].cwd;
		const { headOid, taskId = f.taskId } = await arrange(f, cloneDir, h1);
		const state = await f.run({ taskId, continueFrom: { headOid } });
		assert.equal(state.status, "error");
		assert.match(state.error, /^agy write setup failed: /);
		assert.match(state.error, reason);
		assert.deepEqual(f.results, [{ taskId: f.taskId, headOid: h1 }], "no result for a refused round");
		assert.equal(f.fake.readLog().length, 1, "no second spawn");
		assert.equal(refOf(f.source, f.taskId), h1, "the task ref did not move");
		assert.ok(fs.existsSync(cloneDir), "a refused reopen never removes the clone");
	});
}

test("reopen refused without a spawn: a symlinked verification record", async (t) => {
	const f = fixture();
	f.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	await f.run();
	const h1 = refOf(f.source, f.taskId);
	const cloneDir = f.fake.readLog()[0].cwd;
	const record = path.join(path.dirname(cloneDir), `.${f.taskId}.git-verified`);
	const target = path.join(path.dirname(f.root), "verified-target.txt");
	fs.renameSync(record, target);
	try {
		fs.symlinkSync(target, record);
	} catch (err) {
		if (err && (err.code === "EPERM" || err.code === "EACCES")) {
			t.skip("symlink creation not permitted");
			return;
		}
		throw err;
	}
	const state = await f.run({ continueFrom: { headOid: h1 } });
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy write setup failed: /);
	assert.match(state.error, /verification record is not a private file/);
	assert.deepEqual(f.results, [{ taskId: f.taskId, headOid: h1 }], "no result for a refused round");
	assert.equal(f.fake.readLog().length, 1, "no second spawn");
	assert.equal(refOf(f.source, f.taskId), h1, "the task ref did not move");
	assert.ok(fs.existsSync(cloneDir), "a refused reopen never removes the clone");
});

// A round that ends unverified (failed turn, refused check or adoption) keeps its binding, and could leave core.fsmonitor
// in the clone's .git/config: real git runs it on any index read, rev-parse --shared-index-path included (git 2.56.1).
const fsmonitorTo = (marker) => `echo ran >> '${marker.replaceAll("\\", "/")}'; exit 1`;

test("a clone whose .git changed after the last verified round is refused before any git runs", async () => {
	const f = fixture();
	f.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	await f.run();
	const h1 = refOf(f.source, f.taskId);
	const cloneDir = f.fake.readLog()[0].cwd;
	const marker = path.join(path.dirname(f.root), "fsmonitor-ran.txt");
	git(cloneDir, "config", "core.fsmonitor", fsmonitorTo(marker));
	f.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "two\n" } }] });
	const state = await f.run({ continueFrom: { headOid: h1 } });
	assert.equal(state.status, "error");
	assert.match(state.error, /clone git metadata changed since the last verified round/);
	assert.equal(fs.existsSync(marker), false, "the host ran the clone's fsmonitor command");
	assert.equal(f.fake.readLog().length, 1, "no second spawn");
	assert.equal(refOf(f.source, f.taskId), h1);
});

test("the clone's own git calls never run a configured fsmonitor command", async () => {
	const base = tmpDir("xg-agy-fsmon-");
	const repo = path.join(base, "repo");
	fs.mkdirSync(repo);
	git(repo, "init", "-q");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "base");
	const marker = path.join(base, "fsmonitor-ran.txt");
	git(repo, "config", "core.fsmonitor", fsmonitorTo(marker));
	assert.deepEqual(await detachNodeModulesLink(repo), { ok: true });
	assert.equal(fs.existsSync(marker), false, "the host ran the repository's fsmonitor command");
});

test("a failed turn that left .git as it was does not block the next round", async () => {
	const f = fixture();
	f.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	await f.run();
	const h1 = refOf(f.source, f.taskId);
	f.fake.setPlan({ status: "ERROR", error: "model failed" });
	const failed = await f.run({ continueFrom: { headOid: h1 } });
	assert.equal(failed.status, "error");
	f.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "two\n" } }] });
	const next = await f.run({ continueFrom: { headOid: h1 } });
	assert.equal(next.status, "completed", next.error);
	assert.equal(git(f.source, "show", `${refOf(f.source, f.taskId)}:a.txt`), "two");
});

test("recordVerified replaces the record without writing through an existing link", async () => {
	const { source, root, taskId, head } = fixture();
	const clone = await prepareAgyClone({ source, root, taskId, baseOid: head });
	assert.ok(clone.ok, clone.reason);
	try {
		const other = path.join(path.dirname(root), "other.txt");
		const record = path.join(path.dirname(clone.dir), `.${taskId}.git-verified`);
		fs.writeFileSync(other, "unchanged\n");
		fs.linkSync(other, record);
		clone.recordVerified();
		assert.equal(fs.readFileSync(other, "utf8"), "unchanged\n");
		assert.match(fs.readFileSync(record, "utf8"), /^[0-9a-f]{64}\n$/);
		assert.equal(fs.lstatSync(record).nlink, 1);
	} finally { clone.release(); }
});

test("a recording callback failure does not undo the adopted result", async () => {
	const { source, fake, run, taskId, results } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	const state = await run({ onResult: async (r) => { results.push(r); throw new Error("recording failed"); } });
	assert.equal(state.status, "completed", state.error);
	assert.deepEqual(results, [{ taskId, headOid: refOf(source, taskId) }]);
});

test("a reopen while the same clone is in use is refused as busy", async () => {
	const { source, fake, run, taskId } = fixture();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	await run();
	const h1 = refOf(source, taskId);
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "two\n" } }], delayMs: 1500 });
	const longRound = run({ continueFrom: { headOid: h1 } });
	for (let i = 0; i < 200 && fake.readLog().length < 2; i++) await sleep(50);
	const busy = await run({ continueFrom: { headOid: h1 } });
	assert.equal(busy.status, "error");
	assert.match(busy.error, /in use/);
	assert.equal(fake.readLog().length, 2, "the busy call spawned nothing");
	assert.equal((await longRound).status, "completed");
});

test("recordVerified atomically creates or replaces the record and ignores stale temp files", async (t) => {
	const { source, root, taskId, head } = fixture();
	const clone = await prepareAgyClone({ source, root, taskId, baseOid: head });
	assert.ok(clone.ok, clone.reason);
	const parent = path.dirname(clone.dir);
	const record = path.join(parent, `.${taskId}.git-verified`);
	const staleTmp = `${record}.stale.tmp`;
	const tmpEntries = () => fs.readdirSync(parent).filter((n) => n.startsWith(`.${taskId}.git-verified.`) && n !== path.basename(staleTmp));
	try {
		fs.writeFileSync(staleTmp, "old-temp\n");
		assert.equal(fs.existsSync(record), false);
		clone.recordVerified();
		assert.match(fs.readFileSync(record, "utf8"), /^[0-9a-f]{64}\n$/);
		assert.equal(fs.lstatSync(record).nlink, 1);
		assert.deepEqual(tmpEntries(), []);

		fs.writeFileSync(record, "stale-digest\n");
		clone.recordVerified();
		assert.match(fs.readFileSync(record, "utf8"), /^[0-9a-f]{64}\n$/);
		assert.equal(fs.lstatSync(record).nlink, 1);
		assert.deepEqual(tmpEntries(), []);

		const hardTarget = path.join(path.dirname(root), "hard-target.txt");
		fs.writeFileSync(hardTarget, "keep-hard\n");
		fs.rmSync(record, { force: true });
		fs.linkSync(hardTarget, record);
		// At the replacement boundary the old hardlink must still be visible, alongside the complete new record.
		const rename = fs.renameSync;
		const observed = t.mock.method(fs, "renameSync", (from, to) => {
			assert.equal(to, record);
			assert.equal(path.dirname(from), parent);
			assert.equal(fs.lstatSync(record).nlink, 2);
			assert.equal(fs.readFileSync(record, "utf8"), "keep-hard\n");
			assert.match(fs.readFileSync(from, "utf8"), /^[0-9a-f]{64}\n$/);
			return rename(from, to);
		});
		try {
			syncBuiltinESMExports(); // recordVerified imports the named fs functions.
			clone.recordVerified();
			assert.equal(observed.mock.callCount(), 1);
		} finally {
			observed.mock.restore();
			syncBuiltinESMExports();
		}
		assert.equal(fs.readFileSync(hardTarget, "utf8"), "keep-hard\n");
		assert.match(fs.readFileSync(record, "utf8"), /^[0-9a-f]{64}\n$/);
		assert.equal(fs.lstatSync(record).nlink, 1);
		assert.deepEqual(tmpEntries(), []);
	} finally { clone.release(); }

	const reopened = await reopenAgyClone({ source, root, taskId, headOid: head });
	assert.ok(reopened.ok, reopened.reason);
	reopened.release();
});

test("recordVerified replaces a symlinked record without writing through the link", async (t) => {
	const { source, root, taskId, head } = fixture();
	const clone = await prepareAgyClone({ source, root, taskId, baseOid: head });
	assert.ok(clone.ok, clone.reason);
	const parent = path.dirname(clone.dir);
	const record = path.join(parent, `.${taskId}.git-verified`);
	const target = path.join(path.dirname(root), "sym-target.txt");
	fs.writeFileSync(target, "keep-sym\n");
	try {
		try {
			fs.symlinkSync(target, record);
		} catch (err) {
			if (err && (err.code === "EPERM" || err.code === "EACCES")) {
				t.skip("symlink creation not permitted");
				return;
			}
			throw err;
		}
		clone.recordVerified();
		assert.equal(fs.readFileSync(target, "utf8"), "keep-sym\n");
		const st = fs.lstatSync(record);
		assert.equal(st.isSymbolicLink(), false);
		assert.equal(st.isFile(), true);
		assert.equal(st.nlink, 1);
		assert.match(fs.readFileSync(record, "utf8"), /^[0-9a-f]{64}\n$/);
		assert.deepEqual(fs.readdirSync(parent).filter((n) => n.startsWith(`.${taskId}.git-verified.`)), []);
	} finally { clone.release(); }

	const reopened = await reopenAgyClone({ source, root, taskId, headOid: head });
	assert.ok(reopened.ok, reopened.reason);
	reopened.release();
});

test("recordVerified cleans up its temp file and rethrows when the record path is a directory", async () => {
	const { source, root, taskId, head } = fixture();
	const clone = await prepareAgyClone({ source, root, taskId, baseOid: head });
	assert.ok(clone.ok, clone.reason);
	const parent = path.dirname(clone.dir);
	const record = path.join(parent, `.${taskId}.git-verified`);
	try {
		fs.mkdirSync(record);
		const before = fs.readdirSync(parent).sort();
		assert.throws(() => clone.recordVerified(), { syscall: "rename", dest: record });
		assert.equal(fs.lstatSync(record).isDirectory(), true);
		assert.deepEqual(fs.readdirSync(parent).sort(), before);
	} finally { clone.release(); }
});
