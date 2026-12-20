import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import task from "../extensions/xiegent-task/index.ts";
import { tmpDir } from "./tmp.mjs";

const first = { input: 100, output: 50, cacheRead: 1000, cacheWrite: 0, cost: { total: 0.01 } };
const params = { subagent_type: "explore", description: "Measure a child", prompt: "Answer PASS.", thinking: "low", single_reason: "One answer confirms usage accounting." };
const next = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(15000) });

fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "xiegent-task.json"), JSON.stringify({
	agents: { explore: { model: "p/group/m", fallback: ["p/group/backup"], timeoutMinutes: 0.05 } }, retries: 1,
}));

function fakeChild(events, args) {
	const ref = args[args.indexOf("--model") + 1];
	const slash = ref.indexOf("/");
	const proc = new EventEmitter();
	Object.assign(proc, { exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
	const line = (event) => proc.stdout.write(JSON.stringify(event) + "\n");
	proc.kill = () => {
		if (proc.exitCode !== null) return true;
		proc.exitCode = 1;
		proc.stdout.end();
		proc.stderr.end();
		queueMicrotask(() => { proc.emit("exit", 1); proc.emit("close", 1); });
		return true;
	};
	proc.stdin.on("data", (chunk) => {
		if (JSON.parse(String(chunk)).type !== "prompt") return;
		events.emit("prompt", {
			answer: (usage = first, stopReason = "stop") => line({ type: "message_end", message: {
				role: "assistant", provider: ref.slice(0, slash), model: ref.slice(slash + 1), stopReason, usage,
				content: [{ type: "text", text: "PASS" }],
			} }),
			settle: () => line({ type: "agent_settled" }),
			proc,
		});
	});
	return proc;
}

async function lead(t, { cwd = tmpDir("xg-usage-"), reason = "startup", events = new EventEmitter(), withUsage = true, hasUI = true } = {}) {
	const records = [];
	const tools = {};
	const handlers = {};
	const ctx = { cwd, hasUI, mode: hasUI ? "tui" : "print", ui: { notify() {} } };
	task({
		on: (event, fn) => (handlers[event] ??= []).push(fn),
		registerTool: (tool) => { tools[tool.name] = tool; },
		registerCommand() {},
		registerMessageRenderer() {},
		sendMessage(message) { if (message.customType === "xiegent-task:completion") events.emit("completion", message); },
		...(withUsage ? { appendUsage(record) { records.push(record); events.emit("usage", record); } } : {}),
	}, { spawnFn: (_command, args) => fakeChild(events, args), sessionRoot: cwd, codegraphOpts: { baseEnv: {}, pathDirs: [] } });
	const fire = async (event, why) => { for (const fn of handlers[event] ?? []) await fn({ reason: why }, ctx); };
	t.after(() => fire("session_shutdown", "exit"));
	await fire("session_start", reason);
	return { events, records, fire, cwd, call: (tool, args) => tools[tool].execute("call", args, undefined, undefined, ctx) };
}

function expected(id, input, output, cacheRead, cacheWrite, total) {
	return {
		kind: "subagent", provider: "p", model: "group/m", note: `${id} agent:explore`,
		usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } },
	};
}

async function start(app) {
	const prompted = next(app.events, "prompt");
	const result = await app.call("task", params);
	const [child] = await prompted;
	return { ...child, id: result.details.background[0] };
}

async function finish(app, child, usage, stopReason) {
	const completed = next(app.events, "completion");
	child.answer(usage, stopReason);
	child.settle();
	return (await completed)[0];
}

test("the lead session records a finished child's model usage once", async (t) => {
	const app = await lead(t);
	const child = await start(app);
	await finish(app, child);
	assert.deepEqual(app.records, [expected(child.id, 100, 50, 1000, 0, 0.01)]);
});

test("a continued child records only new usage, and a zero delta is skipped", async (t) => {
	const app = await lead(t);
	const child = await start(app);
	await finish(app, child);
	for (const usage of [{ input: 17, output: 9, cacheRead: 25, cacheWrite: 3, cost: { total: 0.01 } }, {}]) {
		const prompted = next(app.events, "prompt");
		const result = await app.call("task_send", { task_id: child.id, message: "Answer PASS again." });
		assert.match(result.content[0].text, /Follow-up started/);
		const [followUp] = await prompted;
		assert.equal(followUp.proc, child.proc);
		await finish(app, followUp, usage);
	}
	assert.deepEqual(app.records, [expected(child.id, 100, 50, 1000, 0, 0.01), expected(child.id, 17, 9, 25, 3, 0.01)]);
});

test("a cancelled child records partial usage without a completion notification", async (t) => {
	const app = await lead(t);
	const child = await start(app);
	let completions = 0;
	app.events.on("completion", () => completions++);
	child.answer();
	const exited = once(child.proc, "close");
	const result = await app.call("task_cancel", { task_id: child.id });
	assert.match(result.content[0].text, /Cancelled/);
	await exited;
	await setImmediate();
	assert.deepEqual(app.records, [expected(child.id, 100, 50, 1000, 0, 0.01)]);
	assert.equal(completions, 0);
});

test("an errored child records partial usage once, attributed to the final fallback", async (t) => {
	const app = await lead(t);
	const child = await start(app);
	const retried = next(app.events, "prompt");
	child.answer(first, "error");
	child.settle();
	const [fallback] = await retried;
	assert.deepEqual(app.records, []);
	assert.match((await finish(app, fallback, first, "error")).content, /status="error"/);
	assert.deepEqual(app.records, [{ ...expected(child.id, 200, 100, 2000, 0, 0.02),
		model: "group/backup", note: `${child.id} agent:explore (all attempts attributed to the final model)`,
	}]);
});

test("cancelling a queued fallback attributes usage to the attempt that ran", async (t) => {
	const app = await lead(t);
	const child = await start(app);
	let furtherPrompts = 0;
	app.events.on("prompt", () => furtherPrompts++);
	child.answer(first, "error");
	child.settle();
	await setImmediate();
	const status = await app.call("task_output", { task_id: child.id });
	assert.match(status.content[0].text, /status=queued/);
	const recorded = next(app.events, "usage");
	await app.call("task_cancel", { task_id: child.id });
	await recorded;
	assert.equal(furtherPrompts, 0);
	assert.deepEqual(app.records, [{ ...expected(child.id, 100, 50, 1000, 0, 0.01),
		note: `${child.id} agent:explore (all attempts attributed to the final model)`,
	}]);
});

test("a timed-out child records partial usage", async (t) => {
	const app = await lead(t);
	const child = await start(app);
	const completed = next(app.events, "completion");
	child.answer();
	assert.match((await completed)[0].content, /timed out/);
	assert.deepEqual(app.records, [expected(child.id, 100, 50, 1000, 0, 0.01)]);
});

test("an older pi host without appendUsage still delivers completion", async (t) => {
	const app = await lead(t, { withUsage: false });
	const child = await start(app);
	assert.match((await finish(app, child)).content, /status="completed"/);
});

test("usage from a child that finishes during reload is recorded only by the adopter", async (t) => {
	const retired = await lead(t);
	const child = await start(retired);
	await retired.fire("session_shutdown", "reload");
	child.answer();
	child.settle();
	await setImmediate();
	assert.deepEqual(retired.records, []);
	const active = await lead(t, { cwd: retired.cwd, reason: "reload" });
	assert.deepEqual(active.records, [expected(child.id, 100, 50, 1000, 0, 0.01)]);
	await active.fire("session_shutdown", "reload");
	const reloaded = await lead(t, { cwd: active.cwd, reason: "reload" });
	assert.deepEqual(reloaded.records, []);
});

test("a headless lead records usage before returning the child result", async (t) => {
	const app = await lead(t, { hasUI: false });
	const prompted = next(app.events, "prompt");
	const result = app.call("task", params);
	const [child] = await prompted;
	child.answer();
	child.settle();
	const [state] = (await result).details.children;
	assert.deepEqual(app.records, [expected(state.id ?? "call/1", 100, 50, 1000, 0, 0.01)]);
});
