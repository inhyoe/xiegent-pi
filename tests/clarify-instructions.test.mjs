// Tests for extensions/xiegent-ux/clarify/index.ts (clarifyInstructions lives there:
// regex scorer: extensions/xiegent-ux/clarify/score.ts must be gone and index.ts
// must not reference it. The agent judges clarity itself after reading the repo.
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCORE_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "score.ts");
const INSTRUCTIONS_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "instructions.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "index.ts");

const { clarifyInstructions } = await import(pathToFileURL(INDEX_PATH).href);

// 새 지시문의 핵심 문장 (설계 3절 9개 항목이 실제로 들어있는지 본다).
const REQUIRED_LINES = [
	"5 axes goal, scope & non-goals, I/O examples, constraints & prohibitions, verification",
	"Clear 2/Partial 1/Missing 0",
	"N/10",
	"명확한가: 예/아니오 - N/10",
	"Read repo/context first, judge directly",
	"할 일:",
	"안 할 것:",
	"부족한 것:",
	"스스로 채운 것:",
	"경계선:",
	"'질문:' boundaries only",
	"'경계선:' hard-to-reverse forks",
	"All Clear: '명확한가: 예 - 10/10'",
	"No boundaries: even on 아니오, '질문: 없음 - 추천안으로 진행'",
	"명확한가: 예 - 10/10",
	"ask_user 1-4 per round (1=question, 2-4=questions array), max 2 rounds",
	"Recommended first",
	"title ends ' (추천)'",
	"reason in description",
	"last '스킵' with default in description",
	"freeform",
	"Recount boundaries",
	"proceed if empty",
	"focus-lens",
	"quick (request is spec, finish in chat)",
	"small (1-line agreement summary)",
	"## Clarifications",
	"- Q:",
	"HARD-GATE",
	"builder-check",
	"Answered=meets request",
	"Minor=minor diff (proceed)",
	"Theirs=outside my call, hard to reverse (ask if rounds left, else leave in '결정 요청:')",
	"mark '(추정)'",
	"apply defaults only to reversible choices (format); report in 1 line",
];

/** Normalizes the instructions return (multi-line string or string[]) to one text. */
function instructionText(value) {
	if (Array.isArray(value)) return value.join("\n");
	return String(value);
}

test("score.ts and instructions.ts are gone and index.ts no longer references them", () => {
	assert.ok(!fs.existsSync(SCORE_PATH), "extensions/xiegent-ux/clarify/score.ts must be deleted");
	assert.ok(!fs.existsSync(INSTRUCTIONS_PATH), "extensions/xiegent-ux/clarify/instructions.ts must be inlined into index.ts");
	const source = fs.readFileSync(INDEX_PATH, "utf8");
	assert.ok(!source.includes("score.ts"), "index.ts source must not mention score.ts");
	assert.ok(!source.includes("./instructions"), "index.ts source must not import ./instructions");
});

test("clarifyInstructions is exported and takes no request text", () => {
	assert.equal(typeof clarifyInstructions, "function", "clarifyInstructions must be exported");
	assert.ok(
		clarifyInstructions.length <= 1,
		`clarifyInstructions takes only designDir (no request text), got length ${clarifyInstructions.length}`,
	);
});

test("default instructions cover the contract lines", () => {
	const text = instructionText(clarifyInstructions());
	for (const line of REQUIRED_LINES) {
		assert.ok(text.includes(line), `missing ${JSON.stringify(line)}:\n${text}`);
	}
	assert.ok(
		text.includes("docs/specs/YYYY-MM-DD-<slug>-design.md"),
		`default designDir must appear in the design doc path:\n${text}`,
	);
});

// 모드 분기: command만 판정 우선("First action: ..." + 판정 블록 먼저), injected는 판정을 강제하지 않는다
// (불명확하면 ask_user로 묻고, 명확하면 판정 줄도 clarify_verdict 호출도 없이 바로 진행. 2026-12-09).
const COMMAND_BRANCH = "Always start reply with verdict block.";
const TOOL_FIRST =
	"First action: submit '명확한가: 예/아니오 - N/10' to clarify_verdict and write it on first text line. Question-form proposal: answer line 1, verdict below. Gate blocks changes, parallel_plan, ask_user, implementation tasks until then.";
const TOOL_FIRST_INJECTED =
	"Unclear request: write '명확한가: 아니오 - N/10' and ask with ask_user. Question-form proposal: answer line 1, verdict below. Clear request or single-interpretation factual question: proceed directly, no verdict line and no clarify_verdict call.";
const TEXT_FIRST = "First action: write '명확한가: 예/아니오 - N/10' verdict line on first text line. Question-form proposal: answer line 1, verdict below.";
const TEXT_FIRST_INJECTED =
	"Unclear request: write '명확한가: 아니오 - N/10' and ask with ask_user. Question-form proposal: answer line 1, verdict below. Clear request or single-interpretation factual question: proceed directly, no verdict line.";
// 주입 모드의 '전부 Clear' 줄: 판정 줄 없이 진행한다. command 모드는 예전 줄 그대로.
const ALL_CLEAR_INJECTED =
	"All Clear: proceed directly, no verdict line. No boundaries: even on 아니오, '질문: 없음 - 추천안으로 진행'.";

// 압축 전(HEAD ded3aa5) 바이트. 이 60%를 넘으면 주입 텍스트가 다시 비대해진 것이다.
const OLD_BYTES = {
	"injected+tool": 3020,
	injected: 2828,
	"command+tool": 2795,
	command: 2599,
};

test("injected mode asks only when unclear and never demands a verdict first, command mode always verdicts", () => {
	const injected = instructionText(clarifyInstructions("docs/specs", { mode: "injected" }));
	const command = instructionText(clarifyInstructions("docs/specs", { mode: "command" }));
	assert.ok(injected.includes("Unclear request:"), `injected mode must say what to do when the request is unclear:\n${injected}`);
	assert.ok(injected.includes("ask with ask_user"), `an unclear request is asked with ask_user:\n${injected}`);
	assert.ok(injected.includes("Clear request"), `injected mode must say what to do when the request is clear:\n${injected}`);
	assert.ok(injected.includes("proceed directly, no verdict line"), `a clear request proceeds with no verdict line:\n${injected}`);
	assert.ok(injected.includes("single-interpretation"), "the factual-question case needs the single-interpretation qualifier");
	assert.ok(!injected.includes(COMMAND_BRANCH), `injected mode must not demand a verdict block first:\n${injected}`);
	assert.ok(!injected.includes("First action"), `injected mode must not order a first-action verdict:\n${injected}`);
	assert.ok(command.includes(COMMAND_BRANCH), `command mode must always start with a verdict block:\n${command}`);
	assert.ok(!command.includes("Unclear request:"), `command mode must not have the injected branch:\n${command}`);
	assert.ok(!command.includes("proceed directly, no verdict line"), `command mode must never waive the verdict:\n${command}`);
	const def = instructionText(clarifyInstructions("docs/specs"));
	assert.ok(def.includes(COMMAND_BRANCH), `default mode is command and must verdict first:\n${def}`);
});

test("verdictTool=true pins the tool-first line (command) and the no-demand line (injected)", () => {
	const injected = instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true }));
	const command = instructionText(clarifyInstructions("docs/specs", { mode: "command", verdictTool: true }));
	assert.equal(injected.split("\n")[0], TOOL_FIRST_INJECTED, `injected first line:\n${injected}`);
	assert.equal(command.split("\n")[0], TOOL_FIRST, `command tool-first line:\n${command}`);
	assert.ok(!command.includes("factual question"), `command mode has no factual skip (explicit /clarify always verdicts):\n${command}`);
	assert.ok(!command.toLowerCase().includes("omit"), `command mode must not tell the model to skip the verdict in any wording:\n${command}`);
	assert.ok(command.includes("clarify_verdict"), `tool mode must name the unblock tool:\n${command}`);
	assert.ok(command.includes("parallel_plan"), "gate-blocked tools must be named in command mode");
	// The injected text names the tool only to forbid the call, and no longer talks about a gate.
	assert.ok(injected.includes("no clarify_verdict call"), `injected tool mode must tell a clear request to skip the call:\n${injected}`);
	for (const demand of ["to clarify_verdict", "submit '명확한가", "Gate blocks", "parallel_plan", "First action"]) {
		assert.ok(!injected.includes(demand), `injected tool mode must not demand a submission (${demand}):\n${injected}`);
	}
});

test("verdictTool=false and default opts use the text-only first action", () => {
	const cases = [
		["default", instructionText(clarifyInstructions())],
		["command", instructionText(clarifyInstructions("docs/specs", { mode: "command", verdictTool: false }))],
		["injected", instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool: false }))],
	];
	for (const [label, text] of cases) {
		assert.ok(!text.includes("clarify_verdict"), `${label} must not name the tool when the gate is off:\n${text}`);
	}
	assert.equal(cases[0][1].split("\n")[0], TEXT_FIRST, `default first line:\n${cases[0][1]}`);
	assert.equal(cases[1][1].split("\n")[0], TEXT_FIRST, `command text-first line:\n${cases[1][1]}`);
	assert.equal(cases[2][1].split("\n")[0], TEXT_FIRST_INJECTED, `injected text-first line:\n${cases[2][1]}`);
});

// 주입 텍스트는 매 턴 토큰을 쓰므로 변형마다 압축 전의 60% 이하여이여야 한다.
test("every variant is at most 60% of the old byte size", () => {
	const variants = [
		["injected+tool", clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true })],
		["injected", clarifyInstructions("docs/specs", { mode: "injected", verdictTool: false })],
		["command+tool", clarifyInstructions("docs/specs", { mode: "command", verdictTool: true })],
		["command", clarifyInstructions("docs/specs", { mode: "command", verdictTool: false })],
	];
	for (const [label, text] of variants) {
		const bytes = Buffer.byteLength(instructionText(text), "utf8");
		const limit = Math.floor(OLD_BYTES[label] * 0.6);
		assert.ok(bytes <= limit, `${label} is ${bytes} bytes, over 60% of ${OLD_BYTES[label]}: ${limit}`);
	}
});

// 계약 리터럴: 게이트가 파싱하는 문구와 지시가 이름으로 부르는 값들.
const OPTION_RULE =
	"Recommended first, title ends ' (추천)', reason in description, last '스킵' with default in description";

test("every variant carries the option rules and skip-default notice", () => {
	for (const mode of ["injected", "command"]) {
		for (const verdictTool of [true, false]) {
			const text = instructionText(clarifyInstructions("docs/specs", { mode, verdictTool }));
			const label = `${mode}/${verdictTool}`;
			for (const part of ["Recommended first", "title ends ' (추천)'", "reason in description", "last", "스킵", "default in description"]) {
				assert.ok(text.includes(part), `${label} missing ${JSON.stringify(part)}:\n${text}`);
			}
			assert.ok(text.includes(OPTION_RULE), `${label} must keep the recommended-first/last-skip rule:\n${text}`);
			assert.ok(
				text.includes("On '스킵', silence or round limit, apply defaults only to reversible choices (format); report in 1 line"),
				`${label} must keep the skip-default notice rule:\n${text}`,
			);
		}
	}
});

// 계약 리터럴: 게이트가 파싱하는 문구와 지시가 이름으로 부르는 값들.
test("every variant carries the required literals", () => {
	const REQUIRED = [
		" (추천)",
		"스킵",
		"focus-lens",
		"docs/specs/",
		"## Clarifications",
		"project only HARD-GATE: no product code before approval",
		"Await explicit approval to publish/deploy/delete/pay/send externally",
		"Answered",
		"Minor",
		"Theirs",
	];
	for (const mode of ["injected", "command"]) {
		for (const verdictTool of [true, false]) {
			const text = instructionText(clarifyInstructions("docs/specs", { mode, verdictTool }));
			// 게이트가 켜진 변형만 해제 도구를 이름으로 부른다(꺼져 있으면 그 도구가 없다).
			// command는 판정 형식 전체와 차단 도구(parallel_plan)를 말하고, injected는 판정을 강제하지 않는다:
			// 불명확할 때 쓰는 '아니오' 형식만 말하고 차단 도구는 말하지 않는다(clarify_verdict는 호출 금지로만 나온다).
			const required = [
				...REQUIRED,
				mode === "command" ? "명확한가: 예/아니오 - N/10" : "명확한가: 아니오 - N/10",
				...(verdictTool ? ["clarify_verdict"] : []),
				...(verdictTool && mode === "command" ? ["parallel_plan"] : []),
			];
			for (const literal of required) {
				assert.ok(text.includes(literal), `${mode}/${verdictTool} missing ${JSON.stringify(literal)}:\n${text}`);
			}
			if (!verdictTool) {
				assert.ok(!text.includes("clarify_verdict"), `${mode} must not name the tool when the gate is off:\n${text}`);
			}
		}
	}
});

// 질문 규칙: 라운드당 경계선 1~4개, 최대 2라운드. 구 '턴당 1개' 규칙은 폐지.
const ASK_USER_LINE = "ask_user 1-4 per round (1=question, 2-4=questions array), max 2 rounds";
const ALL_CLEAR_PREFIX = "All Clear:";

test("the ask_user questions rule follows the all-Clear line for default and custom designDir", () => {
	for (const designDir of [undefined, "design/specs"]) {
		const text = instructionText(clarifyInstructions(designDir));
		assert.ok(text.includes(ASK_USER_LINE), `missing the ask_user questions line for designDir=${designDir}:\n${text}`);
		assert.ok(text.includes("questions"), "the ask rule must name the questions field");
		assert.ok(text.includes("array"), "the ask rule must name the questions array");
		assert.ok(text.includes("boundaries"), "the ask rule must ask along boundary lines");
		assert.ok(
			!text.includes("Never list example answers to choose from."),
			`the old no-examples rule must be gone:\n${text}`,
		);
		assert.ok(!text.includes("한 번에 질문 하나"), `the old one-per-turn rule must be gone:\n${text}`);
		assert.ok(!text.includes("ONE question per turn"), `the old one-per-turn rule must be gone:\n${text}`);
		const allClearAt = text.indexOf(ALL_CLEAR_PREFIX);
		const askUserAt = text.indexOf(ASK_USER_LINE);
		assert.ok(allClearAt >= 0, `missing the all-Clear line for designDir=${designDir}:\n${text}`);
		assert.ok(askUserAt > allClearAt, `the ask_user line must come after the all-Clear line:\n${text}`);
	}
});

test("a custom designDir flows into the design doc path", () => {
	const text = instructionText(clarifyInstructions("design/specs"));
	assert.ok(
		text.includes("design/specs/YYYY-MM-DD-<slug>-design.md"),
		`custom designDir must appear in the design doc path:\n${text}`,
	);
	assert.ok(!text.includes("docs/specs"), `custom designDir must replace the default:\n${text}`);
});

// B3 계약: 바뀐 문구 다섯 개가 글자 그대로 들어가고, 뺀 문구는 들어가지 않는다.
const ALL_CLEAR_COMMAND = "All Clear: '명확한가: 예 - 10/10'. No boundaries: even on 아니오, '질문: 없음 - 추천안으로 진행'.";
const B3_CHANGED_LINES = [
	"Read repo/context first, judge directly: 5 axes goal, scope & non-goals, I/O examples, constraints & prohibitions, verification = Clear 2/Partial 1/Missing 0, N/10 (예=10/10 only).",
	"'할 일:' numbered what->done criteria, '안 할 것:'; '부족한 것:' reason per non-Clear axis; '스스로 채운 것:' facts/recommended (mark '(추정)', Partial); '경계선:' hard-to-reverse forks; '질문:' boundaries only.",
	"ask_user 1-4 per round (1=question, 2-4=questions array), max 2 rounds. Recommended first, title ends ' (추천)', reason in description, last '스킵' with default in description, freeform allowed.",
	"builder-check: Answered=meets request / Minor=minor diff (proceed) / Theirs=outside my call, hard to reverse (ask if rounds left, else leave in '결정 요청:').",
];
const B3_REMOVED_LINES = ["(정규식 아님)", "(넘으면 다음)", "ask_user 없으면 채팅", "추정 표시, 스킵"];

test("B3-1: every variant carries the five changed lines verbatim and drops the removed wording", () => {
	for (const mode of ["injected", "command"]) {
		for (const verdictTool of [true, false]) {
			const text = instructionText(clarifyInstructions("docs/specs", { mode, verdictTool }));
			const label = `${mode}/${verdictTool}`;
			assert.ok(!text.includes("이해한 요청"), `${label} must not carry 이해한 요청:\n${text}`);
			for (const line of B3_CHANGED_LINES) {
				assert.ok(text.includes(line), `${label} missing ${JSON.stringify(line)}:\n${text}`);
			}
			// The all-Clear line differs by mode: command keeps the verdict, injected proceeds without one.
			assert.ok(text.includes(mode === "command" ? ALL_CLEAR_COMMAND : ALL_CLEAR_INJECTED), `${label} missing its all-Clear line:\n${text}`);
			assert.ok(!text.includes(mode === "command" ? ALL_CLEAR_INJECTED : ALL_CLEAR_COMMAND), `${label} carries the other mode's all-Clear line:\n${text}`);
			for (const removed of B3_REMOVED_LINES) {
				assert.ok(!text.includes(removed), `${label} must drop ${JSON.stringify(removed)}:\n${text}`);
			}
		}
	}
	assert.equal(instructionText(clarifyInstructions("docs/specs", { mode: "command", verdictTool: true })).split("\n")[0], TOOL_FIRST);
	assert.equal(instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true })).split("\n")[0], TOOL_FIRST_INJECTED);
	assert.equal(instructionText(clarifyInstructions("docs/specs", { mode: "command", verdictTool: false })).split("\n")[0], TEXT_FIRST);
	assert.equal(instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool: false })).split("\n")[0], TEXT_FIRST_INJECTED);
});

test("SKILL.md: asks only on hard-to-reverse boundaries, 1~4 per round, at most 2 rounds", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	for (const literal of [
		"경계선이 하나도 없으면 '아니오 - N/10'이어도 질문 없이 같은 턴에 추천안으로 진행하고",
		"라운드는 최대 2번이다.",
		"조사 범위만 달라지면 추천한 해석을 (추정)으로 적고 조사한다.",
		"입출력 예시 축에 경계선이 있을 때만",
		"**라운드에 1~4개만.**",
		"project 규모(설계 문서가 필요한 일)에만 적용한다",
		"quick·small은 설계 승인만 생략하며 필수 승인은 그대로다.",
		"되돌리기 어려운 경계선이 있는데 질문 없이 진행",
	]) {
		assert.ok(skill.includes(literal), `SKILL.md missing ${JSON.stringify(literal)}`);
	}
	assert.ok(!skill.includes("라운드 수에 상한은 없다"), "the unlimited-rounds wording must be gone");
	assert.ok(!skill.includes("경계선 2~4개"), "the old 2~4 wording must be gone");
});

// B4: 스킬 문서는 할 일 목록과 점수·판정 일치 규칙을 담고, 전부 Clear 블록은 여기서만 정의된다.
const SKILL_PATH = path.join(HERE, "..", "skills", "clarify", "SKILL.md");
const USAGE_PATH = path.join(HERE, "..", "skills", "clarify", "usage.md");

/** 첫 번째 ``` 펜스 블록의 줄들. */
function firstFencedBlock(markdown) {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const start = lines.indexOf("```");
	if (start < 0) return [];
	const end = lines.indexOf("```", start + 1);
	return lines.slice(start + 1, end < 0 ? undefined : end);
}

test("F1: skip, silence and round limits allow format defaults but never approve publication", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	const usage = fs.readFileSync(USAGE_PATH, "utf8");
	for (const mode of ["injected", "command"]) {
		for (const verdictTool of [true, false]) {
			const text = instructionText(clarifyInstructions("docs/specs", { mode, verdictTool }));
			assert.ok(text.includes("On '스킵', silence or round limit, apply defaults only to reversible choices (format); report in 1 line."));
			assert.ok(text.includes("Await explicit approval to publish/deploy/delete/pay/send externally."));
			assert.ok(!text.includes("close remaining boundaries with recommended choices"));
		}
	}
	for (const doc of [skill, usage]) {
		assert.ok(doc.includes("스킵·무응답·라운드 소진"));
		assert.ok(doc.includes("보고서 형식처럼 되돌릴 수 있는 선택에만"));
		assert.ok(doc.includes("게시·배포·삭제·결제·외부 전송"));
		assert.ok(doc.includes("명시적 승인 전에는 보류"));
	}
	assert.ok(!skill.includes("남은 경계선은 추천안을 채택해"));
});

test("F2: Theirs is limited to hard-to-reverse decisions and the round cap, in injection and SKILL.md", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	assert.ok(instructionText(clarifyInstructions("docs/specs")).includes("Theirs=outside my call, hard to reverse (ask if rounds left, else leave in '결정 요청:')"));
	assert.ok(skill.includes("되돌리기 어려운 결정(경계선 기준). 라운드가 남았으면 다시 질문하고, 두 라운드가 끝나면 보고의 결정 요청에 남기고 해당 작업은 보류한다."));
	assert.ok(!skill.includes("**이것만** 다시 질문한다"));
});

test("SKILL.md: auto-injection asks only when unclear and needs no verdict; only /clarify demands one", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	for (const literal of [
		"자동 주입은 판정 제출을 요구하지 않는다: 불명확하면 `ask_user`로 묻고, 명확하면 판정 줄도 `clarify_verdict` 호출도 없이 바로 진행한다",
		"판정 블록은 불명확해서 물을 때와 `/clarify` 명시 호출에서만 쓴다",
		"**`/clarify` 명시 호출(게이트 도구를 쓰는 실행)의 첫 행동: 어떤 도구보다 먼저 `clarify_verdict`에 판정 줄",
		"게이트가 켜진 `/clarify` 실행은 먼저 `clarify_verdict`에 판정 줄을 제출한다",
	]) {
		assert.ok(skill.includes(literal), `SKILL.md missing ${JSON.stringify(literal)}`);
	}
	// The old wording ordered the verdict submission for every injected work request.
	for (const old of [
		"**작업 요청(게이트 도구를 쓰는 실행)의 첫 행동",
		"게이트가 켜진 작업 요청은 먼저 `clarify_verdict`에 판정 줄을 제출한다",
		"판정 블록은 작업 요청(파일 변경·다단계 작업·제품/설계 결정)과 `/clarify` 명시 호출에서만 쓴다",
	]) {
		assert.ok(!skill.includes(old), `SKILL.md must drop ${JSON.stringify(old)}`);
	}
});

test("F3: a question-form proposal answers first and the verdict line follows, tool and text variants", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	for (const verdictTool of [true, false]) {
		const first = instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool })).split("\n")[0];
		assert.ok(first.includes("Question-form proposal: answer line 1, verdict below."), `verdictTool=${verdictTool}: ${first}`);
	}
	assert.ok(skill.includes("질문형 제안이면 보이는 첫 줄은 답이고 판정 줄은 그 아래에 쓴다(`clarify_verdict` 선제출은 그대로)"));
});

test("B4-1: SKILL.md carries the score rule, the 할 일 line, and the all-Clear block", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	for (const literal of [
		"판정과 점수는 맞아야 한다. 예는 10/10만, 아니오는 0~9/10이다. 게이트는 점수가 없거나 어긋난 판정 줄을 받지 않는다.",
		"'할 일'은 판정 줄 바로 다음에 번호 목록으로 쓴다. 번호마다 무엇을 하는지와 끝났다고 아는 방법을 한 줄로 쓰고, 요청 문구를 복사하지 않으며, 저장소·문맥으로 채운 부분은 (추정)으로 표시한다. 바로 아래에 '안 할 것:' 한 줄을 쓴다. 사용자는 번호를 짚어 해석을 바로잡는다. 게이트는 이 목록을 검사하지 않는다.",
		"다 채워졌으면 `명확한가: 예 - 10/10`, `할 일:` 목록, `질문: 없음 - 추천안으로 진행` 세 가지를 쓰고 수행한다.",
	]) {
		assert.ok(skill.includes(literal), `SKILL.md missing ${JSON.stringify(literal)}`);
	}
	assert.ok(!skill.includes("질문: 없음 - 바로 진행"), "the old all-Clear wording must be gone");
	const block = firstFencedBlock(skill);
	assert.ok(block.length > 1, `SKILL.md must show the verdict block example: ${JSON.stringify(block)}`);
	assert.equal(block[0], "명확한가: 아니오 - 7/10", `the example must start with the verdict line: ${JSON.stringify(block)}`);
	assert.ok(block[1].startsWith("할 일:"), `the example's second line must be the 할 일 line: ${JSON.stringify(block)}`);
});

test("B4-1: usage.md lists 할 일 in the verdict block", () => {
	const usage = fs.readFileSync(USAGE_PATH, "utf8");
	const outputLine = usage.replace(/\r\n/g, "\n").split("\n").find((line) => line.startsWith("출력:"));
	assert.equal(
		outputLine,
		"출력: 맨 위 판정 블록(명확한가 예/아니오 - N/10, 할 일, 안 할 것, 부족한 것, 스스로 채운 것, 질문)",
		"usage.md output line must be exactly the verdict block line",
	);
});
