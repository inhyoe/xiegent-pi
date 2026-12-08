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

import { AGY_ANSWER_MAX, AGY_ANSWER_STEPS_MAX, AGY_DENIED_HEADING, AGY_NO_VERDICT, AGY_REVIEW_NO_COMMANDS, hasVerdictLine, runAgyChild } from "../extensions/xiegent-task/agy-child.ts";
import { createChildState, createSlots, MAX_ITEMS_KEPT, OUTPUT_CAP } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier } from "../extensions/xiegent-task/retry.ts";
import { parseReviewVerdict } from "../extensions/xiegent-task/auto-review.ts";
import { tmpDir } from "./tmp.mjs";
import { usageStart, USAGE_END } from "./fake-agy-usage.mjs";

// Sibling test files check os.tmpdir() for leaked agy folders; keep this process's runs private.
const privateTmp = tmpDir("xg-verdict-");
for (const key of ["TEMP", "TMP", "TMPDIR"]) process.env[key] = privateTmp;

const MEMO_1 = "math.js와 math.test.js를 읽고 git diff를 확인합니다.\n";
const MEMO_2 = "math.js에서 add가 a - b를 반환하는 것을 확인했습니다. 이제 git diff와 math.test.js 실행 결과를 확인합니다.\n";
const VERDICT = "FAIL\n\n- `math.js:2`: add가 `return a - b;`라 덧셈 기준을 어긴다.\n";

/** A fake agy that plays `answers` as agent_response steps (each split in two deltas) around denied tool steps. */
function fakeAgy(answers, { response, steps = [], noInit = false, stderr = "" } = {}) {
	const dir = tmpDir("xg-agy-verdict-");
	const bin = path.join(dir, "fake-agy.mjs");
	fs.writeFileSync(
		bin,
		`const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const ANSWERS = ${JSON.stringify(answers)};
const RESPONSE = ${JSON.stringify(response ?? answers.join(""))};
const NO_INIT = ${JSON.stringify(noInit)};
const STDERR = ${JSON.stringify(stderr)};
${usageStart(path.join(dir, "usage.json"))}
process.stdin.resume();
process.stdin.on("end", () => {
	if (!NO_INIT) out({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["read_file"], permission_mode: "request-review" } });
	if (STDERR) process.stderr.write(STDERR);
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
	for (const extra of ${JSON.stringify(steps)}) step({ step_type: "agent_response", ...extra });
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

async function run(bin, over = {}, conversation) {
	const s = spec(over);
	const state = createChildState(s);
	const baseEnv = { ...process.env, XIEGENT_AGY_BIN: bin };
	await runAgyChild(s, state, 4, undefined, () => {}, { slots: createSlots({ maxConcurrent: 4 }), codegraphOpts: { baseEnv }, conversation });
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
	assert.ok(st.items.some((i) => i.type === "text" && i.text.includes("직접 읽습니다")), "what agy said last survives the switch");
});

test("a step left open or failed after the last answer leaves no verdict", async () => {
	for (const steps of [
		[{ state: "ACTIVE", step_index: 3, text_delta: "추가 확인 중" }],
		[{ state: "ACTIVE", step_index: 3, text_delta: "추가 확인 중" }, { state: "ERROR", step_index: 3, text_delta: "" }],
	]) {
		const st = await run(fakeAgy(["PASS\n"], { steps }));
		assert.equal(st.status, "error", JSON.stringify(steps));
		assert.equal(st.error, AGY_NO_VERDICT);
	}
});

test("a resumed review can finish the same answer step after ERROR", async () => {
	const steps = [
		{ state: "ERROR", step_index: 3, text_delta: "" },
		{ state: "DONE", step_index: 3, text_delta: "FAIL\nchecked" },
	];
	const st = await run(fakeAgy(["PASS"], { steps }), {}, "c1");
	assert.equal(st.status, "completed", st.error);
	assert.equal(st.output, "FAIL\nchecked");
});

test("an empty DONE or an unfinished-only stream cannot reuse an earlier verdict", async () => {
	for (const bin of [
		fakeAgy(["PASS\n", ""]),
		fakeAgy(["PASS\n"], { steps: [{ state: "DONE", step_index: 3, text_delta: "" }] }),
		fakeAgy([], { response: "PASS", steps: [{ state: "ACTIVE", text_delta: "PASS" }] }),
	]) {
		const st = await run(bin);
		assert.equal(st.status, "error");
		assert.equal(st.error, AGY_NO_VERDICT);
	}
});

test("completion order wins over step index; foreign-conversation deltas cannot decide the review", async () => {
	const st = await run(fakeAgy([], { response: "progress\nPASS", steps: [
		{ state: "ACTIVE", step_index: 3, text_delta: "FA" },
		{ state: "DONE", step_index: 4, text_delta: "PASS" },
		{ state: "DONE", step_index: 3, text_delta: "IL\nreason" },
		{ state: "DONE", step_index: 3, conversation_id: "c2", text_delta: "PASS" },
	] }));
	assert.equal(st.status, "completed", st.error);
	assert.equal(st.output, "FAIL\nreason");
});

test("steps the run cannot own do not count: another conversation's or index-less steps fall back to result.response", async () => {
	const st = await run(fakeAgy([], { response: "PASS\nok", steps: [
		{ state: "DONE", step_index: 3, conversation_id: "c2", text_delta: "FAIL" },
		{ state: "DONE", step_index: "x", text_delta: "FAIL" },
	] }));
	assert.equal(st.status, "completed", st.error);
	assert.equal(st.output, "PASS\nok");
});

test("a stream without an init event still uses its own last answer; a null conversation id is not another conversation", async () => {
	const noInit = await run(fakeAgy([MEMO_1, VERDICT], { noInit: true }));
	assert.equal(noInit.status, "completed", noInit.error);
	assert.ok(noInit.output.startsWith("FAIL\n"), noInit.output);
	const nullId = await run(fakeAgy([], { response: "progress\nFAIL", steps: [{ state: "DONE", step_index: 5, conversation_id: null, text_delta: "PASS\nok" }] }));
	assert.equal(nullId.status, "completed", nullId.error);
	assert.equal(nullId.output, "PASS\nok");
});

test("a repeated empty DONE of a finished step keeps its answer", async () => {
	const st = await run(fakeAgy([VERDICT], { steps: [{ state: "DONE", step_index: 2, text_delta: "" }] }));
	assert.equal(st.status, "completed", st.error);
	assert.ok(st.output.startsWith("FAIL\n"), st.output);
});

test("no verdict keeps the denied-action list in the output the lead sees", async () => {
	const notice = "Tool run_command was denied: approval is required in headless mode.";
	const st = await run(fakeAgy([MEMO_1], { stderr: `${notice}\n` }));
	assert.equal(st.status, "error");
	assert.equal(st.error.split("\n")[0], AGY_NO_VERDICT, "the stderr excerpt follows on the next line, as for every agy error");
	assert.ok(st.output.includes(`${AGY_DENIED_HEADING}:\n${notice}`), st.output);
});

test("a long review keeps its verdict line, and a secret across the cap is masked whole before the cut", async () => {
	const token = `github_pat_${"A".repeat(40)}`;
	const head = "PASS\n";
	// The cap cuts the token 25 characters in: "github_pat_" and 14 of its letters, fewer than the 20 the mask needs.
	// A space before the token: the mask needs a word boundary there, as in real text.
	const fill = "x".repeat(OUTPUT_CAP - head.length - 26);
	const st = await run(fakeAgy([`${head}${fill} ${token}\n${"y".repeat(20_000)}`]));
	assert.equal(st.status, "completed", st.error);
	assert.ok(st.output.startsWith("PASS\n"), st.output.slice(0, 40));
	assert.match(st.output, /\[truncated: output exceeded/);
	assert.ok(!st.output.includes("github_pat_A"), "no unmasked part of the token");
});

test("answers are redacted whole: a private key the old per-answer cut split is masked, after masks shortened the text before it", async () => {
	// 300 API-key-shaped tokens (63 characters each) shrink by about 13,500 characters when masked. The key starts 500
	// characters before the old raw cut (OUTPUT_CAP + 8 KB): cut there it had no END line, stayed unmasked and moved
	// inside the capped output.
	const head = "PASS\n";
	const tokens = Array.from({ length: 300 }, () => `sk-${"a".repeat(60)} `).join("");
	const keyAt = OUTPUT_CAP + 8 * 1024 - 500;
	const fill = "x".repeat(keyAt - head.length - tokens.length);
	const key = ["-----BEGIN", " RSA PRIVATE KEY-----\nMIIEkeybody", "Q".repeat(3000), "\n-----END", " RSA PRIVATE KEY-----"].join("");
	const st = await run(fakeAgy([`${head}${tokens}${fill}${key}\nend\n`]));
	assert.equal(st.status, "completed", st.error);
	assert.ok(st.output.startsWith("PASS\n"), st.output.slice(0, 40));
	assert.ok(!st.output.includes("MIIEkeybody"), "no part of the key body");
	assert.ok(!st.output.includes("sk-aaaa"), "every token masked");
});

test("finished step indices are bounded even when their deltas cost no text budget", async () => {
	const done = (step_index, text_delta) => ({ state: "DONE", step_index, text_delta });
	const steps = Array.from({ length: AGY_ANSWER_STEPS_MAX }, (_, i) => done(i + 10, ""));
	const st = await run(fakeAgy([], { response: "PASS", steps: [...steps, done(AGY_ANSWER_STEPS_MAX + 10, "PASS")] }));
	assert.equal(st.status, "error");
	assert.equal(st.error, AGY_NO_VERDICT);
});

test("a long review with more progress notes than the kept items still ends on its verdict", async () => {
	const notes = Array.from({ length: MAX_ITEMS_KEPT + 20 }, (_, i) => `${i}번 파일을 읽습니다.\n`);
	const st = await run(fakeAgy([...notes, VERDICT]));
	assert.equal(st.status, "completed", st.error);
	assert.ok(st.output.startsWith("FAIL\n"), st.output.slice(0, 40));
});

test("a reviewer run that sends more than the collection limit is no review", async () => {
	const st = await run(fakeAgy([`PASS\n${"z".repeat(AGY_ANSWER_MAX)}`]));
	assert.equal(st.status, "error");
	assert.equal(st.error, AGY_NO_VERDICT);
});

/** A fake agy that writes the prompt it got on stdin to `file` and answers PASS. */
function promptRecorder(file) {
	const dir = tmpDir("xg-agy-prompt-");
	const bin = path.join(dir, "fake-agy.mjs");
	fs.writeFileSync(
		bin,
		`import fs from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
${usageStart(path.join(dir, "usage.json"))}
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
	fs.writeFileSync(${JSON.stringify(file)}, input);
	out({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["read_file"], permission_mode: "request-review" } });
	out({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "PASS\\nok", duration_seconds: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } } });
});
${USAGE_END}
`,
	);
	return bin;
}

test("a read-only reviewer is told it cannot run commands: run-only checks are NOT RUN, and FAIL is kept for defects it found", async () => {
	// 2026-12-08: every FAIL of an agy reviewer since 12-05 (4 of 12 runs) came from a denied command, not from a defect,
	// and in the auto-review loop such a FAIL spends a fix round. The lead runs the checks itself (decision 2026-12-07).
	for (const target of ["agent:reviewer", "agent:security-reviewer"]) {
		const file = path.join(tmpDir("xg-agy-prompt-out-"), "stdin.txt");
		const st = await run(promptRecorder(file), { target });
		assert.equal(st.status, "completed", st.error);
		const sent = fs.readFileSync(file, "utf8");
		assert.ok(sent.includes(AGY_REVIEW_NO_COMMANDS), `${target}: the note is in the prompt`);
		assert.ok(sent.indexOf(AGY_REVIEW_NO_COMMANDS) > sent.indexOf("git diff를 보고"), `${target}: after the task prompt, so it is the last word`);
	}
	const file = path.join(tmpDir("xg-agy-prompt-out-"), "stdin.txt");
	const other = await run(promptRecorder(file), { target: "category:multimodal", model: "agy/gemini-4-hydrogen-medium" });
	assert.equal(other.status, "completed", other.error);
	assert.ok(!fs.readFileSync(file, "utf8").includes(AGY_REVIEW_NO_COMMANDS), "other read-only targets get no reviewer note");
	assert.match(AGY_REVIEW_NO_COMMANDS, /NOT RUN/);
	assert.match(AGY_REVIEW_NO_COMMANDS, /FAIL/);
});

test("hasVerdictLine accepts what the auto-review parser accepts on the first line, nothing looser", () => {
	const ok = ["PASS", "FAIL\nx", "**PASS**", "  \t**FAIL**\t ", "\n\nPASS\r\nwhy", " \t\r\n FAIL \u2028x", "PASS\u2029x", "FAIL\r\n\r\nmath.js:2"];
	const bad = ["", "pass", "PASS.", "PASS: ok", "**PASS", "Verdict: FAIL", "확인합니다.\nPASS", "> PASS", "PASS\rbody", "\u2028FAIL", "\u00a0\nPASS",
		"\f\nPASS", "\r\rPASS", " \rPASS", "\u200bPASS", "PASS\u200b", "\x1b[1mPASS\x1b[0m", "**PASS**!", "***PASS***", "PASS PASS"];
	for (const s of ok) assert.equal(hasVerdictLine(s), true, JSON.stringify(s));
	for (const s of bad) assert.equal(hasVerdictLine(s), false, JSON.stringify(s));
	// The copy agrees with the parser the auto-review loop uses, on every case above.
	for (const s of [...ok, ...bad]) assert.equal(hasVerdictLine(s), parseReviewVerdict(s) !== "invalid", `differs from parseReviewVerdict on ${JSON.stringify(s)}`);
});
