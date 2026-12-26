// #87: a lifecycle lock whose owner pid answers is still reclaimable once that pid belongs to a
// process that started after the lock was created (Windows reuses pids quickly, so a dead
// owner's pid going to an unrelated process kept the lock forever). The start time is read only
// for an old lock with a live-looking pid; an unreadable, implausible, earlier, or within-margin
// start time holds (fail-closed). Real temp git repositories and a fake HOME; the start-time
// reader, the clock and liveness are argument seams, never environment variables. The last
// tests read real OS start times (this process and a spawned child) with no seam at all.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
	REUSED_PID_START_SLACK_MS,
	STALE_LOCK_MIN_AGE_MS,
	acquireLifecycleLock,
	defaultExecRunner,
	getGitLifecycleState,
	parseProcStatStartTicks,
	parsePsLstart,
	readProcessStartTime,
	runSafeReaper,
	writeSessionLease,
} from "../extensions/shared/git-lifecycle.ts";
import { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";
import { ageWorktrees } from "./worktree-idle.mjs";

tmpHome("xg-reused-pid-home-");
const tmp = tmpDir("xg-reused-pid-");
let seq = 0;
const HANDOFF = Symbol.for("xiegent.task.handoff");
// The real clock, not a fixed date: the reaper compares `now` with real worktree mtimes (#95 idle
// rule), so a fixed date would stop matching them once the wall clock passes it.
const NOW = Date.now();
const OWNER = 515151;
const CREATED = NOW - STALE_LOCK_MIN_AGE_MS - 60 * 60_000; // an hour past the minimum age
const allAlive = () => true;

function resetShared() {
	const st = getGitLifecycleState();
	Object.assign(st, {
		taskProvider: undefined,
		mergedPrCache: undefined,
		sessionId: undefined,
		leasedCwd: undefined,
		cwdLeaseConfirmed: false,
		cwdLeasePromise: undefined,
		cwdLeaseBlockReason: undefined,
		cwdLeaseLockPath: undefined,
		scanGen: 0,
		drift: undefined,
		driftInjected: false,
		sessionReaped: false,
		inFlight: undefined,
		onBgJobSucceeded: undefined,
	});
	delete globalThis[HANDOFF];
	return st;
}

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function makeRepo() {
	const dir = path.join(tmp, `repo${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const root = fs.realpathSync.native(dir);
	git(root, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	const common = path.join(root, ".git");
	return { root, common, lockPath: path.join(common, "xiegent-lifecycle.lock"), baseSha: git(root, "rev-parse", "HEAD") };
}

function addWt(repo, name, branch) {
	const wt = path.join(tmp, `wt${++seq}-${name}`);
	git(repo.root, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
	return fs.realpathSync.native(wt);
}

function fakeExec(merged = []) {
	return async (bin, args, opts) => {
		if (bin === "gh") return { code: 0, stdout: JSON.stringify(merged.map((h, i) => ({ number: i + 1, headRefOid: h }))), stderr: "" };
		return defaultExecRunner(bin, args, opts);
	};
}

function lockJson(fields = {}) {
	return JSON.stringify({ v: 1, pid: OWNER, token: "owner-tok", role: "reaper", createdAt: CREATED, ...fields });
}

function leftovers(repo) {
	return fs.readdirSync(repo.common).filter((n) => n.startsWith("xiegent-lifecycle.lock."));
}

/** A start-time reader seam that records the pids it was asked about. */
function reader(value) {
	const calls = [];
	const fn = (pid) => {
		calls.push(pid);
		return typeof value === "function" ? value(pid) : value;
	};
	return Object.assign(fn, { calls });
}

function lease(repo, extra = {}) {
	return writeSessionLease({
		cwd: repo.root,
		commonGitDir: repo.common,
		paths: [repo.root],
		branches: [],
		sessionToken: `s${++seq}`,
		lockTimeoutMs: 30,
		lockPollMs: 5,
		pidAlive: allAlive,
		now: () => NOW,
		...extra,
	});
}

test("#87 activation: an old lock whose live pid started 10 minutes after createdAt is reclaimed and the lease confirms", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson());
	const read = reader(CREATED + 10 * 60_000);
	const res = await lease(repo, { processStartTime: read });
	assert.deepEqual(res, { ok: true });
	assert.deepEqual(read.calls, [OWNER], "the owner pid's start time was read once");
	assert.equal(fs.existsSync(repo.lockPath), false, "the reused pid's lock is gone and ours was released");
	assert.deepEqual(leftovers(repo), []);
});

test("#87 reaper: a reused pid's old lock is reclaimed, recorded as reused-pid, and the pass reaps", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "reused", "feat/reused");
	fs.writeFileSync(repo.lockPath, lockJson());
	ageWorktrees(repo.root);
	const report = await runSafeReaper({
		cwd: repo.root, exec: fakeExec([repo.baseSha]), pidAlive: allAlive, now: () => NOW, processStartTime: reader(CREATED + 10 * 60_000),
	});
	assert.deepEqual(report.reclaimedLock, { lockPath: repo.lockPath, basis: "reused-pid" });
	assert.equal(report.reapedWorktrees.length, 1, JSON.stringify(report));
	assert.equal(fs.existsSync(wt), false);
	assert.equal(fs.existsSync(repo.lockPath), false);
	assert.deepEqual(leftovers(repo), []);
});

test("#87 reaper: a dead owner's reclaim is recorded as owner-dead and never asks for a start time", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson());
	const read = reader(() => assert.fail("a dead pid needs no start time"));
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([]), pidAlive: () => false, now: () => NOW, processStartTime: read });
	assert.deepEqual(report.reclaimedLock, { lockPath: repo.lockPath, basis: "owner-dead" });
	assert.deepEqual(read.calls, []);
});

test("#87 a real owner (started an hour before createdAt) holds: lease busy, reaper lifecycle-locked, lock untouched", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "owner", "feat/owner");
	const body = lockJson();
	fs.writeFileSync(repo.lockPath, body);
	const read = reader(CREATED - 60 * 60_000);
	const res = await lease(repo, { processStartTime: read });
	assert.equal(res.ok, false);
	assert.equal(res.reason, "lifecycle-lock-busy");
	assert.equal(read.calls.length, 1, "polling the same record does not read the start time again");
	ageWorktrees(repo.root); // an idle, merged candidate: only the lock holds it
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([repo.baseSha]), pidAlive: allAlive, now: () => NOW, processStartTime: read });
	assert.ok(report.skipped.some((s) => s.reason === "lifecycle-locked"), JSON.stringify(report.skipped));
	assert.equal(report.reclaimedLock, undefined);
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body);
	assert.equal(fs.existsSync(wt), true);
	assert.deepEqual(leftovers(repo), []);
});

test("#87 an unreadable start time (null, throw, rejection) holds as owner-start-unknown in the lease and the reaper", async () => {
	resetShared();
	const repo = makeRepo();
	const body = lockJson();
	fs.writeFileSync(repo.lockPath, body);
	const readers = {
		null: () => null,
		throw: () => {
			throw new Error("powershell missing");
		},
		reject: async () => {
			throw new Error("timed out");
		},
		undefined: () => undefined,
		string: () => String(CREATED + 10 * 60_000),
	};
	for (const [name, fn] of Object.entries(readers)) {
		const res = await lease(repo, { processStartTime: fn });
		assert.equal(res.ok, false, name);
		assert.equal(res.reason, "owner-start-unknown", name);
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([]), pidAlive: allAlive, now: () => NOW, processStartTime: fn });
		assert.ok(report.skipped.some((s) => s.reason === "lifecycle-locked-owner-start-unknown"), `${name}: ${JSON.stringify(report.skipped)}`);
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body, name);
	}
	assert.deepEqual(leftovers(repo), []);
});

test("#87 boundary: a start exactly createdAt + margin holds, one millisecond later is reclaimed", async () => {
	resetShared();
	const repo = makeRepo();
	const body = lockJson();
	fs.writeFileSync(repo.lockPath, body);
	const at = await lease(repo, { processStartTime: () => CREATED + REUSED_PID_START_SLACK_MS });
	assert.equal(at.ok, false);
	assert.equal(at.reason, "lifecycle-lock-busy");
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body);
	const after = await lease(repo, { processStartTime: () => CREATED + REUSED_PID_START_SLACK_MS + 1 });
	assert.deepEqual(after, { ok: true });
	assert.equal(fs.existsSync(repo.lockPath), false);

	// Same boundary through the exported one-step acquire with a synchronous reader.
	const base = { commonGitDir: repo.common, role: "activate", now: () => NOW, pidAlive: allAlive };
	fs.writeFileSync(repo.lockPath, body);
	assert.equal(acquireLifecycleLock({ ...base, processStartTime: () => CREATED + REUSED_PID_START_SLACK_MS }), undefined);
	assert.equal(acquireLifecycleLock(base), undefined, "without a reader a live owner always holds");
	const h = acquireLifecycleLock({ ...base, processStartTime: () => CREATED + REUSED_PID_START_SLACK_MS + 1 });
	assert.ok(h);
	h.release();
	assert.deepEqual(leftovers(repo), []);
});

test("#87 implausible start times (NaN, negative, zero, Infinity, an hour in the future) hold as owner-start-unknown", async () => {
	resetShared();
	const repo = makeRepo();
	const body = lockJson();
	fs.writeFileSync(repo.lockPath, body);
	for (const v of [Number.NaN, -1, -(CREATED + 10 * 60_000), 0, Number.POSITIVE_INFINITY, NOW + 60 * 60_000]) {
		const res = await lease(repo, { processStartTime: () => v });
		assert.equal(res.ok, false, String(v));
		assert.equal(res.reason, "owner-start-unknown", String(v));
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body, String(v));
	}
});

test("#87 no start time is read for a free lock, a young lock, an odd createdAt, a bad pid, or a dead pid", async () => {
	resetShared();
	const repo = makeRepo();
	const read = reader(() => assert.fail("the start-time reader must not run"));
	assert.deepEqual(await lease(repo, { processStartTime: read }), { ok: true }, "free lock");
	for (const fields of [
		{ createdAt: NOW - 60_000 },
		{ createdAt: NOW - STALE_LOCK_MIN_AGE_MS },
		{ createdAt: 0 },
		{ createdAt: "1" },
		{ createdAt: undefined },
		{ createdAt: NOW + 60_000 },
		{ pid: 0 },
		{ pid: -4 },
		{ pid: 1.5 },
	]) {
		const body = lockJson(fields);
		fs.writeFileSync(repo.lockPath, body);
		const res = await lease(repo, { processStartTime: read });
		assert.equal(res.ok, false, JSON.stringify(fields));
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body);
	}
	fs.writeFileSync(repo.lockPath, lockJson());
	assert.deepEqual(await lease(repo, { processStartTime: read, pidAlive: () => false }), { ok: true }, "dead pid reclaimed without a read");
	assert.deepEqual(read.calls, []);
});

test("#87 lead gate: an unreadable owner start time blocks with owner-start-unknown, the lock path and the off switch", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "gate", "feat/gate");
	fs.writeFileSync(repo.lockPath, lockJson());
	const handlers = {};
	gitLifecycleExtension({ exec: fakeExec(), lockTimeoutMs: 30, lockPollMs: 5, pidAlive: allAlive, now: () => NOW, processStartTime: () => null })({
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	});
	const ctx = { cwd: wt, sessionManager: { getSessionId: () => "S-87" }, ui: { setStatus: () => {} } };
	await handlers.session_start[0]({ reason: "startup" }, ctx);
	const res = await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx);
	assert.equal(res?.block, true, JSON.stringify(res));
	for (const part of ["owner-start-unknown", "start time could not be read", repo.lockPath, "XIEGENT_GIT_LIFECYCLE=off"])
		assert.ok(String(res.reason).includes(part), `missing ${part}: ${res.reason}`);
	fs.unlinkSync(repo.lockPath);
});

test("#8 lead gate: held tool_calls reuse the owner's start time for a minute, then read it again and free a reused pid's lock", async () => {
	for (const [label, first] of [["unreadable", null], ["a live owner", CREATED - 60_000]]) {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, "reuse", `feat/reuse${++seq}`);
		fs.writeFileSync(repo.lockPath, lockJson());
		let clock = NOW;
		let value = first;
		const read = reader(() => value);
		const handlers = {};
		gitLifecycleExtension({ exec: fakeExec(), lockTimeoutMs: 0, pidAlive: allAlive, now: () => clock, processStartTime: read })({
			on: (name, handler) => ((handlers[name] ??= []).push(handler), () => {}),
		});
		const ctx = { cwd: wt, sessionManager: { getSessionId: () => `S-8-${label}` }, ui: { setStatus: () => {} } };
		await handlers.session_start[0]({ reason: "startup" }, ctx);
		const call = () => handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx);
		for (let i = 0; i < 3; i++) assert.equal((await call())?.block, true, label);
		assert.deepEqual(read.calls, [OWNER], `${label}: one read for the session start and three held calls`);
		value = CREATED + 10 * 60_000; // the pid now belongs to a newer process
		clock += 61_000;
		assert.equal(await call(), undefined, `${label}: read again after a minute, reclaimed`);
		assert.deepEqual(read.calls, [OWNER, OWNER], label);
	}
});

test("#87 start-time parsers: /proc/<pid>/stat with spaces and parens in comm, and ps lstart in the C locale", () => {
	const tail = Array.from({ length: 30 }, (_, i) => String(i + 3)); // fields 3..32
	tail[0] = "S";
	tail[19] = "123456"; // field 22
	assert.equal(parseProcStatStartTicks(`42 (my (odd) name) ${tail.join(" ")}`), 123456);
	assert.equal(parseProcStatStartTicks(`42 (x) S 1 2`), null, "too few fields");
	assert.equal(parseProcStatStartTicks("garbage"), null);
	tail[19] = "-5";
	assert.equal(parseProcStatStartTicks(`42 (x) ${tail.join(" ")}`), null);

	assert.equal(parsePsLstart("Tue Dec  1 10:00:00 2026\n"), new Date(2026, 11, 1, 10, 0, 0).getTime());
	assert.equal(parsePsLstart("Mon Nov 30 23:59:59 2026"), new Date(2026, 10, 30, 23, 59, 59).getTime());
	for (const bad of ["", "\n", "Tue Foo  1 10:00:00 2026", "1 Dec 2026", "Tue Dec  1 10:00 2026"]) assert.equal(parsePsLstart(bad), null, bad);
});

test("#87 readProcessStartTime: a pid that is not a positive safe integer returns null without asking the OS", async () => {
	for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "12; whoami"]) {
		const t0 = Date.now();
		assert.equal(await readProcessStartTime(pid), null, String(pid));
		assert.ok(Date.now() - t0 < 200, `${pid} returned at once`);
	}
});

function spawnSleeper() {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
	const exited = new Promise((r) => child.once("exit", r));
	return { child, stop: async () => { child.kill(); await exited; } };
}

test("#87 real OS: this process and a child spawned later have start times before now, the child's after ours", async () => {
	const t0 = Date.now();
	const self = await readProcessStartTime(process.pid);
	const selfMs = Date.now() - t0;
	assert.equal(typeof self, "number", "this process's start time is readable");
	const now0 = Date.now();
	assert.ok(self < now0, `self ${self} < now ${now0}`);
	assert.ok(self > now0 - process.uptime() * 1000 - 5_000, `self ${self} within uptime ${process.uptime()}s`);

	await new Promise((r) => setTimeout(r, 1100)); // past whole-second rounding of ps
	const { child, stop } = spawnSleeper();
	try {
		const t1 = Date.now();
		const kid = await readProcessStartTime(child.pid);
		const kidMs = Date.now() - t1;
		assert.equal(typeof kid, "number", "the child's start time is readable");
		assert.ok(kid < Date.now(), "child started before now");
		assert.ok(kid > self, `child ${kid} started after parent ${self}`);
		console.log(`# ${process.platform} start times: self ${new Date(self).toISOString()} (${selfMs} ms), child ${new Date(kid).toISOString()} (${kidMs} ms), child - self = ${kid - self} ms`);
	} finally {
		await stop();
	}
	assert.equal(await readProcessStartTime(child.pid), null, "an exited child has no start time");
});

test("#87 real OS, no seams: a lock naming a live process that started after createdAt is reclaimed; its real owner's lock holds", async () => {
	resetShared();
	const repo = makeRepo();
	const { child, stop } = spawnSleeper();
	try {
		// The lock was written 10 minutes before this child existed: the child got a reused pid.
		const reused = lockJson({ pid: child.pid, createdAt: Date.now() - STALE_LOCK_MIN_AGE_MS - 5 * 60_000 });
		fs.writeFileSync(repo.lockPath, reused);
		const res = await writeSessionLease({
			cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: [], sessionToken: "real-reused", lockTimeoutMs: 100, lockPollMs: 5,
		});
		assert.deepEqual(res, { ok: true }, "the OS says the child started after the lock: reclaimed");
		assert.equal(fs.existsSync(repo.lockPath), false);

		// The same live child as the lock's real owner: it existed before createdAt, so it holds,
		// however old the lock is by the clock.
		await new Promise((r) => setTimeout(r, 1100));
		const createdAt = Date.now();
		const owned = lockJson({ pid: child.pid, createdAt });
		fs.writeFileSync(repo.lockPath, owned);
		const held = await writeSessionLease({
			cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: [], sessionToken: "real-owner", lockTimeoutMs: 100, lockPollMs: 5,
			now: () => createdAt + 24 * 60 * 60_000,
		});
		assert.equal(held.ok, false);
		assert.equal(held.reason, "lifecycle-lock-busy");
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), owned);
		fs.unlinkSync(repo.lockPath);
	} finally {
		await stop();
	}
	assert.deepEqual(leftovers(repo), []);
});
