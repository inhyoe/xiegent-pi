import assert from "node:assert/strict";
import { progressWidget } from "./progress-widget.mjs";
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

test("progress widget publishes one row per task in order, advances the spinner, then clears after retention", async (t) => {
	const widget = progressWidget();
	const statuses = [];
	let placement;
	const { states, tick } = await reload(t, {
		notify() {},
		setWidget(key, content, options) {
			if (key === "xiegent-task" && content) placement = options?.placement;
			widget.setWidget(key, content);
		},
		setStatus(key) { statuses.push(key); },
	});
	assert.equal(placement, "belowEditor");
	assert.equal(widget.read(), " ⠋ t1 · backend · gpt-6.2-astra:medium · 4m55s\n ⠋ t2 · reviewer · claude-opus-5-5:medium · 1m02s · idle 1m\n ⠋ t3 · quick · queued");
	tick(200);
	assert.match(widget.read(), /^ ⠙ t1 · backend · /);
	for (const state of states) Object.assign(state, { status: "completed", endedAt: 400_200 });
	tick(200);
	assert.match(widget.read(), /^ ✓ t1 · backend · gpt-6\.2-astra:medium · 4m55s\n ✓ t2 · reviewer · /);
	tick(7800);
	assert.equal(widget.read(), undefined);
	assert.ok(!statuses.includes("0-xiegent-task"), "task progress must not use the footer status");
});

test("progress widget shows tool calls and output tokens per second", async (t) => {
	const widget = progressWidget();
	const { states, tick } = await reload(t, { notify() {}, setWidget: widget.setWidget });
	Object.assign(states[0].usage, { toolCalls: 2, output: 84, genMs: 2000 });
	tick(200);
	assert.equal(widget.read().split("\n")[0], " ⠙ t1 · backend · gpt-6.2-astra:medium · 2 tools · 42 tok/s · 4m55s");
});

for (const [mode, ui] of [["missing setWidget", { notify() {}, onTerminalInput() {} }], ["headless", undefined]]) {
	test(`task tracking still works without a widget (${mode})`, async (t) => {
		const { tools, tick } = await reload(t, ui);
		tick(200);
		const output = await tools.task_output.execute("out", { task_id: "t3" });
		assert.match(output.content[0].text, /t3 category:quick/);
	});
}

test("task_output exposes the next page through the registered tool", async (t) => {
	const { tools, states } = await reload(t);
	Object.assign(states[0], { label: "scan", status: "completed", output: "한".repeat(18000) + "Open: pending" });
	const read = async (args) => (await tools.task_output.execute("read", args)).content[0].text;
	const first = await read({ task_id: "t1" });
	const cursor = first.match(/cursor="([^"]+)"/)?.[1];
	assert.ok(cursor);
	assert.ok(!first.includes("Open: pending"));
	assert.ok((await read({ task_id: "t1", cursor })).endsWith("Open: pending"));
	await assert.rejects(read({ task_id: "j1", cursor }), /cursor/);
});
