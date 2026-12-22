import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts");

delete process.env.PI_TASK_DEPTH;
const mod = await import(pathToFileURL(INDEX_PATH).href);
const xiegentGate = mod.default;

const CWD = path.resolve("/repo");
const ROLES = ["backend", "frontend", "designer", "planner"];

/** Wires the gate on a fake pi; returns helpers that run its real handlers. */
function wire(opts = {}) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	xiegentGate(pi, opts);
	let n = 0;
	return {
		handlers,
		prompt: (prompt) => {
			const guidelines = [];
			handlers.before_agent_start?.[0]({ prompt, systemPromptOptions: { promptGuidelines: guidelines } }, { cwd: CWD });
			return guidelines;
		},
		task: (input) => handlers.tool_call[0]({ toolName: "task", input, toolCallId: `c${++n}` }, { cwd: CWD }),
	};
}

test("an implementer task is not blocked, without ask_user and without an assignment phrase", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	for (const role of ROLES) {
		const v = g.task({ subagent_type: role, prompt: "x" });
		assert.ok(!v?.block && !/assignment/.test(v?.reason ?? ""), `${role} must not be blocked for the assignment`);
	}
});

test("a mixed backend+frontend tasks bundle and a resume item are not blocked for the assignment", async () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	const resumed = await g.task({ tasks: [{ subagent_type: "backend", resume: "t1", prompt: "go on" }] });
	assert.ok(!resumed?.block, "resume item not blocked");
	const bundle = { tasks: [
		{ subagent_type: "backend", description: "[P1] api", prompt: "a" },
		{ subagent_type: "frontend", description: "[P2] ui", prompt: "b" },
	] };
	assert.equal(await g.task(bundle), undefined, "bundle is allowed without ask_user");
});

test("a task-depth-1 child and an Orca worker get no guideline", () => {
	const child = wire({ env: { PI_TASK_DEPTH: "1" } });
	assert.equal(child.handlers.before_agent_start, undefined, "child registers no gate");
	const worker = wire({ env: { ORCA_DISPATCH_ID: "ctx_1" } });
	assert.deepEqual(worker.prompt("로그인 기능 만들어줘"), []);
});
