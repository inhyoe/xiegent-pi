// Live-checkout guard: the main-worktree probe of the live root (inhyoe/xiegent-pi#149 security review, finding 1;
// lead item 190). pi wires the guard once per session and keeps the live root's answer. A probe whose git ran into
// the timeout gave no answer: holding a false switched the live guard off for the rest of the session. Now a standard
// main worktree is read from the filesystem with no git at all, and a root only git can classify (here a
// --separate-git-dir checkout) is protected while git does not answer and asked again on the next tool call.
// A slow or failing git is simulated through the `gitProbe` argument of guardrailsExtension (no environment seam).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { guardrailsExtension } from "../extensions/xiegent-guard/guardrails/index.ts";
import { tmpDir } from "./tmp.mjs";

/** A git that answers slowly on a loaded machine still answers: the real-git cases wait this long. */
const ANSWER_TIMEOUT_MS = 60_000;

const slash = (p) => p.replace(/\\/g, "/");
const realGit = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true });

/** The real git, in the probe's result shape. */
function realProbe(args, cwd, timeoutMs) {
	// The guard's timeout is checked elsewhere; a loaded test machine must not turn a real answer into "unknown" here.
	const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: Math.max(timeoutMs, ANSWER_TIMEOUT_MS), windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
	return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { errorCode: r.error.code ?? "ERROR" } : {}) };
}

/**
 * A standard live main worktree with one commit, a linked worktree of it, a folder that is no repository, and a
 * --separate-git-dir main checkout (its `.git` is a file with no commondir behind it, so only git can classify it).
 */
function fixture() {
	const base = tmpDir("live-probe-");
	const live = path.join(base, "xiegent-pi");
	const wt = path.join(base, "wt", "feature");
	const plain = path.join(base, "plain");
	const sep = path.join(base, "sep-live");
	fs.mkdirSync(live, { recursive: true });
	fs.mkdirSync(plain, { recursive: true });
	fs.mkdirSync(path.dirname(wt), { recursive: true });
	realGit(live, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	realGit(live, "add", "-A");
	realGit(live, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
	realGit(live, "worktree", "add", "-q", "-b", "feature", wt);
	realGit(base, "init", "-q", "-b", "main", "--separate-git-dir", path.join(base, "sep-gitdir"), sep);
	fs.writeFileSync(path.join(sep, "README.md"), "sep\n");
	return { live, wt, plain, sep };
}

/** guardrails wired on a fake pi; returns a tool_call runner. */
function wire(opts) {
	const handlers = [];
	guardrailsExtension({ child: false, ...opts })({
		on(name, fn) {
			if (name === "tool_call") handlers.push(fn);
		},
		registerCommand() {},
	});
	return async (toolName, input, cwd) => {
		for (const fn of handlers) {
			const res = await fn({ toolName, input, toolCallId: "c1" }, { cwd });
			if (res && res.block) return "block";
		}
		return "allow";
	};
}

/** Blocks this thread for `ms` (a git that has not answered yet). */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test("a probe that ran into the git timeout keeps the live root protected and is asked again until git answers", async () => {
	const { sep, wt } = fixture();
	let slow = true;
	let slowCalls = 0;
	let probes = 0;
	const call = wire({
		liveRoot: sep,
		gitProbe: (args, cwd, timeoutMs) => {
			probes++;
			if (!slow) return realProbe(args, cwd, timeoutMs);
			slowCalls++;
			sleepSync(50);
			return { status: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };
		},
	});
	const liveWrite = `echo x > ${slash(sep)}/x`;
	assert.equal(await call("bash", { command: liveWrite }, wt), "block", "bash write into live while git does not answer");
	assert.equal(await call("edit", { path: path.join(sep, "README.md") }, wt), "block", "edit of a live file while git does not answer");
	assert.equal(slowCalls, 2, "a timed-out probe is no answer: the next tool call asks again");
	slow = false;
	assert.equal(await call("bash", { command: liveWrite }, wt), "block", "bash write into live after git recovers");
	assert.equal(await call("edit", { path: path.join(sep, "README.md") }, wt), "block", "edit of a live file after git recovers");
	assert.equal(await call("bash", { command: `git -C ${slash(sep)} commit -am x` }, wt), "block", "git commit in live after git recovers");
	assert.equal(probes, 3, "git's real answer is kept: no probe after the first answered one");
	assert.equal(await call("bash", { command: "ls -la" }, wt), "allow", "an ordinary read stays allowed");
});

test("git that cannot start or answers oddly keeps the live root protected (fail closed), ordinary commands allowed", async () => {
	const { sep, wt, plain } = fixture();
	for (const [label, result] of [
		["spawn failure", { status: null, stdout: "", stderr: "", errorCode: "ENOENT" }],
		["dubious ownership", { status: 128, stdout: "", stderr: "fatal: detected dubious ownership in repository at 'x'\n" }],
		["one line of output", { status: 0, stdout: ".git\n", stderr: "" }],
		["an unexpected exit", { status: 1, stdout: "", stderr: "" }],
	]) {
		const call = wire({ liveRoot: sep, gitProbe: () => result });
		assert.equal(await call("bash", { command: `echo x > ${slash(sep)}/x` }, wt), "block", `${label}: live write`);
		assert.equal(await call("bash", { command: `cat ${slash(sep)}/README.md` }, wt), "allow", `${label}: read of a live file`);
		assert.equal(await call("bash", { command: `echo x > ${slash(plain)}/x` }, wt), "allow", `${label}: write outside live`);
	}
	const throwing = wire({
		liveRoot: sep,
		gitProbe: () => {
			throw new Error("probe broke");
		},
	});
	assert.equal(await throwing("bash", { command: `echo x > ${slash(sep)}/x` }, wt), "block", "a throwing probe: live write");
});

test("a standard main live root is classified without git and blocks live writes", async () => {
	const { live, wt } = fixture();
	let probes = 0;
	const call = wire({
		liveRoot: live,
		gitProbe: (args, cwd, timeoutMs) => {
			probes++;
			return realProbe(args, cwd, timeoutMs);
		},
	});
	const liveWrite = `echo x > ${slash(live)}/x`;
	for (let i = 0; i < 5; i++) assert.equal(await call("bash", { command: liveWrite }, wt), "block");
	assert.equal(probes, 0, "no git process for a standard main worktree");
});

test("a live root git confirms as the main worktree is probed once per session", async () => {
	const { sep, wt } = fixture();
	let probes = 0;
	const call = wire({
		liveRoot: sep,
		gitProbe: (args, cwd, timeoutMs) => {
			probes++;
			return realProbe(args, cwd, timeoutMs);
		},
	});
	const liveWrite = `echo x > ${slash(sep)}/x`;
	assert.equal(await call("bash", { command: liveWrite }, wt), "block");
	assert.equal(probes, 1, "the --separate-git-dir root needs git once");
	for (let i = 0; i < 5; i++) assert.equal(await call("bash", { command: liveWrite }, wt), "block");
	assert.equal(probes, 1, "no git probe after the first tool call");
});

test("a live root that is not a main worktree (linked worktree, no repository) is allowed, without git", async () => {
	const { wt, plain } = fixture();
	for (const root of [wt, plain]) {
		let probes = 0;
		const call = wire({
			liveRoot: root,
			gitProbe: (args, cwd, timeoutMs) => {
				probes++;
				return realProbe(args, cwd, timeoutMs);
			},
		});
		const write = `echo x > ${slash(root)}/x`;
		assert.equal(await call("bash", { command: write }, plain), "allow", `${path.basename(root)}: not a live main worktree`);
		for (let i = 0; i < 5; i++) await call("bash", { command: write }, plain);
		assert.equal(probes, 0, `${path.basename(root)}: classified from the filesystem, no git probe`);
	}
});

test("non-mutating tools and /allow-live-edit on do not run the live git probe when the verdict is unknown", async () => {
	const { sep, wt, plain } = fixture();
	let probes = 0;
	const handlers = [];
	const commands = {};
	guardrailsExtension({
		child: false,
		liveRoot: sep,
		gitProbe: () => {
			probes++;
			return { status: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };
		},
	})({
		on(name, fn) {
			if (name === "tool_call") handlers.push(fn);
		},
		registerCommand(name, def) {
			commands[name] = def;
		},
	});
	const call = async (toolName, input) => {
		for (const fn of handlers) {
			const res = await fn({ toolName, input, toolCallId: "c1" }, { cwd: wt });
			if (res && res.block) return "block";
		}
		return "allow";
	};
	assert.equal(await call("read", { path: path.join(sep, "README.md") }), "allow");
	assert.equal(await call("grep", { pattern: "sep", path: sep }), "allow");
	assert.equal(await call("ls", { path: plain }), "allow");
	assert.equal(probes, 0, "non-mutating tools must not trigger live() git probe");

	await commands["allow-live-edit"].handler("on", {});
	assert.equal(await call("edit", { path: path.join(sep, "README.md") }), "allow");
	assert.equal(await call("write", { path: path.join(sep, "new.txt"), content: "x" }), "allow");
	assert.equal(await call("bash", { command: `echo x > ${slash(sep)}/x` }), "allow");
	assert.equal(probes, 0, "/allow-live-edit on must not trigger live() git probe");

	await commands["allow-live-edit"].handler("off", {});
	assert.equal(await call("bash", { command: `echo x > ${slash(sep)}/x` }), "block");
	assert.equal(probes, 1, "re-enabling live guard probes once on a mutating tool");
});
