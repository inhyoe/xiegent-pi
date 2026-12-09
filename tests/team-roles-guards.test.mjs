// Team specialization guards (docs/specs/2026-11-12-team-specialization-design.md,
// A-guards: A4 parallel_plan roles, A5 read-only mode, A6 memory rules, A10 retro
// gate, A11 clarify pre-verdict delegation). Pure gate functions are driven
// directly (the parallel-gate / retro-gate test style) and the parallel_plan
// tool through its real extension factory. The A6 bridge half lives in
// tests/memory-role-scope.test.mjs, reusing its factory harness.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	IMPLEMENTER_ROLES,
	emptyGateState as emptyParallelGateState,
	gateToolCall as parallelGateToolCall,
	validatePlan,
} from "../extensions/xiegent-guard/gate/gate.ts";
import {
	READONLY_ALLOWED_ROLES,
	READONLY_ON_NOTICE,
	taskTargetsImplementer,
} from "../extensions/xiegent-guard/guardrails/gate.ts";
import { memoryForRole } from "../extensions/xiegent-memory/store.ts";
import { retroToolCall } from "../extensions/xiegent-memory/retro/retro.ts";
import {
	emptyGateState as emptyClarifyGateState,
	gateToolCall as clarifyGateToolCall,
	beginRun as clarifyBeginRun,
} from "../extensions/xiegent-ux/clarify/gate.ts";

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { default: xiegentGate } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts")).href
);

const NOW = new Date("2026-11-12T00:00:00.000Z");
const CWD = process.cwd();

// --- A4: parallel_plan roles ---

test("A4-1 planner part without files is rejected for the same reason as designer", () => {
	const planner = validatePlan({ parts: [{ id: "P1", role: "planner", summary: "spec" }] }, NOW);
	const designer = validatePlan({ parts: [{ id: "P1", role: "designer", summary: "spec" }] }, NOW);
	assert.equal(planner.ok, false);
	assert.equal(designer.ok, false);
	assert.equal(planner.error, designer.error.replace("designer", "planner"));
	assert.match(planner.error, /needs at least one file/);

	// With a file the planner part is accepted; the role is trimmed by validatePlan.
	const withFile = validatePlan(
		{
			parts: [
				{ id: "P1", role: " planner ", summary: "write the design document", files: ["docs/specs/x-design.md"] },
				{ id: "P2", role: "backend", summary: "server", files: ["src/a.ts"] },
			],
		},
		NOW,
	);
	assert.equal(withFile.ok, true, withFile.ok === false ? withFile.error : "");
	assert.equal(withFile.plan.parts[0].role, "planner");

	// Plan roles are case-sensitive (trim only): an upper-case spelling stays unknown.
	const upper = validatePlan(
		{ parts: [{ id: "P1", role: "PLANNER", summary: "write the design document", files: ["docs/x.md"] }] },
		NOW,
	);
	assert.equal(upper.ok, false);
	assert.match(upper.error, /unknown role/);

	assert.ok(IMPLEMENTER_ROLES.includes("planner"), "planner implements (writes files)");
	assert.ok(!IMPLEMENTER_ROLES.includes("security-reviewer"), "security-reviewer does not implement");
	assert.ok(!IMPLEMENTER_ROLES.includes("debugger"), "debugger does not implement");
});

test("A4-2 security-reviewer and debugger parts are accepted without files", () => {
	for (const role of ["security-reviewer", "debugger"]) {
		const r = validatePlan(
			{ parts: [{ id: "P1", role, summary: "inspect the change and report the findings" }] },
			NOW,
		);
		assert.equal(r.ok, true, `${role}: ${r.ok === false ? r.error : ""}`);
		assert.deepEqual(r.plan.parts[0].files, [], role);
	}
	const both = validatePlan(
		{
			parts: [
				{ id: "P1", role: "security-reviewer", summary: "review the guard change" },
				{ id: "P2", role: "debugger", summary: "diagnose the failing test" },
			],
		},
		NOW,
	);
	assert.equal(both.ok, true, both.ok === false ? both.error : "");
});

test("A4-3 plan-free planner+backend task batch is blocked like designer+backend", () => {
	const state = emptyParallelGateState();

	const plannerBatch = parallelGateToolCall(
		"task",
		{ tasks: [{ subagent_type: "planner" }, { subagent_type: "backend" }] },
		state,
		CWD,
	);
	assert.ok(plannerBatch?.block, "planner+backend needs a plan");
	assert.match(plannerBatch.reason, /parallel_plan/);

	const designerBatch = parallelGateToolCall(
		"task",
		{ tasks: [{ subagent_type: "designer" }, { subagent_type: "backend" }] },
		state,
		CWD,
	);
	assert.ok(designerBatch?.block, "designer+backend needs a plan (existing behavior)");

	// taskNeedsPlan trims subagent_type: a padded planner still counts.
	assert.ok(
		parallelGateToolCall(
			"task",
			{ tasks: [{ subagent_type: " planner " }, { subagent_type: "backend" }] },
			state,
			CWD,
		)?.block,
		"padded planner still counts as plan-requiring",
	);

	// A single planner item needs no plan, and security-reviewer/debugger never count.
	assert.equal(parallelGateToolCall("task", { subagent_type: "planner" }, state, CWD), undefined);
	assert.equal(
		parallelGateToolCall(
			"task",
			{
				tasks: [
					{ subagent_type: "security-reviewer" },
					{ subagent_type: "debugger" },
					{ subagent_type: "backend" },
				],
			},
			state,
			CWD,
		),
		undefined,
		"only the backend item is plan-requiring",
	);
});

test("A4 parallel_plan tool schema and guidance name the three new roles", () => {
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
	xiegentGate(pi);
	const tool = tools.parallel_plan;
	assert.ok(tool, "parallel_plan must be registered");
	assert.ok(
		tool.description.includes("backend/frontend/designer/planner"),
		`tool description must name planner: ${tool.description}`,
	);
	const schema = JSON.stringify(tool.parameters);
	for (const role of ["security-reviewer", "planner", "debugger"]) {
		assert.ok(schema.includes(`"${role}"`), `role union must include ${role}: ${schema}`);
	}
	const guidelines = [];
	handlers.before_agent_start[0]({
		prompt: "새 작업으로 가드 역할 목록을 넓혀줘",
		systemPromptOptions: { promptGuidelines: guidelines },
	});
	assert.ok(
		guidelines.some((g) => g.includes("backend/frontend/designer/planner")),
		`guidelines must name planner: ${JSON.stringify(guidelines)}`,
	);
});

// --- A5: read-only mode ---

test("A5-1 read-only mode allows security-reviewer and debugger task calls", () => {
	assert.equal(taskTargetsImplementer({ subagent_type: "security-reviewer" }), false);
	assert.equal(taskTargetsImplementer({ subagent_type: "debugger" }), false);
	// The role is trimmed and lowercased before the allowlist check.
	assert.equal(taskTargetsImplementer({ subagent_type: " Debugger " }), false);
	assert.equal(taskTargetsImplementer({ subagent_type: " SECURITY-REVIEWER " }), false);
	assert.equal(
		taskTargetsImplementer({
			tasks: [{ subagent_type: "security-reviewer" }, { subagent_type: "debugger" }],
		}),
		false,
	);
	assert.deepEqual(READONLY_ALLOWED_ROLES, ["explore", "librarian", "reviewer", "security-reviewer", "debugger"]);
	assert.ok(
		READONLY_ON_NOTICE.includes("explore/librarian/reviewer/security-reviewer/debugger"),
		`notice must name the new roles: ${READONLY_ON_NOTICE}`,
	);
});

test("A5-2 read-only mode still blocks planner, alone or mixed with an allowed role", () => {
	assert.equal(taskTargetsImplementer({ subagent_type: "planner" }), true);
	assert.equal(
		taskTargetsImplementer({ tasks: [{ subagent_type: "reviewer" }, { subagent_type: "planner" }] }),
		true,
		"a reviewer+planner batch is blocked",
	);
	assert.equal(
		taskTargetsImplementer({ tasks: [{ subagent_type: "security-reviewer" }, { subagent_type: " planner " }] }),
		true,
		"a padded planner in a batch is blocked",
	);
	assert.equal(taskTargetsImplementer({ subagent_type: "writer" }), true, "unknown roles stay blocked");
});

// --- A6: memory rules (pure selector; the bridge is covered in memory-role-scope) ---

test("A6-1 security-reviewer gets the review section, planner and debugger the coding section", () => {
	const sections = { all: ["A1"], coding: ["C1"], review: ["R1"] };

	const security = memoryForRole("security-reviewer", sections);
	assert.match(security, /R1/);
	assert.doesNotMatch(security, /C1/);
	assert.doesNotMatch(security, /A1/);
	assert.equal(security, memoryForRole("reviewer", sections), "same section as reviewer");
	// memoryForRole lowercases the role name.
	assert.equal(memoryForRole("SECURITY-REVIEWER", sections), security);

	for (const role of ["planner", "debugger"]) {
		const out = memoryForRole(role, sections);
		assert.match(out, /C1/, role);
		assert.doesNotMatch(out, /R1/, role);
		assert.doesNotMatch(out, /A1/, role);
		assert.equal(out, memoryForRole("backend", sections), `${role} follows the coding default`);
	}

	assert.equal(memoryForRole("explore", sections), "");
	assert.equal(memoryForRole("librarian", sections), "");
});

// --- A10: retro gate ---

test("A10-1 a pending retro blocks planner delegation but not debugger or security-reviewer", () => {
	assert.equal(retroToolCall("task", { subagent_type: "planner" }, true)?.block, true);
	// The retro gate trims subagent_type: a padded planner is still blocked.
	assert.equal(retroToolCall("task", { subagent_type: " planner " }, true)?.block, true);
	assert.equal(
		retroToolCall("task", { tasks: [{ subagent_type: "debugger" }, { subagent_type: "planner" }] }, true)?.block,
		true,
		"a batch containing planner is blocked",
	);
	assert.equal(retroToolCall("task", { subagent_type: "debugger" }, true), undefined);
	assert.equal(retroToolCall("task", { subagent_type: "security-reviewer" }, true), undefined);
	assert.equal(retroToolCall("task", { subagent_type: "planner" }, false), undefined, "no pending retro, no block");
});

// --- A11: clarify pre-verdict delegation (no clarify code change) ---

test("A11-1 the three new roles are blocked before a clarify verdict", () => {
	const pending = () => {
		const state = emptyClarifyGateState();
		clarifyBeginRun(state, true); // explicit run (marker path): auto-injection no longer sets pending
		assert.equal(state.verdictPending, true);
		return state;
	};
	for (const role of ["security-reviewer", "planner", "debugger"]) {
		const v = clarifyGateToolCall("task", { subagent_type: role }, pending());
		assert.ok(v, `${role} must be blocked while a verdict is pending`);
		assert.match(v.reason, /clarify-gate/, role);
	}
	// The clarify gate trims and lowercases roles: spelling variants stay blocked,
	// and a new role mixed into a research batch blocks the whole call.
	assert.ok(clarifyGateToolCall("task", { subagent_type: " Security-Reviewer " }, pending()));
	assert.ok(
		clarifyGateToolCall(
			"task",
			{ tasks: [{ subagent_type: "explore" }, { subagent_type: "debugger" }] },
			pending(),
		),
	);
	// Positive controls: research roles pass (also padded/upper-case), and with no
	// verdict pending the new roles pass too.
	assert.equal(clarifyGateToolCall("task", { subagent_type: "explore" }, pending()), undefined);
	assert.equal(clarifyGateToolCall("task", { subagent_type: " Librarian " }, pending()), undefined);
	assert.equal(clarifyGateToolCall("task", { subagent_type: "planner" }, emptyClarifyGateState()), undefined);
});
