// Tests for extensions/xiegent-memory/retro/retro.ts + index.ts (contract in task).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
	BLOCK_REASON,
	DEFAULT_KEYWORDS,
	JEV_THRESHOLD,
	RETRO_MARKER,
	SKIP_PHRASE,
	checkRelease,
	hashPrompt,
	isEligiblePrompt,
	isRetroNoteTarget,
	isSkipReply,
	jevVerdict,
	loadRetroConfig,
	matchesKeyword,
	retroInjection,
	retroNoteName,
	retroToolCall,
} from "../extensions/xiegent-memory/retro/retro.ts";
import registerRetro, { resolveNoteScope } from "../extensions/xiegent-memory/retro/index.ts";
import { applyBatch, ensureRepo, noteKey, noteKeyFor, notesDir } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const ENV_KEYS = [
	"XIEGENT_RETRO",
	"PI_TASK_DEPTH",
	"HOME",
	"USERPROFILE",
	"PI_CODING_AGENT_DIR",
	"XIEGENT_MEMORY_HOME",
	"XIEGENT_STATE_DIR",
];
let savedEnv = {};
beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	process.env.XIEGENT_RETRO = "on"; // the gate is opt-in; the default-off tests delete it
	delete process.env.PI_TASK_DEPTH;
});
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
});

function collectHandlers() {
	const handlers = {};
	registerRetro({ on: (name, fn) => (handlers[name] = fn) });
	return handlers;
}

const userStart = (handlers, prompt) => handlers.before_agent_start({ prompt, messageType: "user" }, { cwd: process.cwd() });
const toolCall = (handlers, toolName, input) =>
	handlers.tool_call({ toolName, input, toolCallId: `c-${toolName}-${Math.random()}` }, { cwd: process.cwd() });

// ---------- R1: eligibility ----------

test("R1: 지적 prompts are eligible, short/slash/system/marked ones are not", () => {
	assert.equal(isEligiblePrompt("Action 거의다 실패했는데?", "user"), true);
	assert.equal(isEligiblePrompt("push해", "user"), true); // eligible, but not a 지적 (see keyword tests)
	assert.equal(isEligiblePrompt("/skill:retro", "user"), false);
	assert.equal(isEligiblePrompt("<task-notification>hi</task-notification>", "user"), false);
	assert.equal(isEligiblePrompt("네", "user"), false);
	assert.equal(isEligiblePrompt("push해", "assistant"), false);
	assert.equal(isEligiblePrompt(`${RETRO_MARKER}\n지시`, "user"), false);
});

// ---------- R1: keyword fallback ----------

test("R1: today's 지적 prompts hit keywords", () => {
	assert.equal(matchesKeyword("Action 거의다 실패했는데?", DEFAULT_KEYWORDS), true);
	assert.equal(matchesKeyword("qa 현재 연결된 기기로 해라 왜이리 느리냐?", DEFAULT_KEYWORDS), true);
	assert.equal(matchesKeyword("작업 한개가 3시간이 넘은건 정상이 아니야 왜이러는거야?", DEFAULT_KEYWORDS), true);
});

test("R1: plain prompts do not hit keywords", () => {
	for (const p of ["push해", "수정해", "메일은 패스", "SMS 에뮬레이터에서만 가능한거야?"]) {
		assert.equal(matchesKeyword(p, DEFAULT_KEYWORDS), false, p);
	}
});

test("R1: a 지적 without keywords needs Jev", () => {
	// No keyword covers this one; only the Jev path can catch it.
	assert.equal(matchesKeyword("지금도 clarify 적용해서 하고있는거 맞아?", DEFAULT_KEYWORDS), false);
});

test("R1: jevVerdict honors the 0.7 threshold and fails closed", () => {
	assert.equal(JEV_THRESHOLD, 0.7);
	assert.deepEqual(jevVerdict({ stopReason: "stop", answers: { pointed: { probability: 0.8 } } }), {
		pointed: true,
		p: 0.8,
	});
	assert.deepEqual(jevVerdict({ stopReason: "stop", answers: { pointed: { probability: 0.5 } } }), {
		pointed: false,
		p: 0.5,
	});
	assert.deepEqual(jevVerdict({ stopReason: "error", answers: {} }), { pointed: false, p: null });
	assert.deepEqual(jevVerdict({ stopReason: "stop", answers: {} }), { pointed: false, p: null });
});

test("R1: loadRetroConfig falls back to defaults, honors keywords override", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retro-cfg-"));
	assert.deepEqual(loadRetroConfig(dir).keywords, DEFAULT_KEYWORDS);
	fs.writeFileSync(path.join(dir, "xiegent-retro.json"), JSON.stringify({ keywords: ["별로", "실망"] }));
	assert.deepEqual(loadRetroConfig(dir).keywords, ["별로", "실망"]);
	fs.writeFileSync(path.join(dir, "xiegent-retro.json"), "{broken");
	assert.deepEqual(loadRetroConfig(dir).keywords, DEFAULT_KEYWORDS);
});

// ---------- R2: injection ----------

test("R2: retroInjection is invisible-ready, marked, and at most 5 lines", () => {
	const lines = retroInjection().split("\n");
	assert.ok(lines.length <= 5, `got ${lines.length} lines`);
	assert.equal(lines[0], RETRO_MARKER);
	const text = retroInjection();
	assert.ok(text.includes("notes/retro-"));
	assert.ok(text.includes("skills/retro/SKILL.md"));
	assert.ok(text.includes("check"));
});

test("R2 backprop: injection keeps the 5-line cap, names 원인 위치, and drops the rules-add instruction", () => {
	const text = retroInjection();
	assert.ok(text.split("\n").length <= 5, `got ${text.split("\n").length} lines`);
	assert.ok(text.includes("Owner"));
	assert.ok(!text.includes("rules에 한 줄 추가"));
	assert.ok(!text.includes("add a line to rules"));
	// The five item names of R1 are all present.
	for (const item of ["Problem", "Why missed", "Next", "Owner", "Prescription & falsification"]) {
		assert.ok(text.includes(item), item);
	}
	// It tells the agent to look for an existing line before adding one.
	assert.match(text, /search/);
	assert.ok(text.includes("skills/retro/SKILL.md"));
});

// ---------- R3: blocking ----------

const PENDING = true;

test("R2 backprop: the block reason names 원인 위치, so a blocked edit asks for it", () => {
	assert.ok(BLOCK_REASON.includes("owner"));
	assert.ok(!BLOCK_REASON.includes("rules에 한 줄 추가"));
	assert.ok(!BLOCK_REASON.includes("add a line to rules"));
	const v = retroToolCall("edit", { path: "a.ts" }, PENDING);
	assert.equal(v?.block, true);
	assert.ok(v?.reason.includes("owner"));
});

test("R3: edit/write are blocked while pending, free otherwise", () => {
	for (const tool of ["edit", "write"]) {
		const v = retroToolCall(tool, { path: "a.ts" }, PENDING);
		assert.equal(v?.block, true);
		assert.equal(v?.reason, BLOCK_REASON);
		assert.equal(retroToolCall(tool, { path: "a.ts" }, false), undefined);
	}
});

test("R3: mutating bash is blocked, readonly bash is allowed", () => {
	assert.equal(retroToolCall("bash", { command: "rm -rf dist" }, PENDING)?.block, true);
	assert.equal(retroToolCall("bash", { command: "ls" }, PENDING), undefined);
	assert.equal(retroToolCall("bash", { command: "git status" }, PENDING), undefined);
});

test("R3: implementer task delegation is blocked, research roles are allowed", () => {
	for (const role of ["backend", "frontend", "designer", "devops"]) {
		assert.equal(retroToolCall("task", { subagent_type: role }, PENDING)?.block, true, role);
	}
	assert.equal(
		retroToolCall("task", { tasks: [{ subagent_type: "backend" }, { subagent_type: "explore" }] }, PENDING)
			?.block,
		true,
	);
	assert.equal(retroToolCall("task", { category: "quick" }, PENDING)?.block, true);
	for (const role of ["explore", "librarian", "reviewer", "qa"]) {
		assert.equal(retroToolCall("task", { subagent_type: role }, PENDING), undefined, role);
	}
});

test("R3: read/memory/ask_user are never blocked", () => {
	for (const [tool, input] of [
		["read", { path: "a.ts" }],
		["memory", { action: "add", target: "notes/retro-x.md", text: "t" }],
		["ask_user", { questions: [] }],
	]) {
		assert.equal(retroToolCall(tool, input, PENDING), undefined, tool);
	}
});

// ---------- R4: release ----------

const GOOD_TEXT = "문제: 저장이 실패하는데 성공이라 했다. 왜 놓쳤나: 읽기 확인이 없었다. 다음엔: 저장 후 읽어 검증한다. 원인 위치: skills/retro/SKILL.md.";

test("R4: successful retro save releases", () => {
	assert.deepEqual(
		checkRelease({ action: "add", target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT, isError: false }),
		{ released: true },
	);
	assert.deepEqual(
		checkRelease({ action: "replace", target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT, isError: false }),
		{ released: true },
	);
});

test("R4: non-retro target does not release", () => {
	assert.deepEqual(checkRelease({ action: "add", target: "notes/foo.md", text: GOOD_TEXT, isError: false }), {
		released: false,
		retro: false,
	});
});

test("R4: missing items do not release and are named", () => {
	// 원인 위치 is present, so the missing needle is 왜·원인 (2026-11-11 R3 migration).
	const r = checkRelease({ action: "add", target: "notes/retro-2026-11-03-x.md", text: "문제: 뭔가. 다음엔: 잘하기. 원인 위치: x.", isError: false });
	assert.equal(r.released, false);
	assert.equal(r.retro, true);
	assert.deepEqual(r.missing, ["왜·원인"]);
});

test("R4: failed save and English items", () => {
	assert.deepEqual(
		checkRelease({ action: "add", target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT, isError: true }),
		{ released: false, retro: false },
	);
	assert.deepEqual(
		checkRelease({ action: "add", target: "notes/retro-2026-11-03-x.md", text: "problem ... why ... next ... owner ...", isError: false }),
		{ released: true },
	);
});

test("R4: read/search/remove success never releases, errored add never releases", () => {
	for (const action of ["read", "search", "remove", undefined]) {
		assert.deepEqual(
			checkRelease({ action, target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT, isError: false }),
			{ released: false, retro: false },
			`action=${String(action)}`,
		);
	}
	assert.deepEqual(
		checkRelease({ action: "add", target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT, isError: true }),
		{ released: false, retro: false },
	);
	assert.deepEqual(
		checkRelease({ action: "read", target: "notes/retro-existing.md", text: GOOD_TEXT, isError: false }),
		{ released: false, retro: false },
	);
});

test("R4: add success with retro target and all three items releases", () => {
	assert.deepEqual(
		checkRelease({ action: "add", target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT, isError: false }),
		{ released: true },
	);
});

// ---------- R3 (2026-11-11 retro backprop): 원인 위치 needle ----------

test("R3 backprop: an add success with only 문제/왜/다음 is not released and names 원인 위치", () => {
	const r = checkRelease({
		action: "add",
		target: "notes/retro-x.md",
		text: "문제: 저장이 실패했다. 왜 놓쳤나: 확인 단계가 없었다. 다음엔: 저장 후 읽어 검증한다.",
		isError: false,
	});
	assert.equal(r.released, false);
	assert.equal(r.retro, true);
	assert.deepEqual(r.missing, ["원인 위치"]);
});

test("R3 backprop: 원인 위치 with a path plus the three items releases", () => {
	assert.deepEqual(
		checkRelease({
			action: "add",
			target: "notes/retro-x.md",
			text: "문제: 저장이 실패했다. 왜 놓쳤나: 확인 단계가 없었다. 다음엔: 저장 후 읽어 검증한다. 원인 위치: skills/retro/SKILL.md",
			isError: false,
		}),
		{ released: true },
	);
});

test("R3 backprop: an English body with problem/why/next/owner releases", () => {
	assert.deepEqual(
		checkRelease({
			action: "add",
			target: "notes/retro-x.md",
			text: "Problem: the save failed. Why: no read-back check. Next: verify after saving. Owner: extensions/xiegent-memory/store.ts",
			isError: false,
		}),
		{ released: true },
	);
});

test("R3 backprop: 원인 in the 왜·원인 sense does not fill the 원인 위치 needle", () => {
	const r = checkRelease({
		action: "add",
		target: "notes/retro-x.md",
		text: "문제: 저장이 실패했다. 왜 놓쳤나: 원인은 확인 단계 누락이다. 다음엔: 저장 후 읽어 검증한다.",
		isError: false,
	});
	assert.equal(r.released, false);
	assert.equal(r.retro, true);
	assert.deepEqual(r.missing, ["원인 위치"]);
});

test("R3 backprop: a lone 원인 위치 line does not also fill 왜·원인", () => {
	const r = checkRelease({
		action: "add",
		target: "notes/retro-x.md",
		text: "문제: 저장이 실패했다. 다음엔: 저장 후 읽어 검증한다. 원인 위치: x",
		isError: false,
	});
	assert.equal(r.released, false);
	assert.equal(r.retro, true);
	assert.deepEqual(r.missing, ["왜·원인"]);
});

// ---------- R5: skip, off, log ----------

test("R5: skip phrase is detected", () => {
	assert.equal(SKIP_PHRASE, "회고 스킵");
	assert.equal(isSkipReply("회고 스킵하고 진행해"), true);
	assert.equal(isSkipReply("수정해"), false);
	assert.equal(isSkipReply("  Skip retro  "), true);
	assert.equal(isSkipReply("Do not skip retro"), false);
});

test("R5: hashPrompt is stable and hides the text", () => {
	const h = hashPrompt("Action 거의다 실패했는데?");
	assert.equal(h, hashPrompt("Action 거의다 실패했는데?"));
	assert.ok(!h.includes("Action"));
});

// ---------- index wiring ----------

test("wiring: 지적 prompt injects an invisible retro message; plain prompt does nothing", async () => {
	const handlers = collectHandlers();
	const res = await userStart(handlers, "Action 거의다 실패했는데?");
	assert.ok(res);
	assert.equal(res.message.customType, "xiegent-retro");
	assert.equal(res.message.display, false);
	assert.ok(res.message.content.startsWith(RETRO_MARKER));
	assert.ok(res.message.content.split("\n").length <= 5);

	const handlers2 = collectHandlers();
	assert.equal(await userStart(handlers2, "push해"), undefined);
});

test("wiring: pending blocks edit and backend task, then a retro save releases", async () => {
	const handlers = collectHandlers();
	await userStart(handlers, "qa 현재 연결된 기기로 해라 왜이리 느리냐?");
	const edit = () => toolCall(handlers, "edit", { path: "a.ts" });
	assert.equal((await edit())?.block, true);
	assert.equal((await toolCall(handlers, "task", { subagent_type: "backend" }))?.block, true);
	assert.equal(await toolCall(handlers, "task", { subagent_type: "explore" }), undefined);

	const mem = { toolName: "memory", toolCallId: "m1", input: { action: "add", target: "notes/retro-2026-11-03-x.md", text: GOOD_TEXT } };
	assert.equal(await handlers.tool_call(mem, { cwd: process.cwd() }), undefined);
	await handlers.tool_result({ toolName: "memory", toolCallId: "m1", isError: false, content: [] }, {});
	assert.equal(await edit(), undefined);
});

test("wiring: retro save with missing items keeps the block and notes what is missing", async () => {
	const handlers = collectHandlers();
	await userStart(handlers, "Action 거의다 실패했는데?");
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "m2", input: { action: "add", target: "notes/retro-2026-11-03-x.md", text: "문제만 있음" } },
		{ cwd: process.cwd() },
	);
	const note = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "m2", isError: false, content: [{ type: "text", text: "Saved" }] },
		{},
	);
	assert.ok(note);
	assert.ok(note.content.at(-1).text.includes("missing items (why"));
	assert.equal((await toolCall(handlers, "edit", { path: "a.ts" }))?.block, true);
});

test("wiring: memory read success with three items does not release", async () => {
	const handlers = collectHandlers();
	await userStart(handlers, "Action 거의다 실패했는데?");
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "m3", input: { action: "read", target: "notes/retro-existing.md", text: GOOD_TEXT } },
		{ cwd: process.cwd() },
	);
	await handlers.tool_result({ toolName: "memory", toolCallId: "m3", isError: false, content: [] }, {});
	assert.equal((await toolCall(handlers, "edit", { path: "a.ts" }))?.block, true);
});

test("R3 backprop wiring: three items keep the block and say 원인 위치 is missing; adding it releases", async () => {
	const handlers = collectHandlers();
	await userStart(handlers, "Action 거의다 실패했는데?");
	const edit = () => toolCall(handlers, "edit", { path: "a.ts" });
	assert.equal((await edit())?.block, true);

	const threeItems = "문제: 저장이 실패했다. 왜 놓쳤나: 확인 단계가 없었다. 다음엔: 저장 후 읽어 검증한다.";
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "m4", input: { action: "add", target: "notes/retro-x.md", text: threeItems } },
		{ cwd: process.cwd() },
	);
	const note = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "m4", isError: false, content: [{ type: "text", text: "Saved" }] },
		{},
	);
	assert.ok(note);
	const hint = note.content.at(-1).text;
	assert.ok(hint.includes("missing items (owner)"), hint);
	assert.equal((await edit())?.block, true, "three items must not release");

	const fiveItems = `${threeItems} 원인 위치: extensions/xiegent-memory/retro/retro.ts. 처방·반증: 미검증.`;
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "m5", input: { action: "replace", target: "notes/retro-x.md", text: fiveItems } },
		{ cwd: process.cwd() },
	);
	await handlers.tool_result({ toolName: "memory", toolCallId: "m5", isError: false, content: [] }, {});
	assert.equal(await edit(), undefined, "원인 위치 must release");
});

test("wiring: '회고 스킵' releases once", async () => {
	const handlers = collectHandlers();
	await userStart(handlers, "Action 거의다 실패했는데?");
	assert.equal((await toolCall(handlers, "edit", { path: "a.ts" }))?.block, true);
	await userStart(handlers, "회고 스킵하고 진행해");
	assert.equal(await toolCall(handlers, "edit", { path: "a.ts" }), undefined);
});

test("wiring: XIEGENT_RETRO=off registers nothing", () => {
	process.env.XIEGENT_RETRO = "off";
	const handlers = collectHandlers();
	assert.deepEqual(Object.keys(handlers), []);
});

// ---------- R4 (#139): xiegent-retro.json optional enabled + XIEGENT_RETRO precedence ----------

function writeAgentConfig(raw) {
	const dir = tmpDir("retro-agent-");
	if (raw !== undefined) {
		fs.writeFileSync(path.join(dir, "xiegent-retro.json"), typeof raw === "string" ? raw : JSON.stringify(raw));
	}
	process.env.PI_CODING_AGENT_DIR = dir;
	return dir;
}

test("R4 (#139): loadRetroConfig supports optional boolean enabled independently of keywords", () => {
	const missingDir = tmpDir("retro-r4-missing-");
	assert.deepEqual(loadRetroConfig(missingDir), { enabled: false, keywords: DEFAULT_KEYWORDS });

	const cases = [
		{ name: "enabled false only", raw: { enabled: false }, enabled: false, keywords: DEFAULT_KEYWORDS },
		{ name: "enabled true only", raw: { enabled: true }, enabled: true, keywords: DEFAULT_KEYWORDS },
		{
			name: "enabled false preserves custom keywords",
			raw: { enabled: false, keywords: ["별로", "실망"] },
			enabled: false,
			keywords: ["별로", "실망"],
		},
		{
			name: "enabled false with empty keywords keeps false and defaults keywords",
			raw: { enabled: false, keywords: [] },
			enabled: false,
			keywords: DEFAULT_KEYWORDS,
		},
		{
			name: "enabled false with non-string keywords keeps false and defaults keywords",
			raw: { enabled: false, keywords: [123, null] },
			enabled: false,
			keywords: DEFAULT_KEYWORDS,
		},
		{
			name: "string true does not enable and preserves keywords",
			raw: { enabled: "true", keywords: ["별로"] },
			enabled: false,
			keywords: ["별로"],
		},
		{
			name: "numeric 1 does not enable",
			raw: { enabled: 1, keywords: ["별로"] },
			enabled: false,
			keywords: ["별로"],
		},
		{
			name: "null enabled does not enable",
			raw: { enabled: null, keywords: ["별로"] },
			enabled: false,
			keywords: ["별로"],
		},
		{
			name: "typo key does not enable",
			raw: { enabeld: true, keywords: ["별로"] },
			enabled: false,
			keywords: ["별로"],
		},
		{ name: "json null", raw: "null", enabled: false, keywords: DEFAULT_KEYWORDS },
		{ name: "json array", raw: "[]", enabled: false, keywords: DEFAULT_KEYWORDS },
		{ name: "json boolean true", raw: "true", enabled: false, keywords: DEFAULT_KEYWORDS },
		{ name: "empty file", raw: "", enabled: false, keywords: DEFAULT_KEYWORDS },
		{ name: "malformed json", raw: "{broken", enabled: false, keywords: DEFAULT_KEYWORDS },
	];

	for (const tc of cases) {
		const dir = tmpDir("retro-r4-cfg-");
		fs.writeFileSync(path.join(dir, "xiegent-retro.json"), typeof tc.raw === "string" ? tc.raw : JSON.stringify(tc.raw));
		assert.deepEqual(loadRetroConfig(dir), { enabled: tc.enabled, keywords: tc.keywords }, tc.name);
	}
});

test("R4 (#139): a missing config or enabled:false registers nothing when XIEGENT_RETRO is unset or whitespace, and logs/blocks nothing", async () => {
	// Positive control: with enabled:true, handlers register, judge, log, and block.
	delete process.env.XIEGENT_RETRO;
	const stateOn = tmpDir("retro-r4-state-on-");
	process.env.XIEGENT_STATE_DIR = stateOn;
	writeAgentConfig({ enabled: true, keywords: ["커스텀지적"] });
	const activeHandlers = collectHandlers();
	assert.ok(Object.keys(activeHandlers).length > 0);
	const injected = await userStart(activeHandlers, "이건 커스텀지적 테스트야");
	assert.ok(injected);
	assert.equal((await toolCall(activeHandlers, "edit", { path: "a.ts" }))?.block, true);
	assert.equal(fs.existsSync(path.join(stateOn, "retro-log.jsonl")), true);

	// Disabled via config when XIEGENT_RETRO is unset, empty, or whitespace.
	for (const envVal of [undefined, "", "   ", "\t\n"]) {
		if (envVal === undefined) delete process.env.XIEGENT_RETRO;
		else process.env.XIEGENT_RETRO = envVal;
		const stateOff = tmpDir("retro-r4-state-off-");
		process.env.XIEGENT_STATE_DIR = stateOff;
		for (const raw of [undefined, { keywords: ["커스텀지적"] }, { enabled: false, keywords: ["커스텀지적"] }]) {
			writeAgentConfig(raw);
			assert.deepEqual(Object.keys(collectHandlers()), [], `env=${JSON.stringify(envVal)} raw=${JSON.stringify(raw)}`);
		}
		writeAgentConfig({ enabled: true });
		assert.ok(Object.keys(collectHandlers()).length > 0, `enabled:true with env=${JSON.stringify(envVal)}`);
		assert.equal(fs.existsSync(path.join(stateOff, "retro-log.jsonl")), false);
	}
});

test("R4 (#139): explicit non-empty XIEGENT_RETRO wins over xiegent-retro.json and preserves keywords", async () => {
	writeAgentConfig({ enabled: false, keywords: ["커스텀지적"] });
	for (const envVal of ["on", " ON ", "1", "true", "yes"]) {
		process.env.XIEGENT_RETRO = envVal;
		const handlers = collectHandlers();
		assert.ok(Object.keys(handlers).length > 0, `env=${JSON.stringify(envVal)}`);
		const res = await userStart(handlers, "이건 커스텀지적 테스트야");
		assert.ok(res, `custom keyword should still work for env=${JSON.stringify(envVal)}`);
		assert.equal((await toolCall(handlers, "edit", { path: "a.ts" }))?.block, true);
	}

	writeAgentConfig({ enabled: true, keywords: ["커스텀지적"] });
	for (const envVal of ["off", " OFF ", " Off ", "false", "False", "0", "no", " NO "]) {
		process.env.XIEGENT_RETRO = envVal;
		assert.deepEqual(Object.keys(collectHandlers()), [], `env=${JSON.stringify(envVal)}`);
	}
});

test("R4 (#139): only a true boolean turns the gate on; child process stays excluded even when enabled", () => {
	delete process.env.XIEGENT_RETRO;
	for (const raw of [{ enabled: "true" }, { enabled: 1 }, { enabled: null }, { enabeld: true }, "{broken", "null", ""]) {
		writeAgentConfig(raw);
		assert.deepEqual(Object.keys(collectHandlers()), [], `raw=${JSON.stringify(raw)}`);
	}

	// Child exclusion takes precedence before env and config.
	process.env.PI_TASK_DEPTH = "1";
	process.env.XIEGENT_RETRO = "on";
	writeAgentConfig({ enabled: true, keywords: ["커스텀지적"] });
	assert.deepEqual(Object.keys(collectHandlers()), []);

	delete process.env.XIEGENT_RETRO;
	writeAgentConfig({ enabled: false });
	assert.deepEqual(Object.keys(collectHandlers()), []);
});

test("R4 (#139): preserves non-blank PI_CODING_AGENT_DIR verbatim (leading space) and falls back on whitespace-only", () => {
	const parent = tmpDir("retro-r4-space-");
	const leadingDirName = " agent-dir";
	const leadingAbs = path.join(parent, leadingDirName);
	fs.mkdirSync(leadingAbs, { recursive: true });
	fs.writeFileSync(path.join(leadingAbs, "xiegent-retro.json"), JSON.stringify({ enabled: false, keywords: ["공백경로"] }));

	const prevCwd = process.cwd();
	try {
		process.chdir(parent);
		process.env.PI_CODING_AGENT_DIR = leadingDirName;
		assert.deepEqual(loadRetroConfig(), { enabled: false, keywords: ["공백경로"] });
		delete process.env.XIEGENT_RETRO;
		assert.deepEqual(Object.keys(collectHandlers()), []);

		// Whitespace-only env still falls back to home/.pi/agent (never reads repo/cwd).
		const fakeHome = tmpDir("retro-r4-home-");
		const homeAgent = path.join(fakeHome, ".pi", "agent");
		fs.mkdirSync(homeAgent, { recursive: true });
		fs.writeFileSync(path.join(homeAgent, "xiegent-retro.json"), JSON.stringify({ enabled: false, keywords: ["홈폴백"] }));
		process.env.HOME = fakeHome;
		process.env.USERPROFILE = fakeHome;
		process.env.PI_CODING_AGENT_DIR = "   ";
		assert.deepEqual(loadRetroConfig(), { enabled: false, keywords: ["홈폴백"] });
		process.env.PI_CODING_AGENT_DIR = "";
		assert.deepEqual(loadRetroConfig(), { enabled: false, keywords: ["홈폴백"] });
	} finally {
		process.chdir(prevCwd);
	}
});

// ---------- R1 (2026-11-22): replace verifies full note on disk ----------

function setupMemoryStore() {
	const home = tmpDir("retro-mem-");
	const cwd = tmpDir("retro-cwd-");
	ensureRepo(home);
	process.env.XIEGENT_MEMORY_HOME = home;
	return { home, cwd };
}

test("S1-1: partial replace on an already complete retro note emits no false warning", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-x.md";
	await applyBatch(home, [{ scope: "global", target, action: "add", text: `${GOOD_TEXT}\n처방·반증: 미검증`, cwd }]);
	await applyBatch(home, [{ scope: "global", target, action: "replace", old: "미검증", text: "검증됨", cwd }]);

	const handlers = collectHandlers();
	const input = { action: "replace", scope: "global", target, old: "미검증", text: "검증됨" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-1", input }, { cwd });
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s1-1", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.equal(out, undefined);
});

test("S1-2: replace adding missing 원인 위치 on disk releases pending gate", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-x.md";
	const threeItems = "문제: 저장이 실패했다. 왜 놓쳤나: 확인 단계가 없었다. 다음엔: 확인.";

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "add", text: threeItems, cwd }]);
	const addInput = { action: "add", scope: "project", target, text: threeItems };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-2-add", input: addInput }, { cwd });
	await handlers.tool_result({ toolName: "memory", toolCallId: "s1-2-add", isError: false, content: [{ type: "text", text: "Saved" }] }, { cwd });

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts", cwd }]);
	const input = { action: "replace", scope: "project", target, old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-2", input }, { cwd });
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s1-2", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.equal(out, undefined);
	assert.equal(await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }), undefined);
});

test("S1-3: replace with omitted scope defaults to project note on disk and releases", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-proj.md";
	const threeItems = "문제: 저장이 실패했다. 왜 놓쳤나: 확인 단계가 없었다. 다음엔: 확인.";

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	await applyBatch(home, [{ scope: "project", target, action: "add", text: threeItems, cwd }]);
	const addInput = { action: "add", target, text: threeItems };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-3-add", input: addInput }, { cwd });
	await handlers.tool_result({ toolName: "memory", toolCallId: "s1-3-add", isError: false, content: [{ type: "text", text: "Saved" }] }, { cwd });

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts", cwd }]);

	const input = { action: "replace", target, old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-3", input }, { cwd });
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s1-3", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.equal(out, undefined);
	assert.equal(await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }), undefined);
});

test("S1-4: deleting 원인 위치 via replace leaves gate blocked and names only 원인 위치", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-del.md";
	await applyBatch(home, [
		{ scope: "project", target, action: "add", text: "문제: p. 왜 놓쳤나: w. 다음엔: n.\n원인 위치: a.ts", cwd },
	]);

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "원인 위치: a.ts", text: "", cwd }]);
	const input = { action: "replace", scope: "project", target, old: "원인 위치: a.ts", text: "" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-4a", input }, { cwd });
	const out1 = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s1-4a", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out1);
	const msg1 = out1.content.at(-1).text;
	assert.ok(msg1.includes("missing items (owner)"), msg1);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }))?.block, true);

	// Even if rec.text carries all four needles, the disk body without 원인 위치 must win (no fallback to rec.text).
	const bypassInput = { action: "replace", scope: "project", target, old: "n.", text: GOOD_TEXT };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-4b", input: bypassInput }, { cwd });
	const out2 = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s1-4b", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out2);
	assert.ok(out2.content.at(-1).text.includes("missing items (owner)"), out2.content.at(-1).text);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }))?.block, true);
});

test("S1-5: replace with missing disk file fails closed when old or scope is present", async () => {
	const { cwd } = setupMemoryStore();
	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	for (const [id, input] of [
		["s1-5a", { action: "replace", scope: "project", target: "notes/retro-missing.md", old: "x", text: GOOD_TEXT }],
		["s1-5b", { action: "replace", target: "notes/retro-missing.md", old: "x", text: GOOD_TEXT }],
		["s1-5c", { action: "replace", scope: "global", target: "notes/retro-missing.md", text: GOOD_TEXT }],
	]) {
		await handlers.tool_call({ toolName: "memory", toolCallId: id, input }, { cwd });
		const out = await handlers.tool_result(
			{ toolName: "memory", toolCallId: id, isError: false, content: [{ type: "text", text: "Replaced" }] },
			{ cwd },
		);
		assert.ok(out, id);
		assert.ok(out.content.at(-1).text.includes("[retro-gate] Not accepted as a retro"), id);
		assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: `e-${id}`, input: { path: "a.ts" } }, { cwd }))?.block, true, id);
	}
});

test("S1-6: invalid targets, invalid scope fail closed, while CRLF note body releases", async () => {
	const badTargets = [
		"notes/retro-../other.md",
		"notes/retro-a/b.md",
		"notes/retro-a\\b.md",
		"notes/retro-x",
		"notes/retro-x\0.md",
		"notes/retro-x\n.md",
		"notes/retro-x\r.md",
	];
	for (const target of badTargets) {
		assert.equal(isRetroNoteTarget(target), false, target);
		assert.equal(retroNoteName(target), undefined, target);
		assert.deepEqual(checkRelease({ action: "replace", target, text: GOOD_TEXT, isError: false }), { released: false, retro: false }, target);
		assert.deepEqual(checkRelease({ action: "add", target, text: GOOD_TEXT, isError: false }), { released: false, retro: false }, target);
	}
	assert.equal(isRetroNoteTarget("notes\\retro-win.md"), true);
	assert.equal(retroNoteName("notes\\retro-win.md"), "retro-win.md");
	assert.equal(resolveNoteScope("global"), "global");
	assert.equal(resolveNoteScope("project"), "project");
	assert.equal(resolveNoteScope(undefined), "project");
	assert.equal(resolveNoteScope("invalid"), undefined);
	assert.equal(resolveNoteScope(""), undefined);
	assert.equal(resolveNoteScope(null), undefined);

	const { home, cwd } = setupMemoryStore();
	const crlfTarget = "notes/retro-crlf.md";
	const threeItems = "문제: 저장 실패\n왜 놓쳤나: 확인 누락\n다음엔: 읽기 검증\n처방·반증: 미검증";

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	await applyBatch(home, [{ scope: "project", target: crlfTarget, action: "add", text: threeItems, cwd }]);
	const addCrlf = { action: "add", scope: "project", target: crlfTarget, text: threeItems };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-6-add", input: addCrlf }, { cwd });
	await handlers.tool_result({ toolName: "memory", toolCallId: "s1-6-add", isError: false, content: [{ type: "text", text: "Saved" }] }, { cwd });

	// Invalid scopes and invalid target must keep the gate blocked even when GOOD_TEXT is passed.
	for (const [id, input] of [
		["s1-6-bad-target", { action: "replace", scope: "project", target: "notes/retro-../other.md", old: "x", text: GOOD_TEXT }],
		["s1-6-bad-scope", { action: "replace", scope: "invalid", target: crlfTarget, old: "x", text: GOOD_TEXT }],
		["s1-6-empty-scope", { action: "replace", scope: "", target: crlfTarget, old: "x", text: GOOD_TEXT }],
	]) {
		await handlers.tool_call({ toolName: "memory", toolCallId: id, input }, { cwd });
		await handlers.tool_result({ toolName: "memory", toolCallId: id, isError: false, content: [] }, { cwd });
		assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: `e-${id}`, input: { path: "a.ts" } }, { cwd }))?.block, true, id);
	}

	// Valid CRLF disk note releases on replace.
	fs.writeFileSync(
		path.join(notesDir(home, "project", cwd), "retro-crlf.md"),
		"문제: 저장 실패\r\n왜 놓쳤나: 확인 누락\r\n다음엔: 읽기 검증\r\n원인 위치: retro/index.ts\r\n처방·반증: 검증됨\r\n",
		"utf8",
	);
	const crlfInput = { action: "replace", scope: "project", target: crlfTarget, old: "미검증", text: "검증됨" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s1-6-crlf", input: crlfInput }, { cwd });
	const crlfOut = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s1-6-crlf", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.equal(crlfOut, undefined);
	assert.equal(await handlers.tool_call({ toolName: "edit", toolCallId: "e-crlf", input: { path: "a.ts" } }, { cwd }), undefined);
});

// ---------- R3 (2026-11-22): stale retro note replace cannot release ----------

test("S3-5 (pure): noteKeyFor folds case only when ignoreCase is true, and noteKey reads repo core.ignorecase", () => {
	const dir = path.join(os.tmpdir(), "retro-key-dir");
	assert.equal(noteKeyFor(dir, "retro-Case.md", true), noteKeyFor(dir, "retro-case.md", true));
	assert.notEqual(noteKeyFor(dir, "retro-Case.md", false), noteKeyFor(dir, "retro-case.md", false));
	assert.equal(noteKeyFor(dir, "retro-Case.md", true), `${dir}\0retro-case.md`);
	assert.equal(noteKeyFor(dir, "retro-Case.md", false), `${dir}\0retro-Case.md`);

	const { home, cwd } = setupMemoryStore();
	execFileSync("git", ["config", "core.ignorecase", "true"], { cwd: home });
	assert.equal(noteKey(home, "project", cwd, "retro-Case.md"), noteKey(home, "project", cwd, "retro-case.md"));
	execFileSync("git", ["config", "core.ignorecase", "false"], { cwd: home });
	assert.notEqual(noteKey(home, "project", cwd, "retro-Case.md"), noteKey(home, "project", cwd, "retro-case.md"));
});

const STALE_WARNING =
	"[retro-gate] Replacing a retro note that existed before this criticism does not count. Save a new retro for this criticism with action add to notes/retro-*.md (problem / why / next / owner / prescription & falsification).";

test("S3-1: replacing a pre-existing complete retro note keeps gate locked and emits R3-3 warning", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-stale.md";
	await applyBatch(home, [{ scope: "project", target, action: "add", text: `${GOOD_TEXT}\n처방·반증: 미검증`, cwd }]);

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "미검증", text: "검증됨", cwd }]);
	const input = { action: "replace", scope: "project", target, old: "미검증", text: "검증됨" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-1", input }, { cwd });
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-1", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out);
	assert.equal(out.content.at(-1).text, STALE_WARNING);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }))?.block, true);
});

test("S3-2: two-step delete then re-add of 원인 위치 on a pre-existing note stays locked", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-twostep.md";
	await applyBatch(home, [
		{ scope: "project", target, action: "add", text: "문제: p. 왜 놓쳤나: w. 다음엔: n.\n원인 위치: a.ts", cwd },
	]);

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "\n원인 위치: a.ts", text: "", cwd }]);
	const rep1 = { action: "replace", scope: "project", target, old: "\n원인 위치: a.ts", text: "" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-2a", input: rep1 }, { cwd });
	const out1 = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-2a", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out1.content.at(-1).text.includes("missing items (owner)"));
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "다음엔: n.", text: "다음엔: n.\n원인 위치: a.ts", cwd }]);
	const rep2 = { action: "replace", scope: "project", target, old: "다음엔: n.", text: "다음엔: n.\n원인 위치: a.ts" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-2b", input: rep2 }, { cwd });
	const out2 = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-2b", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out2);
	assert.equal(out2.content.at(-1).text, STALE_WARNING);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }))?.block, true);
});

test("S3-3: a note added during a previous pending retro cannot release a later pending retro via replace", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-prev.md";
	const handlers = collectHandlers();

	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });
	await applyBatch(home, [{ scope: "project", target, action: "add", text: `${GOOD_TEXT}\n처방·반증: 미검증`, cwd }]);
	const addInput = { action: "add", scope: "project", target, text: `${GOOD_TEXT}\n처방·반증: 미검증` };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-3-add", input: addInput }, { cwd });
	await handlers.tool_result({ toolName: "memory", toolCallId: "s3-3-add", isError: false, content: [{ type: "text", text: "Saved" }] }, { cwd });
	assert.equal(await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }), undefined);

	await handlers.before_agent_start({ prompt: "왜 또 실패했지?", messageType: "user" }, { cwd });
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "미검증", text: "검증됨", cwd }]);
	const repInput = { action: "replace", scope: "project", target, old: "미검증", text: "검증됨" };
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-3-rep", input: repInput }, { cwd });
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-3-rep", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out);
	assert.equal(out.content.at(-1).text, STALE_WARNING);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e3", input: { path: "a.ts" } }, { cwd }))?.block, true);
});

test("S3-4: 3-item add during current pending followed by replace adding 원인 위치 releases", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-s34.md";
	const threeItems = "문제: 저장 실패. 왜 놓쳤나: 확인 누락. 다음엔: 확인.";
	const handlers = collectHandlers();

	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });
	await applyBatch(home, [{ scope: "project", target, action: "add", text: threeItems, cwd }]);
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-4-add", input: { action: "add", scope: "project", target, text: threeItems } }, { cwd });
	const addOut = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-4-add", isError: false, content: [{ type: "text", text: "Saved" }] },
		{ cwd },
	);
	assert.ok(addOut.content.at(-1).text.includes("missing items (owner)"));
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts", cwd }]);
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "s3-4-rep", input: { action: "replace", scope: "project", target, old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts" } },
		{ cwd },
	);
	const repOut = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-4-rep", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.equal(repOut, undefined);
	assert.equal(await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }), undefined);
});

test("S3-5 (entry): in a core.ignorecase=false repo, add(retro-old.md) cannot authorize replace(retro-OLD.md)", async () => {
	const { home, cwd } = setupMemoryStore();
	execFileSync("git", ["config", "core.ignorecase", "false"], { cwd: home });
	const oldTarget = "notes/retro-OLD.md";
	const lowerTarget = "notes/retro-old.md";
	await applyBatch(home, [{ scope: "project", target: oldTarget, action: "add", text: `${GOOD_TEXT}\n처방·반증: 미검증`, cwd }]);

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	const threeItems = "문제: 저장 실패. 왜 놓쳤나: 확인 누락. 다음엔: 확인.";
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-5-add", input: { action: "add", scope: "project", target: lowerTarget, text: threeItems } }, { cwd });
	let addErr = false;
	try {
		await applyBatch(home, [{ scope: "project", target: lowerTarget, action: "add", text: threeItems, cwd }]);
	} catch (err) {
		assert.match(err.message, /already exists/);
		addErr = true;
	}
	await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-5-add", isError: addErr, content: [{ type: "text", text: addErr ? "already exists" : "Saved" }] },
		{ cwd },
	);

	await applyBatch(home, [{ scope: "project", target: oldTarget, action: "replace", old: "미검증", text: "검증됨", cwd }]);
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "s3-5-rep", input: { action: "replace", scope: "project", target: oldTarget, old: "미검증", text: "검증됨" } },
		{ cwd },
	);
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-5-rep", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out);
	assert.equal(out.content.at(-1).text, STALE_WARNING);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e-s35", input: { path: "a.ts" } }, { cwd }))?.block, true);
});

test("S3-7: failed add (isError: true) does not authorize subsequent replace on that note", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-erradd.md";
	await applyBatch(home, [{ scope: "project", target, action: "add", text: `${GOOD_TEXT}\n처방·반증: 미검증`, cwd }]);

	const handlers = collectHandlers();
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });

	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-7-add", input: { action: "add", scope: "project", target, text: GOOD_TEXT } }, { cwd });
	await assert.rejects(() => applyBatch(home, [{ scope: "project", target, action: "add", text: GOOD_TEXT, cwd }]), /already exists/);
	await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-7-add", isError: true, content: [{ type: "text", text: "already exists" }] },
		{ cwd },
	);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "미검증", text: "검증됨", cwd }]);
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "s3-7-rep", input: { action: "replace", scope: "project", target, old: "미검증", text: "검증됨" } },
		{ cwd },
	);
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-7-rep", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out);
	assert.equal(out.content.at(-1).text, STALE_WARNING);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }))?.block, true);
});

test("S3-8: '회고 스킵' clears pendingNotes so a pre-skip 3-item note cannot release the next retro", async () => {
	const { home, cwd } = setupMemoryStore();
	const target = "notes/retro-2026-11-22-skip.md";
	const threeItems = "문제: 저장 실패. 왜 놓쳤나: 확인 누락. 다음엔: 확인.";
	const handlers = collectHandlers();

	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd });
	await applyBatch(home, [{ scope: "project", target, action: "add", text: threeItems, cwd }]);
	await handlers.tool_call({ toolName: "memory", toolCallId: "s3-8-add", input: { action: "add", scope: "project", target, text: threeItems } }, { cwd });
	await handlers.tool_result({ toolName: "memory", toolCallId: "s3-8-add", isError: false, content: [{ type: "text", text: "Saved" }] }, { cwd });

	await handlers.before_agent_start({ prompt: "회고 스킵하고 진행해", messageType: "user" }, { cwd });
	assert.equal(await handlers.tool_call({ toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } }, { cwd }), undefined);

	await handlers.before_agent_start({ prompt: "왜 또 실패했지?", messageType: "user" }, { cwd });
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e2", input: { path: "a.ts" } }, { cwd }))?.block, true);

	await applyBatch(home, [{ scope: "project", target, action: "replace", old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts", cwd }]);
	await handlers.tool_call(
		{ toolName: "memory", toolCallId: "s3-8-rep", input: { action: "replace", scope: "project", target, old: "다음엔: 확인.", text: "다음엔: 확인.\n원인 위치: a.ts" } },
		{ cwd },
	);
	const out = await handlers.tool_result(
		{ toolName: "memory", toolCallId: "s3-8-rep", isError: false, content: [{ type: "text", text: "Replaced" }] },
		{ cwd },
	);
	assert.ok(out);
	assert.equal(out.content.at(-1).text, STALE_WARNING);
	assert.equal((await handlers.tool_call({ toolName: "edit", toolCallId: "e3", input: { path: "a.ts" } }, { cwd }))?.block, true);
});
