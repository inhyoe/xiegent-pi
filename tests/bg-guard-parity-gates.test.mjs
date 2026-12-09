// bg_run guard parity for the tool_call handlers of the parallel gate, clarify
// gate, retro gate and reads bash write guard
// (docs/specs/2026-11-08-bg-run-guard-parity-design.md, R1·R2·R4·R5):
// bg_run runs `bash -c -- <command>` in its own cwd, so each guard must judge a
// bg_run call exactly like the bash call it amounts to, in bg_run's cwd.
// Every test drives the real extension factory on a fake pi and sends tool_call
// events; the longcall case is a regression: bg_run must stay unblocked there.
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, "..", "extensions");
const load = (rel) => import(pathToFileURL(path.join(EXT, rel)).href);

const gateModule = await load("xiegent-guard/gate/index.ts");
const clarifyModule = await load("xiegent-ux/clarify/index.ts");
const retroModule = await load("xiegent-memory/retro/index.ts");
const readsModule = await load("xiegent-guard/reads/index.ts");
const longcallModule = await load("xiegent-guard/longcall/index.ts");

const BG_RUN = "bg_run";
const BG_RUN_INPUT = { command: "", label: "t" };

// The command table from R1 plus the state-only commands of R4.
const PARITY_COMMANDS = [
	"git push --force origin main",
	"git commit --amend -m x",
	"echo x > a.ts",
	"rm -rf build",
	"ls -la",
	"git status",
	"npm test",
	// New form lines (docs/specs/2026-11-09-parallel-gate-readonly-fp-design.md, R1·R2):
	// the bare forms are read-only and the composed one is not, for both tools.
	"npm run typecheck",
	"npm run typecheck; echo EXIT=$?",
	"git branch --merged main --list 'config/*'",
	"bash -c 'git push -f origin main'",
];

const ENV_KEYS = [
	"PI_TASK_DEPTH",
	"XIEGENT_PARALLEL_GATE",
	"XIEGENT_CLARIFY",
	"XIEGENT_CLARIFY_GATE",
	"XIEGENT_RETRO",
	"XIEGENT_READS",
	"XIEGENT_BASH_WRITE_GUARD",
	"XIEGENT_EDIT_HINT",
	"XIEGENT_LONGCALL",
];

/** Runs `fn` with the guard switches cleared (plus `overrides`), then restores them. */
async function cleanEnv(overrides, fn) {
	const saved = {};
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	for (const k of ENV_KEYS) delete process.env[k];
	for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
	try {
		return await fn();
	} finally {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
}

/** A fake pi that records handlers by event name and tools by name. */
function fakePi() {
	const handlers = {};
	const tools = {};
	const commands = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
		sendUserMessage: () => {},
	};
	return { pi, handlers, tools, commands };
}

/** Temp dir compared through realpath (CI runs on macOS, where /var is /private/var). */
function tempDir(prefix) {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const CWD = tempDir("bg-parity-a-");
const OTHER_CWD = tempDir("bg-parity-b-");

const bgRun = (command, extra = {}) => ({ ...BG_RUN_INPUT, command, ...extra });

const isBlocked = (result) => result?.block === true;

/**
 * Asserts, for every command of the table, that bg_run is blocked exactly when
 * the same command sent as bash is, and that the table is not vacuous.
 */
function assertParity(guardName, call) {
	let blocked = 0;
	for (const command of PARITY_COMMANDS) {
		const viaBash = isBlocked(call("bash", { command }));
		const viaBgRun = isBlocked(call(BG_RUN, bgRun(command)));
		assert.equal(
			viaBgRun,
			viaBash,
			`${guardName}: bg_run must judge ${JSON.stringify(command)} like bash (bash blocked=${viaBash}, bg_run blocked=${viaBgRun})`,
		);
		if (viaBash) blocked += 1;
	}
	assert.ok(blocked > 0, `${guardName}: the command table must contain at least one blocked command`);
}

// ---------- parallel gate ----------

/** Wires the parallel gate on a fake pi; `call` sends a tool_call at `cwd`. */
function wireParallelGate() {
	const { pi, handlers, tools } = fakePi();
	gateModule.default(pi);
	assert.equal(handlers.tool_call?.length, 1, "the parallel gate must wire one tool_call handler");
	assert.ok(tools.parallel_plan, "parallel_plan must be registered");
	let n = 0;
	return {
		call: (toolName, input, cwd = CWD) =>
			handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd }),
		plan: async (parts) => tools.parallel_plan.execute("p1", { parts }, undefined, undefined, { cwd: CWD }),
	};
}

const LEAD_PLAN = [
	{ id: "P1", role: "lead", summary: "lead work", files: ["src/a.ts"] },
	{ id: "P2", role: "reviewer", summary: "review", dependsOn: ["P1"] },
];

test("parallel gate: bg_run is blocked exactly when the same bash command is", async () => {
	await cleanEnv({}, () => {
		const g = wireParallelGate();
		assertParity("parallel-gate", g.call);
	});
});

test("parallel gate: a bg_run force push is blocked with the parallel-gate reason, with and without a plan", async () => {
	await cleanEnv({}, async () => {
		const g = wireParallelGate();
		const noPlan = g.call(BG_RUN, bgRun("git push --force origin main"));
		assert.equal(isBlocked(noPlan), true, "a bg_run force push must be blocked");
		assert.ok(String(noPlan.reason).includes("[parallel-gate]"), `reason tag: ${noPlan.reason}`);

		await g.plan(LEAD_PLAN);
		const withPlan = g.call(BG_RUN, bgRun("git push --force origin main"));
		assert.equal(isBlocked(withPlan), true, "a plan must not allow a bg_run force push");
		assert.ok(String(withPlan.reason).includes("[parallel-gate]"), `reason tag: ${withPlan.reason}`);
		assert.equal(g.call(BG_RUN, bgRun("ls -la")), undefined, "read-only bg_run stays allowed with a plan");
	});
});

test("parallel gate: bg_run is judged in bg_run's cwd", async () => {
	await cleanEnv({}, () => {
		const g = wireParallelGate();
		let blocked = 0;
		for (const command of PARITY_COMMANDS) {
			const inBgRunCwd = isBlocked(g.call("bash", { command }, OTHER_CWD));
			const viaBgRun = isBlocked(g.call(BG_RUN, bgRun(command, { cwd: OTHER_CWD }), CWD));
			assert.equal(
				viaBgRun,
				inBgRunCwd,
				`bg_run with cwd must judge ${JSON.stringify(command)} like bash run in that cwd (bash blocked=${inBgRunCwd}, bg_run blocked=${viaBgRun})`,
			);
			if (inBgRunCwd) blocked += 1;
		}
		assert.ok(blocked > 0, "the cwd table must contain at least one blocked command");
	});
});

// docs/specs/2026-11-09-readonly-bypass-design.md Requirement 10, scenario
// "parallel gate and bg_run parity".
// 잡는 것: with no plan, a read-only bypass (`x=1 ls`, `git -p log`) that the
// tool_call handler lets through for bash or bg_run, or a gate that starts
// blocking plain `ls`.
// 놓치는 것: it checks two bypasses and one allowed line, not the whole
// allowlist; the per-requirement lists in tests/parallel-gate.test.mjs do that.
test("parallel gate: with no plan, bypass lines are blocked with the plan message and ls is not", async () => {
	await cleanEnv({}, () => {
		const g = wireParallelGate();
		for (const command of ["x=1 ls", "git -p log"]) {
			for (const [toolName, input] of [
				["bash", { command }],
				[BG_RUN, bgRun(command)],
			]) {
				const blocked = g.call(toolName, input);
				assert.equal(isBlocked(blocked), true, `${toolName} must block ${JSON.stringify(command)} with no plan`);
				assert.ok(String(blocked.reason).includes("[parallel-gate]"), `${toolName} reason tag: ${blocked.reason}`);
				assert.match(String(blocked.reason), /parallel_plan/, `${toolName} plan message: ${blocked.reason}`);
			}
		}
		assert.equal(g.call("bash", { command: "ls" }), undefined, "bash ls must stay allowed with no plan");
		assert.equal(g.call(BG_RUN, bgRun("ls")), undefined, "bg_run ls must stay allowed with no plan");
	});
});

// ---------- clarify gate ----------

const WORK_REQUEST =
	"설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없애줘. " +
	"대상 파일은 src/settings.ts이고, 공개 API는 바꾸지 말고, npm test로 확인해줘.";

/** Wires the clarify gate; an explicit (marker) work request that leaves a verdict pending is sent before each test body. The plain auto-injection no longer does. */
async function wireClarify() {
	const { pi, handlers } = fakePi();
	clarifyModule.default(pi);
	const toolCall = handlers.tool_call?.[0];
	assert.equal(typeof toolCall, "function", "the clarify gate must wire a tool_call handler");
	for (const handler of handlers.before_agent_start) await handler({ prompt: `${clarifyModule.CLARIFY_MARKER}\n${WORK_REQUEST}`, messageType: "user" }, { cwd: CWD });
	let n = 0;
	return {
		call: (toolName, input, cwd = CWD) => toolCall({ toolName, input, toolCallId: `c${++n}` }, { cwd }),
	};
}

test("clarify gate: while the verdict is pending, a mutating bg_run is blocked and a read-only one passes", async () => {
	await cleanEnv({}, async () => {
		const g = await wireClarify();
		const blocked = g.call(BG_RUN, bgRun("rm -rf build"));
		assert.equal(isBlocked(blocked), true, "a mutating bg_run must be blocked while pending");
		assert.ok(String(blocked.reason).includes("[clarify-gate]"), `reason tag: ${blocked.reason}`);
		assert.equal(g.call(BG_RUN, bgRun("ls")), undefined, "a read-only bg_run must pass while pending");
	});
});

test("clarify gate: bg_run is blocked exactly when the same bash command is", async () => {
	await cleanEnv({}, async () => {
		const g = await wireClarify();
		assertParity("clarify-gate", g.call);
	});
});

// ---------- retro gate ----------

/** Wires the retro gate and leaves a retro pending through a 지적 prompt. */
async function wireRetroPending() {
	const { pi, handlers } = fakePi();
	retroModule.default(pi);
	const toolCall = handlers.tool_call?.[0];
	assert.equal(typeof toolCall, "function", "the retro gate must wire a tool_call handler");
	await handlers.before_agent_start[0]({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd: CWD });
	let n = 0;
	return {
		call: (toolName, input, cwd = CWD) => toolCall({ toolName, input, toolCallId: `c${++n}` }, { cwd }),
	};
}

test("retro gate: while a retro is pending, a mutating bg_run is blocked and a read-only one passes", async () => {
	await cleanEnv({}, async () => {
		const g = await wireRetroPending();
		const blocked = g.call(BG_RUN, bgRun("echo x > a.txt"));
		assert.equal(isBlocked(blocked), true, "a mutating bg_run must be blocked while a retro is pending");
		assert.ok(String(blocked.reason).includes("[retro-gate]"), `reason tag: ${blocked.reason}`);
		assert.equal(g.call(BG_RUN, bgRun("git status")), undefined, "a read-only bg_run must pass while pending");
	});
});

test("retro gate: bg_run is blocked exactly when the same bash command is", async () => {
	await cleanEnv({}, async () => {
		const g = await wireRetroPending();
		assertParity("retro-gate", g.call);
	});
});

// ---------- reads bash write guard ----------

/** Wires reads; returns the tool_call handler of the bash write guard. */
function wireReads() {
	const { pi, handlers } = fakePi();
	readsModule.default(pi);
	const toolCall = handlers.tool_call?.[0];
	assert.equal(typeof toolCall, "function", "reads must wire a tool_call handler");
	let n = 0;
	return {
		call: (toolName, input, cwd = CWD) => toolCall({ toolName, input, toolCallId: `c${++n}` }, { cwd }),
	};
}

test("reads: bg_run gets the same bash write guard verdict as bash", async () => {
	await cleanEnv({}, () => {
		const g = wireReads();
		// tests/bash-guard-fp.test.mjs: the guard blocks a source-file redirect and allows a listing.
		const BLOCKED = "echo x > a.ts";
		const ALLOWED = "ls -la";

		const bashBlocked = g.call("bash", { command: BLOCKED });
		assert.equal(isBlocked(bashBlocked), true, `bash must block ${JSON.stringify(BLOCKED)}`);
		const bgRunBlocked = g.call(BG_RUN, bgRun(BLOCKED));
		assert.equal(isBlocked(bgRunBlocked), true, `bg_run must block ${JSON.stringify(BLOCKED)}`);
		assert.equal(bgRunBlocked.reason, bashBlocked.reason, "the reason must be the same for both tools");

		assert.equal(g.call("bash", { command: ALLOWED }), undefined, `bash must allow ${JSON.stringify(ALLOWED)}`);
		assert.equal(g.call(BG_RUN, bgRun(ALLOWED)), undefined, `bg_run must allow ${JSON.stringify(ALLOWED)}`);

		// Spec Requirement 1: the full command table, same state, same result for both tools.
		for (const command of PARITY_COMMANDS) {
			assert.deepEqual(g.call(BG_RUN, bgRun(command)), g.call("bash", { command }), `${command}: bg_run must be judged exactly like bash`);
		}
	});
});

// ---------- longcall (regression, no code change) ----------

test("longcall: a foreground wait is blocked as bash and stays allowed as bg_run", async () => {
	await cleanEnv({ PI_TASK_DEPTH: "0" }, () => {
		const { pi, handlers } = fakePi();
		longcallModule.default(pi);
		const toolCall = handlers.tool_call?.[0];
		assert.equal(typeof toolCall, "function", "the longcall gate must wire a tool_call handler");
		const command = "sleep 30; echo ok";

		const viaBash = toolCall({ toolName: "bash", toolCallId: "c1", input: { command } }, {});
		assert.equal(isBlocked(viaBash), true, "a lead foreground wait must be blocked as bash");

		const viaBgRun = toolCall(
			{ toolName: BG_RUN, toolCallId: "c2", input: bgRun(command) },
			{ ui: { notify: () => {} } },
		);
		assert.equal(viaBgRun, undefined, "bg_run is the longcall gate's own advice: it must not be blocked");
	});
});
