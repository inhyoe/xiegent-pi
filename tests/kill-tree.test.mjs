// killCheckTree (extensions/shared/kill-tree.ts) against REAL processes — the only test that proves a
// timed-out check takes the grandchild it started with it. Restored from the case deleted with
// tests/autocheck.test.mjs ("runCheck: at resolve time a timed-out check and its grandchild are both
// dead"), now driven through the production entry point runTaskChecks with no killTree injection.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { killCheckTree, taskkillPath } from "../extensions/shared/kill-tree.ts";
import { runTaskChecks } from "../extensions/xiegent-task/checks.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-killtree-home-");
process.env.XIEGENT_DIFFICULTY = "off";

/** Fixture paths go into a shell-free spawn argv; forward slashes keep the JSON-embedded path portable. */
const posix = (p) => p.replace(/\\/g, "/");

/** Zero-cost liveness probe: process.kill(pid, 0) throws ESRCH once the pid is gone. */
function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Waits (bounded) for a pid to disappear. A killed descendant is reaped by init/launchd just after it
 * dies, and until then kill(pid, 0) still answers, so a single check races on macOS.
 */
async function gone(pid, limitMs = 5000) {
	for (const deadline = Date.now() + limitMs; Date.now() < deadline; await new Promise((r) => setTimeout(r, 50))) {
		if (!alive(pid)) return true;
	}
	return false;
}

/** Fails the test instead of hanging the file if a kill never settles. */
async function settles(p, ms, what) {
	let timer;
	try {
		await Promise.race([
			p,
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Polls until the fixture's JSON file parses, so a slow machine does not read it half-written. */
async function waitForFile(file, limitMs = 20_000) {
	for (const deadline = Date.now() + limitMs; Date.now() < deadline; await new Promise((r) => setTimeout(r, 25))) {
		try {
			JSON.parse(fs.readFileSync(file, "utf8"));
			return true;
		} catch {
			// not there yet, or still being written
		}
	}
	return false;
}

test("runTaskChecks: at resolve time a timed-out check and its grandchild are both dead", async () => {
	const dir = tmpDir("xg-killtree-");
	const pidFile = path.join(dir, "pids.json");
	const aliveFile = path.join(dir, "alive.json");
	const sleeper = path.join(dir, "sleeper.mjs");
	// The check's own test file spawns a node grandchild that outlives the timeout and records both
	// pids, so the assertion is about THIS run's processes, not about whatever else the machine does.
	fs.writeFileSync(sleeper, `setTimeout(() => {}, 60000);\n`);
	fs.writeFileSync(
		path.join(dir, "tree.test.mjs"),
		[
			`import { spawn } from "node:child_process";`,
			`import fs from "node:fs";`,
			`const g = spawn(process.execPath, [${JSON.stringify(posix(sleeper))}], { stdio: "ignore" });`,
			`const pids = { parent: process.pid, child: g.pid };`,
			`fs.writeFileSync(${JSON.stringify(posix(pidFile))}, JSON.stringify(pids));`,
			// Proof the grandchild was still running a second in: without it a grandchild that died on
			// its own would make the "both are dead" assertion pass for the wrong reason.
			`setTimeout(() => {`,
			`  let running = false;`,
			`  try { process.kill(pids.child, 0); running = true; } catch {}`,
			`  fs.writeFileSync(${JSON.stringify(posix(aliveFile))}, JSON.stringify({ ...pids, running }));`,
			`}, 1000);`,
			`setTimeout(() => {}, 60000);`,
			"",
		].join("\n"),
	);

	// No killTree argument: boundedKill falls back to the real killCheckTree.
	const result = await runTaskChecks({
		checks: ["node --test tree.test.mjs"], cwd: dir, taskId: "killtree", run: 0,
		perCommandMs: 5000, pipeWaitMs: 200, killSettleMs: 15_000,
	});
	assert.equal(result.commands[0].reason, "timed out");

	assert.equal(fs.existsSync(pidFile), true, "the check never reported its pids");
	const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
	assert.equal(fs.existsSync(aliveFile), true, "the check never proved its grandchild was running");
	const proof = JSON.parse(fs.readFileSync(aliveFile, "utf8"));
	assert.equal(proof.running, true, `the grandchild ${proof.child} was not running before the timeout`);
	assert.equal(proof.child, pids.child);
	assert.ok(Number.isInteger(pids.child) && pids.child > 0, `no grandchild pid was recorded (${pids.child})`);
	assert.ok(await gone(pids.child), `the grandchild ${pids.child} survived the timeout`);
	assert.ok(await gone(pids.parent), `the check process ${pids.parent} survived the timeout`);
});

test("killCheckTree: a shell-only kill would leave its grandchild, so the tree kill takes it too", async () => {
	// The production shape: a shell in between (cmd.exe on Windows, sh on POSIX) starts the work, and the
	// work starts a grandchild of its own. Nothing here links the processes through node, so this is the
	// case a `child.kill()`-only regression breaks on Windows too.
	const dir = tmpDir("xg-killtree-shell-");
	const pidFile = path.join(dir, "pids.json");
	const sleeper = path.join(dir, "sleeper.mjs");
	const inner = path.join(dir, "inner.mjs");
	fs.writeFileSync(sleeper, `setTimeout(() => {}, 60000);\n`);
	fs.writeFileSync(
		inner,
		[
			`import { spawn } from "node:child_process";`,
			`import fs from "node:fs";`,
			`const g = spawn(process.execPath, [${JSON.stringify(posix(sleeper))}], { stdio: "ignore" });`,
			`const pids = { parent: process.pid, child: g.pid };`,
			`setTimeout(() => {`,
			`  let running = false;`,
			`  try { process.kill(pids.child, 0); running = true; } catch {}`,
			`  fs.writeFileSync(${JSON.stringify(posix(pidFile))}, JSON.stringify({ ...pids, running }));`,
			`}, 1000);`,
			`setTimeout(() => {}, 60000);`,
			"",
		].join("\n"),
	);
	const child = spawn(`"${process.execPath}" "${inner}"`, [], {
		shell: true, cwd: dir, stdio: "ignore", windowsHide: true, detached: process.platform !== "win32",
	});
	try {
		assert.equal(await waitForFile(pidFile), true, "the shell never started its work");
		const proof = JSON.parse(fs.readFileSync(pidFile, "utf8"));
		assert.equal(proof.running, true, `the grandchild ${proof.child} was not running before the kill`);

		await settles(killCheckTree(child), 20_000, "killCheckTree on a shell tree");
		assert.ok(await gone(proof.child), `the grandchild ${proof.child} survived the kill`);
		assert.ok(await gone(proof.parent), `the check process ${proof.parent} survived the kill`);
	} finally {
		try { child.kill("SIGKILL"); } catch { /* already gone */ }
	}
});

test("killCheckTree: an already-exited child settles at once", async () => {
	const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
	await new Promise((resolve) => child.once("exit", resolve));
	const started = Date.now();
	await settles(killCheckTree(child), 5000, "killCheckTree on an exited child");
	assert.ok(Date.now() - started < 2000, "an exited child has nothing left to wait for");
});

test("killCheckTree: a child that never started settles at once and is not signalled", async () => {
	let signalled = false;
	const neverStarted = {
		pid: undefined,
		exitCode: 0,
		once() {},
		kill() { signalled = true; return true; },
	};
	await settles(killCheckTree(neverStarted), 5000, "killCheckTree on a never-started child");
	assert.equal(signalled, false);
});

// ---------------------------------------------------------------- Windows branch: taskkill and its fallback
// The branch is taken through the `platform` seam and the taskkill program through `taskkill`, so the
// fallback runs on every platform against a real child: a missing program, one that cannot be started
// (a folder) and one that exits non-zero (node, given taskkill's arguments, cannot find a script "/T").

/** A real long-lived child whose kill() calls are recorded and still reach the process. */
function recordedSleeper(dir) {
	const sleeper = path.join(dir, "sleeper.mjs");
	fs.writeFileSync(sleeper, `setTimeout(() => {}, 60000);\n`);
	const child = spawn(process.execPath, [sleeper], { stdio: "ignore", windowsHide: true });
	const kills = [];
	const realKill = child.kill.bind(child);
	child.kill = (sig) => {
		kills.push(sig);
		return realKill(sig);
	};
	return { child, kills };
}

/** Waits until the child really runs, so the kill under test is what ends it. */
async function running(child) {
	if (child.pid === undefined) await new Promise((resolve) => child.once("spawn", resolve));
	assert.ok(alive(child.pid), `the child ${child.pid} is not running`);
}

test("taskkillPath: an absolute System32 path under %SystemRoot%, C:\\Windows when that is missing or not a drive path", () => {
	assert.equal(taskkillPath({ SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\taskkill.exe");
	assert.equal(taskkillPath({ SystemRoot: "E:/OS" }), "E:\\OS\\System32\\taskkill.exe");
	for (const root of [undefined, "", "Windows", ".\\Windows", "C:Windows", "\\Windows", "\\\\evil\\share", "//evil/share"]) {
		assert.equal(taskkillPath({ SystemRoot: root }), "C:\\Windows\\System32\\taskkill.exe", JSON.stringify(root));
	}
	if (process.platform === "win32") {
		const real = taskkillPath();
		assert.ok(path.win32.isAbsolute(real), real);
		assert.equal(fs.existsSync(real), true, `taskkill is not at ${real}`);
	}
});

test("killCheckTree (win32): a missing taskkill kills the root through child.kill, synchronously", async () => {
	const dir = tmpDir("xg-killtree-missing-");
	const { child, kills } = recordedSleeper(dir);
	try {
		await running(child);
		const p = killCheckTree(child, { platform: "win32", taskkill: path.join(dir, "no-such-dir", "taskkill.exe") });
		// From a process 'exit' listener nothing asynchronous runs, so the root must be signalled before return.
		assert.deepEqual(kills, ["SIGKILL"], "the root was signalled before killCheckTree returned");
		await settles(p, 10_000, "killCheckTree with a missing taskkill");
		assert.ok(await gone(child.pid), `the root ${child.pid} survived`);
		assert.deepEqual(kills, ["SIGKILL"], "the root is signalled once");
	} finally {
		try { child.kill("SIGKILL"); } catch { /* already gone */ }
	}
});

test("killCheckTree (win32): a taskkill that cannot be started (a folder) kills the root through child.kill", async () => {
	const dir = tmpDir("xg-killtree-folder-");
	const folder = path.join(dir, "taskkill.exe");
	fs.mkdirSync(folder);
	const { child, kills } = recordedSleeper(dir);
	try {
		await running(child);
		await settles(killCheckTree(child, { platform: "win32", taskkill: folder }), 10_000, "killCheckTree with an unstartable taskkill");
		assert.ok(await gone(child.pid), `the root ${child.pid} survived`);
		assert.deepEqual(kills, ["SIGKILL"]);
	} finally {
		try { child.kill("SIGKILL"); } catch { /* already gone */ }
	}
});

test("killCheckTree (win32): a taskkill that exits non-zero kills the root through child.kill", async () => {
	// The stand-in: node given taskkill's own arguments looks for a script "/T" and exits non-zero.
	const probe = spawnSync(process.execPath, ["/T", "/F", "/PID", "1"], { stdio: "ignore", windowsHide: true });
	assert.notEqual(probe.status, 0, "the stand-in taskkill must exit non-zero");
	assert.equal(probe.error, undefined);
	const dir = tmpDir("xg-killtree-nonzero-");
	const { child, kills } = recordedSleeper(dir);
	try {
		await running(child);
		const p = killCheckTree(child, { platform: "win32", taskkill: process.execPath });
		assert.deepEqual(kills, [], "the root is left to taskkill until it has failed");
		await settles(p, 15_000, "killCheckTree with a failing taskkill");
		assert.ok(await gone(child.pid), `the root ${child.pid} survived`);
		assert.deepEqual(kills, ["SIGKILL"]);
	} finally {
		try { child.kill("SIGKILL"); } catch { /* already gone */ }
	}
});

test("killCheckTree (win32): an already-exited child runs no taskkill and is not signalled", async () => {
	// Its pid may already be another process's. With the failing stand-in, a taskkill run would end in
	// a child.kill call, so no call proves no run. The pid is odd and huge, so no real process has it.
	let kills = 0;
	const exited = { pid: 2147483645, exitCode: 1, signalCode: null, once() {}, kill() { kills++; return true; } };
	await settles(killCheckTree(exited, { platform: "win32", taskkill: process.execPath }), 5000, "killCheckTree on an exited child");
	assert.equal(kills, 0);

	const real = spawn(process.execPath, ["--version"], { stdio: "ignore", windowsHide: true });
	await new Promise((resolve) => real.once("exit", resolve));
	const realKills = [];
	real.kill = (sig) => { realKills.push(sig); return false; };
	const started = Date.now();
	await settles(killCheckTree(real, { platform: "win32", taskkill: process.execPath }), 5000, "killCheckTree on an exited real child");
	assert.ok(Date.now() - started < 2000, "an exited child has nothing left to wait for");
	assert.deepEqual(realKills, []);
});

test("killCheckTree: the real taskkill (win32) takes the root itself, without the child.kill fallback", { skip: process.platform !== "win32" && "taskkill is Windows only" }, async () => {
	const dir = tmpDir("xg-killtree-real-");
	const { child, kills } = recordedSleeper(dir);
	try {
		await running(child);
		await settles(killCheckTree(child), 20_000, "killCheckTree with the real taskkill");
		assert.ok(await gone(child.pid), `the root ${child.pid} survived`);
		assert.deepEqual(kills, [], "taskkill by its absolute path succeeded, so no fallback ran");
	} finally {
		try { child.kill("SIGKILL"); } catch { /* already gone */ }
	}
});
