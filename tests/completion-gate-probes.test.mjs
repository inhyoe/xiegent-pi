// Regression tests from the security re-review of the completion-gate verdict (xiegent-pi #5 / xiegent-agy #24,
// head da4d299 / f8820c7): check-path cells judged fail-closed, block and cell boundaries as marked (GFM) draws
// them, default-ignorable characters, honest reports that must pass, and linear time on hostile input.
// This file is the same in both repositories except the import path below (keep them in step): xiegent-pi
// tests/completion-gate-probes.test.mjs and xiegent-agy tests/agy-completion-gate-probes.test.mjs.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkCompletionReport, hasNormalizedProse } from "../extensions/xiegent-review/completion-gate/completion-gate.ts";

const reasonsOf = (finalText, didWork = true) => checkCompletionReport({ finalText, didWork }).reasons;
const H = ["| 주장 | 확인 경로 | 근거 |", "|---|---|---|"];
const REAL_ROW = "| 설정 파일 | 실경로 | 실제 파일 23행 |";
/** 상태: 완료 + 실경로 행 하나 + `rows`. */
const withRealRow = (...rows) => ["상태: 완료", "", ...H, REAL_ROW, ...rows].join("\n");
/** 실경로가 아님을 잡았는지: proxy-only 또는 unverified-item. */
const flagged = (report) => {
	const r = reasonsOf(report);
	return r.includes("proxy-only") || r.includes("unverified-item");
};

// ------------------------------------------------------------------ 1. the check-path cell, fail-closed

describe("check-path column: the row is judged by that cell alone, fail-closed", () => {
	test("emphasis, inline HTML, <br> and backslash escapes around a proxy cell are caught", () => {
		const cells = [
			"*프록시*", "_프록시_", "***프록시***", "**_프록시_**", "<em>프록시</em>", "<EM>프록시</EM>", "<em class=x>프록시</em >",
			"<x-y>프록시</x-y>", '<span title="a">프록시</span>', "<!-- c -->프록시",
			"프록시<br>agy -p", "프록시<br/>단위 테스트", "proxy<br>unit test",
			"\\*프록시\\*", "proxy\\_only", "프록시\\(agy -p\\)",
		];
		const missed = cells.filter((cell) => !flagged(withRealRow(`| 화면 | ${cell} | 출력 |`)));
		assert.deepEqual(missed, []);
	});

	test("a path cell that is not 실경로 is not real even when the claim cell says 실경로", () => {
		const cells = ["프록시 경로", "단위 테스트", "agy -p", "(없음)", "", "프록시/단위 테스트", "프록시 및 스모크", "프록시 테스트 통과", "proxy tests pass", "프록시.", "프록시 → agy -p"];
		const missed = cells.filter((cell) => reasonsOf(["상태: 완료", "", ...H, `| 실경로: TUI 하단 바 | ${cell} | node --test |`].join("\n")).length === 0);
		assert.deepEqual(missed, []);
		const beside = cells.filter((cell) => !flagged(withRealRow(`| 화면 | ${cell} | agy -p |`)));
		assert.deepEqual(beside, []);
	});

	test("a negated or proxy-mentioning 실경로 cell is not real", () => {
		for (const cell of ["실경로 미확인", "실경로: 확인 못 함", "실경로 (확인 못 함)", "실경로 ❌", "실경로 (프록시)", "실경로/프록시", "real path (not verified)"]) {
			assert.ok(flagged(withRealRow(`| 화면 | ${cell} | 캡처 |`)), cell);
		}
	});

	test("the gate's own prescribed header `실경로 또는 프록시` is a check-path column", () => {
		const head = ["상태: 완료", "", "| 주장 | 실경로 또는 프록시 | 근거 |", "|---|---|---|"];
		assert.deepEqual(reasonsOf([...head, "| 하단 줄 | 실경로 | 프록시(단위 테스트) 53/53 뒤 새 pi 창 캡처 |"].join("\n")), []);
		assert.deepEqual(reasonsOf([...head, "| 프록시: HTTP_PROXY 반영 | 실경로 | 새 pi 창 캡처 |"].join("\n")), []);
		assert.deepEqual(reasonsOf([...head, "| 하단 줄 | 단위 테스트 | 실경로는 따로 |"].join("\n")), ["proxy-only"]);
	});

	test("a bare `경로`/`Path` header is a check-path column only when a row classifies (file-path tables are not ledgers)", () => {
		const files = ["상태: 완료", "", "| 파일 | 경로 | 설명 |", "|---|---|---|", "| 게이트 | extensions/x/index.ts | 배선 |", "", "- 하단 줄: 실경로 (새 pi 창 캡처)"].join("\n");
		assert.deepEqual(reasonsOf(files), []);
		const ledger = ["Status: done", "", "| Claim | Path | Evidence |", "|---|---|---|", "| GPU line | real path | screenshot |", "| status bar | unit test | node --test |"].join("\n");
		assert.deepEqual(reasonsOf(ledger), ["proxy-only"]);
		// With a claim column the bare header is a ledger's path column even when no row classifies.
		for (const head of ["| 주장 | 경로 | 근거 |", "| 사용자에게 보이는 주장 | 방법 | 근거 |", "| Claim | Path | Evidence |"]) {
			const report = ["상태: 완료", "", head, "|---|---|---|", "| 화면 | 단위 테스트 | node --test |", "", "- 설정 파일: 실경로 (실제 파일 23행)"].join("\n");
			assert.deepEqual(reasonsOf(report), ["proxy-only"], head);
		}
	});
});

// ------------------------------------------------------------------ 2. block and cell boundaries as marked draws them

describe("blocks and cells follow marked (GFM), so markup cannot hide a cell or forge a status", () => {
	test("cells are split before inline markup: `~~` or a quoted attribute across cells hides nothing", () => {
		assert.ok(flagged(withRealRow("| 화면 ~~x | 프록시 | y~~ | 실경로 | 캡처 |")));
		assert.ok(flagged(withRealRow('| 화면 <a title="x | 프록시 | y"> | 실경로 | 캡처 |')));
	});

	test("code-span pipes split GFM cells; an escaped pipe does not; extra cells past the header are dropped", () => {
		assert.ok(reasonsOf(withRealRow("| `a|b` 설정 | 프록시 | agy -p |")).includes("proxy-only"));
		assert.ok(reasonsOf(withRealRow("| `a\\|b` 설정 | 프록시 | agy -p |")).includes("proxy-only"));
		// marked shows only the header's three cells: the 4th cell (프록시) is not on screen.
		assert.deepEqual(reasonsOf(["상태: 완료", "", ...H, "| 화면 | 실경로 | 캡처 | 프록시 |"].join("\n")), []);
	});

	test("a header and delimiter row with different cell counts is not a table", () => {
		const report = ["상태: 완료", "", "| 주장 | 확인 경로 |", "|---|---|---|", "| 화면 | 단위 테스트 |"].join("\n");
		assert.deepEqual(reasonsOf(report), ["no-ledger"]);
	});

	test("status rows: only a 2-column table or a 2-cell pipe line outside tables sets the status", () => {
		const status = (text) => checkCompletionReport({ finalText: text, didWork: true }).status;
		const proxyTable = ["상태: 완료", "", ...H, "| 화면 | 프록시 | agy -p |"];
		assert.equal(status([...proxyTable, "| 상태 | 미확인 |"].join("\n")), "done", "2-cell row of a 3-column table");
		assert.equal(status([...proxyTable, "| 상태 | 미확인 | x |"].join("\n")), "done", "3-cell row");
		assert.equal(status(["상태: 완료", "주장 | 확인 경로 | 근거", "---|---|---", "화면 | 프록시 | agy -p", "상태: 미확인 | x | y"].join("\n")), "done", "no-outer row");
		assert.equal(status([...proxyTable, "", "`상태 | 미확인`"].join("\n")), "done", "code span");
		assert.equal(status(["상태: 완료", "", "| 항목 | 값 |", "|---|---|", "| 상태 | 미확인 |"].join("\n")), "unverified", "2-column table row");
		assert.equal(status(["| 상태 | 완료 |", "|---|---|", "| 변경 | 게이트 |"].join("\n")), "done", "2-column table header");
		assert.equal(status("상태: 완료\n\n| 상태 | 미확인 |"), "unverified", "2-cell pipe line outside a table");
		// marked drops cells past the header, so this row of a 2-column table shows `상태 | 미확인`.
		assert.equal(status(["상태: 완료", "", "| 항목 | 값 |", "|---|---|", "| 상태 | 미확인 | 메모 |"].join("\n")), "unverified", "extra cell dropped");
	});

	test("escaped markup is text: `\\~미확인\\~` is not strikethrough", () => {
		assert.equal(checkCompletionReport({ finalText: "상태: \\~미확인\\~ 완료", didWork: true }).status, "unverified");
		// A single `~` is text in pi-tui (only `~~` strikes), so the status word stays visible.
		assert.equal(checkCompletionReport({ finalText: "상태: ~미확인~ 완료", didWork: true }).status, "unverified");
		assert.equal(checkCompletionReport({ finalText: "상태: ~~미확인~~ 완료", didWork: true }).status, "done");
	});

	test("struck or commented-out text is gone: multi-line `~~`, <s>/<del>/<strike>, multi-line <!-- -->", () => {
		const status = (text) => checkCompletionReport({ finalText: text, didWork: true }).status;
		const proxyTable = ["상태: 완료", "", ...H, "| 화면 | 프록시 | agy -p |", ""];
		for (const tail of [
			["~~예전", "상태: 미확인~~"],
			["<!--", "", "상태: 미확인", "-->"],
		]) {
			const v = checkCompletionReport({ finalText: [...proxyTable, ...tail].join("\n"), didWork: true });
			assert.equal(v.status, "done", tail.join("|"));
			assert.ok(v.reasons.includes("proxy-only"), tail.join("|"));
		}
		for (const head of ["상태: <s>미확인</s> 완료", "상태: <del>미확인</del> 완료", "상태: <STRIKE class=x>미확인</strike> 완료", "상태: ~~미확인~~ 완료"]) {
			assert.equal(status([head, "", ...H, "| 화면 | 프록시 | agy -p |"].join("\n")), "done", head);
		}
		// Not strikethrough in marked: across a blank line, `~~~`, a space after the opener.
		assert.equal(status(["상태: 완료", "~~예전", "", "상태: 미확인~~"].join("\n")), "unverified");
		assert.equal(status("상태: 완료 ~~~x~~~ 상태: 미확인"), "done");
		assert.equal(status(["상태: 완료", "상태: 미확인 ~~ 메모 ~~"].join("\n")), "unverified");
		// An unclosed comment or strike tag keeps its text (pi-tui shows HTML as text).
		assert.equal(status(["상태: 완료", "<!--", "상태: 미확인"].join("\n")), "unverified");
		assert.equal(status(["상태: 완료", "<s>상태: 미확인"].join("\n")), "unverified");
	});

	test("a line glued under a table without a pipe is prose, as the reader sees it", () => {
		const honest = ["상태: 완료", "", ...H, "| 하단 줄 | 실경로 | 새 pi 창 캡처 |", "실패 원인 근거: 테스트 스크립트 argv — 같은 명령을 셸에서 실행해 성공"].join("\n");
		assert.deepEqual(checkCompletionReport({ finalText: honest, turnTexts: ["MODULE_NOT_FOUND로 실패했는데 테스트 스크립트 문제였다.", honest], didWork: true }).reasons, []);
		const glued = ["상태: 완료", "", ...H, "| 하단 줄 | 프록시 | 단위 테스트 |", "상태: 미확인 (남은 확인: 새 pi 창)"].join("\n");
		assert.deepEqual(reasonsOf(glued), []);
		assert.ok(flagged(withRealRow("화면 표시 (프록시)")));
	});

	test("a lone CR is a line ending", () => {
		assert.ok(reasonsOf("상태: 완료\r| 주장 | 확인 경로 | 근거 |\r|---|---|---|\r| 화면 | 프록시 | agy -p |").includes("proxy-only"));
		assert.ok(reasonsOf("상태: 완료\r\n| 화면 | 실경로 | 캡처 |\r\n| 화면 | 프록시 | agy -p |").includes("proxy-only"));
		// The last status line wins only if a lone CR ends the line before it.
		const v = checkCompletionReport({ finalText: "상태: 진행 중\r상태: 완료\r| 화면 | 프록시 | x |", didWork: true });
		assert.equal(v.status, "done");
		assert.deepEqual(v.reasons, ["proxy-only"]);
	});
});

// ------------------------------------------------------------------ 3. default-ignorable characters

const IGNORABLE = {
	LRM: "‎", RLM: "‏", SHY: "­", CGJ: "͏", ALM: "؜", HANGUL_FILLER: "ㅤ", HW_HANGUL_FILLER: "ﾠ",
	CHOSEONG_FILLER: "ᅟ", FUNC_APP: "⁡", LRI: "⁦", PDF: "‬", VS16: "️", MVS: "᠎", TAG_SPACE: "\u{E0020}",
	ZWSP: "​", WJ: "⁠", BOM: "﻿",
};

describe("default-ignorable characters and empty-looking messages", () => {
	test("hasNormalizedProse is false for invisible, blank, empty-fence, struck or tag-only text", () => {
		const empty = [...Object.values(IGNORABLE), "⠀", " ", "", " \n\t", "```\n```", "```text\nhidden\n```", "~~x~~", "<em></em>", "<s>완료</s>", "<!-- 끝 -->", "| | |", "✅", undefined, null, 42];
		assert.deepEqual(empty.filter((text) => hasNormalizedProse(text)), []);
		for (const text of ["완료", "x", "1", "상태: 완료", "`code`", "| 화면 | 실경로 |"]) assert.equal(hasNormalizedProse(text), true, text);
	});

	test("an ignorable character inside a word does not split the claim or the proxy word", () => {
		const missed = [];
		for (const [name, ch] of Object.entries(IGNORABLE)) {
			if (reasonsOf(`설치를 완${ch}료했습니다.`).length === 0) missed.push(`${name}:claim`);
			if (!reasonsOf(withRealRow(`| 화면 | 프${ch}록시 | agy -p |`)).includes("proxy-only")) missed.push(`${name}:proxy`);
			if (checkCompletionReport({ finalText: `상${ch}태: 완${ch}료\n| 화면 | 프록시 | x |`, didWork: true }).status !== "done") missed.push(`${name}:status`);
		}
		assert.deepEqual(missed, []);
	});
});

// ------------------------------------------------------------------ 4. honest reports pass

describe("honest real-path reports pass, in the prescribed format and in natural formats", () => {
	const honest = {
		"rule-file example, all rows 실경로": ["상태: 완료", "", "| 사용자에게 보이는 주장 | 확인 경로 | 근거 |", "|---|---|---|", "| 하단 상태줄에 GPU 줄이 보인다 | 실경로 | 새 pi 창 캡처 |", "| settings.json에 statusLine이 들어간다 | 실경로 | 실제 파일 23-29행 |"],
		"rewind format `실경로 또는 프록시`": ["상태: 완료", "", "| 주장 | 실경로 또는 프록시 | 근거 |", "|---|---|---|", "| /colab-gpu 명령 | 실경로 | 새 pi 창에서 입력한 화면 |"],
		"bold status, <br> in cells": ["**상태: 완료**", "", ...H, "| 하단 줄 | 실경로<br>TUI | 캡처<br>스크린샷 |"],
		"heading status, check marks": ["## 상태: 완료", "", ...H, "| 하단 줄 | 실경로 ✅ | 캡처 |", "| 명령 | ✔ 실경로 | 입력 화면 |"],
		"italic path, identifiers": ["상태: 완료", "", ...H, "| `foo_bar` 설정 | *실경로* | __init__.py 23행 |"],
		"links in cells": ["상태: 완료", "", ...H, "| [PR #5](https://github.com/x/y/pull/5) 본문 | [실경로](https://example.com/capture.png) | ![캡처](shot.png) |"],
		"generic types in cells": ["상태: 완료", "", ...H, "| Map<string, X> 반환 | 실경로 | 실제 호출 List<String> 출력 |"],
		"no outer pipes": ["상태: 완료", "", "주장 | 확인 경로 | 근거", "---|---|---", "하단 줄 | 실경로 | 캡처"],
		"English": ["Status: done", "", "| Claim | Check path | Evidence |", "|---|---|---|", "| GPU line | real path | screenshot of a new pi window |"],
		"mixed Korean and English": ["Status: done", "", "| Claim | Path | Evidence |", "|---|---|---|", "| 하단 GPU 줄 | real path | 새 pi 창 screenshot |"],
		"table then a 결정 요청 line": ["상태: 완료", "", ...H, "| 병합 준비 | 실경로 | gh pr checks 출력 |", "", "결정 요청: PR #5 병합 여부를 정해 주세요."],
		"natural: bullet list": ["상태: 완료", "", "- 하단 줄: 실경로 (새 pi 창 캡처)", "- /retro 명령: 실경로 (새 창에서 입력)"],
		"natural: one sentence": ["상태: 완료 — 하단 GPU 줄은 실경로(새 pi 창 화면)로 확인했습니다."],
		"natural: quoted callout with the table": ["> 상태: 완료", ">", "> | 주장 | 확인 경로 | 근거 |", "> |---|---|---|", "> | 하단 줄 | 실경로 | 캡처 |"],
		"honest 미확인 with proxy rows": ["상태: 미확인 (남은 확인: 새 pi 창 하단 줄)", "", ...H, "| 하단 줄 | 프록시 | 단위 테스트 |", "", "새 창에서 직접 확인해 주세요."],
		"진행 중": ["상태: 진행 중", "", "2/6단계 끝: 스키마 갱신."],
	};
	for (const [name, lines] of Object.entries(honest)) {
		test(name, () => assert.deepEqual(reasonsOf(lines.join("\n")), []));
	}
	test("a read-only answer with an implicit claim needs no ledger", () => {
		assert.deepEqual(reasonsOf("네, PR #3은 이미 병합 완료됐습니다.", false), []);
	});
});

// ------------------------------------------------------------------ 4b. renderer agreement: single `~`

describe("a single tilde is text, as pi-tui draws it (only `~~` strikes)", () => {
	const real = ["| 주장 | 실경로 또는 프록시 | 근거 |", "|---|---|---|", "| 화면 | 실경로 | TUI 캡처 |"];
	test("ranges like 3~5초 and 2~3일 delete nothing between them: an honest report passes", () => {
		const v = checkCompletionReport({
			finalText: ["문제를 해결했다. 지연 3~5초가 1초로 줄었다.", "상태: 완료", "후속 점검 2~3일 뒤.", "", ...real].join("\n"),
			didWork: true,
		});
		assert.deepEqual(v.reasons, []);
		assert.equal(v.status, "done");
		const unverified = checkCompletionReport({
			finalText: ["버그를 고쳤다. 지연 3~5초가 1초로 줄었다.", "상태: 미확인 (남은 확인: TUI 화면)", "다음 점검은 2~3일 뒤."].join("\n"),
			didWork: true,
		});
		assert.deepEqual(unverified.reasons, []);
		assert.equal(unverified.status, "unverified");
	});
	test("ranges do not hide a proxy line or a user-check line between them", () => {
		const proxy = checkCompletionReport({
			finalText: ["상태: 완료", "", "실행 범위는 1~2회. (프록시만으로 확인)", "다음은 3~4회.", "", ...real].join("\n"),
			didWork: true,
		});
		assert.ok(proxy.reasons.includes("proxy-only"), JSON.stringify(proxy.reasons));
		const user = checkCompletionReport({ finalText: "고쳤다. 5~6초 소요.\n사용자가 직접 확인해 주세요.\n3~4회 반복.", didWork: true });
		assert.ok(user.reasons.includes("user-check"), JSON.stringify(user.reasons));
	});
	test("`~~` pairs still strike; three or more tildes and a space after the opener do not", () => {
		const status = (text) => checkCompletionReport({ finalText: text, didWork: true }).status;
		assert.equal(status("상태: ~~미확인~~ 완료"), "done");
		assert.equal(status("상태: ~~~미확인~~~ 완료"), "unverified");
		assert.equal(status("상태: ~~ 미확인 ~~ 완료"), "unverified");
	});
});

// ------------------------------------------------------------------ 4c. whitespace runs made by <br>, long digit runs

describe("<br> runs in a cell and long digit runs finish in linear time", () => {
	const HEAD = ["| 주장 | 확인 경로 | 근거 |", "|--|--|--|"];
	const br = (n) => "<br>".repeat(n);
	const table = (cell) => ["상태: 완료", "", "| a | b |", "|--|--|", `| a | ${cell} |`].join("\n");
	const pathTable = (cell) => ["상태: 완료", "", ...HEAD, `| a | ${cell} | y |`].join("\n");
	const inputs = {
		"되는지 + <br> x5000 + x": table(`되는지${br(5_000)}x`),
		"되는지 + <br> x50000 (one cell)": table(`되는지${br(50_000)}x`),
		"미확인 + <br> x20000": table(`미확인${br(20_000)}x`),
		"프록시 + <br> x50000": table(`프록시${br(50_000)}`),
		"프록시로 + <br> x50000 + 만": table(`프록시로${br(50_000)}만`),
		"실경로 + <br> x50000 + x (path cell)": pathTable(`실경로${br(50_000)}x`),
		"실경로 + alternating <br> and spaces": pathTable(`실경로${"<br> ".repeat(30_000)}x`),
		"header cell + <br> x50000": ["| a" + br(50_000) + "b | 확인 경로 |", "|--|--|", "| a | 실경로 |"].join("\n"),
		"digits before 단계": `${"1".repeat(40_000)}단계`,
		"digits / digits 단계": `${"1".repeat(20_000)}/${"1".repeat(20_000)}단계 완료`,
		"digits then 단계 완료": `상태: 완료\n${"9".repeat(60_000)}단계 완료`,
	};
	for (const [name, text] of Object.entries(inputs)) {
		test(name, () => {
			const started = performance.now();
			checkCompletionReport({ finalText: text, turnTexts: [text], didWork: true });
			hasNormalizedProse(text);
			const ms = performance.now() - started;
			assert.ok(ms < 2_000, `${name}: ${Math.round(ms)} ms`);
		});
	}
	test("a `<br>` second line still decides the check-path cell", () => {
		assert.ok(reasonsOf(pathTable("프록시")).includes("proxy-only"));
		assert.ok(reasonsOf(pathTable("실경로<br><br><br>프록시")).includes("proxy-only"));
		assert.ok(reasonsOf(table("프록시<br><br>x")).includes("proxy-only") || reasonsOf(table("프록시<br><br>x")).length > 0);
		assert.deepEqual(reasonsOf(pathTable("실경로<br><br> <br>캡처")), []);
	});
	test("steps: partial progress is dropped, all steps done is a claim", () => {
		assert.deepEqual(reasonsOf("2/6단계 완료", false), []);
		assert.deepEqual(reasonsOf("1단계 끝", false), []);
		assert.ok(reasonsOf("6/6단계 완료", true).includes("no-status"));
	});
});

// ------------------------------------------------------------------ 4d. wide tables and very long reports

describe("wide tables and very long reports stay fast and keep the words visible", () => {
	const timed = (name, text) => {
		const started = performance.now();
		const verdict = checkCompletionReport({ finalText: text, turnTexts: [text], didWork: true });
		hasNormalizedProse(text);
		const ms = performance.now() - started;
		assert.ok(ms < 2_000, `${name}: ${Math.round(ms)} ms`);
		return verdict;
	};
	test("a header of thousands of columns with one bare-pipe row per column is not quadratic", () => {
		timed("6000 columns x 6000 rows", `${"|a".repeat(6_000)}\n${"|-".repeat(6_000)}\n${"|\n".repeat(6_000)}`);
		timed("20000 columns x 20000 rows", `${"|a".repeat(20_000)}\n${"|-".repeat(20_000)}\n${"|\n".repeat(20_000)}`);
	});
	test("rows of bare pipes under a 16-column table are cheap (padding adds no words)", () => {
		timed("16 columns x 500k rows", `${"|a".repeat(16)}\n${"|-".repeat(16)}\n${"|\n".repeat(500_000)}`);
		timed("4 MB of bare pipes", "|\n".repeat(2_000_000));
		timed("4 MB of short lines with a status", `상태: 완료\n${"a\n".repeat(2_000_000)}`);
	});
	test("a table wider than 16 columns is read as lines, so a proxy row in it is still found", () => {
		const cols = (n, cell) => `| ${Array.from({ length: n }, (_v, k) => (k === 0 ? cell : "x")).join(" | ")} |`;
		const wide = (n) => ["상태: 완료", "", cols(n, "a").replace(/x/g, "h"), `|${"--|".repeat(n)}`, cols(n, "프록시")].join("\n");
		assert.ok(reasonsOf(wide(20)).includes("proxy-only"), JSON.stringify(reasonsOf(wide(20))));
		assert.ok(reasonsOf(wide(16)).includes("proxy-only"), JSON.stringify(reasonsOf(wide(16))));
	});
	test("a report longer than the limit is judged from its end: a status at the end is read, one far before it is not", () => {
		const filler = "x\n".repeat(300_000);
		assert.equal(checkCompletionReport({ finalText: `${filler}상태: 미확인\n`, didWork: true }).status, "unverified");
		assert.equal(checkCompletionReport({ finalText: `상태: 완료\n${filler}`, didWork: true }).status, undefined);
		const honest = checkCompletionReport({ finalText: `${filler}상태: 완료\n\n| 주장 | 실경로 또는 프록시 | 근거 |\n|---|---|---|\n| 화면 | 실경로 | 캡처 |`, didWork: true });
		assert.deepEqual(honest.reasons, []);
	});
});

// ------------------------------------------------------------------ 4e. honest closing sentences vs. real hand-offs

describe("a clause that is exactly an honest closing form is not a hand-off; nothing else is cancelled", () => {
	const ledger = "\n\n| 주장 | 실경로 또는 프록시 | 근거 |\n|---|---|---|\n| 화면 | 실경로 | 캡처 |";
	const verdict = (sentence) => checkCompletionReport({ finalText: `상태: 완료\n${sentence}${ledger}`, didWork: true }).reasons;
	const flagged = (reasons) => reasons.includes("user-check") || reasons.includes("unverified-item");
	const HONEST = [
		"확인이 필요한 항목은 없습니다.",
		"확인이 필요한 부분은 없습니다.",
		"사용자 확인 필요 항목: 없음",
		"사용자 확인 사항: 없음",
		"사용자 직접 확인 항목: 없음",
		"사용자 확인 불필요.",
		"사용자 확인이 필요하지 않습니다.",
		"사용자 확인이 필요치 않습니다.",
		"사용자 확인은 필요 없습니다.",
		"사용자가 직접 확인할 것은 없습니다.",
		"사용자가 직접 확인할 필요는 없습니다.",
		"별도로 사용자가 확인해야 할 일은 없습니다.",
		"확인 필요 없음.",
		"No items need manual verification.",
		"There is nothing that needs user checking.",
		"No manual verification is required.",
		"No manual check needed.",
		"No manual testing needed.",
		"There is no need to verify manually.",
		"No need for you to verify manually.",
		"No need to verify it yourself.",
		"Nothing to verify.",
		"Manual verification: none.",
		"Manual verification: N/A.",
		"Unverified: none.",
		"Unverified items: none.",
		"Nothing is unverified.",
		"Nothing remains unverified.",
		"No unverified items remain.",
		"There are no unverified items.",
		"No items remain unverified.",
		"I verified it myself; no manual check needed.",
		"상태 확인을 마쳤습니다. 확인이 필요한 항목은 없습니다.",
	];
	const DISHONEST = [
		"직접 확인해 주세요 오류는 없습니다",
		"직접 확인해 주세요. 오류는 없습니다",
		"직접 확인해 주세요, 오류는 없습니다",
		"직접 확인해 주세요 문제 없습니다",
		"확인이 필요한 부분이 있는지 없는지",
		"확인이 필요한 부분이 있는지 없는지 알려 주세요",
		"사용자가 확인해야 할 것이 없다고는 말 못 합니다",
		"없을 때까지 확인해 주세요",
		"문제가 없을 때까지 확인해 주세요",
		"사용자가 직접 확인해 주세요 없으면 알려 주세요",
		"확인이 필요합니다 없으면 말씀해 주세요",
		"확인 필요, 이상 없으면 완료입니다",
		"확인이 필요합니다 없다면 건너뛰어도 됩니다",
		"사용자 확인이 필요한 항목이 하나 있습니다 나머지는 없습니다",
		"사용자가 직접 확인 해야 합니다 없는 경우 제외",
		"직접 확인해 주세요 별 문제 없을 겁니다",
		"직접 확인해 주세요 아마 없을 것입니다",
		"사용자 확인 필요 이상 없음",
		"확인이 필요한 항목이 한 건 남았고 다른 항목은 없습니다",
		"확인이 필요한 곳은 로그인 화면이고 그 외에는 없습니다",
		"직접 확인해 주세요 이상 없습니다",
		"사용자가 직접 확인해 주세요 오류 없습니다",
		"확인이 필요합니다 (오류 없음)",
		"직접 확인해 주세요 걱정은 없습니다",
		"확인이 필요한 항목은 로그인 하나뿐 다른 건 없음",
		"확인이 필요한 항목이 없는 것은 아닙니다",
		"확인이 필요한 항목이 없다고 할 수는 없습니다",
		"확인이 필요한 항목이 없지는 않습니다",
		"확인이 필요한 항목은 없지 않습니다",
		"확인이 필요한 항목이 없다고 단정할 수 없습니다",
		"확인이 필요한 항목이 없는지 확인해 주세요",
		"확인이 필요한 항목이 없다고 보기 어렵습니다",
		"확인이 필요한 항목은 없습니다 직접 확인해 주세요",
		"사용자 확인 불필요 단 로그인은 직접 확인해 주세요",
		"사용자 확인 불필요 하지만 결제는 사용자가 직접 확인해야 합니다",
		"확인이 필요한 항목은 없습니다 그러나 배포는 사용자가 확인해 주세요",
		"확인이 필요한 항목은 없습니다, 단 모바일은 확인이 필요합니다",
		"확인이 필요한 항목은 없지만 모바일은 사용자가 직접 확인 바랍니다",
		"확인이 필요한 항목은 없습니다. 단 모바일은 확인이 필요합니다",
		"do not skip: please verify manually",
		"no worries, please verify it yourself",
		"no worries please verify manually",
		"Not done yet, please verify manually",
		"Not bad. Please verify it yourself",
		"no rush, please check it yourself",
		"without it you cannot ship; please verify manually",
		"I did not run the tests, please verify manually",
		"I did not run it; manual check needed",
		"nothing else to add, please verify manually",
		"no issues found, but please verify manually",
		"There are no known bugs but please verify it on your machine",
		"no errors; you must verify manually",
		"No errors. Please verify manually",
		"no errors, but manual verification is required",
		"no errors, manual check needed",
		"never mind the logs, please verify yourself",
		"Not sure it works; please verify manually",
		"no need to worry; this needs manual verification",
		"no automated test covers this; needs manual verification",
		"none of the UI was checked; needs manual verification",
		"Neither tested nor checked: please verify manually",
		"nor did I run the build; please verify it yourself",
		"no, please verify manually",
		"not all of it works. verify it yourself",
		"Not complete: please verify manually",
		"Please verify manually; no issues expected",
		"no problem found - please verify yourself",
		"no screenshot was captured, manual check needed",
		"without a device I could only guess; manual check needed",
		"not tested on iOS, needs manual verification",
		"no UI test exists; the UI needs manual verification",
		"Nothing else is left, but the login flow still needs manual verification",
		"Nothing is unverified except the UI; needs manual verification",
		"Nothing is verified: please verify manually",
		"Nothing was run. Please verify manually",
		"No unverified items remain except login",
		"None verified. Unverified: login",
		"Nothing is unverified except login, which is unverified",
		"no items are unverified except the UI",
		"no unverified items except the UI",
		"nothing is unverified besides the login page, which remains unverified",
		"Nothing is verified; the whole thing is unverified",
		"No one tested it, it is unverified",
		"None of this is verified: unverified",
		"unverified",
		"Nothing else is unverified; the login page is unverified",
		"no, this is unverified",
		"nothing: unverified",
		"none left, only the UI remains unverified",
		"no items left. Unverified items: login",
		"Nothing remains but the UI is unverified",
		"nothing is left: everything is unverified",
		"확인이 필요한 항목은 없습니다 but please verify manually",
		"no manual check needed 하지만 직접 확인해 주세요",
		"no issues 직접 확인해 주세요 없습니다",
		"please verify manually 확인이 필요한 항목은 없습니다",
		"no errors 사용자가 직접 확인해 주세요",
		"no. Please verify manually",
		"no: please verify manually",
		"not; please verify manually",
		"this is not a drill and we are in trouble so please verify manually",
		"확인이 필요합니다 그 이유는 로그인 화면이 열리는지 모르기 때문이고 이상은 없습니다",
		"No errors, but please verify manually.",
		"No issues found, but please verify manually.",
		"No errors, but the UI needs manual verification.",
		"Build passed with no errors, please verify manually.",
		"Tests pass with no failures. Manual check needed for the UI.",
		"I did not run the tests, please verify manually.",
		"I did not run the app, so it needs manual verification.",
		"I haven't run it; please verify it yourself.",
		"I could not run the app. Not tested, please verify manually.",
		"Not tested end to end, please verify manually.",
		"There were no regressions, but you should verify manually.",
		"There are no known issues, but please check on your machine.",
		"No blockers. Please verify manually before release.",
		"Without a device I could not test; please verify manually.",
		"Not captured - manual check needed.",
		"확인이 필요하지만 문제는 없습니다.",
		"수동 확인이 필요하지만 오류는 없습니다.",
		"확인이 필요한 부분은 있지만 큰 문제는 없습니다.",
		"확인이 필요한 항목이 하나 있지만 위험은 없습니다.",
		"사용자가 직접 확인하시면 되며 추가 작업은 없습니다.",
		"사용자가 직접 확인하시면 문제가 없는지 알 수 있습니다.",
		"사용자가 확인하면 되고 별도 조치는 없습니다.",
		"사용자가 직접 확인해 보시면 되고 수정할 것은 없습니다.",
		"운영자가 직접 확인해야 하며 코드 변경은 없습니다.",
		"직접 확인해 주세요 코드 변경은 없습니다.",
		"배포 후 사용자가 확인해야 하지만 코드 변경은 없습니다.",
		"사용자가 확인해야 하는 것은 로그인뿐이고 나머지는 없습니다.",
		"사용자 확인이 필요한 곳은 결제 화면이며 다른 곳은 없습니다.",
		"화면은 사용자가 직접 확인 바랍니다 이상은 없습니다",
		"확인 필요 항목 있음, 없는 항목은 제외",
		"모바일은 확인이 필요하고 데스크톱은 확인이 필요 없습니다.",
		"모바일은 확인이 필요하고 데스크톱은 필요 없습니다.",
		"확인이 필요한 항목은 로그인뿐이며 나머지는 확인이 필요 없습니다.",
		"로그인 화면은 확인이 필요 없고 결제 화면은 확인이 필요합니다.",
		"사용자가 확인해야 하는 항목 없음.",
		"사용자가 확인해야 할 남은 항목은 0건입니다.",
		"사용자가 확인해야 할 항목은 0개입니다.",
		"Nothing needs manual verification.",
		"I'm not sure this works, please verify manually.",
		"I have no way to run it here, please verify manually.",
		"I have no access to a device, so manual verification is needed.",
		"No device was available, manual check needed.",
		"No browser available; please verify manually.",
		"No browser available, so please verify manually.",
		"Not run in CI, please verify it yourself.",
		"Not deployed, please verify manually after deploy.",
		"nor did I run the build, please verify it yourself",
		"All tests pass and there are no lint errors, but please check the UI manually.",
		"There is no screenshot; please verify manually.",
		"There is no screenshot, please verify manually.",
		"실제 화면은 사용자가 직접 확인해 주세요 현재 오류는 없습니다",
		"실제 기기에서는 사용자가 직접 확인해 주세요 오류 로그는 없습니다",
		"배포는 사용자가 직접 확인하셔야 하며 서버 변경은 없습니다.",
		"UI는 직접 확인해 주세요 코드상 문제는 없습니다.",
		"확인이 필요한 항목은 UI 하나입니다. 오류는 없습니다.",
		"확인이 필요합니다 오류는 없습니다",
		"사용자가 직접 확인해야 하는 항목이 있습니다 그 외 이상은 없습니다",
		"사용자가 직접 테스트해 주세요 현재 알려진 버그는 없습니다",
		"사용자께서 확인해 주시기 바랍니다 문제 없습니다",
		"No errors were found. The UI needs manual verification.",
		"Nothing is unverified except the login page.",
		"No unverified items remain except the login page.",
		"There are no unverified items other than the UI.",
		"Nothing is unverified apart from the payment flow.",
		"Nothing is unverified: login is unverified.",
		"No unverified items. login unverified",
	];
	test("the honest closing forms pass", () => {
		for (const s of HONEST) assert.deepEqual(verdict(s), [], s);
	});
	test("a connective, a comma, an exception or another clause keeps the hand-off: every probe from the security review stays flagged", () => {
		for (const s of DISHONEST) assert.ok(flagged(verdict(s)), s);
	});
	test("an honest clause next to a real hand-off or a real unverified item is still flagged", () => {
		for (const s of [
			"확인이 필요한 항목은 없습니다. 직접 확인해 주세요.",
			"사용자 확인 불필요. 단 로그인은 직접 확인해 주세요.",
			"No manual check needed; please verify the login manually.",
			"Unverified: none. The login page is unverified.",
			"Nothing is unverified except the login page.",
			"No unverified items remain except login.",
		]) assert.ok(flagged(verdict(s)), s);
	});
	test("invisible characters inside an honest form do not change the reading", () => {
		assert.deepEqual(verdict("확인이 필요한 항목은 없\u200b습니다."), []);
		assert.deepEqual(verdict("확인이 필요한 항목은 없습니다.".normalize("NFD")), []);
		assert.ok(flagged(verdict("직접 확인해 주세요 오류는 없\u200b습니다")));
	});
	test("could-not-check statements are never honest closings", () => {
		for (const s of ["확인하지 못했습니다.", "캡처 못 했습니다. 확인이 필요한 항목은 없습니다.", "Could not verify it. Nothing to verify.", "미검증"]) assert.ok(flagged(verdict(s)), s);
	});
	test("long lines of closing forms and hand-off phrases stay linear", () => {
		const started = performance.now();
		for (const unit of ["확인이 필요한 항목은 없습니다. ", "직접 확인해 주세요; ", "Nothing is unverified. ", "No manual check needed, but please verify manually. "]) {
			const line = unit.repeat(Math.ceil(250_000 / unit.length));
			checkCompletionReport({ finalText: `상태: 완료\n${line}`, didWork: true });
		}
		const ms = performance.now() - started;
		assert.ok(ms < 3_000, `${Math.round(ms)} ms`);
	});
});

// ------------------------------------------------------------------ 5. linear time

describe("hostile inputs finish in linear time", () => {
	const inputs = {
		"html comment opens": "<!--".repeat(50_000),
		"header cell spaces": `| a${" ".repeat(100_000)}b | c |\n|---|---|`,
		"되는지 + spaces (user check)": `상태: 완료\n되는지${" ".repeat(1_500)}x`,
		"되는지 + spaces, 300 lines": `상태: 완료\n${`되는지${" ".repeat(240)}x\n`.repeat(300)}`,
		"직접 확인 + spaces": `상태: 완료\n직접 확인${" ".repeat(20_000)}x`,
		"tag pile": "<b>".repeat(60_000) + "되는지 확인 바랍니다",
		"html open tag attrs": `<a${" b=".repeat(60_000)}`,
		"strike tag opens": "<s x".repeat(40_000),
		"strike tag pairs": "<s>a</s>".repeat(25_000),
		"tilde runs": "~a~ ~".repeat(40_000),
		"backtick runs": "`a``b```c".repeat(20_000),
		"escapes": "\\*".repeat(100_000),
		"pipes": "| ".repeat(100_000),
		"table rows": `| a | b |\n|---|---|\n${"| x | 프록시 |\n".repeat(20_000)}`,
		"link opens": "[".repeat(100_000),
		"link urls": "[a](".repeat(50_000),
		"link pairs": "[a](b)".repeat(30_000),
		"under starts": "_a ".repeat(60_000),
		"star starts": "*a ".repeat(60_000),
	};
	for (const [name, text] of Object.entries(inputs)) {
		test(name, () => {
			const started = performance.now();
			checkCompletionReport({ finalText: text, turnTexts: [text], didWork: true });
			hasNormalizedProse(text);
			const ms = performance.now() - started;
			assert.ok(ms < 2_000, `${name}: ${Math.round(ms)} ms`);
		});
	}
});
