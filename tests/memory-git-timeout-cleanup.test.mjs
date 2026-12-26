// What a memory/guard git call leaves behind when spawnSync kills it on its timeout (inhyoe/xiegent-agy#353, #355,
// inhyoe/xiegent-pi#150 items 1-2): the `.git/index.lock` a path-limited commit holds while its pre-commit hook runs,
// the hook's own children, and how long the session's event loop stays blocked. Every case drives real git in a temp
// repo under the hermetic HOME; the short timeout reaches store.ts through the spawnSync/spawn patch (its only seam), never
// through an environment variable. Every process a hook starts records its PID, and each test kills what is left.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { execGit } from "../extensions/xiegent-guard/guardrails/repo.ts";
import {
	GIT_CALL_MARKER_ENV,
	STALE_INDEX_LOCK_MS,
	clearStaleIndexLock,
	reapGitGroupPosix,
	reapTimedOutGitWin32,
	removeOwnIndexLock,
} from "../extensions/shared/git-timeout-cleanup.ts";
import {
	applyWrite,
	ensureRepo,
	git,
	mergeLegacyProjectByName,
	projectIdentity,
	readRules,
	runGitSyncText,
	settleGitTimeoutCleanups,
} from "../extensions/xiegent-memory/store.ts";
import { createCommitOverlayPath } from "../extensions/xiegent-memory/sync-push.ts";
import { tmpDir } from "./tmp.mjs";

const cjs = createRequire(import.meta.url)("node:child_process");
const WIN = process.platform === "win32";
const SHORT_MS = 1_500;
/** The "small constant" of requirement 4: event-loop block beyond the git timeout itself. */
const FREEZE_SLACK_MS = 1_500;
const NODE = process.execPath.split(path.sep).join("/");

/**
 * Runs `run` with every spawnSync("git", argv) and spawn("git", argv) (the memory write's git is asynchronous since
 * #122) that `match` accepts given `timeoutMs`; records argv and env of each git call.
 */
async function withGitSpawnPatch(match, timeoutMs, run) {
	const orig = cjs.spawnSync;
	const origSpawn = cjs.spawn;
	const calls = [];
	const patched = (fn) =>
		function (file, argv, options, ...rest) {
			if (file === "git" && Array.isArray(argv)) {
				calls.push({ argv: [...argv], env: options?.env });
				if (match(argv)) options = { ...options, timeout: timeoutMs };
			}
			return fn.call(this, file, argv, options, ...rest);
		};
	cjs.spawnSync = patched(orig);
	cjs.spawn = patched(origSpawn);
	syncBuiltinESMExports();
	try {
		return { result: await run(), calls };
	} finally {
		cjs.spawnSync = orig;
		cjs.spawn = origSpawn;
		syncBuiltinESMExports();
	}
}

const isCommit = (argv) => argv.includes("commit");

/** Shell function: the Windows PID of an MSYS process (what process.kill takes), the PID itself on POSIX. */
const WP = 'wp() { cat "/proc/$1/winpid" 2>/dev/null || echo "$1"; }';

/** A stalling hook body: records its own PID and those of a `sleep` and a `node` it starts, then waits for them. */
function stallScript(pidDir, extra = "") {
	const d = pidDir.split(path.sep).join("/");
	return [
		"#!/bin/sh",
		WP,
		`wp $$ > "${d}/sh.pid"`,
		extra,
		`"${NODE}" -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)" "${d}/node.pid" &`,
		"sleep 30 &",
		`wp $! > "${d}/sleep.pid"`,
		"wait",
		"",
	].join("\n");
}

function installHook(repo, name, body) {
	const hook = path.join(repo, ".git", "hooks", name);
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, body);
	fs.chmodSync(hook, 0o755);
	return hook;
}

function readPidEntry(dir, name) {
	try {
		const p = path.join(dir, `${name}.pid`);
		const st = fs.statSync(p);
		const n = Number(fs.readFileSync(p, "utf8").trim());
		return Number.isInteger(n) && n > 0 ? { pid: n, recordedAt: st.mtimeMs } : undefined;
	} catch {
		return undefined;
	}
}

function readPid(dir, name) {
	return readPidEntry(dir, name)?.pid;
}

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
}

async function waitFor(pred, ms) {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if (pred()) return true;
		await new Promise((r) => setTimeout(r, 50));
	}
	return pred();
}

/** Waits until every recorded PID is gone; returns the names of those still alive. */
async function survivors(dir, names = ["sh", "sleep", "node"], ms = 20_000) {
	await waitFor(() => names.every((n) => readPid(dir, n) === undefined || !alive(readPid(dir, n))), ms);
	return names.filter((n) => readPid(dir, n) !== undefined && alive(readPid(dir, n)));
}

const EXPECTED_PROC_NAMES = {
	sh: new Set(["sh", "sh.exe", "bash", "bash.exe"]),
	sleep: new Set(["sleep", "sleep.exe"]),
	node: new Set(["node", "node.exe"]),
};

/** Returns { createdAt, name } for a live PID when provable, or undefined (fail-safe: never kill an unverified PID). */
function processInfo(pid) {
	if (WIN) {
		try {
			const out = execFileSync(
				"powershell.exe",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; if($p -and $p.CreationDate){ "$([DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds())\t$($p.Name)" }`,
				],
				{ encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
			).trim();
			const [msRaw, procName] = out.split("\t");
			const createdAt = Number(msRaw);
			if (Number.isFinite(createdAt) && procName) return { createdAt, name: procName.toLowerCase() };
		} catch {
			return undefined;
		}
		return undefined;
	}
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const lp = stat.indexOf("(");
		const rp = stat.lastIndexOf(")");
		if (lp < 0 || rp < 0) return undefined;
		const comm = stat.slice(lp + 1, rp).toLowerCase();
		const fields = stat.slice(rp + 2).split(" ");
		const startTicks = Number(fields[19]);
		const btimeMatch = fs.readFileSync("/proc/stat", "utf8").match(/^btime\s+(\d+)/m);
		if (!Number.isFinite(startTicks) || !btimeMatch) return undefined;
		return { createdAt: Number(btimeMatch[1]) * 1_000 + (startTicks * 1_000) / 100, name: comm };
	} catch {
		return undefined;
	}
}

/**
 * Test cleanup: never kills on the passing path (`allGone: true`), and on a failure path verifies
 * both process identity and creation time (`startedAt <= createdAt <= recordedAt`) before signalling.
 */
function killRecorded(dir, opts = {}) {
	if (opts.allGone) return;
	if (typeof opts.startedAt !== "number" || !Number.isFinite(opts.startedAt)) return;
	for (const n of ["sh", "sleep", "node"]) {
		const entry = readPidEntry(dir, n);
		if (!entry || !alive(entry.pid)) continue;
		const info = processInfo(entry.pid);
		if (!info) continue;
		if (!EXPECTED_PROC_NAMES[n]?.has(info.name)) continue;
		if (info.createdAt < opts.startedAt - 200 || info.createdAt > entry.recordedAt + 200) continue;
		try {
			process.kill(entry.pid, "SIGKILL");
		} catch {
			/* gone */
		}
	}
}

/** Largest gap between 20 ms ticks while `run` is pending: how long the event loop was blocked. */
async function maxLoopBlock(run) {
	let last = Date.now();
	let max = 0;
	const timer = setInterval(() => {
		const now = Date.now();
		max = Math.max(max, now - last);
		last = now;
	}, 20);
	try {
		const out = await run();
		max = Math.max(max, Date.now() - last); // the block that ends the run counts too
		return { out, max };
	} finally {
		clearInterval(timer);
	}
}

const W = (text, cwd) => ({ scope: "global", target: "rules:all", action: "add", text, cwd });

test("a memory commit killed inside its pre-commit hook leaves no index.lock: the next write succeeds and the repo stays consistent (#353)", async (t) => {
	const home = tmpDir("xmem-to-home-");
	const cwd = tmpDir("xmem-to-cwd-");
	const pids = tmpDir("xmem-to-pids-");
	await applyWrite(home, W("first rule", cwd));
	const headBefore = git(home, ["rev-parse", "HEAD"]);
	const hook = installHook(home, "pre-commit", stallScript(pids));
	const testStartedAt = Date.now();
	let allGone = false;
	try {
		const t0 = Date.now();
		const { out, max } = await maxLoopBlock(() =>
			withGitSpawnPatch(isCommit, SHORT_MS, () => applyWrite(home, W("second rule", cwd)).then(() => "resolved", (e) => e)),
		);
		const err = out.result;
		// The write's git is asynchronous since #122, so this block is mostly process starts, not the timeout;
		// the next test bounds the synchronous timeout path itself.
		t.diagnostic(`timed-out write: returned after ${Date.now() - t0} ms, longest event-loop block ${max} ms (git timeout ${SHORT_MS} ms)`);
		assert.ok(err instanceof Error, "the timed-out write fails");
		assert.match(err.message, /write failed, rolled back/);
		assert.doesNotMatch(err.message, /rollback errors/, "the rollback itself ran clean");
		assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false, "no index.lock left");
		assert.equal(git(home, ["status", "--porcelain"]), "", "nothing staged or changed: file and commit agree");
		assert.equal(git(home, ["rev-parse", "HEAD"]), headBefore, "no commit was made");
		assert.doesNotMatch(readRules(home, "global", cwd), /second rule/);
		assert.deepEqual(await survivors(pids), [], "the hook's shell and every process it started are gone");
		allGone = true;
	} finally {
		fs.rmSync(hook, { force: true });
		killRecorded(pids, { startedAt: testStartedAt, allGone });
	}
	const t1 = Date.now();
	await applyWrite(home, W("third rule", cwd));
	t.diagnostic(`next write: ${Date.now() - t1} ms`);
	assert.match(readRules(home, "global", cwd), /third rule/);
	assert.equal(git(home, ["status", "--porcelain"]), "");
});

test("a timed-out memory git call blocks for its timeout plus a small constant; the cleanup it starts finishes after (#150 item 1)", async (t) => {
	const home = tmpDir("xmem-freeze-home-");
	const cwd = tmpDir("xmem-freeze-cwd-");
	const pids = tmpDir("xmem-freeze-pids-");
	await applyWrite(home, W("seed", cwd));
	fs.writeFileSync(path.join(home, "global", "extra.md"), "x\n");
	git(home, ["add", "--", "global/extra.md"]);
	const hook = installHook(home, "pre-commit", stallScript(pids));
	const testStartedAt = Date.now();
	let allGone = false;
	try {
		const t0 = Date.now();
		assert.throws(() => git(home, ["commit", "-qm", "extra", "--", "global/extra.md"], { timeoutMs: SHORT_MS }), /ETIMEDOUT/);
		const blocked = Date.now() - t0; // the call is synchronous: this is the whole freeze it causes
		await settleGitTimeoutCleanups();
		const settled = Date.now() - t0;
		t.diagnostic(`timed-out commit call: blocked ${blocked} ms (timeout ${SHORT_MS} ms); cleanup settled after ${settled} ms`);
		assert.ok(blocked <= SHORT_MS + FREEZE_SLACK_MS, `blocked ${blocked} ms > ${SHORT_MS} + ${FREEZE_SLACK_MS} ms`);
		assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false, "the call's own lock is gone once settled");
		assert.deepEqual(await survivors(pids), [], "the hook's processes are gone once settled");
		allGone = true;
	} finally {
		fs.rmSync(hook, { force: true });
		killRecorded(pids, { startedAt: testStartedAt, allGone });
	}
});

test("the guard's execGit reaps a timed-out git's grandchild without signalling the dead git PID (#355, #150 item 2)", async (t) => {
	const repo = tmpDir("xguard-to-");
	const pids = tmpDir("xguard-to-pids-");
	execFileSync("git", ["init", "-q"], { cwd: repo });
	const d = pids.split(path.sep).join("/");
	// A git alias runs through sh exactly as a hook does: sh, then a grandchild.
	const alias = `!${WP}; wp $$ > "${d}/sh.pid"; sleep 30 & wp $! > "${d}/sleep.pid"; wait`;
	const testStartedAt = Date.now();
	let allGone = false;
	try {
		const t0 = Date.now();
		const out = execGit(["-c", `alias.xgstall=${alias}`, "xgstall"], repo, { timeoutMs: SHORT_MS });
		const took = Date.now() - t0;
		t.diagnostic(`execGit returned after ${took} ms (timeout ${SHORT_MS} ms)`);
		assert.equal(out, undefined);
		assert.ok(took <= SHORT_MS + FREEZE_SLACK_MS, `execGit blocked ${took} ms`);
		assert.deepEqual(await survivors(pids, ["sh", "sleep"]), [], "the alias shell and its sleep are gone");
		allGone = true;
	} finally {
		killRecorded(pids, { startedAt: testStartedAt, allGone });
	}
});

test("memory read calls run with GIT_OPTIONAL_LOCKS=0, so a killed read leaves no lock (#353)", async () => {
	const home = tmpDir("xmem-ro-home-");
	const cwd = tmpDir("xmem-ro-cwd-");
	await applyWrite(home, W("seed", cwd));
	const { calls } = await withGitSpawnPatch(() => false, 0, async () => {
		await applyWrite(home, W("another", cwd));
		git(home, ["status", "--porcelain"]);
	});
	const READS = new Set(["rev-parse", "status", "diff", "ls-files", "cat-file", "show", "log", "ls-tree", "diff-tree"]);
	const sub = (argv) => {
		for (let i = 0; i < argv.length; i++) {
			if (argv[i] === "-c" || argv[i] === "-C") {
				i++;
				continue;
			}
			if (!argv[i].startsWith("-")) return argv[i];
		}
		return "";
	};
	const reads = calls.filter((c) => READS.has(sub(c.argv)));
	assert.ok(reads.some((c) => sub(c.argv) === "status"), "the spy saw a status read");
	for (const c of reads) assert.equal(c.env?.GIT_OPTIONAL_LOCKS, "0", c.argv.join(" "));
	const writes = calls.filter((c) => ["add", "commit"].includes(sub(c.argv)));
	assert.ok(writes.length > 0);
	for (const c of writes) assert.equal(c.env?.GIT_OPTIONAL_LOCKS, undefined, `${c.argv.join(" ")}: a write keeps its index lock`);
});

test("rule 1: a timed-out call removes only the index.lock it made, never one that existed before it or is dated outside it", () => {
	const dir = tmpDir("xlock-own-");
	const lock = path.join(dir, "index.lock");
	const now = Date.now();
	const make = (mtimeMs) => {
		fs.writeFileSync(lock, "");
		fs.utimesSync(lock, mtimeMs / 1000, mtimeMs / 1000);
	};
	make(now);
	assert.equal(removeOwnIndexLock(lock, { startedAt: now - 10, absentBefore: false, gone: true, now }), false, "existed before the call");
	assert.equal(removeOwnIndexLock(lock, { startedAt: now - 10, absentBefore: true, gone: false, now }), false, "a process of the call may be alive");
	make(now - 5_000);
	assert.equal(removeOwnIndexLock(lock, { startedAt: now, absentBefore: true, gone: true, now }), false, "mtime before the call started");
	make(now + 600_000);
	assert.equal(removeOwnIndexLock(lock, { startedAt: now, absentBefore: true, gone: true, now }), false, "mtime ahead of now (clock went back)");
	assert.ok(fs.existsSync(lock));
	make(now - 3);
	assert.equal(removeOwnIndexLock(lock, { startedAt: now, absentBefore: true, gone: true, now }), true, "Linux stamps a new file from a coarse clock, a few ms early");
	make(now);
	assert.equal(removeOwnIndexLock(lock, { startedAt: now - 10, absentBefore: true, gone: true, now }), true, "made by the call, call gone");
	assert.equal(fs.existsSync(lock), false);
});

test("rule 2: an orphan index.lock goes only when it is 60 s old and no git runs; fresh, future-dated or maybe-held locks stay", async () => {
	const dir = tmpDir("xlock-stale-");
	const lock = path.join(dir, "index.lock");
	const now = Date.now();
	const make = (mtimeMs) => {
		fs.writeFileSync(lock, "");
		fs.utimesSync(lock, mtimeMs / 1000, mtimeMs / 1000);
	};
	const noGit = async () => false;
	make(now - 5_000);
	assert.equal(await clearStaleIndexLock(lock, { now, gitRunning: noGit }), false, "fresh (under 60 s)");
	make(now + 10 * 60_000);
	assert.equal(await clearStaleIndexLock(lock, { now, gitRunning: noGit }), false, "future mtime is never stale");
	make(now - STALE_INDEX_LOCK_MS - 1_000);
	assert.equal(await clearStaleIndexLock(lock, { now, gitRunning: async () => true }), false, "a git process runs");
	assert.equal(await clearStaleIndexLock(lock, { now, gitRunning: async () => undefined }), false, "cannot tell whether git runs");
	assert.ok(fs.existsSync(lock));
	assert.equal(await clearStaleIndexLock(lock, { now, gitRunning: noGit }), true, "old, no git: an orphan");
	assert.equal(fs.existsSync(lock), false);
});

test("a lock a live git holds is never removed: not as an orphan at write start, not after a timed-out call", async (t) => {
	const repo = tmpDir("xlock-live-");
	const pids = tmpDir("xlock-live-pids-");
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["commit", "--allow-empty", "-qm", "init"], { cwd: repo });
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	execFileSync("git", ["add", "a.txt"], { cwd: repo });
	installHook(repo, "pre-commit", stallScript(pids));
	const lock = path.join(repo, ".git", "index.lock");
	const testStartedAt = Date.now();
	const holder = spawn("git", ["commit", "-qm", "held", "--", "a.txt"], { cwd: repo, stdio: "ignore", windowsHide: true, detached: !WIN });
	try {
		assert.ok(await waitFor(() => fs.existsSync(lock) && readPid(pids, "sleep") !== undefined, 20_000), "the holder took the lock");
		const old = (Date.now() - 2 * STALE_INDEX_LOCK_MS) / 1000;
		fs.utimesSync(lock, old, old);
		assert.equal(await clearStaleIndexLock(lock), false, "old-looking, but a git process runs");
		assert.ok(fs.existsSync(lock));
		// A write call that times out while the lock was already there must not take it as its own.
		const d = tmpDir("xlock-live-pids2-").split(path.sep).join("/");
		await assert.rejects(() =>
			Promise.resolve().then(() =>
				runGitSyncText(["-c", `alias.xgstall=!sleep 30 & echo $! > "${d}/x"; wait`, "xgstall"], { cwd: repo, timeout: SHORT_MS, indexLock: lock }),
			),
		);
		await settleGitTimeoutCleanups();
		assert.ok(fs.existsSync(lock), "the live holder's lock is still there");
		assert.ok(alive(holder.pid), "the holder was not touched");
	} finally {
		if (WIN) {
			try {
				execFileSync("taskkill", ["/T", "/F", "/PID", String(holder.pid)], { stdio: "ignore" });
			} catch {
				/* gone */
			}
		} else {
			try {
				process.kill(-holder.pid, "SIGKILL");
			} catch {
				/* gone */
			}
		}
		killRecorded(pids, { startedAt: testStartedAt });
		t.diagnostic(`left after cleanup: ${JSON.stringify(await survivors(pids, ["sh", "sleep", "node"], 5_000))}`);
	}
});

test("a dead or reused PID is never signalled on its own: POSIX stops at an empty group, Windows needs proof of parentage or the marker", async () => {
	// POSIX path, any platform: a group that is already empty is reported gone without a second signal.
	const sent = [];
	const esrch = (pid, sig) => {
		sent.push([pid, sig]);
		const e = new Error("no such process");
		e.code = "ESRCH";
		throw e;
	};
	assert.equal(reapGitGroupPosix(4242, 100, esrch), true);
	assert.deepEqual(sent, [[-4242, "SIGKILL"]], "one group signal, never the bare PID");
	assert.equal(reapGitGroupPosix(1, 100, esrch), false, "PID 1 is never a git group");
	if (!WIN) return;
	// Windows: a live, unrelated process stands in for one that reused the dead git's PID; its child was started after
	// the git was "killed", so it is not the git's and must survive. The random marker matches nothing.
	const parent = spawn(process.execPath, ["-e", "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], {stdio:'inherit'}); setTimeout(()=>{},30000)"], { stdio: "ignore", windowsHide: true });
	try {
		await new Promise((r) => setTimeout(r, 1_500));
		const now = Date.now();
		const gone = await reapTimedOutGitWin32({ pid: parent.pid, marker: "0123456789abcdef01234567", startedAt: now - 60_000, killedAt: now - 30_000 });
		assert.equal(gone, true, "nothing of the dead git was found, so nothing is left");
		assert.ok(alive(parent.pid), "the PID itself was not signalled");
		const ps = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent.pid}").Count`], { encoding: "utf8", windowsHide: true });
		assert.ok(Number(ps.trim()) >= 1, "the reused PID's own child was not killed");
	} finally {
		try {
			execFileSync("taskkill", ["/T", "/F", "/PID", String(parent.pid)], { stdio: "ignore" });
		} catch {
			/* gone */
		}
	}
});

/** Runs `body` in its own node as if on Windows: `git` is a slow node, every cleanup program is a node that ends after CLEANUP_MS. */
function runAsWindows(body, cleanupMs) {
	const dir = tmpDir("xmem-exit-");
	const script = path.join(dir, "exit.mjs");
	const at = (rel) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "..", rel)).href);
	fs.writeFileSync(script, `
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
const cp = createRequire(import.meta.url)("node:child_process");
const { spawnSync, execFile } = cp;
const cleanups = [];
cp.spawnSync = (file, args, o) => spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { ...o, detached: false });
cp.execFile = (file, args, o, cb) => { cleanups.push(path.win32.basename(file)); return execFile(process.execPath, ["-e", "setTimeout(() => {}, ${cleanupMs})"], o, cb); };
syncBuiltinESMExports();
const store = await import(${at("extensions/xiegent-memory/store.ts")});
const { execGit } = await import(${at("extensions/xiegent-guard/guardrails/repo.ts")});
Object.defineProperty(process, "platform", { value: "win32" });
const home = ${JSON.stringify(dir)};
const timedOut = (args) => { try { store.git(home, args, { timeoutMs: 300 }); } catch (e) { if (e.code !== "ETIMEDOUT") throw e; } };
let t0 = Date.now();
const say = (o) => console.log(JSON.stringify({ ...o, ms: Date.now() - t0, cleanups }));
${body}
`);
	const r = spawnSync(process.execPath, ["--import", pathToFileURL(path.join(import.meta.dirname, "hermetic-env.mjs")).href, script], { encoding: "utf8", timeout: 30_000 });
	assert.equal(r.status, 0, r.stderr);
	return { ...JSON.parse(r.stdout.trim().split("\n").at(-1)), endedAt: Date.now() };
}

test("exit wait (#20): a timed-out write's pending cleanup is waited for, within the bound; a timed-out read's is not", () => {
	const wait = (args, boundMs) => `timedOut(${JSON.stringify(args)}); t0 = Date.now(); const ended = await store.waitForMemoryWrites(${boundMs}); const again = await store.waitForMemoryWrites(${boundMs}); say({ ended, again }); process.exit(0);`;
	const write = runAsWindows(wait(["commit", "-qm", "x"], 10_000), 1_200);
	assert.deepEqual([write.ended, write.again], [true, true]);
	assert.ok(write.ms >= 1_000, `exit waited for the cleanup: ${write.ms} ms`);
	const read = runAsWindows(wait(["status"], 10_000), 6_000);
	assert.equal(read.ended, true);
	assert.ok(read.ms < 1_000, `no wait for a cleanup that holds no lock: ${read.ms} ms`);
	assert.deepEqual(read.cleanups, ["powershell.exe"], "that cleanup had started");
	const stuck = runAsWindows(wait(["commit", "-qm", "x"], 300), 15_000);
	assert.deepEqual([stuck.ended, stuck.again], [false, false], "a cleanup that never ends does not hold the exit");
	assert.ok(stuck.ms < 3_000, `bounded, also when asked twice: ${stuck.ms} ms`);
});

test("exit wait: a timed-out migration's slow index reset does not hold the exit past its limit, and the lock goes only after it", () => {
	const r = runAsWindows(`
const fs = (await import("node:fs")).default;
const windows = (on) => Object.defineProperty(process, "platform", { value: on ? "win32" : ${JSON.stringify(process.platform)}, configurable: true });
const { spawn } = cp;
const cwd = path.join(home, "work"), mem = path.join(home, "mem"), resetDone = path.join(home, "reset-done");
const lock = store.lockPath(mem);
let armed = false;
// The commit outlives its timeout; the reset takes 3 s and notes, once it is done, whether the memory lock was still held.
const slowReset = "setTimeout(() => { const [lock, out, ...a] = process.argv.slice(1); const r = require('child_process').spawnSync('git', a); require('fs').writeFileSync(out, String(require('fs').existsSync(lock))); process.exit(r.status); }, 3_000)";
const patched = (run) => (file, args, o) => {
	if (armed && args.includes("commit")) return run(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { ...o, timeout: 300 });
	if (armed && args.includes("reset")) return run(process.execPath, ["-e", slowReset, "--", lock, resetDone, ...args], o);
	return run(file, args, o);
};
cp.spawnSync = patched(spawnSync);
cp.spawn = patched(spawn);
syncBuiltinESMExports();
windows(false);
fs.mkdirSync(cwd);
spawnSync("git", ["init", "-q"], { cwd });
store.ensureRepo(mem);
const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).stdout.trim();
const legacy = path.join(mem, "projects", store.projectIdentity(cwd).slug + "-" + store.legacySha8(top));
fs.mkdirSync(legacy, { recursive: true });
fs.writeFileSync(path.join(legacy, "rules.md"), "## all\\n- legacy rule\\n");
store.git(mem, ["add", "-A"]);
store.git(mem, ["commit", "-qm", "legacy"]);
windows(true);
armed = true;
const migrated = store.migrateProvenLegacyProjects(mem, cwd);
t0 = Date.now();
const ended = await store.waitForMemoryWrites(1_000);
const waited = Date.now() - t0;
const heldAtLimit = fs.existsSync(lock);
const again = await store.waitForMemoryWrites(15_000);
windows(false);
say({ migrated, ended, waited, heldAtLimit, again, heldAfterReset: fs.readFileSync(resetDone, "utf8"), heldAtEnd: fs.existsSync(lock), staged: store.git(mem, ["diff", "--cached", "--name-only"]) });
process.exit(0);`, 100);
	assert.equal(r.migrated, false, "the merge commit timed out");
	assert.equal(r.ended, false, "the reset was still running at the limit");
	assert.ok(r.waited < 2_000, `bounded: ${r.waited} ms for a limit of 1000 ms`);
	assert.equal(r.heldAtLimit, true, "the lock is held while the reset runs");
	assert.equal(r.again, true);
	assert.equal(r.heldAfterReset, "true", "the lock is released only after the reset");
	assert.equal(r.heldAtEnd, false, "and then it is released");
	assert.equal(r.staged, "", "the index was reset");
});

test("print mode (#20): a pending guard cleanup does not keep the process alive", () => {
	const r = runAsWindows(`execGit(["status"], home, { timeoutMs: 300 }); await new Promise((ok) => setImmediate(ok)); say({ returnedAt: Date.now() });`, 8_000);
	assert.deepEqual(r.cleanups, ["powershell.exe"], "the cleanup had started");
	assert.ok(r.endedAt - r.returnedAt < 4_000, `exited ${r.endedAt - r.returnedAt} ms after the call`);
});

test("a normal write (no timeout) starts no cleanup and passes no marker beyond the platform's own", async () => {
	const home = tmpDir("xmem-norm-home-");
	const cwd = tmpDir("xmem-norm-cwd-");
	await applyWrite(home, W("seed", cwd));
	const orig = cjs.spawnSync;
	const origSpawn = cjs.spawn;
	const files = [];
	cjs.spawnSync = function (file, ...rest) {
		files.push(file);
		return orig.call(this, file, ...rest);
	};
	cjs.spawn = function (file, ...rest) {
		files.push(file);
		return origSpawn.call(this, file, ...rest);
	};
	syncBuiltinESMExports();
	try {
		await applyWrite(home, W("normal", cwd));
	} finally {
		cjs.spawnSync = orig;
		cjs.spawn = origSpawn;
		syncBuiltinESMExports();
	}
	assert.ok(files.length > 0);
	assert.deepEqual([...new Set(files)], ["git"], "only git runs on the normal path");
	assert.equal(typeof GIT_CALL_MARKER_ENV, "string");
});

test("Windows MSYS reap finds grep without Git/usr/bin on PATH and never reports gone on grep errors (#152 review-fix; hook part skipped when git cannot spawn sh hooks without Git/usr/bin on PATH)", async (t) => {
	// Extract the exact MSYS script from reapTimedOutGitWin32 via its exec seam and test grep error handling on sh.
	let msysArgs = [];
	await reapTimedOutGitWin32({
		pid: 1000,
		marker: "0123456789abcdef01234567",
		startedAt: Date.now() - 2_000,
		killedAt: Date.now(),
		msysShell: "/bin/sh",
		exec: async (_file, args) => {
			if (args[0] === "-c") msysArgs = args;
			return { code: 0, stdout: "gone\n" };
		},
	});
	const script = msysArgs[1] ?? "";
	assert.ok(script.includes("/proc/"), "captured MSYS reap script");
	const shBin = WIN ? "C:\\Program Files\\Git\\usr\\bin\\sh.exe" : "/bin/sh";
	if (fs.existsSync(shBin)) {
		for (const failCode of [2, 127]) {
			let exitCode = 0;
			let stdout = "";
			try {
				stdout = execFileSync(
					shBin,
					["-c", `grep() { return ${failCode}; }\n${script}`, "xiegent-git-reap", `${GIT_CALL_MARKER_ENV}=0123456789abcdef01234567`],
					{ encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
				);
			} catch (e) {
				exitCode = e.status ?? -1;
				stdout = String(e.stdout ?? "");
			}
			assert.notEqual(exitCode, 0, `grep exit ${failCode} must fail non-zero`);
			assert.notEqual(stdout.trim(), "gone", `grep exit ${failCode} must never report gone`);
		}
	}
	if (!WIN) return;
	// Standard Windows PATH without Git\usr\bin: pre-commit hook sleep grandchild must still be reaped.
	const origPath = process.env.PATH;
	const origPathCap = process.env.Path;
	const stripped = (origPathCap ?? origPath ?? "")
		.split(";")
		.filter((d) => !/[\\/]git[\\/]usr[\\/]bin[\\/]?$/i.test(d.trim().replace(/^"+|"+$/g, "")))
		.join(";");
	const home = tmpDir("xmem-nogrep-home-");
	const pids = tmpDir("xmem-nogrep-pids-");
	ensureRepo(home);
	fs.writeFileSync(path.join(home, "global", "extra.md"), "x\n");
	git(home, ["add", "--", "global/extra.md"]);
	const hook = installHook(home, "pre-commit", stallScript(pids));
	const testStartedAt = Date.now();
	let allGone = false;
	process.env.PATH = stripped;
	process.env.Path = stripped;
	try {
		let commitError;
		try {
			git(home, ["commit", "-qm", "stall", "--", "global/extra.md"], { timeoutMs: SHORT_MS });
		} catch (e) {
			commitError = e;
		}
		// Git for Windows cannot spawn a "#!/bin/sh" hook without Git\usr\bin on PATH (also not via an absolute shebang: git splits it at the space in "Program Files").
		if (/cannot spawn .*pre-commit/.test(String(commitError?.message))) return t.skip("git cannot spawn the sh hook without Git/usr/bin on PATH");
		assert.match(String(commitError), /ETIMEDOUT/);
		await settleGitTimeoutCleanups();
		assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false, "lock removed after real reap");
		assert.deepEqual(await survivors(pids), [], "hook processes reaped even without Git/usr/bin on PATH");
		allGone = true;
	} finally {
		if (origPath !== undefined) process.env.PATH = origPath;
		if (origPathCap !== undefined) process.env.Path = origPathCap;
		fs.rmSync(hook, { force: true });
		killRecorded(pids, { startedAt: testStartedAt, allGone });
	}
});

test("Windows native reap rejects CIM failures/empty tables and enforces parent-child creation time bounds (#152 review-fix)", async () => {
	if (!WIN) return;
	const T0 = 1_800_000_000_000;
	const KILLED = T0 + 2_500;
	const GIT = 1000;
	let script = "";
	await reapTimedOutGitWin32({
		pid: GIT,
		marker: "0123456789abcdef01234567",
		startedAt: T0,
		killedAt: KILLED,
		msysShell: null,
		exec: async (_file, args) => {
			script = args[args.length - 1];
			return { code: 0, stdout: "gone" };
		},
	});
	assert.ok(script.includes("Get-CimInstance Win32_Process"), "captured native reap script");
	const runMock = (rows, cimMode = "ok") => {
		const dir = tmpDir("xnat-ps-");
		const file = path.join(dir, "s.ps1");
		const table = rows
			.map(
				(r) =>
					`[pscustomobject]@{ProcessId=${r.pid};ParentProcessId=${r.ppid};CreationDate=[DateTimeOffset]::FromUnixTimeMilliseconds(${r.at}).LocalDateTime}`,
			)
			.join(",\n");
		const cimDef =
			cimMode === "error"
				? "function Get-CimInstance { Write-Error 'WMI unavailable' }"
				: cimMode === "empty"
					? "function Get-CimInstance { @() }"
					: `function Get-CimInstance { @(\n${table}\n) }`;
		const preamble = [
			cimDef,
			'function Stop-Process { param($Id,[switch]$Force) Write-Output "STOP $Id" }',
			"function Get-Process { param($Id) }",
			"",
		].join("\n");
		fs.writeFileSync(file, preamble + script, "utf8");
		let out = "";
		let code = 0;
		try {
			out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
				encoding: "utf8",
				windowsHide: true,
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch (e) {
			code = e.status ?? -1;
			out = String(e.stdout ?? "");
		}
		const lines = out
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		return {
			stopped: lines.filter((l) => l.startsWith("STOP ")).map((l) => Number(l.slice(5))),
			verdict: lines.filter((l) => !l.startsWith("STOP ")).join(","),
			code,
		};
	};
	const a = runMock([
		{ pid: 2000, ppid: GIT, at: T0 + 50 },
		{ pid: 2100, ppid: 2000, at: T0 + 300 },
		{ pid: 500, ppid: 4, at: T0 - 3_600_000 },
	]);
	assert.deepEqual(a.stopped, [2000, 2100], "A: genuine descendants are stopped");
	assert.equal(a.verdict, "gone");
	assert.equal(a.code, 0);

	const b = runMock([
		{ pid: 2000, ppid: GIT, at: T0 + 50 },
		{ pid: 3000, ppid: 2000, at: T0 + 20 },
		{ pid: 3100, ppid: 3000, at: T0 + 5_000 },
	]);
	assert.deepEqual(b.stopped, [2000], "B: orphan older than its parent PID's new owner must survive");

	const c = runMock([
		{ pid: 4000, ppid: GIT, at: T0 - 600 },
		{ pid: 4100, ppid: 4000, at: T0 + 1_000 },
	]);
	assert.deepEqual(c.stopped, [], "C: orphan created before git started must survive");

	const d = runMock([
		{ pid: GIT, ppid: 4, at: KILLED + 100 },
		{ pid: 5000, ppid: GIT, at: KILLED + 300 },
		{ pid: 5100, ppid: 5000, at: KILLED + 2_000 },
	]);
	assert.deepEqual(d.stopped, [], "D: child of process reusing git PID after kill must survive");

	const d2 = runMock([
		{ pid: GIT, ppid: 4, at: KILLED + 100 },
		{ pid: 5000, ppid: GIT, at: KILLED + 600 },
		{ pid: 5100, ppid: 5000, at: KILLED + 2_000 },
	]);
	assert.deepEqual(d2.stopped, [], "D2: later child of reused PID must survive");

	const eErr = runMock([], "error");
	assert.notEqual(eErr.verdict, "gone", "E: CIM error must never report gone");
	assert.notEqual(eErr.code, 0, "E: CIM error must exit non-zero");

	const eEmpty = runMock([], "empty");
	assert.notEqual(eEmpty.verdict, "gone", "E2: empty CIM table must never report gone");
	assert.notEqual(eEmpty.code, 0, "E2: empty CIM table must exit non-zero");
});

test("rule 1 upper bound rejects an index.lock created after the timed-out git was killed (#152 review-fix)", () => {
	const dir = tmpDir("xlock-killed-");
	const lock = path.join(dir, "index.lock");
	const now = Date.now();
	const startedAt = now - 5_000;
	const killedAt = now - 2_000;
	const make = (mtimeMs) => {
		fs.writeFileSync(lock, "");
		fs.utimesSync(lock, mtimeMs / 1000, mtimeMs / 1000);
	};
	// Lock created 500 ms after git was killed (while async cleanup was still running) belongs to another git.
	make(killedAt + 500);
	assert.equal(removeOwnIndexLock(lock, { startedAt, killedAt, absentBefore: true, gone: true, now }), false, "lock created after killedAt must stay");
	assert.ok(fs.existsSync(lock));
	// Lock created during the call (before killedAt) is removed.
	make(killedAt - 200);
	assert.equal(removeOwnIndexLock(lock, { startedAt, killedAt, absentBefore: true, gone: true, now }), true, "lock created before killedAt is removed");
	assert.equal(fs.existsSync(lock), false);
});

test("mergeLegacyProjectByName settles timeout cleanup before rollback reset and lock release (#152 review-fix)", async () => {
	const home = tmpDir("xmem-leg-home-");
	const cwd = tmpDir("xmem-leg-cwd-");
	const pids = tmpDir("xmem-leg-pids-");
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd, windowsHide: true });
	ensureRepo(home);
	const slug = projectIdentity(cwd).slug;
	const legacyName = `${slug}-11111111`;
	const legacyDir = path.join(home, "projects", legacyName);
	fs.mkdirSync(legacyDir, { recursive: true });
	fs.writeFileSync(path.join(legacyDir, "rules.md"), "## all\n- legacy rule\n");
	git(home, ["add", "-A"]);
	git(home, ["commit", "-qm", "add legacy"]);
	const hook = installHook(home, "pre-commit", stallScript(pids));
	const testStartedAt = Date.now();
	let allGone = false;
	try {
		const { result: err } = await withGitSpawnPatch(isCommit, SHORT_MS, () =>
			mergeLegacyProjectByName(home, cwd, legacyName).then(() => null, (e) => e),
		);
		assert.ok(err instanceof Error, "timed-out legacy merge fails");
		assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false, "index.lock is already gone when lock releases");
		const staged = git(home, ["status", "--porcelain"])
			.split(/\r?\n/)
			.filter((l) => l && l[0] !== " " && l[0] !== "?");
		assert.deepEqual(staged, [], "no staged changes left after legacy merge rollback");
		assert.deepEqual(await survivors(pids), [], "hook processes reaped after legacy merge timeout");
		allGone = true;
	} finally {
		fs.rmSync(hook, { force: true });
		killRecorded(pids, { startedAt: testStartedAt, allGone });
	}
	await applyWrite(home, W("after legacy timeout", cwd));
	assert.match(readRules(home, "global", cwd), /after legacy timeout/);
});

test("createCommitOverlayPath settles timeout cleanup before rollback reset and lock release (#152 review-fix)", async () => {
	const home = tmpDir("xmem-ovl-home-");
	const agentDir = tmpDir("xmem-ovl-agent-");
	const pids = tmpDir("xmem-ovl-pids-");
	ensureRepo(home);
	fs.mkdirSync(path.join(home, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(home, "overlay", "sample.json"), '{"ok":true}\n');
	const hook = installHook(home, "pre-commit", stallScript(pids));
	const testStartedAt = Date.now();
	let allGone = false;
	const commitOverlay = createCommitOverlayPath({ home, agentDir, sessionKey: "ovl-test" });
	try {
		const { result: res } = await withGitSpawnPatch(isCommit, SHORT_MS, () => commitOverlay("overlay/sample.json", "overlay: test"));
		assert.equal(res.committed, false);
		assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false, "index.lock is already gone when lock releases");
		const staged = git(home, ["status", "--porcelain"])
			.split(/\r?\n/)
			.filter((l) => l && l[0] !== " " && l[0] !== "?");
		assert.deepEqual(staged, [], "no staged overlay entry left after rollback");
		assert.deepEqual(await survivors(pids), [], "hook processes reaped after overlay commit timeout");
		allGone = true;
	} finally {
		fs.rmSync(hook, { force: true });
		killRecorded(pids, { startedAt: testStartedAt, allGone });
	}
});

test("Windows gitMsysShell strips quotes around PATH entries (#152 review-fix)", async () => {
	if (!WIN) return;
	const gitPath = execFileSync("where.exe", ["git"], { encoding: "utf8", windowsHide: true })
		.split(/\r?\n/)
		.map((s) => s.trim())
		.find(Boolean);
	assert.ok(gitPath, "git.exe found on PATH");
	const quotedDir = `"${path.win32.dirname(gitPath)}"`;
	const saw = [];
	const now = Date.now();
	const gone = await reapTimedOutGitWin32({
		pid: 12345,
		marker: "0123456789abcdef01234567",
		startedAt: now - 2_000,
		killedAt: now,
		env: { ...process.env, Path: quotedDir, PATH: quotedDir },
		exec: async (file) => {
			saw.push(path.basename(file).toLowerCase());
			return { code: 0, stdout: "gone\n" };
		},
	});
	assert.equal(gone, true, "quoted PATH entry resolves sh.exe");
	assert.ok(saw.includes("sh.exe"), `expected sh.exe to be invoked, got ${JSON.stringify(saw)}`);
});
