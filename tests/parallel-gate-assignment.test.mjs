// Assignment check (구현 담당 확인) in the real parallel-gate factory
// (extensions/xiegent-guard/gate/index.ts) on a fake pi: a task call that hands work to
// backend/frontend/designer/planner is blocked until, in the current request, an ask_user
// offering both "리드가 직접" and "하위로 분리" got a non-error result, or the user's own prompt
// said who does the work. The check is turned on by the factory argument (the test preload
// switches the env flag off for every other test file).
// Reverting the block in tool_call makes the "blocked" cases fail; reverting the ask_user or
// prompt handling makes the "allowed after" cases fail.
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
const ASSIGN = /\[assignment-gate\]/;

/** Wires the gate on a fake pi; returns helpers that run its real handlers. */
function wire(opts = { assignment: true }) {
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
		prompt: (prompt) => {
			const guidelines = [];
			handlers.before_agent_start[0]({ prompt, systemPromptOptions: { promptGuidelines: guidelines } });
			return guidelines;
		},
		task: (input) => handlers.tool_call[0]({ toolName: "task", input, toolCallId: `c${++n}` }, { cwd: CWD }),
		/** Runs the real parallel_plan tool and returns its result text. */
		plan: async (parts) => (await tools.parallel_plan.execute(`p${++n}`, { parts }, undefined, undefined, { cwd: CWD })).content[0].text,
		ask: (input, isError = false, toolName = "ask_user") =>
			handlers.tool_result[0]({ toolName, input, toolCallId: `a${++n}`, isError, content: [{ type: "text", text: isError ? "error" : "User answered: 하위로 분리" }] }),
	};
}

const ASSIGN_QUESTION = {
	question: "이 구현을 누가 할까요?",
	options: [
		{ title: "하위로 분리 (추천)", description: "장점: 병렬, 자동 리뷰. 단점: 지시문 5분" },
		{ title: "리드가 직접", description: "장점: 맥락 그대로. 단점: 리뷰 따로" },
	],
};

test("an implementer task is blocked until the assignment question was asked", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	for (const role of ["backend", "frontend", "designer", "planner"]) {
		const v = g.task({ subagent_type: role, prompt: "x", single_reason: "one feature with its tests" });
		assert.ok(v?.block, `${role} must be blocked`);
		assert.match(v.reason, ASSIGN);
		assert.match(v.reason, /리드가 직접/);
		assert.match(v.reason, /하위로 분리/);
	}
	// a batch with one implementer item among others is blocked too
	assert.match(g.task({ tasks: [{ subagent_type: "explore" }, { subagent_type: "frontend" }] })?.reason ?? "", ASSIGN);
});

test("non-implementer roles and resumed tasks never need the question", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	for (const role of ["explore", "librarian", "reviewer", "security-reviewer", "debugger", "devops", "qa"]) {
		const v = g.task({ subagent_type: role, prompt: "x" });
		assert.ok(!v || !ASSIGN.test(v.reason), `${role} must not hit the assignment check`);
	}
	const resumed = g.task({ subagent_type: "backend", prompt: "x", resume: "t1@abcd1234" });
	assert.ok(!resumed || !ASSIGN.test(resumed.reason), "a resumed implementer continues earlier work");
});

test("an answered lead/split ask_user releases the block for the current request only", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	assert.match(g.task({ subagent_type: "backend", prompt: "x" })?.reason ?? "", ASSIGN);
	g.ask(ASSIGN_QUESTION);
	assert.equal(g.task({ subagent_type: "backend", prompt: "x" }), undefined);
	// a short follow-up keeps it; an injected "<" message keeps it
	g.prompt("응");
	g.prompt("<task-notification>t1 completed</task-notification>");
	assert.equal(g.task({ subagent_type: "backend", prompt: "x" }), undefined);
	// a real new request asks again
	g.prompt("이번엔 결제 화면을 새로 만들어줘");
	assert.match(g.task({ subagent_type: "frontend", prompt: "x" })?.reason ?? "", ASSIGN);
});

test("the batch form of ask_user counts, an unrelated or failed ask_user does not", () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	g.ask({ question: "명확도 확인", options: [{ title: "모든 프로젝트" }, { title: "스킵" }] });
	assert.match(g.task({ subagent_type: "backend", prompt: "x" })?.reason ?? "", ASSIGN, "unrelated question");
	g.ask(ASSIGN_QUESTION, true);
	assert.match(g.task({ subagent_type: "backend", prompt: "x" })?.reason ?? "", ASSIGN, "error result");
	g.ask({ questions: [{ question: "누가 할까요?", options: [{ title: "리드가 직접" }, { title: "하위로 분리 (추천)" }] }, { question: "범위?" }] }, false, "mcp__ask_user__ask_user");
	assert.equal(g.task({ subagent_type: "backend", prompt: "x" }), undefined);
});

test("the user's own words settle who does it", () => {
	for (const p of ["나 자러갈거니까 자율적으로 진행해", "어려운 작업이라 나눠서 진행해", "이건 네가 직접 해", "알아서 해줘", "진행해. 지금부터 묻지말고 진행해"]) {
		const g = wire();
		g.prompt(p);
		assert.equal(g.task({ subagent_type: "backend", prompt: "x" }), undefined, p);
	}
	// injected text never counts, even when it carries the words
	const g = wire();
	g.prompt("결제 기능 만들어줘");
	g.prompt("<task-notification>자율적으로 진행해</task-notification>");
	assert.match(g.task({ subagent_type: "backend", prompt: "x" })?.reason ?? "", ASSIGN);
});

test("assignmentInstruction reads autonomy, split and direct; plain requests give nothing", () => {
	assert.equal(mod.assignmentInstruction("나 자러갈거니까 자율적으로 진행해"), "autonomous");
	assert.equal(mod.assignmentInstruction("지금부터 묻지 말고 진행해"), "autonomous");
	assert.equal(mod.assignmentInstruction("물어보지 말고 끝까지 해"), "autonomous");
	assert.equal(mod.assignmentInstruction("직접 나눠서 진행해"), "split");
	assert.equal(mod.assignmentInstruction("어려운 작업이야"), "split");
	assert.equal(mod.assignmentInstruction("리드가 직접 고쳐"), "direct");
	assert.equal(mod.assignmentInstruction("로그인 기능 만들어줘"), undefined);
	assert.equal(mod.assignmentInstruction("직접 확인해 봐"), undefined);
	assert.equal(mod.assignmentInstruction("리드가 할까요 분리할까요 라고 안을 준 후"), undefined);
});

test("issue #128: the gate's own option words '하위로 분리' and a plain '묻지 마' settle the assignment", () => {
	assert.equal(mod.assignmentInstruction("하위로 분리"), "split");
	assert.equal(mod.assignmentInstruction("하위로 분리하고 진행해"), "split");
	assert.equal(mod.assignmentInstruction("하위 에이전트로 분리해 줘"), "split");
	assert.equal(mod.assignmentInstruction("ask_user로 묻지 마라"), "autonomous");
	assert.equal(mod.assignmentInstruction("다시 묻지 마"), "autonomous");
	// Negative: a question that only names the options, or an unrelated '분리', still settles nothing.
	assert.equal(mod.assignmentInstruction("리드가 할까요 분리할까요 라고 안을 준 후"), undefined);
	assert.equal(mod.assignmentInstruction("관심사 분리 원칙을 설명해 줘"), undefined);
	assert.equal(mod.assignmentInstruction("묻지마 살인 기사 요약"), undefined);
});

// PR #160 review, findings 1 and 3. Each case pins one piece of the two #128 patterns (gate/index.ts DONT_ASK and
// SPLIT_TO_CHILD): dropping that piece changes the answer of the case named beside it.
test("issue #128: '묻지 마' counts only as an instruction to the lead, in each accepted spelling", () => {
	// '\s*마라': written together too. '\s+마(세요|요)?': the polite endings.
	assert.equal(mod.assignmentInstruction("묻지마라"), "autonomous");
	assert.equal(mod.assignmentInstruction("결제 기능 만들어줘. 묻지 마세요"), "autonomous");
	assert.equal(mod.assignmentInstruction("결제 기능 만들어줘. 묻지 마요."), "autonomous");
	assert.equal(mod.assignmentInstruction("나한테는 다시 묻지 마"), "autonomous");
	// A Hangul letter after it: the phrase goes on as another word.
	assert.equal(mod.assignmentInstruction("사용자가 묻지 마라고 하면 건너뛰는 옵션을 추가해 줘"), undefined);
	assert.equal(mod.assignmentInstruction("묻지 마라탕 맛집 추천 기능 추가"), undefined);
	// An object before it (with or without '다시'): what the product must not ask, not who does the work.
	assert.equal(mod.assignmentInstruction("로그인할 때 비밀번호를 다시 묻지 마"), undefined);
	assert.equal(mod.assignmentInstruction("설치 스크립트가 경로를 묻지 마 하고 기본값을 쓰게 고쳐 줘"), undefined);
	assert.equal(mod.assignmentInstruction("삭제 버튼을 눌러도 확인을 묻지 마세요 라는 요구사항을 구현해 줘"), undefined);
	// A closing quote after it: a quoted label or a quoted saying.
	assert.equal(mod.assignmentInstruction("confirm 창에서 '다시 묻지 마' 체크박스를 추가해 줘"), undefined);
	assert.equal(mod.assignmentInstruction("사용자가 '묻지 마라'고 했을 때 ask_user로 넘기지 않게 게이트를 고쳐 줘"), undefined);
	assert.equal(mod.assignmentInstruction('버튼 글자를 "묻지 마세요"로 바꿔 줘'), undefined);
});

test("issue #128: '하위로 분리' counts only as the assignment, not as a structure the work describes", () => {
	assert.equal(mod.assignmentInstruction("결제 기능은 하위 에이전트로 분리"), "split");
	// An upper/lower pair.
	assert.equal(mod.assignmentInstruction("메뉴를 상위와 하위로 분리하고 스타일을 정리해 줘"), undefined);
	assert.equal(mod.assignmentInstruction("카테고리를 상위·하위로 분리 저장하게 바꿔 줘"), undefined);
	assert.equal(mod.assignmentInstruction("설정을 상위 하위로 분리 저장하게 바꿔 줘"), undefined);
	// An attributive, passive or asking form.
	assert.equal(mod.assignmentInstruction("트리 노드를 하위로 분리하는 함수의 버그를 고쳐 줘"), undefined);
	assert.equal(mod.assignmentInstruction("하위로 분리된 댓글 목록의 정렬을 고쳐 줘"), undefined);
	assert.equal(mod.assignmentInstruction("이 구현은 하위로 분리할까요 라고 묻는 문구를 다듬어 줘"), undefined);
	// Only '로' joins '분리'; the older particles still go with their own verbs.
	assert.equal(mod.assignmentInstruction("댓글을 하위에 분리 표시하도록 UI를 바꿔 줘"), undefined);
	assert.equal(mod.assignmentInstruction("이건 하위에 맡겨"), "split");
});

test("issue #128: at the gate, the work's own words still get the assignment question and the instruction skips it", () => {
	const blocked = (prompt) => {
		const g = wire();
		g.prompt(prompt);
		return ASSIGN.test(g.task({ subagent_type: "backend", prompt: "x", single_reason: "one feature with its tests" })?.reason ?? "");
	};
	for (const p of [
		"메뉴를 상위와 하위로 분리하고 스타일을 정리해 줘",
		"카테고리를 상위·하위로 분리된 구조로 바꿔 줘",
		"로그인할 때 비밀번호를 다시 묻지 마",
		"confirm 창에서 '다시 묻지 마' 체크박스를 추가해 줘",
		"사용자가 '묻지 마라'고 했을 때 ask_user로 넘기지 않게 게이트를 고쳐 줘",
	]) {
		assert.equal(blocked(p), true, `the lead must still ask: ${p}`);
	}
	for (const p of ["하위로 분리", "ask_user로 묻지 마라", "다시 묻지 마"]) assert.equal(blocked(p), false, `the user already decided: ${p}`);
});

const IMPLEMENTER_PLAN = [
	{ id: "P1", role: "lead", summary: "docs", files: ["README.md"] },
	{ id: "P2", role: "backend", summary: "api", files: ["src/api.ts"] },
	{ id: "P3", role: "frontend", summary: "ui", files: ["src/ui.tsx"] },
];
const NOTICE = /\[assignment-gate 예고\]/;

test("parallel_plan warns before the brief is written while the assignment question is open", async () => {
	const g = wire();
	g.prompt("로그인 기능 만들어줘");
	const text = await g.plan(IMPLEMENTER_PLAN);
	assert.match(text, NOTICE);
	assert.match(text, /P2 backend, P3 frontend/);
	assert.doesNotMatch(text, /P1 lead/, "the lead's own part needs no question");
	assert.match(text, /리드가 직접/);
	assert.match(text, /하위로 분리/);
	// the plan itself is still listed first
	assert.ok(text.indexOf("P2") < text.search(NOTICE));
});

test("parallel_plan stays quiet once settled, without implementer parts, or when switched off", async () => {
	const asked = wire();
	asked.prompt("로그인 기능 만들어줘");
	asked.ask(ASSIGN_QUESTION);
	assert.doesNotMatch(await asked.plan(IMPLEMENTER_PLAN), NOTICE, "answered ask_user");

	const said = wire();
	said.prompt("이건 네가 직접 해");
	assert.doesNotMatch(await said.plan(IMPLEMENTER_PLAN), NOTICE, "the user named who does it");

	const research = wire();
	research.prompt("로그인 기능 조사해줘");
	const roles = ["lead", "explore", "librarian", "reviewer", "devops", "qa", "debugger", "security-reviewer"];
	const parts = roles.map((role, i) => ({ id: `P${i + 1}`, role, summary: "s", files: ["a.md"] }));
	assert.doesNotMatch(await research.plan(parts), NOTICE, "no implementer role");

	const off = wire({ assignment: false });
	off.prompt("로그인 기능 만들어줘");
	assert.doesNotMatch(await off.plan(IMPLEMENTER_PLAN), NOTICE, "switched off");
});

test("switched off: no block and no guideline", () => {
	const off = wire({ assignment: false });
	assert.ok(!off.prompt("로그인 기능 만들어줘").some((l) => l.includes("하위로 분리")));
	assert.equal(off.task({ subagent_type: "backend", prompt: "x" }), undefined);
	const on = wire();
	assert.ok(on.prompt("로그인 기능 만들어줘").some((l) => l.includes("하위로 분리")), "the lead is told the rule when on");
});
