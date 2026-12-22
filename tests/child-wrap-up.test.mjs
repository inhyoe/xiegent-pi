// A child that runs into its time limit loses its current step, not its work: the step is stopped and the child writes
// its report in one last turn without tools. Real runChild and real guards; only the `pi` process and the timers are fake.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createMailbox, isTimeUp, markTimeUp } from "../extensions/shared/task-mailbox.ts";
import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { WRAP_UP_MESSAGE, WRAP_UP_MS } from "../extensions/xiegent-task/task-notify.ts";

const LIMIT_MS = 30 * 60_000;
const tick = () => new Promise((r) => setImmediate(r));

/** One child with a fake pi: `onCommand(cmd, emit)` answers each RPC command; `fire(ms)` runs the timer armed for ms. */
function startChild(onCommand, timeoutMs = LIMIT_MS) {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-wrap-up-")));
	const commands = [];
	const timers = [];
	const proc = new EventEmitter();
	const stream = () => new EventEmitter();
	Object.assign(proc, { pid: 90_001, exitCode: null, stdout: stream(), stderr: stream(), killed: 0 });
	const emit = (ev) => proc.stdout.emit("data", `${JSON.stringify(ev)}\n`);
	proc.kill = () => {
		proc.killed++;
		if (proc.exitCode !== null) return true;
		proc.exitCode = 143;
		queueMicrotask(() => { proc.emit("exit", 143); proc.emit("close", 143); });
		return true;
	};
	proc.stdin = Object.assign(new EventEmitter(), {
		destroyed: false,
		writableEnded: false,
		write(line) {
			const cmd = JSON.parse(line);
			commands.push(cmd);
			queueMicrotask(() => onCommand(cmd, emit));
			return true;
		},
		end() { this.writableEnded = true; },
	});
	const spec = { label: "l", target: "agent:backend", prompt: "p", systemPrompt: "s", tools: ["read"], cwd, timeoutMs, model: "anthropic/claude-sonnet-5-5" };
	const state = createChildState(spec);
	const done = runChild(spec, state, 4, undefined, () => {}, {
		spawnFn: () => proc,
		killFn: () => {},
		execFileFn: () => ({}),
		setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
		clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
		codegraphOpts: { cwd, homeDir: cwd, pathDirs: [], log: () => {}, baseEnv: { XIEGENT_DOCS_MCP: "off" } },
	});
	return {
		state,
		commands,
		proc,
		async fire(ms) {
			for (let i = 0; i < 20; i++) await tick();
			const t = timers.find((x) => x.ms === ms);
			assert.ok(t, `a timer of ${ms} ms is armed (armed: ${timers.map((x) => x.ms).join(", ")})`);
			timers.splice(timers.indexOf(t), 1);
			t.fn();
		},
		async finished() {
			await done;
			fs.rmSync(cwd, { recursive: true, force: true });
			return state;
		},
	};
}

const message = (stopReason, content) => ({ type: "message_end", message: { role: "assistant", content, stopReason, provider: "anthropic", model: "claude-sonnet-5-5" } });
/** A child in the middle of a long bash call. */
const working = (emit) => {
	emit({ type: "turn_start" });
	emit(message("toolUse", [{ type: "text", text: "Running the tests." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }]));
	emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
};

test("a child stopped at its limit writes its report, and the lead gets it with the timeout", async () => {
	const toolsOff = [];
	const child = startChild((cmd, emit) => {
		if (cmd.type === "abort") return emit({ type: "agent_settled" });
		if (cmd.type !== "prompt") return;
		toolsOff.push(isTimeUp(child.state.mailbox));
		if (cmd.message !== WRAP_UP_MESSAGE) return working(emit);
		emit({ type: "turn_start" });
		emit(message("stop", [{ type: "text", text: "Changed src/a.ts. Tests did not finish." }]));
		emit({ type: "agent_settled" });
	});
	await child.fire(LIMIT_MS);
	const state = await child.finished();
	assert.deepEqual(child.commands.map((c) => c.type), ["prompt", "abort", "prompt"]);
	assert.deepEqual(toolsOff, [false, true], "tools are off for the report turn only");
	assert.equal(state.output, "Changed src/a.ts. Tests did not finish.");
	assert.equal(state.status, "error", "a run cut off at its limit is not a finished one");
	assert.equal(state.error, "timed out after 30 min; it was stopped and then wrote this report");
	assert.equal(state.limit, undefined);
});

test("a child that ends by itself as the limit passes is completed and gets no second prompt", async () => {
	const child = startChild((cmd, emit) => {
		if (cmd.type === "prompt") return working(emit);
		if (cmd.type !== "abort") return;
		emit(message("stop", [{ type: "text", text: "All done." }]));
		emit({ type: "agent_settled" });
	});
	await child.fire(LIMIT_MS);
	const state = await child.finished();
	assert.deepEqual(child.commands.map((c) => c.type), ["prompt", "abort"]);
	assert.equal(state.status, "completed");
	assert.equal(state.output, "All done.");
});

test("a child that does not stop, or does not finish its report, is killed", async () => {
	for (const stops of [false, true]) {
		const child = startChild((cmd, emit) => {
			if (cmd.type === "abort" && stops) return emit({ type: "agent_settled" });
			if (cmd.type === "prompt" && cmd.message !== WRAP_UP_MESSAGE) working(emit);
		});
		await child.fire(LIMIT_MS);
		await child.fire(WRAP_UP_MS);
		const state = await child.finished();
		assert.ok(child.proc.killed > 0);
		assert.equal(state.status, "error");
		assert.equal(state.error, "timed out after 30 min");
		assert.equal(state.output, "Running the tests.", "the last text of the child is kept");
	}
});

test("a child that exits while its step is being stopped is reported as timed out, never as a plain failure a retry would take", async () => {
	const child = startChild((cmd, emit) => {
		if (cmd.type === "prompt") return working(emit);
		if (cmd.type !== "abort") return;
		emit(message("aborted", [{ type: "text", text: "" }]));
		child.proc.exitCode = 1;
		child.proc.emit("exit", 1);
		child.proc.emit("close", 1);
	});
	await child.fire(LIMIT_MS);
	const state = await child.finished();
	assert.deepEqual(child.commands.map((c) => c.type), ["prompt", "abort"]);
	assert.equal(state.status, "error");
	assert.equal(state.error, "timed out after 30 min", "the retrier never retries a timed-out run");
	assert.equal(state.limit, undefined);
});

test("a child that did nothing yet is killed at its limit without a last turn", async () => {
	const child = startChild(() => {});
	await child.fire(LIMIT_MS);
	const state = await child.finished();
	assert.deepEqual(child.commands.map((c) => c.type), ["prompt"]);
	assert.equal(state.error, "timed out after 30 min");
});

test("the child's guard blocks every tool once the time is up, and none before", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-time-up-"));
	try {
		createMailbox(dir);
		const handlers = {};
		registerChildGuards({ on: (name, fn) => ((handlers[name] ??= []).push(fn)) }, { PI_TASK_MAILBOX: dir });
		const read = () => handlers.tool_call.map((fn) => fn({ type: "tool_call", toolName: "read", input: { path: "a.ts" } }, { cwd: process.cwd() })).find((r) => r?.block);
		assert.equal(read(), undefined);
		markTimeUp(dir);
		assert.match(read().reason, /Write your final report now/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
