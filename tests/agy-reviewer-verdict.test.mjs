// A read-only agy reviewer's report is its last finished agent_response, and a last answer with no PASS/FAIL first line is
// no review (2026-12-07: agy's result.response joins its progress notes before the verdict, so a real review read as
// "invalid verdict", and four reviews ended on progress notes alone and were shown as completed). The event order below
// is the one a real agy 1.5.21 run produced (read_file, a denied MCP call, two denied commands, then the answer).
// Revert proof: answer with result.response again -> "the last answer" fails; drop the verdict check -> "no verdict" and
// "the next reviewer" fail.
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { AGY_NO_VERDICT, hasVerdictLine, runAgyChild } from "../extensions/xiegent-task/agy-child.ts";
import { createChildState, createSlots } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier } from "../extensions/xiegent-task/retry.ts";
import { tmpDir } from "./tmp.mjs";
import { usageStart, USAGE_END } from "./fake-agy-usage.mjs";

const MEMO_1 = "math.js와 math.test.js를 읽고 git diff를 확인합니다.\n";
const MEMO_2 = "math.js에서 add가 a - b를 반환하는 것을 확인했습니다. 이제 git diff와 math.test.js 실행 결과를 확인합니다.\n";
const VERDICT = "FAIL\n\n- `math.js:2`: add가 `return a - b;`라 덧셈 기준을 어긴다.\n";

/** A fake agy that plays `answers` as agent_response steps (each split in two deltas) around denied tool steps. */
function fakeAgy(answers, { response } = {}) {
	const dir = tmpDir("xg-agy-verdict-");
	const bin = path.join(dir, "fake-agy.mjs");
	fs.writeFileSync(
		bin,
		`const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const ANSWERS = ${JSON.stringify(answers)};
const RESPONSE = ${JSON.stringify(response ?? answers.join(""))};
${usageStart(path.join(dir, "usage.json"))}
process.stdin.resume();
process.stdin.on("end", () => {
	out({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["read_file"], permission_mode: "request-review" } });
	let i = 1;
	const step = (o) => out({ event: "step_update", step_update: { conversation_id: "c1", step_index: i, ...o } });
	step({ state: "DONE", step_type: "user_input" });
	for (const [n, text] of ANSWERS.entries()) {
		i++;
		const half = Math.ceil(text.length / 2);
		step({ state: "ACTIVE", step_type: "agent_response", text_delta: text.slice(0, half) });
		step({ state: "ACTIVE", step_type: "agent_response", text_delta: text.slice(half) });
		step({ state: "DONE", step_type: "agent_response", text_delta: "" });
		if (n < ANSWERS.length - 1) {
			i++;
			step({ state: "ACTIVE", step_type: "tool", tool_name: "run_command" });
			step({ state: "ERROR", step_type: "tool", tool_name: "run_command" });
		}
	}
	out({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: RESPONSE, duration_seconds: 2, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } } });
});
${USAGE_END}
`,
	);
	return bin;
}

function spec(over = {}) {
	return {
		label: "review",
		target: "agent:reviewer",
		prompt: "git diff를 보고 첫 줄 PASS 또는 FAIL로 리뷰하라.",
		systemPrompt: "Review the implementation and answer PASS or FAIL on the first line.",
		tools: ["read", "grep", "find", "ls"],
		model: "agy/gemini-4-neon-xhigh",
		cwd: tmpDir("xg-agy-verdict-cwd-"),
		timeoutMs: 60_000,
		...over,
	};
}

async function run(bin, over = {}) {
	const s = spec(over);
	const state = createChildState(s);
	const baseEnv = { ...process.env, XIEGENT_AGY_BIN: bin };
	await runAgyChild(s, state, 4, undefined, () => {}, { slots: createSlots({ maxConcurrent: 4 }), codegraphOpts: { baseEnv } });
	return state;
}

test("the last answer is the review: progress notes before it do not push the verdict off the first line", async () => {
	const state = await run(fakeAgy([MEMO_1, MEMO_2, VERDICT]));
	assert.equal(state.status, "completed", state.error);
	assert.ok(state.output.startsWith("FAIL\n"), state.output);
	assert.match(state.output, /math\.js:2/);
	assert.ok(!state.output.includes("확인합니다"), "no progress note in the report");
});

test("no verdict: a review that ends on a progress note fails, even when an earlier note said PASS", async () => {
	const state = await run(fakeAgy(["PASS 같아 보입니다. 더 확인합니다.\n", "PASS\n", "agy-fast가 거부되어 git diff와 설계 스펙을 직접 읽습니다.\n"]));
	assert.equal(state.status, "error");
	assert.equal(state.error, AGY_NO_VERDICT);
	assert.match(state.output, /직접 읽습니다/, "the lead sees what agy said last");
});

test("no verdict also for a security reviewer; a turn without agent_response steps keeps result.response", async () => {
	const sec = await run(fakeAgy(["확인합니다.\n"]), { target: "agent:security-reviewer" });
	assert.equal(sec.status, "error");
	assert.equal(sec.error, AGY_NO_VERDICT);
	const plain = await run(fakeAgy([], { response: "PASS\napp.ts:1 verified" }));
	assert.equal(plain.status, "completed", plain.error);
	assert.equal(plain.output, "PASS\napp.ts:1 verified");
});

test("other read-only targets keep agy's whole response and need no verdict", async () => {
	const state = await run(fakeAgy([MEMO_1, "요약: 문서는 세 절이다.\n"]), { target: "category:multimodal", model: "agy/gemini-4-hydrogen-medium" });
	assert.equal(state.status, "completed", state.error);
	assert.equal(state.output, `${MEMO_1}요약: 문서는 세 절이다.\n`);
});

test("the next reviewer takes a review agy ended without a verdict (retrier, as the task tool runs it)", async () => {
	const bin = fakeAgy([MEMO_1, "agy-fast가 거부되어 직접 읽습니다.\n"]);
	const baseEnv = { ...process.env, XIEGENT_AGY_BIN: bin };
	const tried = [];
	const { runWithRetry } = createRetrier({
		runChild: async (s, st) => {
			tried.push(s.model);
			if (s.model.startsWith("agy/")) return runAgyChild(s, st, 4, undefined, () => {}, { slots: createSlots({ maxConcurrent: 4 }), codegraphOpts: { baseEnv } });
			Object.assign(st, { status: "completed", output: "PASS\nmath.js:2 checked" });
			return st;
		},
		rests: new Map(),
		maskModel: (m) => m,
	});
	const s = spec({ fallback: ["anthropic/claude-opus-5-5"] });
	const st = createChildState(s);
	await runWithRetry(s, st, 4, 0, undefined, () => {});
	assert.deepEqual(tried, ["agy/gemini-4-neon-xhigh", "anthropic/claude-opus-5-5"]);
	assert.equal(st.status, "completed");
	assert.equal(st.output, "PASS\nmath.js:2 checked");
	assert.ok(st.items.some((i) => i.type === "text" && i.text.includes(AGY_NO_VERDICT)), "the switch says why");
});

test("hasVerdictLine accepts what the auto-review parser accepts on the first line, nothing looser", () => {
	for (const ok of ["PASS", "FAIL\nx", "**PASS**", "  \t**FAIL**\t ", "\n\nPASS\r\nwhy"]) assert.equal(hasVerdictLine(ok), true, JSON.stringify(ok));
	for (const bad of ["", "pass", "PASS.", "PASS: ok", "**PASS", "Verdict: FAIL", "확인합니다.\nPASS", "> PASS"]) assert.equal(hasVerdictLine(bad), false, JSON.stringify(bad));
});
