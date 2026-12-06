// The completion gate's shortcuts give the answers of the full reading (expected values are what main 70872eb
// gives): line breaks, quote marks and blank runs prepared on the whole text at once, invisible characters,
// runs of the same line (a paragraph run, a reused item, lines already judged), a table header right after a
// run, escaped and raw pipes with the same text, the claim and proxy regexes walked with exec instead of
// matchAll, and the final answer's lines reused for turnTexts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkCompletionReport, explicitStatus, hasNormalizedProse, reportLines } from "../extensions/xiegent-review/completion-gate/completion-gate.ts";

const verdictOf = (input) => {
	const v = checkCompletionReport(input);
	return { status: v.status, claimsDone: v.claimsDone, reasons: v.reasons };
};

describe("lines are prepared on the whole text as they were line by line", () => {
	test("CR, CRLF, LF and LF-CR each end a line", () => {
		assert.deepEqual(reportLines("a\r\rb\r\n\nc\n\rd"), ["a", "b", "c", "d"]);
	});
	test("quote marks are taken off every line head, and only there", () => {
		assert.deepEqual(reportLines("> > a\n >b\n>  > c\n>\t> d"), ["a", "b", "c", "d"]);
	});
	test("U+2028, U+2029 and spaces are one space, NEL and invisible characters are gone", () => {
		assert.deepEqual(reportLines("a\u{2028}b\u{2029}c\u0085d\t \u{a0}e"), ["a b cd e"]);
		assert.deepEqual(reportLines("완\u{ad}료\u{200b}했다\u0000 \u{e0001}x\u007f\u009fy"), ["완료했다 xy"]);
	});
	test("halves of a pair joined once markup between them is gone read as the pair", () => {
		assert.deepEqual(reportLines("\ud835**\udc00"), ["𝐀"]);
		assert.equal(hasNormalizedProse("\ud835**\udc00"), true);
		assert.equal(hasNormalizedProse("|\n|\n|"), false);
	});
	test("hasNormalizedProse: no letter or digit in the text read means none in its lines; markup that hides or joins", () => {
		const MAX = 256 * 1024;
		const expected = {
			"\\| `|` ~~|~~ <b>|</b> [|](x) — → ✅ 😀": false,
			"`1`": true,
			"<!-- a -->": false,
			"```\na\n```": false,
			"\ud835[](x)\udc00": true,
			"\ud835`\udc00`": true,
			"\ud835<b>\udc00": false,
			"\ud835": false,
			[`${"a".repeat(MAX)}\n|\n|`]: false,
			[`${"|\n".repeat(MAX / 2)}a`]: true,
			"\u{200b}\u{ad}\u0000": false,
		};
		for (const [text, answer] of Object.entries(expected)) assert.equal(hasNormalizedProse(text), answer, JSON.stringify(text.slice(0, 40)));
		for (const value of [undefined, null, 5, {}, ["a"]]) assert.equal(hasNormalizedProse(value), false);
	});
});

describe("runs of the same line read as each line did", () => {
	test("a run of a header-like line before a delimiter row: the last one heads the table", () => {
		assert.deepEqual(reportLines("|a|\n|a|\n|a|\n|-|\n|a|"), ["|a|", "|a|", "| a |", "| a |"]);
	});
	test("headings, blank lines, code spans and comment openers in runs", () => {
		assert.deepEqual(reportLines("# h\n# h\n# h\nx\nx\nx"), ["# h", "# h", "# h", "x", "x", "x"]);
		assert.deepEqual(reportLines("x\n\n\nx\nx\n\nx"), ["x", "x", "x", "x"]);
		assert.deepEqual(reportLines("`a`\n`a`\n`a|b`\n`a|b`"), ["a", "a", "a|b", "a|b"]);
		assert.deepEqual(reportLines("x\n<!-- c\n<!-- c\nx\n-->y\nz"), ["x", "y", "z"]);
	});
	test("a delimiter row without a dash starts no table; escaped and raw pipes keep their own cells", () => {
		assert.deepEqual(reportLines("|a|b|\n|:|:|\n|a|b|"), ["|a|b|", "|:|:|", "|a|b|"]);
		assert.deepEqual(reportLines("상태: 완료\na\\|b\na|b\na\\|b\na|b"), ["상태: 완료", "a|b", "a|b", "a|b", "a|b"]);
	});
	test("repeated proxy and negated real-path lines are still found", () => {
		assert.deepEqual(verdictOf({ finalText: "상태: 완료\n(프록시)\n(프록시)\n실경로\n실경로", didWork: true }), {
			status: "done",
			claimsDone: true,
			reasons: ["proxy-only"],
		});
		assert.deepEqual(verdictOf({ finalText: "상태: 완료\n실경로: 미확인\n실경로: 미확인", didWork: true }), {
			status: "done",
			claimsDone: true,
			reasons: ["unverified-item"],
		});
	});
	test("the last status line wins through runs of the same status line", () => {
		assert.deepEqual(verdictOf({ finalText: "상태: 완료\n상태: 완료\n상태: 미확인\n상태: 완료\n상태: 완료", didWork: false }), {
			status: "done",
			claimsDone: true,
			reasons: ["unverified-item"],
		});
		assert.deepEqual(verdictOf({ finalText: "상태: 미확인\n상태: 미확인\n상태: 완료\n상태: 미확인\n상태: 미확인", didWork: false }), {
			status: "unverified",
			claimsDone: false,
			reasons: [],
		});
		assert.equal(explicitStatus(["상태: 완료", "상태: 완료", "x"]), "done");
	});
});

describe("claims and check blame", () => {
	test("a claim after a negated one on the same line counts; case folding still matches", () => {
		assert.deepEqual(verdictOf({ finalText: "완료했는지 모르지만 완료했다", didWork: false }), { status: undefined, claimsDone: true, reasons: [] });
		assert.deepEqual(verdictOf({ finalText: "reſolved", didWork: false }), { status: undefined, claimsDone: true, reasons: [] });
		assert.deepEqual(verdictOf({ finalText: "완료했는지 모른다\nnot fixed", didWork: false }), { status: undefined, claimsDone: false, reasons: [] });
	});
	test("turnTexts: another text that blames the check, and a copy of the final answer", () => {
		const final = "상태: 완료\n실경로 확인";
		assert.deepEqual(verdictOf({ finalText: final, turnTexts: ["실패는 스크립트 탓이다", final], didWork: false }), {
			status: "done",
			claimsDone: true,
			reasons: ["check-rewrite"],
		});
		const blamed = "상태: 완료\n실패는 스크립트 탓이다";
		assert.deepEqual(verdictOf({ finalText: blamed, turnTexts: [` ${blamed}`.slice(1)], didWork: false }), {
			status: "done",
			claimsDone: true,
			reasons: ["check-rewrite"],
		});
	});
	test("answers do not carry over between calls", () => {
		const proxy = "상태: 완료\n(프록시)";
		const honest = "상태: 완료\n\n| 주장 | 실경로 또는 프록시 | 근거 |\n|---|---|---|\n| 화면 | 실경로 | 캡처 |";
		for (let k = 0; k < 3; k++) {
			assert.deepEqual(checkCompletionReport({ finalText: proxy, didWork: true }).reasons, ["proxy-only"]);
			assert.deepEqual(checkCompletionReport({ finalText: honest, didWork: true }).reasons, []);
		}
	});
});
