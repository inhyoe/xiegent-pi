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
	"5축 목표/범위·비목표/입출력 예시/제약·금지/검증",
	"Clear 2/Partial 1/Missing 0",
	"N/10",
	"명확한가: 예/아니오 - N/10",
	"저장소·문맥 먼저 읽고 직접 판정",
	"부족한 것:",
	"스스로 채운 것:",
	"경계선:",
	"질문: 경계선만",
	"경계선: 번복 어려운 갈림",
	"전부 Clear면 명확한가: 예 - 10/10",
	"경계선 없으면 아니오여도 '질문: 없음 - 추천안으로 진행'",
	"명확한가: 예 - 10/10",
	"ask_user 라운드당 1~4개(1=question, 2~4=questions 배열), 최대 2라운드",
	"권장안 먼저",
	"제목 끝 ' (추천)'",
	"이유는 설명",
	"마지막은 기본값을 설명에 적은 '스킵'",
	"주관식",
	"경계선 재계산",
	"비면 진행(직전 답이면 이어감)",
	"focus-lens",
	"quick(요청 자체가 명세, 채팅으로 끝)",
	"small(합의 한 줄 요약)",
	"## Clarifications",
	"- Q:",
	"HARD-GATE",
	"builder-check",
	"Answered=요구 충족",
	"Minor=사소한 차이(그냥 진행)",
	"Theirs=내 판단 밖·되돌리기 어려운 결정(라운드 남으면 질문, 아니면 결정 요청에 남김)",
	"추정 표시",
	"기본값을 한 줄 고지하고 진행",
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

// 모드 분기: injected에만 사실 질문 분기 문장, command에만 판정 블록 우선 문장.
const INJECTED_BRANCH =
	" 해석 하나뿐인 사실 질문(읽기·탐색만, 파일 변경·다단계 작업·제품/설계 결정 아님)은 판정 블록·이 판정 줄을 생략.";
const INJECTED_BRANCH_TOOL =
	" 해석 하나뿐인 사실 질문(읽기·탐색만, 파일 변경·다단계 작업·제품/설계 결정 아님)은 판정 블록·이 제출을 생략.";
const COMMAND_BRANCH = "답 첫머리는 항상 판정 블록.";
const TOOL_FIRST =
	"첫 행동: clarify_verdict에 '명확한가: 예/아니오 - N/10'을 내고 텍스트 첫 줄에도 쓴다. 질문형 제안이면 첫 줄은 답, 판정은 아래. 그전 변경·parallel_plan·ask_user·구현 task는 gate가 차단.";
const TOOL_FIRST_INJECTED = `${TOOL_FIRST}${INJECTED_BRANCH_TOOL}`;
const TEXT_FIRST = "첫 행동: 텍스트 첫 줄에 '명확한가: 예/아니오 - N/10' 판정 줄. 질문형 제안이면 첫 줄은 답, 판정은 아래.";
const TEXT_FIRST_INJECTED = `${TEXT_FIRST}${INJECTED_BRANCH}`;

// 압축 전(HEAD ded3aa5) 바이트. 이 60%를 넘으면 주입 텍스트가 다시 비대해진 것이다.
const OLD_BYTES = {
	"injected+tool": 3020,
	injected: 2828,
	"command+tool": 2795,
	command: 2599,
};

test("injected mode has the factual-question branch, command mode always verdicts", () => {
	const injected = instructionText(clarifyInstructions("docs/specs", { mode: "injected" }));
	const command = instructionText(clarifyInstructions("docs/specs", { mode: "command" }));
	assert.ok(injected.includes(INJECTED_BRANCH), `injected mode must skip the verdict block for factual questions:\n${injected}`);
	assert.ok(injected.includes("해석 하나뿐"), "the exemption needs the single-interpretation qualifier");
	assert.ok(injected.includes("다단계 작업"), "the exemption must exclude multi-step tasks");
	assert.ok(injected.includes("파일 변경"), "the exemption must exclude file changes");
	assert.ok(injected.includes("제품/설계 결정"), "the exemption must exclude product/design decisions");
	assert.ok(injected.includes("읽기·탐색"), "the exemption needs the read-only qualifier");
	assert.ok(!injected.includes(COMMAND_BRANCH), `injected mode must not demand a verdict block first:\n${injected}`);
	assert.ok(command.includes(COMMAND_BRANCH), `command mode must always start with a verdict block:\n${command}`);
	assert.ok(!command.includes(INJECTED_BRANCH), `command mode must not have the factual-question branch:\n${command}`);
	const def = instructionText(clarifyInstructions("docs/specs"));
	assert.ok(def.includes(COMMAND_BRANCH), `default mode is command and must verdict first:\n${def}`);
});

test("verdictTool=true pins the tool-first line (injected carries the factual skip)", () => {
	const injected = instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true }));
	const command = instructionText(clarifyInstructions("docs/specs", { mode: "command", verdictTool: true }));
	assert.equal(injected.split("\n")[0], TOOL_FIRST_INJECTED, `injected tool-first line:\n${injected}`);
	assert.equal(command.split("\n")[0], TOOL_FIRST, `command tool-first line:\n${command}`);
	assert.ok(injected.includes(INJECTED_BRANCH_TOOL), `injected tool-first line must carry the factual exception:\n${injected}`);
	assert.ok(!command.includes("사실 질문"), `command mode has no factual skip (explicit /clarify always verdicts):\n${command}`);
	assert.ok(!command.includes("생략"), `command mode must not tell the model to skip the verdict in any wording:\n${command}`);
	assert.ok(injected.includes("clarify_verdict"), `tool mode must name the unblock tool:\n${injected}`);
	assert.ok(command.includes("clarify_verdict"), `tool mode must name the unblock tool:\n${command}`);
	assert.ok(injected.includes("parallel_plan") && command.includes("parallel_plan"), "gate-blocked tools must be named");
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
	"권장안 먼저·제목 끝 ' (추천)'·이유는 설명, 마지막은 기본값을 설명에 적은 '스킵'";

test("every variant carries the option rules and skip-default notice", () => {
	for (const mode of ["injected", "command"]) {
		for (const verdictTool of [true, false]) {
			const text = instructionText(clarifyInstructions("docs/specs", { mode, verdictTool }));
			const label = `${mode}/${verdictTool}`;
			for (const part of ["권장안 먼저", "제목 끝 ' (추천)'", "이유는 설명", "마지막", "스킵", "기본값을 설명에"]) {
				assert.ok(text.includes(part), `${label} missing ${JSON.stringify(part)}:\n${text}`);
			}
			assert.ok(text.includes(OPTION_RULE), `${label} must keep the recommended-first/last-skip rule:\n${text}`);
			assert.ok(
				text.includes("스킵이면 기본값을 한 줄 고지하고 진행"),
				`${label} must keep the skip-default notice rule:\n${text}`,
			);
		}
	}
});

// 계약 리터럴: 게이트가 파싱하는 문구와 지시가 이름으로 부르는 값들.
test("every variant carries the required literals", () => {
	const REQUIRED = [
		"명확한가: 예/아니오 - N/10",
		" (추천)",
		"스킵",
		"focus-lens",
		"docs/specs/",
		"## Clarifications",
		"project만 HARD-GATE: 승인 전 제품 코드 금지",
		"2라운드 뒤 남은 경계선은 추천안 채택으로 닫고 진행·보고",
		"Answered",
		"Minor",
		"Theirs",
	];
	for (const mode of ["injected", "command"]) {
		for (const verdictTool of [true, false]) {
			const text = instructionText(clarifyInstructions("docs/specs", { mode, verdictTool }));
			// 게이트가 켜진 변형만 해제 도구를 이름으로 부른다(꺼져 있으면 그 도구가 없다).
			const required = verdictTool ? [...REQUIRED, "clarify_verdict", "parallel_plan"] : REQUIRED;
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
const ASK_USER_LINE = "ask_user 라운드당 1~4개(1=question, 2~4=questions 배열), 최대 2라운드";
const ALL_CLEAR_PREFIX = "전부 Clear면";

test("the ask_user questions rule follows the all-Clear line for default and custom designDir", () => {
	for (const designDir of [undefined, "design/specs"]) {
		const text = instructionText(clarifyInstructions(designDir));
		assert.ok(text.includes(ASK_USER_LINE), `missing the ask_user questions line for designDir=${designDir}:\n${text}`);
		assert.ok(text.includes("questions"), "the ask rule must name the questions field");
		assert.ok(text.includes("배열"), "the ask rule must name the questions array");
		assert.ok(text.includes("경계선"), "the ask rule must ask along boundary lines");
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
const B3_CHANGED_LINES = [
	"저장소·문맥 먼저 읽고 직접 판정: 5축 목표/범위·비목표/입출력 예시/제약·금지/검증 = Clear 2/Partial 1/Missing 0, N/10(예=10/10만).",
	"할 일: 번호별 무엇→끝 기준, 안 할 것; 부족한 것: Clear 아닌 축별 근거; 스스로 채운 것: 사실·추천안(추정 표시·Partial); 경계선: 번복 어려운 갈림; 질문: 경계선만.",
	"전부 Clear면 명확한가: 예 - 10/10. 경계선 없으면 아니오여도 '질문: 없음 - 추천안으로 진행'.",
	"ask_user 라운드당 1~4개(1=question, 2~4=questions 배열), 최대 2라운드. 권장안 먼저·제목 끝 ' (추천)'·이유는 설명, 마지막은 기본값을 설명에 적은 '스킵', 주관식 허용.",
	"builder-check: Answered=요구 충족 / Minor=사소한 차이(그냥 진행) / Theirs=내 판단 밖·되돌리기 어려운 결정(라운드 남으면 질문, 아니면 결정 요청에 남김). 스킵이면 기본값을 한 줄 고지하고 진행.",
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
		"quick·small은 승인 없이 진행한다.",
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

test("F1: after two rounds the leftover boundaries close on recommendations, in injection and SKILL.md", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	for (const mode of ["injected", "command"]) {
		assert.ok(instructionText(clarifyInstructions("docs/specs", { mode })).includes("2라운드 뒤 남은 경계선은 추천안 채택으로 닫고 진행·보고"));
	}
	assert.ok(skill.includes("남은 경계선은 추천안을 채택해 보고에 적고 3단계로 넘어간다"));
	assert.ok(!instructionText(clarifyInstructions("docs/specs")).includes("2회 뒤 잔여"));
});

test("F2: Theirs is limited to hard-to-reverse decisions and the round cap, in injection and SKILL.md", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	assert.ok(instructionText(clarifyInstructions("docs/specs")).includes("Theirs=내 판단 밖·되돌리기 어려운 결정(라운드 남으면 질문, 아니면 결정 요청에 남김)"));
	assert.ok(skill.includes("되돌리기 어려운 결정(경계선 기준). 라운드가 남았으면 다시 질문하고, 2라운드를 쎨으면 보고의 결정 요청에 남기고 진행한다."));
	assert.ok(!skill.includes("**이것만** 다시 질문한다"));
});

test("F3: a question-form proposal answers first and the verdict line follows, tool and text variants", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	for (const verdictTool of [true, false]) {
		const first = instructionText(clarifyInstructions("docs/specs", { mode: "injected", verdictTool })).split("\n")[0];
		assert.ok(first.includes("질문형 제안이면 첫 줄은 답, 판정은 아래."), `verdictTool=${verdictTool}: ${first}`);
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
