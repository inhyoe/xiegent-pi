// The answers kept while one judgment runs (checkDepth / checkSegment per bashWriteViolation call, the read guard's answer per
// segment text per findBashWriteTarget judgment) give the verdicts of working everything out anew, and nothing carries over
// from one call to the next. The expected values below are main's (b68a057), before these memos.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findLiveBashTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { bashWriteViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";

const LIVE = process.platform === "win32" ? "C:/live/xiegent-agy" : "/live/xiegent-agy";
const CWD = process.platform === "win32" ? "C:/work" : "/work";
const allowTemp = (c) => bashWriteViolation(c, { allowTemp: true });

test("check memo: the same segment is judged against its own top command, in either order of calls", () => {
	// `sed -i x $TMPDIR/a.ts` is a temp write alone, and a write to src/ after `TMPDIR=src` in the same line.
	const plain = "sed -i x $TMPDIR/a.ts";
	const tainted = "TMPDIR=src; sed -i x $TMPDIR/a.ts";
	for (let round = 0; round < 2; round++) {
		assert.equal(allowTemp(plain), undefined, `round ${round}: a temp write alone stays allowed`);
		assert.match(allowTemp(tainted) ?? "", /sed -i: \$TMPDIR\/a\.ts/, `round ${round}: after TMPDIR=src the same segment is a write`);
		assert.equal(allowTemp(plain), undefined, `round ${round}: the next call does not keep the tainted answer`);
	}
	// The temp exemption off: the same text is a write; on again: allowed (the option is part of each call, not kept).
	assert.match(bashWriteViolation(plain, { allowTemp: false }) ?? "", /sed -i: \$TMPDIR\/a\.ts/);
	assert.equal(allowTemp(plain), undefined);
	// Repeated before the assignment in one line: the whole line is the top command, so every copy is judged with the taint.
	assert.match(allowTemp(`${plain}; ${plain}; TMPDIR=src; ${plain}`) ?? "", /sed -i: \$TMPDIR\/a\.ts/);
});

test("check memo: a segment repeated around a loop, a substitution and a code string keeps every position's verdict", () => {
	// The same `sed -i x "$f"` text before a loop that sets $f to guarded files and after it: only the later one is a write.
	assert.match(allowTemp('sed -i x "$f"; for f in src/*.ts; do echo; done; sed -i x "$f"') ?? "", /write target decided at run time/);
	assert.equal(allowTemp('sed -i x "$f"; sed -i x "$f"'), undefined);
	assert.match(allowTemp("echo $(sed -i x src/a.ts) $(sed -i x src/a.ts)") ?? "", /sed -i: src\/a\.ts/);
	assert.equal(allowTemp("echo $(echo a) $(echo a) $(echo a)"), undefined);
	assert.match(allowTemp("sh -c 'echo a'; sh -c 'echo a'; sh -c 'sed -i x src/a.ts'") ?? "", /sed -i: src\/a\.ts/);
	// A different segment after many equal ones is still read.
	assert.match(allowTemp(`${"echo a | cat; ".repeat(500)}sed -i x src/a.ts`) ?? "", /sed -i: src\/a\.ts/);
});

test("check memo: findLiveBashTarget finds the one write among repeated segments, and repeated judgments agree", () => {
	const hit = `echo a | cat | cat | cat > ${LIVE}/README.md`;
	const miss = `echo a | cat | cat | cat > ${CWD}/x.txt`;
	for (let round = 0; round < 2; round++) {
		assert.ok(findLiveBashTarget(hit, CWD, LIVE) !== undefined, `round ${round}: the redirect into live is found`);
		assert.equal(findLiveBashTarget(miss, CWD, LIVE), undefined, `round ${round}: the same segments writing elsewhere stay allowed`);
		assert.ok(findLiveBashTarget(`cat; cat; cat ${LIVE}/a.ts | xargs rm`, CWD, LIVE) !== undefined, `round ${round}: xargs fed a live path`);
		assert.equal(findLiveBashTarget("echo a | cat | cat", CWD, LIVE), undefined);
	}
});
