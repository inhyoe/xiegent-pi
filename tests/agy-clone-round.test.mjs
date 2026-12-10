import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { runControlledGit } from "../extensions/xiegent-task/agy-acceptance.ts";
import { acquireCloneLock } from "../extensions/xiegent-task/agy-clone.ts";
import { runAgyCloneRound } from "../extensions/xiegent-task/agy-clone-round.ts";
import { agyReviewFixReport, makeReviewBase, reviewerDeniedPath, runAgyReviewerFix } from "../extensions/xiegent-task/agy-review-fix.ts";
import { createChildState } from "../extensions/xiegent-task/child-run.ts";
import { tmpDir } from "./tmp.mjs";
import { test } from "node:test";

const moduleUrl = name => new URL(`../extensions/xiegent-task/${name}.ts`, import.meta.url);
test("clone locking is independent of acceptance", async () => {
	const lock = await import(moduleUrl("agy-clone-lock"));
	const clone = await import(moduleUrl("agy-clone"));
	assert.equal(typeof lock.acquireCloneLock, "function");
	assert.equal(clone.acquireCloneLock, lock.acquireCloneLock);
	assert.doesNotMatch(fs.readFileSync(moduleUrl("agy-clone-lock"), "utf8"), /["']\.\/agy-(?:acceptance|clone)\.ts["']/);
	assert.doesNotMatch(fs.readFileSync(moduleUrl("agy-acceptance"), "utf8"), /["']\.\/agy-clone\.ts["']/);
});

async function fixture() {
	const dir = tmpDir("xg-clone-round-"), top = path.join(dir, "repo"), root = path.join(dir, "clones");
	fs.mkdirSync(top);
	await runControlledGit(top, ["init", "-q"]);
	await runControlledGit(top, ["-c", "user.name=test", "-c", "user.email=t@t", "commit", "-qm", "base", "--allow-empty"]);
	const taskId = "round", repoId = createHash("sha256").update(fs.realpathSync.native(path.join(top, ".git"))).digest("hex").slice(0, 16);
	const target = { top, taskId, root }, lock = () => acquireCloneLock({ root, repoId, taskId });
	const spec = { cwd: top, label: "review", prompt: "review", systemPrompt: "reviewer", target: "agent:reviewer" };
	const state = createChildState(spec);
	const run = (child, fallback = assert.fail, extra) => runAgyReviewerFix(spec, state, 1, undefined, () => {}, {}, { ...target, ...extra }, fallback, child);
	return { target, spec, state, lock, run, lockFile: path.join(root, repoId, `.${taskId}.lock`) };
}

async function released(c) {
	const next = await c.lock();
	assert.equal(next.ok, true, next.reason);
	next.release();
}

test("a busy clone is not used or unlocked by the refused round", async () => {
	const c = await fixture(), held = await c.lock();
	assert.equal(held.ok, true, held.reason);
	try {
		assert.equal(await c.run(assert.fail, why => why), "busy");
		assert.deepEqual(await c.lock(), { ok: false, reason: "busy" });
	} finally { held.release(); }
	await released(c);
});

test("snapshot failure releases the clone before the read-only fallback", async () => {
	const c = await fixture();
	const result = await c.run(assert.fail, async why => { await released(c); return why; }, { runGit(cwd, args) {
		if (path.relative(c.target.top, cwd) && args.includes("HEAD^{commit}")) throw new Error("snapshot unavailable");
		return runControlledGit(cwd, args);
	} });
	assert.match(result, /^snapshot unavailable\nClone cleanup: /);
});

for (const status of ["error", "cancelled"]) test(`a turn ending in ${status} keeps its failure, adopts nothing and unlocks`, async () => {
	const c = await fixture();
	const state = await c.run(async (_spec, turn, _max, _signal, progress, { write }) => {
		assert.deepEqual(await c.lock(), { ok: false, reason: "busy" });
		fs.writeFileSync(path.join(write.cloneDir, "new.txt"), "unaccepted");
		Object.assign(turn, { status, error: status, output: "turn" }); progress();
	});
	assert.equal(state.status, status);
	assert.equal(state.error, status);
	assert.match(state.output, /^turn\n\nagy adopted 0 changes: write turn did not succeed\nClone cleanup: /);
	assert.equal(fs.existsSync(path.join(c.target.top, "new.txt")), false);
	await released(c);
});

test("an allowed review edit is reported, applied to the worktree and unlocked", async () => {
	const c = await fixture();
	const state = await c.run(async (_spec, turn, _max, _signal, _progress, { write }) => {
		fs.writeFileSync(path.join(write.cloneDir, "allowed.txt"), "accepted");
		Object.assign(turn, { status: "completed", output: "PASS" });
	});
	assert.equal(state.status, "completed");
	assert.match(state.output, /^PASS\n\nagy review fix applied: applied 1 file to review worktree without committing\./);
	assert.equal(fs.readFileSync(path.join(c.target.top, "allowed.txt"), "utf8"), "accepted");
	await released(c);
});

test("out-of-scope review changes are discarded and unlock the clone", async () => {
	const c = await fixture();
	const state = await c.run(async (_spec, turn, _max, _signal, _progress, { write }) => {
		fs.writeFileSync(path.join(write.cloneDir, ".gitmodules"), "refused");
		Object.assign(turn, { status: "completed", output: "PASS" });
	});
	assert.equal(state.reviewFixDiscarded, true);
	assert.match(state.output, /agy review fix applied 0 changes:[^\n]*\nRelated paths: .*\.gitmodules/);
	assert.equal(fs.existsSync(path.join(c.target.top, ".gitmodules")), false);
	await released(c);
});

test("a throwing review acceptance adapter is reported under lock and then unlocks", async () => {
	const c = await fixture(), base = await makeReviewBase(c.target);
	const state = await runAgyCloneRound({
		kind: "review", ...c.target, source: c.target.top, baseOid: base.baseOid, base, denied: reviewerDeniedPath,
		state: c.state, spec: c.spec, maxConcurrent: 1, notify() {}, async runAgy(_spec, turn, _max, _signal, _progress, { write }) {
			fs.writeFileSync(path.join(write.cloneDir, "allowed.txt"), "checked");
			Object.assign(turn, { status: "completed", output: "PASS" });
		}, async apply(_snap, check) {
			assert.deepEqual(check.changed, ["allowed.txt"]);
			assert.deepEqual(await c.lock(), { ok: false, reason: "busy" });
			throw new Error("apply unavailable");
		}, report(result, cleanup) {
			assert.ok(fs.existsSync(c.lockFile), "lock is held while reporting");
			return agyReviewFixReport(result, cleanup);
		},
	});
	assert.equal(state.reviewFixDiscarded, true);
	assert.match(state.output, /agy review fix applied 0 changes: apply unavailable\nClone cleanup: /);
	await released(c);
});
