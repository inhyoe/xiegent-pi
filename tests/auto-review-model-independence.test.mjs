// Research-alignment R1/R2 pure-function tests (private design notes).
// R1: the auto-review reviewer chain drops the model the implementer actually used.
// R2: the findings prompt tells the implementer how to dispute a wrong finding.
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReviewerFindingsPrompt, excludeImplementerModel } from "../extensions/xiegent-task/auto-review.ts";

test("Scenario 1-1: implementer model in the middle of the chain is removed, order kept", () => {
	assert.deepEqual(excludeImplementerModel(["o/sol", "m/model-b", "g/hydro"], "m/model-b"), ["o/sol", "g/hydro"]);
});

test("Scenario 1-2: provider prefix and case are ignored when comparing model ids", () => {
	assert.deepEqual(excludeImplementerModel(["o/sol", "m/model-b"], "x/SOL"), ["m/model-b"]);
});

test("Scenario 1-3: chain is returned unchanged when nothing would remain", () => {
	assert.deepEqual(excludeImplementerModel(["p/m"], "p/m"), ["p/m"]);
});

test("Scenario 1-4: chain is returned unchanged when the implementer model is unknown", () => {
	assert.deepEqual(excludeImplementerModel(["o/sol", "m/model-b"], undefined), ["o/sol", "m/model-b"]);
});

test("excludeImplementerModel edge inputs: empty impl model, empty chain, provider-less id, blank entries stay in place", () => {
	assert.deepEqual(excludeImplementerModel(["o/sol", "m/model-b"], ""), ["o/sol", "m/model-b"]);
	assert.deepEqual(excludeImplementerModel([], "p/m"), []);
	assert.deepEqual(excludeImplementerModel(["o/sol", "m/model-b"], "sol"), ["m/model-b"]);
	assert.deepEqual(excludeImplementerModel(["", "o/sol", "m/model-b"], "m/model-b"), ["", "o/sol"]);
	assert.deepEqual(excludeImplementerModel([undefined, "o/sol", "m/model-b"], "o/sol"), [undefined, "m/model-b"]);
});

test("Scenario 2-1: findings prompt keeps the fix instruction and adds the dispute path after it", () => {
	const prompt = buildReviewerFindingsPrompt("FAIL\nx", 1);
	const fixIdx = prompt.indexOf("Fix all blocking findings above and report again.");
	const disputeIdx = prompt.indexOf("Disputed findings");
	assert.ok(fixIdx >= 0, "fix instruction present");
	assert.ok(disputeIdx > fixIdx, "dispute guidance comes after the fix instruction");
});
