// Gate-forms hint, through the real entry point (extensions/xiegent-guard/gate/index.ts):
//  1. every example the hint names agrees with isReadOnlyBash, the checker that
//     parallel-gate, clarify-gate and retro-gate share, so the hint cannot drift;
//  2. before_agent_start pushes the static rule into promptGuidelines, byte-identical each turn;
//  3. before_agent_start attaches the short reminder to the user's own request only.
// Incident (2026-11-22): 394 of 420 lead bash blocks in 8 days were reads the lead did not
// know were blocked; a prompt experiment cut blocks from 14/8 runs to 5/24 runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_DIR = path.join(HERE, "..", "extensions", "xiegent-guard", "gate");

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const gateIndex = await import(pathToFileURL(path.join(GATE_DIR, "index.ts")).href);
const { isReadOnlyBash } = await import(pathToFileURL(path.join(GATE_DIR, "gate.ts")).href);
const {
	default: xiegentGate,
	GATE_FORMS_GUIDELINE,
	GATE_HINT_BLOCKED_EXAMPLES,
	GATE_HINT_CUSTOM_TYPE,
	GATE_HINT_MESSAGE,
	GATE_HINT_PASS_EXAMPLES,
} = gateIndex;

/** Wires the gate on a fake pi; `start` runs the real before_agent_start handler. */
function wire() {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: () => {},
	};
	xiegentGate(pi);
	assert.equal(handlers.before_agent_start?.length, 1, "one before_agent_start handler, as before");
	return {
		start: (prompt) => {
			const systemPromptOptions = { promptGuidelines: [] };
			const result = handlers.before_agent_start[0]({ prompt, systemPromptOptions }, {});
			return { result, guidelines: systemPromptOptions.promptGuidelines };
		},
	};
}

// --- 1. examples agree with the shared checker ---

test("every pass example is read-only and every blocked example is a change under isReadOnlyBash", () => {
	assert.ok(GATE_HINT_PASS_EXAMPLES.length >= 5, "pass examples present");
	assert.ok(GATE_HINT_BLOCKED_EXAMPLES.length >= 8, "blocked examples present");
	for (const cmd of GATE_HINT_PASS_EXAMPLES) {
		assert.equal(isReadOnlyBash(cmd), true, `hint says it passes, checker says change: ${cmd}`);
	}
	for (const cmd of GATE_HINT_BLOCKED_EXAMPLES) {
		assert.equal(isReadOnlyBash(cmd), false, `hint says it is blocked, checker says read-only: ${cmd}`);
	}
});

test("the static rule quotes every example and names each blocked class", () => {
	for (const cmd of [...GATE_HINT_PASS_EXAMPLES, ...GATE_HINT_BLOCKED_EXAMPLES]) {
		assert.ok(GATE_FORMS_GUIDELINE.includes(`\`${cmd}\``), `rule must quote ${cmd}`);
	}
	for (const part of ["parallel_plan", "clarify verdict", "retro", "git fetch", "xargs", "variable assignment", "loop variables", "ctx_execute"]) {
		assert.ok(GATE_FORMS_GUIDELINE.includes(part), `rule must name ${part}`);
	}
});

// --- 2. static rule in the system prompt ---

test("before_agent_start adds the gate-forms rule, byte-identical every turn", () => {
	const g = wire();
	const first = g.start("저번주~이번주 변경사항 요약해봐.").guidelines;
	assert.ok(first.includes(GATE_FORMS_GUIDELINE), "guidelines must contain the gate-forms rule");
	assert.ok(
		first.some((s) => s.startsWith("Read-only data analysis (counting")),
		"the existing read-only analysis rule stays",
	);
	const second = g.start("<task-notification task_id=\"t1\">done</task-notification>").guidelines;
	assert.equal(second.join("\n"), first.join("\n"), "guidelines must be byte-identical on the next turn");
});

// --- 3. per-request reminder ---

test("a user request gets the gate-hint message, hidden from the chat", () => {
	const g = wire();
	const { result } = g.start("지난 7일 pi 세션 기록에서 게이트별 차단 횟수를 세어줘.");
	assert.deepEqual(result, {
		message: { customType: GATE_HINT_CUSTOM_TYPE, content: GATE_HINT_MESSAGE, display: false },
	});
	for (const part of ["[gate-hint]", "parallel_plan", "retro", "pi-bolt", "git fetch", "X=1", "xargs", "~", "$s", "-g '*.md'"]) {
		assert.ok(GATE_HINT_MESSAGE.includes(part), `reminder must name ${part}`);
	}
});

test("injected '<' messages and empty prompts get no reminder", () => {
	const g = wire();
	assert.equal(g.start("<task-notification task_id=\"t2\">x</task-notification>").result, undefined);
	assert.equal(g.start("   ").result, undefined);
	assert.equal(g.start("").result, undefined);
});

test("a short answer is still the user's own request and gets the reminder", () => {
	const g = wire();
	assert.equal(g.start("1").result?.message?.content, GATE_HINT_MESSAGE);
});
