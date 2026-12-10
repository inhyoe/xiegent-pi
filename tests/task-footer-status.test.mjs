import assert from "node:assert/strict";
import { test } from "node:test";
import task from "../extensions/xiegent-task/index.ts";
import { createChildState } from "../extensions/xiegent-task/child-run.ts";
import { createTaskRegistry } from "../extensions/xiegent-task/task-registry.ts";
import { tmpDir } from "./tmp.mjs";

// Adopt live tasks on reload so the real ticker sees deterministic times without spawning a model.
async function reload(t, ui) {
	const cwd = tmpDir("xg-task-footer-");
	let now = 400_000;
	const registry = createTaskRegistry({ send() {} });
	const states = [
		{ target: "agent:backend", model: "provider/nested/gpt-6.2-astra", status: "running", startedAt: now - 295_000 },
		{ target: "agent:reviewer", model: "p/claude-opus-5-5", status: "running", startedAt: now - 62_000, lastEventAt: now - 62_000 },
		{ target: "category:quick", status: "queued" },
	].map((fields) => {
		const state = Object.assign(createChildState({ cwd, label: "\n\0\x1b[31m" + "x".repeat(33_000), prompt: "p", thinking: "medium", ...fields }), fields);
		registry.register({ state, controller: new AbortController(), done: new Promise(() => {}), finish() {} });
		return state;
	});
	registry.stash("reload");
	const handlers = {};
	const tools = {};
	const ctx = { cwd, hasUI: !!ui, mode: ui ? "tui" : "print", ui };
	task({ on(e, fn) { (handlers[e] ??= []).push(fn); }, registerTool(tool) { tools[tool.name] = tool; }, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {} }, { now: () => now, sessionRoot: cwd, codegraphOpts: { baseEnv: {} } });
	const fire = async (e, reason) => { for (const h of handlers[e] ?? []) await h({ reason }, ctx); };
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => fire("session_shutdown", "exit"));
	await fire("session_start", "reload");
	return { states, tools, tick(ms) { now += ms; t.mock.timers.tick(200); } };
}

test("footer publishes all visible tasks in order, advances the spinner, then clears after retention", async (t) => {
	const calls = [];
	const { states, tick } = await reload(t, { notify() {}, setStatus: (...args) => calls.push(args), setWidget() { assert.fail("task progress must not mount a widget"); } });
	assert.deepEqual(calls.at(-1), ["0-xiegent-task", "⠋ t1 backend gpt-6.2-astra 4m55s · ⠋ t2 reviewer claude-opus-5-5 1m02s idle 1m · ⠋ t3 quick queued │"]);
	tick(200);
	assert.match(calls.at(-1)[1], /^⠙ t1 backend /);
	for (const state of states) Object.assign(state, { status: "completed", endedAt: 400_200 });
	tick(200);
	assert.match(calls.at(-1)[1], /^✓ t1 backend gpt-6\.2-astra 4m55s · ✓ t2 reviewer /);
	tick(7800);
	assert.deepEqual(calls.at(-1), ["0-xiegent-task", undefined]);
});

for (const [mode, ui] of [["missing setStatus", { notify() {}, onTerminalInput() {}, setWidget() { assert.fail("no widget fallback"); } }], ["headless", undefined]]) {
	test(`task tracking still works without a footer (${mode})`, async (t) => {
		const { tools, tick } = await reload(t, ui);
		tick(200);
		const output = await tools.task_output.execute("out", { task_id: "t3" });
		assert.match(output.content[0].text, /t3 category:quick/);
	});
}
