// Implementation assignment (who does the work) in the real parallel-gate factory
// (extensions/xiegent-guard/gate/index.ts) on a fake pi: the lead decides, the user is never asked.
// An implementer task is never blocked for the assignment; before_agent_start always adds one
// guideline saying so; parallel_plan carries no assignment notice; children and Orca workers get none.
// Reverting to the old block in tool_call (or the old plan notice) makes these cases fail.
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

const CWD = path.resolve("/repo");
const GUIDELINE =
	"Decide implementation ownership (lead directly vs. delegating) without asking the user: do it directly as the lead if it is one feature and at most 3 non-.md files, or delegate to implementer roles if it exceeds that or can be split in parallel. If the user specifies who should implement it, follow that.";
const ROLES = ["backend", "frontend", "designer", "planner"];

/** Wires the gate on a fake pi; returns helpers that run its real handlers. */
function wire(opts = {}) {
	const handlers = {};
	const tools = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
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
		edit: (file) => handlers.tool_call[0]({ toolName: "edit", input: { path: file }, toolCallId: `e${++n}` }, { cwd: CWD }),
		plan: async (parts) => (await tools.parallel_plan.execute(`p${++n}`, { parts }, undefined, undefined, { cwd: CWD })).content[0].text,
	};
}

test("an implementer task is not blocked, without ask_user and without an assignment phrase", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	for (const role of ROLES) {
		const v = g.task({ subagent_type: role, prompt: "x", single_reason: "one feature with its tests" });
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
	const beforePlan = await g.task(bundle);
	assert.equal(beforePlan?.block, true);
	assert.match(beforePlan.reason, /\[parallel-gate\]/);
	await g.plan([
		{ id: "P1", role: "backend", summary: "api", files: ["src/api.ts"] },
		{ id: "P2", role: "frontend", summary: "ui", files: ["src/ui.ts"] },
	]);
	assert.equal(await g.task(bundle), undefined, "planned bundle is allowed without ask_user");
});

test("XIEGENT_ASSIGNMENT_GATE on or off left in the env changes nothing", () => {
	for (const value of ["on", "off"]) {
		const g = wire({ env: { XIEGENT_ASSIGNMENT_GATE: value } });
		const guidelines = g.prompt("로그인 기능 만들어줘");
		assert.ok(guidelines.includes(GUIDELINE), `guideline present with ${value}`);
		const v = g.task({ subagent_type: "backend", prompt: "x", single_reason: "one feature with its tests" });
		assert.ok(!v?.block, `task not blocked with ${value}`);
	}
});

test("an un-planned edit is still blocked by the plan gate", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	const v = g.edit(path.join(CWD, "src", "a.ts"));
	assert.equal(v?.block, true);
	assert.match(v.reason, /\[parallel-gate\]/);
});

test("the lead guideline is added verbatim, always, and never tells the lead to ask the user", () => {
	const g = wire();
	for (const prompt of ["로그인 기능 만들어줘", "나눠서 해줘", "네가 직접 해"]) {
		const guidelines = g.prompt(prompt);
		assert.equal(guidelines.filter((x) => x === GUIDELINE).length, 1, prompt);
		for (const line of guidelines) {
			assert.ok(!line.includes("ask_user로"), `no "ask_user로" in: ${line.slice(0, 40)}`);
			assert.ok(!line.includes("물어"), `no "물어" in: ${line.slice(0, 40)}`);
			// The guidelines are English now: the same guarantee in English.
			assert.ok(!line.includes("ask_user"), `no "ask_user" in: ${line.slice(0, 40)}`);
			assert.ok(!/\bask the user\b/i.test(line), `no "ask the user" in: ${line.slice(0, 40)}`);
		}
	}
});

test("parallel_plan result carries no assignment notice", async () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	const text = await g.plan([
		{ id: "P1", role: "backend", summary: "api", files: ["src/api.ts"] },
		{ id: "P2", role: "frontend", summary: "ui", files: ["src/ui.ts"] },
	]);
	assert.ok(text.includes("P1"), "plan was formatted");
	assert.ok(!text.includes("[assignment-gate"), text);
});

test("a task-depth-1 child and an Orca worker get no guideline", () => {
	const child = wire({ env: { PI_TASK_DEPTH: "1" } });
	assert.equal(child.handlers.before_agent_start, undefined, "child registers no gate");
	const worker = wire({ env: { ORCA_DISPATCH_ID: "ctx_1" } });
	assert.ok(!worker.prompt("로그인 기능 만들어줘").includes(GUIDELINE));
});
