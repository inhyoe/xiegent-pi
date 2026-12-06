// Review finding 5 (same family as cb7acfd's child-run fix): codegraph init and csearch index end a
// child through taskkill / process.kill(-pid). When a test injects spawnFn, the child it returns has a
// made-up pid that belongs to nobody or to an unrelated process, so that pid must never be signalled.
// Every test here records process.kill and execFile("taskkill") instead of letting them out, unless the
// child is a real ChildProcess (then the recording delegates to the real call, and the process must die).
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { CODEGRAPH_STATE_KEY, maybeInitCodegraphIndex, shutdownCodegraphInits } from "../extensions/xiegent-task/codegraph-mcp.ts";
import { CSEARCH_STATE_KEY, maybeIndexCsearchWorkspace, shutdownCsearchInits } from "../extensions/xiegent-task/csearch-mcp.ts";
import { setupFakeCodegraphBin } from "./fixtures/codegraph/helper.mjs";
import { tmpDir } from "./tmp.mjs";

const FAKE_PID = 70_001;

/**
 * Runs `fn` with process.kill and execFile("taskkill") recorded. `delegate` forwards the recorded call
 * to the real one (only used when the pid is real); otherwise nothing is signalled.
 */
async function osCalls(fn, delegate = false) {
	const calls = [];
	const realKill = process.kill;
	const realExecFile = childProcess.execFile;
	process.kill = (pid, signal) => {
		calls.push({ via: "process.kill", pid, signal });
		if (delegate) return realKill.call(process, pid, signal);
		// A made-up pid belongs to nobody: the OS answers ESRCH, like the real call would.
		throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" });
	};
	childProcess.execFile = (file, args, ...rest) => {
		if (file !== "taskkill") return realExecFile(file, args, ...rest);
		calls.push({ via: "taskkill", args: [...args] });
		if (delegate) return realExecFile(file, args, ...rest);
		// Answer the callback so the caller's fallback still runs instead of hanging the test.
		const callback = rest.find((a) => typeof a === "function");
		if (callback) queueMicrotask(() => callback(Object.assign(new Error("recorded taskkill"), { code: 128 })));
		return { on() {}, unref() {} };
	};
	syncBuiltinESMExports(); // the two modules import execFile by name: refresh that binding
	try {
		await fn();
	} finally {
		process.kill = realKill;
		childProcess.execFile = realExecFile;
		syncBuiltinESMExports();
	}
	return calls;
}

const naming = (calls, pid) => calls.filter((c) => (c.via === "taskkill" ? c.args.includes(String(pid)) : Math.abs(c.pid) === pid));

async function until(cond, what, ms = 15_000) {
	const deadline = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** A stand-in child: not a ChildProcess, made-up pid, ends (and closes) only when its own kill runs. */
function standIn() {
	const proc = new EventEmitter();
	const seen = { kills: [] };
	proc.pid = FAKE_PID;
	proc.exitCode = null;
	proc.stderr = new EventEmitter();
	proc.unref = () => {};
	proc.kill = (signal = "SIGKILL") => {
		seen.kills.push(signal);
		if (proc.exitCode === null) {
			proc.exitCode = 137;
			queueMicrotask(() => proc.emit("close", 137));
		}
		return true;
	};
	return { proc, seen };
}

function makeTempRoot() {
	const base = tmpDir("xg-mcp-pid-");
	const binDir = path.join(base, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	return base;
}

function cleanBaseEnv(extra = {}) {
	return {
		PATH: process.env.PATH,
		Path: process.env.Path,
		PATHEXT: process.env.PATHEXT,
		SYSTEMROOT: process.env.SYSTEMROOT,
		SystemRoot: process.env.SystemRoot,
		TEMP: process.env.TEMP,
		TMP: process.env.TMP,
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		...extra,
	};
}

function initGitRepo(dir) {
	fs.mkdirSync(dir, { recursive: true });
	for (const args of [["init", "-q"], ["config", "user.name", "xiegent-test"], ["config", "user.email", "xiegent-test@example.invalid"]]) {
		execFileSync("git", args, { cwd: dir, windowsHide: true });
	}
	fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
	execFileSync("git", ["add", "README.md"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
}

function resetSlots() {
	delete globalThis[CODEGRAPH_STATE_KEY];
	delete globalThis[CSEARCH_STATE_KEY];
}

/** Options that reach the spawn of `maybeInitCodegraphIndex` in a throwaway git repo. */
function codegraphOpts(base, platform, spawnFn, extra = {}) {
	const binDir = path.join(base, "bin");
	const repo = path.join(base, "repo");
	initGitRepo(repo);
	setupFakeCodegraphBin(binDir);
	return {
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: cleanBaseEnv(),
		platform,
		spawnFn,
		log: () => {},
		...extra,
	};
}

/** Options that reach the spawn of `maybeIndexCsearchWorkspace` in a throwaway git repo. */
function csearchOpts(base, platform, spawnFn, extra = {}) {
	const repo = path.join(base, "repo");
	initGitRepo(repo);
	const script = path.join(base, "csearch.py");
	fs.writeFileSync(script, "# fake\n");
	return {
		cwd: repo,
		baseEnv: cleanBaseEnv(),
		platform,
		uvCommand: process.execPath,
		uvArgsPrefix: [],
		csearchScript: script,
		checkHealthFn: async () => ({ ok: true, idleSeconds: 1, idleStopMin: 45, remainingMin: 44, atMs: Date.now() }),
		spawnFn,
		log: () => {},
		...extra,
	};
}

/** Captures the timeout callback handed to setTimer so the test can fire it deterministically. */
function timerSeam() {
	const box = {};
	return { box, setTimer: (fn) => ((box.fire = fn), { unref() {} }), clearTimer: () => {} };
}

for (const platform of ["win32", "linux"]) {
	test(`${platform}: codegraph init timeout on a stand-in child's made-up pid sends nothing to the OS`, async () => {
		resetSlots();
		const { proc, seen } = standIn();
		const timer = timerSeam();
		const calls = await osCalls(async () => {
			const pending = maybeInitCodegraphIndex(codegraphOpts(makeTempRoot(), platform, () => proc, { setTimer: timer.setTimer, clearTimer: timer.clearTimer }));
			await until(() => typeof timer.box.fire === "function", "the init timeout to be armed");
			timer.box.fire();
			const out = await pending;
			assert.equal(out.kind, "started");
			assert.equal(out.result.reason, "timeout");
		});
		assert.deepEqual(naming(calls, FAKE_PID), [], "the made-up pid was signalled for real");
		assert.deepEqual(seen.kills, ["SIGKILL"], "the stand-in itself was not ended through its own kill()");
	});

	test(`${platform}: codegraph init shutdown-kill on a stand-in child's made-up pid sends nothing to the OS`, async () => {
		resetSlots();
		const { proc, seen } = standIn();
		const timer = timerSeam();
		const calls = await osCalls(async () => {
			const pending = maybeInitCodegraphIndex(codegraphOpts(makeTempRoot(), platform, () => proc, { setTimer: timer.setTimer, clearTimer: timer.clearTimer }));
			await until(() => [...(globalThis[CODEGRAPH_STATE_KEY]?.runningInits?.values() ?? [])].some((e) => e.child === proc), "the init entry to hold the stand-in");
			await shutdownCodegraphInits("exit");
			const out = await pending;
			assert.equal(out.kind, "started");
			assert.equal(out.result.reason, "shutdown-killed");
		});
		assert.deepEqual(naming(calls, FAKE_PID), [], "the made-up pid was signalled for real");
		assert.deepEqual(seen.kills, ["SIGKILL"], "the stand-in itself was not ended through its own kill()");
	});

	test(`${platform}: csearch index timeout on a stand-in child's made-up pid sends nothing to the OS`, async () => {
		resetSlots();
		const { proc, seen } = standIn();
		const timer = timerSeam();
		const calls = await osCalls(async () => {
			const pending = maybeIndexCsearchWorkspace(csearchOpts(makeTempRoot(), platform, () => proc, { setTimer: timer.setTimer, clearTimer: timer.clearTimer }));
			await until(() => typeof timer.box.fire === "function", "the index timeout to be armed");
			timer.box.fire();
			const out = await pending;
			assert.equal(out.kind, "started");
			assert.equal(out.result.reason, "timeout");
		});
		assert.deepEqual(naming(calls, FAKE_PID), [], "the made-up pid was signalled for real");
		assert.deepEqual(seen.kills, ["SIGKILL"], "the stand-in itself was not ended through its own kill()");
	});

	test(`${platform}: csearch index shutdown-kill on a stand-in child's made-up pid sends nothing to the OS`, async () => {
		resetSlots();
		const { proc, seen } = standIn();
		const timer = timerSeam();
		const calls = await osCalls(async () => {
			const pending = maybeIndexCsearchWorkspace(csearchOpts(makeTempRoot(), platform, () => proc, { setTimer: timer.setTimer, clearTimer: timer.clearTimer }));
			await until(() => [...(globalThis[CSEARCH_STATE_KEY]?.runningIndexes?.values() ?? [])].some((e) => e.child === proc), "the index entry to hold the stand-in");
			await shutdownCsearchInits("exit");
			const out = await pending;
			assert.equal(out.kind, "started");
			assert.equal(out.result.reason, "shutdown-killed");
		});
		assert.deepEqual(naming(calls, FAKE_PID), [], "the made-up pid was signalled for real");
		assert.deepEqual(seen.kills, ["SIGKILL"], "the stand-in itself was not ended through its own kill()");
	});
}

test("a real ChildProcess behind an injected spawnFn is still ended through the OS on timeout", async () => {
	const platform = process.platform === "win32" ? "win32" : "linux";
	let child;
	const spawnFn = (command, args, spawnOpts) => {
		child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 60000)"], {
			stdio: ["ignore", "ignore", "pipe"],
			detached: spawnOpts.detached,
			windowsHide: true,
		});
		return child;
	};
	const timer = timerSeam();
	try {
		let pid;
		const calls = await osCalls(
			async () => {
				resetSlots();
				const pending = maybeInitCodegraphIndex(codegraphOpts(makeTempRoot(), platform, spawnFn, { setTimer: timer.setTimer, clearTimer: timer.clearTimer }));
				await until(() => typeof timer.box.fire === "function" && child?.pid !== undefined, "the init timeout to be armed");
				pid = child.pid;
				timer.box.fire();
				const out = await pending;
				assert.equal(out.kind, "started");
				assert.equal(out.result.reason, "timeout");
			},
			true,
		);
		await until(() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		}, "the real child to disappear");
		const expected = platform === "win32" ? { via: "taskkill", args: ["/PID", String(pid), "/T", "/F"] } : { via: "process.kill", pid: -pid, signal: "SIGKILL" };
		assert.deepEqual(naming(calls, pid)[0], expected, "the real child was not ended through the OS path");
	} finally {
		try {
			child?.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}
});
