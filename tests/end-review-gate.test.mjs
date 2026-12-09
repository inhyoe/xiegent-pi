// End review commit gate (docs/specs/2026-12-09-end-review-design.md §4.3, §5 gate rows), driven through
// the real xiegent-guard gate tool_call handler on a fake pi. Pending marks are planted with markPending;
// repositories are real temp `git init` folders so the target repository is resolved by the real git.
// Each "blocked" case has a control in the same setup that passes (no mark, other repo, or gate off).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "extensions");

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
// hermetic-env.mjs defaults XIEGENT_END_REVIEW to off; the gate runs here, so turn it on and restore it after.
const END_REVIEW_BEFORE = process.env.XIEGENT_END_REVIEW;
process.env.XIEGENT_END_REVIEW = "on";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
const { default: xiegentGate } = await import(pathToFileURL(path.join(SRC, "xiegent-guard", "gate", "index.ts")).href);
const state = await import(pathToFileURL(path.join(SRC, "shared", "end-review-state.ts")).href);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "end-review-gate-")));
after(() => {
	fs.rmSync(root, { recursive: true, force: true });
	if (END_REVIEW_BEFORE === undefined) delete process.env.XIEGENT_END_REVIEW;
	else process.env.XIEGENT_END_REVIEW = END_REVIEW_BEFORE;
});

function initRepo(name) {
	// Forward slashes: the paths are written into bash command text, where a backslash is an escape.
	const dir = path.join(root, name).replace(/\\/g, "/");
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
	return dir;
}
const repoA = initRepo("repo-a");
const repoB = initRepo("repo-b");
const outside = path.join(root, "not-a-repo").replace(/\\/g, "/");
fs.mkdirSync(outside);

/** Opens a mark on the repository `dir` belongs to. */
function pend(dir, taskId = "t3", agyRef) {
	const repo = state.resolveRepo(dir);
	assert.ok(repo, `${dir} must be a repository`);
	state.markPending(repo, { at: Date.now(), taskId, agyRef });
}

/** Wires the gate on a fake pi; `call` runs its real tool_call handler. */
function wire(opts) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: () => {},
	};
	xiegentGate(pi, opts);
	let n = 0;
	return {
		registered: () => handlers.tool_call?.length === 1,
		call: (toolName, input, cwd = repoA, extra = {}) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}`, ...extra }, { cwd }),
	};
}

const REASON = /^\[end-review\] .*has implementer changes with no final review since .*Run one reviewer task over the whole diff/s;
const blocked = (v) => v?.block === true && REASON.test(v.reason);
const bash = (g, command, cwd) => g.call("bash", { command }, cwd);

beforeEach(() => state.resetEndReviewStore());

test("git commit is blocked in a pending repository and passes without a mark", () => {
	const g = wire();
	assert.ok(!blocked(bash(g, "git commit -m x")), "control: no mark");
	pend(repoA);
	const v = bash(g, "git commit -m x");
	assert.ok(blocked(v), JSON.stringify(v));
	assert.match(v.reason, /tasks: t3/);
	assert.ok(!blocked(bash(g, "git add -A && git push origin main")), "add and push are never blocked");
});

test("cd X && git commit targets X, not the session cwd", () => {
	const g = wire();
	pend(repoA);
	assert.ok(blocked(bash(g, `cd ${repoA} && git commit -m x`, repoB)));
	assert.ok(!blocked(bash(g, `cd ${repoB} && git commit -m x`, repoA)), "cd moved the command into the clean repository");
});

test("git -C X targets X; a clean other repository passes", () => {
	const g = wire();
	pend(repoA);
	assert.ok(!blocked(bash(g, `git -C ${repoB} commit -m x`, repoA)));
	assert.ok(!blocked(bash(g, "git -C ../repo-b commit -m x", repoA)), "relative -C resolves from the session cwd");
	assert.ok(blocked(bash(g, `git -C ${repoA} commit -m x`, repoB)));
	assert.ok(blocked(bash(g, "git -C ../repo-a commit -m x", repoB)));
});

test("merge and cherry-pick are blocked, except --abort/--quit/--skip", () => {
	const g = wire();
	pend(repoA, "t3", "refs/xiegent/agy/t3");
	const v = bash(g, "git merge --ff-only refs/xiegent/agy/t3");
	assert.ok(blocked(v), JSON.stringify(v));
	assert.match(v.reason, /refs\/xiegent\/agy\/t3/);
	assert.ok(blocked(bash(g, "git cherry-pick --continue")));
	assert.ok(blocked(bash(g, "git cherry-pick abc1234")));
	assert.ok(blocked(bash(g, "git merge feature")));
	for (const c of ["git merge --abort", "git cherry-pick --abort", "git cherry-pick --quit", "git cherry-pick --skip"]) {
		assert.ok(!blocked(bash(g, c)), c);
	}
	state.resetEndReviewStore();
	assert.ok(!blocked(bash(g, "git merge --ff-only refs/xiegent/agy/t3")), "control: no mark");
});

test("git commit inside a command substitution or after another command is still found", () => {
	const g = wire();
	pend(repoA);
	assert.ok(blocked(bash(g, "git status && git commit -m x")));
	assert.ok(blocked(bash(g, "echo $(git commit -m x)")));
	assert.ok(blocked(bash(g, "timeout 60 git commit -m x")));
	assert.ok(blocked(bash(g, 'git commit -m "$(cat msg.txt)"')), "a message substitution does not hide the commit");
});

test("git commit named only inside quotes is not a git call", () => {
	const g = wire();
	pend(repoA);
	assert.ok(!blocked(bash(g, "echo 'git commit'")));
	assert.ok(!blocked(bash(g, 'echo "git merge main" | wc -c')));
	assert.ok(blocked(bash(g, "git commit -m 'git merge'")), "control: a real commit in the same setup");
});

test("an unknown target repository is blocked by any open mark, and passes with none", () => {
	const g = wire();
	assert.ok(!blocked(bash(g, "git commit -m x", outside)), "control: no mark");
	pend(repoB);
	assert.ok(blocked(bash(g, "git commit -m x", outside)), "cwd outside any repository");
	assert.ok(blocked(bash(g, `git -C ${outside} commit -m x`, repoA)), "-C outside any repository");
	assert.ok(blocked(bash(g, 'cd "$TARGET" && git commit -m x', repoA)), "cd target not readable from the text");
	assert.ok(!blocked(bash(g, "git commit -m x", repoA)), "a known clean repository still passes");
});

test("devops task items are blocked, singly or in a batch", () => {
	const g = wire();
	assert.ok(!blocked(g.call("task", { subagent_type: "devops", prompt: "commit" })), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("task", { subagent_type: "devops", prompt: "commit" })));
	assert.ok(blocked(g.call("task", { tasks: [{ subagent_type: "explore" }, { subagent_type: "devops" }] })));
	assert.ok(blocked(g.call("task", { subagent_type: "devops", cwd: repoA }, repoB)), "top-level cwd");
	assert.ok(blocked(g.call("task", { tasks: [{ subagent_type: "devops", cwd: repoA }] }, repoB)), "item cwd");
	assert.ok(!blocked(g.call("task", { tasks: [{ subagent_type: "devops", cwd: repoB }], cwd: repoA }, repoA)), "item cwd wins over top-level cwd");
	assert.ok(!blocked(g.call("task", { subagent_type: "reviewer", prompt: "review" })));
	assert.ok(!blocked(g.call("task", { subagent_type: "backend", prompt: "x" })));
});

test("task_send to a devops task is blocked; other tasks and unknown ids pass", () => {
	const g = wire();
	state.rememberTask("t2", { target: "agent:devops", cwd: repoA });
	state.rememberTask("t4", { target: "agent:backend", cwd: repoA });
	state.rememberTask("t5", { target: "agent:devops", cwd: repoB });
	assert.ok(!blocked(g.call("task_send", { task_id: "t2", message: "commit" })), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("task_send", { task_id: "t2", message: "commit" })));
	assert.ok(!blocked(g.call("task_send", { task_id: "t4", message: "commit" })));
	assert.ok(!blocked(g.call("task_send", { task_id: "t5", message: "commit" })), "devops task of a clean repository");
	assert.ok(!blocked(g.call("task_send", { task_id: "t99", message: "commit" })));
});

test("bg_run is judged like bash, with its own cwd", () => {
	const g = wire();
	assert.ok(!blocked(g.call("bg_run", { command: "git commit -m x" })), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("bg_run", { command: "git commit -m x" })));
	assert.ok(blocked(g.call("bg_run", { command: "git commit -m x", cwd: repoA }, repoB)));
	assert.ok(!blocked(g.call("bg_run", { command: "git commit -m x", cwd: repoB }, repoA)), "bg_run cwd, not the session cwd");
});

test("a bash call nested in codemode (parentToolCallId) is blocked", () => {
	const g = wire();
	const nested = { toolCallId: "tc2/1", parentToolCallId: "tc2" };
	assert.ok(!blocked(g.call("bash", { command: "git commit -m x" }, repoA, nested)), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("bash", { command: "git commit -m x" }, repoA, nested)));
});

test("XIEGENT_END_REVIEW=off lets everything through", () => {
	const g = wire({ env: { ...process.env, XIEGENT_END_REVIEW: "off" } });
	pend(repoA);
	for (const [tool, input] of [
		["bash", { command: "git commit -m x" }],
		["bash", { command: "git merge --ff-only refs/xiegent/agy/t3" }],
		["bg_run", { command: "git commit -m x" }],
		["task", { subagent_type: "devops" }],
	]) {
		assert.ok(!blocked(g.call(tool, input)), `${tool} ${JSON.stringify(input)}`);
	}
	assert.ok(blocked(wire().call("bash", { command: "git commit -m x" })), "control: the same call blocks with the gate on");
});

test("a sub-agent (PI_TASK_DEPTH >= 1) is not gated", () => {
	pend(repoA);
	const child = wire({ env: { ...process.env, PI_TASK_DEPTH: "1" } });
	assert.equal(child.registered(), false, "the gate does not register below depth 0");
	assert.ok(wire().registered(), "control: the lead registers it");
	assert.ok(blocked(wire().call("bash", { command: "git commit -m x" })));
});
