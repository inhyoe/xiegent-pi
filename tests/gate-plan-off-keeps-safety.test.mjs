import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "extensions");
const GIT_BEFORE = { nosys: process.env.GIT_CONFIG_NOSYSTEM, global: process.env.GIT_CONFIG_GLOBAL };
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
const { default: xiegentGate } = await import(pathToFileURL(path.join(SRC, "xiegent-guard", "gate", "index.ts")).href);
const { FORCED_GIT_REASON } = await import(pathToFileURL(path.join(SRC, "xiegent-guard", "gate", "gate.ts")).href);
const store = await import(pathToFileURL(path.join(SRC, "shared", "end-review-state.ts")).href);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-plan-off-")));
const repo = path.join(root, "repo").replace(/\\/g, "/");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
after(() => {
	fs.rmSync(root, { recursive: true, force: true });
	for (const [key, value] of [["GIT_CONFIG_NOSYSTEM", GIT_BEFORE.nosys], ["GIT_CONFIG_GLOBAL", GIT_BEFORE.global]]) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});
beforeEach(() => store.resetEndReviewStore());

/** Env for one wiring: lead depth, no Orca worker, end review off unless asked. */
function envWith(extra) {
	const env = { ...process.env, PI_TASK_DEPTH: "0", XIEGENT_ORCA_WORKER: "off", XIEGENT_END_REVIEW: "off", ...extra };
	delete env.ORCA_TERMINAL_HANDLE;
	return env;
}

function wire(extra = {}) {
	const handlers = {};
	const tools = [];
	xiegentGate(
		{
			on: (name, handler) => {
				(handlers[name] ??= []).push(handler);
				return () => {};
			},
			registerTool: (tool) => tools.push(tool.name),
		},
		{ env: envWith(extra) },
	);
	let n = 0;
	return {
		handlers,
		tools,
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: repo }),
	};
}

const FORCED = `[parallel-gate] ${FORCED_GIT_REASON}`;
const FORCED_FORMS = [
	"git push --force origin main",
	"git push -f origin main",
	"git push --force-with-lease origin main",
	"git push origin +main",
	// Branch deletion here is the remote one (`push --delete`): gitForcesOrAmends does not match local `git branch -D`.
	"git push origin --delete feature",
	"git commit --amend -m x",
	"bash -c 'git push --force'",
];

test("forced git is blocked for leads and Orca workers", () => {
	for (const gate of [wire(), wire({ XIEGENT_ORCA_WORKER: "on" })]) {
		for (const command of FORCED_FORMS) {
			assert.deepEqual(gate.call("bash", { command }), { block: true, reason: FORCED }, command);
		}
		assert.equal(gate.call("bash", { command: "git push origin main" }), undefined, "control: a plain push passes");
	}
});

test("a forced push through bg_run is blocked as bash", () => {
	const gate = wire();
	assert.deepEqual(gate.call("bg_run", { command: "git push --force origin main" }), { block: true, reason: FORCED });
	assert.equal(gate.call("bg_run", { command: "git push origin main" }), undefined, "control");
});

test("edit, write and mutating bash pass without a plan", () => {
	const gate = wire();
	const file = path.join(repo, "src.ts");
	assert.equal(gate.call("edit", { path: file, oldText: "a", newText: "b" }), undefined);
	assert.equal(gate.call("write", { path: file, content: "b" }), undefined);
	assert.equal(gate.call("bash", { command: "touch src.ts" }), undefined);
});

test("the end-review block still fires when its own switch is on, and not when it is off", () => {
	store.markPending(store.resolveRepo(repo), { at: Date.now(), taskId: "t1" });
	const gate = wire({ XIEGENT_END_REVIEW: "on" });
	const result = gate.call("bash", { command: "git commit -m x" });
	assert.equal(result?.block, true, JSON.stringify(result));
	assert.match(result.reason, /^\[end-review\] /);
	const reviewOff = wire();
	assert.equal(reviewOff.call("bash", { command: "git commit -m x" }), undefined, "end review off lets the commit through");
	assert.deepEqual(reviewOff.call("bash", { command: "git push -f origin main" }), { block: true, reason: FORCED }, "forced git still blocked");
});

test("no parallel_plan tool, no gate-hint, and only the forced-git guideline", () => {
	const gate = wire();
	assert.deepEqual(gate.tools, []);
	assert.equal(gate.handlers.tool_result, undefined);
	const lines = [];
	const result = gate.handlers.before_agent_start[0]({ prompt: "새 기능을 구현해줘", systemPromptOptions: { promptGuidelines: lines } }, {});
	assert.equal(result, undefined, "no gate-hint message");
	assert.equal(lines.length, 1);
	assert.match(lines[0], /force push, commit --amend, or deleting a remote branch is always blocked/);
	assert.doesNotMatch(lines.join("\n"), /parallel_plan/);
});

test("child depth registers nothing", () => {
	const child = wire({ PI_TASK_DEPTH: "1" });
	assert.deepEqual(child.handlers, {});
	assert.deepEqual(child.tools, []);
});
