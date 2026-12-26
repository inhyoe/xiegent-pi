// #83: a non-owner reclaims a lifecycle lock left behind by a dead owner, but only when the
// record is readable, its owner pid is confirmed dead, and its createdAt is older than
// STALE_LOCK_MIN_AGE_MS. Every other lock (live pid, young, garbled, odd fields) is still held,
// a lock replaced between the read and the rename is put back, and a reaper killed without its
// exit handler (child.kill()) stops holding the repository once the reclaim conditions hold.
// Real temp git repositories; seams are arguments (now, pidAlive, fsOps, env), never env vars.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { pathToFileURL } from "node:url";
import {
	RECLAIM_GATE_MAX_AGE_MS,
	STALE_LOCK_MIN_AGE_MS,
	acquireLifecycleLock,
	defaultExecRunner,
	getGitLifecycleState,
	runSafeReaper,
	writeSessionLease,
} from "../extensions/shared/git-lifecycle.ts";
import { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { createWorktree } from "../extensions/xiegent-task/worktree.ts";
import { tmpDir } from "./tmp.mjs";
import { ageWorktrees } from "./worktree-idle.mjs";

const tmp = tmpDir("xg-git-lifecycle-stale-");
let seq = 0;
const HANDOFF = Symbol.for("xiegent.task.handoff");
const NOW = 1_800_000_000_000;
const DEAD = 424242;
const deadOnly = (pid) => pid !== DEAD;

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
	git(root, "config", "user.email", "t@example.com");
	git(root, "config", "user.name", "t");
	git(root, "config", "commit.gpgsign", "false");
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

function lockJson(fields) {
	return JSON.stringify({ v: 1, pid: DEAD, token: "dead-owner", role: "reaper", createdAt: 1, ...fields });
}

/** Lock-family leftovers (taken `.stale.` files, staging `.tmp` files) next to the lock. */
function leftovers(repo) {
	return fs.readdirSync(repo.common).filter((n) => n.startsWith("xiegent-lifecycle.lock."));
}

function wire(opts) {
	const handlers = {};
	gitLifecycleExtension(opts)({
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	});
	return handlers;
}

function makeCtx(cwd, sessionId) {
	return { cwd, sessionManager: { getSessionId: () => sessionId }, ui: { setStatus: () => {} } };
}

test("#83 reaper: a dead owner's lock older than 5 minutes is reclaimed and the pass reaps", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "reclaim", "feat/reclaim");
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	fs.writeFileSync(repo.lockPath, lockJson({ createdAt: 1 }));
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([repo.baseSha]), pidAlive: deadOnly });
	assert.equal(report.reapedWorktrees.length, 1, JSON.stringify(report));
	assert.equal(fs.existsSync(wt), false);
	assert.equal(fs.existsSync(repo.lockPath), false, "the reclaimed lock and our own lock are both gone");
	assert.deepEqual(leftovers(repo), [], "no taken .stale. file or staging file is left behind");
	assert.ok(!report.skipped.some((s) => /lifecycle-lock|lifecycle-locked/.test(s.reason)), JSON.stringify(report.skipped));
});

test("#83 reaper: a dead owner's lock created 1 minute ago is held (stale-lifecycle-lock), file untouched", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "young", "feat/young");
	const young = lockJson({ createdAt: NOW - 60_000 });
	fs.writeFileSync(repo.lockPath, young);
	const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([repo.baseSha]), pidAlive: deadOnly, now: () => NOW });
	assert.deepEqual(report.reapedWorktrees, []);
	assert.ok(report.skipped.some((s) => s.reason === "stale-lifecycle-lock"), JSON.stringify(report.skipped));
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), young);
	assert.equal(fs.existsSync(wt), true);
	assert.deepEqual(leftovers(repo), []);
});

test("#83 reaper: a live owner's old lock and a garbled lock are held, files untouched", async () => {
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "held", "feat/held");
	// A real live owner: this process wrote the lock after it started, and the lock is a day old
	// by the injected clock. The OS start time (no seam) shows the pid was not reused (#87).
	const createdAt = Date.now();
	const alive = lockJson({ pid: process.pid, createdAt });
	fs.writeFileSync(repo.lockPath, alive);
	let report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([repo.baseSha]), now: () => createdAt + 24 * 60 * 60_000 });
	assert.ok(report.skipped.some((s) => s.reason === "lifecycle-locked"), JSON.stringify(report.skipped));
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), alive, "a live owner's lock is never reclaimed, however old");

	const garbled = lockJson({ createdAt: 1 }).slice(0, -5);
	fs.writeFileSync(repo.lockPath, garbled);
	report = await runSafeReaper({ cwd: repo.root, exec: fakeExec([repo.baseSha]), pidAlive: () => false });
	assert.ok(report.skipped.some((s) => s.reason === "lifecycle-locked"), JSON.stringify(report.skipped));
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), garbled, "an unreadable record is never reclaimed");
	assert.equal(fs.existsSync(wt), true);
	assert.deepEqual(leftovers(repo), []);
});

test("#83 activation: the 5-minute boundary, odd createdAt and pid values hold; only a valid old dead record is reclaimed", async () => {
	resetShared();
	const repo = makeRepo();
	const held = [
		["age exactly 5 minutes", { createdAt: NOW - STALE_LOCK_MIN_AGE_MS }],
		["createdAt 1 minute ago", { createdAt: NOW - 60_000 }],
		["createdAt negative", { createdAt: -5 }],
		["createdAt zero", { createdAt: 0 }],
		["createdAt not a number", { createdAt: "1" }],
		["createdAt missing", { createdAt: undefined }],
		["pid 0", { pid: 0 }],
		["pid negative", { pid: -5 }],
		["pid not an integer", { pid: 4242.5 }],
		["pid not a number", { pid: "424242" }],
	];
	for (const [label, fields] of held) {
		const body = lockJson(fields);
		fs.writeFileSync(repo.lockPath, body);
		const res = await writeSessionLease({
			cwd: repo.root, paths: [repo.root], branches: [], sessionToken: `b${++seq}`,
			lockTimeoutMs: 20, lockPollMs: 5, pidAlive: () => false, now: () => NOW,
		});
		assert.equal(res.ok, false, `${label}: must hold, got ${JSON.stringify(res)}`);
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body, `${label}: lock file untouched`);
		assert.deepEqual(leftovers(repo), [], `${label}: nothing taken`);
	}
	fs.writeFileSync(repo.lockPath, lockJson({ createdAt: NOW - STALE_LOCK_MIN_AGE_MS - 1 }));
	const ok = await writeSessionLease({
		cwd: repo.root, paths: [repo.root], branches: [], sessionToken: "bok",
		lockTimeoutMs: 20, lockPollMs: 5, pidAlive: () => false, now: () => NOW,
	});
	assert.deepEqual(ok, { ok: true }, "one millisecond past 5 minutes is reclaimed");
	assert.equal(fs.existsSync(repo.lockPath), false);
	assert.deepEqual(leftovers(repo), []);
});

test("a dead owner's lock of this platform and host with no mutating git running is reclaimed at once, whatever its age or createdAt; a marked, foreign or older-format one waits 5 minutes", async () => {
	resetShared();
	const repo = makeRepo();
	const lease = (_label) => writeSessionLease({
		cwd: repo.root, paths: [repo.root], branches: [], sessionToken: `m${++seq}`,
		lockTimeoutMs: 0, pidAlive: () => false, now: () => NOW,
	});
	const here = { platform: process.platform, hostname: os.hostname() };
	for (const [label, fields] of [
		["young", { createdAt: NOW - 1_000, mutating: false, ...here }],
		["clock stepped back", { createdAt: NOW + 3_600_000, mutating: false, ...here }],
	]) {
		fs.writeFileSync(repo.lockPath, lockJson(fields));
		assert.deepEqual(await lease(label), { ok: true }, `${label}: reclaimed at once`);
		assert.equal(fs.existsSync(repo.lockPath), false, label);
	}
	for (const [label, fields] of [
		["marked while a git child runs", { createdAt: NOW - 1_000, mutating: true, ...here }],
		["older format without the mark", { createdAt: NOW - 1_000 }],
		// A pid from WSL seen from Windows (or the other way), or from another host on a shared disk, names another process.
		["another platform", { createdAt: NOW - 1_000, mutating: false, ...here, platform: process.platform === "win32" ? "linux" : "win32" }],
		["another host", { createdAt: NOW - 1_000, mutating: false, ...here, hostname: `${os.hostname()}-other` }],
		["unmarked without platform and host", { createdAt: NOW - 1_000, mutating: false }],
	]) {
		const body = lockJson(fields);
		fs.writeFileSync(repo.lockPath, body);
		const res = await lease(label);
		assert.equal(res.ok, false, `${label}: ${JSON.stringify(res)}`);
		assert.equal(res.staleDetail, "too-young", label);
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body, `${label}: lock file untouched`);
	}
	// A marked lock whose createdAt is ahead of the clock is judged by the file's mtime: one moved
	// ahead with the clock is brought to now and held, one 5 minutes old is reclaimed.
	const ahead = lockJson({ createdAt: NOW + 3_600_000, mutating: true });
	fs.writeFileSync(repo.lockPath, ahead);
	fs.utimesSync(repo.lockPath, new Date(NOW + 3_600_000), new Date(NOW + 3_600_000));
	assert.equal((await lease("ahead")).ok, false, "mtime ahead: held");
	assert.equal(fs.statSync(repo.lockPath).mtimeMs, NOW, "mtime brought to now");
	fs.utimesSync(repo.lockPath, new Date(NOW - 60_000), new Date(NOW - 60_000));
	assert.equal((await lease("mtime young")).ok, false, "mtime 1 minute old: held");
	fs.utimesSync(repo.lockPath, new Date(NOW - STALE_LOCK_MIN_AGE_MS - 1), new Date(NOW - STALE_LOCK_MIN_AGE_MS - 1));
	assert.deepEqual(await lease("mtime old"), { ok: true }, "mtime past 5 minutes: reclaimed");
	assert.deepEqual(leftovers(repo), []);
});

/**
 * fsOps for session B that runs `before` and `after` once, around the moment B first removes
 * the lock from its name (a rename away or an unlink). That is the window the #83 review
 * found: what other sessions do there must never be undone or overlapped by B.
 */
function atLockRemoval(repo, { before, after }) {
	let fired = 0;
	const wrap = (isTarget, op) => (...args) => {
		const first = fired === 0 && isTarget(...args);
		if (first) fired = 1;
		if (first) before?.();
		const out = op(...args);
		if (first) after?.();
		return out;
	};
	return {
		fsOps: {
			renameSync: wrap((from) => from === repo.lockPath, fs.renameSync),
			unlinkSync: wrap((p) => p === repo.lockPath, fs.unlinkSync),
		},
		fired: () => fired,
	};
}

const acquireAs = (repo, role = "activate") => acquireLifecycleLock({ commonGitDir: repo.common, role, now: () => NOW, pidAlive: deadOnly });

test("#83 review T3-A (2 sessions): a lock another session took and released while we reclaimed is never resurrected", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson({ token: "dead-old", createdAt: 1 }));
	let a;
	const seam = atLockRemoval(repo, {
		before: () => {
			a = acquireAs(repo); // session A tries the same reclaim + acquire while B removes the dead lock
		},
		after: () => a?.release(), // A finishes its short critical section and releases
	});
	const resB = await writeSessionLease({
		cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: [], sessionToken: "B-resurrect",
		lockTimeoutMs: 200, lockPollMs: 5, pidAlive: deadOnly, fsOps: seam.fsOps, now: () => NOW,
	});
	assert.equal(seam.fired(), 1, "B reached the removal of the dead lock");
	const left = fs.existsSync(repo.lockPath) ? fs.readFileSync(repo.lockPath, "utf8") : "";
	assert.equal(left, "", `no lock may remain once every holder released (B: ${JSON.stringify(resB)})`);
	assert.deepEqual(leftovers(repo), []);
	const later = acquireAs(repo);
	assert.ok(later, "the lock is free for the next session");
	later.release();
});

test("#83 review T3-D (3 sessions): a reclaim never lets two sessions hold the lock at once", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson({ token: "dead-old", createdAt: 1 }));
	let a;
	let c;
	const seam = atLockRemoval(repo, {
		before: () => {
			a = acquireAs(repo, "reaper"); // A reclaims and holds, mid-B
		},
		after: () => {
			c = acquireAs(repo, "reaper"); // C arrives in whatever window B leaves
		},
	});
	const resB = await writeSessionLease({
		cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: [], sessionToken: "B-3way",
		lockTimeoutMs: 60, lockPollMs: 5, pidAlive: deadOnly, fsOps: seam.fsOps, now: () => NOW,
	});
	assert.equal(seam.fired(), 1);
	assert.ok(!(a && c), `A and C both hold the lock: A=${a?.token} C=${c?.token}`);
	const holder = a ?? c;
	if (holder) {
		assert.equal(resB.ok, false, "B cannot hold it while A or C does");
		assert.equal(JSON.parse(fs.readFileSync(repo.lockPath, "utf8")).token, holder.token, "the single holder's lock is the one on disk");
		holder.release();
	}
	assert.equal(fs.existsSync(repo.lockPath), false);
	assert.deepEqual(leftovers(repo), []);
});

test("#83 race: a lock reclaimed and re-taken by another session after our read is left to its holder", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson({ token: "dead-old", createdAt: 1 }));
	let a;
	let fired = 0;
	const hook = () => {
		if (fired++ === 0) a = acquireAs(repo); // A reclaims and re-acquires between B's read and B's gate
	};
	const fsOps = {
		linkSync: (from, to) => {
			if (String(to).includes(".reclaim.")) hook();
			return fs.linkSync(from, to);
		},
		renameSync: (from, to) => {
			if (from === repo.lockPath) hook();
			return fs.renameSync(from, to);
		},
	};
	const res = await writeSessionLease({
		cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: [], sessionToken: "race1",
		lockTimeoutMs: 40, lockPollMs: 5, pidAlive: deadOnly, fsOps, now: () => NOW,
	});
	assert.equal(fired >= 1, true);
	assert.ok(a, "A won the reclaim");
	assert.equal(res.ok, false, JSON.stringify(res));
	assert.equal(res.reason, "lifecycle-lock-busy", "A's live lock is busy, not stale");
	assert.equal(JSON.parse(fs.readFileSync(repo.lockPath, "utf8")).token, a.token, "A's lock is untouched");
	a.release();
	assert.equal(fs.existsSync(repo.lockPath), false);
	assert.deepEqual(leftovers(repo), []);
});

test("#83 reclaim gate: a dead or over-a-minute-old gate is cleared, a fresh live or unreadable gate holds, odd tokens hold", async () => {
	resetShared();
	const repo = makeRepo();
	const gateOf = (token) => `${repo.lockPath}.reclaim.${token}`;
	const attempt = () => acquireAs(repo);
	const gateJson = (fields) => JSON.stringify({ v: 1, pid: process.pid, token: "gate-tok", role: "reclaim", createdAt: NOW, ...fields });

	// A reclaimer that died holding the gate does not block the reclaim forever.
	fs.writeFileSync(repo.lockPath, lockJson({ token: "t-deadgate" }));
	fs.writeFileSync(gateOf("t-deadgate"), gateJson({ pid: DEAD, createdAt: NOW }));
	let h = attempt();
	assert.ok(h, "dead gate cleared, lock reclaimed, acquired");
	h.release();
	assert.deepEqual(leftovers(repo), []);

	// A live pid that has held the gate for over RECLAIM_GATE_MAX_AGE_MS (a reused pid) does not either.
	fs.writeFileSync(repo.lockPath, lockJson({ token: "t-oldgate" }));
	fs.writeFileSync(gateOf("t-oldgate"), gateJson({ createdAt: NOW - RECLAIM_GATE_MAX_AGE_MS - 1 }));
	h = attempt();
	assert.ok(h, "old gate cleared");
	h.release();
	assert.deepEqual(leftovers(repo), []);

	// A fresh gate of a live session means that session is reclaiming right now: hold, touch nothing.
	const freshLock = lockJson({ token: "t-livegate" });
	const freshGate = gateJson({ createdAt: NOW - RECLAIM_GATE_MAX_AGE_MS });
	fs.writeFileSync(repo.lockPath, freshLock);
	fs.writeFileSync(gateOf("t-livegate"), freshGate);
	assert.equal(attempt(), undefined);
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), freshLock);
	assert.equal(fs.readFileSync(gateOf("t-livegate"), "utf8"), freshGate);
	fs.unlinkSync(gateOf("t-livegate"));

	// An unreadable gate holds too.
	fs.writeFileSync(gateOf("t-livegate"), "{");
	assert.equal(attempt(), undefined);
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), freshLock);
	fs.unlinkSync(gateOf("t-livegate"));
	fs.unlinkSync(repo.lockPath);

	// A token that cannot be part of a file name is never used to build a gate path.
	for (const token of ["../escape", "a/b", "x".repeat(65), "sp ace"]) {
		const body = lockJson({ token });
		fs.writeFileSync(repo.lockPath, body);
		assert.equal(attempt(), undefined, `token ${token} holds`);
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body);
		assert.deepEqual(leftovers(repo), []);
	}
	fs.unlinkSync(repo.lockPath);
});

test("#5: where links are unsupported, a lock whose write fails leaves no 0-byte file, and somebody else's lock is not touched", () => {
	const repo = makeRepo();
	const linkSync = () => { throw Object.assign(new Error("no links"), { code: "ENOSYS" }); };
	const acquire = (fsOps) => acquireLifecycleLock({ commonGitDir: repo.common, role: "activate", now: () => NOW, pidAlive: () => true, fsOps: { linkSync, ...fsOps } });
	for (const [label, partial] of [["nothing written", ""], ["cut short", '{"v":1,"pi']]) {
		const writeFileSync = (p, data, ...rest) => {
			if (typeof p !== "number") return fs.writeFileSync(p, data, ...rest);
			fs.writeSync(p, partial);
			throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
		};
		assert.equal(acquire({ writeFileSync }), undefined, label);
		assert.equal(fs.existsSync(repo.lockPath), false, `${label}: the next session is not held by our leftover`);
		assert.deepEqual(leftovers(repo), [], label);
	}
	const other = lockJson({ pid: process.pid, token: "other", createdAt: NOW });
	fs.writeFileSync(repo.lockPath, other);
	assert.equal(acquire({}), undefined);
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), other, "an existing lock stays");
	fs.unlinkSync(repo.lockPath);
	const handle = acquire({});
	assert.ok(handle, "the fallback still takes a free lock");
	handle.release();
	assert.equal(fs.existsSync(repo.lockPath), false);
});

test("#5: an old dead lock held by its reclaim gate or an odd token is reported as reclaim-held, a young one as too-young", async () => {
	resetShared();
	const repo = makeRepo();
	const lease = () => writeSessionLease({ cwd: repo.root, paths: [repo.root], branches: [], sessionToken: `g${++seq}`, lockTimeoutMs: 0, pidAlive: deadOnly, now: () => NOW });
	const gate = `${repo.lockPath}.reclaim.t-gate`;
	fs.writeFileSync(gate, JSON.stringify({ v: 1, pid: process.pid, token: "gate-tok", role: "reclaim", createdAt: NOW }));
	for (const [want, fields] of [
		["reclaim-held", { token: "t-gate" }],
		["reclaim-held", { token: "odd token" }],
		["too-young", { token: "t-gate", createdAt: NOW - 60_000 }],
	]) {
		const body = lockJson(fields);
		fs.writeFileSync(repo.lockPath, body);
		const res = await lease();
		assert.equal(res.reason, "stale-lifecycle-lock", JSON.stringify(res));
		assert.equal(res.staleDetail, want, JSON.stringify(fields));
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body, "the lock is kept");
	}
	assert.ok(fs.existsSync(gate), "the live gate is kept");
	fs.unlinkSync(gate);
	fs.unlinkSync(repo.lockPath);
});

test("#4: a gate that vanished between the failed publication and the re-read earns one more try", () => {
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson({ token: "t-vanish" }));
	let refused = 0;
	const linkSync = (from, to) => {
		if (String(to).includes(".reclaim.") && refused++ === 0) throw Object.assign(new Error("exists"), { code: "EEXIST" });
		return fs.linkSync(from, to);
	};
	const handle = acquireLifecycleLock({ commonGitDir: repo.common, role: "activate", now: () => NOW, pidAlive: deadOnly, fsOps: { linkSync } });
	assert.ok(handle, "reclaimed on the second publication");
	assert.equal(refused, 2);
	handle.release();
	assert.deepEqual(leftovers(repo), []);
});

test("#4: a dead lock that passes 5 minutes during the lease wait is reclaimed by that same wait", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson({ createdAt: NOW - STALE_LOCK_MIN_AGE_MS }));
	let polls = 0;
	const res = await writeSessionLease({
		cwd: repo.root, paths: [repo.root], branches: [], sessionToken: "turn5", lockTimeoutMs: 10_000, lockPollMs: 2,
		pidAlive: () => { polls++; return false; }, now: () => NOW + (polls > 3 ? 1 : 0),
	});
	assert.deepEqual(res, { ok: true });
	assert.ok(polls > 3, "it was held at first");
	assert.equal(fs.existsSync(repo.lockPath), false);
});

test("#4: a lock marked late in a long pass holds for its full 5 minutes after the owner dies", () => {
	const repo = makeRepo();
	let now = NOW;
	const acquire = (pidAlive) => acquireLifecycleLock({ commonGitDir: repo.common, role: "activate", now: () => now, pidAlive });
	const owner = acquire(() => true);
	now += STALE_LOCK_MIN_AGE_MS * 3;
	assert.equal(owner.markMutating(true), true);
	now += STALE_LOCK_MIN_AGE_MS;
	assert.equal(acquire(() => false), undefined, "its git child may still run");
	now += 1;
	const next = acquire(() => false);
	assert.ok(next, "reclaimed after the 5 minutes");
	next.release();
	owner.release();
	assert.deepEqual(leftovers(repo), []);
});

test("#4: a pid used again seconds after a late mark is still told apart, once the mark is 5 minutes old", () => {
	const repo = makeRepo();
	let now = NOW;
	const acquire = (processStartTime) => acquireLifecycleLock({ commonGitDir: repo.common, role: "activate", now: () => now, pidAlive: () => true, processStartTime });
	const owner = acquire();
	now += 60_000;
	assert.equal(owner.markMutating(true), true);
	const reusedAt = now + 3_000; // the owner was killed after the mark, and another process got its pid
	now += STALE_LOCK_MIN_AGE_MS;
	assert.equal(acquire(() => reusedAt), undefined, "its git child may still run");
	now += 1;
	assert.equal(acquire(() => NOW - 1_000), undefined, "the real owner started before it took the lock");
	const next = acquire(() => reusedAt);
	assert.ok(next, "reclaimed: the process that has the pid now started after the lock was taken");
	next.release();
	owner.release();
	assert.deepEqual(leftovers(repo), []);
});

test("#4: an odd markedAt counts as none, and one ahead of the clock holds a gone owner's lock for 5 minutes from the first look", () => {
	const repo = makeRepo();
	const createdAt = NOW - 10 * 60_000;
	const reusedAt = NOW - 2 * 60_000;
	let now = NOW;
	const acquire = (alive, started) => acquireLifecycleLock({ commonGitDir: repo.common, role: "activate", now: () => now, pidAlive: () => alive, processStartTime: () => started });
	for (const [owner, alive] of [["dead pid", false], ["reused pid", true]]) {
		now = NOW;
		for (const markedAt of [undefined, null, 0, -1, String(NOW)]) {
			fs.writeFileSync(repo.lockPath, lockJson({ createdAt, mutating: true, markedAt }));
			const handle = acquire(alive, reusedAt);
			assert.ok(handle, `${owner}, markedAt ${JSON.stringify(markedAt)}: the age counts from createdAt`);
			handle.release();
		}
		// The clock was a day ahead at the mark, and stepped back.
		const ahead = NOW + 24 * 60 * 60_000;
		fs.writeFileSync(repo.lockPath, lockJson({ createdAt, mutating: true, markedAt: ahead }));
		fs.utimesSync(repo.lockPath, new Date(ahead), new Date(ahead));
		assert.equal(acquire(alive, reusedAt), undefined, `${owner}: its git child may still run`);
		now += STALE_LOCK_MIN_AGE_MS;
		assert.equal(acquire(alive, reusedAt), undefined, `${owner}: 5 minutes, not more`);
		now += 1;
		if (alive) assert.equal(acquire(alive, createdAt - 1_000), undefined, "the real owner started before it took the lock");
		const next = acquire(alive, reusedAt);
		assert.ok(next, `${owner}: reclaimed, not held until the clock reaches the mark`);
		next.release();
	}
	assert.deepEqual(leftovers(repo), []);
});

test("#4 reaper: a dead lock with an odd createdAt and a lock with an odd pid hold the pass, files untouched", async () => {
	resetShared();
	const repo = makeRepo();
	for (const [reason, fields] of [["stale-lifecycle-lock", { createdAt: 0 }], ["lifecycle-locked", { pid: 0 }]]) {
		const body = lockJson(fields);
		fs.writeFileSync(repo.lockPath, body);
		const report = await runSafeReaper({ cwd: repo.root, exec: fakeExec(), pidAlive: deadOnly, now: () => NOW });
		assert.deepEqual(report.skipped.map((s) => s.reason), [reason], JSON.stringify(report));
		assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body);
	}
	fs.unlinkSync(repo.lockPath);
});

test("#4 createWorktree: XIEGENT_GIT_LIFECYCLE=off creates past a held lock and leaves it alone", async () => {
	resetShared();
	const repo = makeRepo();
	const body = lockJson({ createdAt: NOW - 60_000 });
	fs.writeFileSync(repo.lockPath, body);
	const saved = process.env.XIEGENT_GIT_LIFECYCLE;
	process.env.XIEGENT_GIT_LIFECYCLE = "off";
	try {
		const res = await createWorktree({ cwd: repo.root, taskId: "off4", lockTimeoutMs: 30, lockPollMs: 5, pidAlive: deadOnly, now: () => NOW });
		assert.equal(res.ok, true, JSON.stringify(res));
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_GIT_LIFECYCLE;
		else process.env.XIEGENT_GIT_LIFECYCLE = saved;
	}
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), body);
	fs.unlinkSync(repo.lockPath);
});

test("#83 XIEGENT_GIT_LIFECYCLE=off (env argument): the lease is published and confirmed without touching or waiting on a held lock", async () => {
	resetShared();
	const repo = makeRepo();
	const alive = lockJson({ pid: process.pid, token: "alive", createdAt: NOW });
	fs.writeFileSync(repo.lockPath, alive);
	// Every lock-family operation is counted: off must not enter the wait loop at all.
	const lockOps = [];
	const isLockFamily = (p) => path.basename(String(p)).startsWith("xiegent-lifecycle.lock");
	const fsOps = {
		readFileSync: (p, ...rest) => {
			if (isLockFamily(p)) lockOps.push(`read ${path.basename(String(p))}`);
			return fs.readFileSync(p, ...rest);
		},
		linkSync: (from, to) => {
			if (isLockFamily(to)) lockOps.push(`link ${path.basename(String(to))}`);
			return fs.linkSync(from, to);
		},
		writeFileSync: (p, ...rest) => {
			if (typeof p === "string" && isLockFamily(p)) lockOps.push(`write ${path.basename(p)}`);
			return fs.writeFileSync(p, ...rest);
		},
	};
	const res = await writeSessionLease({
		cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: ["main"], sessionToken: "off1",
		lockTimeoutMs: 60_000, fsOps, env: { XIEGENT_GIT_LIFECYCLE: "off" },
	});
	assert.deepEqual(res, { ok: true });
	assert.deepEqual(lockOps, [], "off never reads, stages or publishes the lifecycle lock");
	assert.equal(fs.readFileSync(repo.lockPath, "utf8"), alive, "off never touches the lock");
	assert.equal(fs.existsSync(path.join(repo.common, "xiegent-leases", `${process.pid}-off1.json`)), true, "the lease still protects the paths");
	const gone = await writeSessionLease({
		cwd: repo.root, commonGitDir: repo.common, paths: [path.join(repo.root, "nope")], branches: [], mustExistPaths: [path.join(repo.root, "nope")],
		sessionToken: "off2", env: { XIEGENT_GIT_LIFECYCLE: "off" },
	});
	assert.equal(gone.ok, false);
	assert.equal(gone.reason, "worktree-reaped", "off keeps the reaped-worktree check");
	const on = await writeSessionLease({
		cwd: repo.root, commonGitDir: repo.common, paths: [repo.root], branches: [], sessionToken: "off3", lockTimeoutMs: 20, env: { XIEGENT_GIT_LIFECYCLE: "on" },
	});
	assert.equal(on.ok, false, "any other value keeps the lock barrier");
	fs.unlinkSync(repo.lockPath);
});

test("#83 createWorktree: a young dead lock refuses with the lock path, reclaim conditions and the off switch; an old one is reclaimed", async () => {
	resetShared();
	const repo = makeRepo();
	fs.writeFileSync(repo.lockPath, lockJson({ createdAt: NOW - 60_000 }));
	const held = await createWorktree({ cwd: repo.root, taskId: "young83", lockTimeoutMs: 30, lockPollMs: 5, pidAlive: deadOnly, now: () => NOW });
	assert.equal(held.ok, false);
	for (const part of ["stale-lifecycle-lock", repo.lockPath, "owner pid dead", "5 minutes", "XIEGENT_GIT_LIFECYCLE=off"])
		assert.ok(held.error.includes(part), `missing ${part}: ${held.error}`);

	fs.writeFileSync(repo.lockPath, lockJson({ createdAt: NOW - STALE_LOCK_MIN_AGE_MS - 60_000 }));
	const ok = await createWorktree({ cwd: repo.root, taskId: "old83", lockTimeoutMs: 30, lockPollMs: 5, pidAlive: deadOnly, now: () => NOW });
	assert.equal(ok.ok, true, JSON.stringify(ok));
	assert.deepEqual(leftovers(repo), []);

	// The second lease (after `git worktree add`) is refused with the same guidance.
	let leaseWrites = 0;
	const renameSync = (from, to) => {
		const out = fs.renameSync(from, to);
		if (String(to).includes("xiegent-leases") && ++leaseWrites === 2) fs.writeFileSync(repo.lockPath, lockJson({ createdAt: NOW - 60_000 }));
		return out;
	};
	const second = await createWorktree({
		cwd: repo.root, taskId: "second83", lockTimeoutMs: 30, lockPollMs: 5, pidAlive: deadOnly, now: () => NOW, fsOps: { renameSync },
	});
	assert.equal(second.ok, false, JSON.stringify(second));
	assert.ok(second.error.includes("task was NOT started"), second.error);
	for (const part of ["stale-lifecycle-lock", repo.lockPath, "owner pid dead", "XIEGENT_GIT_LIFECYCLE=off"])
		assert.ok(second.error.includes(part), `second lease refusal missing ${part}: ${second.error}`);
	fs.unlinkSync(repo.lockPath);
});

test("#83 forced kill: a reaper killed mid-pass leaves the lock; the next session holds before 5 minutes and runs tools after (real pid check)", async () => {
	const st = resetShared();
	const repo = makeRepo();
	addWt(repo, "victim", "feat/victim");
	const wtNext = addWt(repo, "next", "feat/next");
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	// Child: a real Safe Reaper pass whose `git worktree remove` never returns, so it is killed
	// inside the critical section holding the lock (no exit handler runs on child.kill()).
	const childDir = path.join(tmp, `child${++seq}`);
	fs.mkdirSync(childDir);
	const childScript = path.join(childDir, "hold-lock.mjs");
	const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "..", "extensions", "shared", "git-lifecycle.ts")).href;
	fs.writeFileSync(
		childScript,
		[
			`import { defaultExecRunner, runSafeReaper } from ${JSON.stringify(moduleUrl)};`,
			"const [repoRoot, mergedSha] = process.argv.slice(2);",
			"setInterval(() => {}, 1 << 30);",
			"const exec = async (bin, args, opts) => {",
			'  if (bin === "gh") return { code: 0, stdout: JSON.stringify([{ number: 1, headRefOid: mergedSha }]), stderr: "" };',
			'  if (args[0] === "worktree" && args[1] === "remove") { process.stdout.write("HOLDING\\n"); return new Promise(() => {}); }',
			"  return defaultExecRunner(bin, args, opts);",
			"};",
			"await runSafeReaper({ cwd: repoRoot, exec });",
			"",
		].join("\n"),
	);
	const child = spawn(process.execPath, [childScript, repo.root, repo.baseSha], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	let out = "";
	let err = "";
	child.stderr.on("data", (d) => (err += d));
	const exited = new Promise((r) => child.once("exit", r));
	try {
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`child never held the lock: ${err}`)), 60_000);
			child.stdout.on("data", (d) => {
				out += d;
				if (out.includes("HOLDING")) {
					clearTimeout(timer);
					resolve();
				}
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`child exited early (${code}): ${err}`));
			});
		});
	} finally {
		child.kill();
		await exited;
	}
	const rec = JSON.parse(fs.readFileSync(repo.lockPath, "utf8"));
	assert.equal(rec.pid, child.pid, "the killed child's lock is left behind");
	assert.equal(rec.role, "reaper");

	// No pidAlive seam from here on: the OS decides the killed pid is dead.
	const early = wire({ exec: fakeExec(), lockTimeoutMs: 60, lockPollMs: 5, now: () => rec.createdAt + 60_000 });
	const ctxEarly = makeCtx(wtNext, "S-early83");
	await early.session_start[0]({ reason: "startup" }, ctxEarly);
	const blocked = await early.tool_call[0]({ toolName: "bash", input: { command: "ls" } }, ctxEarly);
	assert.equal(blocked?.block, true, JSON.stringify(blocked));
	for (const part of ["stale-lifecycle-lock", repo.lockPath, "XIEGENT_GIT_LIFECYCLE=off"])
		assert.ok(String(blocked.reason).includes(part), `missing ${part}: ${blocked.reason}`);
	assert.equal(fs.readFileSync(repo.lockPath, "utf8").includes(rec.token), true, "a young lock is left alone");

	resetShared();
	const late = wire({ exec: fakeExec(), lockTimeoutMs: 60, lockPollMs: 5, now: () => rec.createdAt + STALE_LOCK_MIN_AGE_MS + 60_000 });
	const ctxLate = makeCtx(wtNext, "S-late83");
	await late.session_start[0]({ reason: "startup" }, ctxLate);
	await st.inFlight;
	assert.equal(st.cwdLeaseConfirmed, true, `lease confirmed after reclaim: ${st.cwdLeaseBlockReason}`);
	assert.equal(await late.tool_call[0]({ toolName: "bash", input: { command: "ls" } }, ctxLate), undefined, "tools are no longer held");
	await st.inFlight;
	assert.equal(fs.existsSync(repo.lockPath), false);
	assert.deepEqual(leftovers(repo), []);
	assert.equal(fs.existsSync(wtNext), true, "the session's own worktree is never reaped");
});

test("#83 review T3-B (real processes): 6 OS processes racing to reclaim one dead lock never overlap, resurrect it or leave files", SLOW, async () => {
	const repo = makeRepo();
	const deadPid = await (async () => {
		const p = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
		await new Promise((r) => p.once("exit", r));
		return p.pid;
	})();
	const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "..", "extensions", "shared", "git-lifecycle.ts")).href;
	const dir = path.join(tmp, `race${++seq}`);
	fs.mkdirSync(dir);
	const worker = path.join(dir, "race-worker.mjs");
	fs.writeFileSync(
		worker,
		[
			`import fs from "node:fs";`,
			`import readline from "node:readline";`,
			`import { acquireLifecycleLock } from ${JSON.stringify(moduleUrl)};`,
			"const [commonGitDir, id] = process.argv.slice(2);",
			"const spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };",
			"readline.createInterface({ input: process.stdin }).on(\"line\", (line) => {",
			"  const msg = JSON.parse(line);",
			"  while (Date.now() < msg.startAt) {}",
			"  let acquired = false;",
			"  while (!acquired && Date.now() < msg.startAt + 1500) {",
			"    const h = acquireLifecycleLock({ commonGitDir, role: \"activate\", now: () => msg.now });",
			"    if (h) {",
			"      fs.appendFileSync(msg.log, `E ${id}\\n`);",
			"      spin(1);",
			"      fs.appendFileSync(msg.log, `X ${id}\\n`);",
			"      h.release();",
			"      acquired = true;",
			"    } else spin(1);",
			"  }",
			"  process.stdout.write(JSON.stringify({ round: msg.round, id, acquired }) + \"\\n\");",
			"});",
			"",
		].join("\n"),
	);
	const WORKERS = 6;
	const ROUNDS = 250;
	const procs = [];
	for (let i = 0; i < WORKERS; i++) {
		const proc = spawn(process.execPath, [worker, repo.common, `w${i}`], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		const waiters = new Map();
		let buf = "";
		proc.stdout.on("data", (d) => {
			buf += d;
			let nl;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const msg = JSON.parse(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
				waiters.get(msg.round)?.(msg);
			}
		});
		procs.push({ proc, waiters });
	}
	const tally = { overlaps: 0, resurrected: 0, leftovers: 0, notAcquired: 0 };
	const examples = [];
	try {
		for (let round = 0; round < ROUNDS; round++) {
			const log = path.join(dir, `log${round}.txt`);
			fs.writeFileSync(log, "");
			fs.writeFileSync(repo.lockPath, JSON.stringify({ v: 1, pid: deadPid, token: `dead-${round}`, role: "reaper", createdAt: 1 }));
			const msg = JSON.stringify({ round, startAt: Date.now() + 15, now: NOW, log }) + "\n";
			const results = await Promise.all(
				procs.map(
					({ proc, waiters }) =>
						new Promise((resolve, reject) => {
							const timer = setTimeout(() => reject(new Error(`round ${round} timed out`)), 20_000);
							waiters.set(round, (r) => {
								clearTimeout(timer);
								resolve(r);
							});
							proc.stdin.write(msg);
						}),
				),
			);
			const lines = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
			let inside;
			let overlap = false;
			for (const line of lines) {
				const [kind, id] = line.split(" ");
				if (kind === "E") {
					if (inside !== undefined) overlap = true;
					inside = id;
				} else {
					if (inside !== id) overlap = true;
					inside = undefined;
				}
			}
			if (overlap) tally.overlaps++;
			if (fs.existsSync(repo.lockPath)) tally.resurrected++;
			const left = leftovers(repo);
			if (left.length) tally.leftovers++;
			tally.notAcquired += results.filter((r) => !r.acquired).length;
			if ((overlap || fs.existsSync(repo.lockPath) || left.length) && examples.length < 3) examples.push({ round, lines, left });
			for (const n of left) fs.rmSync(path.join(repo.common, n), { force: true });
			fs.rmSync(repo.lockPath, { force: true });
		}
	} finally {
		for (const { proc } of procs) proc.kill();
	}
	console.log(`[T3-B] workers=${WORKERS} rounds=${ROUNDS} ${JSON.stringify(tally)}`);
	assert.deepEqual({ overlaps: tally.overlaps, resurrected: tally.resurrected, leftovers: tally.leftovers }, { overlaps: 0, resurrected: 0, leftovers: 0 }, JSON.stringify(examples));
	assert.equal(tally.notAcquired, 0, "every process got its turn once the dead lock was reclaimed");
});
