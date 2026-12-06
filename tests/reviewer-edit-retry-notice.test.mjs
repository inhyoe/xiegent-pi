// Reviewer small-edit permissions, retry/notice side (spec 2026-11-09-reviewer-small-fix-design.md):
// R5 (retry.ts stops treating an edit-capable child as read-only), R7's childEnv side (retry.ts forwards
// spec.editLimit into the child environment), and R9 (task-registry.ts adds the working-tree block to a
// limited-edit child's completion notification). Both modules are driven through their real exported
// functions with fake hooks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyUsage } from "../extensions/xiegent-task/child-run.ts";
import { childEnv, createRetrier, limitKind, RESUME_NOTE } from "../extensions/xiegent-task/retry.ts";
import { createTaskRegistry } from "../extensions/xiegent-task/task-registry.ts";

const LABEL = "Working tree at completion (may include other workers' changes):";
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- R5: retry judgement

/** A retrier whose runChild is a script; each entry is one attempt's outcome. */
function load(script) {
	const calls = [];
	const rests = new Map();
	const runChild = async (spec, state) => {
		const step = script[calls.length] ?? { ok: true };
		calls.push({ model: spec.model, prompt: spec.prompt });
		state.usage.toolCalls += step.tools ?? 0;
		Object.assign(state, step.ok ? { status: "completed", output: "done" } : { status: "error", error: step.error, limit: limitKind(step.error) });
		return state;
	};
	const isDone = (s) => ["completed", "error", "cancelled"].includes(s.status);
	const { runWithRetry } = createRetrier({ runChild, rests, maskModel: (x) => x, isDone });
	return { runWithRetry, rests, calls };
}
const spec = (over = {}) => ({ label: "t", target: "agent:reviewer", prompt: "check it", tools: ["read", "edit", "bash"], model: "A", fallback: ["B"], ...over });
const state = () => ({ status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 });

test("R5: an edit-capable spec with a bash allow-list is not read-only, so a plain error after a tool call is not retried", async () => {
	// Spec R5: readOnly is false when tools has edit or write, even with bashAllow set.
	const r = load([{ error: "exit code 1", tools: 1 }, { ok: true }]);
	const s = await r.runWithRetry(spec({ bashAllow: "git status" }), state(), 1, 3, undefined, () => {});
	assert.equal(s.status, "error");
	assert.deepEqual(r.calls.map((c) => c.model), ["A"], "no second attempt: the child could have edited files");

	// Control through the same harness: dropping edit restores today's retry.
	const control = load([{ error: "exit code 1", tools: 1 }, { ok: true }]);
	const cs = await control.runWithRetry(spec({ bashAllow: "git status", tools: ["read", "bash"] }), state(), 1, 3, undefined, () => {});
	assert.equal(cs.status, "completed");
	assert.deepEqual(control.calls.map((c) => c.model), ["A", "B"], "an edit-less child with a bash allow-list keeps today's retry");
});

test("R5: write is edit-capable too", async () => {
	const r = load([{ error: "exit code 1", tools: 1 }, { ok: true }]);
	const s = await r.runWithRetry(spec({ bashAllow: "git status", tools: ["read", "write"] }), state(), 1, 3, undefined, () => {});
	assert.equal(s.status, "error");
	assert.deepEqual(r.calls.map((c) => c.model), ["A"]);
});

test("R5: a usage limit after tool calls on an edit-capable model switches model with the resume note", async () => {
	// The edited branch: the next model's prompt warns that files may already be changed.
	const r = load([{ error: "429 usage limit", tools: 2 }, { ok: true }]);
	const s = await r.runWithRetry(spec(), state(), 1, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B"], "the usage-limit switch does not spend a retry");
	assert.equal(r.calls[0].prompt, "check it");
	assert.ok(r.calls[1].prompt.endsWith(RESUME_NOTE), `expected the resume note, got: ${r.calls[1].prompt}`);
});

test("R5: an edit-less reviewer spec keeps today's retry and gets no resume note on a plain error", async () => {
	const r = load([{ error: "exit code 1", tools: 1 }, { ok: true }]);
	const s = await r.runWithRetry(spec({ tools: ["read", "grep", "find", "ls", "bash"], bashAllow: "git status" }), state(), 1, 3, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B"]);
	assert.equal(r.calls[1].prompt, "check it", "a read-only child edited nothing, so no resume note");
});

// ---------------------------------------------------------------- R7: childEnv

test("R7: childEnv passes spec.editLimit through to the child environment", () => {
	const base = {};
	const small = childEnv({ tmpDir: "/tmp/t", spec: { editLimit: "small" }, depth: 0, env: base });
	assert.equal(small.PI_TASK_EDIT_LIMIT, "small");
	const none = childEnv({ tmpDir: "/tmp/t", spec: {}, depth: 0, env: base });
	assert.equal(none.PI_TASK_EDIT_LIMIT, "");
	// The new passthrough leaves the existing child-env fields alone.
	assert.equal(small.PI_TASK_DEPTH, "1");
	assert.equal(none.PI_TASK_DEPTH, "1");
});

// ---------------------------------------------------------------- R9: completion notice

/** Fake 500 ms flush timer: fire() runs everything queued. */
function fakeTimers() {
	let due = [];
	return {
		setTimer: (fn) => (due.push(fn), due.length),
		clearTimer: () => {},
		fire: () => {
			const fns = due;
			due = [];
			for (const fn of fns) fn();
		},
	};
}

function harness(extraHooks = {}) {
	const sent = [];
	const timers = fakeTimers();
	const reg = createTaskRegistry({
		send: (m) => sent.push(m),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		...extraHooks,
	});
	return { reg, sent, timers };
}

/** Registers one running task (the parts index.ts startBackground builds) and returns it. */
function start(h, label = "work", target = "agent:backend", cwd = "/work/item", editLimit = undefined) {
	let finish;
	const done = new Promise((r) => (finish = r));
	const state = { label, prompt: "p", cwd, target, editLimit, status: "running", output: "", error: undefined, items: [], usage: emptyUsage(), failures: 0, startedAt: undefined, endedAt: undefined, lastEventAt: undefined };
	return h.reg.register({ state, controller: new AbortController(), done, finish });
}

async function flushUntil(h, count, ms = 5000) {
	for (const end = Date.now() + ms; h.sent.length < count; ) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${count} sent message(s), got ${h.sent.length}`);
		await tick();
		await sleep(5);
		h.timers.fire();
	}
	h.timers.fire();
}

async function complete(h, t, output = "Done: x") {
	const before = h.sent.length;
	Object.assign(t.state, { status: "completed", output, endedAt: Date.now() });
	h.reg.settle(t);
	await flushUntil(h, before + 1);
}

test("R9: a limited-edit reviewer completion carries the working-tree block, collected once", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## main\n M tests/a.test.mjs\n";
		},
	});
	const t = start(h, "check", "agent:reviewer", "/work/review", "small");
	await complete(h, t, "Reviewed");
	assert.deepEqual(calls, ["/work/review"]);
	assert.ok(h.sent[0].content.includes(`Reviewed\n\n${LABEL}\n## main\n M tests/a.test.mjs\n`), h.sent[0].content);
});

test("R9: a reviewer without editLimit still gets no block and no runner call", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## main\n M a.ts\n";
		},
	});
	const t = start(h, "check", "agent:reviewer", "/work/review");
	await complete(h, t, "Reviewed");
	assert.deepEqual(calls, [], "an edit-less reviewer must not trigger a git status");
	assert.equal(h.sent[0].content.includes(LABEL), false, h.sent[0].content);
});

test("R9: implementer completions are unchanged (backend runs the runner once)", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## main\n?? new.ts\n";
		},
	});
	const t = start(h, "work", "agent:backend", "/work/item");
	await complete(h, t);
	assert.deepEqual(calls, ["/work/item"]);
	assert.ok(h.sent[0].content.includes(`${LABEL}\n## main\n?? new.ts`), h.sent[0].content);
});
