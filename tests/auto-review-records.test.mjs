// Auto-review loop records: open, find, drop (the record lifecycle interface of auto-review.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	AUTO_REVIEW_STATE_KEY,
	dropLoopsWithoutTask,
	findLoopByAnyTaskId,
	findLoopByRevId,
	getAutoReviewState,
	groupBatch,
	openLoop,
	setLoopPhase,
} from "../extensions/xiegent-task/auto-review.ts";

const reset = () => {
	delete globalThis[AUTO_REVIEW_STATE_KEY];
};
const fields = (implId, extra = {}) => ({
	implId,
	implTarget: "agent:backend",
	cwd: "/repo",
	cwdReal: "/repo",
	worktree: undefined,
	effectiveContract: "contract",
	allowedFiles: ["a.ts"],
	scope: undefined,
	checks: ["node --test tests/a.test.mjs"],
	startFingerprint: "f".repeat(40),
	routeClassified: false,
	routeDecision: null,
	implResumeKey: `${implId}@12345678`,
	implSpec: undefined,
	...extra,
});

test("openLoop stores a round-1 implementing record under the implementer id", () => {
	reset();
	const loop = openLoop(fields("t1"), 1000);
	assert.equal(getAutoReviewState().loops.get("t1"), loop);
	assert.equal(loop.phase, "implementing");
	assert.equal(loop.round, 1);
	assert.equal(loop.gen, 1);
	assert.equal(loop.lastPhaseChangeAt, 1000);
	assert.equal(loop.wallRunningSince, 1000);
	assert.deepEqual(loop.leadAdditions, []);
	assert.equal(loop.revId, undefined);
	assert.deepEqual(
		[loop.checksFailStreak, loop.cumulativeImplRuns, loop.cumulativeRevRuns, loop.cumulativeTokens, loop.cumulativeCostUsd, loop.activeElapsedMs],
		[0, 0, 0, 0, 0, 0],
	);
	assert.deepEqual([loop.relookUsed, loop.jevRetryUsed, loop.verdictRetryUsed], [false, false, false]);
	assert.equal(loop.effectiveContract, "contract");
	assert.deepEqual(loop.allowedFiles, ["a.ts"]);
});

test("find: by reviewer id and by either id, never a loop that is done", () => {
	reset();
	const a = openLoop(fields("t1"), 0);
	a.revId = "t2";
	const b = openLoop(fields("t3"), 0);
	b.revId = "t4";
	assert.equal(findLoopByRevId("t2"), a);
	assert.equal(findLoopByRevId("t1"), undefined, "an implementer id is not a reviewer id");
	assert.equal(findLoopByAnyTaskId("t1"), a);
	assert.equal(findLoopByAnyTaskId("t4"), b);
	assert.equal(findLoopByAnyTaskId("t9"), undefined);
	setLoopPhase(a, "done", 5);
	assert.equal(findLoopByRevId("t2"), undefined);
	assert.equal(findLoopByAnyTaskId("t1"), undefined);
	assert.equal(findLoopByAnyTaskId("t2"), undefined);
	assert.equal(findLoopByAnyTaskId("t3"), b, "the other loop is still found");
});

test("dropLoopsWithoutTask removes records whose implementer is gone (done or not) and keeps the rest", () => {
	reset();
	const state = getAutoReviewState();
	const gone = openLoop(fields("t1"), 0);
	gone.revId = "t2";
	setLoopPhase(gone, "done", 1);
	const goneActive = openLoop(fields("t5"), 0);
	const kept = openLoop(fields("t3"), 0);
	state.pausedIds.add("t5");
	state.pausedIds.add("t3");
	const seen = [];
	const dropped = dropLoopsWithoutTask(
		(id) => id === "t3",
		(loop) => seen.push(loop.implId),
	);
	assert.deepEqual(dropped.map((l) => l.implId).sort(), ["t1", "t5"]);
	assert.deepEqual(seen.sort(), ["t1", "t5"], "beforeDrop runs once per dropped record");
	assert.deepEqual([...state.loops.keys()], ["t3"]);
	assert.equal(state.loops.get("t3"), kept);
	assert.equal(state.pausedIds.has("t5"), false);
	assert.equal(state.pausedIds.has("t3"), true);
	assert.equal(goneActive.phase, "implementing", "the dropped record itself is not rewritten");
});

test("dropLoopsWithoutTask takes the record out of its batch and deletes a batch left empty", () => {
	reset();
	const state = getAutoReviewState();
	const a = openLoop(fields("t1"), 0);
	const b = openLoop(fields("t2"), 0);
	groupBatch([a, b]);
	const batchId = a.batchId;
	assert.ok(batchId && b.batchId === batchId, "precondition: both loops share one batch");
	dropLoopsWithoutTask((id) => id === "t2");
	const batch = state.batches.get(batchId);
	assert.ok(batch, "a batch that still has a member stays");
	assert.deepEqual(batch.memberIds, ["t2"]);
	assert.notEqual(batch.activeImplId, "t1");
	dropLoopsWithoutTask(() => false);
	assert.equal(state.batches.has(batchId), false, "an empty batch is deleted");
	assert.equal(state.loops.size, 0);
});

test("dropLoopsWithoutTask still drops the record when beforeDrop throws", () => {
	reset();
	openLoop(fields("t1"), 0);
	const dropped = dropLoopsWithoutTask(
		() => false,
		() => {
			throw new Error("timer already gone");
		},
	);
	assert.equal(dropped.length, 1);
	assert.equal(getAutoReviewState().loops.size, 0);
});
