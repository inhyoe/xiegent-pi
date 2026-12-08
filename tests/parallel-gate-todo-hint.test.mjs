// The todo hint on parallel_plan, in the real parallel-gate factory (extensions/xiegent-guard/gate/index.ts) on a fake
// pi (retro 2026-12-08, the third time the lead tracked many steps without a todo): a plan with two or more parts gets
// one `[todo-hint]` line when the session's last todo snapshot has no open item, and none when a todo is open, when
// the plan has one part, or when the session cannot be read. Removing the hint makes the first case fail.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts");

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const mod = await import(pathToFileURL(INDEX_PATH).href);
const xiegentGate = mod.default;

const { formatPlan, validatePlan } = await import("../extensions/xiegent-guard/gate/gate.ts");
function expectedPlan(parts) {
	const result = validatePlan({ parts }, new Date());
	assert.ok(result.ok);
	return formatPlan(result.plan, []);
}

const CWD = path.resolve("/repo");
const TWO_PARTS = [
	{ id: "P1", role: "backend", summary: "api", files: ["src/api.ts"] },
	{ id: "P2", role: "lead", summary: "docs", files: [] },
];

/** A todo tool result as the session records it: `details.tasks` is the whole list after the call. */
const todoResult = (tasks) => ({ type: "message", message: { role: "toolResult", toolName: "todo", isError: false, content: [{ type: "text", text: "ok" }], details: { tasks } } });

/** Runs parallel_plan on a fresh gate whose session branch is `branch` (or a ctx without a session when undefined). */
async function planText(parts, branch, env = {}) {
	const tools = {};
	const pi = { on: () => () => {}, registerTool: (tool) => (tools[tool.name] = tool) };
	xiegentGate(pi, { env });
	const ctx = branch === undefined ? { cwd: CWD } : { cwd: CWD, sessionManager: { getBranch: () => branch } };
	return (await tools.parallel_plan.execute("p1", { parts }, undefined, undefined, ctx)).content[0].text;
}

test("a two-part plan with no todo at all, or with every todo done, gets the hint", async () => {
	for (const [name, branch] of [
		["no todo call", []],
		["all completed", [todoResult([{ id: 1, subject: "a", status: "completed" }, { id: 2, subject: "b", status: "deleted" }])]],
		["an older open list later finished", [todoResult([{ id: 1, subject: "a", status: "pending" }]), todoResult([{ id: 1, subject: "a", status: "completed" }])]],
	]) {
		const text = await planText(TWO_PARTS, branch);
		assert.match(text, /^\[todo-hint\] /m, `${name}: the hint line is there`);
		assert.equal(text, `${expectedPlan(TWO_PARTS)}\n\n${mod.TODO_HINT}`, `${name}: original plan followed by the hint`);
		assert.equal(text.match(/\[todo-hint\]/g).length, 1, `${name}: once`);
	}
});

test("no hint when a todo is open, when the plan has one part, or when the session cannot be read", async () => {
	const open = await planText(TWO_PARTS, [todoResult([{ id: 1, subject: "a", status: "completed" }, { id: 2, subject: "b", status: "in_progress" }])]);
	assert.doesNotMatch(open, /\[todo-hint\]/, "an open todo: no hint");
	const pending = await planText(TWO_PARTS, [todoResult([{ id: 3, subject: "c", status: "pending" }])]);
	assert.doesNotMatch(pending, /\[todo-hint\]/, "a pending todo: no hint");
	const one = await planText([TWO_PARTS[0]], []);
	assert.doesNotMatch(one, /\[todo-hint\]/, "a one-part plan: no hint");
	const noSession = await planText(TWO_PARTS, undefined);
	assert.doesNotMatch(noSession, /\[todo-hint\]/, "no session to read: no hint (fail quiet)");
	const throwing = await (async () => {
		const tools = {};
		xiegentGate({ on: () => () => {}, registerTool: (tool) => (tools[tool.name] = tool) }, {});
		const ctx = { cwd: CWD, sessionManager: { getBranch: () => { throw new Error("boom"); } } };
		return (await tools.parallel_plan.execute("p1", { parts: TWO_PARTS }, undefined, undefined, ctx)).content[0].text;
	})();
	assert.doesNotMatch(throwing, /\[todo-hint\]/, "a session that throws: no hint, and the plan still returns");
	assert.match(throwing, /P1/, "the plan text is still there");
	for (const text of [open, pending, noSession, throwing]) assert.equal(text, expectedPlan(TWO_PARTS));
	assert.equal(one, expectedPlan([TWO_PARTS[0]]));
});

test("an Orca worker invoking parallel_plan gets only the original plan", async () => {
	assert.equal(await planText(TWO_PARTS, [], { ORCA_DISPATCH_ID: "ctx_1" }), expectedPlan(TWO_PARTS));
});
