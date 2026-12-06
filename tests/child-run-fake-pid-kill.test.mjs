// Issue #300: a stand-in child from an injected spawnFn has a made-up pid. Ending such a child must
// not signal that pid, because on the CI Mac and on a Windows desk the number belongs to an unrelated
// process (a CI run lost a `git rev-parse` to exactly that SIGTERM). Every test here records the
// real process.kill and taskkill calls instead of letting them out, so nothing is ever signalled,
// not even when the fix is reverted.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { createChildState, killRpcTree, rpcGroupPids, runChild, taskkillArgs } from "../extensions/xiegent-task/child-run.ts";
import { tmpDir } from "./tmp.mjs";

const FAKE_PID = 70_001;

/**
 * Runs `fn` with process.kill and execFileSync("taskkill") recorded instead of executed, and returns
 * every recorded call. Other execFileSync calls pass through.
 */
async function osCalls(fn) {
	const calls = [];
	const realKill = process.kill;
	const realExecFileSync = childProcess.execFileSync;
	process.kill = (p, signal) => {
		calls.push({ via: "process.kill", pid: p, signal });
		return true;
	};
	childProcess.execFileSync = (file, args, ...rest) => {
		if (file !== "taskkill") return realExecFileSync(file, args, ...rest);
		calls.push({ via: "taskkill", args });
		return "";
	};
	syncBuiltinESMExports(); // child-run.ts imports execFileSync by name: refresh that binding
	try {
		await fn();
	} finally {
		process.kill = realKill;
		childProcess.execFileSync = realExecFileSync;
		syncBuiltinESMExports();
	}
	return calls;
}

/** The recorded calls that named `pid`, as a process or as a group. */
const naming = (calls, pid) => calls.filter((c) => (c.via === "taskkill" ? c.args.includes(String(pid)) : Math.abs(c.pid) === pid));
const osCallsFor = async (pid, fn) => naming(await osCalls(fn), pid);

async function until(cond, what, ms = 5000) {
	const deadline = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** A stand-in child `pi`: it takes the prompt and never answers, so the run stays active until it is ended. */
function standIn() {
	const proc = new EventEmitter();
	const seen = { prompts: 0, kills: [] };
	proc.pid = FAKE_PID;
	proc.exitCode = null;
	proc.stdout = new EventEmitter();
	proc.stderr = new EventEmitter();
	const exit = (code) => {
		if (proc.exitCode !== null) return;
		proc.exitCode = code;
		queueMicrotask(() => {
			proc.emit("exit", code);
			proc.emit("close", code);
		});
	};
	const stdin = new EventEmitter();
	stdin.destroyed = false;
	stdin.writableEnded = false;
	stdin.write = (chunk) => {
		if (String(chunk).includes('"type":"prompt"')) seen.prompts++;
		return true;
	};
	stdin.end = () => {
		stdin.writableEnded = true;
		exit(0);
	};
	proc.stdin = stdin;
	proc.kill = (signal = "SIGTERM") => {
		seen.kills.push(signal);
		exit(signal === "SIGKILL" ? 137 : 143);
		return true;
	};
	return { proc, seen };
}

/** Starts one run of `spawnFn`'s child and resolves once the prompt was written (the run is active). */
async function startRun(spawnFn, isPrompted, extra = {}) {
	const root = tmpDir("xg-fake-pid-");
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	for (const dir of [agentDir, cwd]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [] }));
	const env = { XIEGENT_DOCS_MCP: "off", PI_CODING_AGENT_DIR: agentDir };
	const spec = { label: "l", target: "agent:explore", prompt: "p", systemPrompt: "s", tools: ["read"], cwd, timeoutMs: 60_000, model: "anthropic/claude-sonnet-5-5" };
	const state = createChildState(spec);
	const controller = new AbortController();
	let session;
	const done = runChild(spec, state, 4, controller.signal, () => {}, {
		spawnFn,
		// Timers never fire here: no run timeout, and no delayed SIGKILL outliving the recording above.
		setTimer: (fn, ms) => ({ fn, ms }),
		clearTimer: () => {},
		codegraphOpts: { agentDir, cwd, homeDir: root, pathDirs: [], log: () => {}, baseEnv: env },
		onSession: (s) => {
			session = s;
		},
		...extra,
	});
	await until(() => session !== undefined && isPrompted(), "the child to be spawned and prompted");
	return { controller, done, session };
}

for (const platform of ["linux", "win32"]) {
	test(`${platform}: aborting a stand-in child's run sends nothing to the OS and keeps its pid off the exit-time kill list`, async () => {
		const { proc, seen } = standIn();
		const calls = await osCallsFor(FAKE_PID, async () => {
			const run = await startRun(() => proc, () => seen.prompts > 0, { platform });
			assert.equal(rpcGroupPids().has(FAKE_PID), false, "a made-up pid is on the exit-time kill list");
			run.controller.abort();
			await run.done;
		});
		assert.deepEqual(calls, [], "the made-up pid was signalled for real");
		assert.deepEqual(seen.kills, ["SIGTERM"], "the stand-in itself was not ended through its own kill()");
	});

	test(`${platform}: killTree() on a stand-in child sends nothing to the OS`, async () => {
		const { proc, seen } = standIn();
		const calls = await osCallsFor(FAKE_PID, async () => {
			const run = await startRun(() => proc, () => seen.prompts > 0, { platform });
			run.session.killTree();
			await run.done;
		});
		assert.deepEqual(calls, [], "the made-up pid was signalled for real");
		assert.equal(proc.stdin.writableEnded, true, "the session was not closed");
	});
}

test("an injected killFn / execFileFn still gets the stand-in's pid, and the OS still gets nothing", async () => {
	const killed = [];
	const posix = standIn();
	const posixCalls = await osCallsFor(FAKE_PID, async () => {
		const run = await startRun(() => posix.proc, () => posix.seen.prompts > 0, { platform: "linux", killFn: (pid, signal) => killed.push([pid, signal]) });
		run.controller.abort();
		await run.done;
	});
	assert.deepEqual(killed, [[-FAKE_PID, "SIGTERM"]]);
	assert.deepEqual(posixCalls, []);

	const execs = [];
	const win = standIn();
	const winCalls = await osCallsFor(FAKE_PID, async () => {
		const run = await startRun(() => win.proc, () => win.seen.prompts > 0, { platform: "win32", execFileFn: (file, args) => execs.push([file, args]) });
		run.controller.abort();
		await run.done;
	});
	assert.deepEqual(execs, [["taskkill", taskkillArgs(FAKE_PID)]]);
	assert.deepEqual(winCalls, []);
});

test("a real child process behind an injected spawnFn is still signalled through the OS", async () => {
	let child;
	let prompted = false;
	// The recording keeps the group signal from going out, so the child ends through its own kill() (which
	// runChild calls for any injected spawnFn) and, failing that, through the finally below.
	const spawnFn = (_command, _args, spawnOpts) => {
		child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 60000)"], { stdio: spawnOpts.stdio });
		const write = child.stdin.write.bind(child.stdin);
		child.stdin.write = (chunk, ...rest) => {
			if (String(chunk).includes('"type":"prompt"')) prompted = true;
			return write(chunk, ...rest);
		};
		return child;
	};
	try {
		let onExitList = false;
		const calls = await osCalls(async () => {
			const run = await startRun(spawnFn, () => prompted, { platform: "linux" });
			onExitList = rpcGroupPids().has(child.pid);
			run.controller.abort();
			await run.done;
		});
		assert.equal(onExitList, true, "a real child's pid is missing from the exit-time kill list");
		assert.deepEqual(naming(calls, child.pid)[0], { via: "process.kill", pid: -child.pid, signal: "SIGTERM" }, "the real child's group was not signalled");
	} finally {
		try {
			child?.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}
});

test("killRpcTree: osPid false sends nothing; the default still signals the group", async () => {
	const none = await osCallsFor(FAKE_PID, async () => {
		killRpcTree(FAKE_PID, { platform: "linux", osPid: false, setTimer: () => {} });
		killRpcTree(FAKE_PID, { platform: "win32", osPid: false });
	});
	assert.deepEqual(none, []);

	const posix = await osCallsFor(FAKE_PID, async () => {
		killRpcTree(FAKE_PID, { platform: "linux", setTimer: () => {} });
	});
	assert.deepEqual(posix, [{ via: "process.kill", pid: -FAKE_PID, signal: "SIGTERM" }]);

	const win = await osCallsFor(FAKE_PID, async () => {
		killRpcTree(FAKE_PID, { platform: "win32" });
	});
	assert.deepEqual(win, [{ via: "taskkill", args: taskkillArgs(FAKE_PID) }]);
});
