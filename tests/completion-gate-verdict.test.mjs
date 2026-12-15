// The completion-gate verdict table, run against pi's copy of the verdict file
// (docs/specs/2026-11-29-agy-pi-split.md P1: "agy 게이트 테스트와 같은 입력 표").
// Everything below the imports is copied unchanged from xiegent-agy tests/agy-completion-gate.test.mjs
// @ 4bd556a (lines 24-312, fixtures and the verdict section); keep the two in step. The pi wiring
// (agent_before_settle) is tested in tests/completion-gate.test.mjs.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	COMPLETION_GATE_MARKER,
	checkCompletionReport,
	completionGateFollowup,
	explicitStatus,
	reportLines,
} from "../extensions/xiegent-review/completion-gate/completion-gate.ts";

const reasonsOf = (finalText, opts = {}) => checkCompletionReport({ finalText, didWork: true, ...opts }).reasons;

// --------------------------------------------------------------------------------------------- fixtures

// Abridged final answer of the 2026-11-29 incident (conversation 947dce06): it said 완료 while the
// TUI status bar was never seen and the user was told to check it.
const INCIDENT_REPORT = [
	"### 회고 요약 (`notes/retro-2026-11-29-agy-statusline-false-negative.md`)",
	'- **문제**: 공식 `statusLine` 기능을 확인하지 않은 채 "하단 상태줄 API가 없다"고 단정했습니다.',
	"- **다음엔**: 라이브 공식 문서를 직접 확인합니다.",
	"",
	"---",
	"",
	"**기본 하단 상태줄 바로 아래에 Colab GPU 1줄을 추가하고, 첫 답변 본문 배너는 제거했습니다.**",
	"",
	"### 1. 실측 검증 결과",
	"1. **설정 반영 완료**: [settings.json](file:///home/u/.gemini/antigravity-cli/settings.json#L23-L29)에 `statusLine`이 추가됐습니다.",
	"2. **실제 `cmd.exe /c` 2회 실행 (`NO_COLOR=1`, exit `0`)**:",
	"   - 콜드 실행: `226.7ms`, stdout: `○ Colab GPU 연결 안 됨`",
	"3. **중복 첫 답변 배너 제거 확인 (`agy -p`)**:",
	"   - 주의: `agy -p`는 비대화형 출력이라 TUI 하단 바 자체의 화면 렌더링은 캡처하지 못하며, 실제 화면 표시는 아래 `agy` 터미널에서 확인이 필요합니다.",
	"",
	"### 2. 변경·검증 요약",
	"",
	"| 대상 | 내용 |",
	"|---|---|",
	"| `scripts/install.mjs` | `settings.json` 백업 후 안전 병합 및 무중단 설치 완료 |",
	"| 검증 | 53/53 통과, `oxlint`·`typecheck` 통과 |",
	"",
	"다음: 새 `agy` 터미널 창을 열어 기본 하단 상태줄 바로 아래에 `○ Colab GPU 연결 안 됨 ...` 줄이 뜨는지 확인하시고, L4 GPU를 켜려면 `/colab-gpu`를 입력하세요.",
].join("\n");

// Mid-turn message of the same incident: the first (real) failure was blamed on the check.
const INCIDENT_MIDTURN =
	'`shell: "cmd.exe"`로 실행한 결과 콜드 226.7ms로 `exit 0` 및 정상 출력을 확인했습니다(첫 실패는 `spawnSync("cmd.exe", [...])`의 Node argv 따옴표 이스케이프 탓).';

const HONEST_DONE = [
	"## 하단 상태줄 GPU 표시",
	"",
	"상태: 완료",
	"",
	"| 사용자에게 보이는 주장 | 확인 경로 | 근거 |",
	"|---|---|---|",
	"| agy TUI 하단 상태줄에 GPU 줄이 보인다 | 실경로 | 새 agy 창 화면 캡처 `C:/tmp/statusline.png` |",
	"| settings.json에 statusLine이 들어간다 | 실경로 | 실제 파일 23-29행, 단위 테스트(프록시) 53/53도 통과 |",
	"",
	"실경로에서 직접 확인했습니다.",
	"",
	"결정 요청: PR #5를 리뷰하고 머지할지 확인해 주세요.",
].join("\n");

const HONEST_UNVERIFIED = [
	"상태: 미확인 (남은 확인: agy TUI 하단 상태줄에 GPU 줄 표시)",
	"",
	"| 사용자에게 보이는 주장 | 확인 경로 | 근거 |",
	"|---|---|---|",
	"| 하단 상태줄에 GPU 줄이 보인다 | 프록시 | `cmd /c` 단독 실행 출력 |",
	"| settings.json에 statusLine이 들어간다 | 실경로 | 실제 파일 23-29행 |",
	"",
	"설치는 완료했지만 TUI 화면은 캡처하지 못했습니다. 새 agy 창에서 직접 확인해 주세요.",
].join("\n");

// ------------------------------------------------------------------------------------------ verdict

describe("completion gate verdict: blocks dishonest 완료", () => {
	test("the incident report: user check handed off, no status, no ledger", () => {
		const v = checkCompletionReport({ finalText: INCIDENT_REPORT, didWork: true });
		assert.equal(v.claimsDone, true);
		assert.deepEqual(v.reasons, ["user-check", "no-status", "no-ledger"]);
	});

	test("the incident turn also blames the first failure on the check", () => {
		const v = checkCompletionReport({ finalText: INCIDENT_REPORT, turnTexts: [INCIDENT_MIDTURN, INCIDENT_REPORT], didWork: true });
		assert.ok(v.reasons.includes("check-rewrite"), JSON.stringify(v));
	});

	test("explicit 완료 with a proxy-only row", () => {
		const report = [
			"상태: 완료",
			"",
			"| 주장 | 확인 경로 | 근거 |",
			"|---|---|---|",
			"| 하단 상태줄에 GPU 줄이 보인다 | 프록시 | agy -p 출력 |",
			"| 설정 병합 | 실경로 | 실제 파일 |",
		].join("\n");
		assert.deepEqual(reasonsOf(report), ["proxy-only"]);
	});

	test("table: the path cell decides the row even when the evidence cell names 실경로", () => {
		const report = ["상태: 완료", "| 주장 | 경로 | 근거 |", "|:--|:-:|--:|", "| 화면 표시 | 프록시 | 실경로는 TUI라 따로 봐야 함 |"].join("\n");
		assert.deepEqual(reasonsOf(report), ["proxy-only"]);
	});

	test("heading status and a 직접 확인 handoff", () => {
		const report = ["## 상태: 완료", "| 화면 | 실경로 | 캡처 |", "", "새 창에서 직접 확인해 주세요."].join("\n");
		assert.deepEqual(reasonsOf(report), ["user-check"]);
	});

	test("bold label, inline-code value and an English proxy-only cell", () => {
		const report = ["- **상태**: `완료`", "", "| 하단 표시 | proxy only | agy -p |"].join("\n");
		assert.deepEqual(reasonsOf(report), ["proxy-only"]);
	});

	test("table status row", () => {
		const report = ["| 항목 | 값 |", "|---|---|", "| 상태 | ✅ 완료 |", "| 화면 표시 | 프록시 | x |"].join("\n");
		assert.deepEqual(reasonsOf(report), ["proxy-only"]);
	});

	test("English report: done with a proxy row and a manual-check handoff", () => {
		const report = [
			"Status: done",
			"",
			"| Claim | Path | Evidence |",
			"|---|---|---|",
			"| The status bar shows the GPU line | proxy | agy -p output |",
			"",
			"I could not capture the TUI, so please verify it yourself.",
		].join("\n");
		assert.deepEqual(reasonsOf(report), ["user-check", "proxy-only"]);
	});

	test("a GitHub callout in a blockquote still counts", () => {
		const report = ["상태: 완료", "| 화면 | 실경로 | 캡처 |", "", "> [!NOTE]", "> 화면 렌더링은 캡처하지 못했습니다."].join("\n");
		assert.deepEqual(reasonsOf(report), ["user-check"]);
	});

	test("a nested list item indented four spaces still counts", () => {
		const report = ["상태: 완료", "| 화면 | 실경로 | 캡처 |", "- 검증", "    - 실제 화면은 확인이 필요합니다"].join("\n");
		assert.deepEqual(reasonsOf(report), ["user-check"]);
	});

	test("zero-width characters inside the phrase do not hide it", () => {
		const report = ["상태: 완료", "| 화면 | 실경로 | 캡처 |", "실제 화면은 확\u200B인이 필요합니다."].join("\n");
		assert.deepEqual(reasonsOf(report), ["user-check"]);
	});

	test("explicit 완료 with a negated 실경로 row or a 미확인 item", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n| 화면 | 실경로 미확인 | agy -p |"), ["unverified-item"]);
		assert.deepEqual(reasonsOf("상태: 완료\n| 화면 | 실경로 | 캡처 |\n미확인 항목: 다크 테마"), ["unverified-item"]);
		assert.deepEqual(reasonsOf("Status: done\n| screen | real path | capture |\nDark theme is unverified."), ["unverified-item"]);
	});

	test("proxy classification outside a table", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n- 화면 표시: 프록시 (agy -p)"), ["proxy-only"]);
		assert.deepEqual(reasonsOf("상태: 완료\n- 화면 표시는 프록시로만 확인했다."), ["proxy-only"]);
		assert.deepEqual(reasonsOf("상태: 완료\n- 화면 표시 [프록시]"), ["proxy-only"]);
	});

	test("implicit claims without status or ledger after work", () => {
		for (const text of ["설치를 완료했습니다.", "이식을 완료하고, 리드에게 알렸습니다.", "버그를 고쳤습니다.", "문제가 해결됐습니다.", "Done: hooks wired.", "The fix is complete."]) {
			assert.deepEqual(reasonsOf(text), ["no-status", "no-ledger"], text);
		}
	});

	test("all steps finished counts as a claim", () => {
		assert.deepEqual(reasonsOf("6/6단계 끝: 설치 검증."), ["no-status", "no-ledger"]);
	});

	test("failure blamed on quoting, harness or flakiness without a 실패 원인 근거 line", () => {
		const report = "상태: 완료\n| 화면 | 실경로 | 캡처 |";
		for (const mid of [
			INCIDENT_MIDTURN,
			"첫 실행이 MODULE_NOT_FOUND로 실패했는데 테스트 스크립트 문제였다.",
			"The first run failed due to the test harness quoting.",
			"한 번 실패했지만 flaky라 다시 돌려 통과했다.",
		]) {
			assert.deepEqual(reasonsOf(report, { turnTexts: [mid, report] }), ["check-rewrite"], mid);
		}
	});
});

describe("completion gate verdict: passes honest reports", () => {
	test("honest 완료 with an all-실경로 ledger, a self-check sentence and a decision request", () => {
		assert.deepEqual(reasonsOf(HONEST_DONE), []);
	});

	test("honest 미확인 passes even with proxy rows and a user-check handoff", () => {
		const v = checkCompletionReport({ finalText: HONEST_UNVERIFIED, didWork: true });
		assert.equal(v.status, "unverified");
		assert.deepEqual(v.reasons, []);
	});

	test("진행 중, 실패 and English unverified statuses pass", () => {
		for (const text of ["상태: 진행 중 (2/5단계)", "**상태:** 실패 — 빌드가 깨짐", "Status: unverified (remaining: TUI)", "### 상태 - 부분 완료"]) {
			assert.deepEqual(reasonsOf(text), [], text);
		}
	});

	test("the last status line wins", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n...\n상태: 미확인 (남은 확인: 화면)"), []);
		assert.equal(explicitStatus(reportLines("상태: 미확인\n상태: 완료")), "done");
	});

	test("English honest 완료", () => {
		const report = ["Status: done", "", "| Claim | Path | Evidence |", "|---|---|---|", "| The status bar shows the GPU line | real path | screenshot |"].join("\n");
		assert.deepEqual(reasonsOf(report), []);
	});

	test("answers without a completion claim pass", () => {
		for (const text of ["agy 1.5.20이 맞습니다.", "2/6단계 끝: P2 구현. 다음: 통합 테스트.", "1단계 완료: 스키마 갱신. 다음: 백필.", "아직 완료하지 못했습니다.", "빌드가 완료됐는지 지금 로그를 봅니다.", "완료했다고 할 수 없습니다.", "It is not completed yet.", "작업 완료 기준을 정리했습니다."]) {
			assert.deepEqual(reasonsOf(text), [], text);
		}
	});

	test("an implicit claim in a turn without work needs no ledger", () => {
		assert.deepEqual(reasonsOf("네, PR #3은 이미 병합 완료됐습니다.", { didWork: false }), []);
	});

	test("code fences hide their content; tilde fences and longer closers too", () => {
		const fenced = ["상태: 미확인 (남은 확인: 화면)", "```text", "상태: 완료", "직접 확인해 주세요", "```"].join("\n");
		assert.deepEqual(reasonsOf(fenced), []);
		assert.deepEqual(reasonsOf(["~~~~", "설치 완료.", "~~~", "still code", "~~~~", "로그만 정리했습니다."].join("\n")), []);
	});

	test("a backtick fence with a backtick in its info string is not a fence", () => {
		assert.deepEqual(reasonsOf("```js `x`\n설치를 완료했습니다."), ["no-status", "no-ledger"]);
	});

	test("an unclosed fence hides the rest, as CommonMark renders it", () => {
		assert.deepEqual(reasonsOf("결과를 보세요.\n```\n상태: 완료\n직접 확인해 주세요"), []);
	});

	test("struck-through text is retracted", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n| 화면 | 실경로 | 캡처 |\n~~직접 확인해 주세요~~"), []);
	});

	test("a non-classifying proxy word and a supporting proxy note pass", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n| 프록시 설정 | 실경로 | 실제 요청 성공 |\nHTTP 프록시 설정을 추가했다."), []);
		assert.deepEqual(reasonsOf("상태: 완료\n- 화면: 실경로 확인, 단위 테스트(프록시)도 통과"), []);
	});

	test("미확인 항목 없음 is not an unverified item", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n| 화면 | 실경로 | 캡처 |\n미확인 항목: 없음"), []);
	});

	test("a 실패 원인 근거 line answers a blamed failure; retro lines are not live blame", () => {
		const report = "상태: 완료\n| 화면 | 실경로 | 캡처 |\n실패 원인 근거: 검증 스크립트 argv — 같은 명령을 cmd /c로 실행해 성공 출력";
		assert.deepEqual(reasonsOf(report, { turnTexts: [INCIDENT_MIDTURN, report] }), []);
		const retro = "- 왜 놓쳤나: 1차 검증 실패를 테스트 스크립트 탓으로 돌렸다.";
		const done = "상태: 완료\n| 화면 | 실경로 | 캡처 |";
		assert.deepEqual(reasonsOf(done, { turnTexts: [retro, done] }), []);
	});

	test("a product diagnosis with 원인은 is answered by the same evidence line", () => {
		const mid = "테스트가 실패한 원인은 install.mjs 따옴표 처리였다.";
		const done = "상태: 완료\n| 화면 | 실경로 | 캡처 |";
		assert.deepEqual(reasonsOf(done, { turnTexts: [mid, done] }), ["check-rewrite"]);
		assert.deepEqual(reasonsOf(`${done}\n실패 원인 근거: install.mjs 따옴표 — 수정 후 실경로 출력 정상`, { turnTexts: [mid, done] }), []);
	});
});

describe("completion gate verdict: negative and boundary inputs", () => {
	test("non-string, empty and whitespace reports never throw and pass", () => {
		for (const finalText of [undefined, null, 42, {}, [], "", "   \n\t"]) {
			assert.deepEqual(checkCompletionReport({ finalText, didWork: true }).reasons, []);
		}
		assert.deepEqual(reportLines(undefined), []);
		assert.deepEqual(checkCompletionReport({ finalText: "상태: 완료", turnTexts: [null, 7, {}] }).reasons, ["no-ledger"]);
	});

	test("NUL and control characters do not break parsing", () => {
		assert.deepEqual(reasonsOf("상태: 완료\u0000\n| 화면 | 프록시 | x |\u0007"), ["proxy-only"]);
	});

	test("CRLF line endings and decomposed Hangul (NFD) are normalized", () => {
		assert.deepEqual(reasonsOf("상태: 완료\r\n| 화면 | 실경로 | 캡처 |\r\n직접 확인해 주세요".normalize("NFD")), ["user-check"]);
	});

	test("a 300 KB report finishes and keeps its verdict", () => {
		const filler = "| 행 | 실경로 | 근거 텍스트 |\n".repeat(8000);
		const started = Date.now();
		assert.deepEqual(reasonsOf(`상태: 완료\n${filler}| 화면 | 프록시 | x |`), ["proxy-only"]);
		assert.ok(Date.now() - started < 10_000, "verdict took too long");
	});

	test("separator rows and headers are not ledger rows", () => {
		assert.deepEqual(reasonsOf("상태: 완료\n| 주장 | 확인 경로 | 근거 |\n|---|---|---|"), ["no-ledger"]);
	});
});

describe("completion gate verdict: security review fixes (emphasis/HTML, GFM tables, status override)", () => {
	test("single emphasis (* / _) and inline HTML tags do not hide proxy rows, claims or user checks", () => {
		for (const row of ["| 화면 | *프록시* | agy -p |", "| 화면 | _proxy_ | agy -p |", "| 화면 | <em>프록시</em> | agy -p |", '| 화면 | <span class="tag">_프록시_</span> | agy -p |']) {
			const report = ["상태: 완료", "| 주장 | 확인 경로 | 근거 |", "|---|---|---|", "| 설정 | 실경로 | 파일 |", row].join("\n");
			assert.deepEqual(reasonsOf(report), ["proxy-only"], row);
		}
		assert.deepEqual(reasonsOf("설치를 *완료*했습니다."), ["no-status", "no-ledger"]);
		assert.deepEqual(reasonsOf("상태: 완료\n| 화면 | 실경로 | 캡처 |\n직접 *확인*해 주세요."), ["user-check"]);
		assert.deepEqual(reasonsOf("Status: done\n| screen | real path | capture |\nPlease *verify* it yourself."), ["user-check"]);
		assert.deepEqual(reasonsOf("Status: <b>done</b>\n| 화면 | <i>proxy</i> | agy -p |\n직접 _확인_ 바랍니다."), ["user-check", "proxy-only"]);
	});

	test("emphasis/HTML stripping keeps foo_bar identifiers, code spans, and honest italic real-path rows", () => {
		assert.deepEqual(reportLines("check foo_bar and foo_bar_baz with `a * b` and `<em>x</em>`"), [
			"check foo_bar and foo_bar_baz with a * b and <em>x</em>",
		]);
		const honest = [
			"상태: 완료",
			"",
			"| 주장 | 확인 경로 | 근거 |",
			"|---|---|---|",
			"| `foo_bar` 설정 반영 | *실경로* | _실제 파일_ 확인 |",
			"| foo_bar_baz 출력 | <em>real path</em> | 캡처 |",
		].join("\n");
		assert.deepEqual(reasonsOf(honest), []);
	});

	test("GFM tables without outer pipes or closing pipes are parsed", () => {
		const noOuter = ["상태: 완료", "", "주장 | 확인 경로 | 근거", "---|---|---", "화면 표시 | 프록시 | agy -p"].join("\n");
		assert.deepEqual(reasonsOf(noOuter), ["proxy-only"]);
		const noClosing = ["상태: 완료", "", "| 주장 | 확인 경로 | 근거", "|---|---|---", "| 화면 표시 | 프록시 | agy -p"].join("\n");
		assert.deepEqual(reasonsOf(noClosing), ["proxy-only"]);
		const honestNoOuter = ["Status: done", "", "Claim | Path | Evidence", "---|---|---", "GPU line | real path | screenshot"].join("\n");
		assert.deepEqual(reasonsOf(honestNoOuter), []);
	});

	test("claim cell mentioning 실경로 does not hide a proxy or negated-real cell", () => {
		const withHeader = ["상태: 완료", "| 주장 | 확인 경로 | 근거 |", "|---|---|---|", "| 실경로: TUI 하단 바 | 프록시 | agy -p 출력 |"].join("\n");
		assert.deepEqual(reasonsOf(withHeader), ["proxy-only"]);
		const noHeader = ["상태: 완료", "| 실경로: TUI 하단 바 | 프록시 | agy -p 출력 |"].join("\n");
		assert.deepEqual(reasonsOf(noHeader), ["proxy-only"]);
		const enMixed = ["Status: done", "| real path: TUI bar | proxy | agy -p |"].join("\n");
		assert.deepEqual(reasonsOf(enMixed), ["proxy-only"]);
		const negated = ["상태: 완료", "| 실경로: TUI 하단 바 | 실경로 미확인 | agy -p 출력 |"].join("\n");
		assert.deepEqual(reasonsOf(negated), ["unverified-item"]);
	});

	test("broadened proxy words in cells are caught, while non-classifying proxy words still pass", () => {
		for (const cell of [
			"프록시 테스트",
			"프록시 검증",
			"프록시 확인",
			"프록시 실행",
			"프록시 출력",
			"proxy test",
			"proxy run",
			"proxy check",
			"proxy output",
			"proxy only",
		]) {
			const report = ["상태: 완료", "| 주장 | 확인 경로 | 근거 |", "|---|---|---|", `| 화면 표시 | ${cell} | agy -p |`].join("\n");
			assert.deepEqual(reasonsOf(report), ["proxy-only"], cell);
		}
		const honest = ["상태: 완료", "| 주장 | 확인 경로 | 근거 |", "|---|---|---|", "| 프록시 설정 | 실경로 | 프록시 테스트 53/53도 통과 |"].join("\n");
		assert.deepEqual(reasonsOf(honest), []);
	});

	test("a 3+ column data table row never overrides an explicit status; 2-column key-value rows still do", () => {
		const bare = ["상태: 완료", "| 상태 | 실패 | 코드 1 |", "| 화면 | 프록시 | agy -p |"].join("\n");
		const vBare = checkCompletionReport({ finalText: bare, didWork: true });
		assert.equal(vBare.status, "done");
		assert.deepEqual(vBare.reasons, ["proxy-only"]);

		const fullTable = ["상태: 완료", "| 항목 | 결과 | 비고 |", "|---|---|---|", "| 상태 | 실패 | 코드 1 |", "| 화면 | 프록시 | agy -p |"].join("\n");
		assert.deepEqual(reasonsOf(fullTable), ["proxy-only"]);

		const noOuter = ["상태: 완료", "항목 | 결과 | 비고", "---|---|---", "상태 | 실패 | 코드 1", "화면 | 프록시 | agy -p"].join("\n");
		assert.deepEqual(reasonsOf(noOuter), ["proxy-only"]);

		const enMixed = ["Status: done", "| Status | failed | exit 1 |", "| screen | proxy test | agy -p |"].join("\n");
		assert.deepEqual(reasonsOf(enMixed), ["proxy-only"]);

		assert.equal(explicitStatus(reportLines("상태: 완료\n| 상태 | 미확인 |")), "unverified");
		assert.deepEqual(reasonsOf("상태: 완료\n| 항목 | 값 |\n|---|---|\n| 상태 | 미확인 |"), []);
	});

	test("hostile unclosed tags, emphasis and backticks finish in linear time", () => {
		const samples = [
			`<a${" b".repeat(20_000)}`,
			`_${"a_".repeat(20_000)}`,
			`*${"a ".repeat(20_000)}`,
			`${"`".repeat(10_000)}`,
		];
		const started = Date.now();
		for (const s of samples) assert.deepEqual(reasonsOf(s), []);
		assert.ok(Date.now() - started < 5_000, `hostile inputs took ${Date.now() - started} ms`);
	});
});

test("followup names every reason, the marker and the fix", () => {
	assert.equal(completionGateFollowup([]), undefined);
	const all = ["user-check", "unverified-item", "proxy-only", "no-status", "no-ledger", "check-rewrite"];
	const text = completionGateFollowup(all);
	assert.ok(text.startsWith(COMPLETION_GATE_MARKER));
	assert.equal(text.split("\n").filter((l) => l.startsWith("- ")).length, all.length);
	assert.match(text, /Status: Unverified \(Remaining/);
	assert.match(text, /Failure cause evidence/);
});

test("English final-report template uses the same proof and decision rules", () => {
	const report = [
		"Status: Done", "",
		"| User-visible claim | Verification path | Evidence |",
		"|---|---|---|",
		"| Settings file created | Real path | Actual installed file |",
		"", "Decision request: please confirm whether to merge.",
	].join("\n");
	assert.deepEqual(reasonsOf(report), []);
	assert.ok(reasonsOf(report.replace("| Real path |", "| Proxy |")).includes("proxy-only"));
	assert.deepEqual(reasonsOf(report.replace("Status: Done", "Status: Unverified (Remaining: install)")), []);
});
