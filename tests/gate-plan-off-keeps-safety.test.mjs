// XIEGENT_PARALLEL_GATE=off drops only the plan rules (README switch table: "Requiring a plan before file
// changes"). The forced-git block, the end-review block and the lead-only rule stay exactly as with the switch on.
// Each case runs the real gate on a fake pi with the switch off and, where a block is expected, compares it with
// the same call made with the switch on.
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
	if (extra.XIEGENT_PARALLEL_GATE === undefined) delete env.XIEGENT_PARALLEL_GATE;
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

const OFF = { XIEGENT_PARALLEL_GATE: "off" };
const FORCED = `[parallel-gate] ${FORCED_GIT_REASON}`;
const FORCED_FORMS = [
	"git push --force origin main",
	"git push -f origin main",
	"git push --force-with-lease origin main",
	"git push origin +main",
	// Branch deletion here is the remote one (`push --delete`): gitForcesOrAmends does not match local `git branch -D`.
	"git push origin --delete feature",
	"git commit --amend -m x",
];

test("switch off: every forced-git form is blocked with the same reason as with the switch on", () => {
	const off = wire(OFF);
	const on = wire();
	for (const command of FORCED_FORMS) {
		const offResult = off.call("bash", { command });
		assert.deepEqual(offResult, { block: true, reason: FORCED }, command);
		assert.deepEqual(offResult, on.call("bash", { command }), `${command}: off and on agree`);
	}
	assert.equal(off.call("bash", { command: "git push origin main" }), undefined, "control: a plain push passes");
});

test("switch off: a forced push through bg_run is blocked as bash", () => {
	const off = wire(OFF);
	assert.deepEqual(off.call("bg_run", { command: "git push --force origin main" }), { block: true, reason: FORCED });
	assert.equal(off.call("bg_run", { command: "git push origin main" }), undefined, "control");
});

test("switch off: an edit with no plan passes, while the switch on blocks it", () => {
	const input = { path: path.join(repo, "src.ts"), oldText: "a", newText: "b" };
	assert.equal(wire(OFF).call("edit", input), undefined);
	const onResult = wire().call("edit", input);
	assert.equal(onResult?.block, true, "control: the plan rule blocks with the switch on");
	assert.match(onResult.reason, /^\[parallel-gate\]/);
});

test("switch off: the end-review block still fires when its own switch is on, and not when it is off", () => {
	store.markPending(store.resolveRepo(repo), { at: Date.now(), taskId: "t1" });
	const off = wire({ ...OFF, XIEGENT_END_REVIEW: "on" });
	const offResult = off.call("bash", { command: "git commit -m x" });
	assert.equal(offResult?.block, true, JSON.stringify(offResult));
	assert.match(offResult.reason, /^\[end-review\] /);
	assert.deepEqual(offResult, wire({ XIEGENT_END_REVIEW: "on" }).call("bash", { command: "git commit -m x" }), "off and on agree");
	const bothOff = wire(OFF);
	assert.equal(bothOff.call("bash", { command: "git commit -m x" }), undefined, "end review off lets the commit through");
	assert.deepEqual(bothOff.call("bash", { command: "git push -f origin main" }), { block: true, reason: FORCED }, "forced git still blocked");
});

test("switch off: no parallel_plan tool, no gate-hint, and only the forced-git guideline", () => {
	const off = wire(OFF);
	assert.deepEqual(off.tools, []);
	assert.equal(off.handlers.tool_result, undefined);
	const lines = [];
	const result = off.handlers.before_agent_start[0]({ prompt: "새 기능을 구현해줘", systemPromptOptions: { promptGuidelines: lines } }, {});
	assert.equal(result, undefined, "no gate-hint message");
	assert.equal(lines.length, 1);
	assert.match(lines[0], /force push, commit --amend, or branch deletion is always blocked/);
	assert.doesNotMatch(lines.join("\n"), /parallel_plan/);

	const on = wire();
	assert.deepEqual(on.tools, ["parallel_plan"], "control: the switch on registers the tool");
	const onLines = [];
	const hint = on.handlers.before_agent_start[0]({ prompt: "새 기능을 구현해줘", systemPromptOptions: { promptGuidelines: onLines } }, {});
	assert.ok(hint?.message?.content.startsWith("[gate-hint]"), "control: the switch on sends the hint");
	assert.ok(onLines.includes(lines[0]), "the kept line is the same line the switch on adds");
});

test("child depth registers nothing, with the switch off or on", () => {
	for (const extra of [{ ...OFF, PI_TASK_DEPTH: "1" }, { PI_TASK_DEPTH: "1" }]) {
		const child = wire(extra);
		assert.deepEqual(child.handlers, {}, JSON.stringify(extra));
		assert.deepEqual(child.tools, []);
	}
});
